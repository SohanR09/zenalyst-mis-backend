import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from '../config.js';
import routes from './routes/index.js';
import docsRoutes from './routes/docs.js';
import { NotFound, BadRequest } from '../db/queries.js';
import { closePool } from '../db/pool.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  // Security headers (HSTS, no MIME sniffing, frame denial, ...). The API serves JSON and CSV only.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(cors({ origin: config.corsOrigin, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'x-api-key'], maxAge: 600 }));
  app.use(express.json({ limit: '100kb' }));
  // Basic abuse protection: per-IP request budget for the whole API.
  app.use('/api', rateLimit({ windowMs: 60_000, limit: config.rateLimitPerMinute, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: 'Too many requests, slow down.' } }));
  app.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => { if (process.env.NODE_ENV !== 'test') console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - t0}ms`); });
    next();
  });
  app.get('/', (req, res) => res.json({
    name: 'Zenalyst Mini MIS API',
    endpoints: ['/api/health', '/api/dashboard?month=2026-07', '/api/mis', '/api/mis/trend', '/api/months', '/api/matches', '/api/exceptions',
      '/api/invoices', '/api/vouchers', '/api/bank-lines', '/api/records/:source/:id', '/api/parties', '/api/runs', '/api/data-quality', '/api/export/matches.csv'],
  }));
  app.use('/api', routes);
  app.use('/api', docsRoutes);
  app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}` }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status ?? (err instanceof NotFound ? 404 : err instanceof BadRequest ? 400 : 500);
    if (status >= 500) console.error(err);
    // In production, never leak internals (SQL, file paths) in a 500 response.
    const message = status >= 500 && config.isProduction ? 'Internal server error' : err.message;
    res.status(status).json({ error: message });
  });
  return app;
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  const server = createApp().listen(config.port, () => console.log(`Mini MIS API on http://localhost:${config.port}`));
  const stop = () => server.close(async () => { await closePool(); process.exit(0); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
