#!/usr/bin/env node
// Scores an output folder against an answer key the way the brief describes:
//   links:      F1 on unordered record pairs (review links ignored)
//   exceptions: F1 on (source, record_id, exception_type)
//   MIS:        share of figures within Rs 1 (top_5_vendors: names and order must match)
// Usage: node scripts/evaluate.js --output out/2026-07 --key data/answer_key_july [--month 2026-07] [--verbose]
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const outDir = arg('output', 'output');
const keyDir = arg('key', 'data/answer_key_july');
const verbose = args.includes('--verbose');

const readCsv = (f) => parse(fs.readFileSync(f, 'utf8'), { columns: true, skip_empty_lines: true });

function f1(ours, theirs) {
  const tp = [...ours].filter((x) => theirs.has(x)).length;
  const p = ours.size ? tp / ours.size : 0;
  const r = theirs.size ? tp / theirs.size : 0;
  return { tp, fp: ours.size - tp, fn: theirs.size - tp, precision: p, recall: r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
}

const pairKey = (r) => [`${r.left_source}:${r.left_id}`, `${r.right_source}:${r.right_id}`].sort().join(' <> ');

export function evaluate(outDirPath, keyDirPath, month) {
  const keyMatches = readCsv(path.join(keyDirPath, 'matches.csv'));
  const ourMatches = readCsv(path.join(outDirPath, 'matches.csv'));
  const theirsL = new Set(keyMatches.filter((r) => r.match_type !== 'review').map(pairKey));
  const oursL = new Set(ourMatches.filter((r) => r.match_type !== 'review').map(pairKey));
  const links = f1(oursL, theirsL);

  const exKey = (r) => `${r.source}:${r.record_id}:${r.exception_type}`;
  const theirsE = new Set(readCsv(path.join(keyDirPath, 'exceptions.csv')).map(exKey));
  const oursE = new Set(readCsv(path.join(outDirPath, 'exceptions.csv')).map(exKey));
  const exceptions = f1(oursE, theirsE);

  const keyMis = JSON.parse(fs.readFileSync(path.join(keyDirPath, 'mis_summary.json'), 'utf8'));
  const ourMis = JSON.parse(fs.readFileSync(path.join(outDirPath, 'mis_summary.json'), 'utf8'));
  const m = month ?? Object.keys(keyMis)[0];
  const k = keyMis[m];
  const o = ourMis[m] ?? {};
  const misRows = [];
  for (const field of Object.keys(k)) {
    let ok;
    if (field === 'top_5_vendors') {
      ok = JSON.stringify((o[field] ?? []).map((x) => x.vendor)) === JSON.stringify(k[field].map((x) => x.vendor))
        && k[field].every((x, i) => Math.abs((o[field]?.[i]?.net_amount ?? NaN) - x.net_amount) <= 1);
    } else ok = Math.abs((o[field] ?? NaN) - k[field]) <= 1;
    misRows.push({ field, ours: field === 'top_5_vendors' ? '(list)' : o[field], key: field === 'top_5_vendors' ? '(list)' : k[field], ok });
  }
  const misShare = misRows.filter((r) => r.ok).length / misRows.length;
  const score = links.f1 * 40 + exceptions.f1 * 20 + misShare * 30;
  return { month: m, links, exceptions, misRows, misShare, score, sets: { oursL, theirsL, oursE, theirsE } };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('evaluate.js')) {
  const r = evaluate(outDir, keyDir, arg('month'));
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  console.log(`\nEvaluation for ${r.month}`);
  console.log(`Links       F1 ${pct(r.links.f1)}  (tp ${r.links.tp}, fp ${r.links.fp}, fn ${r.links.fn})  -> ${(r.links.f1 * 40).toFixed(2)} / 40`);
  console.log(`Exceptions  F1 ${pct(r.exceptions.f1)}  (tp ${r.exceptions.tp}, fp ${r.exceptions.fp}, fn ${r.exceptions.fn})  -> ${(r.exceptions.f1 * 20).toFixed(2)} / 20`);
  console.log(`MIS         ${pct(r.misShare)} of figures within Rs 1  -> ${(r.misShare * 30).toFixed(2)} / 30`);
  for (const row of r.misRows) console.log(`   ${row.ok ? 'OK ' : 'XX '} ${row.field.padEnd(26)} ours=${row.ours}  key=${row.key}`);
  console.log(`Total (excluding the 10 "runs first time" points): ${r.score.toFixed(2)} / 90\n`);
  if (verbose) {
    const { oursL, theirsL, oursE, theirsE } = r.sets;
    console.log('Links we made that the key does not have:'); [...oursL].filter((x) => !theirsL.has(x)).forEach((x) => console.log('  +', x));
    console.log('Links in the key that we missed:'); [...theirsL].filter((x) => !oursL.has(x)).forEach((x) => console.log('  -', x));
    console.log('Exceptions we raised that the key does not have:'); [...oursE].filter((x) => !theirsE.has(x)).forEach((x) => console.log('  +', x));
    console.log('Exceptions in the key that we missed:'); [...theirsE].filter((x) => !oursE.has(x)).forEach((x) => console.log('  -', x));
  }
}
