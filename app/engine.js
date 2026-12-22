'use strict';
const C = typeof module!=='undefined'?require('./core.js'):Reprise;
class Engine {
  constructor(api,store,audio,progress=()=>{}){
    this.api=api;this.store=store;this.audio=audio;this.progress=progress;
  }
  get(key){return JSON.parse(this.store.getItem('rp1.'+this.api.uid+'.'+key)||'null');}
  put(key,val){this.store.setItem('rp1.'+this.api.uid+'.'+key,JSON.stringify(val));}
  async analyze(src,index,opts) {
    const api=this.api;
    this.progress('Читаю весь плейлист',0,1);
    const start=Date.now();
    api.resetQueue?.();
    const pl=await api.source(src,this.progress,index);
    api.diag?.stage('search');
    const rows=(pl.tracks||[]).map(item=>C.row(item,index));
    if(!rows.length)throw Error('В этом плейлисте нет треков.');
    const plan={src:String(src),name:String(src)==='3'?'Мне нравится':pl.title,rows,
      failures:0,checked:0,cached:0,skipped:0,partial:0,recovered:pl.recovered||0,read:rows.length,stopped:'',index};
    // One cache per account. Store only strictly matching candidates, never full search responses.
    const cacheKey='search.2';
    const old=opts.fresh?{}:this.get(cacheKey)||{};
    const cache=new Map(),ttl=24*60*60*1000;
    const compact=t=>({id:String(t.id),realId:t.realId,title:t.title,version:t.version,explicit:t.explicit,
      contentWarning:t.contentWarning,durationMs:t.durationMs,available:t.available,availableForListening:t.availableForListening,
      type:t.type,artists:(t.artists||[]).map(a=>({id:a.id,name:a.name})),
      albums:(t.albums||[]).slice(0,1).map(a=>({id:a.id,title:a.title,version:a.version}))});
    const flush=()=>{
      try {
        const merged=Object.entries(old).filter(([k,v])=>!cache.has(k)&&Date.now()-v.time<ttl);
        let used=0;
        const out=Object.create(null);
        for(const [k,v] of [...cache,...merged]){
          const size=k.length+JSON.stringify(v).length;
          if(used+size>2800000)continue;
          out[k]=v;used+=size;
        }
        this.put(cacheKey,out);
      }catch{plan.noCache=true;}
    };
    let consecutive=0,visited=0,lastDisplay=-Infinity,at=0,changes=0;
    const show=(label='Обработано',force=false)=>{
      const now=Date.now();
      if(!force && now-lastDisplay<300 && visited!==rows.length)return;
      lastDisplay=now;
      plan.pending=rows.length-visited;
      this.progress(label,visited,rows.length);
      opts.onUpdate?.(plan);
    };
    const jobs=[],unique=new Map();
    const process=(r,hits,fromCache=false)=>{
      C.decide(r,hits,index,opts.files,opts.deep,opts.prefer);
      const missing=C.missing(r.track);
      if(missing.length){
        r.state='partial';r.note='Поиск выполнен, для сравнения отсутствуют данные — '+missing.join(', ')+'.';
        plan.partial++;
      }else{
        r.state='checked';plan.checked++;
        if(fromCache)plan.cached++;
      }
      visited++;
    };
    for(const r of rows){
      const t=r.track;
      C.decide(r,[],index,opts.files,opts.deep,opts.prefer);
      if(!C.pos(r.old.id)||t.type==='podcast-episode'||!t.title){
        r.state='skipped';plan.skipped++;
        r.note=!C.pos(r.old.id)?'Личная загрузка. Сохранена как есть.':
          t.type==='podcast-episode'?'Подкаст. Сохранён как есть.':
          'Яндекс не вернул данные — '+C.missing(t).join(', ')+'. ID '+r.old.id+
          (r.file?' · есть совпадение в каталоге.':'.');
        visited++;continue;
      }
      const base=[r.old.id,t.title,t.version,t.durationMs,t.artists?.map(a=>a.id)];
      const key=mode=>JSON.stringify([...base,mode,!!r.flagged,...(r.report?['reported-v3']:[])]);
      const k=key(!!opts.deep);
      const saved=old[k]||(!opts.deep&&old[key(true)]);
      if(saved && Date.now()-saved.time<ttl && Array.isArray(saved.hits)&&!C.missing(t).length){
        process(r,saved.hits,true);
        continue;
      }
      if(!unique.has(k)){
        const job={k,batch:[]};
        unique.set(k,job);jobs.push(job);
      }
      unique.get(k).batch.push(r);
    }
    // Resolve previously reported songs first. Only the search queue is reordered.
    jobs.sort((a,b)=>Number(!!b.batch[0].report)-Number(!!a.batch[0].report));
    show('Обработано',true);
    const worker=async()=>{
      while(!plan.stopped&&!api.stopped&&at<jobs.length){
        const {k,batch}=jobs[at++],r=batch[0],t=r.track;
        const wasMissing=C.missing(t).length>0;
        try{
          api.check();
          const hits=await api.search(t,opts.deep,s=>show('Пауза Яндекса · '+s+' с',true),opts.files&&r.exact>0);
          if(!Array.isArray(hits))throw Error('Некорректный результат поиска');
          const kept=hits.filter(h=>C.sameSong(t,h)).map(compact);
          api.diag?.search(hits.length,kept.length);
          if(!C.missing(t).length&&!t.extraFailed){
            cache.set(k,{time:Date.now(),hits:kept});
            if(++changes%40===0)flush();
          }
          for(const item of batch){
            if(wasMissing&&!C.missing(t).length){
              item.track={...t};plan.recovered++;
            }
            process(item,kept);
          }
          consecutive=0;
        }catch(e){
          if(api.stopped||e.deferred)break;
          api.diag?.error(e,'search');
          for(const item of batch){
            item.state='error';item.failed=true;
            item.note='Ошибка поиска'+(e.status?' · HTTP '+e.status:'')+'. Можно продолжить проверку.';
            plan.failures++;visited++;
          }
          if(++consecutive>=5||[401,403,429].includes(e.status)){
            plan.stopped=e.status===429?'Яндекс ограничил частоту запросов.':
              [401,403].includes(e.status)?'Проверь вход в Яндекс.':'Пять ошибок подряд. Проверь связь.';
            api.halt=true;
          }
        }
        show();
      }
    };
    await Promise.all(Array.from({length:Math.min(3,jobs.length)},worker));
    if(api.stopped)plan.stopped='Остановлено пользователем.';
    if(changes||opts.fresh)flush();
    plan.pending=rows.filter(r=>r.state==='pending').length;
    plan.incomplete=!!(plan.pending || plan.failures || plan.stopped);
    plan.elapsed=Date.now()-start;
    show('Обработано',true);
    return plan;
  }
  async existing(kind,src) {
    if(!kind) return null;
    let pl;
    try {pl=await this.api.playlist(kind);}
    catch(e){if(e.status===404)return null;throw e;}
    C.assertOutput(pl,this.api.uid,kind,src);
    return pl;
  }
  async filesFor(plan) {
    const {api}=this,{src,rows}=plan;
    const need=new Map();
    for(const r of rows){
      if(r.fileError){r.failed=r.state==='error';r.note=r.beforeError;r.fileError=false;}
      r.provider='';r.fallbackId=null;
      const file=C.selected(r).file;
      if(file && !need.has(file.key))need.set(file.key,{r,file});
    }
    const ready=new Map(), problems=new Map();
    if(!need.size)return {ready,problems};
    let folder=await this.existing(this.get('folder'),src);
    const known=this.get('files')||{};
    const present=new Set(folder?C.refs(folder).map(t=>t.id):[]);
    const pendingFiles=new Map();
    let count=0;
    for(const [key,{r,file}] of need){
      this.progress('Проверяю файлы',++count,need.size);
      api.check();
      const pool=r.choice==='file' ? (r.exact?r.files.slice(0,r.exact):r.files) : [file];
      const reuse=pool.find(f=>known[f.key] && present.has(known[f.key]));
      if(reuse){
        api.diag?.file(reuse.source,'reused',0);
        need.get(key).chosen=reuse;pendingFiles.set(key,known[reuse.key]);r.provider=reuse.source;continue;
      }
      let payload,chosen,reason;
      for(const f of pool){
        this.progress('Загрузка · '+f.source,count,need.size);
        api.check();
        const attempt={...r,file:f},start=Date.now();
        try{
          payload=await this.audio(attempt);chosen=f;
          api.diag?.file(f.source,'read',Date.now()-start,attempt.detectedFormat);
          break;
        }catch(e){
          api.diag?.file(f.source,'read',Date.now()-start,attempt.detectedFormat,e);
          reason=e.message||'Источник недоступен';
        }
      }
      api.check();
      if(!chosen){problems.set(key,'Файлы недоступны ('+pool.length+'). '+reason);continue;}
      if(!folder) {
        folder=await api.create('Reprise · Файлы',src);
        this.put('folder',folder.kind);
      }
      const uploadStart=Date.now();
      try {
        const id=await api.upload(folder.kind,{...r,file:chosen},payload);
        api.diag?.file(chosen.source,'upload',Date.now()-uploadStart,payload.type==='audio/flac'?'flac':'mp3');
        known[chosen.key]=id;this.put('files',known);
        need.get(key).chosen=chosen;pendingFiles.set(key,id);r.provider=chosen.source;
      }catch(e){
        api.diag?.file(chosen.source,'upload',Date.now()-uploadStart,'',e);
        api.check();
        if([401,403,429].includes(e.status))throw e;
        problems.set(key,'Не удалось подтвердить загрузку в Яндекс.');
      }
      await api.pause(120);
    }
    for(let attempt=0;pendingFiles.size && attempt<15;attempt++) {
      if(attempt)await api.pause(2200);
      api.check();
      this.progress('Яндекс обрабатывает аудио',need.size-pendingFiles.size,need.size);
      const tracks=await api.tracks([...pendingFiles.values()]);
      for(const [key,id] of pendingFiles){
        const t=tracks.get(id);
        if(!t||t.state==='processing'||t.available===false||t.availableForListening===false||!t.durationMs)continue;
        const {r,file}=need.get(key);
        if(!C.fits(r,need.get(key).chosen||file,t.durationMs)){
          api.diag?.file(r.provider,'duration',0);
          problems.set(key,'Длительность после загрузки не совпала');
        }
        else {
          if(!present.has(id)) {
            try{await api.tag(id,r.track);}
            catch(e){api.check();api.diag?.error(e,'tag');if([401,403,429].includes(e.status))throw e;r.note='Теги файла оставлены как есть';}
          }
          ready.set(key,{id});
        }
        pendingFiles.delete(key);
      }
    }
    for(const [key] of pendingFiles){
      api.diag?.file(need.get(key).r.provider,'timeout',0);
      problems.set(key,'Яндекс ещё не обработал файл');
    }
    return {ready,problems};
  }
  async build(plan) {
    const {api}=this,{rows,src,name}=plan;
    const before=rows.map(r=>r.old);
    if (!rows.some(r=>r.choice!=='keep')) throw Error('Замены не выбраны. Копия не создана.');
    await api.auth();
    const checkSource=async()=>{
      if(!C.same(before,C.refs(await api.playlist(src)))) throw Error('Исходный плейлист изменился. Запусти проверку снова.');
    };
    await checkSource();
    api.diag?.stage('audio');
    const {ready,problems}=await this.filesFor(plan);
    api.diag?.stage('publish');
    const providers=new Map(rows.filter(r=>r.provider).map(r=>[C.selected(r).file?.key,r.provider]));
    let fallback=0;
    const want=rows.map(r=>{
      const to=C.selected(r);
      if(!to.file) return to;
      if(problems.has(to.file.key)){
        r.beforeError=r.note;r.note=problems.get(to.file.key);r.failed=true;r.fileError=true;
        if(r.prefer&&!r.manual&&r.choice==='file'&&r.hits.length===1&&C.isExplicit(r.hits[0])){
          r.note+=' Взято издание из Яндекса.';fallback++;r.fallbackId=r.hits[0].id;return C.ref(r.hits[0]);
        }
      } else r.provider=providers.get(to.file.key)||r.provider;
      return ready.get(to.file.key)||r.old;
    });
    const changed=want.reduce((n,t,i)=>n+(t.id!==before[i].id?1:0),0);
    if(!changed) throw Error('Проверенных замен пока нет. Итоговая копия не создана. Проверь причины в списке.');
    api.check();
    if(ready.size){await api.auth();await checkSource();}
    this.progress('Сверяю с прошлой сборкой',0,1);
    const old=this.get('output.'+src);
    const result=(pl,reused)=>({pl,changed,reused,problems:problems.size,files:ready.size,fallback});
    if(old){
      const pl=await this.existing(old.kind,src);
      if (pl && C.same(C.refs(pl),want)) return result(pl,true);
    }
    const key='draft.'+src;
    const draft=this.get(key);
    const identity=want.map(t=>t.id).join(',');
    let output;
    if(draft && draft.identity===identity) {
      const d=await this.existing(draft.kind,src);
      if(d && d.title===draft.title && C.same(C.refs(d),want.slice(0,C.refs(d).length))) output=d;
    }
    if(!output) {
      const title=(name||'Музыка').slice(0,60)+' · Reprise'+(old?' · '+new Date().toLocaleDateString('ru-RU'):'');
      output=await api.create(title,src);
      this.put(key,{identity,kind:output.kind,title:output.title});
    }
    const pl=await C.append(api,output.kind,src,want,(n,m)=>this.progress('Сохраняю порядок треков',n,m));
    this.put('output.'+src,{kind:pl.kind});
    this.put(key,null);
    return result(pl,false);
  }
}
if(typeof module!=='undefined')module.exports=Engine;
