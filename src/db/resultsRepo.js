// Persisting one reconciliation run. Everything is written inside one transaction, so the API
// either sees the previous complete run or this complete run, never half of one.
import { paiseToRupees } from '../ingest/parsers.js';
import { invoiceSettlement } from '../mis/compute.js';

const CHUNK = 500;

async function insertMany(client, table, columns, rows) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((r) => `(${columns.map((c) => { params.push(r[c] ?? null); return `$${params.length}`; }).join(',')})`);
    await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')}`, params);
  }
}

// now() is the transaction start in Postgres, so it would give every run a 0 s duration.
// The run's start is passed in from the pipeline; its end uses clock_timestamp().
export async function startRun(client, inputDir, startedAt = new Date()) {
  const { rows: [run] } = await client.query('INSERT INTO recon_runs (input_dir, started_at) VALUES ($1, $2) RETURNING id, started_at', [inputDir, startedAt]);
  return run;
}

export async function failRun(client, runId, err) {
  await client.query("UPDATE recon_runs SET status='failed', finished_at=clock_timestamp(), error=$2 WHERE id=$1", [runId, String(err?.message ?? err)]);
}

export async function saveRun(client, runId, result, { issues = [], keepRuns = 10 } = {}) {
  const { ctx, months, mis, matchRows, exceptionRows } = result;

  await insertMany(client, 'match_links',
    ['run_id', 'match_id', 'left_source', 'left_id', 'right_source', 'right_id', 'match_type', 'confidence', 'reason', 'rule', 'allocated_amount', 'tally_date', 'other_date'],
    matchRows.map((m) => ({ ...m, run_id: runId, allocated_amount: paiseToRupees(m.amount) })));

  await insertMany(client, 'exceptions', ['run_id', 'source', 'record_id', 'exception_type', 'note', 'record_date'],
    exceptionRows.map((e) => ({ ...e, run_id: runId })));

  await insertMany(client, 'invoice_status', ['run_id', 'document_no', 'tds_rate_bp', 'cash_applied', 'expected_cash', 'settled_on'],
    ctx.invoices.map((inv) => {
      const s = invoiceSettlement(ctx, inv);
      return { run_id: runId, document_no: inv.id, tds_rate_bp: s.bp, cash_applied: paiseToRupees(s.cash), expected_cash: paiseToRupees(s.expected), settled_on: s.settledOn };
    }));

  await insertMany(client, 'mis_monthly',
    ['run_id', 'month', 'revenue', 'expenses', 'net_cash_flow', 'closing_bank_balance', 'receivables_outstanding', 'payables_outstanding', 'top_5_vendors', 'unreconciled_count', 'unreconciled_amount'],
    months.map((m) => ({ run_id: runId, month: m, ...mis[m], top_5_vendors: JSON.stringify(mis[m].top_5_vendors) })));

  // What the engine learned about parties: how Tally spells them, and their usual TDS rate.
  // (Set-based statements: one round trip each, which matters on a remote database like Neon.)
  const ledgers = [...ctx.ledgerMap.values()];
  await client.query(`INSERT INTO party_aliases (source, alias, party_code, ledger_kind, confidence)
    SELECT 'tally', a, NULLIF(p, ''), k, c FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[]) AS x(a, p, k, c)
    ON CONFLICT (source, alias) DO UPDATE SET party_code = EXCLUDED.party_code, ledger_kind = EXCLUDED.ledger_kind, confidence = EXCLUDED.confidence`,
  [ledgers.map((l) => l.ledger), ledgers.map((l) => l.partyCode ?? ''), ledgers.map((l) => l.kind), ledgers.map((l) => Math.min(1, l.confidence ?? 0))]);
  const learned = [...(ctx.partyRates ?? new Map()).entries()];
  await client.query(`UPDATE parties AS p SET tds_rate_bp = x.bp, updated_at = now()
    FROM unnest($1::text[], $2::int[]) AS x(code, bp) WHERE p.party_code = x.code`,
  [learned.map(([code]) => code), learned.map(([, rates]) => [...rates][0] ?? null)]);
  const parties = [...ctx.parties.values()];
  await client.query(`UPDATE parties AS p SET ref_prefixes = COALESCE(string_to_array(NULLIF(x.prefixes, ''), ','), '{}')
    FROM unnest($1::text[], $2::text[]) AS x(code, prefixes) WHERE p.party_code = x.code`,
  [parties.map((x) => x.code), parties.map((x) => [...x.refPrefixes].join(','))]);
  await client.query(`UPDATE bank_lines AS b SET category = x.category, counterparty = x.counterparty
    FROM (SELECT unnest($1::text[]) AS txn_id, unnest($2::text[]) AS category, unnest($3::text[]) AS counterparty) x
    WHERE b.txn_id = x.txn_id`,
  [ctx.bankLines.map((b) => b.id), ctx.bankLines.map((b) => b.cls), ctx.bankLines.map((b) => b.parsed?.name ?? null)]);
  await client.query(`UPDATE vouchers AS v SET party_code = x.party_code, ledger_kind = x.kind
    FROM (SELECT unnest($1::text[]) AS voucher_no, unnest($2::text[]) AS party_code, unnest($3::text[]) AS kind) x
    WHERE v.voucher_no = x.voucher_no`,
  [ctx.vouchers.map((v) => v.id), ctx.vouchers.map((v) => v.partyCode), ctx.vouchers.map((v) => ctx.ledgerMap.get(v.ledger)?.kind ?? null)]);

  await client.query(`UPDATE recon_runs SET status='succeeded', finished_at=clock_timestamp(), months=$2, pass_stats=$3, ingest_issues=$4 WHERE id=$1`,
    [runId, months, JSON.stringify(ctx.log), JSON.stringify(issues)]);

  // Keep the last N runs; older results are history nobody reads.
  await client.query(`DELETE FROM recon_runs WHERE id NOT IN (SELECT id FROM recon_runs ORDER BY id DESC LIMIT $1)`, [keepRuns]);
}
