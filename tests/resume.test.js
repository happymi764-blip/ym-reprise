'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../app/core'), Engine=require('../app/engine');
const {MusicApi}=require('../app/api');
const DiagnosticLog=require('../app/diagnostics');
const track=(n,ms=0)=>({id:String(n),title:'Маяк '+n,artists:[{id:17,name:'Группа'}],durationMs:ms});
const other=t=>({...t,id:String(+t.id+20000),durationMs:175000,explicit:true});
const options={prefer:true,deep:true,files:true};
function setup(input){
  const store=new Map(),details=[],queries=[];
  const api=new MusicApi(undefined,async()=>{});
  api.uid='1';api.diag=new DiagnosticLog();
  api.playlist=async()=>({kind:3,tracks:structuredClone(input)});
  api.tracks=async()=>new Map();
  api.call=async()=>[];
  api.fullInfo=async id=>{details.push(id);return {};};
  api.search=async t=>{queries.push(t.id);return [other(t)];};
  const engine=new Engine(api,{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)});
  const scan=opts=>engine.analyze(3,new Map(),{...options,...opts});
  return {scan,store,api,queries,details};
}

test('Continue only pending/failed positions while retaining repeated rows, feedback and a manual pick',async()=>{
  const input=Array.from({length:1000},(_,i)=>track(i+1,172000));
  const {scan,api,queries,details}=setup(input);
  await scan();
  input.push(...Array.from({length:50},(_,i)=>track(i+1001)));
  input.push(structuredClone(input[3]));
  const normal=api.search;
  api.search=async t=>{
    if(+t.id>1047)throw Object.assign(Error(),{status:0});
    return normal(t);
  };
  const first=await scan();
  assert.deepEqual([first.read,first.checked,first.cached,first.partial,first.failures],[1051,1001,1001,47,3]);
  first.rows[1001].manual=true;first.rows[1001].choice='id:21002';
  first.rows[1001].feedback={problem:'wrong',ids:false};
  queries.length=0;details.length=0;api.search=normal;
  const next=await scan({resume:first});
  assert.equal(next.retained,1048);
  assert.deepEqual(queries.sort(),['1048','1049','1050']);
  assert.deepEqual(details.sort(),queries);
  assert.deepEqual([next.failures,next.pending,next.partial,next.checked],[0,0,50,1001]);
  assert.deepEqual(next.rows.map(r=>r.old.id),input.map(t=>t.id));
  assert.equal(core.selected(next.rows[1001]).id,'21002');
  assert.equal(next.rows[1001].feedback.problem,'wrong');
  const log=api.diag.report(next);
  assert.equal(log.rows.reviewOnly,50);
  assert.equal(log.scan.retained,1048);
  assert.equal(log.marked[0].originalId,undefined);
});

test('A changed source can never inherit positional decisions, even at the same length',async()=>{
  const input=[track(1),track(2)],{scan,api}=setup(input);
  api.search=async()=>{throw Error('offline');};
  const first=await scan();input.reverse();
  await assert.rejects(scan({resume:first}),/плейлист изменился/);
  const next=await scan({resume:first,fresh:true});
  assert.equal(next.retained,0);assert.equal(next.rows[0].old.id,'2');
});

test('Recent partial results avoid detail and search calls, expire, and never mask an exact new duration',async()=>{
  const input=[track(8)],{scan,api,store,queries,details}=setup(input);
  const first=await scan();
  assert.equal(first.rows[0].choice,'keep');
  const again=await scan();
  assert.deepEqual([again.checked,again.partial,again.partialCached,again.cached],[0,1,1,0]);
  assert.equal(again.rows[0].hits.length,1);assert.equal(again.rows[0].choice,'keep');
  assert.deepEqual([details.length,queries.length],[1,1]);
  const k='rp1.1.search.2',cache=JSON.parse(store.get(k));
  Object.values(cache)[0].time-=31*60*1000;store.set(k,JSON.stringify(cache));
  assert.equal((await scan()).partialCached,0);
  await scan({fresh:true});
  assert.deepEqual([details.length,queries.length],[3,3]);
  api.tracks=async()=>new Map([['8',track(8,174000)]]);
  const timed=await scan();
  assert.equal(timed.checked,1);assert.equal(timed.recovered,1);
  assert.equal(timed.rows[0].choice,'id:20008');
  assert.deepEqual([details.length,queries.length],[3,4]);
});

test('An untimed match is manual only, including an exact community file with independent timing',()=>{
  const t=track(5),hit=other(t),row=core.row(t,new Map());
  const bad=[{id:5},{realId:5},{title:'Совсем другое'},{version:'Live'},{version:'Remix'},
    {contentWarning:'clean'},{available:false},{durationMs:0},{type:'podcast-episode'},
    {artists:[{id:25,name:'Группа'}]}].map(patch=>({...hit,...patch}));
  assert(bad.every(h=>!core.forReview(t,h)));
  const noId={...t,artists:[{name:'Группа'}]};
  assert(core.forReview(noId,hit));
  assert(!core.forReview(noId,{...hit,artists:[{name:'Другой',id:11}]}));
  assert(!core.forReview(noId,{...hit,version:'Remix'}));
  assert(!core.sameSong(t,hit));assert(!core.match(t,hit));
  core.decide(row,[...bad,hit,hit],new Map(),true,true,true);
  assert.deepEqual(row.hits.map(t=>t.id),[hit.id]);
  assert.equal(row.choice,'keep');assert.equal(row.track.durationMs,0);
  assert.equal(core.choose(row,true,true).choice,'keep');
  row.choice='id:'+hit.id;row.manual=true;assert.equal(core.selected(row).id,hit.id);
  const files=new Map([['5',[{ref:'5',key:'k',ms:175000},{ref:'5',key:'unknown'}]]]);
  const direct=core.decide(core.row(t,files),[hit],files,true,true,true);
  assert.equal(direct.files.length,1);assert.equal(direct.choice,'keep');
});

test('Read timing from exact wrappers, explicit units and album data, never a different recording',async()=>{
  const t=track(111);
  assert.equal(core.normalize({id:t.id,durationMs:180000,track:t}).durationMs,180000);
  assert.equal(core.normalize({id:555,durationMs:180000,track:t}).durationMs,0);
  assert.equal(core.normalize({...t,durationMs:'0',metadata:{durationSeconds:'180.1'}}).durationMs,180100);
  assert.equal(core.normalize({...t,metaData:{duration_ms:180009}}).durationMs,180009);
  assert.equal(core.normalize({...t,duration:180}).durationMs,0);
  assert.equal(core.normalize({...t,matchedTrack:other(t)}).durationMs,0);
  const {scan,api}=setup([t,track(222)]);
  api.fullInfo=async id=>({track:{...track(id),albums:[{id:11}]},alsoInAlbums:[other(t)]});
  api.albumTracks=async id=>{assert.equal(String(id),'11');return [track(111,177000),other(t)];};
  const p=await scan();
  assert.deepEqual(p.rows.map(r=>r.track.durationMs),[177000,0]);
  assert.deepEqual([p.checked,p.partial,p.recovered],[1,1,1]);
});

test('Search with no response retries at most twice, observes stop, and excludes raw error text',async()=>{
  const pauses=[];let calls=0;
  const api=new MusicApi(async()=>++calls<3?{status:0,failure:'fetch'}:{status:200,data:[]},async ms=>pauses.push(ms));
  api.diag=new DiagnosticLog();
  assert.deepEqual(await api.call('search?text=PRIVATE'),[]);
  assert.equal(calls,3);assert.equal(api.diag.retries,2);
  assert(pauses.includes(450)&&pauses.includes(1600));
  api.send=async()=>{calls++;return {status:0,failure:'PRIVATE'};};
  await assert.rejects(api.call('search?text=PRIVATE'),e=>e.status===0);
  assert.equal(calls,5); // Repeated failures shorten the retry budget.
  assert(api.networkGap>165);
  assert.deepEqual(api.diag.report().requests.search.noResponse,{fetch:2,other:2});
  assert(!JSON.stringify(api.diag.report()).includes('PRIVATE'));
  api.pause=async()=>{api.stopped=true;};
  await assert.rejects(api.call('search?text=PRIVATE'),/Остановлено/);assert.equal(calls,6);
});

test('Browser transport distinguishes invalid JSON, failed fetch and timeout without copying bodies',async()=>{
  const ctx={location:{origin:'https://music.yandex.ru'},AbortSignal,URLSearchParams,crypto:require('node:crypto')};
  vm.runInNewContext(fs.readFileSync(require.resolve('../app/music.js'),'utf8'),ctx);
  const request=()=>ctx.requestMusic({method:'GET',path:'search?text=PRIVATE',body:null});
  ctx.fetch=async()=>({ok:true,json:async()=>{throw SyntaxError('PRIVATE');}});
  assert.equal((await request()).failure,'json');
  ctx.fetch=async()=>{throw TypeError('PRIVATE');};
  assert.equal((await request()).failure,'fetch');
  ctx.fetch=async()=>{throw Object.assign(Error('PRIVATE'),{name:'TimeoutError'});};
  assert.deepEqual(JSON.parse(JSON.stringify(await request())),{status:0,failure:'timeout'});
});
