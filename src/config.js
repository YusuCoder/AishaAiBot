function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name} in .env (see .env.example)`);
    process.exit(1);
  }
  return value;
}

const sandbox = process.env.ALLEGRO_ENV === 'sandbox';

export const config = {
  allegro: {
    clientId: required('ALLEGRO_CLIENT_ID'),
    clientSecret: required('ALLEGRO_CLIENT_SECRET'),
    // Mandatory on every request — Allegro blocks the key without a valid one.
    userAgent: required('ALLEGRO_USER_AGENT'),
    authUrl: sandbox ? 'https://allegro.pl.allegrosandbox.pl/auth/oauth' : 'https://allegro.pl/auth/oauth',
    apiUrl: sandbox ? 'https://api.allegro.pl.allegrosandbox.pl' : 'https://api.allegro.pl',
  },
  telegram: {
    token: required('TELEGRAM_BOT_TOKEN'),
    chatId: process.env.TELEGRAM_CHAT_ID ? Number(process.env.TELEGRAM_CHAT_ID) : null,
  },
  // Optional: without a key the bot works as before, just without translation.
  openai: {
    apiKey: process.env.OPENAI_API_KEY || null,
    model: process.env.OPENAI_MODEL || 'gpt-5-mini',
    reasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? 'low',
    teamLanguage: process.env.TEAM_LANGUAGE || 'Russian',
  },
  // Signs AI-written replies from Telegram. The CRM signs with the name of each shop.
  shopName: process.env.SHOP_NAME || null,
  // The shop in the `shops` table that Telegram works with.
  primaryShop: process.env.PRIMARY_SHOP || 'safina',
  // Optional: connects the bot to the web CRM.
  supabase: {
    url: process.env.SUPABASE_URL || null,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || null,
  },
  // Optional: turns on the check for orders without an invoice. Read only.
  invoices: {
    baselinkerToken: process.env.BASELINKER_TOKEN || null,
    fakturowniaUrl: process.env.FAKTUROWNIA_URL || null,
    fakturowniaToken: process.env.FAKTUROWNIA_TOKEN || null,
  },
  // Optional: a separate Fakturownia account for test invoices. Never the real one.
  testInvoices: {
    url: process.env.FAKTUROWNIA_TEST_URL || null,
    token: process.env.FAKTUROWNIA_TEST_TOKEN || null,
  },
  // Optional: copies Allegro orders bought from this date onward into the CRM.
  ordersStartDate: process.env.ORDERS_START_DATE || null,
  pollIntervalMs: Number(process.env.POLL_INTERVAL_SEC || 30) * 1000,
};
