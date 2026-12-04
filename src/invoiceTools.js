// "Invoice check & WZ" in the CRM. Admins upload an order list and ask for a check, a WZ preview or
// WZ creation; the CRM writes the request to invoice_tool_jobs and this runs it with the Python tools in
// scripts/ (the same ones used from the terminal), against the main Fakturownia. For a check it first reads
// every order from Allegro through the bot's own shop logins (never a second login: refresh tokens rotate),
// and the unclear ones are judged by the AI (OPENAI_API_KEY). Files live in the private "invoice-tools"
// bucket. One job at a time.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const BUCKET = 'invoice-tools';
const SCRIPT = fileURLToPath(new URL('../scripts/tool_job.py', import.meta.url));
const PYTHON = process.env.PYTHON || 'python3';
const PROGRESS_EVERY_MS = 1500;
const JOB_TIMEOUT_MS = 45 * 60 * 1000;

export const invoiceToolsEnabled = Boolean(process.env.MAIN_FAKTUROWNIA_URL && process.env.MAIN_FAKTUROWNIA_TOKEN);

let running = false;
let recovered = false;

const storageUrl = (path) => `${config.supabase.url}/storage/v1/object/${BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;
const storageHeaders = () => ({ apikey: config.supabase.serviceKey, Authorization: `Bearer ${config.supabase.serviceKey}` });

async function download(path, to) {
  const res = await fetch(storageUrl(path), { headers: storageHeaders() });
  if (!res.ok) throw new Error(`The file could not be read (${res.status}).`);
  await writeFile(to, Buffer.from(await res.arrayBuffer()));
}

async function upload(path, from) {
  const res = await fetch(storageUrl(path), {
    method: 'POST',
    headers: { ...storageHeaders(), 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'x-upsert': 'true' },
    body: await readFile(from),
  });
  if (!res.ok) throw new Error(`The result file could not be stored (${res.status}).`);
}

/** Runs tool_job.py, passing its progress on; resolves with its result or rejects with its message. */
export function runTool(jobFile, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [SCRIPT, jobFile], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '';
    let result = null;
    let failure = null;
    const timer = setTimeout(() => {
      failure = 'The job took too long and was stopped.';
      child.kill('SIGKILL');
    }, JOB_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.event === 'progress') onProgress(event);
        else if (event.event === 'result') result = event;
        else if (event.event === 'error') failure = event.message;
      }
    });
    // Tracebacks and warnings go to the bot's log only.
    child.stderr.on('data', (chunk) => process.stderr.write(`[invoice tools] ${chunk}`));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`The tool could not start: ${err.code ?? err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (result && code === 0) resolve(result);
      else reject(new Error(failure || `The tool stopped unexpectedly (exit ${code}).`));
    });
  });
}

const RESULT_NAMES = { check: 'invoice_check', wz_plan: 'wz_preview', wz_create: 'wz_created', sku_import: 'sku_import' };
const ALLEGRO_PARALLEL = 4;
// Only what the matching uses; addresses and contacts stay on the server and are deleted with the job's files.
const ORDER_FIELDS = ['id', 'status', 'buyer', 'delivery', 'invoice', 'lineItems', 'summary', 'payment', 'fulfillment'];

/** Reads each order from Allegro, trying the shop that answered last first. Unknown orders stay null. */
export async function readAllegroOrders(shops, ids, onProgress) {
  const clients = [...shops.values()].filter((shop) => shop.allegro);
  const found = {};
  let preferred = 0;
  let done = 0;
  const queue = [...ids];
  async function worker() {
    for (let id = queue.shift(); id; id = queue.shift()) {
      found[id] = null;
      for (let i = 0; i < clients.length; i += 1) {
        const index = (preferred + i) % clients.length;
        const order = await clients[index].allegro.order(id);
        if (order) {
          preferred = index;
          found[id] = Object.fromEntries(ORDER_FIELDS.map((key) => [key, order[key]]));
          break;
        }
      }
      done += 1;
      onProgress({ stage: 'Reading orders from Allegro', done, total: ids.length });
    }
  }
  await Promise.all(Array.from({ length: Math.min(ALLEGRO_PARALLEL, ids.length) }, worker));
  return found;
}

// ─── SKU dictionary ─────────────────────────────────────────────────────────

/** The whole dictionary, keyed like the Python tools expect. */
async function loadSkuMap(db) {
  const map = {};
  for (let offset = 0; ; offset += 1000) {
    const rows = await db('GET', `sku_warehouse_map?select=key,label,components,source,seen_count,conflict,conflict_source,offer_ids&order=key&limit=1000&offset=${offset}`);
    rows.forEach((row) => (map[row.key] = row));
    if (rows.length < 1000) return map;
  }
}

/** Components in one comparable form: codes upper-cased, sorted, units rounded. */
const normalise = (components) => JSON.stringify(
  [...(components ?? [])]
    .map((part) => ({ code: String(part.code ?? '').trim().toUpperCase(), units: Math.round(Number(part.units ?? 1) * 10000) / 10000 }))
    .sort((a, b) => a.code.localeCompare(b.code)),
);

/**
 * Adds entries to the dictionary. A learned pair (file) never overwrites anything: if it disagrees, it is kept
 * as a conflict for a person. An imported list replaces learned entries but not ones a person set by hand.
 */
export async function mergeSkuEntries(db, existing, entries, source) {
  const counts = { added: 0, confirmed: 0, replaced: 0, conflicts: 0 };
  const rows = [];
  const now = new Date().toISOString();
  for (const entry of entries) {
    const components = JSON.parse(normalise(entry.components));
    if (!entry.key || !components.length || components.some((part) => !part.code || !(part.units > 0))) continue;
    const old = existing[entry.key];
    const offerIds = [...new Set([...(old?.offer_ids ?? []), ...(entry.offerId ? [String(entry.offerId)] : [])])];
    const base = { key: entry.key, label: old?.label || entry.label || null, offer_ids: offerIds, updated_at: now };
    if (!old) {
      rows.push({ ...base, components, source, seen_count: 1, conflict: null, conflict_source: null });
      counts.added += 1;
    } else if (normalise(old.components) === normalise(components)) {
      rows.push({ ...base, components: old.components, source: old.source, seen_count: (old.seen_count ?? 1) + (source === 'file' ? 1 : 0),
        conflict: old.conflict, conflict_source: old.conflict_source });
      counts.confirmed += 1;
    } else if (source === 'import' && old.source !== 'manual') {
      rows.push({ ...base, components, source, seen_count: 1, conflict: null, conflict_source: null });
      counts.replaced += 1;
    } else {
      rows.push({ ...base, components: old.components, source: old.source, seen_count: old.seen_count ?? 1,
        conflict: components, conflict_source: source });
      counts.conflicts += 1;
    }
    existing[entry.key] = { ...old, ...rows.at(-1) };
  }
  for (let i = 0; i < rows.length; i += 200) {
    await db('POST', 'sku_warehouse_map?on_conflict=key', rows.slice(i, i + 200), 'resolution=merge-duplicates,return=minimal');
  }
  return counts;
}

async function runJob(db, shops, job) {
  const update = (changes) => db('PATCH', `invoice_tool_jobs?id=eq.${job.id}`, changes, 'return=minimal');
  await update({ status: 'running', started_at: new Date().toISOString(), progress: { stage: 'Starting' } });
  const dir = await mkdtemp(join(tmpdir(), 'invoice-tool-'));
  try {
    // Pasted order IDs arrive as .txt, lists and check results as .xlsx.
    const input = join(dir, job.kind === 'check' && /\.txt$/i.test(job.input_path ?? '') ? 'input.txt' : 'input.xlsx');
    const output = join(dir, 'result.xlsx');
    if (job.kind === 'check' || job.kind === 'sku_import') {
      await download(job.input_path, input);
    } else {
      // A WZ job works from the result Excel of its check.
      const [source] = await db('GET', `invoice_tool_jobs?id=eq.${job.source_job_id}&select=kind,status,result_path`);
      if (!source || source.kind !== 'check' || source.status !== 'done' || !source.result_path) {
        throw new Error('The invoice check this is based on is not finished.');
      }
      await download(source.result_path, input);
    }
    let last = 0;
    const report = ({ stage, done, total }) => {
      if (Date.now() - last < PROGRESS_EVERY_MS && done !== total) return;
      last = Date.now();
      update({ progress: { stage, done, total } }).catch(() => {});
    };

    const spec = { kind: job.kind, input, output, params: job.params ?? {} };
    let skuMap = null;
    if (job.kind === 'check') {
      skuMap = await loadSkuMap(db);
      spec.skuMap = join(dir, 'sku_map.json');
      await writeFile(spec.skuMap, JSON.stringify(skuMap));
      // The orders as Allegro knows them (buyer, delivery, invoice details, amount paid) make the match exact.
      const idsFile = join(dir, 'ids.json');
      await writeFile(idsFile, JSON.stringify({ kind: 'order_ids', input, output: join(dir, 'unused.xlsx') }));
      const { rows: ids } = await runTool(idsFile, report);
      const orders = await readAllegroOrders(shops, ids, report);
      spec.allegro = join(dir, 'allegro.json');
      await writeFile(spec.allegro, JSON.stringify(orders));
    }
    const jobFile = join(dir, 'job.json');
    await writeFile(jobFile, JSON.stringify(spec));
    const result = await runTool(jobFile, report);

    if (job.kind === 'check' && result.learned?.length) {
      // Every checked spisanie file teaches the dictionary its offer → warehouse product pairs.
      result.summary.learned = await mergeSkuEntries(db, skuMap, result.learned, 'file');
    }
    if (job.kind === 'sku_import') {
      result.summary = { ...result.summary, ...(await mergeSkuEntries(db, await loadSkuMap(db), result.rows, 'import')) };
      result.rows = [];
    }

    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    let resultPath = null;
    if (job.kind !== 'sku_import') {
      resultPath = `${job.id}/${RESULT_NAMES[job.kind]}_${stamp}.xlsx`;
      await upload(resultPath, output);
    }
    await update({
      status: 'done',
      result: { summary: result.summary, rows: result.rows },
      result_path: resultPath,
      progress: null,
      finished_at: new Date().toISOString(),
    });
    console.log(`Invoice tool ${job.kind} done:`, JSON.stringify(result.summary));
  } catch (err) {
    console.error(`Invoice tool ${job.kind} failed:`, err.message);
    await update({ status: 'failed', error: String(err.message).slice(0, 500), progress: null, finished_at: new Date().toISOString() });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Picks up the next requested job. Called from the CRM queue every few seconds. */
export function runInvoiceToolJobs(db, shops) {
  if (running) return;
  running = true;
  (async () => {
    if (!recovered) {
      // A job that was running when the bot restarted will never finish: say so instead of spinning forever.
      await db('PATCH', 'invoice_tool_jobs?status=eq.running', {
        status: 'failed', error: 'Stopped because the server restarted. Run it again.', progress: null, finished_at: new Date().toISOString(),
      }, 'return=minimal');
      recovered = true;
    }
    const [job] = await db('GET', 'invoice_tool_jobs?status=eq.pending&select=*&order=created_at&limit=1');
    if (job) await runJob(db, shops, job);
  })()
    .catch((err) => console.error('Invoice tools error:', err.message))
    .finally(() => (running = false));
}
