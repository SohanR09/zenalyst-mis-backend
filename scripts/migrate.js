#!/usr/bin/env node
// Create (or with --reset, drop and recreate) every table.
import { getPool, closePool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';

const reset = process.argv.includes('--reset');
try {
  await migrate(getPool(), { reset });
  console.log(reset ? 'Database reset: all tables dropped and recreated.' : 'Schema is up to date.');
} catch (err) {
  console.error('Migration failed:', err.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
