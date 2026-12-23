// Exercise the actual downloaded generation on loopback with a simulated clock.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { ENDPOINT_PATHS, parseScopeQuery, scopeKey } from './contract.mjs';
import { createSnapshotApp } from './snapshot-server.mjs';

const [datasetFile, scopesFile] = process.argv.slice(2);
if (!datasetFile || !scopesFile) throw new Error('verify-daily.mjs DATASET_JSON SCOPES_JSON');
const dataset = JSON.parse(await readFile(datasetFile, 'utf8'));
const queries = JSON.parse(await readFile(scopesFile, 'utf8'));
const { manifest } = dataset;
const documents = new Map(dataset.documents.map(doc => [doc.key, doc.payload]));
const captured = Date.parse(manifest.sourceCapturedAt);
const expiry = Date.parse(manifest.expiresAt);
let now = captured + 24 * 3600_000;
const server = createSnapshotApp(dataset, { now: () => now }).listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
async function read(route, status = 200) {
  const response = await fetch(base + route);
  assert.equal(response.status, status, route);
  assert.equal(response.headers.get('x-wareongo-build-generation'), manifest.id);
  return response.json();
}
try {
  const checked = new Set();
  let pages = 0;
  for (const query of new Set(['', ...queries])) {
    const key = scopeKey(parseScopeQuery(query));
    const expected = documents.get(key);
    assert.ok(expected, `Missing scope ${key}`);
    const params = new URLSearchParams(query);
    params.set('maxId', manifest.maxId);
    params.set('pageSize', 500);
    const ids = [];
    // Include a page beyond the end, also covering empty scopes.
    for (let page = 1; page <= Math.ceil(expected.length / 500) + 1; page++) {
      params.set('page', page);
      const { data, pagination } = await read(`/warehouses?${params}`);
      assert.equal(pagination.totalItems, expected.length);
      assert.equal(pagination.currentPage, page);
      assert.deepEqual(data.map(row => row.id), expected.slice((page - 1) * 500, page * 500));
      ids.push(...data.map(row => row.id));
      pages++;
    }
    assert.deepEqual(ids, expected, key);
    checked.add(key);
  }
  assert.equal(checked.size, manifest.scopeCount);
  for (const path of ENDPOINT_PATHS) assert.deepEqual(await read(path), documents.get('endpoint' + path));
  const warehouse = `/warehouses/${manifest.maxId}`;
  const row = documents.get(`warehouse/${manifest.maxId}`);
  assert.deepEqual(await read(warehouse), row.detail);
  assert.deepEqual(await read(warehouse + '/specifications'), row.specifications);
  now = expiry - 1;
  await read('/health');
  await read(warehouse);
  now = expiry;
  for (const path of ['/health', '/warehouses', warehouse, warehouse + '/specifications', ...ENDPOINT_PATHS]) {
    await read(path, 503);
  }
  console.log(JSON.stringify({ generation: manifest.id, policyHours: (expiry - captured) / 3600_000,
    simulatedAgeHours: 24, warehouseIdsCompared: manifest.warehouseCount, scopes: checked.size,
    pages, endpoints: ENDPOINT_PATHS.length, beforeExpiry: 200, exactExpiry: 503 }));
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
