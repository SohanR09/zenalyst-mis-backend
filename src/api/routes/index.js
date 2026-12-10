import { Router } from 'express';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import * as Q from '../../db/queries.js';
import { getPool } from '../../db/pool.js';
import { config, ROOT } from '../../config.js';
import { runPipelineInWorker } from '../../workers/runInWorker.js';
import { toCsv, MATCH_COLUMNS, EXCEPTION_COLUMNS } from '../../output/writers.js';
import { brsCsvRows, BRS_CSV_COLUMNS } from '../../mis/brs.js';
import { STANDARD_COLUMNS } from '../../rules/apply.js';
import { renderReview } from '../../rules/compile.js';

const r = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function monthParam(req) {
  const m = req.query.month;
  if (m == null || m === '') return null;
  if (!Q.isMonth(m)) throw new Q.BadRequest('month must look like 2026-07');
  return m;
}
const runOf = (req) => Q.resolveRunId(req.query.run_id != null ? Number(req.query.run_id) : null);

r.get('/health', wrap(async (req, res) => {
  const t0 = Date.now();
  await getPool().query('SELECT 1');
  const { rows } = await getPool().query('SELECT id, finished_at, months FROM latest_run');
  res.json({ status: 'ok', db: 'connected', db_latency_ms: Date.now() - t0, latest_run: rows[0] ?? null });
}));

// ---- runs ----
r.get('/runs', wrap(async (req, res) => res.json(await Q.listRuns())));
// Lets the dashboard know whether to ask for the API key before starting a run.
r.get('/runs/auth', (req, res) => res.json({ key_required: Boolean(config.runApiKey) }));
r.get('/runs/latest', wrap(async (req, res) => res.json(await Q.getRun(await Q.resolveRunId()))));
r.get('/runs/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new Q.BadRequest('run id must be a positive number');
  res.json(await Q.getRun(id));
}));

// POST /runs is the only endpoint that changes data: it needs the API key (when RUN_API_KEY is set)
// and is limited to a few calls per 10 minutes per IP.
function requireRunKey(req, res, next) {
  if (!config.runApiKey) return next();
  const given = Buffer.from(String(req.get('x-api-key') ?? ''));
  const want = Buffer.from(config.runApiKey);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return next();
  return res.status(401).json({ error: 'This action needs the API key (header x-api-key).' });
}
const runLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many runs started; try again in a few minutes.' } });


let running = false;
r.post('/runs', runLimiter, requireRunKey, wrap(async (req, res) => {
  if (running) return res.status(409).json({ error: 'A run is already in progress' });
  const requested = req.body?.input_dir ? path.resolve(ROOT, req.body.input_dir) : config.dataDir;
  if (!requested.startsWith(ROOT)) throw new Q.BadRequest('input_dir must be a folder inside the project');
  // Optional rule engine: {"rules": "rules/rules_sample.md"} or {"compiled_rules": "rules/x.compiled.json"}
  const inProject = (p) => {
    if (!p) return null;
    const abs = path.resolve(ROOT, String(p));
    if (!abs.startsWith(ROOT)) throw new Q.BadRequest('rules files must be inside the project');
    return abs;
  };
  const rules = req.body?.rules || req.body?.compiled_rules
    ? { rulesFile: inProject(req.body.rules), compiledFile: inProject(req.body.compiled_rules), compileOnly: false }
    : null;
  running = true;
  try {
    // Heavy work runs on a worker thread: the API keeps serving other requests meanwhile.
    const summary = await runPipelineInWorker({
      inputDir: requested,
      outputDir: req.body?.write_output === false ? null : config.outputDir,
      month: req.body?.month ?? null,
      mode: req.body?.mode === 'append' ? 'append' : 'replace',
      allowNoDb: false,
      rules,
    });
    res.status(201).json(summary);
  } catch (err) {
    // Problems with the input (missing file or column) are the caller's to fix: 400 with the reason.
    if (/Could not find the|missing column|Input folder not found/i.test(err.message)) throw new Q.BadRequest(err.message);
    throw err;
  } finally {
    running = false;
  }
}));

// ---- MIS ----
r.get('/months', wrap(async (req, res) => res.json(await Q.getMonths(await runOf(req)))));
r.get('/mis', wrap(async (req, res) => res.json(await Q.getMis(await runOf(req), monthParam(req)))));
r.get('/mis/trend', wrap(async (req, res) => {
  const all = await Q.getMis(await runOf(req));
  res.json(Object.entries(all).map(([month, v]) => ({ month, ...v, top_5_vendors: undefined })));
}));
r.get('/mis/:month', wrap(async (req, res) => {
  if (!Q.isMonth(req.params.month)) throw new Q.BadRequest('month must look like 2026-07');
  res.json((await Q.getMis(await runOf(req), req.params.month))[req.params.month]);
}));
// Bank reconciliation statement (bonus): book balance -> reconciling items -> bank balance.
r.get('/brs', wrap(async (req, res) => res.json(await Q.getBrs(await runOf(req), monthParam(req)))));
r.get('/dashboard', wrap(async (req, res) => res.json(await Q.dashboard(await runOf(req), monthParam(req)))));

// ---- reconciliation results ----
r.get('/matches', wrap(async (req, res) => res.json(await Q.listMatches(await runOf(req), { ...req.query, month: monthParam(req) }))));
r.get('/matches/summary', wrap(async (req, res) => res.json(await Q.matchSummary(await runOf(req), monthParam(req)))));
r.get('/matches/:matchId', wrap(async (req, res) => res.json(await Q.getMatchGroup(await runOf(req), req.params.matchId))));
r.get('/exceptions', wrap(async (req, res) => res.json(await Q.listExceptions(await runOf(req), { ...req.query, month: monthParam(req) }))));
r.get('/exceptions/summary', wrap(async (req, res) => res.json(await Q.exceptionSummary(await runOf(req), monthParam(req)))));

// ---- records ----
r.get('/invoices', wrap(async (req, res) => res.json(await Q.listInvoices(await runOf(req), { ...req.query, month: monthParam(req) }))));
r.get('/vouchers', wrap(async (req, res) => res.json(await Q.listVouchers(await runOf(req), { ...req.query, month: monthParam(req) }))));
r.get('/bank-lines', wrap(async (req, res) => res.json(await Q.listBankLines(await runOf(req), { ...req.query, month: monthParam(req) }))));
r.get('/records/:source/:id', wrap(async (req, res) => res.json(await Q.traceRecord(await runOf(req), req.params.source, req.params.id))));
r.get('/parties', wrap(async (req, res) => res.json(await Q.listParties(req.query))));
r.get('/data-quality', wrap(async (req, res) => res.json(await Q.dataQuality(await runOf(req)))));

// ---- exports: the scored files, generated from the database ----
r.get('/export/matches.csv', wrap(async (req, res) => {
  const { items } = await Q.listMatches(await runOf(req), { month: monthParam(req), limit: 100000 });
  res.type('text/csv').attachment(`matches${req.query.month ? `_${req.query.month}` : ''}.csv`)
    .send(toCsv(items.map((m) => ({ ...m, confidence: Number.isInteger(m.confidence) ? m.confidence.toFixed(1) : m.confidence })), MATCH_COLUMNS));
}));
r.get('/export/exceptions.csv', wrap(async (req, res) => {
  const { items } = await Q.listExceptions(await runOf(req), { month: monthParam(req), limit: 100000 });
  res.type('text/csv').attachment(`exceptions${req.query.month ? `_${req.query.month}` : ''}.csv`).send(toCsv(items, EXCEPTION_COLUMNS));
}));
r.get('/export/mis_summary.json', wrap(async (req, res) => {
  res.attachment('mis_summary.json').json(await Q.getMis(await runOf(req), monthParam(req)));
}));
r.get('/export/bank_reconciliation.csv', wrap(async (req, res) => {
  const s = await Q.getBrs(await runOf(req), monthParam(req));
  res.type('text/csv').attachment(`bank_reconciliation_${s.month}.csv`).send(toCsv(brsCsvRows(s), BRS_CSV_COLUMNS));
}));
r.get('/export/bank_reconciliation.json', wrap(async (req, res) => {
  const s = await Q.getBrs(await runOf(req), monthParam(req));
  res.attachment(`bank_reconciliation_${s.month}.json`).json(s);
}));

// ---- bonus: rule engine ----
r.get('/rules', wrap(async (req, res) => res.json(await Q.getRuleSet(req.query.id ? Number(req.query.id) : null))));
r.get('/rules/history', wrap(async (req, res) => res.json(await Q.listRuleSets())));
r.get('/standard-records', wrap(async (req, res) => res.json(await Q.listStandardRecords({ ...req.query, month: monthParam(req) }))));
r.get('/standard-records/summary', wrap(async (req, res) => res.json(await Q.standardRecordSummary())));
r.get('/export/standard_records.csv', wrap(async (req, res) => {
  res.type('text/csv').attachment('standard_records.csv').send(toCsv(await Q.allStandardRecords(), STANDARD_COLUMNS));
}));
r.get('/export/rules_compiled.json', wrap(async (req, res) => res.attachment('rules_compiled.json').json((await Q.getRuleSet()).compiled)));
r.get('/export/rules_review.md', wrap(async (req, res) => {
  const rs = await Q.getRuleSet();
  res.type('text/markdown').attachment('rules_review.md')
    .send(renderReview(rs.compiled, { rulesFile: rs.rules_file, hash: rs.rules_hash, model: rs.model, source: 'database', issues: rs.issues }));
}));

export default r;
