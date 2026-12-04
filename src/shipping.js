// Carries out what the CRM's packing desk asks of Allegro: the parcel sizes an order allows, a
// shipment with its label ("Wysyłam z Allegro"), and the order's status. The CRM writes the request
// to allegro_actions; this answers it and stores the label PDF in the private "labels" bucket.
import { config } from './config.js';

const BATCH = 5;
const COMMAND_POLL_MS = 1500;
const COMMAND_TIMEOUT_MS = 45_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;

/** Allegro's own wording for a refusal ("userMessage"), or the plain error. */
export function allegroReason(err) {
  const text = String(err?.message ?? err);
  const json = text.slice(text.indexOf('{'));
  try {
    const errors = JSON.parse(json).errors ?? [];
    const messages = errors.map((item) => item.userMessage || item.message).filter(Boolean);
    if (messages.length) return [...new Set(messages)].join(' ');
  } catch {
    // Not Allegro's JSON.
  }
  return text.slice(0, 300);
}

const centimetres = (value) => ({ value: Number(value), unit: 'CENTIMETER' });

/** The request Allegro suggested, with our box, a PDF label and the order number on it. */
export function shipmentInput(suggested, box, orderNumber) {
  return {
    ...suggested,
    referenceNumber: orderNumber,
    labelFormat: 'PDF',
    packages: [{
      type: 'PACKAGE',
      length: centimetres(box.length),
      width: centimetres(box.width),
      height: centimetres(box.height),
      weight: { value: Number(box.weight), unit: 'KILOGRAMS' },
      textOnLabel: orderNumber,
    }],
  };
}

async function uploadLabel(path, pdf) {
  const { url, serviceKey } = config.supabase;
  const res = await fetch(`${url}/storage/v1/object/labels/${path}`, {
    method: 'POST',
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/pdf', 'x-upsert': 'true' },
    body: pdf,
  });
  if (!res.ok) throw new Error(`Label not stored: ${res.status} ${await res.text()}`);
}

async function waitForShipment(allegro, commandId) {
  const until = Date.now() + COMMAND_TIMEOUT_MS;
  for (;;) {
    const command = await allegro.shipmentCommand(commandId);
    if (command.status === 'SUCCESS') return command.shipmentId;
    if (command.status === 'ERROR') {
      const reason = (command.errors ?? []).map((item) => item.userMessage || item.message).filter(Boolean).join(' ');
      throw new Error(reason || 'Allegro refused the shipment.');
    }
    if (Date.now() > until) throw new Error('Allegro is still creating the shipment. Try again in a minute.');
    await sleep(COMMAND_POLL_MS);
  }
}

async function createLabel(shop, db, order, action) {
  const { box } = action.payload;
  const proposals = await shop.allegro.deliveryProposals(order.external_id);
  if (!proposals?.suggestedInput) throw new Error('Allegro has no shipping for this order.');
  const { commandId } = await shop.allegro.createShipment(shipmentInput(proposals.suggestedInput, box, order.number));
  const shipmentId = await waitForShipment(shop.allegro, commandId);
  const shipment = await shop.allegro.shipment(shipmentId);
  const pdf = await shop.allegro.shipmentLabel([shipmentId]);
  const labelPath = `${order.id}/${shipmentId}.pdf`;
  await uploadLabel(labelPath, pdf);

  // The waybill as the order knows it (with the carrier id the tracking API wants), else the shipment's.
  const fromOrder = await shop.allegro.orderShipments(order.external_id).catch(() => []);
  const packageWaybill = shipment.packages?.[0]?.waybill ?? null;
  const known = fromOrder.find((item) => item.waybill && (!packageWaybill || item.waybill === packageWaybill));
  const waybill = known?.waybill ?? packageWaybill;
  const carrierId = known?.carrierId ?? shipment.carrier ?? null;

  await db('POST', 'order_labels', {
    order_id: order.id, shipment_id: shipmentId, waybill, carrier: carrierId, label_path: labelPath, box, created_by: action.requested_by,
  }, 'return=minimal');
  if (waybill && !order.tracking.some((item) => item.waybill === waybill)) {
    await db('PATCH', `orders?id=eq.${order.id}`, {
      tracking: [...order.tracking, { waybill, carrierId }], tracking_done: false, tracking_events_checked_at: null,
    }, 'return=minimal');
  }
  return { shipmentId, waybill, carrierId, labelPath };
}

async function deliveryOptions(shop, order) {
  const proposals = await shop.allegro.deliveryProposals(order.external_id);
  return {
    deliveryOptions: proposals?.deliveryOptions ?? [],
    suggestedPackages: proposals?.suggestedInput?.packages ?? [],
  };
}

async function setStatus(shop, db, order, action) {
  await shop.allegro.setFulfillment(order.external_id, action.payload.status);
  await db('PATCH', `orders?id=eq.${order.id}`, { allegro_status: action.payload.status }, 'return=minimal');
  return {};
}

async function handle(shops, db, action) {
  const update = (changes) => db('PATCH', `allegro_actions?id=eq.${action.id}`, changes, 'return=minimal');
  await update({ status: 'running' });
  try {
    const [order] = await db('GET', `orders?id=eq.${action.order_id}&select=id,shop_id,external_id,number,tracking,source`);
    if (!order || order.source !== 'allegro') throw new Error('This is not an Allegro order.');
    const shop = shops.get(order.shop_id);
    if (!shop) throw new Error('This shop is not connected to Allegro yet.');
    const result = action.kind === 'create_label'
      ? await createLabel(shop, db, order, action)
      : action.kind === 'delivery_options'
        ? await deliveryOptions(shop, order)
        : await setStatus(shop, db, order, action);
    await update({ status: 'done', result, finished_at: new Date().toISOString() });
  } catch (err) {
    console.error(`Allegro action ${action.kind} failed:`, err.message);
    await update({ status: 'failed', error: allegroReason(err), finished_at: new Date().toISOString() });
  }
}

/** Answers the packing desk's requests. Runs alongside the queue, one batch at a time. */
export function runAllegroActions(shops, db) {
  if (running) return;
  running = true;
  (async () => {
    const actions = await db('GET', `allegro_actions?status=eq.pending&select=*&order=created_at&limit=${BATCH}`);
    // Labels take seconds; box sizes and statuses are answered together meanwhile.
    await Promise.all(actions.map((action) => handle(shops, db, action)));
  })()
    .catch((err) => console.error('Allegro actions error:', err.message))
    .finally(() => (running = false));
}
