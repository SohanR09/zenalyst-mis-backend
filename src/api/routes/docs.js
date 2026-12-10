// Documentation pages: Markdown files in docs/, listed in docs/index.json (order, title, description).
// Served as JSON so the dashboard can render them; files are re-read only when they change on disk.
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config.js';

const r = Router();
const cache = new Map(); // file -> {mtimeMs, text}

function readCached(file) {
  const stat = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.text;
  const text = fs.readFileSync(file, 'utf8');
  cache.set(file, { mtimeMs: stat.mtimeMs, text, updated: stat.mtime.toISOString() });
  return text;
}

function manifest() {
  const file = path.join(config.docsDir, 'index.json');
  if (!fs.existsSync(file)) return [];
  return JSON.parse(readCached(file)).map((d) => {
    const md = path.join(config.docsDir, `${d.slug}.md`);
    return { ...d, available: fs.existsSync(md), updated: fs.existsSync(md) ? fs.statSync(md).mtime.toISOString() : null };
  });
}

r.get('/docs', (req, res) => {
  res.set('Cache-Control', 'public, max-age=60').json(manifest().filter((d) => d.available));
});

r.get('/docs/:slug', (req, res) => {
  const { slug } = req.params;
  // Only plain slugs listed in the manifest: no path traversal, no arbitrary files.
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) return res.status(400).json({ error: 'Invalid document name' });
  const entry = manifest().find((d) => d.slug === slug && d.available);
  if (!entry) return res.status(404).json({ error: `No document "${slug}"` });
  const markdown = readCached(path.join(config.docsDir, `${slug}.md`));
  return res.set('Cache-Control', 'public, max-age=60').json({ ...entry, markdown });
});

export default r;
