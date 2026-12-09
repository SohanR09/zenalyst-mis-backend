#!/usr/bin/env node
// Seed the database from the data pack: load the three CSVs (raw + clean tables), reconcile,
// and store links, exceptions and MIS so the API has data to serve.
//   npm run seed                      -> uses ./data
//   npm run seed -- --input <folder>  -> another folder
//   npm run seed -- --reset           -> drop and recreate the tables first
// Safe to run repeatedly: rows are upserted on their source IDs.
import path from 'node:path';
import { config } from '../src/config.js';
import { runPipeline } from '../src/pipeline.js';
import { closePool } from '../src/db/pool.js';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

try {
  const res = await runPipeline({
    inputDir: path.resolve(opt('input') ?? config.dataDir),
    outputDir: argv.includes('--write-output') ? config.outputDir : null,
    mode: opt('mode') ?? 'replace',
    reset: argv.includes('--reset'),
    allowNoDb: false,
  });
  console.log(`Seed complete: run #${res.runId}, months ${res.result.months.join(', ')}, ${(res.ms / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Seed failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
