import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  databaseUrl: process.env.DATABASE_URL || null,
  port: Number(process.env.PORT || 4000),
  dataDir: path.resolve(ROOT, process.env.DATA_DIR || 'data'),
  outputDir: path.resolve(ROOT, process.env.OUTPUT_DIR || 'output'),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  keepRuns: Number(process.env.KEEP_RUNS || 10),
};
