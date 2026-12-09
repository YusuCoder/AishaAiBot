// Each shop's Allegro login, managed from the CRM (Settings → Integrations) instead of links in Telegram.
// Connect/Reconnect: the bot asks Allegro for an approval link, shows it in the CRM and keeps asking Allegro
// whether it was approved. A new login only replaces the old one once it is approved in the right account, so a
// reconnect never breaks a working shop and a shop can't end up on another shop's (or a stranger's) account.
// Tokens stay in data/state.json on this server; the CRM only sees the account name and status.
import { createAllegro, pollDeviceLogin, startDeviceLogin, tokenScopes } from './allegro.js';
import { store } from './store.js';

const SLOW_DOWN_MS = 5000;

let ctx = null; // { db, shops, primaryShop, primaryClient, notify }
const names = new Map(); // shop id → name
const logins = new Map(); // shop id → { deviceCode, expiresAt, intervalMs, nextPollAt }
const lostNotified = new Set();
let running = false;

const now = () => new Date().toISOString();

function holder(shopId) {
  return shopId === ctx.primaryShop
    ? { get: () => store.tokens, set: (tokens) => store.setTokens(tokens) }
    : { get: () => store.shopTokens(shopId), set: (tokens) => store.setShopTokens(shopId, tokens) };
}

const clientFor = (shopId) => (shopId === ctx.primaryShop ? ctx.primaryClient : createAllegro(holder(shopId)));

const update = (shopId, changes) =>
  ctx.db('PATCH', `allegro_connections?shop_id=eq.${encodeURIComponent(shopId)}`, { ...changes, updated_at: now() }, 'return=minimal');

const log = (shopId, action, detail = null) =>
  ctx.db('POST', 'integration_changes', { integration: 'allegro', slot: shopId, action, detail }, 'return=minimal')
    .catch((err) => console.error('Integration log not written:', err.message.slice(0, 200)));

/** Errors shown in the CRM: Allegro's answers can be long, and are never secret, but keep them short. */
const shortError = (err) => String(err?.message || 'Something went wrong').slice(0, 300);

/** A shop whose login Allegro ended (refresh refused): out of the working shops, shown as lost, told once. */
async function markLost(shopId) {
  ctx.shops.delete(shopId);
  await update(shopId, { status: 'lost', connect_error: 'Allegro ended this login. Press Reconnect.' });
  if (!lostNotified.has(shopId)) {
    lostNotified.add(shopId);
    await ctx.notify(`⚠️ Магазин ${names.get(shopId) ?? shopId} отключился от Allegro. Подключите его заново в CRM: Настройки → Интеграции.`).catch(() => {});
    await log(shopId, 'login_lost');
  }
}

/**
 * Connects the shops at start. Returns false when the CRM has no allegro_connections table yet (migration not
 * applied), so the caller can fall back to the old Telegram links.
 */
export async function startAllegroConnections(context) {
  ctx = context;
  let rows;
  try {
    rows = await ctx.db('GET', 'allegro_connections?select=shop_id,status');
  } catch (err) {
    console.error('Allegro connections not readable, using Telegram links:', err.message.slice(0, 200));
    return false;
  }
  const statusOf = new Map(rows.map((row) => [row.shop_id, row.status]));

  for (const shop of await ctx.db('GET', 'shops?select=id,name')) {
    names.set(shop.id, shop.name);
    if (!statusOf.has(shop.id)) {
      await ctx.db('POST', 'allegro_connections?on_conflict=shop_id', { shop_id: shop.id }, 'resolution=ignore-duplicates,return=minimal');
    }
    // A connect that was waiting when the bot stopped gets a fresh link.
    const waiting = ['connecting', 'waiting'].includes(statusOf.get(shop.id));
    if (waiting) await update(shop.id, { status: 'connecting', link: null, link_expires_at: null });

    if (!holder(shop.id).get()) {
      if (!waiting) await update(shop.id, { status: 'not_connected' });
      await ctx.notify(`⚠️ Магазин ${shop.name} не подключён к Allegro. Подключите его в CRM: Настройки → Интеграции.`).catch(() => {});
      continue;
    }
    const client = clientFor(shop.id);
    ctx.shops.set(shop.id, { ...shop, allegro: client });
    try {
      const me = await client.me();
      await update(shop.id, {
        ...(waiting ? {} : { status: 'connected', connect_error: null }),
        account_id: String(me.id), account_login: me.login, scopes: tokenScopes(holder(shop.id).get().accessToken),
        check_status: 'ok', check_error: null, checked_at: now(),
      });
    } catch (err) {
      if (!holder(shop.id).get()) await markLost(shop.id);
      else console.error(`Shop ${shop.id} login not checked at start:`, err.message.slice(0, 200));
    }
  }
  console.log('Allegro connections managed in the CRM.');
  return true;
}

/** An approved login: kept only if it is this shop's account and no other shop's. */
async function finish(row, tokens) {
  const shopId = row.shop_id;
  const name = names.get(shopId) ?? shopId;
  const temp = { value: tokens };
  const me = await createAllegro({ get: () => temp.value, set: (value) => (temp.value = value) }).me();
  const accountId = String(me.id);

  if (row.account_id && row.account_id !== accountId) {
    console.log(`Shop ${shopId}: approved in ${me.login}, expected ${row.account_login}`);
    throw new Error("The approval was given in another Allegro account. Log in to Allegro with this shop's account and press Connect again.");
  }
  const [other] = await ctx.db('GET', `allegro_connections?account_id=eq.${encodeURIComponent(accountId)}&shop_id=neq.${encodeURIComponent(shopId)}&select=shop_id`);
  if (other) {
    console.log(`Shop ${shopId}: approved in ${me.login}, which is ${other.shop_id}`);
    throw new Error("This Allegro account is already connected to another shop. Log in to Allegro with this shop's account and press Connect again.");
  }

  holder(shopId).set(temp.value);
  if (!ctx.shops.has(shopId)) ctx.shops.set(shopId, { id: shopId, name, allegro: clientFor(shopId) });
  lostNotified.delete(shopId);
  await update(shopId, {
    status: 'connected', status_before: null, account_id: accountId, account_login: me.login,
    link: null, link_expires_at: null, connect_error: null, connect_requested_at: null, connected_at: now(),
    scopes: tokenScopes(temp.value.accessToken), check_status: 'ok', check_error: null, checked_at: now(),
  });
  await log(shopId, 'connected', me.login);
  await ctx.notify(`✅ Магазин ${name} подключён к Allegro (аккаунт ${me.login}).`).catch(() => {});
}

async function giveUp(row, message) {
  logins.delete(row.shop_id);
  await update(row.shop_id, {
    status: row.status_before ?? 'not_connected', status_before: null,
    link: null, link_expires_at: null, connect_requested_at: null, connect_error: message,
  });
  await log(row.shop_id, 'connect_failed', message.slice(0, 200));
}

async function advanceLogin(row) {
  if (row.status === 'connecting' || !logins.has(row.shop_id)) {
    const login = await startDeviceLogin();
    logins.set(row.shop_id, { ...login, nextPollAt: Date.now() + login.intervalMs });
    await update(row.shop_id, { status: 'waiting', link: login.link, link_expires_at: new Date(login.expiresAt).toISOString() });
    return;
  }
  const login = logins.get(row.shop_id);
  if (Date.now() > login.expiresAt) return giveUp(row, 'The approval link expired. Press Connect again.');
  if (Date.now() < login.nextPollAt) return;
  try {
    const answer = await pollDeviceLogin(login.deviceCode);
    if (answer.pending) {
      if (answer.slowDown) login.intervalMs += SLOW_DOWN_MS;
      login.nextPollAt = Date.now() + login.intervalMs;
      return;
    }
    logins.delete(row.shop_id);
    await finish(row, answer.tokens);
  } catch (err) {
    await giveUp(row, shortError(err));
  }
}

async function check(row) {
  const shopId = row.shop_id;
  const shop = ctx.shops.get(shopId);
  if (!shop || !holder(shopId).get()) {
    await update(shopId, { check_status: 'failed', check_error: 'This shop is not connected to Allegro.', checked_at: now() });
    return;
  }
  try {
    const me = await shop.allegro.me();
    await shop.allegro.canReadOrders();
    await update(shopId, {
      check_status: 'ok', check_error: null, checked_at: now(), account_login: me.login,
      scopes: tokenScopes(holder(shopId).get().accessToken),
    });
  } catch (err) {
    if (!holder(shopId).get()) return markLost(shopId);
    await update(shopId, { check_status: 'failed', check_error: shortError(err), checked_at: now() });
  }
}

/** Called from the CRM queue every few seconds. */
export async function runAllegroConnections() {
  if (!ctx || running) return;
  running = true;
  try {
    // Logins Allegro ended since the last turn.
    for (const shopId of [...ctx.shops.keys()]) if (!holder(shopId).get()) await markLost(shopId);

    const rows = await ctx.db('GET', 'allegro_connections?or=(status.in.(connecting,waiting),check_status.eq.checking)&select=*');
    const active = new Set(rows.filter((row) => ['connecting', 'waiting'].includes(row.status)).map((row) => row.shop_id));
    // Cancelled in the CRM: forget the link.
    for (const shopId of [...logins.keys()]) if (!active.has(shopId)) logins.delete(shopId);

    for (const row of rows) {
      try {
        if (active.has(row.shop_id)) await advanceLogin(row);
        if (row.check_status === 'checking') await check(row);
      } catch (err) {
        console.error(`Allegro connection ${row.shop_id}:`, shortError(err));
        if (row.status === 'connecting') await giveUp(row, shortError(err));
      }
    }
  } catch (err) {
    console.error('Allegro connections error:', shortError(err));
  } finally {
    running = false;
  }
}
