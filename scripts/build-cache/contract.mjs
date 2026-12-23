import { createHash } from 'node:crypto';
import gallery from '../../services/websiteImageGallery.cjs';
import { readWarehouseQuery } from '../../services/warehouseListingQuery.js';

// Version 3 includes published listing hubs, indexing and reviewed warehouse copy.
export const SCHEMA_VERSION = 3;
export const IMAGE_POLICY = gallery.POLICY_VERSION;
export const WEBSITE_BUILD_HOURS = 30;
// Only controlled, non-sensitive reasons may be sent to the failure webhook.
export class BuildRejection extends Error {}
export const CMS_PATHS = ['/blogs', '/legal-pages', '/careers-page', '/service-pages',
  '/ad-pages', '/ad-pages/micromarkets', '/micromarket-pages', '/location-pages', '/listing-hubs'];
export const ENDPOINT_PATHS = [...CMS_PATHS, '/locations', '/micromarkets'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function generationId(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new Error('Invalid generation ID');
  return value.toLowerCase();
}

export function expiryAt(sourceCapturedAt, maxAgeHours = 4) {
  const lifetime = maxAgeHours * 60 * 60_000;
  const expiry = Date.parse(sourceCapturedAt) + lifetime;
  if (typeof maxAgeHours !== 'number' || !Number.isFinite(lifetime) || lifetime <= 0
    || !Number.isSafeInteger(expiry) || !Number.isFinite(new Date(expiry).getTime())) throw new Error('Invalid generation lifetime');
  return new Date(expiry).toISOString();
}

// JSONB changes object key order. Hash a canonical representation, including keys.
export function canonical(value) {
  if (Array.isArray(value)) return `[${Array.from(value, canonical).join(',')}]`;
  if (object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  throw new Error('Build data must contain only JSON values');
}
export function documentHash(documents) {
  const hash = createHash('sha256');
  for (const doc of [...documents].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    hash.update(canonical(doc)); hash.update('\n');
  }
  return hash.digest('hex');
}
export function scopeKey(input) {
  const { filters } = readWarehouseQuery(input);
  delete filters.maxId; // Validated separately against the pinned generation.
  return `scope/${canonical(JSON.parse(JSON.stringify(filters)))}`;
}
export function parseScopeQuery(query) {
  if (typeof query !== 'string') throw new Error('Scope queries must be strings');
  const result = Object.create(null);
  for (const [key, value] of new URLSearchParams(query)) {
    result[key] = Object.hasOwn(result, key) ? [result[key], value].flat() : value;
  }
  readWarehouseQuery(result, result.page, result.pageSize); // Same repeated-parameter rules as HTTP.
  return result;
}

export function validateManifest(manifest, now = Date.now()) {
  if (!object(manifest) || generationId(manifest.id) !== manifest.id) throw new Error('Invalid generation manifest');
  if (manifest.schemaVersion !== SCHEMA_VERSION || manifest.imagePolicy !== IMAGE_POLICY) throw new Error('Incompatible build generation');
  const dates = ['captureStartedAt', 'sourceCapturedAt', 'captureFinishedAt', 'expiresAt'].map(key =>
    typeof manifest[key] === 'string' ? Date.parse(manifest[key]) : NaN);
  if (!Number.isFinite(now) || dates.some(value => !Number.isFinite(value))
    || dates[0] > dates[1] || dates[1] > dates[2] || dates[2] >= dates[3]
    || dates[2] > now + 60_000) throw new Error('Invalid generation capture times');
  if (dates[3] <= now) throw new BuildRejection('Expired build generation');
  if (manifest.purpose === 'website-build' && dates[3] - dates[1] > WEBSITE_BUILD_HOURS * 3600_000) {
    throw new BuildRejection('Website snapshot lifetime exceeds policy');
  }
  if (manifest.sort !== 'id-desc') throw new Error('Only vanilla ID ordering is supported');
  if (!['warehouseCount', 'scopeCount', 'documentCount', 'maxId'].every(key => positiveInteger(manifest[key]))
    || manifest.maxId > 2147483647 || manifest.warehouseCount > manifest.maxId
    || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256)) throw new Error('Invalid warehouse manifest');
  return true;
}

export function validateEndpoint(path, payload) {
  if (!object(payload) || !Object.hasOwn(payload, 'data')) throw new Error(`Invalid endpoint payload ${path}`);
  if (path === '/careers-page') {
    if (payload.data !== null && !object(payload.data)) throw new Error(`Invalid endpoint payload ${path}`);
  } else if (path === '/locations') {
    if (!object(payload.data) || !Array.isArray(payload.data.cities) || !Array.isArray(payload.data.states)) throw new Error(`Invalid endpoint payload ${path}`);
  } else if (!Array.isArray(payload.data)) throw new Error(`Invalid endpoint payload ${path}`);
  // Mirrors the website's mandatory blog collection. An empty successful
  // response would otherwise replace the last usable snapshot for every build.
  if (path === '/blogs' && (!payload.data.length || payload.data.some(blog =>
    !blog?.slug || !Array.isArray(blog.blocks) || !Array.isArray(blog.faqs)))) {
    throw new BuildRejection('Missing or incomplete published blogs');
  }
}

export function validateDataset(dataset, now = Date.now()) {
  if (!object(dataset) || !Array.isArray(dataset.documents)) throw new Error('Invalid build dataset');
  const { manifest, documents } = dataset;
  validateManifest(manifest, now);
  if (documents.some(doc => !object(doc) || typeof doc.key !== 'string' || !Object.hasOwn(doc, 'payload'))) throw new Error('Invalid build document');
  if (documents.length !== manifest.documentCount || new Set(documents.map(d => d.key)).size !== documents.length) throw new Error('Incomplete or duplicate documents');
  if (documentHash(documents) !== manifest.sha256) throw new BuildRejection('Build generation checksum mismatch');
  const rows = documents.filter(d => d.key.startsWith('warehouse/'));
  if (rows.some(({ payload }) => !object(payload) || !object(payload.listing) || !object(payload.detail) || !object(payload.specifications))) throw new Error('Invalid warehouse document');
  const ids = new Set(rows.map(d => d.payload.listing.id));
  if ([...ids].some(id => !positiveInteger(id) || id > manifest.maxId)) throw new Error('Invalid warehouse IDs');
  if (!ids.size || ids.size !== rows.length || ids.size !== manifest.warehouseCount || !ids.has(manifest.maxId)) throw new Error('Invalid warehouse manifest');
  for (const { key, payload } of rows) {
    if (key !== `warehouse/${payload.listing.id}` || payload.detail.id !== payload.listing.id || payload.specifications.id !== payload.listing.id) throw new Error('Warehouse ID mismatch');
    const { listing, detail } = payload;
    if (typeof listing.indexed !== 'boolean' || listing.indexed !== detail.indexed) throw new Error(`Inconsistent indexing for ${key}`);
    if (listing.updatedAt !== detail.updatedAt || (listing.updatedAt !== null &&
        (typeof listing.updatedAt !== 'string' || !Number.isFinite(Date.parse(listing.updatedAt))))) throw new Error(`Invalid content date for ${key}`);
    if (detail.ldp_copy !== null && !object(detail.ldp_copy)) throw new Error(`Invalid public copy for ${key}`);
  }
  const all = documents.find(d => d.key === scopeKey({}))?.payload;
  if (!Array.isArray(all) || all.length !== ids.size) throw new Error('Incomplete inventory scope');
  const scopes = documents.filter(d => d.key.startsWith('scope/'));
  if (scopes.length !== manifest.scopeCount) throw new Error('Invalid scope count');
  for (const { key, payload } of scopes) {
    const filters = JSON.parse(key.slice('scope/'.length));
    if (!object(filters)) throw new Error('Invalid scope key');
    const input = { ...filters };
    if (Array.isArray(input.spaceRanges)) input.spaceRanges = input.spaceRanges.map(range => `${range.min}-${range.max ?? ''}`).join(',');
    if (scopeKey(input) !== key) throw new Error('Invalid scope key');
    if (!Array.isArray(payload) || payload.some((id, i) => !ids.has(id) || (i > 0 && id >= payload[i - 1]))) throw new Error(`Invalid ordered scope ${key}`);
  }
  for (const path of ENDPOINT_PATHS) {
    const doc = documents.find(d => d.key === `endpoint${path}`);
    if (!doc) throw new Error(`Missing endpoint ${path}`);
    validateEndpoint(path, doc.payload);
  }
  if (rows.length + scopes.length + ENDPOINT_PATHS.length !== documents.length) throw new Error('Unexpected build documents');
  return true;
}
