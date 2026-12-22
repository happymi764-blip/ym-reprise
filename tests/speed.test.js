'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Engine=require('../app/engine'),DiagnosticLog=require('../app/diagnostics');
const {MusicApi}=require('../app/api');
const song=(id,who=41)=>({id:String(id),title:'Море '+id,artists:[{id:who,name:'Квартет '+who}],durationMs:140000});
const edition=t=>({...t,id:String(+t.id+80000),explicit:true});
const list=n=>Array.from({length:n},(_,i)=>song(i+1));
const ok=data=>({status:200,data});
const catalog=(tracks,total=tracks.length,page=0)=>ok({tracks,pager:{total,page}});
const search=(results,total=results.length)=>ok({tracks:{results,total}});
const failure={status:0,failure:'fetch'};
function fixture(input,reply,index=new Map()){
  const calls=[],store=new Map();
  const api=new MusicApi(async(_,{q})=>{calls.push(q.path);return reply(q.path,calls);},async()=>{});
  api.uid='3';api.diag=new DiagnosticLog();
  api.playlist=async()=>({kind:3,tracks:structuredClone(input)});
  const engine=new Engine(api,{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)});
  const scan=(options={})=>engine.analyze(3,index,{deep:true,prefer:true,files:true,...options});
  return {api,calls,scan};
}

test('A complete artist list serves concurrent workers and duplicate positions with a single read',async()=>{
  const tracks=list(60),items=[...tracks,edition(tracks[0]),{...edition(tracks[1]),version:'Live'}];
  const {scan,calls,api}=fixture([...tracks,tracks[0]],()=>catalog(items));
  const p=await scan();
  assert.deepEqual(calls,['artists/41/tracks?page=0&page-size=100']);
  assert.deepEqual([p.checked,p.byArtist,p.failures,p.pending],[61,61,0,0]);
  assert.deepEqual(p.rows.filter(r=>r.choice!=='keep').map(r=>r.choice),['id:80001','id:80001']);
  assert.equal(api.diag.report(p).scan.byArtist,61);
  const warm=await scan();
  assert.deepEqual([warm.cached,warm.byArtist,calls.length],[61,0,1]);
});

test('All pages must agree before the group replaces individual queries',async()=>{
  const input=list(7),all=[...list(100),edition(input[2])];
  const {scan,calls}=fixture(input,p=>p.includes('page=0')?catalog(all.slice(0,100),101):catalog(all.slice(100),101,1));
  const plan=await scan();
  assert.deepEqual([calls.length,plan.byArtist,plan.rows[2].choice],[2,7,'id:80003']);
  for(const broken of [ok({tracks:input}),catalog(input,12),catalog(input,8000),catalog(input,7,1),
    catalog([...input,input[1]]),catalog([...input,song(55,59)]),catalog(input.map(t=>({...t,durationMs:0}))),failure]){
    const bad=fixture(input,path=>path.startsWith('artists/')?broken:search([]));
    const next=await bad.scan({deep:false});
    assert.equal(next.byArtist,0);
    assert.equal(bad.calls.filter(path=>path.startsWith('search?')).length,7);
    assert.equal(next.checked,7);
  }
});

test('An absent or inconsistent reference falls back to text search only for that recording',async()=>{
  const input=list(6);
  const {scan,calls}=fixture(input,p=>p.startsWith('artists/')?
    catalog([song(1),song(2),song(3),song(4),{...song(5),title:'Другая'}]):search([]));
  const p=await scan({deep:false});
  assert.deepEqual([calls.length,p.byArtist,p.checked],[3,4,6]);
});

test('Failed main search can use a verified artist listing, never an unrelated recording',async()=>{
  for(const valid of [true,false]){
    const {scan,calls}=fixture([song(1)],p=>p.startsWith('search?')?failure:
      catalog([song(valid?1:2),edition(song(1))]));
    const p=await scan();
    assert.equal(calls.length,4);
    assert.deepEqual([p.viaFallback,p.failures,p.rows[0].choice],valid?[1,0,'id:80001']:[0,1,'keep']);
  }
});

test('A failed optional query preserves a valid unmarked edition and never starts retries',async()=>{
  const t=song(1),version={...edition(t),explicit:false};
  const {scan,api,calls}=fixture([t],p=>p.includes('explicit')?failure:search([t,version]));
  const p=await scan();
  assert.deepEqual([p.checked,p.failures,p.extraFailures,p.rows[0].choice],[1,0,1,'id:80001']);
  const log=api.diag.report(p);
  assert.deepEqual([log.search.primaryRequests,log.search.supplementalRequests,log.retries],[1,1,0]);
  const warm=await scan();
  assert.deepEqual([calls.length,warm.extraFailures,warm.cached],[2,1,1]);
});

test('A supplemental request cannot swallow a sign-in failure or a long service backoff',async()=>{
  for(const status of [401,403,429]){
    const {scan,calls}=fixture([song(1)],p=>p.includes('explicit')?{status,retryAfter:180}:search([song(1)]));
    const p=await scan();
    assert.deepEqual([p.checked,p.failures,p.extraFailures,calls.length],[0,1,0,2]);
    assert(p.stopped);
  }
});

test('A failed forced refresh leaves good cache entries intact but Continue retries unfinished work',async()=>{
  let mode='ok';
  const {scan,calls}=fixture([song(1)],p=>p.startsWith('artists/')?catalog([song(2)]):
    mode==='fail'?failure:mode==='extra'?(p.includes('explicit')?failure:search([song(1)])):search([edition(song(1))]));
  assert.equal((await scan()).rows[0].choice,'id:80001');
  mode='extra';
  assert.equal((await scan({fresh:true})).extraFailures,1);
  mode='fail';
  const p=await scan({fresh:true});assert.equal(p.failures,1);
  calls.length=0;
  const warm=await scan();
  assert.deepEqual([calls.length,warm.cached,warm.rows[0].choice],[0,1,'id:80001']);
  mode='ok';
  assert.equal((await scan({resume:p})).checked,1);
  assert.equal(calls.length,1);
});

test('Quick mode keeps the full order, exact files, cached choices and pending rows for Continue',async()=>{
  const input=[song(400101)],index=new Map([['400102',{ref:'400102',key:'test',ms:140000}]]);
  const {scan,calls}=fixture(input,p=>p.startsWith('search?')?search([edition(song(400101))]):ok([]),index);
  await scan();
  input.push(song(400102),song(400101),song(400102),{...song(400103),durationMs:0});
  calls.length=0;
  const p=await scan({quick:true});
  assert.deepEqual([p.checked,p.pending,p.cached,p.failures,p.quick],[2,3,2,0,true]);
  assert.deepEqual(p.rows.map(r=>r.choice),['id:480101','file','id:480101','file','keep']);
  assert(calls.every(path=>path.startsWith('tracks?')||path==='tracks'));
  p.rows[1].manual=true;p.rows[1].choice='keep';
  const next=await scan({resume:p,deep:false});
  assert.deepEqual([next.checked,next.partial,next.retained,next.pending,next.quick],[4,1,2,0,false]);
  assert.deepEqual(next.rows.map(r=>r.old.id),input.map(t=>t.id));
  assert.deepEqual(next.rows.map(r=>r.choice),['id:480101','keep','id:480101','file','keep']);
  assert.equal(calls.filter(path=>path.startsWith('search?')).length,2);
});

test('Transport backoff is bounded, recovers after good reads and leaves HTTP 429 pacing in place',async()=>{
  const {api}=fixture([],()=>ok([]));
  for(let i=0;i<20;i++)api.observeSearch(0);
  assert.equal(api.networkGap,275);
  await api.throttle(15,()=>{});
  for(let i=0;i<60;i++)api.observeSearch(200);
  assert.deepEqual([api.networkGap,api.spacing],[165,330]);
});
