// Copies the returns buyers start on Allegro to the CRM. Only returns for orders already in the CRM
// are copied. Nothing is changed on Allegro: refunds and rejections stay in Sales Center. Once a
// return parcel arrives, the database lowers the order and queues the correction invoice.
import { config } from './config.js';

const CHUNK = 100;

const startDate = config.ordersStartDate ? new Date(config.ordersStartDate) : null;

// Logged when it changes, so the log shows the sync is reading without a line every few minutes.
const lastCounts = new Map();

// The refund's bank account isn't copied: the CRM doesn't need it.
function returnRow(shop, orderId, item) {
  return {
    id: item.id,
    shop_id: shop.id,
    order_id: orderId,
    reference_number: item.referenceNumber ?? null,
    status: item.status ?? 'CREATED',
    is_fulfillment: Boolean(item.isFulfillment),
    buyer_login: item.buyer?.login ?? null,
    items: (item.items ?? []).map((line) => ({
      offerId: line.offerId,
      name: line.name,
      quantity: line.quantity,
      price: Number(line.price?.amount ?? 0),
      currency: line.price?.currency ?? 'PLN',
      reason: line.reason?.type ?? null,
      comment: line.reason?.userComment ?? null,
    })),
    parcels: (item.parcels ?? []).map((parcel) => ({
      waybill: parcel.waybill ?? null,
      carrierId: parcel.carrierId ?? null,
      transportingWaybill: parcel.transportingWaybill ?? null,
      transportingCarrierId: parcel.transportingCarrierId ?? null,
      createdAt: parcel.createdAt ?? null,
    })),
    rejection: item.rejection ?? null,
    returned_at: item.createdAt,
  };
}

async function syncShop(shop, db) {
  const returns = await shop.allegro.customerReturnsSince(startDate);
  let copied = 0;
  const unknown = [];
  for (let index = 0; index < returns.length; index += CHUNK) {
    const page = returns.slice(index, index + CHUNK);
    const ids = [...new Set(page.map((item) => `"${item.orderId}"`))].join(',');
    const orders = await db('GET', `orders?shop_id=eq.${shop.id}&external_id=in.(${ids})&select=id,external_id`);
    const byExternalId = new Map(orders.map((order) => [order.external_id, order.id]));
    const rows = page.filter((item) => byExternalId.has(item.orderId)).map((item) => returnRow(shop, byExternalId.get(item.orderId), item));
    if (rows.length) await db('POST', 'allegro_returns?on_conflict=id', rows, 'resolution=merge-duplicates,return=minimal');
    copied += rows.length;
    unknown.push(...page.filter((item) => !byExternalId.has(item.orderId)).map((item) => item.orderId));
  }
  const counts = `${returns.length}/${copied}`;
  if (lastCounts.get(shop.id) !== counts) console.log(`Allegro returns (${shop.id}): ${returns.length} since the start date, ${copied} for orders in the CRM.${unknown.length ? ` Not in the CRM (bought before the start date?): ${unknown.join(', ')}` : ''}`);
  lastCounts.set(shop.id, counts);
}

export async function syncReturns(shops, db) {
  if (!startDate) return;
  for (const shop of shops) {
    await syncShop(shop, db).catch((err) => console.error(`Return sync error (${shop.id}):`, err.message));
  }
}
