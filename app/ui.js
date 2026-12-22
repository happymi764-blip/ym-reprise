'use strict';
const $=key=>document.getElementById(key);
let api,engine,plan,done,account=false,busy=false,scanning=false,page=0,initialized=false,warning='';
const options=()=>({index:$('index').checked,files:$('files').checked,prefer:$('prefer').checked,deep:$('deep').checked});
const config=()=>({v:3,kind:$('src').value,...options()});
let diag=new DiagnosticLog(),markRow,noticeTimer;
function notice(text,bad=false){
  const box=$('notice');
  box.hidden=false;box.textContent=text;box.className=bad?'bad':'';
  clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>{box.hidden=true;},5500);
}
function finishLog(state){
  diag.stop(state);
  diag.checkpoint(plan,done,true);
}
function openMark(r){
  markRow=r;
  $('markSong').textContent=[R.artist(r.track),r.track.title].filter(Boolean).join(' — ');
  $('problem').value=r.feedback?.problem||'censored';
  $('idOption').hidden=!Catalog.plausible(r.old.id);
  $('includeIds').checked=!!r.feedback?.ids;
  $('unmark').hidden=!r.feedback;
  $('confirmMark').textContent=r.feedback?'Обновить':'Добавить в лог';
  $('markDialog').showModal();
}
$('cancelMark').onclick=()=>$('markDialog').close();
$('unmark').onclick=()=>{
  delete markRow.feedback;
  $('markDialog').close();renderRows();notice('Отметка убрана из текущего лога.');
};
$('confirmMark').onclick=()=>{
  if(!markRow.feedback&&plan.rows.filter(r=>r.feedback).length>=200){
    $('markDialog').close();notice('В логе уже 200 отметок. Сохрани его перед новой проверкой.',true);return;
  }
  markRow.feedback={problem:$('problem').value,ids:!$('idOption').hidden&&$('includeIds').checked};
  $('markDialog').close();renderRows();
  notice('Отметка добавлена. Нажми «Сохранить лог» до следующей проверки.');
};
$('saveLog').onclick=async()=>{
  $('saveLog').disabled=true;
  try{
    const report=JSON.stringify(diag.report(plan,done),null,2);
    const result=await native('saveLog',{report},300000);
    notice(result.saved?'Лог сохранён. JSON можно прикрепить в личном чате. Ничего не отправлено.':'Сохранение отменено.');
  }catch(e){
    diag.error(e,'export');notice('Не удалось сохранить лог. Выбери другую папку и оставь расширение .json.',true);
  }finally{$('saveLog').disabled=false;}
};
window.addEventListener('error',e=>diag.error(e.error,'runtime',e.lineno));
window.addEventListener('unhandledrejection',e=>diag.error(e.reason,'promise'));
window.addEventListener('pagehide',()=>{if(account&&busy)diag.checkpoint(plan,done,true);});
const initialNote=$('note').textContent;
function info(txt,style='',p) {
  $('status').className='status '+style;
  $('message').textContent=txt;
  const meter=$('meter');meter.hidden=p===undefined;
  if(typeof p==='number')meter.value=p;else meter.removeAttribute('value');
}
function progress(text,n,total){diag.checkpoint(plan,done);info(text+(total>1?'  ·  '+n+' / '+total:''),'',total>1?n/total:null);}
function error(e){diag.error(e);if(busy)finishLog(api.stopped?'stopped':'error');info(e.message||'Не удалось завершить операцию.','bad');}
function refresh() {
  const found=done?.changed??(plan?.rows.filter(r=>r.choice!=='keep').length||0);
  $('selected').textContent=found;
  $('picked').textContent=done?'Заменено':'Выбрано';
  $('scan').textContent=plan?.incomplete?'Продолжить проверку':'Проверить плейлист';
  $('quick').hidden=!!plan&&!scanning;
  $('quick').disabled=!account||(busy&&!scanning)||!!(scanning&&(api?.quick||api?.stopped));
  $('quick').textContent=scanning?(api?.quick?'Готовлю результат…':'Взять найденное'):'Быстрый подбор';
  $('quick').title=scanning?'Завершить текущие запросы и показать найденное':'Сверить список с каталогами и кэшем без поиска по каждой песне';
  $('refine').hidden=busy||!plan?.refinable||plan.incomplete;
  $('refine').disabled=busy||!account;
  $('refine').textContent='Повторить уточнения ('+(plan?.refinable||0)+')';
  $('fresh').hidden=!plan||busy;
  $('fresh').disabled=busy||!account;
  $('login').disabled=busy;
  $('signin').disabled=busy;
  $('src').disabled=!account||busy;
  for(const field of ['index','files','prefer','deep']) $(field).disabled=busy||field==='files'&&!$('index').checked;
  $('scan').disabled=busy||!account;
  $('build').disabled=busy||!found;
  $('build').hidden=busy||!!done;
  $('stop').hidden=!busy||!account;
  $('open').hidden=!done?.pl?.playlistUuid;
  $('auto').disabled=busy || (!done || !!done.problems || !!warning || !!plan?.incomplete || !!plan?.extraFailures) && !$('auto').checked;
  $('autoHelp').textContent=$('auto').checked?'При открытии Reprise создаст копию, если результат изменился. Используются автоматические совпадения.':
    done?'При открытии будут применяться автоматические совпадения для этого источника.':'Станет доступно после первой сборки. Работает с выбранным плейлистом.';
  document.querySelectorAll('.row select,.row .mark').forEach(x=>x.disabled=busy);
}
function clearView() {
  plan=null;done=null;page=0;warning='';
  $('results').hidden=$('stats').hidden=true;
  $('intro').hidden=false;
  $('rows').replaceChildren();
  $('find').value='';$('filter').value='all';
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
  const visible=r=>({
    failed:r.state==='error',limited:r.track.extraFailed||r.track.reduced,untimed:!r.track.durationMs&&r.state!=='skipped',
    review:r.review&&!!(r.hits.length||r.files.length),
    all:true,marked:!!r.feedback,used:r.choice!=='keep',hits:r.files.length||r.hits.length,
    suggested:r.suggested&&!r.manual,issues:r.state!=='checked'||r.failed||r.track.extraFailed,unmatched:r.state==='checked'&&!r.files.length&&!r.hits.length
  })[filter];
  const rows=plan.rows.filter(r=>visible(r)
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
    title.title=title.textContent+' · ID '+r.old.id;
    const desc=el('small',[R.artist(t),t.version].filter(Boolean).join(' · '));
    desc.title=desc.textContent;
    left.append(title,desc);
    const state={pending:'В очереди',checked:'Проверено',partial:'Данные неполные',error:'Ошибка поиска',skipped:'Без поиска'}[r.state];
    const origin=r.provider?' · '+r.provider:r.file?' · '+(r.related?'Другое издание':'Точный ID')+' · файлов '+r.files.length:'';
    left.append(el('small',state+origin+
      (r.fromCache?' · Кэш':t.searchMethod==='titleFallback'?' · По названию':t.searchMethod==='artistFallback'?' · Резервный поиск':t.searchMethod==='artist'?' · По исполнителю':'')+
      (t.extraFailed?' · Сбой уточнения':t.reduced?' · Без уточнения':''),r.state==='checked'&&!t.extraFailed?'ok':'why'));
    const why=r.note || (r.manual?'':r.suggested?'Автоподбор по исполнителю, названию и длительности. Проверь звук.':
      r.file&&!options().files?'Есть файл в базе. Загрузка отключена.':
      r.choice==='keep'&&r.hits.length>1?'Несколько близких изданий. Выбери подходящее.':
      r.choice==='keep'&&(r.file||r.hits.length)?'Включи автовыбор или выбери версию.':
      r.state==='checked'&&!r.hits.length&&!r.file?
        (t.extraFailed?'Основной поиск выполнен. Уточнить результаты не удалось.':
         r.report?'Проверены и другие издания. Подходящей замены пока нет.':'Другая версия не найдена.'):'');
    if(why)left.append(el('small',why,'why'));
    const menu=el('select');menu.setAttribute('aria-label','Версия трека '+title.textContent);
    menu.add(opt('keep','Оставить как есть'));
    for(const h of r.hits){
      const seconds=Math.round(h.durationMs/1000);
      const duration=r.review?Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')+' · ':'';
      menu.add(opt('id:'+h.id,duration+(R.isExplicit(h)?'E · ':'Без метки · ')+(h.albums?.[0]?.title||h.title)+' · '+h.id));
    }
    if(r.file && options().files){
      if(!r.review||r.exact)menu.add(opt('file','Авто · '+(r.exact||r.files.length)+' ист.'));
      for(const f of r.files){
        const sec=Math.round(f.ms/1000);
        const duration=r.review&&sec?Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0')+' · ':'';
        menu.add(opt('file:'+f.key,duration+(f.format==='auto'?'Аудио':f.format.toUpperCase())+' · '+f.source+' · '+f.ref));
      }
    }
    if(r.local)menu.add(opt('local','С ПК · '+r.local.local.name));
    if(R.pos(r.old.id)&&t.durationMs&&t.title&&t.type!=='podcast-episode')menu.add(opt('pick','Выбрать файл с ПК…'));
    menu.value=r.choice;
    menu.title=menu.selectedOptions[0]?.text||'';
    menu.disabled=busy;
    menu.className=r.choice!=='keep'?'chosen':'';
    menu.onchange=()=>{
      if(menu.value==='pick'){
        menu.value=r.choice;
        const input=document.createElement('input');
        input.type='file';input.accept='.mp3,.flac,.aac,.m4a,.mp4,.ogg,.opus,.webm';
        input.onchange=()=>{
          const local=input.files[0];
          if(!local||busy||!plan?.rows.includes(r))return;
          if(local.size<256||local.size>MAX_AUDIO){info('Размер файла должен быть от 256 байт до 96 МиБ.','bad');return;}
          r.local={key:'local/'+crypto.randomUUID(),ref:r.old.id,source:'С компьютера',local,format:'auto'};
          r.fallbackId=null;r.provider='';r.choice='local';r.manual=true;r.note='Файл отправится в Яндекс при сборке.';
          done=null;disableAuto();summary();
          info('Для загрузки личного файла нажми «Собрать копию».');
        };
        input.click();return;
      }
      if(r.choice==='local')r.note='';
      r.fallbackId=null;r.provider='';r.choice=menu.value;r.manual=true;done=null;
      $('open').hidden=true;
      $('kicker').textContent='ПРОВЕРКА ВЕРСИЙ';
      $('title').textContent=plan.name;
      $('sub').textContent=counts();
      $('note').textContent=initialNote;menu.className=r.choice!=='keep'?'chosen':'';
      menu.title=menu.selectedOptions[0]?.text||'';
      if($('auto').checked)disableAuto();
      info('Ручной выбор действует для этой сборки.');
      renderRows();
      refresh();
    };
    const actions=el('div','','version');
    const mark=el('button',r.feedback?'✓ В логе':'Отметить проблему',r.feedback?'mark active':'mark');
    mark.disabled=busy;mark.onclick=()=>openMark(r);
    mark.setAttribute('aria-label',mark.textContent+' · '+title.textContent);
    actions.append(menu,mark);line.append(left,actions);container.append(line);
  }
}
function counts(){
  const p=plan;
  const items=['Прочитано '+p.read];
  if(p.index.sources)items.push('Каталоги '+p.index.sources.length+' из '+Catalog.sources.length);
  if(p.recovered)items.push('Данные восстановлены для '+p.recovered);
  if(p.partial)items.push('Неполные данные '+p.partial);
  if(p.retained)items.push('Сохранено с прошлого прохода '+p.retained);
  if(p.partialCached)items.push('Из кэша без длительности '+p.partialCached);
  if(p.elapsed!=null){
    const sec=Math.floor(p.elapsed/1000);
    items.push('Поиск '+(sec>=60?Math.floor(sec/60)+' мин ':'')+(sec%60)+' с');
  }
  if(p.cached)items.push('Из кэша '+p.cached);
  if(p.byArtist)items.push('По исполнителю '+p.byArtist+(p.viaFallback?' (резерв '+p.viaFallback+')':''));
  if(p.viaTitle)items.push('По названию после сбоя '+p.viaTitle);
  if(p.refined)items.push('Уточнено '+p.refined);
  if(p.extraFailures)items.push('Сбоев уточнения '+p.extraFailures);
  if(p.reduced)items.push('Без уточнения '+p.reduced);
  if(p.pending)items.push('В очереди '+p.pending);
  if(p.skipped)items.push('Без поиска '+p.skipped);
  if(p.failures)items.push('Ошибок '+p.failures);
  if(p.noCache)items.push('Кэш не сохранён');
  return items.join(' · ');
}
function summary() {
  $('intro').hidden=true;
  $('results').hidden=$('stats').hidden=false;
  $('title').textContent=plan.name;
  $('kicker').textContent='ПРОВЕРКА ВЕРСИЙ';
  $('total').textContent=plan.checked+' / '+plan.read;
  $('flagged').textContent=plan.rows.filter(r=>r.files.length||r.hits.length).length;
  $('sub').textContent=counts();
  $('note').textContent=initialNote;
  renderRows();refresh();
}
function disableAuto(){
  $('auto').checked=false;
  if(account)engine.put('auto',null);
}
function changed(event) {
  diag.configure(options());
  if((event?.target===$('files')||event?.target===$('prefer')) && plan && !busy){
    disableAuto();done=null;
    engine.put('last',config());
    for(const r of plan.rows){
      if(r.manual && !r.choice.startsWith('file'))continue;
      if(r.manual && options().files)continue;
      r.fallbackId=null;r.provider='';r.manual=false;
      R.choose(r,options().files,options().prefer);
    }
    summary();showResult();return;
  }
  if(!$('index').checked)$('files').checked=false;
  disableAuto();clearView();diag.reset('idle',options());
  if(account) {
    engine.put('last',config());
    info('Настройки изменены. Проверь плейлист ещё раз.');
  }
  refresh();
}
async function scan(auto=false,fresh=false,quick=false,refine=false) {
  if(busy||!account)return;
  busy=true;scanning=!refine;api.stopped=false;api.quick=quick;
  const resume=!fresh&&!quick&&(plan?.incomplete||refine)&&plan?.src===$('src').value?plan:null;
  if(resume)done=null;else clearView();
  refresh();
  diag.reset('authorize',{...options(),fresh,quick,refine,automatic:auto});
  diag.checkpoint(plan,done,true);
  try {
    engine.put('last',config());
    await api.auth();
    let index=resume?.index||new Map();
    if(options().index&&!resume){
      progress('Загружаю каталоги сообщества',0,1);
      diag.stage('catalog');
      index=await loadIndex(diag);
      if(index.failed.length)warning='Недоступны каталоги '+index.failed.join(', ')+'. ';
    }
    api.check();
    diag.stage('metadata');
    const onUpdate=partial=>{plan=partial;diag.checkpoint(plan,done);summary();};
    plan=await engine.analyze($('src').value,index,{...options(),fresh,quick:api.quick,onUpdate,resume,refine});
    scanning=false;
    finishLog(api.stopped?'stopped':plan.incomplete||warning||plan.partial||plan.extraFailures?'partial':'ok');
    if(resume&&!plan.failures&&$('filter').value==='failed'){$('filter').value='all';page=0;}
    if(refine&&!plan.refinable&&$('filter').value==='limited'){$('filter').value='all';page=0;}
    summary();showResult();
    if(auto&&!api.quick&&!plan.incomplete&&!plan.extraFailures&&!warning&&plan.rows.some(r=>r.choice!=='keep')) await save();
  }catch(e){error(e);}
  finally{scanning=false;busy=false;refresh();}
}
function showResult(){
  const found=plan.rows.some(r=>r.choice!=='keep');
  const retry=plan.failures+plan.pending;
  const review=plan.rows.filter(r=>r.review&&(r.hits.length||r.files.length)).length;
  const hint=review?' Проверь фильтр «Только вручную» ('+review+'). Длительность оригинала неизвестна.':'';
  const label=plan.quick&&!plan.stopped?'Быстрый подбор готов. В Яндексе осталось проверить '+retry+'. '+
    (found?'Можно собрать копию сейчас или нажать «Продолжить проверку».':'Нажми «Продолжить проверку».'):
    plan.incomplete?(plan.stopped||'Есть ошибки поиска.')+' Нажми «Продолжить проверку».'+
    (retry?' Осталось проверить '+retry+' из '+plan.read+'.':'')+' Остальные результаты сохранятся.':
    plan.stopped?plan.stopped+' Сохранены предыдущие результаты.':
    plan.rows.some(r=>r.file)&&!options().files?'Найдены файлы. Для их использования включи «Аудио из баз».':
    found?'Проверь выбор и нажми «Собрать копию».':
    review?'Автоматических замен нет.':
    'Однозначных замен нет. Проверь варианты в списке'+(!options().deep?' или включи расширенный поиск.':'.');
  const extra=plan.refinable&&!plan.incomplete?' Для '+plan.refinable+' треков доступна кнопка «Повторить уточнения».':'';
  info(warning+label+extra+hint,warning||plan.failures||plan.stopped?'bad':found?'good':'');
}
async function save() {
  api.quick=false;
  diag.stage('build');diag.checkpoint(plan,null,true);
  const result=await engine.build(plan);
  done=result;finishLog(result.problems||plan.incomplete||warning||plan.partial||plan.extraFailures?'partial':'ok');renderRows();
  $('kicker').textContent='ПРИВАТНЫЙ ПЛЕЙЛИСТ';
  $('title').textContent=result.pl.title;
  $('sub').textContent='На телефоне открой «Коллекция» → «Плейлисты» под тем же Яндекс ID.';
  $('note').textContent='Порядок и количество треков сверены с Яндексом. Прослушай новые версии, чтобы проверить звук.';
  $('selected').textContent=result.changed;
  info((result.reused?'Копия уже актуальна. ':'Копия готова. ')+'Заменено '+result.changed+' из '+plan.rows.length+'.'+
    (result.problems?' Ошибок с файлами — '+result.problems+'. Причины в списке.':'')+(result.fallback?' Из Яндекса взято взамен — '+result.fallback+'.':''),result.problems?'bad':'good');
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
  busy=true;account=false;diag=new DiagnosticLog();diag.reset('login');
  api=new MusicApi();api.diag=diag;engine=new Engine(api,localStorage,getAudio,progress);
  clearView();refresh();info('Проверяю вход в Яндекс Музыку…','',null);
  let automatic=false,check=false;
  try{
    const who=await api.auth();
    diag.attach(localStorage,api.uid);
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
    $('prefer').checked=last?.prefer!==false;
    if(last?.v!==3)$('deep').checked=false;
    const auto=engine.get('auto');
    automatic=!!auto && JSON.stringify(auto)===JSON.stringify(config());
    $('auto').checked=automatic;
    check=onLaunch||!last;diag.configure(options());diag.stop('ok');
    info('Яндекс Музыка подключена. Выбери плейлист и запусти поиск.','good');
  }catch(e){
    $('login').textContent='Войти в Яндекс Музыку';$('auto').checked=false;
    if(e.status===401){diag.error(e);diag.stop('error');info('Для чтения плейлистов нужен вход через Яндекс.');}
    else error(e);
  }finally{busy=false;initialized=true;refresh();}
  if(account&&check)await scan(automatic && onLaunch);
}
for (const k of ['src','index','files','prefer','deep']) $(k).onchange=changed;
$('scan').onclick=()=>scan();
$('quick').onclick=()=>{
  if(!scanning)return scan(false,false,true);
  api.quick=true;diag.configure({quick:true});refresh();
  info('Завершаю текущие запросы. Найденные варианты сохранятся…','',null);
};
$('refine').onclick=()=>scan(false,false,false,true);
$('fresh').onclick=()=>scan(false,true);
$('stop').onclick=()=>{api.stopped=true;refresh();info('Останавливаю после текущей операции…');};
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
