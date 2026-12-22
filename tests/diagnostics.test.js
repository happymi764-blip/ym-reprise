'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const DiagnosticLog=require('../app/diagnostics');
const {MusicApi}=require('../app/api');
const Catalog=require('../app/catalog');
const core=require('../app/core');
const uid='6789012345',secret='SECRET_SHOULD_NEVER_LEAVE_THIS_MACHINE';
const uuid='a7d73b80-b670-401e-8406-6aba21170d8a';
const row=(id='987654321')=>core.row({id,track:{id,title:secret,artists:[{name:secret}],durationMs:123456}},new Map());
const store=()=>{const map=new Map();return {setItem:(k,v)=>map.set(k,v),getItem:k=>map.get(k)};};
const hidden=doc=>assert.doesNotMatch(JSON.stringify(doc),new RegExp([uid,secret,uuid,'987654321','123456789','https?://','C:\\\\'].join('|')));

test('Report omits account, paths, API data, untrusted errors, track IDs and titles',()=>{
  const d=new DiagnosticLog();
  d.reset('search',{deep:true,files:false,uid,prefer:secret,automatic:true});
  d.http('users/'+uid+'/playlists/123456789',200,12);
  d.http('search?text='+secret,429,30);
  d.http('loader/upload-url?uid='+uid+'&path='+secret,401,700);
  d.http('ugc/tracks/'+uuid+'/change',204,100);
  d.http(secret,secret,secret);
  d.error({name:secret,status:secret,message:'C:\\'+secret,stack:secret},secret,secret);
  d.file(secret,secret,300,secret,Error('https://'+secret));
  const r=row();
  r.files=[{source:secret,url:secret,ref:'987654321'}];r.provider=secret;
  r.choice='id:123456789';r.feedback={problem:secret,ids:secret};
  r.note=secret;r.local={name:secret};
  const log=d.report({name:secret,src:uid,rows:[r],index:{secret},checked:secret},{pl:{title:secret},changed:secret});
  assert.equal(log.requests.playlist.count,1);
  assert.equal(log.requests.tags.count,1);
  assert.equal(log.requests.search.statuses[429],1);
  assert.equal(log.marked[0].problem,'other');
  assert.equal(log.build.changed,0);
  hidden(log);
});

test('Only opted-in catalog IDs on the marked row can enter a report',()=>{
  const d=new DiagnosticLog(),a=row(),b=row(uuid),c=row('987654322');
  a.choice='id:123456789';a.feedback={ids:true,problem:'wrong'};
  b.choice='local';b.feedback={ids:true,problem:'playback'};
  c.choice='file';c.feedback={ids:false,problem:'missing'};
  const p={rows:[a,b,c]},m=d.report(p).marked;
  assert.deepEqual(m.map(item=>item.originalId),['987654321',undefined,undefined]);
  assert.deepEqual(m.map(item=>item.editionId),['123456789',undefined,undefined]);
  a.choice='file';a.fallbackId='88888888';a.fileError=true;
  assert.equal(d.report(p).marked[0].editionId,'88888888');
  a.feedback.ids=false;hidden(d.report(p));
  a.feedback.ids=true;a.fallbackId=uuid;
  assert.equal(d.report(p).marked[0].editionId,undefined);
});

test('A restart and another account never inherit private per-track marks',()=>{
  const storage=store(),d=new DiagnosticLog();
  d.attach(storage,uid);d.reset('search');
  const r=row();r.feedback={problem:'censored',ids:true};
  d.http('search?text='+secret,429,3);
  d.checkpoint({read:992,checked:206,rows:[r]},null,true);
  const key='rp1.'+uid+'.diagnostic.1';
  const saved=JSON.parse(storage.getItem(key));hidden(saved);
  storage.setItem(key,JSON.stringify({...saved,extra:secret,phase:secret,lastHttp:secret,errors:secret}));
  const after=new DiagnosticLog();after.attach(storage,uid);after.reset('authorize');
  const report=after.report();
  assert.equal(report.previous.checked,206);
  assert.equal(report.previous.state,'running');
  assert.equal(report.previous.rateLimits,1);
  assert.equal(report.previous.phase,'other');
  assert.deepEqual(report.marked,[]);hidden(report);
  after.attach(storage,'2');assert.equal(after.report().previous,null);
  storage.setItem(key,'{oops');
  after.attach(storage,uid);assert.equal(after.report().previous,null);
  after.attach({getItem(){throw Error('disabled');},setItem(){throw Error('disabled');}},uid);
  assert.doesNotThrow(()=>after.checkpoint(null,null,true));
});

test('Failure history is bounded, with full aggregate totals even on long scans',()=>{
  const d=new DiagnosticLog();d.reset('metadata');d.stage('search');
  for(let i=0;i<10000;i++)d.http('search?text='+secret,429,10);
  d.search(0,0);d.search(5,0);d.search(4,2);
  d.file('YMC','read',30,'mp4',Error('Не совпала длительность файла.'));
  d.file('С компьютера','read',120,'unknown',Error('Формат источника не распознан.'));
  d.stop('partial');
  const report=d.report();
  assert.equal(report.recent.length,80);assert.equal(report.requests.search.totalMs,100000);
  assert.equal(report.rateLimits,10000);
  assert.deepEqual(report.search,{queries:3,empty:1,filtered:1,returned:9,matched:2});
  assert.equal(report.audio.YMC.read.errors.duration,1);
  assert.equal(report.audio.local.read.errors.format,1);
  assert(JSON.stringify(report).length<20000);hidden(report);
});

test('Retry, per-route elapsed time, and failed manifests are counted without response bodies',async()=>{
  let attempt=0;
  const api=new MusicApi(async()=>({status:++attempt===1?503:200,data:secret}),async()=>{});
  api.diag=new DiagnosticLog();
  assert.equal(await api.call('tracks?track-ids=987654321'),secret);
  await Catalog.load(async()=>{throw new SyntaxError(secret);},api.diag);
  const report=api.diag.report();
  assert.equal(report.retries,1);
  assert.deepEqual(report.requests.tracks.statuses,{200:1,503:1});
  assert.equal(Object.keys(report.catalogs).length,Catalog.sources.length);
  assert.equal(report.catalogs.YMC.status,'syntax');hidden(report);
});

test('Counts keep reasons, missing fields and user uploads separately',()=>{
  const d=new DiagnosticLog();d.reset('search',{files:false,prefer:true});
  const rows=[row(),row('2'),row('3'),row('4'),row(uuid),row('6')];
  for(const r of rows)r.state='checked';
  rows[0].files=[{source:'YMC'}];
  rows[1].hits=[{},{}];
  rows[2].state='partial';rows[2].track.durationMs=0;
  rows[3].manual=true;
  rows[4].state='skipped';
  rows[5].state='error';
  const result=d.report({rows}).rows;
  assert.deepEqual(result.reasons,{filesDisabled:1,ambiguous:1,partial:1,manual:1,skipped:1,error:1});
  assert.equal(result.missing.duration,1);assert.equal(result.personal,1);
});
