#!/bin/sh
# Container entrypoint.
# 1. Applies the schema (CREATE TABLE IF NOT EXISTS ..., safe on every start) unless SKIP_MIGRATE=true.
# 2. Seeds from /app/data when AUTO_SEED=true and no reconciliation run exists yet.
# 3. Hands over to CMD (the API by default), so other commands also work:
#      docker compose run --rm api node bin/run.js --input data --output output
set -e

if [ "$1" = "node" ] && [ "$2" = "src/api/server.js" ]; then
  if [ -z "$DATABASE_URL" ]; then
    echo "[entrypoint] DATABASE_URL is not set: the API will start but every request needing the database will fail." >&2
  elif [ "${SKIP_MIGRATE:-false}" != "true" ]; then
    echo "[entrypoint] applying database schema"
    node scripts/migrate.js || echo "[entrypoint] schema step failed; starting the API anyway so /api/health can report the problem" >&2
    if [ "${AUTO_SEED:-false}" = "true" ]; then
      HAS_RUN=$(node --input-type=module -e "
        import { getPool, closePool } from './src/db/pool.js';
        try { const r = await getPool().query('SELECT count(*)::int AS n FROM latest_run'); console.log(r.rows[0].n); }
        catch { console.log(0); } finally { await closePool(); }" 2>/dev/null || echo 0)
      if [ "$HAS_RUN" = "0" ]; then
        if ls data/*.csv >/dev/null 2>&1; then
          echo "[entrypoint] no reconciliation run yet: seeding from data/"
          node scripts/seed.js || echo "[entrypoint] seed failed; see the error above" >&2
        else
          echo "[entrypoint] AUTO_SEED is on but data/ has no CSV files; mount the data pack at /app/data" >&2
        fi
      fi
    fi
  fi
fi

exec "$@"
