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
test('Transport searches unmarked songs, expands on request, no unapproved file transfer',async()=>{
  const {api,engine,audio}=setup([regular]);
  let n=0;api.search=async()=>{n++;return [];};
  await engine.analyze(3,new Map(),opts);assert.equal(n,1);
  await engine.analyze(3,new Map(),{deep:true});assert.equal(n,2);assert.equal(audio.length,0);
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

const Catalog=require('../app/catalog');
function fullList(){
  return Array.from({length:992},(_,i)=>({...regular,id:1000+i,title:'Песня '+i,contentWarning:i<206?null:'explicit'}));
}
test('Scan all 992 songs including 786 E marks, refresh, and preserve every position',async()=>{
  const {engine,api}=setup(fullList());
  const queries=[];
  api.search=async t=>{queries.push(t.id);return [{...t,id:9000+Number(t.id),explicit:true}];};
  const p=await engine.analyze(3,new Map(),opts);
  assert.deepEqual([p.checked,p.read,p.failures,p.pending,p.skipped,p.cached],[992,992,0,0,0,0]);
  assert.equal(queries.length,992);
  assert.equal(p.rows.filter(r=>r.choice!=='keep').length,206);
  assert.equal(p.rows.every(r=>r.hits.length===1),true);
  const result=await engine.build(p);
  assert.equal(result.pl.tracks.length,992);
  assert.equal(result.pl.tracks.at(-1).id,'1991');
  assert.equal((await engine.analyze(3,new Map(),opts)).cached,992);
  assert.equal(queries.length,992);
  assert.equal((await engine.analyze(3,new Map(),{fresh:true})).cached,0);
  assert.equal(queries.length,1984);
});
test('Resume at the failed request after 206 successful checks without repeating them',async()=>{
  const {engine,api}=setup(fullList());
  let count=0;
  api.search=async()=>{if(++count===207)throw Object.assign(Error(),{status:429});return [];};
  const first=await engine.analyze(3,new Map(),opts);
  assert.equal(first.incomplete,true);assert.equal(first.failures,1);
  // Up to two requests may already have been dispatched when the third fails.
  assert(first.checked>=206&&first.checked<=208);
  assert.equal(first.pending+first.checked,991);
  assert.equal(first.rows[206].state,'error');
  const next=await engine.analyze(3,new Map(),opts);
  assert.deepEqual([next.incomplete,next.checked,next.cached,count],[false,992,first.checked,993]);
});
test('Separate isolated errors, user uploads, podcasts, and records with no metadata',async()=>{
  const {engine,api}=setup([regular,{...regular,id:fileId},{...source,type:'podcast-episode'},source,{id:77}]);
  api.search=async t=>{if(t.id==='3')throw Error();return [];};
  const p=await engine.analyze(3,index,opts);
  assert.deepEqual(p.rows.map(r=>r.state),['error','skipped','skipped','checked','skipped']);
  assert.deepEqual([p.checked,p.failures,p.skipped,p.pending,p.read],[1,1,3,0,5]);
});
test('Normalize featured guests in titles or versions, keep separate mixes and artist ids distinct',()=>{
  const q={...regular,artists:[...regular.artists,{name:'Solo',id:5},{name:'Sample-9',id:7}]};
  const h={...regular,id:99,title:'Ещё песня (feat. SOLO & Sample 9)',explicit:true};
  assert.equal(R.match(q,h),true);
  assert.equal(R.match(q,{...h,title:regular.title,version:'ft. Solo, Sample-9'}),true);
  assert.equal(R.match(q,{...h,version:'Remix'}),false);
  assert.equal(R.match(q,{...h,title:'Ещё песня (feat. Solo)'}),false);
  assert.equal(R.match(q,{...h,artists:[{id:457,name:'Тест'}]}),false);
  assert.equal(R.match(q,{...h,title:'Ещё песня (feat. Guest & Sample-9)'}),false);
});
test('Tolerate a short extra intro for exact IDs only',()=>{
  const t={...regular,durationMs:207980};
  const file={...index.get('3'),ms:202189};
  assert.equal(R.row(t,new Map([['3',[file]]])).file,file);
  assert.equal(R.row(t,new Map([['3',[{...file,ms:180000}]]])).file,null);
  assert.equal(R.tolerance(R.row(t,index),{ref:'4'}),5000);
  assert.equal(R.tolerance(R.row({...t,durationMs:800000},index),file),12000);
});
test('Use metadata to find a different edition in the file index and require confirmation for E to E',()=>{
  const row=R.row({...regular,id:7654,explicit:true},index);
  R.decide(row,[regular],index,true);
  assert.equal(row.file.ref,'3');assert.equal(row.choice,'keep');
  assert.equal(R.choose({...row,track:{...row.track,contentWarning:'clean'}},true).choice,'file');
  const clean=R.row(source,index);
  const synthetic={...index.get('3'),ref:'600000000000000',ms:source.durationMs};
  const mapped=Catalog.merge([[{file:synthetic,info:alt}]]);
  assert.equal(mapped.size,0);
  assert.equal(R.decide(clean,[],mapped,true).file,synthetic);
});
test('Try mirrors in order, allow a specific source, reuse the successful upload',async()=>{
  const {engine}=setup([regular]);
  const f=index.get('3'),second={...f,key:'second',source:'Backup',format:'flac'};
  const multi=new Map([['3',[f,second]]]);
  const attempts=[];
  engine.audio=async({file})=>{attempts.push(file.key);if(file===f)throw Error('404');return 'tone';};
  const p=await engine.analyze(3,multi,{files:true});
  assert.equal((await engine.build(p)).changed,1);
  assert.deepEqual(attempts,[f.key,'second']);
  assert.equal(p.rows[0].provider,'Backup');
  p.rows[0].choice='file:second';
  assert.equal(R.selected(p.rows[0]).file,second);
  assert.equal((await engine.build(p)).reused,true);
  assert.equal(attempts.length,2);
});
test('Partial catalog outage still returns other sources. URLs are fixed and file paths validated',async()=>{
  const idx=await Catalog.load(async url=>{
    if(url===Catalog.sources[0].url)return doc();
    if(url===Catalog.sources[8].url)return {tracks:[{id:'3',file:3},{id:'4',file:'../4'}]};
    throw Error();
  });
  assert.equal(idx.failed.length,7);assert.equal(idx.get('3').length,2);assert(!idx.has('4'));
  const urlTemplate='raw.githubusercontent.com/'+Catalog.sources[3].store+'/refs/heads/main/tracks/%%';
  const files=Catalog.parse({sources:[{tracksStorages:[{urlTemplate,tracks:{3:'3.flac',4:'6.mp3',5:'../5.mp3'}}]}]},3);
  assert.equal(files.length,1);assert.equal(files[0].file.format,'flac');
});
test('Truncated playlists retry compact ids, request metadata in chunks, never accept partial results',async()=>{
  const api=new MusicApi(),data=fullList(),paths=[];api.uid='4';
  api.call=async p=>{
    paths.push(p);
    if(p.startsWith('tracks?'))return p.split('=')[1].split(',').map(id=>data[+id-1000]);
    return {kind:3,trackCount:992,tracks:p.includes('richTracks=true')?data.slice(0,206):data.map(t=>({id:t.id}))};
  };
  assert.equal((await api.source(3)).tracks[991].track.title,data[991].title);
  assert.equal(paths.filter(p=>p.startsWith('tracks?')).length,13);
  api.call=async p=>p.endsWith('likes/tracks')?{library:{tracks:data}}:{kind:3,trackCount:992,tracks:[]};
  assert.equal((await api.source(3)).tracks.length,992);
  api.call=async()=>({kind:3,trackCount:992,tracks:data.slice(0,206)});
  await assert.rejects(api.source(3),/только часть/);
});
test('Throttled search waits, tries again and reads the second page',async()=>{
  const paths=[],pauses=[];
  const api=new MusicApi(async(_,{q})=>{
    paths.push(q.path);
    if(paths.length===1)return {status:429,retryAfter:18};
    return {status:200,data:{tracks:{total:2,results:[q.path.includes('page=0')?source:alt]}}};
  },async ms=>pauses.push(ms));
  assert.equal((await api.search(source,true))[1].id,2);
  assert.equal(pauses.filter(ms=>ms===1000).length,18);
  assert.equal(paths.length,3);assert.match(paths[2],/page=1/);
  api.send=async()=>({status:429,retryAfter:360});
  await assert.rejects(api.search(source),e=>e.status===429);
});
test('Unlabelled editions are optional manual choices in extended mode only',()=>{
  const clean=R.row(source,index),plain={...alt,id:76,contentWarning:null};
  assert.equal(R.decide(clean,[plain],index,false).hits.length,0);
  assert.equal(R.decide(clean,[plain],index,false,true).choice,'keep');
  assert.equal(clean.hits.length,1);
  assert.equal(R.decide(clean,[plain,alt],index,false,true).choice,'id:2');
  assert.equal(clean.hits[0].id,2);
  clean.choice='id:76';assert.equal(R.selected(clean).id,'76');
});

test('Auto preference handles one E-to-E or unmarked alternative and can be disabled',()=>{
  const song={...regular,id:8100,title:'Cook This Shit Up',artists:[{name:'Bumble Beezy',id:4616066}],contentWarning:'explicit'};
  const row=R.row(song,new Map()),other={...song,id:44};
  R.decide(row,[other],new Map(),false,false,true);
  assert.equal(row.choice,'id:44');assert(row.suggested);
  assert.equal(R.choose(row,false,false).choice,'keep');
  assert.equal(R.decide(row,[{...other,contentWarning:null}],new Map(),false,false,true).choice,'id:44');
  for(const patch of [{realId:8100},{title:'Cook This Shit Up (Live)'},{artists:[{id:1111,name:'Bumble Beezy'}]},
      {version:'Radio edit'},{contentWarning:'clean'},{durationMs:80000}]){
    assert.equal(R.decide(row,[{...other,...patch}],new Map(),false,false,true).choice,'keep');
  }
  const otherSong=R.row({...song,title:'Другой трек'},new Map());
  R.decide(otherSong,[{...otherSong.track,id:32},{...otherSong.track,id:33}],new Map(),false,false,true);
  assert.equal(otherSong.choice,'keep');
});
test('Two pages of incomplete metadata recover through POST, album and full-info, never by position',async()=>{
  const rows=Array.from({length:100},(_,i)=>({id:i+10,albumId:123}));
  const api=new MusicApi(undefined,async()=>{});api.uid='8';
  const enriched=r=>({...regular,id:r.id,title:'Песня '+r.id});
  const paths=[];
  api.call=async(path,method,body)=>{
    paths.push(path);
    if(path.startsWith('users/'))return {kind:3,trackCount:100,tracks:rows};
    if(path.startsWith('tracks?'))return [];
    if(path==='tracks'){
      assert.equal(method,'POST');
      return body['track-ids'].filter(id=>Number(id)<90).map(id=>enriched({id})).reverse();
    }
    if(path==='albums/123/with-tracks')return {id:123,volumes:[rows.slice(80,99).map(enriched)]};
    if(path==='tracks/109/full-info')return {track:enriched({id:109})};
    throw Error('Unexpected '+path);
  };
  const p=await api.source(3);
  assert.equal(p.recovered,100);
  assert.equal(paths.filter(p=>p==='tracks').length,2);
  assert.equal(paths.filter(p=>p.startsWith('albums/')).length,1);
  assert.deepEqual(p.tracks.map(q=>q.track.title),rows.map(q=>'Песня '+q.id));
});
test('Find alternate editions of a reported song through an album and title aliases',async()=>{
  const api=new MusicApi(undefined,async()=>{}),artist={id:4841426,name:'T-Fest'};
  const song={id:'1234',title:'Хайп',artists:[artist],durationMs:206000,explicit:true};
  const calls=[];
  api.call=async path=>{
    calls.push(path);
    if(path.includes('type=album'))return {albums:{results:[{id:95,title:"Молодость 97'",artists:[artist]}]}};
    if(path.startsWith('search?'))return {tracks:{results:[song]}};
    if(path==='tracks/1234/full-info')return {track:song,alsoInAlbums:[]};
    if(path==='albums/95/with-tracks')return {id:95,volumes:[[{...song,id:2234,title:'Hype'}]]};
    throw Error('Unexpected '+path);
  };
  const hits=await api.search(song);
  assert(calls.some(p=>p.includes('Hype')));
  const row=R.decide(R.row(song,new Map()),hits,new Map(),false,false,true);
  assert.equal(row.choice,'id:2234');
  assert.equal(R.decide(row,[song],new Map(),false,false,true).choice,'keep');
  assert.equal(R.sameSong({...song,artists:[{name:'Другой',id:777}]},{...song,title:'Hype',artists:[{name:'Другой',id:777}]}),false);
});
test('Restore by exact ID from search, preserve incomplete and missing rows honestly',async()=>{
  const t={...regular,id:377,title:'Заголовок',durationMs:0};
  const api=new MusicApi(async()=>({status:200,data:{tracks:{results:[{...t,durationMs:144000}]}}}),async()=>{});
  api.uid='18';api.source=async()=>({tracks:[t,{...t,id:378},{id:379}]});
  const engine=new Engine(api,{getItem:()=>null,setItem:()=>{}});
  const p=await engine.analyze(3,new Map(),opts);
  assert.deepEqual([p.recovered,p.checked,p.partial,p.skipped,p.pending],[1,1,1,1,0]);
  assert.match(p.rows[1].note,/длительность/);assert.match(p.rows[2].note,/название/);
});
test('Queue de-duplicates repeated tracks and permits up to three concurrent reads',async()=>{
  const songs=fullList().slice(0,30);const {engine,api}=setup([...songs,...songs]);
  let busy=0,peak=0,n=0;
  api.search=async()=>{n++;peak=Math.max(peak,++busy);await new Promise(setImmediate);busy--;return [];};
  const p=await engine.analyze(3,index,opts);
  assert.deepEqual([p.checked,n,peak],[60,30,3]);
});
test('Exact IDs can use known timings but different songs cannot use the exception',()=>{
  const base={old:{id:'111857721'},track:{title:'Скажи мне кто ты',artists:[{id:8548866}],durationMs:132160}};
  const file={source:'YMC',ref:base.old.id};
  assert(R.fits(base,file,114059));assert(R.fits(base,{...file,source:'FkCensorData'},118378));
  assert(!R.fits(base,file,111000));assert(!R.fits(base,{...file,ref:'3'},114059));
  assert(!R.fits({...base,track:{...base.track,title:'Другая'}},file,114059));
});
test('MP4 parser rejects invalid data and video disguised as audio',()=>{
  const codec=require('../app/audio');
  assert.throws(()=>codec.mp4Rate(new Uint8Array(257)));
  assert.equal(codec.type(new Uint8Array([0,0,0,20,102,116,121,112])),'mp4');
  assert.equal(codec.type(new Uint8Array([60,104,116,109,108,62])),'');
  assert.equal(codec.type(new Uint8Array([255,241])),'aac');
  const box=(name,raw)=>{const h=Buffer.alloc(8);h.writeUInt32BE(raw.length+8);h.write(name,4);return Buffer.concat([h,raw]);};
  const stream=Buffer.alloc(28);stream.writeUInt16BE(44100,24);
  const good=box('moov',box('mp4a',stream));
  assert.equal(codec.mp4Rate(good),44100);
  assert.throws(()=>codec.mp4Rate(Buffer.concat([good,box('hdlr',Buffer.from('00000000vide'))])));
});
