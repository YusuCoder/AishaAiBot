// Connects the bot to the web CRM. The bot stays the only program talking to Allegro, because a
// second one would invalidate its login. It copies conversations to Supabase, then carries out
// what staff ask for there: AI drafts, approved replies and translations.
import { config } from './config.js';
import { allegro, createAllegro } from './allegro.js';
import { store } from './store.js';
import { composeReply, translateForTeam, translationEnabled } from './translate.js';
import { runListingAudit } from './listings.js';
import { invoiceCheckEnabled, runInvoiceCheck } from './invoices.js';
import { ordersEnabled, syncOrders } from './orders.js';
import { syncReturns } from './returns.js';
import { runRequestedImport, syncProducts } from './products.js';
import { syncCatalog } from './catalog.js';
import { runRequestedStockSync, syncWarehouseQuietly, warehouseEnabled } from './warehouse.js';
import { runAllegroActions } from './shipping.js';
import { readChoices, runChoiceDrafts } from './choices.js';
import { runDailyChecks } from './dailyChecks.js';
import { invoiceToolsEnabled, runInvoiceToolJobs } from './invoiceTools.js';
import { syncInvoicePayments, createRequestedCorrections, createRequestedTestInvoices, queueAutomaticTestInvoices, testInvoicesEnabled } from './testInvoices.js';
import { loadFakturowniaAccounts, runFakturowniaChecks } from './fakturowniaAccounts.js';
import { runAllegroConnections, startAllegroConnections } from './allegroConnections.js';

const { url, serviceKey } = config.supabase;
const ISSUE_PREFIX = 'issue:';
const QUEUE_INTERVAL_MS = 3000;
const INVOICE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const ORDER_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const PRODUCT_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const CATALOG_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const WAREHOUSE_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const NOT_CONNECTED = 'This shop is not connected to Allegro yet.';
const AUTHORS = { BUYER: 'buyer', SELLER: 'seller' };

export const crmEnabled = Boolean(url && serviceKey);

// Connected shops by id. A reply only ever goes out through its own shop's login.
const shops = new Map();

async function db(method, path, body, prefer) {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Supabase ${method} ${path} → ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

const upsertConversation = (row) =>
  db('POST', 'conversations?on_conflict=id', row, 'resolution=merge-duplicates,return=minimal');

// ignore-duplicates keeps translations already stored on existing messages.
const insertMessages = (rows) =>
  rows.length
    ? db('POST', 'conversation_messages?on_conflict=id', rows, 'resolution=ignore-duplicates,return=minimal')
    : null;

const summary = (messages) => {
  const last = messages.at(-1);
  return {
    last_message_at: last?.sent_at ?? null,
    last_message_preview: last?.body.slice(0, 160) ?? null,
    last_from_buyer: last?.author === 'buyer',
  };
};

// ---------- Copy from Allegro ----------

async function storeThread(shop, thread, known) {
  const allegroMessages = (await shop.allegro.listMessages(thread.id)).reverse();
  const messages = allegroMessages.map((m) => ({
    id: m.id,
    conversation_id: thread.id,
    author: m.author?.isInterlocutor ? 'buyer' : 'seller',
    body: m.text ?? '',
    attachments: (m.attachments ?? []).map((a) => a.fileName),
    sent_at: m.createdAt,
  }));

  const offerId = allegroMessages.findLast((m) => m.relatesTo?.offer?.id)?.relatesTo.offer.id;
  const orderId = allegroMessages.findLast((m) => m.relatesTo?.order?.id)?.relatesTo.order.id;
  const newestAt = Date.parse(messages.at(-1)?.sent_at ?? 0);
  const newFromBuyer = messages.some((m) => m.author === 'buyer' && Date.parse(m.sent_at) > known);

  await upsertConversation({
    id: thread.id,
    shop_id: shop.id,
    kind: 'message',
    buyer_login: thread.interlocutor?.login ?? 'Buyer',
    ...(offerId ? { offer_id: offerId, offer_title: await shop.allegro.offerTitle(offerId) } : {}),
    ...(orderId ? { order_id: orderId } : {}),
    ...summary(messages),
    // First copy: trust Allegro's unread flag rather than marking old history as new.
    ...(known ? (newFromBuyer ? { is_unread: true } : {}) : { is_unread: !thread.read && newestAt > 0 }),
  });
  await insertMessages(messages);
}

async function storeIssue(shop, issue, seenAt) {
  const isNew = seenAt === null;
  const id = ISSUE_PREFIX + issue.id;
  const chat = await shop.allegro.issueChat(issue.id);
  const messages = chat.map((m) => ({
    id: m.id,
    conversation_id: id,
    author: AUTHORS[m.author?.role] ?? 'allegro',
    body: m.text ?? '',
    attachments: (m.attachments ?? []).map((a) => a.fileName ?? 'attachment'),
    sent_at: m.createdAt,
  }));

  const order = isNew && issue.checkoutForm?.id ? await shop.allegro.order(issue.checkoutForm.id) : null;
  const lastAt = issue.chat?.lastMessage?.createdAt;
  const newMessage = messages.some((m) => Date.parse(m.sent_at) > seenAt);
  const awaitingReply = issue.chat?.lastMessage?.status !== 'SELLER_REPLIED' && Boolean(issue.currentState?.chatActive);

  await upsertConversation({
    id,
    shop_id: shop.id,
    kind: issue.type === 'CLAIM' ? 'complaint' : 'dispute',
    buyer_login: issue.buyer?.login ?? 'Buyer',
    subject: issue.subject,
    order_id: issue.checkoutForm?.id ?? null,
    status: issue.currentState?.status ?? null,
    due_date: issue.currentState?.chatActive ? (issue.currentState?.statusDueDate ?? null) : null,
    ...(order?.lineItems?.[0] ? { offer_title: order.lineItems[0].offer?.name, offer_id: order.lineItems[0].offer?.id } : {}),
    ...summary(messages),
    // The list's time runs slightly ahead of the chat's. Keeping it stops every sync looking like a change.
    ...(lastAt ? { last_message_at: lastAt } : {}),
    // Only something new can make it unread, so staff reading it stays read.
    ...(isNew || newMessage ? { is_unread: awaitingReply } : {}),
  });
  await insertMessages(messages);
}

async function syncShop(shop) {
  const rows = await db('GET', `conversations?shop_id=eq.${shop.id}&select=id,last_message_at,status`);
  const known = new Map(rows.map((row) => [row.id, row]));

  for (const thread of await shop.allegro.listThreads()) {
    const row = known.get(thread.id);
    const seenAt = row?.last_message_at ? Date.parse(row.last_message_at) : 0;
    if (!row || Date.parse(thread.lastMessageDateTime) > seenAt) await storeThread(shop, thread, seenAt);
  }

  for (const issue of await shop.allegro.listIssues()) {
    const row = known.get(ISSUE_PREFIX + issue.id);
    const lastAt = issue.chat?.lastMessage?.createdAt;
    const changed =
      !row ||
      row.status !== (issue.currentState?.status ?? null) ||
      (lastAt && Date.parse(lastAt) > Date.parse(row.last_message_at ?? 0));
    if (changed) await storeIssue(shop, issue, row ? Date.parse(row.last_message_at ?? 0) : null);
  }
}

async function syncConversations() {
  for (const shop of shops.values()) {
    // One shop's Allegro problem shouldn't stop the other shop.
    await syncShop(shop).catch((err) => console.error(`CRM sync error (${shop.id}):`, err.message));
  }
}

// ---------- Carry out what staff asked for ----------

async function refreshConversation(shop, id) {
  if (id.startsWith(ISSUE_PREFIX)) {
    const issue = (await shop.allegro.listIssues()).find((item) => ISSUE_PREFIX + item.id === id);
    if (issue) await storeIssue(shop, issue, Date.now());
    return;
  }
  const thread = (await shop.allegro.listThreads()).find((item) => item.id === id);
  if (thread) await storeThread(shop, thread, Date.now());
}

const updateOutbox = (id, changes, onlyIfStatus) =>
  db(
    'PATCH',
    `conversation_outbox?id=eq.${id}${onlyIfStatus ? `&status=eq.${onlyIfStatus}` : ''}`,
    changes,
    'return=representation',
  );

async function draftReply(item) {
  try {
    if (!translationEnabled) {
      await updateOutbox(item.id, { status: 'draft', draft: item.input });
      return;
    }
    const [conversation] = await db('GET', `conversations?id=eq.${encodeURIComponent(item.conversation_id)}&select=*`);
    const recent = await db(
      'GET',
      `conversation_messages?conversation_id=eq.${encodeURIComponent(item.conversation_id)}&select=author,body&order=sent_at.desc&limit=8`,
    );
    const names = { buyer: 'Customer', seller: 'Shop', allegro: 'Allegro' };
    const shop = shops.get(conversation.shop_id);
    if (!shop) {
      await updateOutbox(item.id, { status: 'failed', error: NOT_CONNECTED });
      return;
    }
    const reply = await composeReply(item.input, {
      conversation: recent.reverse().filter((m) => m.body).map((m) => ({ author: names[m.author], text: m.body.slice(0, 1000) })),
      firstName: conversation.order_id ? await shop.allegro.orderBuyerFirstName(conversation.order_id) : null,
      shopName: shop.name,
      situation:
        conversation.kind === 'message'
          ? undefined
          : `This is a ${conversation.kind} the customer opened on Allegro. Reason given: "${conversation.subject ?? 'unknown'}". ` +
            `${conversation.offer_title ? `Product: ${conversation.offer_title}. ` : ''}` +
            `Allegro staff may read this conversation: stay calm, factual and courteous.`,
    });
    await updateOutbox(item.id, {
      status: 'draft',
      draft: reply.reply,
      draft_language: reply.language,
      draft_team_version: reply.teamVersion,
    });
  } catch (err) {
    console.error('CRM draft failed:', err.message);
    await updateOutbox(item.id, { status: 'failed', error: 'The reply could not be drafted.' });
  }
}

async function sendReply(item) {
  const shop = shops.get(item.conversations?.shop_id);
  if (!shop) {
    await updateOutbox(item.id, { status: 'failed', error: NOT_CONNECTED }, 'approved');
    return;
  }

  // Claiming first means a second pass can never send the same reply twice.
  const claimed = await updateOutbox(item.id, { status: 'sending' }, 'approved');
  if (!claimed?.length) return;

  try {
    if (item.conversation_id.startsWith(ISSUE_PREFIX)) {
      await shop.allegro.sendIssueMessage(item.conversation_id.slice(ISSUE_PREFIX.length), item.draft);
    } else {
      await shop.allegro.sendMessage(item.conversation_id, item.draft);
      await shop.allegro.markThreadRead(item.conversation_id).catch(() => {});
    }
  } catch (err) {
    console.error('CRM send failed:', err.message);
    await updateOutbox(item.id, { status: 'failed', error: 'Allegro did not accept this reply.' });
    return;
  }

  await updateOutbox(item.id, { status: 'sent' });
  await refreshConversation(shop, item.conversation_id).catch((err) => console.error('CRM refresh failed:', err.message));
}

async function translateRequested() {
  const rows = await db(
    'GET',
    'conversation_messages?translation_requested=eq.true&select=id,body,conversation_id&limit=10',
  );
  for (const row of rows) {
    const changes = { translation_requested: false };
    try {
      const [conversation] = await db('GET', `conversations?id=eq.${encodeURIComponent(row.conversation_id)}&select=offer_title`);
      const result = await translateForTeam(row.body, { product: conversation?.offer_title });
      changes.translation = result.isTeamLanguage ? row.body : result.translation;
    } catch (err) {
      console.error('CRM translation failed:', err.message);
    }
    await db('PATCH', `conversation_messages?id=eq.${encodeURIComponent(row.id)}`, changes, 'return=minimal');
  }
}

let auditRunning = false;

async function startRequestedAudit() {
  if (auditRunning) return;
  const [audit] = await db('GET', 'listing_audits?status=eq.pending&select=id,shop_id&order=created_at&limit=1');
  if (!audit) return;
  const shop = shops.get(audit.shop_id);
  if (!shop) {
    await db('PATCH', `listing_audits?id=eq.${audit.id}`, { status: 'failed', error: NOT_CONNECTED, finished_at: new Date().toISOString() }, 'return=minimal');
    return;
  }
  auditRunning = true;
  // Runs alongside the queue, so replies aren't held up while listings are analyzed.
  runListingAudit(audit.id, db, shop)
    .catch((err) => console.error('Listing audit failed:', err.message))
    .finally(() => (auditRunning = false));
}

async function processQueue() {
  const items = await db('GET', 'conversation_outbox?status=in.(composing,approved)&select=*,conversations(shop_id)&order=created_at');
  for (const item of items) {
    if (item.status === 'composing') await draftReply(item);
    else await sendReply(item);
  }
  await translateRequested();
  await startRequestedAudit();
  await runRequestedImport(shops, db);
  await loadFakturowniaAccounts(db);
  runFakturowniaChecks(db);
  runAllegroConnections();
  if (warehouseEnabled()) runRequestedStockSync(db);
  runAllegroActions(shops, db);
  runChoiceDrafts(db);
  runDailyChecks(db);
  if (invoiceToolsEnabled()) runInvoiceToolJobs(db, shops);
  if (testInvoicesEnabled()) {
    await createRequestedTestInvoices(db);
    await syncInvoicePayments(db);
    await createRequestedCorrections(db);
  }
}

async function loop(task, name, intervalMs) {
  for (;;) {
    try {
      await task();
    } catch (err) {
      console.error(`CRM ${name} error:`, err.message);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ---------- Shops ----------

/** Logs a shop in. The team can approve the link in the wrong Allegro account, so that's checked. */
async function connectShop(row, client, notify) {
  await client.authorize((link) =>
    notify(`🔐 Подключение магазина ${row.name}. Сначала войдите в Allegro в аккаунт этого магазина, затем откройте ссылку:\n${link}`),
  );
  const account = await client.me();
  for (const other of shops.values()) {
    if ((await other.allegro.me()).id !== account.id) continue;
    store.setShopTokens(row.id, null);
    await notify(`❌ Ссылка подтверждена в аккаунте ${account.login} — это ${other.name}, а не ${row.name}. Попробуйте ещё раз.`);
    return connectShop(row, client, notify);
  }
  shops.set(row.id, { ...row, allegro: client });
  await notify(`✅ Магазин ${row.name} подключён к CRM (аккаунт ${account.login}).`);
}

async function connectShops(notify) {
  for (const row of await db('GET', 'shops?select=id,name')) {
    if (row.id === config.primaryShop) {
      shops.set(row.id, { ...row, allegro });
      continue;
    }
    const client = createAllegro({ get: () => store.shopTokens(row.id), set: (tokens) => store.setShopTokens(row.id, tokens) });
    if (store.shopTokens(row.id)) shops.set(row.id, { ...row, allegro: client });
    // The other shops keep working while this one waits for its approval.
    else connectShop(row, client, notify).catch((err) => console.error(`Shop ${row.id} not connected:`, err.message));
  }
}

// Requests the CRM is waiting on. One that was running when the bot stopped will never finish on its own,
// and the CRM would show it as running forever (e.g. "Importing from Allegro…"): mark those as failed.
const REQUEST_TABLES = ['product_imports', 'stock_syncs', 'listing_audits', 'allegro_actions'];

async function failInterruptedRequests() {
  for (const table of REQUEST_TABLES) {
    try {
      const stuck = await db('PATCH', `${table}?status=eq.running`, {
        status: 'failed', error: 'Stopped because the server restarted. Run it again.', finished_at: new Date().toISOString(),
      }, 'return=representation');
      if (stuck?.length) console.log(`Marked ${stuck.length} interrupted ${table} as failed.`);
    } catch (err) {
      console.error(`Interrupted ${table} not cleared:`, err.message);
    }
  }
}

export async function startCrm(notify) {
  // Shops connect from the CRM's Settings → Integrations; before that migration is applied, through Telegram links.
  const managed = await startAllegroConnections({ db, shops, primaryShop: config.primaryShop, primaryClient: allegro, notify });
  if (!managed) await connectShops(notify);
  await failInterruptedRequests();
  await loadFakturowniaAccounts(db, { force: true });
  console.log('CRM connection on.');
  loop(syncConversations, 'sync', config.pollIntervalMs);
  loop(processQueue, 'queue', QUEUE_INTERVAL_MS);
  // These loops run always and skip a turn while their account isn't set, so a Fakturownia account added in the
  // CRM settings starts working without a restart.
  loop(async () => { if (invoiceCheckEnabled()) await runInvoiceCheck(db); }, 'invoice check', INVOICE_CHECK_INTERVAL_MS);
  loop(async () => { if (invoiceCheckEnabled()) await syncCatalog(db); }, 'catalog sync', CATALOG_SYNC_INTERVAL_MS);
  loop(() => syncProducts([...shops.values()], db), 'product sync', PRODUCT_SYNC_INTERVAL_MS);
  loop(async () => { if (warehouseEnabled()) syncWarehouseQuietly(db); }, 'warehouse sync', WAREHOUSE_SYNC_INTERVAL_MS);
  if (ordersEnabled) {
    loop(async () => {
      await syncOrders([...shops.values()], db);
      // After the orders, so a return for a brand new order finds it.
      await syncReturns([...shops.values()], db);
      // New orders of listings where buyers choose colours in the comment.
      await readChoices(db).catch((err) => console.error('Colour choices error:', err.message));
      if (testInvoicesEnabled()) await queueAutomaticTestInvoices(db);
    }, 'order sync', ORDER_SYNC_INTERVAL_MS);
  }
}
