// Regression test: the engine must reproduce the July answer key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAndRun, writeOutputs } from '../src/pipeline.js';
import { evaluate } from '../scripts/evaluate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('July output matches the answer key', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mis-'));
  const { result } = loadAndRun(path.join(root, 'data'));
  writeOutputs(out, result, { month: '2026-07' });
  const r = evaluate(out, path.join(root, 'data', 'answer_key_july'), '2026-07');
  assert.ok(r.links.f1 >= 0.99, `links F1 ${r.links.f1}`);
  assert.ok(r.exceptions.f1 >= 0.99, `exceptions F1 ${r.exceptions.f1}`);
  for (const row of r.misRows) assert.ok(row.ok, `MIS ${row.field}: ours ${row.ours}, key ${row.key}`);
});

test('the run is deterministic', () => {
  const a = loadAndRun(path.join(root, 'data')).result;
  const b = loadAndRun(path.join(root, 'data')).result;
  assert.deepEqual(a.matchRows, b.matchRows);
  assert.deepEqual(a.mis, b.mis);
});
