// Runs the whole pipeline (CSV parsing + matching engine are synchronous CPU work) on a worker
// thread, so the API's event loop keeps answering other requests while a run is in progress.
import { parentPort, workerData } from 'node:worker_threads';
import { runPipeline } from '../pipeline.js';
import { closePool } from '../db/pool.js';

const log = [];
try {
  const out = await runPipeline({ ...workerData, log: (m) => log.push(m) });
  parentPort.postMessage({
    ok: true,
    summary: {
      run_id: out.runId, months: out.result.months, links: out.result.matchRows.length,
      exceptions: out.result.exceptionRows.length, ingest: out.ingestReport, rule_engine: out.ruleEngine ? { ...out.ruleEngine, stats: undefined } : null, took_ms: out.ms, log,
    },
  });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err.message, log });
} finally {
  await closePool();
}
