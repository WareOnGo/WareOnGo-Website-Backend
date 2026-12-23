import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { captureDataset } from '../scripts/build-cache/capture.mjs';
import { BuildRejection, generationId, WEBSITE_BUILD_HOURS } from '../scripts/build-cache/contract.mjs';
import { downloadDataset, latestGenerationId, persistDataset } from '../scripts/build-cache/store.mjs';
import { assertPublishable } from '../scripts/build-cache/publication.mjs';

// Hash the exact decoded bytes while encoding each document. Only the
// compressed result needs to be buffered to send its checksum in the headers.
async function encodeSnapshot({ manifest, documents }, gzip) {
  const hash = createHash('sha256');
  function* chunks() {
    const encode = value => {
      const bytes = Buffer.from(value);
      hash.update(bytes);
      return bytes;
    };
    yield encode('{"manifest":' + JSON.stringify(manifest) + ',"documents":[');
    for (const [i, doc] of documents.entries()) yield encode((i ? ',' : '') + JSON.stringify(doc));
    yield encode(']}');
  }
  const body = gzip ? await pipeline(chunks(), createGzip({ level: 1 }), buffer) : await buffer(chunks());
  return { body, checksum: hash.digest('hex') };
}

function authorize(token) {
  return (req, res, next) => {
    if (!token || token.length < 32) return res.sendStatus(503);
    const provided = Buffer.from(req.get('authorization') || '');
    const expected = Buffer.from('Bearer ' + token);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return res.sendStatus(401);
    next();
  };
}

function failureReason(error) {
  if (/^P\d{4}$/.test(error?.code)) return 'database error ' + error.code;
  return error instanceof BuildRejection ? error.message : 'request or validation failure';
}

async function reportFailure(stage, error, webhook) {
  // No upstream bodies, exception messages, URLs, credentials or inventory.
  const text = 'Website SQL build failed during ' + stage + ' (' + failureReason(error) + '). Check the backend and refresh before retrying.';
  console.error('[website-build]', text);
  if (!webhook) return;
  try {
    const url = new URL(webhook);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw new Error();
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch { console.error('[website-build] Failure notification unavailable'); }
}

export function createWebsiteBuildRouter({ db, apiBase, readToken, refreshToken, webhook }) {
  const router = express.Router();
  let refreshing = false;
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    // Never acknowledge a refresh when no builder can read the result.
    if (!readToken || readToken.length < 32 || readToken === refreshToken) return res.sendStatus(503);
    next();
  });
  router.post('/refresh', authorize(refreshToken), async (_req, res) => {
    // A second CMS publication must not accept a snapshot that started before
    // its edits. Concurrent replicas are ordered by CMS capture start time.
    if (refreshing) return res.sendStatus(409);
    refreshing = true;
    try {
      const dataset = await captureDataset(db, { apiBase, maxAgeHours: WEBSITE_BUILD_HOURS });
      await persistDataset(db, dataset, { pruneExpired: true });
      const { id, expiresAt, warehouseCount, scopeCount } = dataset.manifest;
      console.log('[website-build] ready', { id, warehouseCount, scopeCount });
      res.json({ status: 'ready', id, expiresAt });
    } catch (error) {
      await reportFailure('refresh', error, webhook);
      res.sendStatus(503);
    } finally { refreshing = false; }
  });

  router.get('/snapshot', authorize(readToken), async (req, res) => {
    try {
      const dataset = await downloadDataset(db, await latestGenerationId(db));
      await assertPublishable(db, dataset);
      const gzip = req.acceptsEncodings('gzip');
      const { body, checksum } = await encodeSnapshot(dataset, gzip);
      if (gzip) res.set('Content-Encoding', 'gzip');
      res.type('application/json').set('X-Snapshot-SHA256', checksum).send(body);
    } catch (error) {
      await reportFailure('snapshot validation', error, webhook);
      res.sendStatus(503);
    }
  });
  router.get('/check/:id', authorize(readToken), async (req, res) => {
    let id;
    try { id = generationId(req.params.id); } catch { return res.sendStatus(400); }
    try {
      // Check the exact build, even if the next daily generation is ready.
      const dataset = await downloadDataset(db, id);
      await assertPublishable(db, dataset);
      res.json({ status: 'valid', id, sha256: dataset.manifest.sha256 });
    } catch (error) {
      await reportFailure('final publication check', error, webhook);
      res.sendStatus(503);
    }
  });
  return router;
}
