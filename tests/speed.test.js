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
  return {api,calls,scan,store};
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

test('Broader fallback requires matching credits and recording, even if the service returns a valid page',async()=>{
  const t=song(17),hit=edition(t);
  for(const [results,valid] of [[[t,hit],true],[[hit],true],[[t],true],[[],false],
    [[{...hit,durationMs:199000}],false],[[{...t,artists:song(17,42).artists}],false],
    [[{...hit,version:'Live'}],false],[[{...hit,available:false}],false]]){
    const {api,scan,calls}=fixture([t],p=>{
      if(p.startsWith('artists/'))return catalog([song(1)]);
      const text=new URLSearchParams(p.split('?')[1]).get('text');
      return text===t.title?search(results):failure;
    });
    const p=await scan({deep:false});
    assert.deepEqual([p.viaTitle,p.failures,p.checked],valid?[1,0,1]:[0,1,0]);
    assert.equal(api.diag.report(p).search.titleRequests,1);
    assert.equal(calls.length,valid?3:4);
    assert.equal(p.rows[0].choice,valid&&results.includes(hit)?'id:'+hit.id:'keep');
  }
});

test('Title fallback honours service backoff and access restrictions, with no further fallback',async()=>{
  for(const status of [401,403,429]){
    const {scan,calls}=fixture([song(22)],(_,paths)=>paths.length<3?failure:{status,retryAfter:360});
    const p=await scan();
    assert(p.stopped);
    assert.deepEqual([p.failures,p.viaTitle,calls.length],[1,0,3]);
  }
});

test('Retry only the missed steps after cache and keep manual choices, marks and duplicate order',async()=>{
  const t=song(20),unchanged=song(25),old={...edition(t),explicit:false};
  let healthy=false;
  const {scan,calls,api}=fixture([t,unchanged,t],p=>{
    const text=new URLSearchParams(p.split('?')[1]).get('text');
    if(text.includes(unchanged.title))return search([edition(unchanged)]);
    if(text.includes('explicit')||p.includes('page=1'))return healthy?search([]):failure;
    return search([t,old],5);
  });
  const first=await scan();
  assert.equal(first.refinable,2);
  const p=await scan();
  assert.equal(p.cached,3);
  assert.equal(p.rows[0].track.retryMask,3);
  p.rows[0].manual=true;p.rows[0].choice='keep';
  p.rows[2].manual=true;p.rows[2].choice='id:'+old.id;
  p.rows[2].feedback={problem:'censored',ids:false};
  calls.length=0;healthy=true;api.diag.reset('search');
  const next=await scan({refine:true,resume:p});
  assert.deepEqual([next.refined,next.retained,next.refinable,next.checked],[2,1,0,3]);
  assert.deepEqual(next.rows.map(r=>r.choice),['keep','id:80025','id:80020']);
  assert.equal(next.rows[2].feedback.problem,'censored');
  assert.equal(calls.length,2);
  assert(calls[0].includes('page=1')&&calls[1].includes('explicit'));
  assert.equal(api.diag.report(next).search.primaryRequests,undefined);
  assert.equal((await scan()).refinable,0);
  assert.equal(calls.length,2);
});

test('A failed, paused or interrupted refinement preserves all earlier results and remains retryable',async()=>{
  const t=song(73),input=[t];
  let outcome=failure;
  const {scan,api,calls}=fixture(input,p=>p.includes('explicit')?outcome:search([{...edition(t),explicit:false}]));
  const p=await scan();
  for(const status of [0,429,403]){
    outcome={status,retryAfter:400};
    const next=await scan({resume:p,refine:true});
    assert.deepEqual([next.pending,next.checked,next.failures,next.refinable],[0,1,0,1]);
    assert.equal(next.rows[0].choice,'id:80073');
    if(status)assert(next.stopped);
  }
  const stopped=await scan({resume:p,refine:true,onUpdate:()=>{api.stopped=true;}});
  assert.deepEqual([stopped.refinable,stopped.checked,stopped.rows[0].choice],[1,1,'id:80073']);
  api.stopped=false;calls.length=0;input.push(song(80));
  await assert.rejects(scan({resume:p,refine:true}),/плейлист изменился/);
  assert.equal(calls.length,0);
});

test('Untimed indexed editions offer a timed manual file only for the verified version',()=>{
  const core=require('../app/core'),t={...song(7),durationMs:0,available:false},alt=edition(song(7));
  const files=[{ref:alt.id,key:'valid',ms:141000},{ref:alt.id,key:'from-card',ms:0},
    {ref:alt.id,key:'wrong',ms:360000},{ref:'6000',key:'other',ms:141000}];
  const index=new Map([[alt.id,files]]);
  const decide=h=>core.decide(core.row(t,index),[h],index,true,true,true);
  const r=decide(alt);
  assert.deepEqual(r.files.map(f=>f.ms),[141000,140000]);
  assert.equal(files[1].ms,0);
  assert.equal(r.hits.length,0);
  assert.deepEqual([r.track.durationMs,r.choice,r.review],[0,'keep',true]);
  r.choice='file:from-card';
  assert.equal(core.selected(r).file.key,'from-card');
  assert(!core.fits(r,r.files[1],160000));
  for(const patch of [{version:'Live'},{durationMs:0},{artists:song(7,999).artists},{available:false}]){
    assert.equal(decide({...alt,...patch}).files.length,0);
  }
});

test('Unavailable untimed cards avoid repetitive detail reads while batch updates still restore timing',async()=>{
  const t={...song(29),durationMs:0,available:false};
  let resolved=false;
  const {api,scan,store,calls}=fixture([t],p=>p.startsWith('tracks?')?ok(resolved?[song(29)]:[]):
    p.startsWith('tracks')?ok([]):search([edition(song(29))]));
  const age=ms=>{
    const k='rp1.3.search.2',entries=JSON.parse(store.get(k));
    for(const v of Object.values(entries))v.time=Date.now()-ms;
    store.set(k,JSON.stringify(entries));
  };
  const first=await scan();
  assert.equal(api.diag.report(first).rows.untimedUnavailable,1);
  age(60*60*1000);calls.length=0;
  const cached=await scan();
  assert.deepEqual([cached.partialCached,cached.rows[0].choice],[1,'keep']);
  assert(calls.every(p=>p.startsWith('tracks?')||p==='tracks'));
  age(25*60*60*1000);
  assert.equal((await scan()).partialCached,0);
  t.available=true;
  assert.equal((await scan()).partialCached,0);
  t.available=false;resolved=true;
  const fixed=await scan();
  assert.deepEqual([fixed.rows[0].track.durationMs,fixed.checked,fixed.partial],[140000,1,0]);
});

test('Older cached refinements keep their original search depth during a normal scan',async()=>{
  const t=song(17);
  let healthy=false;
  const {scan,calls,store}=fixture([t],p=>p.includes('explicit')?(healthy?search([edition(t)]):failure):search([t]));
  await scan();
  const k='rp1.3.search.2',entries=JSON.parse(store.get(k));
  for(const v of Object.values(entries))delete v.mask;
  store.set(k,JSON.stringify(entries));
  const p=await scan({deep:false});
  assert.deepEqual([p.cached,p.refinable],[1,1]);
  calls.length=0;healthy=true;
  const refined=await scan({resume:p,refine:true,deep:false});
  assert.deepEqual([refined.refined,refined.rows[0].choice],[1,'id:80017']);
  assert(calls.some(path=>path.includes('explicit')));
  assert.equal((await scan()).refinable,0);
});
