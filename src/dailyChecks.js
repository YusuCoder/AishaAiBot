// The daily check: every morning after 7:00 Polish time, and whenever someone presses «Проверить
// сейчас», each shop gets a report of what would hurt it if missed. The findings come from the
// database (daily_check_findings) plus Fakturownia's KSeF status, read only; the AI just writes a
// short summary of what matters most.
import { config } from './config.js';
import { complete, translationEnabled } from './translate.js';

const START_HOUR = 7;
const KSEF_DAYS = 14;
// Fakturownia sends invoices to KSeF within minutes; a day later anything not «ok» is a problem.
const KSEF_GRACE_MS = 24 * 3_600_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
// Requested checks are looked for on every queue run; the morning schedule only now and then.
const SCHEDULE_EVERY_MS = 10 * 60_000;
let running = false;
let scheduledAt = 0;

const { fakturowniaUrl, fakturowniaToken } = config.invoices;

const warsawDay = (date = new Date()) => date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' });
const warsawHour = (date = new Date()) => Number(date.toLocaleString('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', hour12: false }));

// What each finding means, for the AI's summary.
const MEANINGS = {
  late: 'orders past their Allegro ship-by date, not handed to the courier',
  ship_today: 'orders to ship today, not packed yet',
  cancelled_with_label: 'cancelled orders that still have a shipping label (cancel the shipment)',
  parcel_problem: 'parcels the courier reports a problem with',
  parcel_not_picked_up: 'labels made over 48 hours ago with no courier scan',
  parcel_waiting_pickup: 'parcels waiting at a pickup point for over 3 days',
  invoice_requested_missing: 'paid orders without an invoice although the buyer asked for one',
  invoice_missing: 'paid orders without an invoice after 2 days',
  ksef: 'invoices not accepted by KSeF (Polish e-invoicing system)',
  refund_deadline: 'returns over 10 days old not finished: the legal refund limit is 14 days',
  dispute_waiting: 'disputes waiting for the seller over 24 hours',
  message_waiting: 'buyer messages unanswered over 24 hours',
  oversell: 'active offers showing more on Allegro than in the warehouse',
  colours_review: 'orders whose colours (from the buyer comment) need checking',
};

/** Invoices of the last two weeks that KSeF hasn't accepted. Fakturownia is only read. */
export async function ksefFinding() {
  if (!fakturowniaUrl || !fakturowniaToken) return null;
  const from = new Date(Date.now() - KSEF_DAYS * 86_400_000).toISOString().slice(0, 10);
  const to = new Date().toISOString().slice(0, 10);
  const bad = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await fetch(`${fakturowniaUrl.replace(/\/$/, '')}/invoices.json?period=more&date_from=${from}&date_to=${to}&per_page=${PAGE_SIZE}&page=${page}&api_token=${encodeURIComponent(fakturowniaToken)}`);
    if (!res.ok) throw new Error(`Fakturownia invoices answered ${res.status}`);
    const invoices = await res.json();
    for (const invoice of invoices) {
      const old = Date.now() - Date.parse(invoice.created_at ?? invoice.issue_date) > KSEF_GRACE_MS;
      if (old && invoice.gov_status !== 'ok') bad.push({ label: invoice.number, detail: invoice.gov_status || 'not sent' });
    }
    if (invoices.length < PAGE_SIZE) break;
  }
  return bad.length ? { key: 'ksef', group: 'invoices', severity: 'bad', count: bad.length, items: bad.slice(0, 15) } : null;
}

export async function summarize(shopName, findings) {
  if (!translationEnabled) return null;
  if (!findings.length) return null;
  const ordered = [...findings].sort((a, b) => (a.severity === 'bad' ? 0 : 1) - (b.severity === 'bad' ? 0 : 1));
  const lines = ordered.map((finding) => `- [${finding.severity}] count ${finding.count}: ${MEANINGS[finding.key] ?? finding.key}. Examples: ${finding.items.slice(0, 5).map((item) => item.label).join(', ')}`);
  return complete(
    `You write the morning summary of an Allegro shop's daily check for its staff, in ${config.openai.teamLanguage}.
At most 4 short sentences, written naturally. Findings marked [bad] come first, then [warning], but never write the words "bad", "warning" or their translations. Mention counts and a few order numbers. End with what to do first.
Keep each fact's meaning exactly as written: "paid orders without an invoice" means the buyer has paid and no invoice was issued yet, never "unpaid invoices".
Write every word in ${config.openai.teamLanguage}: the facts below are in English, translate them, never copy English text. Order numbers and product names stay as they are.
Plain text, no lists, no greeting. Only use the facts given.`,
    `Shop: ${shopName}\nFindings:\n${lines.join('\n')}`,
  );
}

async function runCheck(db, row, shopName, ksef) {
  const update = (changes) => db('PATCH', `daily_checks?id=eq.${row.id}`, changes, 'return=minimal');
  try {
    await update({ status: 'running' });
    const findings = (await db('POST', 'rpc/daily_check_findings', { shop: row.shop_id })) ?? [];
    if (ksef) findings.push(ksef);
    const summary = await summarize(shopName, findings).catch((err) => {
      console.error('Daily check summary not written:', err.message);
      return null;
    });
    await update({ status: 'done', findings, summary, finished_at: new Date().toISOString() });
  } catch (err) {
    console.error(`Daily check for ${row.shop_id} failed:`, err.message);
    await update({ status: 'failed', error: 'The check did not finish. Try again in a few minutes.', finished_at: new Date().toISOString() });
  }
}

/** Runs requested checks, and each shop's morning check once a day. */
export function runDailyChecks(db) {
  if (running) return;
  running = true;
  (async () => {
    const rows = await db('GET', 'daily_checks?status=eq.pending&select=id,shop_id&order=created_at&limit=5');
    const scheduleDue = Date.now() - scheduledAt > SCHEDULE_EVERY_MS;
    if (!rows.length && !scheduleDue) return;
    if (scheduleDue) scheduledAt = Date.now();
    const shops = new Map((await db('GET', 'shops?select=id,name')).map((shop) => [shop.id, shop.name]));
    if (scheduleDue && warsawHour() >= START_HOUR) {
      const since = new Date(Date.now() - 36 * 3_600_000).toISOString();
      const recent = await db('GET', `daily_checks?created_at=gte.${encodeURIComponent(since)}&requested_by=is.null&select=shop_id,created_at`);
      for (const shopId of shops.keys()) {
        const doneToday = recent.some((row) => row.shop_id === shopId && warsawDay(new Date(row.created_at)) === warsawDay());
        if (doneToday || rows.some((row) => row.shop_id === shopId)) continue;
        const [created] = await db('POST', 'daily_checks', { shop_id: shopId, status: 'pending', requested_by: null }, 'return=representation');
        rows.push(created);
      }
    }
    if (!rows.length) return;
    // One KSeF read serves every shop: Fakturownia is shared.
    const ksef = await ksefFinding().catch((err) => {
      console.error('KSeF check failed:', err.message);
      return null;
    });
    for (const row of rows) await runCheck(db, row, shops.get(row.shop_id) ?? row.shop_id, ksef);
  })()
    .catch((err) => console.error('Daily checks error:', err.message))
    .finally(() => (running = false));
}
