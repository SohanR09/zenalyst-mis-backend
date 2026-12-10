// Read-side queries for the REST API. Everything is read from the latest successful run
// (or a run passed explicitly), so the API always shows exactly what the output files show.
import { getPool } from './pool.js';

const q = (sql, params) => getPool().query(sql, params);
const num = (v) => (v == null ? null : Number(v));

export class NotFound extends Error {}
export class BadRequest extends Error {}

export const isMonth = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m ?? '');

export async function resolveRunId(runId) {
  if (runId != null) {
    const { rows } = await q("SELECT id FROM recon_runs WHERE id = $1 AND status = 'succeeded'", [runId]);
    if (!rows.length) throw new NotFound(`Run ${runId} not found`);
    return rows[0].id;
  }
  const { rows } = await q('SELECT id FROM latest_run');
  if (!rows.length) throw new NotFound('No reconciliation run yet. Run `npm run seed` or POST /api/runs.');
  return rows[0].id;
}

export async function listRuns() {
  const { rows } = await q(`SELECT r.id, r.status, r.started_at, r.finished_at, r.input_dir, r.months, r.error,
      (SELECT count(*) FROM match_links m WHERE m.run_id = r.id) AS links,
      (SELECT count(*) FROM exceptions e WHERE e.run_id = r.id) AS exceptions
    FROM recon_runs r ORDER BY r.id DESC`);
  return rows;
}

export async function getRun(runId) {
  const { rows } = await q('SELECT * FROM recon_runs WHERE id = $1', [runId]);
  if (!rows.length) throw new NotFound(`Run ${runId} not found`);
  return rows[0];
}

const misRow = (r) => ({
  revenue: num(r.revenue),
  expenses: num(r.expenses),
  net_cash_flow: num(r.net_cash_flow),
  closing_bank_balance: num(r.closing_bank_balance),
  receivables_outstanding: num(r.receivables_outstanding),
  payables_outstanding: num(r.payables_outstanding),
  top_5_vendors: r.top_5_vendors,
  unreconciled_count: r.unreconciled_count,
  unreconciled_amount: num(r.unreconciled_amount),
});

/** Same shape as mis_summary.json: { "2026-07": {...}, ... } */
export async function getMis(runId, month) {
  const { rows } = await q(`SELECT * FROM mis_monthly WHERE run_id = $1 ${month ? 'AND month = $2' : ''} ORDER BY month`,
    month ? [runId, month] : [runId]);
  if (month && !rows.length) throw new NotFound(`No MIS figures for ${month}`);
  return Object.fromEntries(rows.map((r) => [r.month.trim(), misRow(r)]));
}

export async function getMonths(runId) {
  const { rows } = await q('SELECT month FROM mis_monthly WHERE run_id = $1 ORDER BY month', [runId]);
  return rows.map((r) => r.month.trim());
}

// Month filter for links follows the answer key: SAP->Tally by voucher date; Tally->bank by either date.
const LINK_MONTH_SQL = `(
  (left_source = 'sap' AND to_char(tally_date, 'YYYY-MM') = $MONTH)
  OR (left_source = 'tally' AND (to_char(tally_date, 'YYYY-MM') = $MONTH OR to_char(other_date, 'YYYY-MM') = $MONTH)))`;

function where(filters, start = 1) {
  const clauses = [];
  const params = [];
  for (const [sql, value] of filters) {
    if (value == null || value === '') continue;
    params.push(value);
    clauses.push(sql.replaceAll('$MONTH', `$${start + params.length - 1}`).replaceAll('$?', `$${start + params.length - 1}`));
  }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}

export function pageParams(query) {
  const limit = Math.min(Math.max(parseInt(query.limit ?? '50', 10) || 50, 1), 1000);
  const page = Math.max(parseInt(query.page ?? '1', 10) || 1, 1);
  return { limit, page, offset: (page - 1) * limit };
}

export async function listMatches(runId, query) {
  const { limit, page, offset } = pageParams(query);
  const w = where([
    [LINK_MONTH_SQL, query.month],
    ['match_type = $?', query.type],
    ['rule = $?', query.rule],
    ['(left_id ILIKE $? OR right_id ILIKE $? OR reason ILIKE $?)', query.search ? `%${query.search}%` : null],
  ], 2);
  let sourceSql = '';
  const params = [runId, ...w.params];
  if (query.source) { params.push(query.source); sourceSql = ` AND (left_source = $${params.length} OR right_source = $${params.length})`; }
  if (query.pair) { params.push(query.pair); sourceSql += ` AND (left_source || '-' || right_source) = $${params.length}`; }
  const base = `FROM match_links WHERE run_id = $1${w.sql}${sourceSql}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT match_id, left_source, left_id, right_source, right_id, match_type, confidence::float AS confidence, reason, rule,
         allocated_amount::float AS allocated_amount, tally_date, other_date
       ${base} ORDER BY match_id, left_source DESC, left_id, right_id LIMIT ${limit} OFFSET ${offset}`, params),
    q(`SELECT count(*)::int AS total ${base}`, params),
  ]);
  return { page, limit, total, items: rows };
}

export async function getMatchGroup(runId, matchId) {
  const { rows } = await q(`SELECT match_id, left_source, left_id, right_source, right_id, match_type, confidence::float AS confidence,
      reason, rule, allocated_amount::float AS allocated_amount FROM match_links WHERE run_id = $1 AND match_id = $2 ORDER BY left_source DESC`, [runId, matchId]);
  if (!rows.length) throw new NotFound(`Match ${matchId} not found`);
  return { match_id: matchId, links: rows };
}

export async function listExceptions(runId, query) {
  const { limit, page, offset } = pageParams(query);
  const w = where([
    ["to_char(record_date, 'YYYY-MM') = $?", query.month],
    ['exception_type = $?', query.type],
    ['source = $?', query.source],
    ['(record_id ILIKE $? OR note ILIKE $?)', query.search ? `%${query.search}%` : null],
  ], 2);
  const params = [runId, ...w.params];
  const base = `FROM exceptions WHERE run_id = $1${w.sql}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT source, record_id, exception_type, note, record_date ${base} ORDER BY record_date, source, record_id LIMIT ${limit} OFFSET ${offset}`, params),
    q(`SELECT count(*)::int AS total ${base}`, params),
  ]);
  return { page, limit, total, items: rows };
}

export async function exceptionSummary(runId, month) {
  const { rows } = await q(`SELECT exception_type, source, count(*)::int AS count FROM exceptions
    WHERE run_id = $1 ${month ? "AND to_char(record_date, 'YYYY-MM') = $2" : ''} GROUP BY 1, 2 ORDER BY 1, 2`, month ? [runId, month] : [runId]);
  const byType = {};
  for (const r of rows) byType[r.exception_type] = (byType[r.exception_type] ?? 0) + r.count;
  return { total: rows.reduce((s, r) => s + r.count, 0), by_type: byType, by_type_and_source: rows };
}

export async function matchSummary(runId, month) {
  const w = where([[LINK_MONTH_SQL, month]], 2);
  const { rows } = await q(`SELECT left_source || '-' || right_source AS pair, match_type, count(*)::int AS count
    FROM match_links WHERE run_id = $1${w.sql} GROUP BY 1, 2 ORDER BY 1, 2`, [runId, ...w.params]);
  return rows;
}

/**
 * Invoices with their payment status. `as_of=YYYY-MM-DD` shows the status on that date
 * (cash counted only from vouchers dated on or before it); without it, the status at the end of the data.
 */
export async function listInvoices(runId, query) {
  const { limit, page, offset } = pageParams(query);
  if (query.as_of && !/^\d{4}-\d{2}-\d{2}$/.test(query.as_of)) throw new BadRequest('as_of must look like 2026-07-31');
  const params = [runId, query.as_of ?? '9999-12-31'];
  const clauses = ['i.is_active', '$2::date IS NOT NULL'];
  if (query.month) { params.push(query.month); clauses.push(`to_char(i.posting_date, 'YYYY-MM') = $${params.length}`); }
  if (query.type) { params.push(query.type); clauses.push(`i.document_type = $${params.length}`); }
  if (query.party) { params.push(`%${query.party}%`); clauses.push(`(i.party_code ILIKE $${params.length} OR p.name ILIKE $${params.length})`); }
  if (query.search) { params.push(`%${query.search}%`); clauses.push(`(i.document_no ILIKE $${params.length} OR i.reference ILIKE $${params.length})`); }
  // Cash applied by the as-of date, computed once per row (LATERAL) and reused by status, filter and output.
  const cashExpr = 'c.cash';
  const statusExpr = `CASE WHEN s.settled_on IS NOT NULL AND s.settled_on <= $2::date THEN 'settled'
    WHEN ${cashExpr} > 0 THEN 'part_paid' ELSE 'open' END`;
  if (query.status) { params.push(query.status); clauses.push(`(${statusExpr}) = $${params.length}`); }
  const base = `FROM invoices i LEFT JOIN parties p USING (party_code)
    LEFT JOIN invoice_status s ON s.run_id = $1 AND s.document_no = i.document_no
    LEFT JOIN LATERAL (SELECT COALESCE(sum(m.allocated_amount), 0) AS cash FROM match_links m
      WHERE m.run_id = $1 AND m.match_type <> 'review' AND m.left_source = 'sap' AND m.left_id = i.document_no AND m.tally_date <= $2::date) c ON true
    WHERE ${clauses.join(' AND ')}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT i.document_no, i.document_type, i.party_code, p.name AS party_name, i.reference, i.posting_date, i.due_date,
         i.net_amount, i.gst_amount, i.gross_amount, s.tds_rate_bp, s.expected_cash, ${cashExpr} AS cash_applied,
         CASE WHEN s.settled_on <= $2::date THEN s.settled_on END AS settled_on, ${statusExpr} AS status
       ${base} ORDER BY i.posting_date, i.document_no LIMIT ${limit} OFFSET ${offset}`, params),
    q(`SELECT count(*)::int AS total ${base}`, params),
  ]);
  return { page, limit, total, as_of: query.as_of ?? null, items: rows };
}

export async function listVouchers(runId, query) {
  const { limit, page, offset } = pageParams(query);
  const params = [runId];
  const clauses = ['v.is_active', '$1::bigint IS NOT NULL'];
  if (query.month) { params.push(query.month); clauses.push(`to_char(v.voucher_date, 'YYYY-MM') = $${params.length}`); }
  if (query.type) { params.push(query.type); clauses.push(`v.voucher_type = $${params.length}`); }
  if (query.search) { params.push(`%${query.search}%`); clauses.push(`(v.voucher_no ILIKE $${params.length} OR v.party_ledger ILIKE $${params.length} OR v.narration ILIKE $${params.length})`); }
  const base = `FROM vouchers v WHERE ${clauses.join(' AND ')}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT v.voucher_no, v.voucher_date, v.voucher_type, v.party_ledger, v.party_code, v.ledger_kind, v.narration, v.direction, v.amount::float AS amount,
         (SELECT count(*)::int FROM match_links m WHERE m.run_id = $1 AND m.match_type <> 'review' AND ((m.left_source='tally' AND m.left_id=v.voucher_no) AND m.right_source='bank')) AS bank_links,
         (SELECT count(*)::int FROM match_links m WHERE m.run_id = $1 AND m.match_type <> 'review' AND m.right_source='tally' AND m.right_id=v.voucher_no) AS sap_links,
         (SELECT exception_type FROM exceptions e WHERE e.run_id = $1 AND e.source='tally' AND e.record_id = v.voucher_no) AS exception
       ${base} ORDER BY v.voucher_date, v.source_seq LIMIT ${limit} OFFSET ${offset}`, params),
    q(`SELECT count(*)::int AS total ${base}`, params),
  ]);
  return { page, limit, total, items: rows };
}

export async function listBankLines(runId, query) {
  const { limit, page, offset } = pageParams(query);
  const params = [runId];
  const clauses = ['b.is_active', '$1::bigint IS NOT NULL'];
  if (query.month) { params.push(query.month); clauses.push(`to_char(b.txn_date, 'YYYY-MM') = $${params.length}`); }
  if (query.category) { params.push(query.category); clauses.push(`b.category = $${params.length}`); }
  if (query.search) { params.push(`%${query.search}%`); clauses.push(`(b.txn_id ILIKE $${params.length} OR b.description ILIKE $${params.length})`); }
  const linked = `EXISTS (SELECT 1 FROM match_links m WHERE m.run_id = $1 AND m.match_type <> 'review' AND m.right_source='bank' AND m.right_id=b.txn_id)`;
  if (query.status === 'unreconciled') clauses.push(`NOT ${linked}`);
  if (query.status === 'reconciled') clauses.push(linked);
  const base = `FROM bank_lines b WHERE ${clauses.join(' AND ')}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT b.txn_id, b.txn_date, b.value_date, b.description, b.ref_no, b.direction, b.amount::float AS amount, b.balance::float AS balance,
         b.category, b.counterparty, ${linked} AS reconciled,
         (SELECT exception_type FROM exceptions e WHERE e.run_id = $1 AND e.source='bank' AND e.record_id = b.txn_id) AS exception
       ${base} ORDER BY b.txn_date, b.source_seq LIMIT ${limit} OFFSET ${offset}`, params),
    q(`SELECT count(*)::int AS total ${base}`, params),
  ]);
  return { page, limit, total, items: rows };
}

const RECORD_SQL = {
  sap: `SELECT i.*, p.name AS party_master_name FROM invoices i LEFT JOIN parties p USING (party_code) WHERE i.document_no = $1`,
  tally: 'SELECT * FROM vouchers WHERE voucher_no = $1',
  bank: 'SELECT * FROM bank_lines WHERE txn_id = $1',
};
const RAW_SQL = {
  sap: 'SELECT * FROM raw_sap_invoices WHERE document_no = $1',
  tally: 'SELECT * FROM raw_tally_vouchers WHERE voucher_no = $1',
  bank: 'SELECT * FROM raw_bank_lines WHERE txn_id = $1',
};

/**
 * One record with everything connected to it, two hops deep, so an invoice can be traced
 * to the voucher and on to the bank line (or a bank line back to its invoices).
 * A fixed number of queries whatever the number of links: each hop is one set-based query,
 * and related records are fetched with one query per source.
 */
const LINK_COLS = `m.match_id, m.left_source, m.left_id, m.right_source, m.right_id, m.match_type, m.confidence, m.reason, m.rule, m.allocated_amount`;
const HOP_SQL = `
  SELECT ${LINK_COLS} FROM match_links m JOIN unnest($2::text[], $3::text[]) AS f(src, id)
    ON m.left_source = f.src AND m.left_id = f.id WHERE m.run_id = $1
  UNION
  SELECT ${LINK_COLS} FROM match_links m JOIN unnest($2::text[], $3::text[]) AS f(src, id)
    ON m.right_source = f.src AND m.right_id = f.id WHERE m.run_id = $1`;
const MANY_SQL = {
  sap: 'SELECT i.*, p.name AS party_master_name FROM invoices i LEFT JOIN parties p USING (party_code) WHERE i.document_no = ANY($1::text[])',
  tally: 'SELECT * FROM vouchers WHERE voucher_no = ANY($1::text[])',
  bank: 'SELECT * FROM bank_lines WHERE txn_id = ANY($1::text[])',
};
const ID_COL = { sap: 'document_no', tally: 'voucher_no', bank: 'txn_id' };

export async function traceRecord(runId, source, id) {
  if (!RECORD_SQL[source]) throw new BadRequest('source must be sap, tally or bank');
  const [{ rows }, { rows: raw }, { rows: settle }] = await Promise.all([
    q(RECORD_SQL[source], [id]),
    q(RAW_SQL[source], [id]),
    source === 'sap'
      ? q('SELECT tds_rate_bp, cash_applied, expected_cash, settled_on FROM invoice_status WHERE run_id = $1 AND document_no = $2', [runId, id])
      : Promise.resolve({ rows: [] }),
  ]);
  if (!rows.length) throw new NotFound(`${source} record ${id} not found`);

  const key = (s, i) => `${s}:${i}`;
  const seen = new Map([[key(source, id), { source, id }]]);
  const links = new Map();
  let frontier = [{ source, id }];
  for (let hop = 0; hop < 2 && frontier.length; hop++) {
    const { rows: ls } = await q(HOP_SQL, [runId, frontier.map((x) => x.source), frontier.map((x) => x.id)]);
    const next = [];
    for (const l of ls) {
      links.set(`${l.left_source}:${l.left_id}>${l.right_source}:${l.right_id}`, l);
      for (const end of [{ source: l.left_source, id: l.left_id }, { source: l.right_source, id: l.right_id }]) {
        const k = key(end.source, end.id);
        if (!seen.has(k)) { seen.set(k, end); next.push(end); }
      }
    }
    frontier = next;
  }

  const others = [...seen.values()].filter((x) => !(x.source === source && x.id === id));
  const bySource = { sap: [], tally: [], bank: [] };
  for (const o of others) bySource[o.source].push(o.id);
  const all = [...seen.values()];
  const [relSap, relTally, relBank, exc] = await Promise.all([
    ...['sap', 'tally', 'bank'].map((s) => (bySource[s].length ? q(MANY_SQL[s], [bySource[s]]) : Promise.resolve({ rows: [] }))),
    q(`SELECT e.source, e.record_id, e.exception_type, e.note FROM exceptions e
       JOIN unnest($2::text[], $3::text[]) AS f(src, id) ON e.source = f.src AND e.record_id = f.id WHERE e.run_id = $1`,
    [runId, all.map((x) => x.source), all.map((x) => x.id)]),
  ]);
  const related = [
    ...relSap.rows.map((r) => ({ source: 'sap', id: r[ID_COL.sap], record: r })),
    ...relTally.rows.map((r) => ({ source: 'tally', id: r[ID_COL.tally], record: r })),
    ...relBank.rows.map((r) => ({ source: 'bank', id: r[ID_COL.bank], record: r })),
  ];
  return { source, id, record: rows[0], raw: raw[0] ?? null, settlement: settle[0] ?? null, links: [...links.values()], related, exceptions: exc.rows };
}

export async function listParties(query) {
  const params = [];
  let filter = '';
  if (query.type) { params.push(query.type); filter = `WHERE p.party_type = $${params.length}`; }
  const { rows } = await q(`SELECT p.party_code, p.name, p.party_type, p.tds_rate_bp, p.ref_prefixes,
      COALESCE((SELECT json_agg(json_build_object('alias', a.alias, 'confidence', a.confidence::float)) FROM party_aliases a WHERE a.party_code = p.party_code), '[]') AS tally_ledgers,
      (SELECT count(*)::int FROM invoices i WHERE i.party_code = p.party_code AND i.is_active) AS invoices
    FROM parties p ${filter} ORDER BY p.party_type, p.name`, params);
  return rows;
}

export async function dataQuality(runId) {
  const run = await getRun(runId);
  const { rows: batches } = await q(`SELECT DISTINCT ON (source) source, file_name, row_count, inserted, updated, unchanged, deactivated, imported_at
    FROM import_batches ORDER BY source, id DESC`);
  const { rows: unknownLedgers } = await q("SELECT alias, ledger_kind FROM party_aliases WHERE source = 'tally' AND party_code IS NULL ORDER BY alias");
  return { run_id: runId, latest_imports: batches, issues: run.ingest_issues, ledgers_without_sap_party: unknownLedgers, engine_passes: run.pass_stats };
}

/** Everything a dashboard page needs in one call. */
export async function dashboard(runId, month) {
  const months = await getMonths(runId);
  const m = month ?? months[months.length - 1];
  if (!months.includes(m)) throw new NotFound(`No data for ${m}. Available: ${months.join(', ')}`);
  const all = await getMis(runId);
  const [exceptions, matches, recentExceptions] = await Promise.all([
    exceptionSummary(runId, m),
    matchSummary(runId, m),
    listExceptions(runId, { month: m, limit: 100 }),
  ]);
  return {
    run_id: runId,
    month: m,
    months,
    mis: all[m],
    trend: months.map((x) => ({ month: x, ...all[x], top_5_vendors: undefined })),
    exceptions,
    exception_list: recentExceptions.items,
    matches,
  };
}

// A statement depends only on the run (its links, and the records and opening balances it was made
// from), so it is built once per run and month and then served from memory: repeat requests do no
// database reads and no work on the event loop. A new run has a new id, so it is never stale.
const brsCache = new Map();
const BRS_CACHE_MAX = 48;

/**
 * Bank reconciliation statement for one month (latest month by default), built from the run's
 * Tally <-> bank links and the clean vouchers and bank lines. Four reads, no per-row queries.
 */
export async function getBrs(runId, month) {
  const cacheKey = `${runId}:${month ?? 'latest'}`;
  if (brsCache.has(cacheKey)) return brsCache.get(cacheKey);
  const result = await buildBrsForRun(runId, month);
  if (brsCache.size >= BRS_CACHE_MAX) brsCache.delete(brsCache.keys().next().value);
  brsCache.set(cacheKey, result);
  return result;
}

async function buildBrsForRun(runId, month) {
  const { buildBrs } = await import('../mis/brs.js');
  const { loadOpening } = await import('./ingestRepo.js');
  const months = await getMonths(runId);
  const m = month ?? months[months.length - 1];
  if (!months.includes(m)) throw new NotFound(`No data for ${m}. Available: ${months.join(', ')}`);
  const toPaise = (v) => (v == null ? null : Math.round(Number(v) * 100));
  const [vch, bank, links, exc, opening] = await Promise.all([
    q('SELECT voucher_no, voucher_date, direction, amount, voucher_type, party_ledger, narration, source_seq FROM vouchers WHERE is_active'),
    q('SELECT txn_id, txn_date, direction, amount, description, balance, source_seq FROM bank_lines WHERE is_active'),
    q("SELECT left_id, right_id, match_type FROM match_links WHERE run_id = $1 AND left_source = 'tally'", [runId]),
    q("SELECT source, record_id, exception_type FROM exceptions WHERE run_id = $1 AND source IN ('tally','bank')", [runId]),
    loadOpening(getPool()),
  ]);
  const statement = buildBrs({
    month: m,
    vouchers: vch.rows.map((r) => ({ id: r.voucher_no, date: r.voucher_date, direction: r.direction, amount: toPaise(r.amount),
      type: r.voucher_type, ledger: r.party_ledger, narration: r.narration ?? '', seq: r.source_seq })),
    bankLines: bank.rows.map((r) => ({ id: r.txn_id, date: r.txn_date, direction: r.direction, amount: toPaise(r.amount),
      description: r.description, balance: toPaise(r.balance), seq: r.source_seq })),
    links: links.rows.map((r) => ({ voucherId: r.left_id, bankId: r.right_id, review: r.match_type === 'review' })),
    exceptions: new Map(exc.rows.map((r) => [`${r.source}:${r.record_id}`, r.exception_type])),
    opening,
  });
  return { run_id: runId, months, ...statement };
}

// ---------- bonus: rule engine ----------

/** The rule set used most recently (or a given one), with its issues and statistics. */
export async function getRuleSet(id = null) {
  const { rows: [r] } = await q(
    `SELECT id, rules_hash, rules_file, rules_text, compiled, issues, stats, model, created_at, last_applied_at
     FROM rule_sets ${id ? 'WHERE id = $1' : 'WHERE last_applied_at IS NOT NULL ORDER BY last_applied_at DESC LIMIT 1'}`, id ? [id] : []);
  if (!r) throw new NotFound(id ? `Rule set ${id} not found` : 'No rules applied yet. Run with --rules <file> (or POST /api/runs with {"rules": "rules/rules_sample.md"}).');
  return r;
}

export async function listRuleSets() {
  const { rows } = await q(`SELECT id, rules_hash, rules_file, model, created_at, last_applied_at,
      jsonb_array_length(issues) AS issues, (SELECT count(*)::int FROM standard_records s WHERE s.rule_set_id = r.id) AS records
    FROM rule_sets r ORDER BY COALESCE(last_applied_at, created_at) DESC`);
  return rows;
}

export async function listStandardRecords(query) {
  const { limit, page, offset } = pageParams(query);
  const w = where([
    ['source = $?', query.source],
    ['category = $?', query.category],
    ["(';' || flags || ';') LIKE $?", query.flag ? `%;${query.flag};%` : null],
    ['to_char(txn_date, \'YYYY-MM\') = $?', query.month],
    ['(source_id ILIKE $? OR reference ILIKE $? OR party_id ILIKE $?)', query.search ? `%${query.search}%` : null],
  ]);
  const base = `FROM standard_records WHERE true${w.sql}`;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    q(`SELECT source, source_id, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, party_id, direction, amount::float AS amount,
         category, reference, flags, rule_trace, rule_set_id
       ${base} ORDER BY CASE source WHEN 'sap' THEN 0 WHEN 'tally' THEN 1 ELSE 2 END, txn_date, source_id LIMIT ${limit} OFFSET ${offset}`, w.params),
    q(`SELECT count(*)::int AS total ${base}`, w.params),
  ]);
  return { page, limit, total, items: rows };
}

export async function standardRecordSummary() {
  const [cat, src, flags] = await Promise.all([
    q('SELECT COALESCE(category, \'(blank)\') AS key, count(*)::int AS n FROM standard_records GROUP BY 1 ORDER BY 2 DESC'),
    q('SELECT source AS key, count(*)::int AS n FROM standard_records GROUP BY 1 ORDER BY 1'),
    q("SELECT f AS key, count(*)::int AS n FROM standard_records, unnest(string_to_array(flags, ';')) AS f WHERE flags IS NOT NULL GROUP BY 1 ORDER BY 2 DESC"),
  ]);
  const obj = (rows) => Object.fromEntries(rows.map((r) => [r.key, r.n]));
  return { by_category: obj(cat.rows), by_source: obj(src.rows), by_flag: obj(flags.rows) };
}

/** Every standard record, in the CSV order. */
export async function allStandardRecords() {
  const { rows } = await q(`SELECT source, source_id, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, COALESCE(party_id, '') AS party_id, direction,
      to_char(amount, 'FM9999999999990.00') AS amount, COALESCE(category, '') AS category, COALESCE(reference, '') AS reference, COALESCE(flags, '') AS flags
    FROM standard_records ORDER BY CASE source WHEN 'sap' THEN 0 WHEN 'tally' THEN 1 ELSE 2 END, txn_date, source_id`);
  return rows;
}
