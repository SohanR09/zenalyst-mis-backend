#!/usr/bin/env node
// One command: run --input <folder with the three CSVs> --output <folder>
//   --month YYYY-MM   month for the top-level matches.csv / exceptions.csv (default: latest month)
//   --no-db           skip PostgreSQL and run in memory
//   --mode append     keep records that are not in this input (default "replace": the input is the full history)
//   --reset           drop and recreate all tables first
import path from 'node:path';
import { runPipeline } from '../src/pipeline.js';
import { closePool } from '../src/db/pool.js';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: run --input <folder> --output <folder> [--month YYYY-MM] [--no-db] [--mode replace|append] [--reset]');
  process.exit(0);
}
const input = opt('input') ?? 'data';
const output = opt('output') ?? 'output';

try {
  const res = await runPipeline({
    inputDir: path.resolve(input),
    outputDir: path.resolve(output),
    month: opt('month') ?? null,
    mode: opt('mode') ?? 'replace',
    useDb: !argv.includes('--no-db'),
    reset: argv.includes('--reset'),
  });
  const mis = res.result.mis[res.scoredMonth];
  console.log(`\nWrote ${path.resolve(output)}  (matches/exceptions for ${res.scoredMonth}; MIS for ${res.result.months.join(', ')})`);
  console.log(`  ${res.scoredMonth}: revenue ${mis.revenue}, expenses ${mis.expenses}, closing bank ${mis.closing_bank_balance}, unreconciled ${mis.unreconciled_count}`);
  console.log(`Done in ${(res.ms / 1000).toFixed(1)}s${res.runId ? ` (database run #${res.runId})` : ' (no database)'}`);
} catch (err) {
  console.error(`run failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
