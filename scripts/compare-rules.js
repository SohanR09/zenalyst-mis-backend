// Compare two compiled rule sets on the same data, field by field.
// Usage: node scripts/compare-rules.js <reference.json> <candidate.json> [--input data]
// Example: node scripts/compare-rules.js rules/rules_sample.compiled.json output/rules_compiled.json
import fs from 'node:fs';
import path from 'node:path';
import { loadAndRun } from '../src/pipeline.js';
import { buildRecordViews } from '../src/rules/fields.js';
import { applyRuleSet } from '../src/rules/apply.js';

const args = process.argv.slice(2);
const files = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--input');
const input = args.includes('--input') ? args[args.indexOf('--input') + 1] : 'data';
if (files.length !== 2) {
  console.log('Usage: node scripts/compare-rules.js <reference.json> <candidate.json> [--input data]');
  process.exit(1);
}
const views = buildRecordViews(loadAndRun(path.resolve(input)).result.ctx);
const [ref, cand] = files.map((f) => applyRuleSet(JSON.parse(fs.readFileSync(f, 'utf8')), views));
const byKey = new Map(cand.rows.map((r) => [`${r.source}:${r.source_id}`, r]));
console.log(`${ref.rows.length} records\n`);
for (const col of ['category', 'reference', 'flags']) {
  const kinds = {};
  let same = 0;
  for (const r of ref.rows) {
    const c = byKey.get(`${r.source}:${r.source_id}`);
    if (String(c[col]) === String(r[col])) { same += 1; continue; }
    const k = `${r[col] || '(blank)'}  ->  ${c[col] || '(blank)'}`;
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  console.log(`${col.padEnd(10)} ${((same / ref.rows.length) * 100).toFixed(1)}% the same`);
  for (const [k, n] of Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`   ${String(n).padStart(5)}  ${k}`);
}
console.log(`\nIssues in ${files[1]}:`);
for (const i of cand.issues.filter((x) => x.severity !== 'info')) console.log(`  - ${i.type}: ${i.message}`);
