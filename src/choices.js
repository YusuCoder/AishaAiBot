// Colours on request: for listings set up in the CRM, buyers pick a set's colours in the order
// comment. The AI turns the comment into colours from that listing's list; the database checks
// they exist and add up, and anything unclear waits for a person. Only orders of set-up listings
// are read. Also drafts a listing's colour list from its description when staff ask for it.
import { config } from './config.js';
import { complete, translationEnabled } from './translate.js';

const BATCH = 10;
const DESCRIPTION_CHARS = 4000;
let draftsRunning = false;

const READ_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'colour_choice',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        no_choice: { type: 'boolean', description: 'True when the comment says nothing about colours.' },
        understood: { type: 'boolean', description: 'True only when the colours are certain and add up exactly.' },
        picks: {
          type: 'array',
          items: {
            type: 'object',
            properties: { code: { type: 'string' }, quantity: { type: 'integer' } },
            required: ['code', 'quantity'],
            additionalProperties: false,
          },
        },
        reason: { type: 'string', description: 'When not understood: why, in one short sentence.' },
      },
      required: ['no_choice', 'understood', 'picks', 'reason'],
      additionalProperties: false,
    },
  },
};

const DRAFT_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'colour_list',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        pieces: { type: 'integer', description: 'Towels (pieces) in one set, 0 if unknown.' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: { code: { type: 'string' }, label: { type: 'string' } },
            required: ['code', 'label'],
            additionalProperties: false,
          },
        },
      },
      required: ['pieces', 'options'],
      additionalProperties: false,
    },
  },
};

const READ_RULES = `You read which colours an Allegro buyer chose for a set, from their comment to the order.
Return colour codes from the listing's colour list only, with quantities that add up to exactly the number of towels given.
- Numbers like 1, 01, "nr 2", "kolor 3" are colour codes from the list.
- Colour names can be misspelled, without Polish letters, in any case, abbreviated or in another language: match them to the colour in the list they clearly mean.
- "2x niebieski", "niebieski x2", "dwa niebieskie" mean 2 of that colour.
- "każdy kolor x1", "po jednym z każdego" mean one of each colour in the list; valid only if that makes exactly the number of towels.
- Exactly as many colours as towels, without quantities: one of each.
- Fewer colours than towels without quantities: split evenly only if it divides exactly (2 colours for 4 towels: 2 each); otherwise not understood.
- With several sets, the buyer may describe one set ("for each set") or all towels: return quantities for all towels.
- If the comment says nothing about colours (a delivery note, a thank you), set no_choice to true.
- If a colour is not in the list, the quantities can't add up, or the meaning is not certain, set understood to false and explain why. Never guess.
Write the reason in ${config.openai.teamLanguage}.`;

const DRAFT_RULES = `From an Allegro listing's title and description, extract the colours a buyer can choose for the set, with their numbers as the listing gives them (01, 02, ...), and how many towels or pieces one set contains.
Keep the colour names as written in the listing. If the listing doesn't number the colours, number them 01, 02, ... in the listing's order. If there is no colour list, return an empty list.`;

const optionList = (options) => options.map((option) => `${option.code} ${option.label}`).join('\n');

/** Defaults are per set; several sets get them several times. */
export function scaledDefaults(defaults, sets) {
  return defaults.map((pick) => ({ code: pick.code, quantity: pick.quantity * sets }));
}

export async function readComment(row) {
  const towels = row.pieces * row.sets;
  const answer = JSON.parse(await complete(READ_RULES, [
    `Listing: ${row.title}`,
    `Towels in this order: ${towels} (${row.sets} set${row.sets > 1 ? 's' : ''} of ${row.pieces}).`,
    `Colour list:\n${optionList(row.options)}`,
    row.notes ? `Seller's notes: ${row.notes}` : null,
    row.description ? `Listing description (for context):\n${row.description.slice(0, DESCRIPTION_CHARS)}` : null,
    `Buyer's comment:\n${row.comment}`,
  ].filter(Boolean).join('\n\n'), READ_SCHEMA));
  return answer;
}

async function store(db, row, status, picks, reason) {
  return db('POST', 'rpc/store_order_choice', {
    target: row.order_id, line: row.line_index, offer: row.offer_id, choice_status: status,
    buyer_comment: row.comment, raw_picks: picks, reason,
  });
}

/** Reads the colours of new orders of set-up listings. */
export async function readChoices(db) {
  if (!translationEnabled) return;
  const rows = await db('POST', 'rpc/choices_to_read', { max_rows: BATCH });
  for (const row of rows ?? []) {
    try {
      if (!row.comment?.trim()) {
        if (!row.defaults?.length) await store(db, row, 'review', [], 'No comment and no default colours set for this listing.');
        else await store(db, row, 'default', scaledDefaults(row.defaults, row.sets), null);
        continue;
      }
      const answer = await readComment(row);
      if (answer.no_choice) {
        if (!row.defaults?.length) await store(db, row, 'review', [], answer.reason || 'The comment has no colours and no default colours are set.');
        else await store(db, row, 'default', scaledDefaults(row.defaults, row.sets), null);
      } else if (!answer.understood) {
        await store(db, row, 'review', [], answer.reason || 'The comment is not clear.');
      } else {
        await store(db, row, 'resolved', answer.picks, null);
      }
    } catch (err) {
      // Tried again on the next run.
      console.error(`Colour choice for order ${row.order_id} not read:`, err.message);
    }
  }
}

/** Drafts a listing's colour list when staff press the AI button. Runs alongside the queue. */
export function runChoiceDrafts(db) {
  if (draftsRunning || !translationEnabled) return;
  draftsRunning = true;
  (async () => {
    const tasks = await db('GET', 'ai_tasks?status=eq.pending&kind=eq.draft_choices&select=id,offer_id&order=created_at&limit=3');
    for (const task of tasks) {
      const update = (changes) => db('PATCH', `ai_tasks?id=eq.${task.id}`, changes, 'return=minimal');
      await update({ status: 'running' });
      try {
        const [offer] = await db('GET', `allegro_products?id=eq.${task.offer_id}&select=name,description`);
        if (!offer) throw new Error('This listing is not in the CRM.');
        const draft = JSON.parse(await complete(DRAFT_RULES, `Title: ${offer.name}\n\nDescription:\n${(offer.description ?? '').slice(0, DESCRIPTION_CHARS)}`, DRAFT_SCHEMA));
        await update({ status: 'done', result: draft, finished_at: new Date().toISOString() });
      } catch (err) {
        console.error('Colour list draft failed:', err.message);
        await update({ status: 'failed', error: 'The AI did not answer. Try again in a minute.', finished_at: new Date().toISOString() });
      }
    }
  })()
    .catch((err) => console.error('Colour list drafts error:', err.message))
    .finally(() => (draftsRunning = false));
}
