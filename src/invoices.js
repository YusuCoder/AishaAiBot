// Finds paid orders with no invoice. BaseLinker links each order to its invoice, and Fakturownia
// confirms that invoice exists. Both are only read here: this never creates or changes anything.
// The invoices read from Fakturownia are also copied to the CRM for its invoices page.
import { config } from './config.js';
// Named apart from the local `fakturownia` lists of invoices below.
import { fakturownia as fakturowniaAccount } from './fakturowniaAccounts.js';

const { baselinkerToken } = config.invoices;
const DAY = 86_400;
const WINDOW_DAYS = 60;
// Invoices normally follow within two days, so younger orders aren't reported yet.
const GRACE_DAYS = 2;
// BaseLinker allows 100 requests a minute.
const BASELINKER_DELAY_MS = 650;
const FAKTUROWNIA_DELAY_MS = 250;
const PAGE_SIZE = 100;
const CANCELLED = /anul|cancel/i;
// The CRM starts fresh from this date: older orders and invoices are left to BaseLinker and Fakturownia.
const FRESH_START = '2026-11-01';
const FRESH_START_TIME = Date.parse(`${FRESH_START}T00:00:00+01:00`) / 1000;

export const invoiceCheckEnabled = () => Boolean(baselinkerToken && fakturowniaAccount('main'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every BaseLinker call waits its turn, so jobs running together stay under the limit.
let baselinkerQueue = Promise.resolve();

export async function baselinker(method, parameters = {}) {
  const turn = baselinkerQueue.then(() => sleep(BASELINKER_DELAY_MS));
  baselinkerQueue = turn;
  await turn;
  const res = await fetch('https://api.baselinker.com/connector.php', {
    method: 'POST',
    headers: { 'X-BLToken': baselinkerToken, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ method, parameters: JSON.stringify(parameters) }),
  });
  const body = await res.json();
  if (body.status !== 'SUCCESS') throw new Error(`BaseLinker ${method}: ${body.error_message ?? res.status}`);
  return body;
}

async function loadOrders(since) {
  const orders = new Map();
  for (let from = since; ; ) {
    const { orders: page } = await baselinker('getOrders', { date_confirmed_from: from, get_unconfirmed_orders: false });
    page.forEach((order) => orders.set(order.order_id, order));
    if (page.length < PAGE_SIZE) return [...orders.values()];
    from = page.at(-1).date_confirmed; // the next page repeats this second, so no order is skipped
  }
}

async function loadInvoices(since) {
  const invoices = [];
  for (let idFrom = 0; ; ) {
    const { invoices: page } = await baselinker('getInvoices', { date_from: since, id_from: idFrom, get_external_invoices: true });
    invoices.push(...page);
    if (page.length < PAGE_SIZE) return invoices;
    idFrom = Math.max(...page.map((invoice) => invoice.invoice_id)) + 1;
  }
}

async function loadFakturowniaInvoices(since) {
  const invoices = [];
  const day = (time) => new Date(time * 1000).toISOString().slice(0, 10);
  const range = `period=more&date_from=${day(since)}&date_to=${day(Date.now() / 1000)}`;
  for (let page = 1; ; page += 1) {
    await sleep(FAKTUROWNIA_DELAY_MS);
    const { url, token } = fakturowniaAccount('main');
    const res = await fetch(`${url}/invoices.json?${range}&per_page=${PAGE_SIZE}&page=${page}&api_token=${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error(`Fakturownia ${res.status}`);
    const list = await res.json();
    invoices.push(...list);
    if (list.length < PAGE_SIZE) return invoices;
  }
}

async function loadSources() {
  const { sources } = await baselinker('getOrderSources');
  const names = {};
  for (const [type, entries] of Object.entries(sources)) {
    for (const [id, name] of Object.entries(entries)) names[`${type}:${id}`] = name;
  }
  return names;
}

// BaseLinker writes 1234/9/2026 where Fakturownia writes 1234/09/2026.
const numberKey = (number) => String(number).replace(/(^|\/)0+(?=\d)/g, '$1');

const orderTotal = (order) =>
  Math.round((order.products.reduce((sum, p) => sum + Number(p.price_brutto) * p.quantity, 0) + Number(order.delivery_price ?? 0)) * 100) / 100;

function shopOf(order, name) {
  if (order.order_source !== 'allegro') return null;
  return /aisha/i.test(name) ? 'aisha' : /safina/i.test(name) ? 'safina' : null;
}

const sourceLabel = (order, name) => (order.order_source === 'shop' ? 'Shopify' : name ?? order.order_source);

async function findMissing() {
  const now = Math.floor(Date.now() / 1000);
  const since = now - WINDOW_DAYS * DAY;
  // Invoices are dated after their order, but a wider window also covers orders confirmed late.
  const [orders, invoices, fakturownia, sources, { statuses }] = [
    await loadOrders(since),
    await loadInvoices(since - 7 * DAY),
    await loadFakturowniaInvoices(since - 7 * DAY),
    await loadSources(),
    await baselinker('getOrderStatusList'),
  ];
  const statusNames = Object.fromEntries(statuses.map((status) => [status.id, status.name.trim()]));
  const numbers = new Set(fakturownia.map((invoice) => numberKey(invoice.number)));

  // Corrections don't count: they change an invoice, they don't replace it.
  const invoiced = new Set(
    invoices.filter((i) => !i.correcting_to_invoice_id && numbers.has(numberKey(i.number))).map((i) => i.order_id),
  );

  const missing = orders.filter((order) => {
    const paid = order.payment_done > 0 || order.payment_method_cod === '1';
    const old = now - order.date_confirmed > GRACE_DAYS * DAY;
    const fresh = order.date_confirmed >= FRESH_START_TIME;
    return paid && old && fresh && !invoiced.has(order.order_id) && !CANCELLED.test(statusNames[order.order_status_id] ?? '');
  });

  const rows = missing.map((order) => {
    const name = sources[`${order.order_source}:${order.order_source_id}`];
    return {
      order_id: order.order_id,
      shop_id: shopOf(order, name),
      source: sourceLabel(order, name),
      external_id: order.external_order_id || null,
      ordered_at: new Date(order.date_confirmed * 1000).toISOString(),
      total: orderTotal(order),
      currency: order.currency,
      status: statusNames[order.order_status_id] ?? null,
      invoice_requested: order.want_invoice === '1',
      buyer: order.invoice_company || order.invoice_fullname || order.delivery_fullname || null,
    };
  });
  return { rows, ordersChecked: orders.length, copies: invoiceCopies(fakturownia, invoices, orders, sources) };
}

const COPY_BATCH = 500;

// The invoices for the CRM's invoices page, each with the order it was issued for when BaseLinker
// knows it.
function invoiceCopies(fakturownia, baselinkerInvoices, orders, sources) {
  const orderOf = new Map(baselinkerInvoices.map((invoice) => [numberKey(invoice.number), invoice.order_id]));
  const ordersById = new Map(orders.map((order) => [order.order_id, order]));
  const account = fakturowniaAccount('main').url;
  const seenAt = new Date().toISOString();
  const byId = new Map(fakturownia.map((invoice) => [invoice.id, invoice]));
  // A correction belongs to the order of the invoice it changes.
  const orderFor = (invoice) => {
    const corrected = invoice.kind === 'correction' ? byId.get(invoice.invoice_id ?? invoice.from_invoice_id) : null;
    return ordersById.get(orderOf.get(numberKey(invoice.number)) ?? (corrected && orderOf.get(numberKey(corrected.number))));
  };
  return fakturownia.filter((invoice) => invoice.issue_date >= FRESH_START).map((invoice) => {
    const order = orderFor(invoice);
    const name = order && sources[`${order.order_source}:${order.order_source_id}`];
    return {
      id: invoice.id,
      number: invoice.number,
      kind: invoice.kind,
      issue_date: invoice.issue_date,
      buyer_name: invoice.buyer_name || [invoice.buyer_first_name, invoice.buyer_last_name].filter(Boolean).join(' ') || null,
      buyer_tax_no: invoice.buyer_tax_no || null,
      total: Number(invoice.price_gross) || 0,
      currency: invoice.currency || 'PLN',
      paid: invoice.status === 'paid',
      gov_status: invoice.gov_status || null,
      gov_id: invoice.gov_id || null,
      view_url: invoice.view_url || null,
      pdf_url: invoice.token ? `${account}/invoice/${invoice.token}.pdf` : null,
      corrects: invoice.kind === 'correction' ? byId.get(invoice.invoice_id ?? invoice.from_invoice_id)?.number ?? null : null,
      shop_id: order ? shopOf(order, name) : null,
      source: order ? sourceLabel(order, name) : null,
      external_id: order?.external_order_id || null,
      seen_at: seenAt,
    };
  });
}


async function saveCopies(db, copies) {
  for (let i = 0; i < copies.length; i += COPY_BATCH) {
    await db('POST', 'fakturownia_invoices?on_conflict=id', copies.slice(i, i + COPY_BATCH), 'resolution=merge-duplicates,return=minimal');
  }
  // Invoices in the period read that weren't seen this time were deleted in Fakturownia.
  if (!copies.length) return;
  const from = copies.reduce((min, copy) => (copy.issue_date < min ? copy.issue_date : min), copies[0].issue_date);
  await db('DELETE', `fakturownia_invoices?issue_date=gte.${from}&seen_at=lt.${encodeURIComponent(copies[0].seen_at)}`, undefined, 'return=minimal');
}

export async function runInvoiceCheck(db) {
  const save = (changes) =>
    db('POST', 'invoice_checks?on_conflict=id', { id: 1, ...changes }, 'resolution=merge-duplicates,return=minimal');
  try {
    // Nothing is written until everything loaded, so a failed read can't clear the list.
    const { rows, ordersChecked, copies } = await findMissing();
    if (rows.length) await db('POST', 'missing_invoices?on_conflict=order_id', rows, 'resolution=merge-duplicates,return=minimal');
    const keep = rows.length ? `order_id=not.in.(${rows.map((row) => row.order_id).join(',')})` : 'order_id=gte.0';
    await db('DELETE', `missing_invoices?${keep}`, undefined, 'return=minimal');
    await saveCopies(db, copies);
    await save({ finished_at: new Date().toISOString(), orders_checked: ordersChecked, error: null });
    console.log(`Invoice check done: ${ordersChecked} orders, ${rows.length} without an invoice.`);
  } catch (err) {
    console.error('Invoice check failed:', err.message);
    await save({ error: 'The invoice check could not finish.' }).catch(() => {});
  }
}
