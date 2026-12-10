// End-to-end pipeline: CSV folder -> (database) -> reconciliation -> output files.
import path from 'node:path';
import fs from 'node:fs';
import { loadInputFolder } from './ingest/loadCsv.js';
import { reconcile } from './recon/engine.js';
import { computeMis } from './mis/compute.js';
import { computeBrsAll, brsCsvRows, BRS_CSV_COLUMNS } from './mis/brs.js';
import { buildMatchRows, buildExceptionRows, matchesForMonth, exceptionsForMonth, monthsInData } from './output/results.js';
import { writeOutputFolder, toCsv } from './output/writers.js';

/** Run the matching engine on loaded records and shape every result the outputs, DB and API need. */
export function runEngine(data) {
  const ctx = reconcile(data);
  const months = monthsInData(ctx);
  const mis = computeMis(ctx, months);
  const matchRows = buildMatchRows(ctx);
  const exceptionRows = buildExceptionRows(ctx);
  // The bank reconciliation is extra: if it fails, the three scored files are still produced.
  let brs = null;
  try {
    brs = computeBrsAll(ctx, months, data.opening);
  } catch (err) {
    ctx.log.push({ pass: 'BRS', error: err.message });
  }
  return { ctx, months, mis, matchRows, exceptionRows, brs };
}

/**
 * Write outputs.
 *  <output>/matches.csv, exceptions.csv  -> the scored month (latest month in the data, or --month)
 *  <output>/mis_summary.json             -> every month, keyed "YYYY-MM"
 *  <output>/by_month/<YYYY-MM>/...       -> the same three files for each month on its own
 *  <output>/all_months/...               -> every link and exception across the whole period
 *  <output>/bank_reconciliation.json      -> bank reconciliation statement for every month (bonus)
 *  <output>/bank_reconciliation.csv       -> the same for the scored month, as a flat list
 */
export function writeOutputs(outputDir, result, { month } = {}) {
  const { months, mis, matchRows, exceptionRows, brs } = result;
  const target = month ?? months[months.length - 1];
  if (!months.includes(target)) throw new Error(`Month ${target} is not in the data (have ${months.join(', ')})`);
  writeOutputFolder(outputDir, {
    matches: matchesForMonth(matchRows, target),
    exceptions: exceptionsForMonth(exceptionRows, target),
    mis,
  });
  for (const m of months) {
    writeOutputFolder(path.join(outputDir, 'by_month', m), {
      matches: matchesForMonth(matchRows, m),
      exceptions: exceptionsForMonth(exceptionRows, m),
      mis: { [m]: mis[m] },
    });
    if (brs?.[m]) writeBrs(path.join(outputDir, 'by_month', m), { [m]: brs[m] }, brs[m]);
  }
  if (brs) writeBrs(outputDir, brs, brs[target]);
  writeOutputFolder(path.join(outputDir, 'all_months'), { matches: matchRows, exceptions: exceptionRows, mis });
  fs.writeFileSync(path.join(outputDir, 'all_months', 'links_with_rules.csv'),
    toCsv(matchRows, ['match_id', 'left_source', 'left_id', 'right_source', 'right_id', 'match_type', 'confidence', 'rule', 'reason', 'amount']));
  return target;
}

function writeBrs(dir, all, one) {
  fs.writeFileSync(path.join(dir, 'bank_reconciliation.json'), `${JSON.stringify(all, null, 2)}\n`);
  if (one) fs.writeFileSync(path.join(dir, 'bank_reconciliation.csv'), toCsv(brsCsvRows(one), BRS_CSV_COLUMNS));
}

export function loadAndRun(inputDir) {
  const data = loadInputFolder(inputDir);
  return { data, result: runEngine(data) };
}

/**
 * The full flow used by both `run` and `npm run seed`:
 *   CSV folder -> raw + clean tables in Postgres -> engine reads the clean tables -> results saved
 *   -> output files written from the same results the API serves.
 * When no database is configured (or it cannot be reached and allowNoDb is set), the engine
 * runs on the parsed CSVs directly and still writes the output files.
 */
export async function runPipeline({ inputDir, outputDir = null, month = null, mode = 'replace', useDb = true, allowNoDb = true, reset = false, rules = null, log = console.log }) {
  const started = Date.now();
  const data = loadInputFolder(inputDir);
  log(`Read ${data.invoices.length} SAP invoices, ${data.vouchers.length} Tally vouchers, ${data.bankLines.length} bank lines from ${inputDir}`);
  const realIssues = data.issues.filter((i) => i.severity !== 'info');
  if (realIssues.length) log(`  ${realIssues.length} data issues noted (see data_quality.json)`);

  let result;
  let db = null;
  if (useDb) {
    try {
      db = await persistAndReconcile(data, { inputDir, mode, reset, log });
      result = db.result;
    } catch (err) {
      if (!allowNoDb) throw err;
      log(`! Database step skipped: ${err.message}`);
      log('  Continuing in memory so the output files are still produced.');
    }
  }
  if (!result) result = runEngine(data);

  let scoredMonth = null;
  if (outputDir) {
    scoredMonth = writeOutputs(outputDir, result, { month });
    fs.writeFileSync(path.join(outputDir, 'data_quality.json'), `${JSON.stringify({ issues: data.issues, passes: result.ctx.log }, null, 2)}\n`);
  }

  // Bonus rule engine: only with --rules / --compiled-rules, and only after every scored file is
  // written. A failure here is reported but never stops the run or changes the scored files.
  let ruleEngine = null;
  if (rules?.rulesFile || rules?.compiledFile) {
    try {
      const { runRuleEngine } = await import('./rules/index.js');
      ruleEngine = await runRuleEngine({ ctx: result.ctx, ...rules, outputDir, useDb: Boolean(db), log });
    } catch (err) {
      ruleEngine = { error: err.message };
      log(`! Rule engine failed: ${err.message}`);
      log('  matches.csv, exceptions.csv and mis_summary.json were still written.');
    }
  }
  return { result, data, runId: db?.runId ?? null, ingestReport: db?.report ?? null, scoredMonth, ruleEngine, ms: Date.now() - started };
}

async function persistAndReconcile(data, { inputDir, mode, reset, log }) {
  const startedAt = new Date();
  const { getPool, withTransaction } = await import('./db/pool.js');
  const { migrate } = await import('./db/migrate.js');
  const { ingest, loadActiveRecords } = await import('./db/ingestRepo.js');
  const { startRun, saveRun, failRun } = await import('./db/resultsRepo.js');
  const { config } = await import('./config.js');

  await migrate(getPool(), { reset });
  const report = await withTransaction((client) => ingest(client, data, { mode }));
  for (const s of ['sap', 'tally', 'bank']) {
    const r = report[s];
    log(`  ${s.padEnd(5)} raw: ${r.inserted} new, ${r.updated} changed, ${r.unchanged} unchanged${r.deactivated ? `, ${r.deactivated} no longer in file (deactivated)` : ''}`);
  }
  log(`  opening balances: ${report.opening.status}`);
  const records = await loadActiveRecords(getPool());
  const result = runEngine(records);
  const runId = await withTransaction(async (client) => {
    const run = await startRun(client, inputDir, startedAt);
    try {
      await saveRun(client, run.id, result, { issues: data.issues, keepRuns: config.keepRuns });
    } catch (err) {
      await failRun(client, run.id, err);
      throw err;
    }
    return run.id;
  });
  log(`  Saved reconciliation run #${runId}: ${result.matchRows.length} links, ${result.exceptionRows.length} exceptions, months ${result.months.join(', ')}`);
  return { result, runId, report };
}
