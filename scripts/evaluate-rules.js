// Scores a standard_records.csv against an expected file, field by field, the way the bonus is scored:
// only the rows of the expected file count (e.g. July), a missing record scores zero on every field.
// Usage: node scripts/evaluate-rules.js [--output output/standard_records.csv]
//          [--expected data/bonus/expected_july_standard_records.csv] [--verbose]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(`--${k}`) ? args[args.indexOf(`--${k}`) + 1] : d);
const verbose = args.includes('--verbose');
const FIELDS = ['txn_date', 'party_id', 'direction', 'amount', 'category', 'reference', 'flags'];

function readCsv(file) {
  const lines = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const cells = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']));
  });
}

const norm = (f, v) => {
  const s = String(v ?? '').trim();
  if (f === 'amount') return s === '' ? '' : Number(s).toFixed(2);
  if (f === 'flags' || f === 'reference') return s.split(';').map((x) => x.trim()).filter(Boolean).sort().join(';');
  return s;
};

export function evaluateStandardRecords(outputFile, expectedFile) {
  const expected = readCsv(expectedFile);
  const ours = new Map(readCsv(outputFile).map((r) => [`${r.source}:${r.source_id}`, r]));
  const score = Object.fromEntries(FIELDS.map((f) => [f, 0]));
  const diffs = Object.fromEntries(FIELDS.map((f) => [f, []]));
  const missing = [];
  for (const e of expected) {
    const o = ours.get(`${e.source}:${e.source_id}`);
    if (!o) { missing.push(`${e.source}:${e.source_id}`); continue; }
    for (const f of FIELDS) {
      if (norm(f, o[f]) === norm(f, e[f])) score[f] += 1;
      else diffs[f].push({ id: `${e.source}:${e.source_id}`, ours: norm(f, o[f]), expected: norm(f, e[f]) });
    }
  }
  return { total: expected.length, score, diffs, missing };
}

// Run directly (not imported by the tests). fileURLToPath gives the right path on Windows too.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = arg('output', 'output/standard_records.csv');
  const expected = arg('expected', 'data/bonus/expected_july_standard_records.csv');
  const r = evaluateStandardRecords(output, expected);
  console.log(`${r.total} expected records; ${r.missing.length} missing (a missing record scores zero)\n`);
  for (const f of FIELDS) {
    const pct = ((r.score[f] / r.total) * 100).toFixed(1);
    console.log(`${f.padEnd(10)} ${pct.padStart(5)}%  (${r.diffs[f].length} wrong)`);
  }
  const all = FIELDS.reduce((s, f) => s + r.score[f], 0) / (r.total * FIELDS.length);
  console.log(`\nAll fields: ${(all * 100).toFixed(1)}%`);
  for (const f of FIELDS) {
    if (!r.diffs[f].length) continue;
    const kinds = {};
    for (const d of r.diffs[f]) { const k = `${d.ours || '(blank)'}  ->  expected ${d.expected || '(blank)'}`; (kinds[k] ??= []).push(d.id); }
    console.log(`\n${f}:`);
    for (const [k, ids] of Object.entries(kinds).sort((a, b) => b[1].length - a[1].length).slice(0, verbose ? 50 : 8)) {
      console.log(`  ${String(ids.length).padStart(4)}  ${k}   e.g. ${ids.slice(0, 3).join(', ')}`);
    }
  }
  if (r.missing.length) console.log(`\nMissing: ${r.missing.slice(0, 10).join(', ')}${r.missing.length > 10 ? ' …' : ''}`);
}
