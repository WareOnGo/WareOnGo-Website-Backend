import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { imageRow } from './helpers/websiteImageFixtures.js';

// Every database/cache method used here is stubbed; never load production .env.
process.env.DATABASE_URL='postgresql://fixture:fixture@127.0.0.1:1/fixture';
const [{default:prisma},{default:redis},{default:warehouses},controller]=await Promise.all([
  import('../models/prismaClient.js'),import('../services/redisService.js'),
  import('../services/warehouseService.js'),import('../controllers/warehouseController.js'),
]);
after(()=>prisma.$disconnect());
const response=()=>({headers:{},code:200,set(k,v){this.headers[k]=v;return this;},status(v){this.code=v;return this;},json(v){this.body=v;return this;}});
function stub(t,target,key,fn) {
  const before=target[key];target[key]=t.mock.fn(fn);t.after(()=>{target[key]=before;});return target[key];
}
function setup(t) {
  const state={rows:[imageRow(1),imageRow(2,'OUTDOOR','T2'),imageRow(99,'OUTDOOR','T1',{websiteDecision:'BLOCK'})],fail:false};
  const warehouse={id:1,city:'Test City',totalSpaceSqft:[10000],warehouseType:'PEB',warehouseData:null,
    photos:'https://fixture.r2.dev/99.jpg',photosWebp:'https://fixture.r2.dev/webp/99.webp',media:{images:['https://fixture.r2.dev/99.jpg']}};
  const cache=new Map();
  t.mock.method(redis,'get',async key=>cache.get(key));
  t.mock.method(redis,'setEx',async(key,ttl,data)=>cache.set(key,data));
  const list=stub(t,prisma,'$queryRaw',async sql=>sql.text.includes('count(*)')?[{total:1}]:[warehouse]);
  stub(t,prisma,'$transaction',async promises=>Promise.all(promises));
  stub(t,prisma.warehouse,'findUnique',async()=>warehouse);
  const lookup=stub(t,prisma,'$queryRawUnsafe',async sql=>{
    if(state.fail)throw new Error('offline');
    if(sql.includes('array_agg')) await state.beforeBucketRead?.();
    return sql.includes('array_agg') ? state.rows.map(row=>({...row,warehouseIds:[row.warehouseId]})) : state.rows;
  });
  return {state,warehouse,cache,list,lookup};
}
test('public list and detail return identical selected pairs with no rejected legacy URLs or private assessments',async t=>{
  const h=setup(t),list=response(),detail=response();
  await controller.getWarehouses({query:{},headers:{}},list);
  await controller.getWarehouseById({params:{id:'1'},headers:{}},detail);
  assert.equal(list.code,200);assert.equal(detail.code,200);
  assert.deepEqual(list.body.data[0].images,detail.body.images);
  assert.deepEqual(detail.body.photos,['https://fixture.r2.dev/1.jpg','https://fixture.r2.dev/2.jpg']);
  // Tier metadata survives both serializers (the detail route sanitizes for BigInt),
  // beside the shared image contract rather than inside it.
  for(const body of [list.body.data[0],JSON.parse(JSON.stringify(detail.body))]) {
    assert.deepEqual(body.imageQuality.map(q=>[q.qualityTier,q.coverSuitable,q.width,q.height]),[['T1',true,1280,720],['T2',true,1280,720]]);
    assert.ok(body.images.every(i=>!('qualityTier' in i)&&!('width' in i)),'images keep the shared contract');
  }
  assert.ok(!JSON.stringify([list.body,detail.body]).includes('/99.'));
  assert.ok(!Object.hasOwn(detail.body,'media'));assert.ok(!JSON.stringify(detail.body).includes('sourceSha256'));
  assert.equal(list.headers['X-Wareongo-Image-Policy'],'approved-4-8-v1');
  assert.equal(detail.headers['X-Wareongo-Image-Policy'],'approved-4-8-v1');
  for(const value of h.cache.values()) {
    assert.ok(!value.includes('fixture.r2.dev'),'gallery URLs are read fresh, never cached');
    assert.ok(!value.includes('qualityTier'),'tiers are read fresh, never cached');
  }
});
test('cache hits re-read approvals and current membership without rerunning the catalogue query',async t=>{
  const h=setup(t);
  const first=await warehouses.getWarehouses();assert.equal(first.data[0].images.length,2);
  h.state.rows=[{...imageRow(1),websiteDecision:'BLOCK'},imageRow(3,'OUTDOOR')];
  const next=await warehouses.getWarehouses();
  assert.deepEqual(next.data[0].images.map(r=>r.id),[3]);
  assert.equal(next.data[0].imageQuality[0].qualityTier,'T1');
  assert.equal(h.list.mock.callCount(),2,'one page query plus one count query');
  assert.equal(h.lookup.mock.callCount(),3,'one bucket scan, with fresh galleries on both requests');
});

test('new approvals are shown even when the cached ranking still has that warehouse in the empty bucket',async t=>{
  const h=setup(t);h.state.rows=[];
  assert.deepEqual((await warehouses.getWarehouses()).data[0].images,[]);
  h.state.rows=[imageRow(1)];
  assert.equal((await warehouses.getWarehouses()).data[0].images.length,1);
  assert.equal(h.lookup.mock.calls.filter(call=>call.arguments[0].includes('array_agg')).length,1);
});

test('cold concurrent requests share one bucket lookup and respect its short TTL',async t=>{
  const h=setup(t);
  let now=0;
  const expiry=new Map();
  t.mock.method(redis,'get',async key=>now<(expiry.get(key)??Infinity)?h.cache.get(key):null);
  const set=t.mock.method(redis,'setEx',async(key,ttl,value)=>{h.cache.set(key,value);expiry.set(key,now+ttl*1000);});
  await Promise.all(Array.from({length:12},()=>warehouses.getWarehouses()));
  const scans=()=>h.lookup.mock.calls.filter(call=>call.arguments[0].includes('array_agg')).length;
  assert.equal(scans(),1);
  assert.equal(set.mock.calls.find(call=>call.arguments[0].endsWith(':buckets')).arguments[1],30);
  now=29000;await warehouses.getWarehouses();assert.equal(scans(),1);
  now=31000;await warehouses.getWarehouses();assert.equal(scans(),2);
});

test('fresh builds share simultaneous scans without reading, writing or retaining cached results',async t=>{
  const h=setup(t);
  h.cache.set('warehouses:v10-images-first:buckets','[999]');
  const scans=()=>h.lookup.mock.calls.filter(call=>call.arguments[0].includes('array_agg')).length;
  const pages=await Promise.all(Array.from({length:12},()=>warehouses.getWarehouses({},1,10,{bypassCache:true})));
  assert.equal(scans(),1);
  assert.ok(pages.every(page=>page.data[0].images.length===2),'each request still gets live galleries');
  assert.equal(redis.get.mock.callCount(),0);
  assert.equal(redis.setEx.mock.callCount(),0);
  assert.equal(warehouses.freshImageBucketsInFlight,null);
  h.state.rows=[];
  assert.deepEqual(await warehouses.readImageBuckets({bypassCache:true}),[],'the next request reads fresh approvals');
  assert.equal(scans(),2);
  assert.equal(h.cache.get('warehouses:v10-images-first:buckets'),'[999]');
});

test('a fresh build cannot join a pending ordinary read that may return stale Redis data',async t=>{
  const h=setup(t);
  let release,started;
  const ready=new Promise(resolve=>{started=resolve;});
  const pending=new Promise(resolve=>{release=resolve;});
  t.after(()=>release());
  t.mock.method(redis,'get',async()=>{started();await pending;return '[999]';});
  const cached=warehouses.readImageBuckets({bypassCache:false});await ready;
  assert.deepEqual(await warehouses.readImageBuckets({bypassCache:true}),[1]);
  release();
  assert.deepEqual(await cached,[999]);
  assert.equal(h.lookup.mock.callCount(),1);
});

test('failed fresh scans release all waiters and allow a later request to recover',async t=>{
  const h=setup(t);h.state.fail=true;
  const results=await Promise.allSettled(Array.from({length:12},()=>warehouses.readImageBuckets({bypassCache:true})));
  assert.ok(results.every(result=>result.status==='rejected'&&/ranking is temporarily unavailable/.test(result.reason.message)));
  assert.equal(h.lookup.mock.callCount(),1);
  assert.equal(warehouses.freshImageBucketsInFlight,null);
  assert.equal(h.cache.size,0);
  h.state.fail=false;
  assert.deepEqual(await warehouses.readImageBuckets({bypassCache:true}),[1]);
  assert.equal(h.lookup.mock.callCount(),2);
});

test('invalidating an active fresh scan starts a new scan that the older completion cannot clear',async t=>{
  const h=setup(t);
  const releases=[];
  const gates=Array.from({length:2},()=>new Promise(resolve=>releases.push(resolve)));
  t.after(()=>releases.forEach(release=>release()));
  let scans=0;
  h.state.beforeBucketRead=()=>gates[scans++];
  t.mock.method(redis,'scanIterator',async()=> (async function*(){})());
  const older=warehouses.readImageBuckets({bypassCache:true});
  await warehouses.clearWarehouseCache();
  const newer=warehouses.readImageBuckets({bypassCache:true});
  assert.equal(scans,2);
  releases[0]();await older;
  const joining=warehouses.readImageBuckets({bypassCache:true});
  assert.equal(scans,2,'the older completion did not release the newer scan');
  releases[1]();await Promise.all([newer,joining]);
  assert.equal(warehouses.freshImageBucketsInFlight,null);
  assert.equal(h.cache.size,0);
});

test('explicit cache invalidation cannot be undone by an older in-flight bucket scan',async t=>{
  const h=setup(t);
  let started,release;
  const ready=new Promise(resolve=>{started=resolve;});
  const pending=new Promise(resolve=>{release=resolve;});
  h.state.beforeBucketRead=async()=>{started();await pending;};
  t.mock.method(redis,'scanIterator',async()=> (async function*(){yield [...h.cache.keys()];})());
  t.mock.method(redis,'del',async keys=>{for(const key of keys)h.cache.delete(key);});
  const read=warehouses.readImageBuckets({bypassCache:false});await ready;
  await warehouses.clearWarehouseCache();
  release();await read;
  assert.equal(h.cache.has('warehouses:v10-images-first:buckets'),false);
  assert.equal(warehouses.imageBucketsInFlight,null);
});

test('corrupt or unavailable Redis ranking entries fall back to a validated database read',async t=>{
  const h=setup(t);
  for(const value of ['{}','[2,1]','[1,1]','[null]','not-json']) {
    h.cache.set('warehouses:v10-images-first:buckets',value);
    assert.deepEqual(await warehouses.readImageBuckets({bypassCache:false}),[1]);
  }
  t.mock.method(redis,'get',async()=>{throw new Error('cache offline');});
  t.mock.method(redis,'setEx',async()=>{throw new Error('cache offline');});
  assert.deepEqual(await warehouses.readImageBuckets({bypassCache:false}),[1]);
});

test('ranking failures cannot masquerade as a successful differently ordered page and are not cached',async t=>{
  const h=setup(t);h.state.fail=true;
  const failed=response();await controller.getWarehouses({query:{},headers:{}},failed);
  assert.equal(failed.code,503);assert.equal(failed.headers['Cache-Control'],'no-store');assert.equal(h.cache.size,0);
  h.state.fail=false;
  assert.equal((await warehouses.getWarehouses()).data[0].images.length,2,'a failed in-flight read is released');
});

test('catalogue ID ordering bypasses ranking but still applies live image approvals',async t=>{
  const h=setup(t);
  const result=await warehouses.getWarehouses({sort:'id'},1,500,{bypassCache:true});
  assert.equal(result.data[0].images.length,2);
  assert.equal(h.lookup.mock.calls.filter(call=>call.arguments[0].includes('array_agg')).length,0);
  assert.equal(h.cache.size,0);
});
test('all-pending, all-blocked, missing and unavailable approvals yield explicit empty galleries on both routes',async t=>{
  const h=setup(t);
  for(const rows of [[imageRow(1,'INDOOR','T1',{websiteStatus:'PENDING'})],
    [imageRow(2,'INDOOR','T1',{websiteDecision:'BLOCK'})],[],[imageRow(1)]]) {
    h.state.rows=rows;h.state.fail=rows[0]?.websiteDecision==='ALLOW'&&rows[0]?.websiteStatus==='READY';
    const list=await warehouses.getWarehouses();const detail=response();
    await controller.getWarehouseById({params:{id:'1'},headers:{}},detail);
    for(const row of [list.data[0],detail.body]) {
      assert.deepEqual(row.images,[]);assert.deepEqual(row.photos,[]);assert.deepEqual(row.photosWebp,[]);assert.deepEqual(row.imageQuality,[]);
    }
  }
});
