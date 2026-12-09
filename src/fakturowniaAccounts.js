// Which Fakturownia accounts the bot works with. Admins set them in the CRM (Settings → Integrations): "main" is
// the real account (warehouse, invoice checks, WZ, KSeF status), "test" the separate one for test invoices.
// Tokens are kept encrypted in the database and only the bot can read them. While a slot isn't saved in the
// CRM, the server's .env values are used, so nothing changes until an admin saves one.
import { config } from './config.js';

const RELOAD_MS = 60 * 1000;
const CHECK_TIMEOUT_MS = 20 * 1000;

const trimUrl = (value) => (value ? value.replace(/\/+$/, '') : null);
const fromEnv = {
  main: {
    url: trimUrl(config.invoices.fakturowniaUrl || process.env.MAIN_FAKTUROWNIA_URL),
    token: config.invoices.fakturowniaToken || process.env.MAIN_FAKTUROWNIA_TOKEN || null,
  },
  test: { url: trimUrl(config.testInvoices.url), token: config.testInvoices.token },
};

// slot → { url, token, departmentId, warehouseId, source }
let saved = {};
let loadedAt = 0;
let unavailableLogged = false;
let checking = false;

/** The account a slot uses right now, or null when it isn't set anywhere. */
export function fakturownia(slot) {
  const account = saved[slot];
  if (account) return account;
  const env = fromEnv[slot];
  return env?.url && env?.token ? { url: env.url, token: env.token, departmentId: null, warehouseId: null, source: 'env' } : null;
}

const host = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

/** True when the test account would be the real one, which must never happen. */
export function testIsReal(testUrl = fakturownia('test')?.url) {
  const real = fakturownia('main')?.url;
  return Boolean(testUrl && real) && host(testUrl) === host(real);
}

/** Reads the accounts saved in the CRM. Before the CRM has them (migration not applied), .env stays in use. */
export async function loadFakturowniaAccounts(db, { force = false } = {}) {
  if (!force && Date.now() - loadedAt < RELOAD_MS) return;
  loadedAt = Date.now();
  try {
    const rows = await db('POST', 'rpc/fakturownia_account_secrets', {});
    const next = {};
    for (const row of rows ?? []) {
      if (!row.account_url || !row.token) continue;
      next[row.slot] = {
        url: trimUrl(row.account_url),
        token: row.token,
        departmentId: row.department_id,
        warehouseId: row.warehouse_id,
        source: 'crm',
      };
    }
    for (const slot of new Set([...Object.keys(saved), ...Object.keys(next)])) {
      if (saved[slot]?.url !== next[slot]?.url || saved[slot]?.token !== next[slot]?.token) {
        console.log(`Fakturownia ${slot}: ${next[slot] ? `${host(next[slot].url)} from the CRM settings` : 'server .env'}`);
      }
    }
    saved = next;
    unavailableLogged = false;
  } catch (err) {
    if (!unavailableLogged) console.error('Fakturownia settings not readable, using .env:', err.message.slice(0, 200));
    unavailableLogged = true;
  }
}

async function getJson(url, token, path) {
  const res = await fetch(`${url}/${path}?api_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  if (res.status === 401 || res.status === 403) throw new Error('Fakturownia refused the token. Check that it is the API token of this account.');
  if (res.status === 404) throw new Error('No Fakturownia account at this address. Check the account name.');
  if (!res.ok) throw new Error(`Fakturownia answered ${res.status}. Try again in a few minutes.`);
  try {
    return await res.json();
  } catch {
    throw new Error('Fakturownia did not answer with data. Check the account address.');
  }
}

/** Reads what the token can see. Only GET calls: nothing in the account changes. */
async function inspect(url, token) {
  const account = await getJson(url, token, 'account.json');
  const departments = (await getJson(url, token, 'departments.json'))
    .filter((item) => !item.deleted)
    .map((item) => ({ id: item.id, name: item.name || item.shortcut || `#${item.id}`, nip: item.tax_no || null, main: Boolean(item.main) }));
  const warehouses = (await getJson(url, token, 'warehouses.json'))
    .filter((item) => !item.deleted && item.active !== false)
    .map((item) => ({ id: item.id, name: item.name || `#${item.id}`, main: item.kind === 'main' }));
  const company = departments.find((item) => item.main) ?? departments[0];
  return {
    companyName: company?.name ?? account.name ?? null,
    companyNip: company?.nip ?? null,
    plan: account.plan ?? null,
    paidTo: /^\d{4}-\d{2}-\d{2}/.test(account.paid_to ?? '') ? account.paid_to.slice(0, 10) : null,
    departments,
    warehouses,
  };
}

/** Runs the checks admins asked for on the Integrations page. */
export async function runFakturowniaChecks(db) {
  if (checking) return;
  checking = true;
  try {
    const targets = await db('POST', 'rpc/fakturownia_check_targets', {});
    for (const target of targets ?? []) {
      let result;
      let error = null;
      try {
        if (target.slot === 'test' && testIsReal(target.url)) {
          throw new Error('This is the real Fakturownia account. Test invoices need a separate account.');
        }
        if (target.slot === 'main' && host(target.url) === host(fakturownia('test')?.url)) {
          throw new Error('This is the test Fakturownia account. Use the real account here.');
        }
        result = await inspect(trimUrl(target.url), target.token);
      } catch (err) {
        // Never pass Fakturownia's text on: its errors can repeat the token.
        error = err.name === 'TimeoutError' ? 'Fakturownia did not answer in time. Try again in a few minutes.'
          : err.message === 'fetch failed' ? 'Could not reach Fakturownia at this address. Check the account name.'
          : String(err.message || 'Check failed').replaceAll(target.token, '***').slice(0, 300);
      }
      await db('POST', 'rpc/finish_fakturownia_check', {
        p_slot: target.slot,
        p_secret: target.secret,
        p_ok: !error,
        p_error: error,
        p_company_name: result?.companyName ?? null,
        p_company_nip: result?.companyNip ?? null,
        p_plan: result?.plan ?? null,
        p_paid_to: result?.paidTo ?? null,
        p_departments: result?.departments ?? null,
        p_warehouses: result?.warehouses ?? null,
      });
      console.log(`Fakturownia ${target.slot} check: ${error ? 'failed' : 'ok'}${target.pending ? ' (new token)' : ''}`);
    }
    if (targets?.length) await loadFakturowniaAccounts(db, { force: true });
  } catch (err) {
    if (!/fakturownia_check_targets/.test(err.message)) console.error('Fakturownia check error:', err.message.slice(0, 200));
  } finally {
    checking = false;
  }
}
