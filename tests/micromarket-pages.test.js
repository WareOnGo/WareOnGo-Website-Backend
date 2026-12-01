import assert from 'node:assert/strict';
import { test } from 'node:test';
import prisma from '../models/prismaClient.js';
import { getMicromarketPages, getMicromarketPage } from '../controllers/micromarketController.js';

const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
function mockPrisma(t, method, fn) {
  const original = prisma.micromarketPage[method];
  prisma.micromarketPage[method] = t.mock.fn(fn);
  t.after(() => { prisma.micromarketPage[method] = original; });
  return prisma.micromarketPage[method];
}

const base = { citySlug: 'bengaluru', slug: 'peenya', name: 'CMS label', status: 'PUBLISHED',
  seoTitle: 'Title', metaDescription: 'Description', h1: 'Heading', heroEyebrow: null,
  heroProse: 'Lead', heroImage: null, marketHeading: 'Market', marketProse: 'Market prose', marketImage: null,
  rentsHeading: null, rentsProse: null, specHeading: null, specProse: null, inventoryHeading: null,
  faqs: [], relatedBlogs: [], statOverrides: null, deployedContent: { private: 'snapshot' } };
const rows = [
  { point: 'National highway', nearest: 'NH-48 (Tumkur Road)', distance: 'about 2.5 km', why: 'Line-haul freight' },
  { point: 'Airport', nearest: 'Kempegowda International Airport', distance: 'about 30 km', why: 'Air cargo' },
];

test('micromarket pages serve access content in order and omit empty access slots', async t => {
  const full = { ...base, accessHeading: 'Access and Connectivity in Peenya', accessProse: 'Access prose',
    accessRows: rows, accessCaption: 'Straight-line distance.' };
  const empty = { ...base, slug: 'jigani', accessHeading: '', accessProse: null, accessRows: [], accessCaption: null };
  const all = mockPrisma(t, 'findMany', async () => [full, empty]);
  const list = response(); await getMicromarketPages({}, list);
  assert.deepEqual(all.mock.calls[0].arguments[0].where, { status: 'PUBLISHED' });
  const [served, bare] = list.body.data;
  assert.equal(served.accessHeading, 'Access and Connectivity in Peenya');
  assert.equal(served.accessProse, 'Access prose');
  assert.deepEqual(served.accessRows, rows);
  assert.equal(served.accessCaption, 'Straight-line distance.');
  for (const key of ['accessHeading', 'accessProse', 'accessRows', 'accessCaption'])
    assert.equal(Object.hasOwn(bare, key) && bare[key] !== undefined, false, key);
  assert.equal(served.deployedContent, undefined);
  assert.equal(served.name, undefined);

  const one = mockPrisma(t, 'findFirst', async () => full);
  const detail = response(); await getMicromarketPage({ params: { citySlug: 'bengaluru', slug: 'peenya' } }, detail);
  assert.deepEqual(one.mock.calls[0].arguments[0].where, { citySlug: 'bengaluru', slug: 'peenya', status: 'PUBLISHED' });
  assert.deepEqual(detail.body.data.accessRows, rows);
});
