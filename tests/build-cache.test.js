import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import pipeline from '../services/imagePipelineRepository.cjs';
import { formatWarehouseSpecifications, formatWarehouseDetail } from '../services/warehousePublicFields.js';
import { canonical, documentHash, scopeKey, parseScopeQuery, validateDataset, expiryAt } from '../scripts/build-cache/contract.mjs';
import { createSnapshotApp } from '../scripts/build-cache/snapshot-server.mjs';
import { applySchema, persistDataset, downloadDataset, writeDataset } from '../scripts/build-cache/store.mjs';
import { fixture, rehash } from './helpers/buildCacheFixtures.js';

test('generation integrity rejects partial, corrupted, expired, duplicate and incompatible data', () => {
  assert.equal(validateDataset(fixture()), true);
  for (const change of [
    data => data.documents.pop(),
    data => data.documents[0].payload.detail.id = 99,
    data => data.manifest.expiresAt = '2000-01-01T00:00:00Z',
    data => data.manifest.schemaVersion++,
    data => data.manifest.imagePolicy += '-changed',
    data => data.manifest.sort = 'photos-first',
    data => data.documents[1].key = data.documents[0].key,
  ]) { const data = fixture(); change(data); assert.throws(() => validateDataset(data)); }
  const wrong = fixture();
  wrong.documents.find(d => d.key === scopeKey({})).payload = [1, 3];
  wrong.manifest.sha256 = documentHash(wrong.documents);
  assert.throws(() => validateDataset(wrong), /Invalid ordered scope/);
});

test('download checksums survive PostgreSQL JSONB object reordering', () => {
  const one = [{ key: 'a', payload: { z: 1, a: ['x', { b: true, a: null }] } }];
  const two = [{ payload: { a: ['x', { a: null, b: true }], z: 1 }, key: 'a' }];
  assert.equal(documentHash(one), documentHash(two));
});

test('invalid manifest fields, capture clocks and endpoint shapes fail even with recomputed checksums', async t => {
  const cases = [
    ['bad identity', d => d.manifest.id = 'not-a-uuid'],
    ['missing capture time', d => delete d.manifest.sourceCapturedAt],
    ['invalid capture time', d => d.manifest.captureStartedAt = 'tomorrow'],
    ['extended website lifetime', d => {
      d.manifest.purpose = 'website-build';
      d.manifest.expiresAt = expiryAt(d.manifest.sourceCapturedAt, 31);
    }],
    ['empty mandatory blog collection', d => d.documents.find(x => x.key === 'endpoint/blogs').payload.data = []],
    ['inverted capture window', d => d.manifest.captureStartedAt = d.manifest.expiresAt],
    ['future capture', d => d.manifest.captureFinishedAt = new Date(Date.now() + 120000).toISOString()],
    ['expiry before capture completes', d => d.manifest.expiresAt = d.manifest.captureStartedAt],
    ['missing scope', d => { d.documents = d.documents.filter(x => x.key !== scopeKey({})); d.manifest.documentCount--; }],
    ['wrong scope count', d => d.manifest.scopeCount++],
    ['wrong warehouse count', d => d.manifest.warehouseCount++],
    ['unsafe cutoff', d => d.manifest.maxId = 2147483648],
    ['fractional count', d => d.manifest.documentCount += 0.5],
    ['unknown member', d => d.documents.find(x => x.key === scopeKey({})).payload[0] = 99],
    ['duplicate member', d => d.documents.find(x => x.key === scopeKey({})).payload[1] = 3],
    ['noncanonical key', d => d.documents.find(x => x.key === scopeKey({})).key = 'scope/{"maxId":3}'],
    ['unknown document', d => { d.documents.push({ key: 'private/notes', payload: {} }); d.manifest.documentCount++; }],
    ['missing endpoint', d => { d.documents = d.documents.filter(x => x.key !== 'endpoint/blogs'); d.manifest.documentCount--; }],
    ['previous schema without listing hubs', d => d.manifest.schemaVersion = 2],
    ['missing indexing flag', d => delete d.documents[0].payload.listing.indexed],
    ['sitemap and detail disagree on indexing', d => d.documents[0].payload.detail.indexed = false],
    ['sitemap and detail disagree on date', d => d.documents[0].payload.detail.updatedAt = '2026-12-01T00:00:00Z'],
    ['invalid content date', d => { for (const part of ['listing', 'detail']) d.documents[0].payload[part].updatedAt = 'invalid'; }],
    ['missing public copy field', d => delete d.documents[0].payload.detail.ldp_copy],
    ['missing listing hubs', d => { d.documents = d.documents.filter(x => x.key !== 'endpoint/listing-hubs'); d.manifest.documentCount--; }],
    ['invalid listing hubs', d => d.documents.find(x => x.key === 'endpoint/listing-hubs').payload = { data: {} }],
    ['HTTP-200 error body', d => d.documents.find(x => x.key === 'endpoint/blogs').payload = { error: 'outage' }],
    ['bad locations', d => d.documents.find(x => x.key === 'endpoint/locations').payload = { data: [] }],
    ['bad careers', d => d.documents.find(x => x.key === 'endpoint/careers-page').payload = { data: [] }],
    ['null warehouse', d => d.documents[0].payload = null],
    ['mismatched specification ID', d => d.documents[0].payload.specifications.id = 2],
  ];
  for (const [name, change] of cases) await t.test(name, () => {
    const data = fixture(); change(data); rehash(data);
    assert.throws(() => validateDataset(data));
  });
  for (const value of [null, {}, { documents: null }, { documents: [null], manifest: fixture().manifest }]) assert.throws(() => validateDataset(value));
});

test('canonical JSON rejects values that would change or disappear in storage', () => {
  for (const value of [undefined, NaN, Infinity, 1n, new Date(), { hidden: undefined }, [undefined], Array(1)]) {
    assert.throws(() => canonical(value), /only JSON/);
  }
  assert.equal(canonical(JSON.parse('{"__proto__":{"x":1},"a":2}')), '{"__proto__":{"x":1},"a":2}');
});

test('scope preparation preserves repeated filters and rejects malformed repeated scalars', () => {
  assert.equal(scopeKey(parseScopeQuery('city=Delhi&city=Mumbai')), scopeKey({ city: ['Delhi', 'Mumbai'] }));
  assert.notEqual(scopeKey(parseScopeQuery('city=Delhi&city=Mumbai')), scopeKey({ city: 'Mumbai' }));
  assert.deepEqual(JSON.parse(scopeKey({ spaceRanges: '0-10000,50000-' }).slice(6)),
    { spaceRanges: [{ max: 10000, min: 0 }, { min: 50000 }] });
  for (const query of ['minSpace=1&minSpace=2', 'maxId=3&maxId=4', 'fireNocAvailable=maybe', 'page=-1']) {
    assert.throws(() => parseScopeQuery(query), query);
  }
  assert.throws(() => parseScopeQuery(null));
});

test('daily policy accepts yesterday within its window and rejects the exact expiry boundary', () => {
  const day = 24 * 60 * 60_000;
  const start = Date.UTC(2026, 10, 30, 20, 30); // 02:00 IST on December 1.
  const data = fixture({ now: start, maxAgeHours: 30 });
  assert.equal(validateDataset(data, start + day), true);
  const end = Date.parse(data.manifest.expiresAt);
  assert.equal(validateDataset(data, end - 1), true);
  assert.throws(() => validateDataset(data, end), /Expired/);
  assert.throws(() => validateDataset(data, end + 1), /Expired/);
  assert.throws(() => validateDataset(fixture({ now: start, maxAgeHours: 4 }), start + day), /Expired/);
  for (const hours of [0, -1, NaN, Infinity, '30', Number.MAX_VALUE]) assert.throws(() => expiryAt(new Date(start).toISOString(), hours));
});

test('large inventory validation avoids an argument-spread limit', () => {
  const data = fixture({ ids: Array.from({ length: 140000 }, (_, i) => i + 1) });
  assert.equal(validateDataset(data), true);
});

test('local publication is atomic, concurrent-safe, private and cleans failed temporary files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wog-build-cache-'));
  const file = path.join(directory, 'dataset.json');
  try {
    const first = fixture();
    await writeDataset(file, first);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const second = fixture();
    const expires = Date.parse(second.manifest.expiresAt);
    let calls = 0;
    await assert.rejects(writeDataset(file, second, { now: () => ++calls === 1 ? Date.now() : expires }), /Expired/);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).manifest.id, first.manifest.id);
    assert.deepEqual(await readdir(directory), ['dataset.json']);
    const candidates = [fixture(), fixture(), fixture()];
    await Promise.all(candidates.map(data => writeDataset(file, data)));
    const published = JSON.parse(await readFile(file, 'utf8'));
    assert.ok(candidates.some(data => data.manifest.id === published.manifest.id));
    assert.equal(validateDataset(published), true);
    assert.deepEqual(await readdir(directory), ['dataset.json']);
    await assert.rejects(writeDataset(directory, fixture()));
    assert.deepEqual(await readdir(directory), ['dataset.json']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('combined source selects cannot leak contact fields or precise coordinates in specifications', () => {
  const warehouse = { id: 3, contactPerson: 'PRIVATE', contactNumber: 'PRIVATE', googleLocation: 'PRIVATE',
    warehouseData: { latitude: 12.98765, longitude: 77.12345, embedding: [1, 2], fireNocAvailable: false } };
  const specs = formatWarehouseSpecifications(warehouse);
  for (const key of ['contactPerson', 'contactNumber', 'googleLocation', 'latitude', 'longitude', 'embedding']) assert.equal(key in specs, false);
  const detail = formatWarehouseDetail(warehouse, []);
  assert.equal(detail.latitude, 12.99); assert.equal(detail.longitude, 77.12);
  assert.equal(detail.contactPerson, undefined);
  assert.equal(detail.fireNocAvailable, null); // Preserve the existing detail contract.
});

test('offline capture propagates gallery read failures instead of freezing empty photos', async () => {
  const repository = new pipeline.ImagePipelineRepository({ $queryRawUnsafe() { throw new Error('unavailable'); } });
  await assert.rejects(repository.readWebsiteImages([3], { strict: true }), /unavailable/);
});

test('snapshot adapter paginates one generation and rejects missing scopes, cutoff drift and writes', async () => {
  const data = fixture();
  const server = createSnapshotApp(data).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await fetch(`${base}/warehouses?page=1&pageSize=1&maxId=3`);
    assert.equal(first.headers.get('x-wareongo-build-generation'), data.manifest.id);
    assert.equal(first.headers.get('x-wareongo-cache'), 'bypass');
    assert.deepEqual((await first.json()).data.map(w => w.id), [3]);
    assert.deepEqual((await (await fetch(`${base}/warehouses?page=2&pageSize=1`)).json()).data.map(w => w.id), [1]);
    assert.equal((await fetch(`${base}/warehouses?city=Missing`)).status, 400);
    assert.equal((await fetch(`${base}/warehouses?maxId=2`)).status, 400);
    assert.equal((await fetch(`${base}/warehouses/2`)).status, 404);
    assert.equal((await fetch(`${base}/warehouses`, { method: 'POST' })).status, 405);
    const metrics = await (await fetch(`${base}/__benchmark`)).json();
    assert.equal(metrics.errors, 4);
    assert.equal(metrics.endpoints['/warehouses'].requests, 5);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('daily rollover does not mutate a running reader; expired health and data return 503', async () => {
  let now = Date.now();
  const first = fixture({ now });
  const second = fixture({ now: now + 24 * 60 * 60_000, ids: [4, 1] });
  const servers = [];
  const start = async data => {
    const server = createSnapshotApp(data, { now: () => now }).listen(0, '127.0.0.1');
    servers.push(server); await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
  };
  try {
    const a = await start(first);
    first.documents[0].payload.listing.id = 999; // Caller cannot mutate the pinned copy.
    first.manifest.id = second.manifest.id;
    now += 24 * 60 * 60_000;
    const b = await start(second);
    const list = async base => (await (await fetch(`${base}/warehouses`)).json()).data.map(row => row.id);
    assert.deepEqual(await list(a), [3, 1]);
    assert.deepEqual(await list(b), [4, 1]);
    const head = await fetch(`${a}/warehouses`, { method: 'HEAD' });
    assert.equal(head.status, 200); assert.equal(await head.text(), '');
    for (const route of ['/health', '/__benchmark', '/warehouses', '/blogs']) {
      const response = await fetch(`${a}${route}`, { method: 'POST' });
      assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), 'GET, HEAD');
    }
    assert.equal((await fetch(`${a}/blogs?draft=true`)).status, 404);
    now = Date.parse(first.manifest.expiresAt);
    for (const route of ['/health', '/warehouses', '/warehouses/3', '/blogs']) {
      const response = await fetch(`${a}${route}`);
      assert.equal(response.status, 503); assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await fetch(`${b}/health`)).status, 200);
    assert.equal((await fetch(`${a}/__benchmark`)).status, 200); // Observability stays available.
  } finally {
    for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
});

test('snapshot HTTP distinguishes a prepared empty scope from a missing scope and validates pagination', async () => {
  const data = fixture();
  data.documents.push({ key: scopeKey({ city: 'Empty' }), payload: [] });
  data.documents.push({ key: scopeKey({ micromarket: 'hoskote' }), payload: [3, 1] });
  data.manifest.scopeCount += 2; data.manifest.documentCount += 2; rehash(data);
  const server = createSnapshotApp(data).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const empty = await fetch(`${base}/warehouses?city=Empty&pageSize=21`);
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { data: [], pagination: { totalItems: 0, totalPages: 0, currentPage: 1, pageSize: 21 } });
    assert.equal((await fetch(`${base}/warehouses?city=Unprepared`)).status, 400);
    const market = await fetch(`${base}/warehouses?micromarket=hoskote`);
    assert.equal(market.status, 200);
    assert.deepEqual((await market.json()).data.map(row => row.id), [3, 1]);
    const beyond = await (await fetch(`${base}/warehouses?page=9&pageSize=1`)).json();
    assert.deepEqual(beyond.data, []); assert.equal(beyond.pagination.totalItems, 2);
    for (const query of ['page=0', 'page=2abc', 'pageSize=0', 'page=2147483647&pageSize=21',
      'maxId=3.5', 'minSpace=1&minSpace=2', 'micromarket=bad/slug', 'fireNocAvailable=maybe']) {
      assert.equal((await fetch(`${base}/warehouses?${query}`)).status, 400, query);
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

// Explicit dedicated fixture DB only; never use application DATABASE_URL.
const fixtureUrl = process.env.BUILD_CACHE_TEST_DATABASE_URL;
if (fixtureUrl) {
  const parsed = new URL(fixtureUrl);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname));
  assert.equal(parsed.pathname, '/wog_listing_filters');
  const db = new PrismaClient({ datasources: { db: { url: fixtureUrl } } });
  after(() => db.$disconnect());
  test('SQL generation publication is atomic, access restricted, and chunk download verifies content', async () => {
    await db.$executeRawUnsafe('DROP TABLE IF EXISTS public.wog_website_build_documents, public.wog_website_build_generations');
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await db.$executeRawUnsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role}; END IF; END $$`);
    }
    await applySchema(db);
    const access = await db.$queryRaw`SELECT c.relrowsecurity, has_table_privilege('anon', c.oid, 'SELECT') AS exposed
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'
      AND c.relname IN ('wog_website_build_documents', 'wog_website_build_generations')`;
    assert.equal(access.length, 2);
    assert.ok(access.every(row => row.relrowsecurity && !row.exposed));
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const table of ['wog_website_build_generations', 'wog_website_build_documents']) {
        const [access] = await db.$queryRaw`SELECT has_table_privilege(${role}, ${`public.${table}`}, 'SELECT,INSERT,UPDATE,DELETE') AS allowed`;
        assert.equal(access.allowed, false, `${role}/${table}`);
      }
    }
    const data = fixture();
    await persistDataset(db, data);
    assert.equal(documentHash((await downloadDataset(db, data.manifest.id)).documents), data.manifest.sha256);
    const interrupted = fixture();
    const failing = { $transaction: (callback, options) => db.$transaction(tx => callback({
      $executeRaw: async (...args) => {
        if (String(args[0]).includes('INSERT INTO public.wog_website_build_documents')) throw new Error('interrupted');
        return tx.$executeRaw(...args);
      },
    }), options) };
    await assert.rejects(persistDataset(failing, interrupted), /interrupted/);
    await assert.rejects(downloadDataset(db, interrupted.manifest.id), /missing or incomplete/);
    await db.$executeRaw`UPDATE public.wog_website_build_generations
      SET manifest = jsonb_set(manifest, '{id}', '"different-generation"') WHERE id = ${data.manifest.id}::uuid`;
    await assert.rejects(downloadDataset(db, data.manifest.id), /identity mismatch/);
    await db.$executeRaw`UPDATE public.wog_website_build_generations
      SET manifest = ${JSON.stringify(data.manifest)}::jsonb WHERE id = ${data.manifest.id}::uuid`;
    await db.$executeRaw`DELETE FROM public.wog_website_build_documents WHERE generation_id = ${data.manifest.id}::uuid AND key = 'warehouse/1'`;
    await assert.rejects(downloadDataset(db, data.manifest.id), /Incomplete/);
  });

  test('SQL cursor download handles exact chunk boundaries and deterministic lexical keys', async () => {
    const overhead = fixture({ ids: [1] }).documents.length - 1;
    for (const total of [199, 200, 201, 400, 401]) {
      const count = total - overhead;
      const data = fixture({ ids: Array.from({ length: count }, (_, i) => i + 1) });
      await persistDataset(db, data);
      const downloaded = await downloadDataset(db, data.manifest.id.toUpperCase());
      assert.equal(downloaded.documents.length, total);
      assert.equal(documentHash(downloaded.documents), data.manifest.sha256);
      assert.deepEqual(downloaded.documents.find(d => d.key === scopeKey({})).payload, Array.from({ length: count }, (_, i) => count - i));
    }
  });

  test('uncommitted refresh is invisible and a failed later refresh leaves yesterday intact', async () => {
    const yesterday = fixture();
    await persistDataset(db, yesterday);
    const next = fixture({ ids: Array.from({ length: 220 }, (_, i) => i + 1) });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let arrived;
    const boundary = new Promise(resolve => { arrived = resolve; });
    const held = { $transaction: (callback, options) => db.$transaction(tx => callback({
      $executeRaw: async (...args) => {
        const result = await tx.$executeRaw(...args);
        if (String(args[0]).includes('INSERT INTO public.wog_website_build_documents')) {
          arrived(); await gate;
        }
        return result;
      },
    }), options) };
    const writing = persistDataset(held, next);
    try {
      await boundary;
      assert.equal((await downloadDataset(db, yesterday.manifest.id)).manifest.id, yesterday.manifest.id);
      await assert.rejects(downloadDataset(db, next.manifest.id), /missing or incomplete/);
    } finally { release(); await writing; }
    assert.equal((await downloadDataset(db, next.manifest.id)).manifest.id, next.manifest.id);
    await assert.rejects(persistDataset(db, next)); // Retry cannot overwrite an immutable generation.
    assert.equal((await downloadDataset(db, next.manifest.id)).manifest.sha256, next.manifest.sha256);

    const failed = fixture({ ids: Array.from({ length: 220 }, (_, i) => i + 1) });
    let chunks = 0;
    const interrupted = { $transaction: (callback, options) => db.$transaction(tx => callback({
      $executeRaw: async (...args) => {
        if (String(args[0]).includes('INSERT INTO public.wog_website_build_documents') && ++chunks === 2) throw new Error('connection lost');
        return tx.$executeRaw(...args);
      },
    }), options) };
    await assert.rejects(persistDataset(interrupted, failed), /connection lost/);
    const [{ count }] = await db.$queryRaw`SELECT count(*)::int AS count FROM public.wog_website_build_documents WHERE generation_id = ${failed.manifest.id}::uuid`;
    assert.equal(count, 0);
    await assert.rejects(downloadDataset(db, failed.manifest.id), /missing or incomplete/);
    assert.equal((await downloadDataset(db, yesterday.manifest.id)).manifest.sha256, yesterday.manifest.sha256);
  });

  test('daily rollover and overlapping refreshes keep every download pinned to its explicit generation', async () => {
    const start = Date.now();
    const day = 24 * 60 * 60_000;
    const old = fixture({ now: start, ids: Array.from({ length: 220 }, (_, i) => i + 1) });
    const next = fixture({ now: start + day, ids: [400, 200] });
    const another = fixture({ now: start + day, ids: [401, 100] });
    await persistDataset(db, old, { now: () => start });
    let firstChunk = true;
    const rollover = { $queryRaw: async (...args) => {
      const result = await db.$queryRaw(...args);
      if (String(args[0]).includes('SELECT key, payload') && firstChunk) {
        firstChunk = false;
        await Promise.all([persistDataset(db, next, { now: () => start + day }), persistDataset(db, another, { now: () => start + day })]);
      }
      return result;
    } };
    assert.equal((await downloadDataset(rollover, old.manifest.id, { now: () => start + day })).manifest.sha256, old.manifest.sha256);
    for (const data of [next, another]) {
      assert.equal((await downloadDataset(db, data.manifest.id, { now: () => start + day })).manifest.sha256, data.manifest.sha256);
    }
    await assert.rejects(downloadDataset(db, old.manifest.id, { now: () => Date.parse(old.manifest.expiresAt) }), /Expired/);
  });

  test('expiry during publication rolls back; expiry during download never returns a usable dataset', async () => {
    const data = fixture();
    const end = Date.parse(data.manifest.expiresAt);
    let calls = 0;
    await assert.rejects(persistDataset(db, data, { now: () => ++calls === 1 ? Date.now() : end }), /Expired/);
    await assert.rejects(downloadDataset(db, data.manifest.id), /missing or incomplete/);
    await persistDataset(db, data);
    calls = 0;
    await assert.rejects(downloadDataset(db, data.manifest.id, { now: () => ++calls <= 2 ? Date.now() : end }), /Expired/);
  });

  test('an actual SQL connection termination rolls back an in-progress publication', async () => {
    const data = fixture({ ids: Array.from({ length: 220 }, (_, i) => i + 1) });
    let killed = false;
    const disconnected = { $transaction: (callback, options) => db.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      return callback({ $executeRaw: async (...args) => {
        const result = await tx.$executeRaw(...args);
        if (!killed && String(args[0]).includes('INSERT INTO public.wog_website_build_documents')) {
          killed = true;
          const [{ terminated }] = await db.$queryRaw`SELECT pg_terminate_backend(${pid}) AS terminated`;
          assert.equal(terminated, true);
        }
        return result;
      } });
    }, options) };
    await assert.rejects(persistDataset(disconnected, data));
    assert.equal(killed, true);
    await assert.rejects(downloadDataset(db, data.manifest.id), /missing or incomplete/);
    const [{ count }] = await db.$queryRaw`SELECT count(*)::int AS count FROM public.wog_website_build_documents WHERE generation_id = ${data.manifest.id}::uuid`;
    assert.equal(count, 0);
  });

  test('deleted, changed, extra and corrupted SQL documents fail instead of yielding partial results', async t => {
    for (const change of ['delete-generation', 'change-manifest', 'extra-document', 'corrupt-payload']) await t.test(change, async () => {
      const data = fixture();
      await persistDataset(db, data);
      let intercepted = false;
      const changed = { $queryRaw: async (...args) => {
        if (String(args[0]).includes('SELECT key, payload') && !intercepted) {
          intercepted = true;
          if (change === 'delete-generation') await db.$executeRaw`DELETE FROM public.wog_website_build_generations WHERE id = ${data.manifest.id}::uuid`;
          if (change === 'change-manifest') await db.$executeRaw`UPDATE public.wog_website_build_generations SET ready_at = NULL WHERE id = ${data.manifest.id}::uuid`;
          if (change === 'extra-document') await db.$executeRaw`INSERT INTO public.wog_website_build_documents (generation_id, key, payload) VALUES (${data.manifest.id}::uuid, 'extra', '{}'::jsonb)`;
          if (change === 'corrupt-payload') await db.$executeRaw`UPDATE public.wog_website_build_documents SET payload = '{}'::jsonb WHERE generation_id = ${data.manifest.id}::uuid AND key = 'warehouse/1'`;
        }
        return db.$queryRaw(...args);
      } };
      await assert.rejects(downloadDataset(changed, data.manifest.id));
    });
    let queries = 0;
    await assert.rejects(downloadDataset({ $queryRaw: () => { queries++; } }, 'bad-id'), /Invalid generation ID/);
    assert.equal(queries, 0);
  });
} else {
  test('SQL integration requires BUILD_CACHE_TEST_DATABASE_URL pointing to the disposable local database', { skip: true }, () => {});
}
