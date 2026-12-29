#!/usr/bin/env node
// Seed the database from the data pack: create every table, load the CSVs (raw + clean tables),
// reconcile, store links, exceptions and MIS, and apply the compiled rule set (rule_sets +
// standard_records) so every table the API reads has data.
//   npm run seed                               -> uses ./data and rules/rules_sample.compiled.json
//   npm run seed -- --input <folder>           -> another data folder
//   npm run seed -- --reset                    -> drop and recreate the tables first
//   npm run seed -- --compiled-rules <file>    -> another compiled rule set (no LLM call)
//   npm run seed -- --rules <file.md>          -> compile a rules file (LLM key needed unless cached)
//   npm run seed -- --no-rules                 -> skip the rule engine tables
// Safe to run repeatedly: rows are upserted on their source IDs.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config } from '../src/config.js';
import { runPipeline } from '../src/pipeline.js';
import { getPool, closePool } from '../src/db/pool.js';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

const TABLES = [
  'import_batches', 'opening_balances',
  'raw_sap_invoices', 'raw_tally_vouchers', 'raw_bank_lines',
  'parties', 'party_aliases', 'invoices', 'vouchers', 'bank_lines',
  'recon_runs', 'match_links', 'exceptions', 'invoice_status', 'mis_monthly',
  'rule_sets', 'standard_records',
];

/** The rule set applied by default: the compiled sample rules shipped in rules/ (no LLM needed). */
function rulesOption() {
  if (argv.includes('--no-rules')) return null;
  if (opt('rules') || opt('compiled-rules')) {
    return {
      rulesFile: opt('rules') ? path.resolve(opt('rules')) : null,
      compiledFile: opt('compiled-rules') ? path.resolve(opt('compiled-rules')) : null,
    };
  }
  const compiledFile = path.join(ROOT, 'rules', 'rules_sample.compiled.json');
  if (!fs.existsSync(compiledFile)) {
    console.log(`! ${path.relative(ROOT, compiledFile)} not found: rule_sets and standard_records stay empty`);
    return null;
  }
  const rulesFile = path.join(ROOT, 'rules', 'rules_sample.md');
  return { rulesFile: fs.existsSync(rulesFile) ? rulesFile : null, compiledFile };
}

/** Wait for the database to accept connections (a freshly started container needs a few seconds). */
async function waitForDb(timeoutMs = Number(process.env.DB_WAIT_MS || 60000)) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      await getPool().query('SELECT 1');
      return;
    } catch (err) {
      if (Date.now() > until) throw new Error(`database not reachable after ${timeoutMs / 1000}s: ${err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

try {
  await waitForDb();
  const res = await runPipeline({
    inputDir: path.resolve(opt('input') ?? config.dataDir),
    outputDir: argv.includes('--write-output') ? config.outputDir : null,
    mode: opt('mode') ?? 'replace',
    reset: argv.includes('--reset'),
    allowNoDb: false,
    rules: rulesOption(),
  });
  if (res.ruleEngine?.error) throw new Error(`rule engine: ${res.ruleEngine.error}`);

  const { rows } = await getPool().query(
    TABLES.map((t) => `SELECT '${t}' AS table_name, count(*)::int AS n FROM ${t}`).join(' UNION ALL '),
  );
  console.log('\nRows per table:');
  for (const r of rows) console.log(`  ${r.table_name.padEnd(20)} ${String(r.n).padStart(6)}`);
  console.log(`\nSeed complete: run #${res.runId}, months ${res.result.months.join(', ')}, ${(res.ms / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Seed failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
