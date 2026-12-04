// Copies paid Allegro orders to the CRM, where each one gets a permanent number of our own. Only
// orders bought after the start date are copied. Nothing is changed on Allegro.
import { config } from './config.js';

const PAID = 'READY_FOR_PROCESSING';
const CHUNK = 100;
// Re-reads a short overlap, so an order updated during the last run isn't missed.
const OVERLAP_MS = 10 * 60 * 1000;

const startDate = config.ordersStartDate ? new Date(config.ordersStartDate) : null;

export const ordersEnabled = Boolean(startDate);

const cursors = new Map();

// Tracking numbers appear once a parcel is sent. Orders without one are asked again after this.
const TRACKING_RETRY_MS = 30 * 60 * 1000;
const TRACKING_BATCH = 30;
const SHIPPING_STATUSES = 'READY_FOR_SHIPMENT,PACKED,READY_FOR_PICKUP,SENT,PICKED_UP';

// The wording BaseLinker puts on invoices today.
const CASH_ON_DELIVERY = 'Płatność przy odbiorze';
const PROVIDERS = { AF: 'Allegro Finance', PAYU: 'PayU' };

function paymentMethod(payment) {
  if (payment?.type === 'CASH_ON_DELIVERY') return CASH_ON_DELIVERY;
  return PROVIDERS[payment?.provider] ?? payment?.provider ?? 'Allegro Finance';
}

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function addressOf(address) {
  if (!address) return null;
  return {
    name: [address.firstName, address.lastName].filter(Boolean).join(' ') || null,
    company: clean(address.companyName),
    street: clean(address.street),
    postCode: clean(address.zipCode ?? address.postCode),
    city: clean(address.city),
    country: clean(address.countryCode),
    phone: clean(address.phoneNumber),
  };
}

/** What the full order page shows beyond the columns: payment, delivery address or pickup point, dates. */
export function orderDetails(order) {
  const delivery = order.delivery ?? {};
  const point = delivery.pickupPoint;
  return {
    paidAt: order.payment?.finishedAt ?? null,
    paidAmount: order.payment?.paidAmount?.amount != null ? Number(order.payment.paidAmount.amount) : null,
    buyerPhone: clean(order.buyer?.phoneNumber),
    deliveryAddress: addressOf(delivery.address),
    pickupPoint: point ? { id: clean(point.id), name: clean(point.name), description: clean(point.description), ...addressOf(point.address) } : null,
    smart: Boolean(delivery.smart),
    dispatchBy: delivery.time?.dispatch?.to ?? null,
    deliveryFrom: delivery.time?.guaranteed?.from ?? delivery.time?.from ?? null,
    deliveryTo: delivery.time?.guaranteed?.to ?? delivery.time?.to ?? null,
    updatedAt: order.updatedAt ?? null,
  };
}

function orderRow(shop, order) {
  const company = order.invoice?.address?.company;
  const person = order.invoice?.address?.naturalPerson;
  const address = order.invoice?.address ?? order.buyer?.address;
  return {
    shop_id: shop.id,
    external_id: order.id,
    status: order.status,
    // The CRM shows a status that also follows the parcels; Allegro's own goes here.
    allegro_status: order.fulfillment?.status ?? null,
    buyer_login: order.buyer?.login ?? null,
    buyer_name: [person?.firstName ?? order.buyer?.firstName, person?.lastName ?? order.buyer?.lastName].filter(Boolean).join(' ') || null,
    buyer_company: company?.name ?? order.buyer?.companyName ?? null,
    buyer_tax_id: company?.taxId ?? company?.ids?.[0]?.value ?? null,
    buyer_email: order.buyer?.email ?? null,
    buyer_street: address?.street ?? null,
    buyer_post_code: address?.zipCode ?? address?.postCode ?? null,
    buyer_city: address?.city ?? null,
    buyer_country: address?.countryCode ?? null,
    invoice_requested: Boolean(order.invoice?.required),
    buyer_message: order.messageToSeller?.trim() || null,
    details: orderDetails(order),
    payment_method: paymentMethod(order.payment),
    delivery_method: order.delivery?.method?.name ?? null,
    delivery_cost: Number(order.delivery?.cost?.amount ?? 0),
    total: Number(order.summary?.totalToPay?.amount ?? 0),
    currency: order.summary?.totalToPay?.currency ?? 'PLN',
    lines: order.lineItems.map((line) => ({
      offerId: line.offer.id,
      name: line.offer.name,
      sku: line.offer.external?.id ?? null,
      quantity: line.quantity,
      price: Number(line.price.amount),
    })),
    ordered_at: order.lineItems[0]?.boughtAt ?? order.updatedAt,
  };
}

async function syncShop(shop, db) {
  const startedAt = Date.now();
  const since = new Date(Math.max(startDate.getTime(), (cursors.get(shop.id) ?? 0) - OVERLAP_MS));
  const orders = (await shop.allegro.ordersUpdatedSince(since)).filter(
    (order) => Date.parse(order.lineItems[0]?.boughtAt ?? 0) >= startDate.getTime(),
  );

  for (let index = 0; index < orders.length; index += CHUNK) {
    const page = orders.slice(index, index + CHUNK);
    const ids = page.map((order) => `"${order.id}"`).join(',');
    const known = await db('GET', `orders?shop_id=eq.${shop.id}&external_id=in.(${ids})&select=external_id`);
    const seen = new Set(known.map((row) => row.external_id));

    // A new row takes the next number, so only new paid orders may be inserted.
    const fresh = page.filter((order) => !seen.has(order.id) && order.status === PAID);
    for (const order of fresh) await db('POST', 'orders', orderRow(shop, order), 'return=minimal');

    for (const order of page.filter((item) => seen.has(item.id))) {
      // The message is copied again too, so orders copied before it was stored get it on the next full read.
      const { allegro_status, status, buyer_message, details } = orderRow(shop, order);
      await db('PATCH', `orders?shop_id=eq.${shop.id}&external_id=eq.${order.id}`, { status, allegro_status, buyer_message, details }, 'return=minimal');
    }
  }
  cursors.set(shop.id, startedAt);
}

/** Copies parcel tracking numbers from Allegro to orders that don't have one yet. */
async function syncTracking(shop, db) {
  const retryBefore = encodeURIComponent(new Date(Date.now() - TRACKING_RETRY_MS).toISOString());
  const orders = await db(
    'GET',
    `orders?shop_id=eq.${shop.id}&tracking=eq.[]&fulfillment_status=in.(${SHIPPING_STATUSES})&or=(tracking_checked_at.is.null,tracking_checked_at.lt.${retryBefore})&select=id,external_id&order=ordered_at.desc&limit=${TRACKING_BATCH}`,
  );
  for (const order of orders) {
    const shipments = await shop.allegro.orderShipments(order.external_id);
    const tracking = shipments.filter((item) => item.waybill).map((item) => ({ waybill: item.waybill, carrierId: item.carrierId ?? null }));
    await db('PATCH', `orders?id=eq.${order.id}`, { tracking, tracking_checked_at: new Date().toISOString() }, 'return=minimal');
  }
}

const EVENTS_RETRY_MS = 30 * 60 * 1000;
const EVENTS_BATCH = 40;
// Allegro forgets parcels after 60 days.
const EVENTS_MAX_AGE_DAYS = 60;
const WAYBILLS_PER_CALL = 20;
const FINAL = new Set(['DELIVERED', 'RETURNED']);

/** A parcel's journey as Allegro reports it, oldest event first. */
export function parcelEvents(item, found) {
  const details = found?.trackingDetails;
  const statuses = (details?.statuses ?? [])
    .map((status) => ({ occurredAt: status.occurredAt, code: status.code, description: status.description ?? null }))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  return { waybill: item.waybill, carrierId: item.carrierId ?? null, statuses, updatedAt: details?.updatedAt ?? null };
}

/** Reads the journey of parcels still on their way, a batch per run, each again after half an hour. */
async function syncTrackingEvents(shop, db) {
  const retryBefore = encodeURIComponent(new Date(Date.now() - EVENTS_RETRY_MS).toISOString());
  const since = encodeURIComponent(new Date(Date.now() - EVENTS_MAX_AGE_DAYS * 86_400_000).toISOString());
  const orders = await db(
    'GET',
    `orders?shop_id=eq.${shop.id}&tracking=neq.[]&tracking_done=is.false&ordered_at=gte.${since}&or=(tracking_events_checked_at.is.null,tracking_events_checked_at.lt.${retryBefore})&select=id,tracking,tracking_events&order=tracking_events_checked_at.asc.nullsfirst&limit=${EVENTS_BATCH}`,
  );
  if (!orders.length) return;

  // One call per carrier and 20 parcels.
  const byCarrier = new Map();
  for (const order of orders) {
    for (const item of order.tracking) if (item.carrierId) byCarrier.set(item.carrierId, [...(byCarrier.get(item.carrierId) ?? []), item.waybill]);
  }
  const found = new Map();
  // A carrier Allegro can't answer for keeps the history read before.
  const failed = new Set();
  for (const [carrierId, waybills] of byCarrier) {
    const unique = [...new Set(waybills)];
    for (let index = 0; index < unique.length; index += WAYBILLS_PER_CALL) {
      const part = unique.slice(index, index + WAYBILLS_PER_CALL);
      try {
        for (const item of await shop.allegro.carrierTracking(carrierId, part)) found.set(`${carrierId}/${item.waybill}`, item);
      } catch (err) {
        console.error(`Tracking history for ${carrierId} not read:`, err.message);
        for (const waybill of part) failed.add(`${carrierId}/${waybill}`);
      }
    }
  }

  for (const order of orders) {
    const before = new Map((order.tracking_events ?? []).map((parcel) => [parcel.waybill, parcel]));
    const events = order.tracking.map((item) => {
      const key = `${item.carrierId}/${item.waybill}`;
      return failed.has(key) && before.has(item.waybill) ? before.get(item.waybill) : parcelEvents(item, found.get(key));
    });
    const done = events.length > 0 && events.every((parcel) => FINAL.has(parcel.statuses.at(-1)?.code));
    await db('PATCH', `orders?id=eq.${order.id}`, { tracking_events: events, tracking_events_checked_at: new Date().toISOString(), tracking_done: done }, 'return=minimal');
  }
}

export async function syncOrders(shops, db) {
  for (const shop of shops) {
    await syncShop(shop, db).catch((err) => console.error(`Order sync error (${shop.id}):`, err.message));
    await syncTracking(shop, db).catch((err) => console.error(`Tracking sync error (${shop.id}):`, err.message));
    await syncTrackingEvents(shop, db).catch((err) => console.error(`Tracking history error (${shop.id}):`, err.message));
  }
}
