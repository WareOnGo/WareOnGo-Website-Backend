import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import pipeline from '../../services/imagePipelineRepository.cjs';
import gallery from '../../services/websiteImageGallery.cjs';
import { DETAIL_SELECT, SPECIFICATIONS_SELECT, formatWarehouseListing, formatWarehouseDetail, formatWarehouseSpecifications } from '../../services/warehousePublicFields.js';
import { LOCATION_SELECT, deriveLocations } from '../../services/locationService.js';
import { MICROMARKET_SELECT, deriveMicromarkets } from '../../services/micromarketService.js';
import { readWarehouseQuery, warehouseQueries, warehouseWhere } from '../../services/warehouseListingQuery.js';
import { BuildRejection, CMS_PATHS, SCHEMA_VERSION, IMAGE_POLICY, scopeKey, documentHash, validateDataset, validateEndpoint, parseScopeQuery, expiryAt } from './contract.mjs';

// Include even empty type pages and localities below today's page threshold.
// Every query still goes through the live SQL predicate, including aliases.
export function discoverScopes(locations, markets) {
  const scopes = [];
  for (const [field, rows] of [['city', locations.data.cities], ['state', locations.data.states]]) {
    for (const { name } of rows) {
      const input = { [field]: name, locationMatch: 'exact' };
      scopes.push(input, { ...input, warehouseType: 'PEB' }, { ...input, warehouseType: 'RCC' });
    }
  }
  for (const { slug } of markets.data) scopes.push({ micromarket: slug });
  return scopes;
}

export async function captureDataset(db, { apiBase, scopeQueries, maxAgeHours = 4 }) {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  expiryAt(startedAt, maxAgeHours); // Reject bad policy before any source reads.
  if (scopeQueries !== undefined && !Array.isArray(scopeQueries)) throw new Error('Expected an array of scope queries');
  const parsedScopes = scopeQueries?.map(parseScopeQuery);
  // Use one database clock across backend replicas. The CMS reads happen
  // before the inventory transaction, which can start much later on a slow run.
  const captureStartedAt = parsedScopes ? startedAt
    : (await db.$queryRaw`SELECT clock_timestamp() AS started`)[0].started.toISOString();
  const endpoints = [];
  for (const path of CMS_PATHS) {
    const response = await fetch(`${apiBase}${path}`, { headers: { 'Cache-Control': 'no-cache, no-store' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new BuildRejection(`CMS capture failed: ${path} (${response.status})`);
    const payload = await response.json();
    validateEndpoint(path, payload);
    endpoints.push({ key: `endpoint${path}`, payload });
  }
  const { documents, sourceCapturedAt, maxId, warehouseCount, scopeCount } = await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '60s'`;
    const [{ capturedAt }] = await tx.$queryRaw`SELECT transaction_timestamp() AS "capturedAt"`;
    const [{ count, maxId }] = await tx.$queryRaw`SELECT count(*)::int AS count, max(id)::int AS "maxId" FROM "Warehouse" WHERE visibility = true`;
    if (!count || !maxId) throw new BuildRejection('Empty visible inventory. Refusing generation');
    const { rows: query } = warehouseQueries(readWarehouseQuery({ maxId }, 1, count));
    const listingRows = await tx.$queryRaw(query);
    const detailRows = await tx.warehouse.findMany({ where: { visibility: true, id: { lte: maxId } }, select: {
      ...DETAIL_SELECT, ...SPECIFICATIONS_SELECT,
      warehouseData: { select: { ...DETAIL_SELECT.warehouseData.select, ...SPECIFICATIONS_SELECT.warehouseData.select } },
    } });
    const detailById = new Map(detailRows.map(row => [row.id, row]));
    const images = await new pipeline.ImagePipelineRepository(tx).readWebsiteImages(listingRows.map(row => row.id), { strict: true });
    const documents = listingRows.map(row => {
      const detail = detailById.get(row.id);
      if (!detail) throw new Error(`Missing detail ${row.id}`);
      return { key: `warehouse/${row.id}`, payload: {
        listing: { ...formatWarehouseListing(row), ...gallery.publicImageFields(images.get(row.id)) },
        detail: formatWarehouseDetail(detail, images.get(row.id)),
        specifications: formatWarehouseSpecifications(detail),
      } };
    });
    const locations = deriveLocations(await tx.warehouse.findMany({ where: { visibility: true }, select: LOCATION_SELECT }));
    const markets = deriveMicromarkets(await tx.warehouse.findMany({ where: { visibility: true }, select: MICROMARKET_SELECT }));
    documents.push({ key: 'endpoint/locations', payload: locations }, { key: 'endpoint/micromarkets', payload: markets });
    const scopes = new Map();
    for (const input of [{}, ...(parsedScopes ?? discoverScopes(locations, markets))]) {
      const key = scopeKey(input);
      scopes.set(key, readWarehouseQuery({ ...input, maxId }).filters);
    }
    // Batch membership queries in PostgreSQL using the live endpoint's WHERE.
    // No JavaScript replica of location, type, or area matching.
    const entries = [...scopes];
    for (let offset = 0; offset < entries.length; offset += 40) {
      const queries = entries.slice(offset, offset + 40).map(([key, filters]) => Prisma.sql`
        SELECT ${key}::text AS key, coalesce(jsonb_agg(w.id ORDER BY w.id DESC), '[]'::jsonb) AS payload
        FROM "Warehouse" w LEFT JOIN "WarehouseData" d ON d."warehouseId" = w.id
        WHERE ${warehouseWhere(filters)}`);
      documents.push(...await tx.$queryRaw(Prisma.join(queries, ' UNION ALL ')));
    }
    return { documents, sourceCapturedAt: capturedAt.toISOString(), maxId, warehouseCount: count, scopeCount: scopes.size };
  }, { isolationLevel: 'RepeatableRead', timeout: 120_000, maxWait: 15_000 });
  // Normalize a document at a time. One catalogue-sized UTF-16 string and
  // a second deep copy of every field can exhaust a small backend worker.
  const clean = [...documents, ...endpoints].map(doc => JSON.parse(JSON.stringify(doc,
    (_key, value) => typeof value === 'bigint' ? value.toString() : value)));
  const manifest = {
    id: randomUUID(), schemaVersion: SCHEMA_VERSION, imagePolicy: IMAGE_POLICY, sort: 'id-desc',
    purpose: parsedScopes ? 'local-vanilla-assessment' : 'website-build', captureStartedAt, sourceCapturedAt,
    captureFinishedAt: new Date().toISOString(),
    expiresAt: expiryAt(sourceCapturedAt, maxAgeHours),
    maxId, warehouseCount, scopeCount, documentCount: clean.length,
    sha256: documentHash(clean), captureSeconds: (performance.now() - started) / 1000,
  };
  const dataset = { manifest, documents: clean };
  validateDataset(dataset);
  return dataset;
}
