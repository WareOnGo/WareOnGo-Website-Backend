import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { publicWarehouseCopy, warehouseContentUpdatedAt } from '../services/warehouseCopy.js';

const publicCopy = { about: 'Reviewed warehouse description.', location: 'Reviewed location and access.',
  fit: null, faqs: [{ q: 'What is the carpet area?', a: 'The carpet area is 10,000 sq ft.' },
    { q: 'How wide is the approach road?', a: 'The approach road is 30 ft wide.' }], meta: 'Reviewed meta description.' };
const stored = { ...publicCopy, facts_hash: 'a'.repeat(64), generated_at: '2026-12-02T10:00:00Z',
  prompt_version: 'ldp-prd-2026-12-02-v2', claims: ['PRIVATE'], source: { contact: 'PRIVATE' },
  faqs: publicCopy.faqs.map(item => ({ ...item, evidence: 'PRIVATE' })) };

test('content modification date takes the newer source or copy date without inventing freshness', () => {
  assert.equal(warehouseContentUpdatedAt('2026-08-26T12:00:00Z', stored.generated_at), '2026-12-02T10:00:00.000Z');
  assert.equal(warehouseContentUpdatedAt(new Date('2026-12-04T12:00:00Z'), stored.generated_at), '2026-12-04T12:00:00.000Z');
  assert.equal(warehouseContentUpdatedAt('2026-08-26T12:00:00Z', null), '2026-08-26T12:00:00.000Z');
  assert.equal(warehouseContentUpdatedAt('2026-08-26T12:00:00Z', 'invalid'), '2026-08-26T12:00:00.000Z');
  assert.equal(warehouseContentUpdatedAt(undefined, stored.generated_at), '2026-12-02T10:00:00.000Z');
  assert.equal(warehouseContentUpdatedAt(null, 'invalid'), null);
});

test('public copy carries only reviewed text, never source/audit data', () => {
  assert.deepEqual(publicWarehouseCopy(stored), publicCopy);
  assert.ok(!JSON.stringify(publicWarehouseCopy(stored)).includes('PRIVATE'));
});

test('absent, unreviewed and malformed stored sets expose null for template fallback', () => {
  for (const value of [undefined, null, [], 'legacy text', {}, publicCopy,
    { ...stored, facts_hash: '' }, { ...stored, facts_hash: ['a'.repeat(64)] }, { ...stored, generated_at: 'invalid' },
    { ...stored, about: ' ' }, { ...stored, fit: {} }, { ...stored, faqs: [] },
    { ...stored, faqs: [null, null] }, { ...stored, faqs: [{ q: 'Question?', a: '' }, publicCopy.faqs[1]] },
  ]) assert.equal(publicWarehouseCopy(value), null);
});

// Exercise the real HTTP controller with every database/cache read stubbed.
process.env.DATABASE_URL = 'postgresql://fixture:fixture@127.0.0.1:1/fixture';
const [{ default: db }, { getWarehouseById }] = await Promise.all([
  import('../models/prismaClient.js'), import('../controllers/warehouseController.js'),
]);
after(() => db.$disconnect());

// Prisma model methods are proxy properties rather than own methods.
function stub(t, object, key, implementation) {
  const original = object[key];
  object[key] = implementation;
  t.after(() => { object[key] = original; });
}

test('detail HTTP selects the JSON and serializes the same public projection', async t => {
  stub(t, db.warehouse, 'findUnique', async ({ select, where }) => {
    assert.equal(select.ldp_copy, true);
    assert.equal(where.visibility, true);
    assert.equal(select.ai_description, undefined);
    assert.equal(select.contactNumber, undefined);
    return { id: 2208, ldp_copy: stored, ai_description: 'LEGACY', contactNumber: 'PRIVATE' };
  });
  stub(t, db, '$queryRawUnsafe', async () => []);
  const res = { set() { return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await getWarehouseById({ params: { id: '2208' }, headers: {} }, res);
  assert.notEqual(res.code, 500);
  assert.deepEqual(res.body.ldp_copy, publicCopy);
  assert.equal(res.body.updatedAt, '2026-12-02T10:00:00.000Z');
  assert.ok(!JSON.stringify(res.body).includes('PRIVATE'));
  assert.equal(res.body.ai_description, undefined);
});

test('list API exposes the content date and keeps raw copy metadata private', async t => {
  const { default: warehouses } = await import('../services/warehouseService.js');
  stub(t, db, '$queryRaw', async query => {
    if (query.text.includes('count(*)')) return [{ total: 1 }];
    assert.match(query.text, /ldp_copy\s*->>\s*'generated_at'/);
    return [{ id: 2208, statusUpdatedAt: new Date('2026-08-26T12:00:00Z'), copyGeneratedAt: stored.generated_at }];
  });
  stub(t, db, '$transaction', async queries => Promise.all(queries));
  stub(t, db, '$queryRawUnsafe', async () => []);
  const result = await warehouses.getWarehouses({}, 1, 10, { bypassCache: true });
  assert.equal(result.data[0].updatedAt, '2026-12-02T10:00:00.000Z');
  assert.equal(result.data[0].copyGeneratedAt, undefined);
  assert.equal(result.data[0].ldp_copy, undefined);
});

test('detail HTTP keeps missing/malformed copy nullable and hidden records unavailable', async t => {
  let row;
  stub(t, db.warehouse, 'findUnique', async ({ where }) => {
    assert.equal(where.visibility, true);
    return row;
  });
  stub(t, db, '$queryRawUnsafe', async () => []);
  const response = () => ({ code: 200, set() { return this; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  for (const copy of [null, undefined, { ...stored, about: '' }, { ...stored, faqs: [] }]) {
    row = { id: 2208, ldp_copy: copy };
    const res = response();
    await getWarehouseById({ params: { id: '2208' }, headers: {} }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.ldp_copy, null);
  }
  row = null;
  const hidden = response();
  await getWarehouseById({ params: { id: '2208' }, headers: {} }, hidden);
  assert.equal(hidden.code, 404);
  assert.equal(hidden.body.ldp_copy, undefined);
});
