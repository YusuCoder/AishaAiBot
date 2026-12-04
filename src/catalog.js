// Imports products and bundles from BaseLinker. It only reads from BaseLinker. An offer's product
// or bundle is learned from past orders, where BaseLinker records which one it used.
import { baselinker } from './invoices.js';

const DAY = 86_400;
const PAGE_SIZE = 100;
const PRODUCT_PAGE = 1000;
const WRITE_CHUNK = 500;
const HISTORY_DAYS = 60;

async function loadProducts() {
  const products = [];
  const { inventories } = await baselinker('getInventories');
  for (const { inventory_id: inventoryId } of inventories) {
    const ids = [];
    for (let page = 1; ; page += 1) {
      const list = await baselinker('getInventoryProductsList', { inventory_id: inventoryId, page });
      const found = Object.keys(list.products ?? {}).map(Number);
      ids.push(...found);
      if (found.length < PRODUCT_PAGE) break;
    }
    for (let index = 0; index < ids.length; index += PRODUCT_PAGE) {
      const data = await baselinker('getInventoryProductsData', { inventory_id: inventoryId, products: ids.slice(index, index + PRODUCT_PAGE) });
      for (const [id, product] of Object.entries(data.products ?? {})) {
        products.push({ id: Number(id), inventoryId, ...product });
        // Sizes and colours are variants inside a product, and bundles are made of variants.
        for (const [variantId, variant] of Object.entries(product.variants ?? {})) {
          const name = [product.text_fields?.name, variant.name].filter(Boolean).join(' ');
          products.push({ ...variant, id: Number(variantId), inventoryId, tax_rate: product.tax_rate, text_fields: { name } });
        }
      }
    }
  }
  return products;
}

async function loadOfferLinks() {
  const links = new Map();
  let from = Math.floor(Date.now() / 1000) - HISTORY_DAYS * DAY;
  for (;;) {
    const { orders } = await baselinker('getOrders', { date_confirmed_from: from, get_unconfirmed_orders: false });
    for (const order of orders) {
      for (const line of order.products) {
        if (!line.auction_id || line.auction_id === '0' || !line.product_id) continue;
        const isBundle = Boolean(Number(line.bundle_id));
        const productId = Number(isBundle ? line.bundle_id : Number(line.variant_id) || line.product_id);
        const known = links.get(line.auction_id);
        links.set(line.auction_id, {
          offer_id: line.auction_id,
          product_id: productId,
          is_bundle: isBundle,
          ambiguous: Boolean(known?.ambiguous) || (known ? known.product_id !== productId : false),
        });
      }
    }
    if (orders.length < PAGE_SIZE) return [...links.values()];
    from = orders.at(-1).date_confirmed;
  }
}

async function write(db, path, rows) {
  for (let index = 0; index < rows.length; index += WRITE_CHUNK) {
    await db('POST', path, rows.slice(index, index + WRITE_CHUNK), 'resolution=merge-duplicates,return=minimal');
  }
}

export async function syncCatalog(db) {
  // Nothing is written until both reads finish, so a failed read can't damage the catalogue.
  const [products, links] = [await loadProducts(), await loadOfferLinks()];
  const known = new Set(products.map((product) => product.id));
  await write(db, 'catalog_products?on_conflict=id', products.map((product) => ({
    id: product.id,
    inventory_id: product.inventoryId,
    name: product.text_fields?.name ?? null,
    sku: product.sku || null,
    ean: product.ean || null,
    tax_rate: product.tax_rate ?? null,
    is_bundle: Boolean(product.is_bundle),
  })));
  const items = products.flatMap((product) =>
    Object.entries(product.bundle_products ?? {}).map(([productId, quantity]) => ({
      bundle_id: product.id,
      product_id: Number(productId),
      quantity: Number(quantity),
    })),
  );
  await write(db, 'bundle_items?on_conflict=bundle_id,product_id', items);
  await write(db, 'offer_links?on_conflict=offer_id', links.filter((link) => known.has(link.product_id)));
  console.log(`Catalog sync done: ${products.length} products, ${items.length} bundle items, ${links.length} offers.`);
}
