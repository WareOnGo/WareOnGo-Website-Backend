import { randomUUID } from 'node:crypto';
import { ENDPOINT_PATHS, SCHEMA_VERSION, IMAGE_POLICY, documentHash, scopeKey, expiryAt } from '../../scripts/build-cache/contract.mjs';

export function endpointPayload(path) {
  if (path === '/blogs') return { data: [{ slug: 'fixture', blocks: [], faqs: [] }] };
  if (path === '/locations') return { data: { cities: [], states: [] } };
  if (path === '/careers-page') return { data: {} };
  return { data: [] };
}

export function fixture({ now = Date.now(), maxAgeHours = 30, ids = [3, 1] } = {}) {
  const ordered = [...ids].sort((a, b) => b - a);
  const documents = ordered.map(id => ({ key: `warehouse/${id}`, payload: {
    listing: { id, images: [], indexed: true, updatedAt: null },
    detail: { id, images: [], indexed: true, updatedAt: null, ldp_copy: null }, specifications: { id },
  } }));
  documents.push({ key: scopeKey({}), payload: ordered },
    { key: scopeKey({ city: 'Example', locationMatch: 'exact' }), payload: ordered.slice(-1) });
  for (const path of ENDPOINT_PATHS) documents.push({ key: `endpoint${path}`, payload: endpointPayload(path) });
  const sourceCapturedAt = new Date(now - 5000).toISOString();
  return { manifest: { id: randomUUID(), schemaVersion: SCHEMA_VERSION, imagePolicy: IMAGE_POLICY,
    captureStartedAt: new Date(now - 10000).toISOString(), sourceCapturedAt,
    captureFinishedAt: new Date(now - 1000).toISOString(), sort: 'id-desc',
    expiresAt: expiryAt(sourceCapturedAt, maxAgeHours), maxId: ordered[0],
    warehouseCount: ordered.length, scopeCount: 2, documentCount: documents.length,
    sha256: documentHash(documents) }, documents };
}

export function rehash(data) {
  data.manifest.sha256 = documentHash(data.documents);
  return data;
}
