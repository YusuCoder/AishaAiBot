// Copies the stock of the real Fakturownia account's warehouse to the CRM's Inventory page, where
// each Allegro offer is linked to its warehouse product. The CRM's own name and prices live in
// other columns, which this copy never touches. Fakturownia is only read here: every call
// is a GET, so nothing in the real account can change. Test invoices use a separate account.
import { fakturownia } from './fakturowniaAccounts.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const WRITE_CHUNK = 500;
const FAKTUROWNIA_DELAY_MS = 250;

export const warehouseEnabled = () => Boolean(fakturownia('main'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let syncRunning = false;

async function get(path, params = {}) {
  await sleep(FAKTUROWNIA_DELAY_MS);
  const account = fakturownia('main');
  if (!account) throw new Error('No Fakturownia account set');
  const query = new URLSearchParams({ ...params, api_token: account.token });
  const res = await fetch(`${account.url}/${path}?${query}`, { method: 'GET' });
  if (!res.ok) throw new Error(`Fakturownia ${path} answered ${res.status}`);
  return res.json();
}

const number = (value) => (value === null || value === undefined || value === '' ? null : Number(value));
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function warehouseRow(product, syncedAt) {
  return {
    id: product.id,
    name: text(product.name) ?? `#${product.id}`,
    code: text(product.code),
    ean: text(product.ean_code)?.replace(/\s+/g, '') ?? null,
    quantity: number(product.warehouse_quantity) ?? 0,
    unit: text(product.quantity_unit),
    price_gross: number(product.price_gross),
    fakturownia_purchase_net: number(product.purchase_price_net),
    fakturownia_currency: text(product.currency),
    removed: false,
    fakturownia_updated_at: product.updated_at ?? null,
    synced_at: syncedAt,
  };
}

/** Reads the warehouse and updates the CRM. Returns how many products were copied. */
export async function syncWarehouse(db) {
  const warehouses = await get('warehouses.json');
  const warehouse = warehouses.find((item) => item.kind === 'main') ?? warehouses[0];
  if (!warehouse) throw new Error('Fakturownia has no warehouse');

  const products = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const batch = await get('products.json', { warehouse_id: warehouse.id, page, per_page: PAGE_SIZE });
    products.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  // Services (delivery, fees) have no stock.
  const goods = products.filter((product) => !product.service && !product.deleted);
  if (!goods.length) throw new Error('Fakturownia returned no products');

  const syncedAt = new Date().toISOString();
  const rows = goods.map((product) => warehouseRow(product, syncedAt));
  for (let index = 0; index < rows.length; index += WRITE_CHUNK) {
    await db('POST', 'warehouse_products?on_conflict=id', rows.slice(index, index + WRITE_CHUNK), 'resolution=merge-duplicates,return=minimal');
  }
  // Gone from the list since the last read: kept for manual links, but no longer matched.
  await db('PATCH', `warehouse_products?removed=eq.false&synced_at=lt.${encodeURIComponent(syncedAt)}`, { removed: true }, 'return=minimal');
  await db('POST', 'rpc/relink_warehouse_products', {});
  return rows.length;
}

// One read at a time: the 15-minute sync and a Sync press never overlap.
function exclusive(job) {
  if (syncRunning) return;
  syncRunning = true;
  job().finally(() => (syncRunning = false));
}

export function syncWarehouseQuietly(db) {
  exclusive(() => syncWarehouse(db).catch((err) => console.error('Warehouse sync error:', err.message)));
}

/** Carries out a Sync pressed on the Inventory page. Runs alongside the queue, so replies aren't held up. */
export function runRequestedStockSync(db) {
  exclusive(async () => {
    try {
      const [request] = await db('GET', 'stock_syncs?status=eq.pending&select=id&order=created_at&limit=1');
      if (!request) return;
      const update = (changes) => db('PATCH', `stock_syncs?id=eq.${request.id}`, changes, 'return=minimal');
      await update({ status: 'running' });
      try {
        const products = await syncWarehouse(db);
        const done = { status: 'done', products, finished_at: new Date().toISOString() };
        await update(done);
        // Presses while this one ran are answered by it.
        await db('PATCH', 'stock_syncs?status=eq.pending', done, 'return=minimal');
      } catch (err) {
        console.error('Stock sync failed:', err.message);
        await update({ status: 'failed', error: 'Fakturownia did not answer. Try again in a few minutes.', finished_at: new Date().toISOString() });
      }
    } catch (err) {
      console.error('Stock sync request error:', err.message);
    }
  });
}
