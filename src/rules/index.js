// Rule engine (bonus): rules file -> compiled rule set -> standard records.
//
//   <output>/rules_compiled.json   the rule set that was applied (what the LLM produced, or the cached copy)
//   <output>/rules_review.md       the same as a readable table, plus every issue found
//   <output>/rule_issues.json      unclear / unsupported / conflicting / unused rules and unresolved values
//   <output>/standard_records.csv  one row per SAP invoice, Tally voucher and bank line
//
// Runs after reconciliation and never touches the scored files. In the database, rule sets are kept
// in rule_sets and records in standard_records (only new or changed rows are written).

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.js';
import { buildRecordViews } from './fields.js';
import { compileRules, folderCache, renderReview } from './compile.js';
import { applyRuleSet, STANDARD_COLUMNS } from './apply.js';
import { toCsv } from '../output/writers.js';

const SOURCE_ORDER = { sap: 0, tally: 1, bank: 2 };

export async function runRuleEngine({ ctx, rulesFile, compiledFile = null, outputDir = null, compileOnly = false, useDb = false, llm = null, log = console.log }) {
  const t0 = Date.now();
  if (rulesFile && !fs.existsSync(rulesFile)) throw new Error(`Rules file not found: ${rulesFile}`);
  if (compiledFile && !fs.existsSync(compiledFile)) throw new Error(`Compiled rules file not found: ${compiledFile}`);
  const views = buildRecordViews(ctx);

  let pool = null;
  const caches = [];
  if (useDb) {
    const { getPool } = await import('../db/pool.js');
    const { dbRuleCache } = await import('../db/rulesRepo.js');
    pool = getPool();
    caches.push(dbRuleCache(pool));
  }
  caches.push(folderCache(path.join(ROOT, '.rules-cache')));

  const compiled = await compileRules({ rulesFile, compiledFile, views, cache: caches, llm, log });
  const meta = { rulesFile: path.basename(rulesFile ?? compiledFile), hash: compiled.hash, model: compiled.model, source: compiled.source };
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, 'rules_compiled.json'), `${JSON.stringify(compiled.ruleSet, null, 2)}\n`);
  }

  if (compileOnly) {
    if (outputDir) fs.writeFileSync(path.join(outputDir, 'rules_review.md'), renderReview(compiled.ruleSet, meta));
    log(`  rules: compiled only (${compiled.source}); review ${outputDir ? path.join(outputDir, 'rules_review.md') : ''}`);
    return { ...meta, compileOnly: true, ms: Date.now() - t0 };
  }

  const { rows, issues, stats } = applyRuleSet(compiled.ruleSet, views);
  rows.sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.txn_date.localeCompare(b.txn_date) || a.source_id.localeCompare(b.source_id));

  if (outputDir) {
    fs.writeFileSync(path.join(outputDir, 'standard_records.csv'), toCsv(rows, STANDARD_COLUMNS));
    fs.writeFileSync(path.join(outputDir, 'rule_issues.json'), `${JSON.stringify({ rule_set: meta, stats, issues }, null, 2)}\n`);
    fs.writeFileSync(path.join(outputDir, 'rules_review.md'), renderReview(compiled.ruleSet, { ...meta, issues }));
  }

  let db = null;
  if (useDb) {
    const { withTransaction } = await import('../db/pool.js');
    const { upsertRuleSet, saveStandardRecords } = await import('../db/rulesRepo.js');
    db = await withTransaction(async (client) => {
      const ruleSetId = await upsertRuleSet(client, { hash: compiled.hash, rulesFile: meta.rulesFile, rulesText: compiled.rulesText, ruleSet: compiled.ruleSet, model: compiled.model, issues, stats });
      return { ruleSetId, ...(await saveStandardRecords(client, ruleSetId, rows)) };
    });
  }

  const warn = issues.filter((i) => i.severity !== 'info').length;
  log(`  rules: ${rows.length} standard records (${compiled.source}); ${issues.length} issue(s), ${warn} to check${db ? `; database: ${db.new} new, ${db.changed} changed, ${db.unchanged} unchanged, ${db.removed} removed` : ''}`);
  return { ...meta, records: rows.length, issues: issues.length, issuesToCheck: warn, stats, db, ms: Date.now() - t0 };
}
