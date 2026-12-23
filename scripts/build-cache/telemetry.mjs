export function instrument(app) {
  const metrics = { startedAt: new Date().toISOString(), requests: 0, errors: 0, endpoints: {}, scopes: {} };
  app.use((req, res, next) => {
    if (req.path.startsWith('/__') || req.path === '/health') return next();
    // Mounted routers temporarily rewrite req.path while the response finishes.
    const requestPath = req.path;
    const requestUrl = req.originalUrl;
    const start = performance.now();
    res.on('finish', () => {
      const key = requestPath.replace(/\/\d+(?=\/|$)/g, '/:id');
      const row = metrics.endpoints[key] ??= { requests: 0, errors: 0, totalMs: 0, maxMs: 0 };
      const ms = performance.now() - start;
      metrics.requests++; row.requests++; row.totalMs += ms; row.maxMs = Math.max(row.maxMs, ms);
      if (res.statusCode >= 400) { metrics.errors++; row.errors++; }
      if (requestPath === '/warehouses') {
        const params = new URLSearchParams(requestUrl.split('?')[1]);
        for (const name of ['page', 'pageSize', 'maxId']) params.delete(name);
        params.sort();
        metrics.scopes[params.toString()] = (metrics.scopes[params.toString()] ?? 0) + 1;
      }
    });
    next();
  });
  return metrics;
}
