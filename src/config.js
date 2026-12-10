import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  databaseUrl: process.env.DATABASE_URL || null,
  port: Number(process.env.PORT || 4000),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || 'data'),
  outputDir: path.resolve(ROOT, process.env.OUTPUT_DIR || 'output'),
  docsDir: path.resolve(ROOT, process.env.DOCS_DIR || 'docs'),
  // One origin, a comma-separated list, or * (any). Behind Caddy on one domain, set it to https://your-domain.
  corsOrigin: (process.env.CORS_ORIGIN || '*').includes(',')
    ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : process.env.CORS_ORIGIN || '*',
  // Number of proxies in front of the API (1 behind Caddy/Nginx) so rate limits see the real client IP.
  trustProxy: process.env.TRUST_PROXY ? (Number.isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY)) : false,
  // When set, POST /api/runs (the only endpoint that changes data) needs header  x-api-key: <value>.
  runApiKey: process.env.RUN_API_KEY || null,
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE || 300),
  isProduction: process.env.NODE_ENV === 'production',
  keepRuns: Number(process.env.KEEP_RUNS || 10),
};
