const {chromium}=require('playwright');
const path=require('path'),os=require('os'),cp=require('child_process');
process.chdir(path.resolve(__dirname,'..'));
const tmp=fsTemp();
function fsTemp(){return require('fs').mkdtempSync(path.join(os.tmpdir(),'reprise-'));}
cp.execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=500:duration=2','-codec:a','libmp3lame','-q:a','3',path.join(tmp,'tone.mp3')]);
cp.execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=500:duration=2','-codec:a','flac',path.join(tmp,'tone.flac')]);
const Catalog=require('../app/catalog');
const fs=require('fs'),assert=require('assert/strict');
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.REPRISE_CHROMIUM || undefined});
  try {
    const page=await browser.newPage({viewport:{width:1090,height:760}});
    const errs=[],calls=[],reports=[];
    let cancelSave=false,holdSearch,loseExtra=false;
    const exportLog=async()=>{
      await page.click('#saveLog');
      await page.waitForFunction(()=>!document.querySelector('#saveLog').disabled);
      return reports.at(-1);
    };
    const uid='654';
    const user={uid,displayName:'Слушатель'};
    const track=(id,title,artist,other={})=>({id,title,artists:[{id:33,name:artist}],durationMs:2000,albums:[{id:115,title:'Новая запись'}],...other});
    const item=(t)=>({id:t.id,track:t,albumId:115});
    const src=[item(track(3,'Город в окне (Clean)','Лунный свет')),item(track(25168291,'Письма','Станция 08')),
      item(track(4,'Тишина (Radio Edit)','Контур')),item(track(6,'Синий','Дворы'))];
    const versions={'Город в окне':[track(8,'Город в окне','Лунный свет',{contentWarning:'explicit'})],
      'Тишина':[track(18,'Тишина','Контур',{explicit:true}),track(19,'Тишина','Контур',{explicit:true})]};
    const playlists={3:{kind:3,owner:user,title:'Мне нравится',revision:1,tracks:src}};
    const key='00000000-1111-2222-3333-444444444444';
    let throttle=false,logged=false,folder,payload=Buffer.alloc(0);
    page.on('pageerror',e=>errs.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')console.log(msg.text());});
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.hostname==='app.reprise.invalid')return route.fulfill({path:'./app'+url.pathname});
      if(url.hostname==='raw.githubusercontent.com'){
        const headers={'access-control-allow-origin':'*'};
        if(url.pathname.endsWith('.json')){
          const n=Catalog.sources.findIndex(s=>s.url===url.href);
          assert(n>=0);
          const spec=Catalog.sources[n];
          if(n===8)return route.fulfill({headers,json:{tracks:[{id:25168291,file:25168291}]}});
          const urlTemplate='raw.githubusercontent.com/'+spec.store+(n?'':'_01')+'/refs/heads/main/tracks/%%'+(n===5?'.mp3':'');
          return route.fulfill({headers,json:{sources:[{tracksStorages:[{urlTemplate,trackIds:[25168291]}]}]}});
        }
        if(url.pathname.endsWith('25168291'))return route.fulfill({headers,path:path.join(tmp,'tone.mp3')});
      }
      return route.abort();
    });
    await page.exposeFunction('mock',async({op,q,id,base64,offset,length,report})=>{
      if(op==='saveLog'){
        reports.push(JSON.parse(report));
        return {id,saved:!cancelSave};
      }
      const result=data=>({id,reply:{status:200,data}});
      if(op==='login'||op==='open')return {id};
      if(op==='discard'){payload=Buffer.alloc(0);return {id};}
      if(op==='part'){
        assert.equal(payload.length,offset);
        const part=Buffer.from(base64,'base64');assert(part.length<=1048576);
        payload=Buffer.concat([payload,part]);return {id};
      }
      if(op==='upload'){
        assert.equal(payload.length,length);
        assert.deepEqual(payload,fs.readFileSync(path.join(tmp,'tone.mp3')));
        payload=Buffer.alloc(0);folder.tracks.push({id:key});
        return {id};
      }
      calls.push(q.path);
      const url=new URL('https://api.music.yandex.ru/'+q.path),p=url.pathname,parts=p.split('/');
      if(!logged)return {id,reply:{status:401}};
      if(p==='/account/status')return result({account:user});
      if(p.endsWith('/list'))return result(Object.values(playlists));
      if(p.endsWith('/create')){
        const kind=1000+Object.keys(playlists).length;
        return result(playlists[kind]={kind,owner:user,visibility:q.body.visibility,playlistUuid:key,title:q.body.title,revision:1,tracks:[]});
      }
      if(p.endsWith('/change-relative')){
        const list=playlists[parts[4]],diff=JSON.parse(q.body.diff)[0];assert.equal(diff.op,'insert');assert.notEqual(parts[4],'3');
        list.tracks.splice(diff.at,0,...diff.tracks);list.revision++;return result(list);
      }
      if(p.startsWith('/users/'))return result(playlists[parts[4]]);
      if(p==='/search'&&holdSearch)await holdSearch;
      if(p==='/search' && throttle && url.searchParams.get('text').includes('Письма')){
        throttle=false;return {id,reply:{status:429,retryAfter:200}};
      }
      if(p==='/search' && loseExtra && url.searchParams.get('text').includes('Синий') &&
        url.searchParams.get('text').endsWith('explicit')){
        loseExtra=false;return {id,reply:{status:0,failure:'fetch'}};
      }
      if(p==='/search')return result({tracks:{results:Object.entries(versions).find(([key])=>url.searchParams.get('text').includes(key))?.[1]||[]}});
      if(p==='/loader/upload-url'){folder=playlists[url.searchParams.get('playlist-id').split(':')[1]];return result({'ugc-track-id':key,'post-target':'https://music-loader.music.yandex.ru/upload-target/demo'});}
      if(p==='/tracks/3/full-info')return result({track:src[0].track});
      if(p==='/albums/115/with-tracks')return result({id:115,volumes:[[]]});
      if(p==='/tracks')return result([{id:key,available:true,durationMs:2000}]);
      if(p.startsWith('/ugc/'))return result({});
      throw Error('Unexpected route '+p);
    });
    await page.addInitScript(()=>{
      window.chrome=window.chrome||{};
      window.chrome.webview=new EventTarget();
      window.reply=data=>window.chrome.webview.dispatchEvent(new MessageEvent('message',{data}));
      window.chrome.webview.postMessage=obj=>window.mock(obj).then(window.reply);
      window.addEventListener('load',()=>window.reply({event:'loaded'}));
    });
    await page.goto('https://app.reprise.invalid/index.html');
    page.setDefaultTimeout(8000);
    await page.waitForFunction(()=>document.querySelector('#message').textContent.includes('нужен вход'));
    await page.screenshot({path:path.join(tmp,'start.png')});
    cancelSave=true;
    assert.equal((await exportLog()).requests.auth.statuses[401],1);
    assert.match(await page.textContent('#notice'),/отменено/);
    cancelSave=false;
    const flac=fs.readFileSync(path.join(tmp,'tone.flac')).toString('base64');
    const checks=await page.evaluate(async raw=>{
      const blob=new Blob([Uint8Array.from(atob(raw),v=>v.charCodeAt(0))]);
      const test=async(format,ms)=>{
        try{await checkAudio(blob,{old:{id:'1'},track:{durationMs:ms},file:{ref:'1',format}});return true;}
        catch{return false;}
      };
      return [await test('flac',2000),await test('mp3',2000),await test('flac',30000)];
    },flac);
    assert.deepEqual(checks,[true,false,false]);
    for(const variant of ['flat','fragmented']){
      const filename=path.join(tmp,variant+'.m4a');
      const args=variant==='fragmented'?['-movflags','dash+default_base_moof','-frag_duration','500000']:['-movflags','faststart'];
      cp.execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=400:duration=2','-ac','2','-c:a','aac',...args,filename]);
      const decoded=await page.evaluate(async raw=>{
        const blob=new Blob([Uint8Array.from(atob(raw),v=>v.charCodeAt(0))]);
        const r={old:{id:'1'},track:{artist:'Singer',title:'Song',durationMs:2000},file:{ref:'1',format:'auto'}};
        const verified=await checkAudio(blob,r);
        const audio=await new OfflineAudioContext(2,1,44100).decodeAudioData(await verified.arrayBuffer());
        let name;
        const transport=new MusicApi(async(op,m)=>{
          if(op==='music')return {status:200,data:{'ugc-track-id':'44444444-1111-2222-3333-444444444444','post-target':'https://music-loader.music.yandex.ru/upload-target/demo'}};
          if(op==='upload')name=m.name;
        });
        transport.uid='44';await transport.upload('1001',r,verified);
        return [verified.type,Math.round(audio.duration),audio.numberOfChannels,name,Math.max(...audio.getChannelData(0).slice(800,3800))>0.01];
      },fs.readFileSync(filename).toString('base64'));
      assert.deepEqual(decoded,['audio/flac',2,2,'Singer - Song.flac',true]);
    }
    logged=true;
    await page.evaluate(()=>window.reply({event:'return'}));
    await page.waitForFunction(()=>!document.querySelector('#build').disabled);
    assert.equal(await page.textContent('#selected'),'1');
    await page.screenshot({path:path.join(tmp,'scan.png')});
    assert.equal(await page.textContent('#total'),'4 / 4');
    assert.match(await page.textContent('#sub'),/9 из 9/);
    assert.equal(await page.locator('.row').count(),4);
    await page.selectOption('#filter','unmatched');assert.equal(await page.locator('.row').count(),1);
    await page.selectOption('#filter','all');
    assert.equal(calls.filter(p=>p.startsWith('search?')).length,4);
    const startReport=await exportLog();
    assert.equal(startReport.scan.checked,4);
    assert.equal(Object.keys(startReport.catalogs).length,9);
    assert.equal(startReport.search.queries,4);
    assert.equal(startReport.rows.reasons.filesDisabled,1);
    assert.equal(startReport.rows.reasons.ambiguous,1);
    assert.equal(startReport.rows.reasons.noMatch,1);
    await page.locator('.mark').first().click();
    assert.equal(await page.isChecked('#includeIds'),false);
    await page.click('#confirmMark');
    await page.selectOption('#filter','marked');
    assert.equal(await page.locator('.row').count(),1);
    const anon=await exportLog();
    assert.equal(anon.marked[0].problem,'censored');
    assert.equal('originalId' in anon.marked[0],false);
    assert.equal('editionId' in anon.marked[0],false);
    await page.click('.mark');
    await page.check('#includeIds');
    await page.selectOption('#problem','wrong');
    await page.click('#confirmMark');
    const shared=await exportLog();
    assert.equal(shared.marked[0].originalId,'3');
    assert.equal(shared.marked[0].editionId,'8');
    assert.equal(shared.marked[0].problem,'wrong');
    await page.click('.mark');
    await page.click('#unmark');
    assert.equal((await exportLog()).marked.length,0);
    await page.selectOption('#filter','all');
    await page.check('#files');
    assert.equal(await page.textContent('#selected'),'2');
    await page.click('#scan');
    await page.waitForFunction(()=>document.querySelector('#selected').textContent==='2'&&!document.querySelector('#build').disabled);
    assert.equal(calls.filter(p=>p.startsWith('search?')).length,4);
    assert.match(await page.textContent('#sub'),/Из кэша 4/);
    await page.click('#build');
    await page.waitForSelector('#open');
    assert.deepEqual(playlists[1002].tracks.map(t=>t.id),['8',key,'4','6']);
    await page.screenshot({path:path.join(tmp,'done.png')});
    if(process.env.REPRISE_SCREENSHOT)fs.copyFileSync(path.join(tmp,'done.png'),process.env.REPRISE_SCREENSHOT);
    const saved=await exportLog();
    assert.equal(saved.build.changed,2);
    assert.equal(saved.audio.FkCensorData.read.formats.mp3,1);
    assert.equal(saved.audio.FkCensorData.upload.count,1);
    assert.equal(saved.scan.cached,4);
    assert.equal(saved.previous.checked,4);
    assert.equal(saved.state,'ok');
    await page.check('#auto');
    await page.reload();
    await page.waitForSelector('#open');
    assert.equal(calls.filter(p=>p.endsWith('/create')).length,2);
    assert.match(await page.textContent('#message'),/уже актуальна/);
    assert.equal(playlists[3].revision,1);
    const afterReload=await exportLog();
    assert.equal(afterReload.previous.changed,2);
    assert.equal(afterReload.audio.FkCensorData.reused.count,1);
    throttle=true;
    await page.click('#fresh');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled && document.querySelector('#scan').textContent.includes('Продолжить'));
    assert.equal(await page.textContent('#total'),'1 / 4');
    const partial=await exportLog();
    assert.equal(partial.state,'partial');
    assert.equal(partial.rateLimits,1);
    assert.equal(partial.requests.search.statuses[429],1);
    assert.equal(partial.scan.pending+partial.scan.failures,3);
    await page.selectOption('#filter','failed');
    assert.equal(await page.locator('.row').count(),1);
    await page.selectOption('#filter','issues');
    assert.equal(await page.locator('.row').count(),3);
    await page.click('#scan');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled && document.querySelector('#total').textContent==='4 / 4');
    assert.match(await page.textContent('#sub'),/Сохранено с прошлого прохода 1/);
    const resumed=await exportLog();
    assert.equal(resumed.scan.retained,1);
    assert.equal(resumed.requests.search.count,3);
    assert.equal(calls.filter(p=>p.endsWith('/create')).length,2);
    const summary=await page.evaluate(async()=>{
      const chunks=[];
      const api=new MusicApi(async(op,m)=>{
        if(op==='music')return {status:200,data:{'ugc-track-id':'44444444-1111-2222-3333-444444444444','post-target':'https://music-loader.music.yandex.ru/upload-target/demo'}};
        if(op==='part')chunks.push([m.offset,atob(m.base64).length]);
        if(op==='upload')chunks.push([m.name,m.length]);
      });
      api.uid='44';
      await api.upload('1234',{track:{artist:'A',title:'B'},file:{format:'flac'}},new Blob([new Uint8Array(2097252)]));
      return chunks;
    });
    assert.deepEqual(summary,[[0,1048576],[1048576,1048576],[2097152,100],['A - B.flac',2097252]]);
    await page.selectOption('#filter','all');
    const picker=page.waitForEvent('filechooser');
    await page.locator('.row select').last().selectOption('pick');
    await (await picker).setFiles(path.join(tmp,'tone.mp3'));
    await page.waitForFunction(()=>document.querySelector('.row:last-child select')?.value==='local');
    assert.equal(await page.isChecked('#auto'),false);
    const withFile=await exportLog();
    assert.equal(withFile.previous.rateLimits,1);
    assert.equal(withFile.rows.choices.local,1);
    let release;
    holdSearch=new Promise(resolve=>{release=resolve;});
    await page.click('#fresh');
    await page.waitForFunction(()=>document.querySelector('#stop').hidden===false &&
      document.querySelector('#total').textContent==='0 / 4');
    const live=await exportLog();
    assert.equal(live.state,'running');
    assert.equal(live.phase,'search');
    assert.equal(live.scan.pending,4);
    await page.click('#stop');
    release();
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled);
    assert.equal((await exportLog()).state,'stopped');
    // A release with an unknown duration can be reviewed, never silently selected.
    src[0].track.durationMs=0;
    await page.uncheck('#index');
    await page.click('#scan');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled && document.querySelector('#total').textContent==='3 / 4');
    assert.equal(await page.textContent('#selected'),'0');
    await page.selectOption('#filter','untimed');
    assert.equal(await page.locator('.row').count(),1);
    await page.selectOption('#filter','review');
    assert.equal(await page.locator('.row').count(),1);
    assert.equal(await page.locator('.row select').evaluate(el=>el.value),'keep');
    assert.match(await page.textContent('.row select'),/0:02/);
    const manual=await exportLog();
    assert.equal(manual.rows.reviewOnly,1);
    assert.equal(manual.rows.missing.duration,1);
    assert.equal(manual.scan.partial,1);
    await page.locator('.row select').selectOption('id:8');
    assert.equal(await page.textContent('#selected'),'1');
    assert.equal(await page.isEnabled('#build'),true);
    await page.click('#scan');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled && document.querySelector('#total').textContent==='3 / 4');
    const repeat=await exportLog();
    assert.equal(repeat.scan.partialCached,1);
    assert.equal(repeat.requests.detail,undefined);
    assert.equal(repeat.requests.search,undefined);
    assert.equal(repeat.rows.choices.keep,4);
    holdSearch=new Promise(resolve=>{release=resolve;});
    await page.click('#fresh');
    await page.waitForFunction(()=>document.querySelector('#stop').hidden===false &&
      document.querySelector('#total').textContent==='0 / 4');
    await page.click('#quick');
    release();
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled);
    const quick=await exportLog();
    assert.equal(quick.scan.quick,true);
    assert(quick.scan.pending>0);
    assert.equal(quick.scan.failures,0);
    assert.match(await page.textContent('#message'),/Продолжить проверку/);
    await page.setViewportSize({width:820,height:610});
    await page.check('#deep');
    await page.click('#quick');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled);
    const fast=await exportLog();
    assert.equal(fast.settings.quick,true);
    assert.equal(fast.requests.search,undefined);
    assert.equal(fast.requests.detail,undefined);
    assert.equal(fast.scan.pending,4);
    loseExtra=true;
    await page.click('#scan');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled);
    assert.equal((await exportLog()).scan.pending,0);
    assert.equal((await exportLog()).scan.refinable,1);
    assert.equal(await page.isVisible('#refine'),true);
    await page.selectOption('#filter','limited');
    assert.equal(await page.locator('.row').count(),1);
    await page.click('#refine');
    await page.waitForFunction(()=>!document.querySelector('#scan').disabled);
    const refined=await exportLog();
    assert.equal(refined.scan.refined,1);
    assert.equal(refined.scan.retained,3);
    assert.equal(refined.requests.search.count,1);
    assert.equal(refined.settings.refine,true);
    assert.equal(refined.search.primaryRequests,undefined);
    assert.equal(refined.search.supplementalRequests,1);
    assert.equal(await page.isVisible('#refine'),false);
    assert.equal(await page.locator('.row').count(),4);
    for(const log of reports){
      assert.doesNotMatch(JSON.stringify(log),/25168291|Город|Слушатель|Контур|Письма|00000000-|tone.mp3|Станция|https?:|Мне нравится|users\//);
    }
    assert.deepEqual(errs,[]);
    console.log('UI passed. Requests:',calls.length,'playlist ids:',Object.keys(playlists));
  }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
