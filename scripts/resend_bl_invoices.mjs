// One-off: BaseLinker issued invoices that never reached Fakturownia (its API token was revoked on 5–7 Dec 2026).
// This rebuilds each one the way BaseLinker sends it and creates it in the real Fakturownia.
//
//   node scripts/resend_bl_invoices.mjs validate         compare our copy with invoices BaseLinker DID send (read only)
//   node scripts/resend_bl_invoices.mjs plan  <out.csv>  list what would be created (read only)
//   node scripts/resend_bl_invoices.mjs create <n|all>   create them (writes to Fakturownia, which sends them to KSeF)
//
// Needs BASELINKER_TOKEN in the env and the Fakturownia account: MAIN_FAKTUROWNIA_URL/TOKEN, or SUPABASE_URL +
// SUPABASE_SERVICE_ROLE_KEY to read it from the CRM settings. Never prints Fakturownia's answers unfiltered
// (they can repeat the token) and never prints buyer data.
import fs from 'node:fs';

const SERIES = 222036; // BaseLinker's invoice series (corrections and receipts are separate)
const FROM = '2026-12-05T00:00:00+01:00';
const VALIDATE_FROM = '2026-12-02T00:00:00+01:00';
const VALIDATE_TO = '2026-12-05T20:31:00+01:00';
const DEPARTMENT_ID = 1626777; // Uz Invest Sp. z o. o.
const WAREHOUSE_ID = 143677; // Przeclawska 5
const NOTE_TAG = 'BL'; // our copies carry "BL <invoice number>" so a second run never creates them twice

const env = { ...process.env };
try {
  for (const line of fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// BaseLinker allows 100 requests a minute per token, and the bot on the server uses the same token.
const BL_GAP_MS = 1200;
let lastBlCall = 0;
async function bl(method, params) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastBlCall + BL_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastBlCall = Date.now();
    const res = await fetch('https://api.baselinker.com/connector.php', {
      method: 'POST',
      headers: { 'X-BLToken': env.BASELINKER_TOKEN, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ method, parameters: JSON.stringify(params) }),
    });
    const body = await res.json();
    if (body.status === 'SUCCESS') return body;
    if (attempt < 5 && /limit|too many|blocked/i.test(`${body.error_code} ${body.error_message}`)) { await sleep(60000); continue; }
    throw new Error(`BaseLinker ${method}: ${body.error_code} ${body.error_message}`);
  }
}

let fk = null;
async function fakturownia() {
  if (fk) return fk;
  if (env.MAIN_FAKTUROWNIA_URL && env.MAIN_FAKTUROWNIA_TOKEN) return (fk = { url: env.MAIN_FAKTUROWNIA_URL.replace(/\/$/, ''), token: env.MAIN_FAKTUROWNIA_TOKEN });
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/fakturownia_account_secrets`, {
    method: 'POST', headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' }, body: '{}',
  });
  const main = (await res.json()).find((row) => row.slot === 'main');
  if (!main) throw new Error('No real Fakturownia account in the CRM settings');
  return (fk = { url: main.account_url.replace(/\/$/, ''), token: main.token });
}

async function fkGet(path, params = {}) {
  const { url, token } = await fakturownia();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${url}/${path}?${new URLSearchParams({ ...params, api_token: token })}`);
    if (res.ok) return res.json();
    if (attempt < 3 && (res.status === 429 || res.status >= 500)) { await sleep(3000 * (attempt + 1)); continue; }
    throw new Error(`Fakturownia GET ${path} → ${res.status}`);
  }
}

async function blInvoices(fromIso, toIso = null) {
  const out = new Map();
  let idFrom = 0;
  for (;;) {
    const { invoices } = await bl('getInvoices', { date_from: Math.floor(Date.parse(fromIso) / 1000), id_from: idFrom, get_external_invoices: true });
    for (const inv of invoices) if (inv.series_id === SERIES && (!toIso || inv.date_add * 1000 < Date.parse(toIso))) out.set(inv.invoice_id, inv);
    if (invoices.length < 100) break;
    idFrom = invoices.at(-1).invoice_id + 1;
  }
  return [...out.values()].sort((a, b) => a.invoice_id - b.invoice_id);
}

// Orders in pages of 100 (by confirmation date), not one request per order.
async function blOrders(ids, fromIso) {
  const wanted = new Set(ids);
  const out = new Map();
  let from = Math.floor(Date.parse(fromIso) / 1000) - 3 * 86400;
  for (let page = 0; page < 200 && out.size < wanted.size; page++) {
    const { orders } = await bl('getOrders', { date_confirmed_from: from, get_unconfirmed_orders: false });
    for (const order of orders) if (wanted.has(order.order_id)) out.set(order.order_id, order);
    if (orders.length < 100) break;
    from = orders.at(-1).date_confirmed;
  }
  for (const id of wanted) if (!out.has(id)) {
    const { orders } = await bl('getOrders', { order_id: id, get_unconfirmed_orders: true });
    if (orders[0]) out.set(id, orders[0]);
  }
  return out;
}

async function fkInvoices(fromDay, toDay) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await fkGet('invoices.json', { period: 'more', date_from: fromDay, date_to: toDay, include_positions: 'true', per_page: 100, page });
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

const warsawDay = (unix) => new Date(unix * 1000).toLocaleDateString('sv', { timeZone: 'Europe/Warsaw' });
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Which Fakturownia product BaseLinker used for a line, learned from the invoices it did send. */
function productIndex(pairs) {
  const byEan = new Map(), byName = new Map();
  for (const { blInv, fkInv } of pairs) {
    const positions = fkInv.positions ?? [];
    blInv.items.forEach((item, i) => {
      // Same place in the same invoice, or the same name.
      const pos = positions.length === blInv.items.length && positions[i]?.product_id ? positions[i]
        : positions.find((p) => norm(p.name) === norm(item.name) && p.product_id);
      if (!pos) return;
      const value = { product_id: pos.product_id, code: pos.code ?? null };
      if (item.ean) byEan.set(String(item.ean), value);
      byName.set(norm(item.name), value);
    });
  }
  return { byEan, byName };
}

const splitName = (full) => {
  const parts = String(full ?? '').trim().split(/\s+/);
  return parts.length > 1 ? { first: parts.slice(0, -1).join(' '), last: parts.at(-1) } : { first: parts[0] ?? '', last: '' };
};

/** The invoice the way BaseLinker sends it. */
function buildInvoice(inv, order, products) {
  const day = warsawDay(inv.date_add);
  // BaseLinker invoices a company only when there is a NIP; otherwise the person, by name.
  const company = Boolean(inv.invoice_nip);
  const person = splitName(inv.invoice_fullname);
  const missing = [];
  const positions = inv.items.map((item) => {
    const position = {
      name: item.name,
      quantity: item.quantity,
      quantity_unit: 'szt',
      tax: item.tax_rate,
      total_price_gross: Math.round(item.price_brutto * item.quantity * 100) / 100,
    };
    // Shipping lines are linked to a Fakturownia product too (a service), learned by name.
    const product = (!item.is_shipment && item.ean && products.byEan.get(String(item.ean))) || products.byName.get(norm(item.name));
    if (product) position.product_id = product.product_id;
    else if (!item.is_shipment) missing.push(item.name); // shipping without a product is just a service line
    return position;
  });
  const invoice = {
    kind: 'vat',
    issue_date: day,
    sell_date: warsawDay(inv.date_sell || inv.date_add),
    place: 'Warszawa',
    department_id: DEPARTMENT_ID,
    warehouse_id: WAREHOUSE_ID,
    seller_person: inv.issuer || undefined,
    payment_type: inv.payment,
    status: 'paid',
    paid: inv.total_price_brutto,
    paid_date: day,
    currency: inv.currency,
    lang: 'pl',
    buyer_name: company ? (inv.invoice_company || inv.invoice_fullname) : (inv.invoice_fullname || inv.invoice_company),
    buyer_company: company,
    buyer_tax_no: inv.invoice_nip || undefined,
    buyer_first_name: company ? undefined : person.first,
    buyer_last_name: company ? undefined : person.last,
    buyer_street: inv.invoice_address,
    buyer_post_code: inv.invoice_postcode,
    buyer_city: inv.invoice_city,
    buyer_country: inv.invoice_country_code || 'PL',
    buyer_email: order?.email || undefined,
    buyer_phone: order?.phone ? String(order.phone).replace(/^\+/, '') : undefined,
    // No recipient (odbiorca): sent this way, Fakturownia adds it to KSeF as a third party that needs a NIP, and
    // KSeF refuses the invoice ("Odbiorca - NIP - pole nie może być puste"). It isn't needed on these invoices.
    internal_note: `${NOTE_TAG} ${inv.number} (${inv.order_id})`,
    positions,
  };
  return { invoice, missing };
}

/** Field-by-field comparison with what BaseLinker actually created. */
function compare(ours, theirs) {
  const diffs = [];
  const eq = (field, a, b) => { if (norm(a) !== norm(b)) diffs.push(field); };
  for (const f of ['issue_date', 'sell_date', 'payment_type', 'currency', 'buyer_name', 'buyer_street', 'buyer_post_code', 'buyer_city', 'buyer_country', 'buyer_email', 'buyer_phone', 'place', 'seller_person']) eq(f, ours[f], theirs[f]);
  eq('buyer_tax_no', ours.buyer_tax_no ?? '', theirs.buyer_tax_no ?? '');
  eq('department_id', ours.department_id, theirs.department_id);
  eq('warehouse_id', ours.warehouse_id, theirs.warehouse_id);
  // BaseLinker sent about a third as "issued" although they were prepaid; ours are all "paid".

  if (Math.abs(Number(ours.paid) - Number(theirs.price_gross)) > 0.01) diffs.push('total');
  const tp = theirs.positions ?? [];
  if (ours.positions.length !== tp.length) diffs.push('positions_count');
  else ours.positions.forEach((p, i) => {
    const t = tp[i];
    if (norm(p.name) !== norm(t.name)) diffs.push('position_name');
    if (Number(p.quantity) !== Number(t.quantity)) diffs.push('position_qty');
    if (String(p.tax) !== String(t.tax)) diffs.push('position_tax');
    if (Math.abs(p.total_price_gross - Number(t.total_price_gross)) > 0.011) diffs.push('position_gross');
    if ((p.product_id ?? null) !== (t.product_id ?? null)) diffs.push(p.product_id ? 'position_product' : 'position_product_missing');
  });
  return diffs;
}

async function loadPairs(fromIso = VALIDATE_FROM) {
  const invoices = (await blInvoices(fromIso, VALIDATE_TO)).filter((inv) => inv.external_id);
  const fkList = await fkInvoices(new Date(Date.parse(fromIso) - 86400000).toISOString().slice(0, 10), '2026-12-05');
  const byId = new Map(fkList.map((inv) => [String(inv.id), inv]));
  return invoices.map((blInv) => ({ blInv, fkInv: byId.get(String(blInv.external_id)) })).filter((p) => p.fkInv);
}

async function validate() {
  const pairs = await loadPairs();
  const products = productIndex(pairs);
  const orders = await blOrders([...new Set(pairs.map((p) => p.blInv.order_id))], VALIDATE_FROM);
  const counts = {}; let clean = 0;
  for (const { blInv, fkInv } of pairs) {
    const { invoice } = buildInvoice(blInv, orders.get(blInv.order_id), products);
    const diffs = compare(invoice, fkInv);
    if (!diffs.length) clean++;
    for (const d of new Set(diffs)) counts[d] = (counts[d] ?? 0) + 1;
  }
  console.log(`Compared ${pairs.length} invoices BaseLinker sent: ${clean} identical.`);
  console.log('Fields that differ (invoices):', counts);
  console.log(`Product links learned: ${products.byEan.size} by EAN, ${products.byName.size} by name.`);
}

/** BaseLinker invoices with no copy in Fakturownia: not sent by BaseLinker, not created by an earlier run. */
async function missingInvoices() {
  const invoices = (await blInvoices(FROM)).filter((inv) => !inv.external_id);
  const existing = await fkInvoices('2026-12-04', new Date().toISOString().slice(0, 10));
  // Our copies note "BL <number> (<order>)"; BaseLinker's own note " (<order>)". Either means it is there.
  const doneNumbers = new Set(), doneOrders = new Set();
  for (const inv of existing) {
    const note = inv.internal_note ?? '';
    const ours = note.match(new RegExp(`${NOTE_TAG} (\\S+)`));
    if (ours) doneNumbers.add(ours[1]);
    const order = note.match(/\((\d+)\)/);
    if (order && inv.kind === 'vat') doneOrders.add(Number(order[1]));
  }
  const skipped = invoices.filter((inv) => doneNumbers.has(inv.number) || doneOrders.has(inv.order_id));
  if (skipped.length) console.log(`Skipped ${skipped.length} that already have an invoice in Fakturownia.`);
  return invoices.filter((inv) => !doneNumbers.has(inv.number) && !doneOrders.has(inv.order_id));
}

// Product links are learned from a month of invoices BaseLinker did send.
const LEARN_FROM = '2026-11-06T00:00:00+01:00';

/** Fakturownia's own products, for lines BaseLinker never invoiced before: matched by EAN, then exact name. */
async function addCatalogue(products) {
  for (let page = 1; page <= 30; page++) {
    const batch = await fkGet('products.json', { page, per_page: 100 });
    for (const product of batch) {
      if (product.deleted) continue;
      const value = { product_id: product.id, code: product.code ?? null };
      const ean = String(product.ean_code ?? '').replace(/\s+/g, '');
      if (ean && !products.byEan.has(ean)) products.byEan.set(ean, value);
      if (product.name && !products.byName.has(norm(product.name))) products.byName.set(norm(product.name), value);
    }
    if (batch.length < 100) break;
  }
}

async function prepare() {
  const pairs = await loadPairs(LEARN_FROM);
  const products = productIndex(pairs);
  await addCatalogue(products);
  const missing = await missingInvoices();
  const orders = await blOrders([...new Set(missing.map((inv) => inv.order_id))], FROM);
  return missing.map((inv) => ({ inv, ...buildInvoice(inv, orders.get(inv.order_id), products), hasOrder: orders.has(inv.order_id) }));
}

async function plan(outFile) {
  const items = await prepare();
  const rows = items.map(({ inv, invoice, missing, hasOrder }) => [
    inv.number, warsawDay(inv.date_add), inv.order_id, invoice.buyer_company ? 'company (NIP)' : 'person',
    invoice.positions.length, inv.total_price_brutto.toFixed(2).replace('.', ','), inv.currency, inv.payment,
    missing.length ? `NO PRODUCT LINK: ${missing.length}` : 'ok', hasOrder ? '' : 'order not found',
  ].join(';'));
  fs.writeFileSync(outFile, 'sep=;\nBaseLinker invoice;Issue date;BaseLinker order;Buyer;Lines;Gross;Currency;Payment;Products;Note\n' + rows.join('\n') + '\n');
  const total = items.reduce((sum, { inv }) => sum + inv.total_price_brutto, 0);
  const byDay = {}; for (const { inv } of items) byDay[warsawDay(inv.date_add)] = (byDay[warsawDay(inv.date_add)] ?? 0) + 1;
  console.log(`Would create ${items.length} invoices, ${total.toFixed(2)} gross:`, byDay);
  for (const x of items.filter((x) => x.missing.length)) console.log('  no link:', x.inv.number, '·', x.missing.join(' | '), '· ean', x.inv.items.filter((i) => x.missing.includes(i.name)).map((i) => i.ean || '-').join(','));
  console.log('Companies (NIP):', items.filter((x) => x.invoice.buyer_company).length,
    '· without a product link:', items.filter((x) => x.missing.length).length,
    '· order not found:', items.filter((x) => !x.hasOrder).length,
    '· currencies:', [...new Set(items.map((x) => x.inv.currency))].join(','));
}

async function diagnose() {
  const pairs = await loadPairs();
  const products = productIndex(pairs);
  const orders = await blOrders([...new Set(pairs.map((p) => p.blInv.order_id))], VALIDATE_FROM);
  const shape = (v) => String(v ?? '').replace(/\d/g, '9').replace(/[a-ząćęłńóśźż]/gi, 'a').replace(/a+/g, 'a');
  const seen = {};
  const note = (k, v) => { seen[k] ??= {}; seen[k][v] = (seen[k][v] ?? 0) + 1; };
  for (const { blInv, fkInv } of pairs) {
    const order = orders.get(blInv.order_id);
    const { invoice } = buildInvoice(blInv, order, products);
    note('phone ours→theirs', `${shape(invoice.buyer_phone)} → ${shape(fkInv.buyer_phone)}`);
    if (norm(invoice.status) !== norm(fkInv.status)) note('status', `${blInv.payment} · ours ${invoice.status} → ${fkInv.status} · paid ${fkInv.paid}`);
    if (norm(invoice.buyer_email) !== norm(fkInv.buyer_email)) note('email', `ours ${invoice.buyer_email ? 'set' : 'empty'} theirs ${fkInv.buyer_email ? 'set' : 'empty'} · same as invoice_email? ${norm(fkInv.buyer_email) === norm(order?.invoice_email ?? '')}`);
    if (norm(invoice.buyer_name) !== norm(fkInv.buyer_name)) note('name', `company ${invoice.buyer_company} · theirs = invoice_company? ${norm(fkInv.buyer_name) === norm(blInv.invoice_company)} · = fullname? ${norm(fkInv.buyer_name) === norm(blInv.invoice_fullname)} · = delivery? ${norm(fkInv.buyer_name) === norm(order?.delivery_fullname)}`);
    if (norm(invoice.buyer_street) !== norm(fkInv.buyer_street)) note('street', `theirs = delivery_address? ${norm(fkInv.buyer_street) === norm(order?.delivery_address)} · = invoice_address on order? ${norm(fkInv.buyer_street) === norm(order?.invoice_address)}`);
    (fkInv.positions ?? []).forEach((t, i) => { const p = invoice.positions[i]; if (t.product_id && p && !p.product_id) note('product miss', `ean ${blInv.items[i]?.ean ? 'yes' : 'no'} · name in index? ${products.byName.has(norm(blInv.items[i]?.name))}`); });
  }
  for (const { blInv, fkInv } of pairs) {
    const order = orders.get(blInv.order_id);
    note('status by shop/time', `${fkInv.status} · source ${order?.order_source_id} · created ${fkInv.created_at?.slice(11,13)}h · paid_date ${fkInv.paid_date ? 'set' : 'empty'} · issue=created day ${fkInv.issue_date === fkInv.created_at?.slice(0,10)}`);
    note('recipient', `recipient=delivery name ${norm(fkInv.recipient_name) === norm(order?.delivery_fullname)} · recipient street=delivery ${norm(fkInv.recipient_street) === norm(order?.delivery_address)} · recipient street=buyer ${norm(fkInv.recipient_street) === norm(fkInv.buyer_street)} · has recipient ${Boolean(fkInv.recipient_name)}`);
    note('status vs order', `${fkInv.status} · payment_done=${Number(order?.payment_done) >= blInv.total_price_brutto - 0.01 ? 'full' : Number(order?.payment_done) > 0 ? 'part' : 'none'} · cod ${order?.payment_method_cod} · status ${order?.order_status_id}`);
    const { invoice } = buildInvoice(blInv, order, products);
    if (invoice.buyer_company) note('company', `fk.buyer_company ${fkInv.buyer_company} · fk nip ${fkInv.buyer_tax_no ? 'set' : 'empty'} · bl nip ${blInv.invoice_nip ? 'set' : 'empty'} · bl company ${blInv.invoice_company ? 'set' : 'empty'} · fk name=company ${norm(fkInv.buyer_name) === norm(blInv.invoice_company)} · fk name=fullname ${norm(fkInv.buyer_name) === norm(blInv.invoice_fullname)} · recipient=company ${norm(fkInv.recipient_name) === norm(blInv.invoice_company)}`);
    if (norm(invoice.buyer_email) !== norm(fkInv.buyer_email) && fkInv.buyer_email) note('email domains', `${String(invoice.buyer_email).split('@')[1]} → ${String(fkInv.buyer_email).split('@')[1]} · theirs = order.email? ${norm(fkInv.buyer_email) === norm(order?.email)}`);
    if (norm(invoice.buyer_street) !== norm(fkInv.buyer_street)) note('street shape', `${shape(invoice.buyer_street)} → ${shape(fkInv.buyer_street)} | city ${shape(invoice.buyer_city)} → ${shape(fkInv.buyer_city)}`);
  }
  for (const k of Object.keys(seen)) delete seen[k];
  for (const { fkInv } of pairs) for (const f of ['buyer_tax_no_kind', 'buyer_company', 'lang', 'place', 'payment_to_kind', 'income', 'exchange_kind', 'invoice_template_id', 'split_payment', 'use_oss', 'reverse_charge', 'show_discount', 'seller_person', 'kind']) note('FIELD ' + f, String(fkInv[f]));
  for (const { blInv, fkInv } of pairs) {
    const order = orders.get(blInv.order_id);
    note('STATUS', `${fkInv.status} · source ${order?.order_source_id} · ${order?.order_source}`); note('ISSUED_HOUR', `${fkInv.status} ${fkInv.created_at?.slice(11,13)}`);
    const tp = fkInv.positions ?? [];
    blInv.items.forEach((item, i) => {
      if (item.is_shipment) return;
      const hit = (item.ean && products.byEan.get(String(item.ean))) || products.byName.get(norm(item.name));
      if (hit) return;
      const same = tp.length === blInv.items.length;
      note('MISS', `lengths equal ${same} · fk pos product ${same ? Boolean(tp[i]?.product_id) : '?'} · fk name eq ${same ? norm(tp[i]?.name) === norm(item.name) : '?'} · bl ${blInv.items.length} fk ${tp.length} · price ${item.price_brutto > 0}`);
    });
    if (norm(fkInv.recipient_name) !== norm(order?.delivery_fullname)) note('RECIPIENT', `= delivery_company ${norm(fkInv.recipient_name) === norm(order?.delivery_company)} · delivery_company set ${Boolean(order?.delivery_company)} · = buyer_name ${norm(fkInv.recipient_name) === norm(fkInv.buyer_name)}`);
  }
  for (const [k, v] of Object.entries(seen)) console.log(k, Object.entries(v).sort((a, b) => b[1] - a[1]).slice(0, 6));
}

/** Creates the invoices one by one; stops at the first refusal. Results go to resend_results.csv. */
async function create(limitArg, outFile) {
  const items = await prepare();
  const blocked = items.filter((x) => x.missing.length);
  if (blocked.length) throw new Error(`${blocked.length} invoices have product lines without a Fakturownia product. Nothing created.`);
  const limit = limitArg === 'all' ? items.length : Number(limitArg);
  if (!limit) throw new Error('Say how many: create 1, or create all');
  const { url, token } = await fakturownia();
  const results = [];
  for (const { inv, invoice } of items.slice(0, limit)) {
    const res = await fetch(`${url}/invoices.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ api_token: token, invoice }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) {
      const reason = JSON.stringify(body.message ?? body.code ?? body).replaceAll(token, '***').slice(0, 300);
      console.error(`Refused ${inv.number}: ${res.status} ${reason}`);
      break;
    }
    results.push([inv.number, inv.order_id, body.number, body.id, body.issue_date, body.price_gross].join(';'));
    console.log(`${inv.number} → ${body.number} (id ${body.id})`);
    fs.writeFileSync(outFile, 'sep=;\nBaseLinker invoice;BaseLinker order;Fakturownia number;Fakturownia id;Issue date;Gross\n' + results.join('\n') + '\n');
    await sleep(600);
  }
  console.log(`Created ${results.length} of ${limit}.`);
}

const mode = process.argv[2];
if (mode === 'validate') await validate();
else if (mode === 'diagnose') await diagnose();
else if (mode === 'plan') await plan(process.argv[3] ?? 'resend_plan.csv');
else if (mode === 'create') await create(process.argv[3], process.argv[4] ?? 'resend_results.csv');
else console.log('usage: validate | plan <out.csv> | create <n|all>');
