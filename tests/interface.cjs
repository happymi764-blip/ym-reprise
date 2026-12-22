const {chromium}=require('playwright');
const path=require('path'),os=require('os'),cp=require('child_process');
process.chdir(path.resolve(__dirname,'..'));
const tmp=fsTemp();
function fsTemp(){return require('fs').mkdtempSync(path.join(os.tmpdir(),'reprise-'));}
cp.execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=500:duration=2','-codec:a','libmp3lame','-q:a','3',path.join(tmp,'tone.mp3')]);
const fs=require('fs'),assert=require('assert/strict');
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.REPRISE_CHROMIUM || undefined});
  try {
    const page=await browser.newPage({viewport:{width:1090,height:760}});
    const errs=[],calls=[];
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
    let logged=false,folder;
    page.on('pageerror',e=>errs.push(e.message));
    page.on('console',msg=>{if(msg.type()==='error')console.log(msg.text());});
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.hostname==='app.reprise.invalid')return route.fulfill({path:'./app'+url.pathname});
      if(url.hostname==='raw.githubusercontent.com'){
        const headers={'access-control-allow-origin':'*'};
        if(url.pathname.endsWith('.json'))return route.fulfill({headers,json:{sources:[{tracksStorages:[{
          urlTemplate:'raw.githubusercontent.com/fcensor-data/FkCensorData_01/refs/heads/main/tracks/%%',trackIds:[25168291]}]}]}});
        if(url.pathname.endsWith('25168291'))return route.fulfill({headers,path:path.join(tmp,'tone.mp3')});
      }
      return route.abort();
    });
    await page.exposeFunction('mock',async({op,q,id,base64})=>{
      const result=data=>({id,reply:{status:200,data}});
      if(op==='login'||op==='open')return {id};
      if(op==='upload'){
        assert.equal(base64,fs.readFileSync(path.join(tmp,'tone.mp3')).toString('base64'));folder.tracks.push({id:key});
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
      if(p==='/search')return result({tracks:{results:Object.entries(versions).find(([key])=>url.searchParams.get('text').includes(key))?.[1]||[]}});
      if(p==='/loader/upload-url'){folder=playlists[url.searchParams.get('playlist-id').split(':')[1]];return result({'ugc-track-id':key,'post-target':'https://music-loader.music.yandex.ru/upload-target/demo'});}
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
    logged=true;
    await page.evaluate(()=>window.reply({event:'return'}));
    await page.waitForFunction(()=>!document.querySelector('#build').disabled);
    assert.equal(await page.textContent('#selected'),'1');
    await page.screenshot({path:path.join(tmp,'scan.png')});
    await page.check('#files');await page.click('#scan');
    await page.waitForFunction(()=>document.querySelector('#selected').textContent==='2'&&!document.querySelector('#build').disabled);
    await page.click('#build');
    await page.waitForSelector('#open');
    assert.deepEqual(playlists[1002].tracks.map(t=>t.id),['8',key,'4','6']);
    await page.screenshot({path:path.join(tmp,'done.png')});
    await page.check('#auto');
    await page.reload();
    await page.waitForSelector('#open');
    assert.equal(calls.filter(p=>p.endsWith('/create')).length,2);
    assert.match(await page.textContent('#message'),/уже актуальна/);
    assert.equal(playlists[3].revision,1);
    assert.deepEqual(errs,[]);
    console.log('UI passed. Requests:',calls.length,'playlist ids:',Object.keys(playlists));
  }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
