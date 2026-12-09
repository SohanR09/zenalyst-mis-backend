import { Worker } from 'node:worker_threads';

/** Start a pipeline run on a worker thread; resolves with its summary or rejects with its error. */
export function runPipelineInWorker(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pipelineWorker.js', import.meta.url), { workerData: options });
    let settled = false;
    worker.once('message', (msg) => {
      settled = true;
      if (msg.ok) resolve(msg.summary);
      else reject(Object.assign(new Error(msg.error), { log: msg.log }));
    });
    worker.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
    worker.once('exit', (code) => { if (!settled) reject(new Error(`Pipeline worker stopped with exit code ${code}`)); });
  });
}
