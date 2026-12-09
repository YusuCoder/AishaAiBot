import { config } from './config.js';
import { store } from './store.js';

const { clientId, clientSecret, authUrl, apiUrl, userAgent } = config.allegro;
const BASIC = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
const MEDIA_TYPE = 'application/vnd.allegro.public.v1+json';

// Allegro requires its generated User-Agent on every request, auth included.
const fetch = (url, init = {}) =>
  globalThis.fetch(url, { ...init, headers: { ...init.headers, 'User-Agent': userAgent } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- OAuth (device flow) ----------

function saveTokenResponse(tokens, body) {
  tokens.set({
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  });
}

/**
 * Asks the seller to approve the app in the browser.
 * `onLink(url)` is called with the link to open; resolves once approved.
 */
async function authorizeDevice(tokens, onLink) {
  const res = await fetch(`${authUrl}/device`, {
    method: 'POST',
    headers: { Authorization: BASIC, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId }),
  });
  if (!res.ok) throw new Error(`Allegro device auth failed: ${res.status} ${await res.text()}`);
  const device = await res.json();

  await onLink(device.verification_uri_complete);

  let interval = (device.interval || 5) * 1000;
  const deadline = Date.now() + device.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const params = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.device_code,
    });
    const tokenRes = await fetch(`${authUrl}/token?${params}`, {
      method: 'POST',
      headers: { Authorization: BASIC },
    });
    const body = await tokenRes.json();
    if (tokenRes.ok) {
      saveTokenResponse(tokens, body);
      return;
    }
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') {
      interval += 5000;
      continue;
    }
    throw new Error(`Allegro authorization failed: ${body.error} ${body.error_description ?? ''}`);
  }
  throw new Error('Allegro authorization link expired, restart the bot to get a new one');
}

/**
 * The same approval as authorizeDevice, in steps, for the CRM's Connect button: start() gives the link, then
 * poll() is called now and then until it returns tokens. Nothing waits in between, so a cancel is just forgetting it.
 */
export async function startDeviceLogin() {
  const res = await fetch(`${authUrl}/device`, {
    method: 'POST',
    headers: { Authorization: BASIC, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId }),
  });
  if (!res.ok) throw new Error(`Allegro did not start the login (${res.status}).`);
  const device = await res.json();
  return {
    deviceCode: device.device_code,
    link: device.verification_uri_complete,
    expiresAt: Date.now() + device.expires_in * 1000,
    intervalMs: (device.interval || 5) * 1000,
  };
}

/** { tokens } once approved, { pending: true, slowDown } while waiting; throws when refused or expired. */
export async function pollDeviceLogin(deviceCode) {
  const params = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode });
  const res = await fetch(`${authUrl}/token?${params}`, { method: 'POST', headers: { Authorization: BASIC } });
  const body = await res.json().catch(() => ({}));
  if (res.ok) {
    return { tokens: { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + body.expires_in * 1000 } };
  }
  if (body.error === 'authorization_pending') return { pending: true };
  if (body.error === 'slow_down') return { pending: true, slowDown: true };
  if (body.error === 'access_denied') throw new Error('The approval was refused in Allegro.');
  if (body.error === 'expired_token' || body.error === 'invalid_grant') throw new Error('The approval link expired. Press Connect again.');
  throw new Error(`Allegro refused the login (${body.error ?? res.status}).`);
}

/** What a login may do, read from its access token (a JWT with a scope claim). */
export function tokenScopes(accessToken) {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
    const scope = payload.scope ?? payload.scp ?? [];
    return (Array.isArray(scope) ? scope : String(scope).split(' ')).filter(Boolean).sort();
  } catch {
    return [];
  }
}

async function refreshTokens(tokens) {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.get().refreshToken,
  });
  const res = await fetch(`${authUrl}/token?${params}`, {
    method: 'POST',
    headers: { Authorization: BASIC },
  });
  const body = await res.json();
  if (!res.ok) {
    tokens.set(null);
    throw new Error(`Allegro token refresh failed (${body.error}). Reconnect the shop in the CRM: Settings → Integrations.`);
  }
  saveTokenResponse(tokens, body);
}

// ---------- REST ----------

// Some endpoints (issues, customer returns) are only served in the beta representation.
const BETA_MEDIA_TYPE = 'application/vnd.allegro.beta.v1+json';

/**
 * An Allegro client for one seller account. `tokens` keeps that account's login:
 * { get(), set(tokens) }. Refresh tokens rotate, so each account needs its own.
 */
export function createAllegro(tokens) {
  let refreshing = null;

  async function accessToken() {
    if (!tokens.get()) throw new Error('Not logged in to Allegro');
    if (Date.now() > tokens.get().expiresAt - 5 * 60 * 1000) {
      refreshing ??= refreshTokens(tokens).finally(() => (refreshing = null));
      await refreshing;
    }
    return tokens.get().accessToken;
  }

  // binary: the answer is a file (a label PDF), returned as a Buffer.
  async function api(method, path, body, { beta = false, binary = false } = {}, retried = false) {
    const mediaType = beta ? BETA_MEDIA_TYPE : MEDIA_TYPE;
    const res = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await accessToken()}`,
        Accept: binary ? 'application/octet-stream' : mediaType,
        ...(body ? { 'Content-Type': mediaType } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 401 && !retried) {
      tokens.set({ ...tokens.get(), expiresAt: 0 }); // force refresh
      return api(method, path, body, { beta, binary }, true);
    }
    if (!res.ok) throw new Error(`Allegro ${method} ${path} → ${res.status}: ${await res.text()}`);
    if (binary) return Buffer.from(await res.arrayBuffer());
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  return {
    authorize: (onLink) => authorizeDevice(tokens, onLink),

    /** The Allegro account behind this login. */
    me() {
      return api('GET', '/me');
    },

    /** Throws unless this login may read the shop's orders (one order is asked for). */
    async canReadOrders() {
      await api('GET', '/order/checkout-forms?limit=1');
      return true;
    },

    /** Most recently active threads first. */
    async listThreads(limit = 20) {
      const { threads } = await api('GET', `/messaging/threads?limit=${limit}&offset=0`);
      return threads;
    },

    /** Newest messages first. */
    async listMessages(threadId, limit = 20) {
      const { messages } = await api('GET', `/messaging/threads/${threadId}/messages?limit=${limit}&offset=0`);
      return messages;
    },

    /** Returns the created message (with its `id`). */
    sendMessage(threadId, text) {
      return api('POST', `/messaging/threads/${threadId}/messages`, { text, attachments: [] });
    },

    markThreadRead(threadId) {
      return api('PUT', `/messaging/threads/${threadId}/read`, { read: true });
    },

    /** Buyer's first name from an order (needs the orders:read scope), or null. */
    async orderBuyerFirstName(orderId) {
      return (await this.order(orderId))?.buyer?.firstName ?? null;
    },

    /** An order (checkout form), or null if it can't be read. */
    async order(orderId) {
      try {
        return await api('GET', `/order/checkout-forms/${orderId}`);
      } catch {
        return null;
      }
    },

    // ----- Offers, for the listing analyzer. Read only. -----

    async listActiveOffers() {
      const offers = [];
      for (let offset = 0; ; offset += 100) {
        const page = await api('GET', `/sale/offers?publication.status=ACTIVE&limit=100&offset=${offset}`);
        offers.push(...page.offers);
        if (offers.length >= page.totalCount || page.offers.length === 0) return offers;
      }
    },

    /** Every offer of the account, whatever its status. */
    async listOffers() {
      const offers = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await api('GET', `/sale/offers?limit=1000&offset=${offset}`);
        offers.push(...page.offers);
        if (offers.length >= page.totalCount || page.offers.length === 0) return offers;
      }
    },

    offerDetails(offerId) {
      return api('GET', `/sale/product-offers/${offerId}`);
    },

    offerSmart(offerId) {
      return api('GET', `/sale/offers/${offerId}/smart`).catch(() => null);
    },

    offerRating(offerId) {
      return api('GET', `/sale/offers/${offerId}/rating`).catch(() => null);
    },

    async categoryName(categoryId) {
      return (await api('GET', `/sale/categories/${categoryId}`).catch(() => null))?.name ?? null;
    },

    /** Unfilled parameters by offer id. */
    async unfilledParameters() {
      const missing = new Map();
      for (let offset = 0; ; offset += 100) {
        const page = await api('GET', `/sale/offers/unfilled-parameters?limit=100&offset=${offset}`).catch(() => null);
        if (!page?.offers?.length) return missing;
        for (const offer of page.offers) missing.set(offer.id, offer.parameters ?? []);
        if (offset + page.offers.length >= page.totalCount) return missing;
      }
    },

    /** Orders changed since a date, in any status. */
    async ordersUpdatedSince(date) {
      const orders = [];
      for (let offset = 0; ; offset += 100) {
        const page = await api('GET', `/order/checkout-forms?updatedAt.gte=${date.toISOString()}&limit=100&offset=${offset}`);
        orders.push(...page.checkoutForms);
        if (orders.length >= page.totalCount || page.checkoutForms.length === 0) return orders;
      }
    },

    /**
     * Every order bought between two moments (any status). Allegro returns at most 10,000 results per search,
     * so a range with more orders is split in halves until each part fits.
     */
    async ordersBoughtBetween(from, to) {
      const range = `lineItems.boughtAt.gte=${from.toISOString()}&lineItems.boughtAt.lte=${to.toISOString()}`;
      const first = await api('GET', `/order/checkout-forms?${range}&limit=100&offset=0`);
      if (first.totalCount > 9000 && to - from > 60 * 60 * 1000) {
        const middle = new Date(from.getTime() + Math.floor((to - from) / 2));
        const before = await this.ordersBoughtBetween(from, middle);
        const after = await this.ordersBoughtBetween(new Date(middle.getTime() + 1), to);
        return [...before, ...after];
      }
      const orders = [...first.checkoutForms];
      for (let offset = 100; offset < first.totalCount && offset < 10000; offset += 100) {
        const page = await api('GET', `/order/checkout-forms?${range}&limit=100&offset=${offset}`);
        if (!page.checkoutForms.length) break;
        orders.push(...page.checkoutForms);
      }
      return orders;
    },

    /** Parcel tracking numbers on an order: [{id, waybill, carrierId, ...}]. */
    async orderShipments(orderId) {
      const { shipments } = await api('GET', `/order/checkout-forms/${orderId}/shipments`);
      return shipments ?? [];
    },

    /** "Wysyłam z Allegro": a ready shipment request for the order and the parcel sizes allowed. */
    deliveryProposals(orderId) {
      return api('GET', `/shipment-management/delivery-proposals/${orderId}`);
    },

    /** Starts creating a shipment; returns {commandId, ...}. */
    createShipment(input) {
      return api('POST', '/shipment-management/shipments/create-commands', { input });
    },

    /** {status: IN_PROGRESS | SUCCESS | ERROR, shipmentId, errors}. */
    shipmentCommand(commandId) {
      return api('GET', `/shipment-management/shipments/create-commands/${commandId}`);
    },

    shipment(shipmentId) {
      return api('GET', `/shipment-management/shipments/${shipmentId}`);
    },

    /** The labels as one PDF (A6, for a thermal printer). */
    shipmentLabel(shipmentIds) {
      return api('POST', '/shipment-management/label', { shipmentIds, pageSize: 'A6' }, { binary: true });
    },

    /** Sets the order's status in Allegro (NEW, PROCESSING, READY_FOR_SHIPMENT, SENT, ...). */
    setFulfillment(orderId, status) {
      return api('PUT', `/order/checkout-forms/${orderId}/fulfillment`, { status });
    },

    /** Tracking history of up to 20 parcels of one carrier: [{waybill, trackingDetails: {statuses, updatedAt} | null}]. */
    async carrierTracking(carrierId, waybills) {
      const query = waybills.map((waybill) => `waybill=${encodeURIComponent(waybill)}`).join('&');
      const { waybills: found } = await api('GET', `/order/carriers/${encodeURIComponent(carrierId)}/tracking?${query}`);
      return found ?? [];
    },

    /** Returns buyers started on or after a date (needs orders:read). Oldest first. */
    async customerReturnsSince(date) {
      const returns = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await api('GET', `/order/customer-returns?createdAt.gte=${date.toISOString()}&limit=1000&offset=${offset}`, null, { beta: true });
        returns.push(...page.customerReturns);
        if (returns.length >= page.count || page.customerReturns.length === 0) return returns;
      }
    },

    /** Units sold and revenue per offer since a date, from paid orders. */
    async salesSince(date) {
      const sales = new Map();
      for (let offset = 0; ; offset += 100) {
        const page = await api(
          'GET',
          `/order/checkout-forms?status=READY_FOR_PROCESSING&lineItems.boughtAt.gte=${date.toISOString()}&limit=100&offset=${offset}`,
        );
        for (const order of page.checkoutForms) {
          for (const item of order.lineItems) {
            const row = sales.get(item.offer.id) ?? { units: 0, revenue: 0 };
            row.units += item.quantity;
            row.revenue += item.quantity * Number(item.price.amount);
            sales.set(item.offer.id, row);
          }
        }
        if (offset + page.checkoutForms.length >= page.totalCount || page.checkoutForms.length === 0) return sales;
      }
    },

    // ----- Post-purchase issues: disputes (DISPUTE) and complaints (CLAIM) -----

    /** Most recent issues first. */
    async listIssues(limit = 50) {
      const { issues } = await api('GET', `/sale/issues?limit=${limit}&offset=0`, null, { beta: true });
      return issues;
    },

    /** Chat messages of an issue, oldest first. */
    async issueChat(issueId, limit = 50) {
      const { chat } = await api('GET', `/sale/issues/${issueId}/chat?limit=${limit}&offset=0`, null, { beta: true });
      return [...chat].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    },

    /** Posts the seller's message to an issue chat; returns the created message if Allegro sends it back. */
    sendIssueMessage(issueId, text) {
      return api('POST', `/sale/issues/${issueId}/message`, { text, attachments: [] }, { beta: true });
    },

    async offerTitle(offerId) {
      try {
        const offer = await api('GET', `/sale/product-offers/${offerId}`);
        return offer?.name ?? null;
      } catch {
        return null;
      }
    },
  };
}

// The account Telegram works with.
export const allegro = createAllegro({ get: () => store.tokens, set: (tokens) => store.setTokens(tokens) });
