'use strict';
const $=key=>document.getElementById(key);
let api,engine,plan,done,account=false,busy=false,page=0,initialized=false,warning='';
const options=()=>({index:$('index').checked,files:$('files').checked,deep:$('deep').checked});
const config=()=>({kind:$('src').value,...options()});
const initialNote=$('note').textContent;
function info(txt,style='',p) {
  $('status').className='status '+style;
  $('message').textContent=txt;
  const meter=$('meter');meter.hidden=p===undefined;
  if(typeof p==='number')meter.value=p;else meter.removeAttribute('value');
}
function progress(text,n,total){info(text+(total>1?'  ·  '+n+' / '+total:''),'',total>1?n/total:null);}
function error(e){info(e.message||'Не удалось завершить операцию.','bad');}
function refresh() {
  const found=done?.changed??(plan?.rows.filter(r=>r.choice!=='keep').length||0);
  $('selected').textContent=found;
  $('login').disabled=busy;
  $('signin').disabled=busy;
  $('src').disabled=!account||busy;
  for(const field of ['index','files','deep']) $(field).disabled=busy||field==='files'&&!$('index').checked;
  $('scan').disabled=busy||!account;
  $('build').disabled=busy||!found;
  $('build').hidden=busy||!!done;
  $('stop').hidden=!busy||!account;
  $('open').hidden=!done?.pl?.playlistUuid;
  $('auto').disabled=busy || (!done || !!done.problems || !!warning || !!plan?.failures) && !$('auto').checked;
  $('autoHelp').textContent=$('auto').checked?'При открытии Reprise создаст копию, если результат изменился. Используются автоматические совпадения.':
    done?'При открытии будут применяться автоматические совпадения для этого источника.':'Станет доступно после первой сборки. Работает с выбранным плейлистом.';
  document.querySelectorAll('.row select').forEach(x=>x.disabled=busy);
}
function clearView() {
  plan=null;done=null;page=0;warning='';
  $('results').hidden=$('stats').hidden=true;
  $('intro').hidden=false;
  $('rows').replaceChildren();
  $('find').value='';$('filter').value='hits';
  $('kicker').textContent='ЛИЧНАЯ КОЛЛЕКЦИЯ';
  $('title').textContent='Другие версии треков';
  $('sub').textContent='Собери приватную копию плейлиста. Исходный порядок и лайки сохранятся.';
  $('note').textContent=initialNote;
  $('signin').textContent=account?'Проверить плейлист':'Открыть Яндекс Музыку';
}
function opt(value,label) {return new Option(label,value);}
function el(tag,txt,cls) {
  const n=document.createElement(tag);
  if(txt)n.textContent=txt;
  if(cls)n.className=cls;
  return n;
}
function renderRows() {
  if(!plan)return;
  const term=$('find').value.toLowerCase().trim(), filter=$('filter').value;
  const rows=plan.rows.filter(r=> (filter==='all'||(filter==='used'?r.choice!=='keep':r.flagged||r.hits.length||r.failed))
    && (!term||[r.track.title,R.artist(r.track),r.old.id].join(' ').toLowerCase().includes(term)));
  const last=Math.max(0,Math.ceil(rows.length/50)-1);
  page=Math.min(page,last);$('pager').hidden=!last;
  $('page').textContent=(page+1)+' из '+(last+1);
  $('prev').disabled=page===0;$('next').disabled=page===last;
  const container=$('rows');container.replaceChildren();
  if(!rows.length)container.append(el('p','Здесь пока нет треков. Выбери «Все треки» или измени условия поиска.','empty'));
  for(const r of rows.slice(page*50,page*50+50)){
    const line=el('div','','row'), left=el('div'),t=r.track;
    const title=el('div',t.title||'Трек '+r.old.id,'track');
    title.title=title.textContent;
    const desc=el('small',[R.artist(t),t.version].filter(Boolean).join(' · '));
    desc.title=desc.textContent;
    left.append(title,desc);
    const why=r.note || (r.hits.length>1?'Несколько изданий. Проверь выбор.':
      r.file&&!options().files?'Есть файл в базе. Загрузка отключена.':
      r.file?'Совпадение по ID в базе сообщества':
      r.hits.length?'Совпали артисты, название и длительность':r.flagged?'Подходящей версии нет':'');
    if(why)left.append(el('small',why,'why'));
    const menu=el('select');menu.setAttribute('aria-label','Версия трека '+title.textContent);
    menu.add(opt('keep','Оставить как есть'));
    for(const h of r.hits)menu.add(opt('id:'+h.id,'E · '+(h.albums?.[0]?.title||h.title)+' · '+h.id));
    if(r.file && options().files)menu.add(opt('file','MP3 из базы'));
    menu.value=r.choice;
    menu.title=menu.selectedOptions[0]?.text||'';
    menu.disabled=busy;
    menu.className=r.choice!=='keep'?'chosen':'';
    menu.onchange=()=>{
      r.choice=menu.value;done=null;menu.className=r.choice!=='keep'?'chosen':'';
      menu.title=menu.selectedOptions[0]?.text||'';
      if($('auto').checked)disableAuto();
      info('Ручной выбор действует для этой сборки.');
      if($('filter').value==='used')renderRows();
      refresh();
    };
    line.append(left,menu);container.append(line);
  }
}
function summary() {
  $('intro').hidden=true;
  $('results').hidden=$('stats').hidden=false;
  $('title').textContent=plan.name;
  $('kicker').textContent='ПРОВЕРКА ВЕРСИЙ';
  $('total').textContent=plan.rows.length;
  $('flagged').textContent=plan.rows.filter(r=>r.flagged||r.hits.length).length;
  $('sub').textContent='Остальные треки перейдут в копию без изменений.';
  $('note').textContent=initialNote;
  renderRows();refresh();
}
function disableAuto(){
  $('auto').checked=false;
  if(account)engine.put('auto',null);
}
function changed() {
  if(!$('index').checked)$('files').checked=false;
  disableAuto();clearView();
  if(account) {
    engine.put('last',config());
    info('Настройки изменены. Проверь плейлист ещё раз.');
  }
  refresh();
}
async function scan(auto=false) {
  if(busy||!account)return;
  busy=true;api.stopped=false;
  clearView();refresh();
  try {
    engine.put('last',config());
    await api.auth();
    let index=new Map();
    if(options().index){
      progress('Загружаю список ID с GitHub',0,1);
      try {index=await loadIndex();}
      catch {
        warning='Список GitHub недоступен. Выполнен только поиск в Яндексе. ';
        if(auto)throw Error('Автосборка приостановлена. Список GitHub не загрузился.');
      }
    }
    plan=await engine.analyze($('src').value,index,options());
    summary();
    const found=plan.rows.filter(r=>r.choice!=='keep').length;
    const label=found?'Проверь выбор и нажми «Собрать копию».':
      plan.rows.some(r=>r.file)&&!options().files?'Есть совпадения по ID. Для этих файлов нужна настройка «Аудио из базы».':
      'Однозначных замен нет. Проверь варианты в списке'+(!options().deep?' или включи расширенный поиск.':'.');
    info(warning+(plan.failures?'Часть запросов не удалась. ':'')+label,warning||plan.failures?'bad':found?'good':'');
    if(auto&&found&&!plan.failures) await save();
  }catch(e){error(e);}
  finally{busy=false;refresh();}
}
async function save() {
  const result=await engine.build(plan);
  done=result;renderRows();
  $('kicker').textContent='ПРИВАТНЫЙ ПЛЕЙЛИСТ';
  $('title').textContent=result.pl.title;
  $('sub').textContent='На телефоне открой «Коллекция» → «Плейлисты» под тем же Яндекс ID.';
  $('note').textContent='Порядок и количество треков сверены с Яндексом. Прослушай новые версии, чтобы проверить звук.';
  $('selected').textContent=result.changed;
  info((result.reused?'Копия уже актуальна. ':'Копия готова. ')+'Заменено '+result.changed+' из '+plan.rows.length+'.'+
    (result.problems?' Файлов без замены — '+result.problems+'. Причины в списке.':''),result.problems?'bad':'good');
  if(result.problems)disableAuto();
}
async function build() {
  if(busy||!plan)return;
  busy=true;api.stopped=false;refresh();progress('Сверяю аккаунт',0,1);
  try{await save();}
  catch(e){error(e);renderRows();}
  finally{busy=false;refresh();}
}
async function connect(onLaunch=false) {
  if(busy)return;
  busy=true;account=false;api=new MusicApi();engine=new Engine(api,localStorage,getAudio,progress);
  clearView();refresh();info('Проверяю вход в Яндекс Музыку…','',null);
  let automatic=false,check=false;
  try{
    const who=await api.auth();
    const lists=await api.list();
    if(!Array.isArray(lists))throw Error('Не удалось прочитать список плейлистов.');
    const folder=String(engine.get('folder'));
    $('src').replaceChildren(opt('3','Мне нравится'));
    for(const p of lists)if(R.pos(p.kind) && +p.kind>=1000 && p.title && String(p.kind)!==folder &&
      (!p.owner?.uid||String(p.owner.uid)===api.uid) && !/ · Reprise(?: · |$)/.test(p.title))
      $('src').add(opt(String(p.kind),p.title));
    const last=engine.get('last');
    if(last && Array.from($('src').options).some(o=>o.value===last.kind)){
      $('src').value=last.kind;
      for(const k of ['files','index','deep'])$(k).checked=last[k]===true;
    } else {
      $('index').checked=true;$('files').checked=false;$('deep').checked=false;
    }
    account=true;$('login').textContent=who+'  ·  Яндекс';$('signin').textContent='Проверить плейлист';
    const auto=engine.get('auto');
    automatic=!!auto && JSON.stringify(auto)===JSON.stringify(config());
    $('auto').checked=automatic;
    check=onLaunch||!last;
    info('Яндекс Музыка подключена. Выбери плейлист и запусти поиск.','good');
  }catch(e){
    $('login').textContent='Войти в Яндекс Музыку';$('auto').checked=false;
    if(e.status===401)info('Для чтения плейлистов нужен вход через Яндекс.');
    else error(e);
  }finally{busy=false;initialized=true;refresh();}
  if(account&&check)await scan(automatic && onLaunch);
}
for (const k of ['src','index','files','deep']) $(k).onchange=changed;
$('scan').onclick=()=>scan();
$('stop').onclick=()=>{api.stopped=true;info('Останавливаю после текущей операции…');};
$('build').onclick=build;
$('login').onclick=()=>native('login').catch(error);
$('signin').onclick=()=>account?scan():$('login').click();
$('open').onclick=()=>native('open',{uuid:done.pl.playlistUuid}).catch(error);
$('auto').onchange=()=>{engine.put('auto',$('auto').checked?config():null);refresh();};
$('find').oninput=$('filter').onchange=()=>{page=0;renderRows();};
$('prev').onclick=()=>{page--;renderRows();$('results').scrollIntoView();};
$('next').onclick=()=>{page++;renderRows();$('results').scrollIntoView();};
for(let i=0;i<36;i++){
  const bar=el('i');const height=i>=10&&i<26?0:10+Math.round(40*Math.abs(Math.cos(i*2.72)));
  bar.style.height=height+'px';document.querySelector('.bars').append(bar);
}
if(globalThis.chrome?.webview) {
  globalThis.chrome.webview.addEventListener('message',e=>{
    if(e.data.event==='return')connect();
    if(e.data.event==='loaded'&&!busy&&(!initialized || !account))connect(!initialized);
  });
  setTimeout(()=>{if(!initialized&&!busy)connect(true);},6000);
} else info('Для работы с аккаунтом запусти Reprise.exe из распакованной папки.');
