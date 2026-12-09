import express from 'express';
import cors from 'cors';
import { config } from '../config.js';
import routes from './routes/index.js';
import { NotFound, BadRequest } from '../db/queries.js';
import { closePool } from '../db/pool.js';

export function createApp() {
  const app = express();
  app.use(cors({ origin: config.corsOrigin }));
  app.use(express.json({ limit: '1mb' }));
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
  app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}` }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err instanceof NotFound ? 404 : err instanceof BadRequest ? 400 : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: err.message });
  });
  return app;
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  const server = createApp().listen(config.port, () => console.log(`Mini MIS API on http://localhost:${config.port}`));
  const stop = () => server.close(async () => { await closePool(); process.exit(0); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
