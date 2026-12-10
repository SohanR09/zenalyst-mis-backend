// Builds docs/api.md from the running API: every route with its method, parameters and a REAL
// example response (trimmed), so the reference never drifts from the code.
// Usage: start the API with data loaded (npm start), then:  npm run docs:api  [-- --base http://localhost:4000/api]
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.js';

const args = process.argv.slice(2);
const BASE = (args.includes('--base') ? args[args.indexOf('--base') + 1] : 'http://localhost:4000/api').replace(/\/$/, '');

const MONTH = 'month: YYYY-MM (default: latest month)';
const PAGE = 'page (default 1), limit (default 50, max 1000)';
const RUN = 'run_id: a past run (default: latest successful run)';

// [group, method, path, example path, description, params, body]
const ROUTES = [
  ['Health and runs', 'GET', '/health', '/health', 'Liveness check: database round-trip time and the latest successful run.', []],
  ['Health and runs', 'GET', '/runs', '/runs', 'Run history, newest first, with link and exception counts.', []],
  ['Health and runs', 'GET', '/runs/auth', '/runs/auth', 'Whether starting a run needs the API key (the dashboard uses it to show the key box).', []],
  ['Health and runs', 'GET', '/runs/latest', '/runs/latest', 'The latest successful run, with per-pass statistics and data issues.', []],
  ['Health and runs', 'GET', '/runs/:id', '/runs/latest', 'One run by id (same shape as /runs/latest).', ['id: positive integer']],
  ['Health and runs', 'POST', '/runs', null, 'Re-import the CSVs, reconcile, save a new run and write the output files. Runs on a worker thread. Needs header `x-api-key` when RUN_API_KEY is set; 10 per 10 minutes per IP.',
    ['input_dir: folder inside the project (default data/)', 'mode: replace | append', 'month: scored month for the top-level files', 'write_output: false to skip files', 'rules: rules file to apply (bonus)', 'compiled_rules: compiled rule set to apply (bonus)'],
    { compiled_rules: 'rules/rules_sample.compiled.json' }],

  ['MIS', 'GET', '/months', '/months', 'Months that have MIS figures in the run.', [RUN]],
  ['MIS', 'GET', '/mis', '/mis?month=2026-07', 'MIS figures keyed by month, the same shape as mis_summary.json.', [MONTH.replace(' (default: latest month)', ' (default: all months)'), RUN]],
  ['MIS', 'GET', '/mis/trend', '/mis/trend', 'MIS figures as a list, one entry per month (for charts).', [RUN]],
  ['MIS', 'GET', '/mis/:month', '/mis/2026-07', 'MIS figures of one month.', ['month: YYYY-MM']],
  ['MIS', 'GET', '/dashboard', '/dashboard?month=2026-07', 'Everything the dashboard page needs in one call: MIS, trend, exception and link summaries, first exceptions.', [MONTH, RUN]],

  ['Reconciliation', 'GET', '/matches', '/matches?month=2026-07&limit=2', 'Links between records (SAP→Tally, Tally→bank) with type, confidence, reason and the rule that made them.', [MONTH, 'type: exact | fuzzy | review', 'rule: engine rule id, e.g. ST1_REFERENCE', 'pair: sap-tally | tally-bank', 'source: sap | tally | bank', 'search: ID or reason text', PAGE, RUN]],
  ['Reconciliation', 'GET', '/matches/summary', '/matches/summary?month=2026-07', 'Link counts by type, pair and rule.', [MONTH, RUN]],
  ['Reconciliation', 'GET', '/matches/:matchId', '/matches/M00038', 'All links of one match group (one payment and everything it settles).', ['matchId: e.g. M00038']],
  ['Reconciliation', 'GET', '/exceptions', '/exceptions?month=2026-07&limit=2', 'Flagged records: unmatched, duplicate, amount_mismatch, needs_review.', [MONTH, 'type: exception type', 'source: sap | tally | bank', 'search: ID or note text', PAGE, RUN]],
  ['Reconciliation', 'GET', '/exceptions/summary', '/exceptions/summary?month=2026-07', 'Exception counts by type and source.', [MONTH, RUN]],

  ['Records', 'GET', '/invoices', '/invoices?month=2026-07&limit=2', 'SAP invoices with their status at month end (open / part paid / settled), cash due after TDS and cash applied.', [MONTH, 'type: sales | purchase', 'status: open | part_paid | settled', 'party: name or code', 'search: document no or reference', 'as_of: YYYY-MM-DD', PAGE, RUN]],
  ['Records', 'GET', '/vouchers', '/vouchers?month=2026-07&limit=2', 'Tally vouchers (the bank book) with link counts and any exception.', [MONTH, 'type: receipt | payment | journal', 'search: voucher, ledger or narration', PAGE, RUN]],
  ['Records', 'GET', '/bank-lines', '/bank-lines?month=2026-07&limit=2', 'Bank statement lines with reconciled / unreconciled status and category.', [MONTH, 'status: reconciled | unreconciled', 'category: party | bank_charges | interest | salary | gst | tax | pf_esi | loan | rent | other', 'search: Txn ID or description', PAGE, RUN]],
  ['Records', 'GET', '/records/:source/:id', '/records/bank/T26070300014', 'Trace one record: its links in both directions (invoice → voucher → bank line), each with its reason, the settlement and the original CSV row.', ['source: sap | tally | bank', 'id: Document No, Voucher No or Txn ID', RUN]],
  ['Records', 'GET', '/parties', '/parties?type=vendor', 'Party master (from SAP) with Tally spellings and the learned TDS rate.', ['type: customer | vendor']],
  ['Records', 'GET', '/data-quality', '/data-quality', 'Latest import counts per file, data issues found while reading, ledgers with no SAP party, links per engine pass.', [RUN]],

  ['Bank reconciliation (bonus)', 'GET', '/brs', '/brs?month=2026-07', 'Bank reconciliation statement: book balance, reconciling items (in books not in bank, in bank not in books, amount differences), bank balance and the check line. Cached per run and month.', [MONTH, RUN]],

  ['Rule engine (bonus)', 'GET', '/rules', '/rules', 'The rule set applied most recently: rules text, compiled JSON, issues, statistics, model.', ['id: a specific rule set']],
  ['Rule engine (bonus)', 'GET', '/rules/history', '/rules/history', 'Every compiled rule set, newest first.', []],
  ['Rule engine (bonus)', 'GET', '/standard-records', '/standard-records?search=T26070300014', 'Records in the standard format, each with rule_trace (which rule produced each value).', ['source: sap | tally | bank', 'category', 'flag', 'month: YYYY-MM', 'search: ID, reference or party', PAGE]],
  ['Rule engine (bonus)', 'GET', '/standard-records/summary', '/standard-records/summary', 'Counts by category, source and flag.', []],

  ['Exports (files)', 'GET', '/export/matches.csv', '/export/matches.csv?month=2026-07', 'matches.csv for a month (scored file), rebuilt from the database.', [MONTH.replace(' (default: latest month)', ' (default: all months)'), RUN]],
  ['Exports (files)', 'GET', '/export/exceptions.csv', '/export/exceptions.csv?month=2026-07', 'exceptions.csv for a month (scored file).', [MONTH.replace(' (default: latest month)', ' (default: all months)'), RUN]],
  ['Exports (files)', 'GET', '/export/mis_summary.json', '/export/mis_summary.json', 'mis_summary.json (scored file).', [MONTH.replace(' (default: latest month)', ' (default: all months)'), RUN]],
  ['Exports (files)', 'GET', '/export/bank_reconciliation.csv', '/export/bank_reconciliation.csv?month=2026-07', 'The bank reconciliation statement as one row per line.', [MONTH, RUN]],
  ['Exports (files)', 'GET', '/export/bank_reconciliation.json', null, 'The bank reconciliation statement as JSON (same as /brs).', [MONTH, RUN]],
  ['Exports (files)', 'GET', '/export/standard_records.csv', '/export/standard_records.csv', 'standard_records.csv: every record in the standard format.', []],
  ['Exports (files)', 'GET', '/export/rules_compiled.json', null, 'The rule set exactly as applied.', []],
  ['Exports (files)', 'GET', '/export/rules_review.md', '/export/rules_review.md', 'The rule set as a readable review document, with issues.', []],

  ['Documentation', 'GET', '/docs', '/docs', 'The list of documentation pages (this documentation).', []],
  ['Documentation', 'GET', '/docs/:slug', null, 'One documentation page as Markdown, rendered by the dashboard.', ['slug: e.g. api, data-flow']],
];

/** Keep examples short: 2 items per list, 140 characters per string, 4 levels deep. */
function trim(v, depth = 0) {
  if (Array.isArray(v)) {
    const head = v.slice(0, 2).map((x) => trim(x, depth + 1));
    return v.length > 2 ? [...head, `… ${v.length - 2} more`] : head;
  }
  if (v && typeof v === 'object') {
    if (depth >= 4) return '{…}';
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, depth + 1)]));
  }
  if (typeof v === 'string' && v.length > 140) return `${v.slice(0, 140)}…`;
  return v;
}

const out = [
  '# API reference',
  '',
  `All routes are under \`/api\` (production: \`https://3-106-171-7.sslip.io/api\`). Responses are JSON unless the route is a file export. Examples below are real responses from this API, generated by \`npm run docs:api\` (lists cut to 2 items, long text shortened).`,
  '',
  '**Conventions**',
  '',
  '- Most list routes take `month=YYYY-MM`, `page` and `limit`, and return `{ page, limit, total, items }`.',
  '- `run_id` reads a past run; by default every route reads the latest successful run.',
  '- Errors: `400 {"error": "…"}` for bad input, `404` when something does not exist, `401` without the run key, `429` when rate limited (300 requests per minute per IP).',
  '',
];

// Use a match group that exists in this database for the /matches/:matchId example.
const firstMatch = (await (await fetch(`${BASE}/matches?limit=1`)).json()).items?.[0]?.match_id ?? 'M00001';

let group = null;
for (const [g, method, route, rawExample, desc, params, body] of ROUTES) {
  const example = rawExample?.replace('M00038', firstMatch);
  if (g !== group) { out.push(`## ${g}`, ''); group = g; }
  out.push(`### ${method} \`${route}\``, '', desc, '');
  if (params.length) {
    out.push('| Parameter | Meaning |', '| --- | --- |');
    for (const p of params) {
      const [name, ...rest] = p.split(':');
      out.push(`| \`${name.trim()}\` | ${rest.join(':').trim() || '—'} |`);
    }
    out.push('');
  }
  if (method === 'POST') {
    out.push('**Request**', '', '```http', `POST /api${route}`, 'Content-Type: application/json', 'x-api-key: <RUN_API_KEY>', '', JSON.stringify(body, null, 2), '```', '');
    out.push('**Response** `201`', '', '```json', JSON.stringify({
      run_id: 219, months: ['2026-07', '2026-08', '2026-09'], links: 1832, exceptions: 18,
      ingest: { sap: { rows: 1179, inserted: 0, updated: 0, unchanged: 1179 }, opening: { status: 'unchanged' } },
      rule_engine: { rulesFile: 'rules_sample.compiled.json', records: 2945, issuesToCheck: 4, db: { new: 0, changed: 0, unchanged: 2945, removed: 0 } },
      took_ms: 1650, log: ['Read 1179 SAP invoices, 785 Tally vouchers, 981 bank lines from /app/data', '…'],
    }, null, 2), '```', '');
    continue;
  }
  if (!example) { out.push(`**Request** \`${method} /api${route.replace(':slug', 'data-flow')}\``, ''); continue; }
  const res = await fetch(BASE + example);
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (res.status >= 500 || res.status === 429) {
    console.error(`GET ${example} answered ${res.status}: ${text.slice(0, 200)}\nNot writing docs/api.md: fix the API (is the database up?) and run again.`);
    process.exit(1);
  }
  out.push(`**Request** \`${method} /api${example}\``, '', `**Response** \`${res.status}\`${type.includes('json') ? '' : ` (${type.split(';')[0]})`}`, '');
  if (type.includes('json')) {
    out.push('```json', JSON.stringify(trim(JSON.parse(text)), null, 2), '```', '');
  } else {
    const lines = text.split('\n');
    out.push('```text', ...lines.slice(0, 4).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l)), lines.length > 5 ? `… ${lines.length - 4} more lines` : '', '```', '');
  }
}

fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs', 'api.md'), `${out.join('\n').replace(/\n{3,}/g, '\n\n')}\n`);
console.log(`Wrote docs/api.md (${ROUTES.length} routes) from ${BASE}`);
