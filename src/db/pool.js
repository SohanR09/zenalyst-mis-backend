import pg from 'pg';
import { config } from '../config.js';

// Return DATE columns as 'YYYY-MM-DD' strings (no timezone shifts) and BIGINT counts as numbers.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => Number(v));
// NUMERIC(14,2) money values fit comfortably in a double; return them as numbers in JSON.
pg.types.setTypeParser(1700, (v) => (v == null ? null : parseFloat(v)));

let pool = null;

/**
 * Build pg options from DATABASE_URL. The local Docker Postgres (db service) uses plain TCP; a hosted
 * Postgres that needs TLS sets sslmode=require in the URL (or PGSSL=true), translated here into
 * node-postgres options together with channel_binding.
 */
export function poolOptions(url) {
  const u = new URL(url);
  const sslmode = u.searchParams.get('sslmode');
  const needsSsl = (sslmode && sslmode !== 'disable') || /neon\.tech$/i.test(u.hostname) || process.env.PGSSL === 'true';
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  return {
    connectionString: u.toString(),
    ssl: needsSsl ? { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' } : false,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 15000),
  };
}

export function getPool() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set. Copy .env.example to .env (it points at the Docker Postgres: docker compose up -d --wait db).');
  if (!pool) {
    pool = new pg.Pool(poolOptions(config.databaseUrl));
    pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  }
  return pool;
}

export async function closePool() {
  if (pool) { await pool.end(); pool = null; }
}

/** Run fn(client) inside a transaction. */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
