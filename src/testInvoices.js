// Creates test invoices in a separate Fakturownia test account so staff can check them by hand.
// They carry the real buyer but a made-up seller and a test note, so they can never pass as real.
// The buyer's email is left out on purpose: with no address, nothing can ever be sent to them.
// Nothing here talks to Allegro or the real Fakturownia account.
import { fakturownia, testIsReal } from './fakturowniaAccounts.js';

const DEFAULT_TAX = 23;
const DAY_MS = 86_400_000;
const SYNC_RETRY_MS = 5 * 60 * 1000;
const FAKE_SELLER_TAX_NUMBER = '1111111111';

// A test invoice must never reach the real account, so a matching address turns this off. Both accounts can
// change in the CRM settings at any time, so this is asked again before every call.
export const testInvoicesEnabled = () => Boolean(fakturownia('test')) && !testIsReal();

function testAccount() {
  if (!testInvoicesEnabled()) throw new Error('No separate test Fakturownia account is set.');
  return fakturownia('test');
}

// Invoice dates follow the Polish calendar, whatever the server or browser clock says.
const polishDay = (date) => new Date(date).toLocaleDateString('sv', { timeZone: 'Europe/Warsaw' });

const cents = (amount) => Math.round(Number(amount) * 100);
const amount = (value) => (value / 100).toFixed(2);

/** A bundle line becomes one position per product, sharing its price evenly per unit. */
function bundlePositions(line, parts, products) {
  const total = cents(line.price) * line.quantity;
  const units = parts.reduce((sum, part) => sum + part.quantity * line.quantity, 0);
  const unitPrice = Math.floor(total / units);
  let remainder = total - unitPrice * units;
  return parts.map((part) => {
    const quantity = part.quantity * line.quantity;
    const product = products.get(part.product_id);
    const gross = unitPrice * quantity + remainder;
    remainder = 0; // the rounding goes on the first position, as BaseLinker does
    return { name: product?.name ?? line.name, quantity, tax: Number(product?.tax_rate ?? DEFAULT_TAX), total_price_gross: amount(gross) };
  });
}

export function buildPositions(order, links, items, products) {
  const positions = order.lines.flatMap((line) => {
    const link = links.get(line.offerId);
    if (!link?.is_bundle) {
      const tax = Number(line.tax ?? products.get(link?.product_id)?.tax_rate ?? DEFAULT_TAX);
      return [{ name: line.name, quantity: line.quantity, tax, total_price_gross: amount(Math.round(cents(line.price) * line.quantity)) }];
    }
    const parts = items.filter((item) => item.bundle_id === link.product_id);
    if (!parts.length) throw new Error('A bundle in this order has no products inside.');
    return bundlePositions(line, parts, products);
  });
  if (cents(order.delivery_cost) > 0) {
    positions.push({ name: `Wysyłka ${order.delivery_method ?? ''}`.trim(), quantity: 1, tax: DEFAULT_TAX, total_price_gross: amount(cents(order.delivery_cost)) });
  }
  // A wrong total means something was misread, so no invoice is better than a wrong one.
  const sum = positions.reduce((total, position) => total + cents(position.total_price_gross), 0);
  if (sum !== cents(order.total)) throw new Error('The invoice lines do not add up to the order total.');
  return positions;
}

const COD_NAMES = ['cash_on_delivery', 'Płatność przy odbiorze'];
const PAID_NOW = ['cash', 'card'];

const paidOn = (paidAt) => ({ status: 'paid', paid_date: polishDay(paidAt) });

/** How the invoice shows payment: online and cash payments are settled, the rest aren't yet. */
function payment(order) {
  // Orders saved before payment methods existed: manual ones were sold on a payment term.
  const method = order.payment_method ?? (order.source === 'manual' ? 'transfer' : 'Allegro Finance');
  if (order.source === 'manual' && method === 'transfer') {
    const due = order.payment_due_on ?? polishDay(Date.parse(order.ordered_at) + (order.payment_term_days ?? 0) * DAY_MS);
    return { payment_type: method, payment_to: due, ...(order.paid_at ? paidOn(order.paid_at) : { status: 'issued' }) };
  }
  const paid = order.source === 'manual' ? PAID_NOW.includes(method) : !COD_NAMES.includes(method);
  return { payment_type: method, payment_to_kind: 'off', status: paid ? 'paid' : 'issued' };
}

export function buildInvoice(order, positions) {
  const company = Boolean(order.buyer_company);
  const day = polishDay(order.ordered_at);
  return {
    kind: 'vat',
    oid: order.number,
    oid_unique: 'yes',
    internal_note: `Allegro: ${order.external_id}`,
    // `oid` alone doesn't print, so the notes carry the order number onto the invoice.
    description: `Numer zamówienia: ${order.number}\nFAKTURA TESTOWA - nie jest dokumentem księgowym.`,
    sell_date: day,
    issue_date: polishDay(Date.now()),
    place: 'Warszawa',
    ...payment(order),
    currency: order.currency,
    lang: 'pl',
    seller_name: 'Firma Testowa Sp. z o.o.',
    seller_tax_no: FAKE_SELLER_TAX_NUMBER,
    seller_street: 'ul. Testowa 2',
    seller_post_code: '00-001',
    seller_city: 'Warszawa',
    buyer_name: order.buyer_company ?? order.buyer_name ?? order.buyer_login,
    buyer_company: company,
    ...(order.buyer_tax_id ? { buyer_tax_no: order.buyer_tax_id } : {}),
    buyer_street: order.buyer_street,
    buyer_post_code: order.buyer_post_code,
    buyer_city: order.buyer_city,
    buyer_country: order.buyer_country ?? 'PL',
    positions: positions.map((position) => ({ ...position, quantity_unit: 'szt' })),
  };
}

async function updateInvoice(id, invoice) {
  const { url, token } = testAccount();
  const res = await fetch(`${url}/invoices/${id}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_token: token, invoice }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error('Invoice update refused:', res.status, body.replaceAll(token, '***').slice(0, 300));
    throw new Error('Fakturownia did not accept the payment update.');
  }
}

async function createInvoice(invoice) {
  const { url, token } = testAccount();
  const res = await fetch(`${url}/invoices.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ api_token: token, invoice }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Test invoice refused:', res.status, JSON.stringify(body.message ?? body).replaceAll(token, '***').slice(0, 300));
    throw new Error('Fakturownia refused this test invoice.');
  }
  return body;
}

async function loadCatalog(order, db) {
  const offers = order.lines.filter((line) => line.offerId).map((line) => `"${line.offerId}"`).join(',');
  const links = offers ? await db('GET', `offer_links?offer_id=in.(${offers})&select=*`) : [];
  const bundles = links.filter((link) => link.is_bundle).map((link) => link.product_id);
  const items = bundles.length ? await db('GET', `bundle_items?bundle_id=in.(${bundles.join(',')})&select=*`) : [];
  const ids = [...new Set([...items.map((item) => item.product_id), ...links.map((link) => link.product_id)])];
  const products = ids.length ? await db('GET', `catalog_products?id=in.(${ids.join(',')})&select=id,name,tax_rate`) : [];
  return {
    links: new Map(links.map((link) => [link.offer_id, link])),
    items,
    products: new Map(products.map((product) => [product.id, product])),
  };
}

async function createOne(request, db) {
  const update = (changes, onlyIfStatus) =>
    db('PATCH', `test_invoices?id=eq.${request.id}${onlyIfStatus ? `&status=eq.${onlyIfStatus}` : ''}`, changes, 'return=representation');

  // Claiming first means a second pass can't create it twice.
  const claimed = await update({ status: 'creating', error: null }, 'pending');
  if (!claimed?.length) return;
  try {
    const [order] = await db('GET', `orders?id=eq.${request.order_id}&select=*`);
    const { links, items, products } = await loadCatalog(order, db);
    const invoice = await createInvoice(buildInvoice(order, buildPositions(order, links, items, products)));
    await update({ status: 'created', fakturownia_id: invoice.id, invoice_number: invoice.number, view_url: invoice.view_url ?? null });
  } catch (err) {
    console.error('Test invoice failed:', err.message);
    await update({ status: 'failed', error: err.message });
  }
}

/** One line per product, showing how the correction changes it. A new product starts from zero. */
export function correctionPositions(before, after) {
  const totals = (positions) => {
    const lines = new Map();
    for (const position of positions) {
      const key = `${position.name}|${position.tax}`;
      const line = lines.get(key) ?? { name: position.name, tax: position.tax, quantity: 0, gross: 0 };
      line.quantity += Number(position.quantity);
      line.gross += cents(position.total_price_gross);
      lines.set(key, line);
    }
    return lines;
  };
  const [old, updated] = [totals(before), totals(after)];
  return [...new Set([...old.keys(), ...updated.keys()])].map((key) => {
    const from = old.get(key) ?? { ...updated.get(key), quantity: 0, gross: 0 };
    const to = updated.get(key) ?? { ...old.get(key), quantity: 0, gross: 0 };
    const side = (line, kind) => ({
      name: line.name, quantity: line.quantity, quantity_unit: 'szt', tax: line.tax, total_price_gross: amount(line.gross), kind,
    });
    return {
      name: to.name,
      quantity: to.quantity - from.quantity,
      quantity_unit: 'szt',
      tax: to.tax,
      total_price_gross: amount(to.gross - from.gross),
      kind: 'correction',
      correction_before_attributes: side(from, 'correction_before'),
      correction_after_attributes: side(to, 'correction_after'),
    };
  });
}

const buyerText = (order) =>
  [order.buyer_company ?? order.buyer_name, order.buyer_tax_id && `NIP ${order.buyer_tax_id}`, order.buyer_street, order.buyer_post_code, order.buyer_city]
    .filter(Boolean)
    .join(', ');

export function buildCorrection(before, after, { reason, sequence, originalId }) {
  const empty = { links: new Map(), items: [], products: new Map() };
  const positions = (order) => buildPositions(order, empty.links, empty.items, empty.products);
  const { oid_unique: unique, status, paid_date: paidDate, ...invoice } = buildInvoice(after, []);
  return {
    ...invoice,
    kind: 'correction',
    correction_reason: reason,
    invoice_id: originalId,
    from_invoice_id: originalId,
    oid: `${after.number}-K${sequence}`,
    oid_unique: unique,
    // Buyer details have no before and after lines, so they go in Fakturownia's own fields.
    ...(buyerText(before) !== buyerText(after)
      ? { corrected_content_before: buyerText(before), corrected_content_after: buyerText(after) }
      : {}),
    positions: correctionPositions(positions(before), positions(after)),
  };
}

async function createCorrection(row, db) {
  const update = (changes, onlyIfStatus) =>
    db('PATCH', `invoice_corrections?id=eq.${row.id}${onlyIfStatus ? `&status=eq.${onlyIfStatus}` : ''}`, changes, 'return=representation');

  // Claiming first means a second pass can't create it twice.
  const claimed = await update({ status: 'creating', error: null }, 'pending');
  if (!claimed?.length) return;
  try {
    const invoice = await createInvoice(buildCorrection(row.before_order, row.after_order, {
      reason: row.reason,
      sequence: row.sequence,
      originalId: row.test_invoices.fakturownia_id,
    }));
    await update({ status: 'created', fakturownia_id: invoice.id, invoice_number: invoice.number, view_url: invoice.view_url ?? null });
  } catch (err) {
    console.error('Correction failed:', err.message);
    await update({ status: 'failed', error: err.message });
  }
}

export async function createRequestedCorrections(db) {
  const rows = await db('GET', 'invoice_corrections?status=eq.pending&select=*,test_invoices(fakturownia_id)&order=created_at&limit=20');
  for (const row of rows) await createCorrection(row, db);
}

/** Asks for a test invoice for each paid order copied since Settings switched this on for its shop. */
export async function queueAutomaticTestInvoices(db) {
  const settings = await db('GET', 'app_settings?key=like.automatic_test_invoices:*&select=key,value');
  for (const { key, value } of settings) {
    if (!value?.enabled || !value.since) continue;
    const shopId = key.split(':')[1];
    const from = encodeURIComponent(new Date(value.since).toISOString());
    const orders = await db('GET', `orders?shop_id=eq.${shopId}&created_at=gte.${from}&status=eq.READY_FOR_PROCESSING&test_invoices=is.null&select=id,test_invoices(id)&order=created_at&limit=50`);
    if (orders.length) {
      await db('POST', 'test_invoices?on_conflict=order_id', orders.map((order) => ({ order_id: order.id })), 'resolution=ignore-duplicates,return=minimal');
    }
  }
}

/** Copies paid and unpaid changes from the CRM to Fakturownia, retrying failures every few minutes. */
export async function syncInvoicePayments(db) {
  const rows = await db('GET', 'test_invoices?payment_sync=in.(pending,failed)&select=id,fakturownia_id,payment_sync,updated_at,orders(paid_at)&limit=20');
  for (const row of rows) {
    if (row.payment_sync === 'failed' && Date.now() - Date.parse(row.updated_at) < SYNC_RETRY_MS) continue;
    const { paid_at: paidAt } = row.orders;
    try {
      if (!row.fakturownia_id) throw new Error('This invoice is not linked to Fakturownia.');
      // The paid amount has to go too: Fakturownia ignores the status while money is recorded.
      await updateInvoice(row.fakturownia_id, paidAt ? paidOn(paidAt) : { status: 'issued', paid: '0', paid_date: null });
      await db('PATCH', `test_invoices?id=eq.${row.id}`, { payment_sync: 'synced', payment_sync_error: null }, 'return=minimal');
    } catch (err) {
      console.error('Invoice payment sync failed:', err.message);
      await db('PATCH', `test_invoices?id=eq.${row.id}`, { payment_sync: 'failed', payment_sync_error: err.message }, 'return=minimal');
    }
  }
}

export async function createRequestedTestInvoices(db) {
  const requests = await db('GET', 'test_invoices?status=eq.pending&select=id,order_id&order=created_at&limit=20');
  for (const request of requests) await createOne(request, db);
}
