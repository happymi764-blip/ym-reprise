'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
const R=require('../app/core');
const Engine=require('../app/engine');
const {MusicApi}=require('../app/api');
const source={id:1,title:'Самолёт (Clean)',durationMs:185000,artists:[{id:999,name:'Тест'}],albums:[{id:2}]};
const alt={...source,id:2,contentWarning:'explicit',title:'Самолет',albums:[{id:4}]};
const regular={...source,id:3,title:'Ещё песня'};
const fileId='deadbeef-1111-4fff-aabb-000000000000';
const tmpl='raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/%%';
const doc=(urlTemplate=tmpl)=>({sources:[{tracksStorages:[{urlTemplate,trackIds:[3,{id:6,durationMs:50000,v:78}]}]}]});
const index=R.parseIndex(doc());
const opts={files:false,deep:false};
test('Track DTOs and album ids',()=>{
  assert.deepEqual(R.ref({track:source}),{id:'1',albumId:'2'});
  assert.deepEqual(R.ref({id:'1:44',albumId:44,track:source}),{id:'1',albumId:'44'});
  assert.deepEqual(R.ref({id:fileId}),{id:fileId});
  assert.throws(()=>R.refs({trackCount:3,tracks:[source]}));
  assert.throws(()=>R.refs({tracks:[{id:'invalid'}]}));
});
test('Explicit candidate with a matching artist, title and duration',()=>{
  assert.equal(R.match(source,alt),true);
  assert.equal(R.match({...source,title:'Песня',version:'Radio Edit'},{...alt,title:'Песня',version:'Explicit'}),true);
  assert.equal(R.match({...source,title:'Свет (с цензурой)'},{...alt,title:'Свет (без цензуры)'}),true);
});
test('Reject reissues with different mixes, artists, unknown duration, identical id or censored labels',()=>{
  for(const patch of [{id:1},{durationMs:0},{durationMs:180000},{title:'Самолет (Live)'},{version:'2024 Remix'},
    {artists:[{id:42,name:'Тест'}]},{artists:[]},{contentWarning:null},{available:false},{title:'Самолет (Clean)'}])
    assert.equal(R.match(source,{...alt,...patch}),false,JSON.stringify(patch));
});
test('No auto-selection for ambiguous matches or catalog ids in the community list',()=>{
  const row=R.row(source,index);
  assert.equal(R.decide(row,[alt,{...alt,id:7}],index,false).choice,'keep');
  assert.equal(R.decide(row,[alt,{...alt,id:3}],index,false).choice,'id:2');
  assert.equal(R.decide(row,[alt,alt],index,false).choice,'id:2');
});
test('Exact file id only. Untrusted hosts, paths and duration mismatches fail closed',()=>{
  assert.equal(index.get('6').url,'https://raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/6?v=78');
  for (const path of ['https://example.com','evil'+tmpl,tmpl+'/../something',tmpl.replace('01','1?')])
    assert.throws(()=>R.parseIndex(doc(path)));
  assert.equal(R.row({...source,id:6},index).file,null);
  assert.equal(R.decide(R.row(regular,index),[],index,false).choice,'keep');
  assert.equal(R.decide(R.row(regular,index),[],index,true).choice,'file');
});
test('Private, owned outputs only',()=>{
  const pl={owner:{uid:4},kind:1000,visibility:'private'};
  R.assertOutput(pl,4,1000,'3');
  for (const args of [[pl,4,1000,1000],[pl,5,1000,3],[{...pl,visibility:'public'},4,1000,3],[pl,4,3,1],[{},4,1000,3]])
    assert.throws(()=>R.assertOutput(...args));
});
function setup(tracks=[source,regular]){
  const api=new MusicApi(),store=new Map(),created=[],writes=[],audio=[];
  let uid='4',num=1000;
  const list=(kind,tracks,title='Песни')=>({kind,owner:{uid},tracks:tracks.map(track=>({track})),revision:1,visibility:'private',title});
  const pls={3:list(3,tracks)};
  api.uid=uid;
  api.pause=async()=>{};
  api.auth=async()=>{if(api.uid!==uid)throw Error('Аккаунт сменился');};
  api.playlist=async kind=>structuredClone(pls[kind]);
  api.search=async()=>[alt];
  api.create=async title=>{const k=++num;created.push(k);return pls[k]=list(k,[],title);};
  api.insert=async(kind,rev,at,tracks)=>{
    assert.notEqual(kind,3);assert.equal(rev,pls[kind].revision);
    writes.push([kind,at,tracks]);pls[kind].tracks.splice(at,0,...tracks);pls[kind].revision++;
  };
  api.upload=async kind=>{pls[kind].tracks.push({id:fileId});return fileId;};
  api.tracks=async()=>new Map([[fileId,{id:fileId,durationMs:185000,available:true}]]);
  api.tag=async()=>{};
  const engine=new Engine(api,{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},
    async row=>{audio.push(row.old.id);return 'fake';});
  return {api,engine,created,writes,pls,audio,store};
}
test('Check and build use a different playlist, preserve repeats and order, avoid duplicate outputs',async()=>{
  const {engine,created,writes,pls}=setup([regular,source,regular]);
  const plan=await engine.analyze(3,index,opts);
  assert.equal(created.length,0);
  const first=await engine.build(plan);
  assert.deepEqual(R.refs(first.pl).map(t=>t.id),['3','2','3']);
  assert.deepEqual(R.refs(pls[3]).map(t=>t.id),['3','1','3']);
  assert.equal((await engine.build(plan)).reused,true);
  assert.equal(created.length,1);assert.equal(writes.length,1);
});
test('Community uploads are opt-in, re-used across builds, and stored separately',async()=>{
  const {engine,audio,created,pls}=setup();
  const plan=await engine.analyze(3,index,{files:true});
  const res=await engine.build(plan);
  assert.deepEqual(R.refs(res.pl).map(x=>x.id),['2',fileId]);
  assert.deepEqual(created,[1001,1002]);
  assert.equal(pls[1001].title,'Reprise · Файлы');
  assert.equal((await engine.build(plan)).reused,true);
  assert.deepEqual(audio,['3']);
});
test('Failed audio is kept as original if other valid replacements exist',async()=>{
  const {engine}=setup();
  engine.audio=async()=>{throw Error('Плохой файл');};
  const res=await engine.build(await engine.analyze(3,index,{files:true}));
  assert.deepEqual(R.refs(res.pl).map(x=>x.id),['2','3']);
  assert.equal(res.problems,1);
});
test('Nothing to replace, nothing created',async()=>{
  const {engine,created}=setup([regular]);
  await assert.rejects(engine.build(await engine.analyze(3,index,opts)));
  assert.deepEqual(created,[]);
});
test('Account change, cancellation, source edits abort writes',async()=>{
  const {engine,api,pls,created}=setup();
  const plan=await engine.analyze(3,index,opts);
  api.uid='5';await assert.rejects(engine.build(plan),/Аккаунт/);
  api.uid='4';api.stopped=true;await assert.rejects(engine.build(plan),/Остановлено/);
  api.stopped=false;pls[3].tracks.reverse();await assert.rejects(engine.build(plan),/изменился/);
  assert.deepEqual(created,[]);
});
test('Interrupted batch resumes from verified prefix and never repeats a POST',async()=>{
  const {engine,api,writes,created}=setup([source,...Array.from({length:249},(_,i)=>({...regular,id:10+i}))]);
  const plan=await engine.analyze(3,index,opts), write=api.insert;
  api.insert=async(...args)=>{await write(...args);throw Error('timeout');};
  await assert.rejects(engine.build(plan),/timeout/);api.insert=write;
  assert.equal((await engine.build(plan)).pl.tracks.length,250);
  assert.deepEqual(writes.map(w=>w[1]),[0,100,200]);assert.equal(created.length,1);
});
test('Avoid overwriting a modified copy',async()=>{
  const {engine,pls,created}=setup();
  const plan=await engine.analyze(3,index,opts);
  await engine.build(plan);pls[1001].tracks.push({id:'9'});
  await engine.build(plan);assert.equal(pls[1001].tracks.length,3);assert.equal(created.length,2);
});
test('Detect server-side reordering before reporting success',async()=>{
  const {api,engine}=setup();
  const write=api.insert;
  api.insert=async(k,r,i,t)=>write(k,r,i,[...t].reverse());
  await assert.rejects(engine.build(await engine.analyze(3,index,opts)),/Порядок/);
});
test('Transport ignores search when unmarked, expands on request, no unapproved file transfer',async()=>{
  const {api,engine,audio}=setup([regular]);
  let n=0;api.search=async()=>{n++;return [];};
  await engine.analyze(3,new Map(),opts);assert.equal(n,0);
  await engine.analyze(3,new Map(),{deep:true});assert.equal(n,1);assert.equal(audio.length,0);
});
test('POST is not retried after an ambiguous network failure',async()=>{
  let n=0;
  const api=new MusicApi(async()=>{n++;return {status:0};},async()=>{});
  api.uid='4';await assert.rejects(api.insert(1000,1,0,[{id:'1'}]));assert.equal(n,1);
});
test('Browser calls use session credentials only for the Yandex Music host',async()=>{
  const code=fs.readFileSync(require.resolve('../app/music.js'),'utf8');
  const calls=[];
  const ctx={location:{origin:'https://music.yandex.ru'},AbortSignal,URLSearchParams,crypto:require('node:crypto'),
    fetch:async(url,init)=>{calls.push({url,init});return {ok:true,status:200,json:async()=>({invocationInfo:{},result:{account:{uid:12}}})};}};
  vm.runInNewContext(code,ctx);
  const api=new MusicApi((op,{q})=>ctx.requestMusic(q));
  await api.auth();await api.insert(1002,4,0,[{id:'11',albumId:'10'}]);
  const {url,init}=calls[1];
  assert.equal(url,'https://api.music.yandex.ru/users/12/playlists/1002/change-relative');
  assert.equal(init.credentials,'include');
  assert.equal(JSON.parse(init.body.get('diff'))[0].op,'insert');
  ctx.location.origin='https://passport.yandex.ru';await assert.rejects(api.auth());assert.equal(calls.length,2);
});
