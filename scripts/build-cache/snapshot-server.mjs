// Isolated build adapter: all generator/SSR processes share one downloaded set.
// This is not a replacement for the visitor-facing search API.
import { readFile } from 'node:fs/promises';
import express from 'express';
import { pathToFileURL } from 'node:url';
import { validateDataset, scopeKey } from './contract.mjs';
import { readWarehouseQuery } from '../../services/warehouseListingQuery.js';
import { instrument } from './telemetry.mjs';

export function createSnapshotApp(dataset, { now = Date.now } = {}) {
  // Pin an owned copy: callers cannot mutate a running build's generation.
  const pinned = structuredClone(dataset);
  validateDataset(pinned, now());
  const { manifest } = pinned;
  const documents = new Map(pinned.documents.map(doc => [doc.key, doc.payload]));
  const app = express();
  const metrics = instrument(app);
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Wareongo-Build-Generation': manifest.id,
      'X-Wareongo-Cache': 'bypass', 'X-Wareongo-Listing-Filters': '3', 'X-Wareongo-Image-Policy': manifest.imagePolicy });
    if (!['GET', 'HEAD'].includes(req.method)) return res.set('Allow', 'GET, HEAD').sendStatus(405);
    next();
  });
  app.get('/__benchmark', (_req, res) => res.json({ ...metrics, generation: manifest.id }));
  app.use((_req, res, next) => now() >= Date.parse(manifest.expiresAt)
    ? res.status(503).json({ error: 'Generation expired' }) : next());
  app.get('/health', (_req, res) => res.json({ status: 'ok', generation: manifest.id }));
  app.get('/warehouses', (req, res) => {
    try {
      const { filters, page, pageSize } = readWarehouseQuery(req.query, req.query.page, req.query.pageSize);
      if (filters.maxId !== undefined && filters.maxId !== manifest.maxId) throw new Error('Cutoff differs from pinned generation');
      const key = scopeKey(req.query);
      const ids = documents.get(key);
      if (!ids) throw new Error(`Scope missing from generation: ${key}`);
      const data = ids.slice((page - 1) * pageSize, page * pageSize).map(id => documents.get(`warehouse/${id}`).listing);
      res.json({ data, pagination: { totalItems: ids.length, totalPages: Math.ceil(ids.length / pageSize), currentPage: page, pageSize } });
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.get('/warehouses/:id/specifications', (req, res) => {
    const row = documents.get(`warehouse/${req.params.id}`);
    return row ? res.json(row.specifications) : res.sendStatus(404);
  });
  app.get('/warehouses/:id', (req, res) => {
    const row = documents.get(`warehouse/${req.params.id}`);
    return row ? res.json(row.detail) : res.sendStatus(404);
  });
  app.use((req, res) => {
    // Query strings on editorial endpoints are unsupported, not silently ignored.
    const value = !req.originalUrl.includes('?') && documents.get(`endpoint${req.path}`);
    return value ? res.json(value) : res.status(404).json({ error: 'Endpoint absent from pinned generation' });
  });
  return app;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.BUILD_CACHE_EXPERIMENT !== '1') throw new Error('Local experiment only');
  const dataset = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const server = createSnapshotApp(dataset).listen(3000, '0.0.0.0', () => console.log(`Build generation ${dataset.manifest.id} listening on 3000`));
  // Node is PID 1 in the benchmark container; explicitly handle container stop.
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}
