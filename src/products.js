// Copies every offer of every shop to the CRM's products page: active, paused and ended. The list
// is read in one go; the details that need a call per offer (EAN, catalogue product, category name)
// are read a few at a time and refreshed once a day. Nothing is changed on Allegro.

const CHUNK = 200;
const DETAILS_PER_RUN = 60;
const DETAILS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Allegro's parameter for the barcode, on the catalogue product or on the offer.
const EAN_PARAMETER = /^(ean|gtin)\b|ean \(gtin\)/i;

const categories = new Map();

function productRow(shop, offer) {
  return {
    id: offer.id,
    shop_id: shop.id,
    name: offer.name,
    image: offer.primaryImage?.url ?? null,
    status: offer.publication?.status ?? 'INACTIVE',
    price: offer.sellingMode?.price?.amount != null ? Number(offer.sellingMode.price.amount) : null,
    currency: offer.sellingMode?.price?.currency ?? 'PLN',
    stock: offer.stock?.available ?? 0,
    sold_30d: offer.stock?.sold ?? 0,
    sku: offer.external?.id || null,
    category_id: offer.category?.id ?? null,
  };
}

export function eanOf(details) {
  const product = details.productSet?.[0]?.product;
  const parameters = [...(product?.parameters ?? []), ...(details.parameters ?? [])];
  const found = parameters.find((parameter) => parameter.id === '225693' || EAN_PARAMETER.test(parameter.name ?? ''));
  const value = found?.values?.[0] ?? found?.valuesLabels?.[0] ?? null;
  return value ? String(value).replace(/\s+/g, '') : null;
}

// Allegro descriptions are sections of HTML text and pictures. The CRM edits plain text, so the
// text is kept with its paragraphs and lists, and the pictures go with the other photos.
export function descriptionOf(details) {
  const items = (details.description?.sections ?? []).flatMap((section) => section.items ?? []);
  const text = items
    .filter((item) => item.type === 'TEXT')
    .map((item) => (item.content ?? '')
      .replace(/<\/(p|h[1-6]|div)>|<br\s*\/?>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n• ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim())
    .filter(Boolean)
    .join('\n\n');
  return text || null;
}

export function imagesOf(details) {
  const photos = (details.images ?? []).map((image) => (typeof image === 'string' ? image : image?.url)).filter(Boolean);
  const inDescription = (details.description?.sections ?? [])
    .flatMap((section) => section.items ?? [])
    .filter((item) => item.type === 'IMAGE' && item.url)
    .map((item) => item.url);
  return [...new Set([...photos, ...inDescription])];
}

export function parametersOf(details) {
  const product = details.productSet?.[0]?.product?.parameters ?? [];
  return [...product, ...(details.parameters ?? [])]
    .map((parameter) => ({ name: parameter.name, value: (parameter.valuesLabels ?? parameter.values ?? []).join(', ') }))
    .filter((parameter) => parameter.name && parameter.value);
}

async function categoryName(shop, id) {
  if (!id) return null;
  if (!categories.has(id)) categories.set(id, await shop.allegro.categoryName(id));
  return categories.get(id);
}

/** Reads the details of offers never read or read more than a day ago. Returns how many are left. */
async function syncDetails(shop, db, limit = DETAILS_PER_RUN) {
  const before = encodeURIComponent(new Date(Date.now() - DETAILS_MAX_AGE_MS).toISOString());
  const rows = await db(
    'GET',
    `allegro_products?shop_id=eq.${shop.id}&or=(details_checked_at.is.null,details_checked_at.lt.${before})&select=id,category_id&order=details_checked_at.asc.nullsfirst&limit=${limit}`,
  );
  for (const row of rows) {
    const details = await shop.allegro.offerDetails(row.id).catch(() => null);
    await db('PATCH', `allegro_products?id=eq.${row.id}`, {
      ean: details ? eanOf(details) : null,
      description: details ? descriptionOf(details) : null,
      images: details ? imagesOf(details) : [],
      parameters: details ? parametersOf(details) : [],
      allegro_product_id: details?.productSet?.[0]?.product?.id ?? null,
      category: await categoryName(shop, details?.category?.id ?? row.category_id),
      details_checked_at: new Date().toISOString(),
    }, 'return=minimal');
  }
  return rows.length === limit;
}

/** The offer list for one shop. With all, also every missing detail, for an import someone asked for. */
export async function syncShopProducts(shop, db, { all = false } = {}) {
  const offers = await shop.allegro.listOffers();
  const rows = offers.map((offer) => productRow(shop, offer));
  for (let i = 0; i < rows.length; i += CHUNK) {
    // Only the list's own fields are sent, so details read earlier stay.
    await db('POST', 'allegro_products?on_conflict=id', rows.slice(i, i + CHUNK), 'resolution=merge-duplicates,return=minimal');
  }
  while ((await syncDetails(shop, db)) && all);
  return rows.length;
}

export async function syncProducts(shops, db) {
  for (const shop of shops) {
    await syncShopProducts(shop, db).catch((err) => console.error(`Product sync error (${shop.id}):`, err.message));
  }
}

let importRunning = false;

/** Runs an import someone pressed in the CRM. */
export async function runRequestedImport(shops, db) {
  if (importRunning) return;
  const [request] = await db('GET', 'product_imports?status=eq.pending&select=id,shop_id&order=created_at&limit=1');
  if (!request) return;
  const update = (changes) => db('PATCH', `product_imports?id=eq.${request.id}`, changes, 'return=minimal');
  const shop = shops.get(request.shop_id);
  if (!shop) {
    await update({ status: 'failed', error: 'This shop is not connected to Allegro yet.', finished_at: new Date().toISOString() });
    return;
  }
  importRunning = true;
  await update({ status: 'running' });
  // Runs alongside the queue, so replies aren't held up while hundreds of offers are read.
  syncShopProducts(shop, db, { all: true })
    .then((offers) => update({ status: 'done', offers, finished_at: new Date().toISOString() }))
    .catch((err) => {
      console.error('Product import failed:', err.message);
      return update({ status: 'failed', error: 'Allegro did not answer. Try again in a few minutes.', finished_at: new Date().toISOString() });
    })
    .finally(() => (importRunning = false));
}
