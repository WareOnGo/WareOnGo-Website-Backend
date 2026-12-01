import test from 'node:test';
import assert from 'node:assert/strict';
import micromarkets from '../services/micromarketService.js';
import locations from '../services/locationService.js';
import warehouses from '../services/warehouseService.js';
import { canonicalCity } from '../services/micromarketService.js';
import redis from '../services/redisService.js';
import { warehouseQueries, readWarehouseQuery } from '../services/warehouseListingQuery.js';
import { getListingHubs } from '../controllers/listingHubController.js';
import prisma from '../models/prismaClient.js';

const rows = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, city: 'Hyderabad', state: 'Telangana',
  micromarket: ['Begumpet', 'Maredpally', 'Secunderabad'], warehouseType: 'PEB',
  totalSpaceSqft: [10000], ratePerSqft: '20', clearHeightFt: '30', numberOfDocks: '4',
  compliances: '', flooringType: null, warehouseData: null }));

test('renamed database tags bypass the old cache; merged pages retain the same inventory and tags', async () => {
  const snapshot = structuredClone(rows);
  const original = { findMany: prisma.warehouse.findMany, get: redis.get, setEx: redis.setEx };
  prisma.warehouse.findMany = async () => rows;
  redis.get = async key => key === 'micromarkets:v6' ? JSON.stringify({ data: [] }) : null;
  redis.setEx = async () => {};
  let markets;
  try { markets = (await micromarkets.getMicromarkets()).data; }
  finally { prisma.warehouse.findMany = original.findMany; redis.get = original.get; redis.setEx = original.setEx; }
  const survivor = markets.find(m => m.name === 'Secunderabad');
  assert.equal(survivor.slug, 'secunderabad');
  assert.equal(survivor.hasPage, true);
  assert.deepEqual(survivor.listingIds, rows.map(r => r.id));
  for (const name of ['Begumpet', 'Maredpally']) {
    const retired = markets.find(m => m.name === name);
    assert.equal(retired.hasPage, false);
    assert.equal(retired.listings, 7);
    assert.deepEqual(retired.listingIds, survivor.listingIds);
  }
  assert.deepEqual(rows, snapshot);
});

test('both the old URL filter and corrected name match during the database rename', () => {
  for (const micromarket of ['sikandarabad', 'secunderabad']) {
    const queries = warehouseQueries(readWarehouseQuery({ micromarket }, 1, 21));
    for (const query of [queries.rows, queries.count]) {
      assert.ok(query.values.includes('sikandarabad'));
      assert.ok(query.values.includes('secunderabad'));
      assert.ok(!query.text.includes("'secunderabad'"), 'Filter values stay parameterized');
    }
  }
});

test('the merged city name resolves to Aurangabad for old and current filter requests', () => {
  assert.equal(canonicalCity('Chhatrapati Sambhajinagar / Aurangabad'), 'Aurangabad');
  const query = warehouseQueries(readWarehouseQuery({ city: 'Aurangabad', locationMatch: 'exact' }, 1, 21)).count;
  assert.ok(query.values.includes('aurangabad'));
  assert.ok(query.values.includes('chhatrapati sambhajinagar / aurangabad'));
});

test('the city merge combines inventory without reusing pre-merge location or warehouse caches', async t => {
  const cityRows = rows.map((row, i) => ({ ...row, state: 'Maharashtra',
    city: i < 3 ? 'Aurangabad' : 'Chhatrapati Sambhajinagar / Aurangabad' }));
  const originalRead = prisma.warehouse.findMany;
  const originalTransaction = prisma.$transaction;
  const originalQuery = prisma.$queryRaw;
  t.after(() => {
    prisma.warehouse.findMany = originalRead;
    prisma.$transaction = originalTransaction;
    prisma.$queryRaw = originalQuery;
  });
  prisma.warehouse.findMany = async () => cityRows;
  prisma.$queryRaw = query => query;
  prisma.$transaction = async () => [cityRows, [{ total: cityRows.length }]];
  t.mock.method(redis, 'get', async key => key === 'locations:v4' || key.startsWith('warehouses:v9-')
    ? JSON.stringify({ data: [], pagination: { totalItems: 0 } }) : null);
  t.mock.method(redis, 'setEx', async () => {});
  t.mock.method(warehouses, 'withWebsiteImages', async data => data);
  const result = await locations.getLocations();
  assert.equal(result.data.cities.length, 1);
  assert.equal(result.data.cities[0].slug, 'aurangabad');
  assert.equal(result.data.cities[0].listings, 7);
  assert.deepEqual(result.data.cities[0].listingIds, cityRows.map(row => row.id));
  const listings = await warehouses.getWarehouses({ city: 'Aurangabad', locationMatch: 'exact' });
  assert.equal(listings.pagination.totalItems, 7);
});

test('public listing headers select published copy only and do not expose deployment snapshots', async () => {
  const original = prisma.listingHub.findMany;
  let options;
  prisma.listingHub.findMany = async value => { options = value; return [{ path: '/listings/state/delhi' }]; };
  const response = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  try {
    await getListingHubs({}, response);
    assert.equal(response.code, 200);
    assert.deepEqual(options.where, { status: 'PUBLISHED' });
    assert.equal(options.select.deployedContent, undefined);
    assert.equal(options.select.alternateNames, true);
  } finally { prisma.listingHub.findMany = original; await prisma.$disconnect(); }
});
