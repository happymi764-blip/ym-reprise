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
    const refine=!!opts.refine;
    if(refine&&(opts.quick||opts.fresh||opts.resume?.src!==String(src)||opts.resume.incomplete||!opts.resume.refinable))
      throw Error('Сначала заверши основной поиск в этом плейлисте.');
    const resume=!opts.fresh&&opts.resume?.src===String(src)&&(opts.resume.incomplete||refine)?opts.resume:null;
    this.progress(resume?'Сверяю порядок перед продолжением':'Читаю весь плейлист',0,1);
    const start=Date.now();
    api.resetQueue?.();api.quick=!!opts.quick;
    const cacheKey='search.2',ttl=24*60*60*1000,partialTTL=30*60*1000;
    let old={};
    // A forced refresh bypasses reads but must not erase successful entries
    // from a previous scan if this one is interrupted or fails.
    try{old=this.get(cacheKey)||{};}catch{/* A damaged cache can be rebuilt. */}
    const cache=new Map();
    const key=(t,mode,flag,reported)=>JSON.stringify([String(t.id),t.title,t.version,t.durationMs,
      t.artists?.map(a=>a.id),mode,!!flag,...(reported?['reported-v3']:[]),
      ...(!t.durationMs?['manual-1',C.artist(t),!!opts.files]:[])]);
    const unavailable=t=>!t.durationMs&&(t.available===false||t.availableForListening===false);
    const valid=v=>v&&Array.isArray(v.hits)&&Number.isFinite(v.time)&&v.time<=Date.now()&&
      Date.now()-v.time<(v.partial&&!v.unavailable||v.limited?partialTTL:ttl);
    const savedFor=r=>{
      if(opts.fresh)return;
      for(const deep of (opts.deep?[true]:[false,true])){
        const v=old[key(r.track,deep,r.flagged,C.report(r.track))];
        if(valid(v)&&Boolean(v.partial)===!r.track.durationMs&&
          (!v.unavailable||unavailable(r.track)))return {...v,fromDeep:deep};
      }
    };
    const recent=t=>!t.durationMs&&t.title&&C.artist(t)&&!!savedFor(C.row(t,index));
    const pl=await api.source(src,this.progress,index,{resume,recent});
    api.diag?.stage('search');
    const refining=new Map();
    const rows=(pl.tracks||[]).map((item,i)=>{
      const previous=resume?.rows[i];
      if(refine&&(previous.track.extraFailed||previous.track.reduced)){
        const track={...previous.track,extraFailed:false,reduced:false,retryMask:0,searchMethod:''};
        const row=C.row({...previous.old,track},index);
        if(previous.feedback)row.feedback=previous.feedback;
        refining.set(row,previous);
        return row;
      }
      if(previous&&!['pending','error'].includes(previous.state))return previous;
      const current=C.row(item,index);
      if(previous?.feedback)current.feedback=previous.feedback;
      return current;
    });
    if(!rows.length)throw Error('В этом плейлисте нет треков.');
    const plan={byArtist:0,viaFallback:0,viaTitle:0,refinable:0,refined:0,extraFailures:0,reduced:0,quick:false,src:String(src),name:String(src)==='3'?'Мне нравится':pl.title,rows,
      failures:0,checked:0,cached:0,partialCached:0,retained:0,skipped:0,partial:0,recovered:pl.recovered||0,
      read:rows.length,stopped:'',index};
    // Only filtered candidates are cached. Untimed candidates remain manual-only.
    const compact=t=>({id:String(t.id),realId:t.realId,title:t.title,version:t.version,explicit:t.explicit,
      contentWarning:t.contentWarning,durationMs:t.durationMs,available:t.available,availableForListening:t.availableForListening,
      type:t.type,artists:(t.artists||[]).map(a=>({id:a.id,name:a.name})),
      albums:(t.albums||[]).slice(0,1).map(a=>({id:a.id,title:a.title,version:a.version}))});
    const flush=()=>{
      try {
        const merged=Object.entries(old).filter(([k,v])=>!cache.has(k)&&valid(v));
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
      if(!force && now-lastDisplay<(rows.length>500?600:300) && visited!==rows.length)return;
      lastDisplay=now;
      plan.pending=rows.length-visited;
      this.progress(label,visited,rows.length);
      opts.onUpdate?.(plan);
    };
    const jobs=[],unique=new Map();
    const manual=new Map();
    if(resume)for(let i=0;i<rows.length;i++){
      const previous=resume.rows[i];
      if(previous.manual&&previous!==rows[i])manual.set(rows[i],previous);
    }
    const restoreChoice=r=>{
      const prior=manual.get(r);
      if(!prior)return;
      if(prior.choice==='local'&&prior.local&&r.track.durationMs===prior.track.durationMs)r.local=prior.local;
      const choice=prior.choice;
      const available=choice==='keep'||choice==='local'&&r.local||
        choice==='file'&&opts.files&&r.file||opts.files&&r.files.some(f=>'file:'+f.key===choice)||
        r.hits.some(t=>'id:'+t.id===choice);
      r.manual=true;r.suggested=false;
      r.choice=available?choice:'keep';
      if(!available)r.note='Прошлый ручной вариант недоступен. Проверь выбор.';
    };
    const limits=r=>{
      if(r.track.extraFailed)plan.extraFailures++;
      if(r.track.reduced)plan.reduced++;
      if(r.track.extraFailed||r.track.reduced)plan.refinable++;
    };
    const retain=r=>{
      plan.retained++;visited++;
      if(r.state==='checked')plan.checked++;
      if(r.state==='partial')plan.partial++;
      if(r.state==='skipped')plan.skipped++;
      limits(r);
    };
    const process=(r,hits,fromCache=false)=>{
      C.decide(r,hits,index,opts.files,opts.deep,opts.prefer);
      if(!fromCache&&['artist','artistFallback'].includes(r.track.searchMethod))plan.byArtist++;
      if(!fromCache&&r.track.searchMethod==='artistFallback')plan.viaFallback++;
      if(!fromCache&&r.track.searchMethod==='titleFallback')plan.viaTitle++;
      limits(r);
      if(r.track.extraFailed||r.track.reduced)r.retryHits=hits;
      else if(refine)plan.refined++;
      const missing=C.missing(r.track);
      if(missing.length){
        r.state='partial';r.note='Поиск выполнен, для сравнения отсутствуют данные — '+missing.join(', ')+'.';
        if(r.review&&(r.hits.length||r.files.length))r.note+=' Доступен ручной выбор по названию и исполнителю.';
        plan.partial++;
        if(fromCache)plan.partialCached++;
      }else{
        r.state='checked';plan.checked++;
        if(fromCache)plan.cached++;
      }
      restoreChoice(r);visited++;
    };
    for(const r of rows){
      if(r.state!=='pending'){
        retain(r);
        continue;
      }
      const t=r.track;
      C.decide(r,[],index,opts.files,opts.deep,opts.prefer);
      if(!C.pos(r.old.id)||t.type==='podcast-episode'||!t.title&&!api.quick){
        r.state='skipped';plan.skipped++;
        r.note=!C.pos(r.old.id)?'Личная загрузка. Сохранена как есть.':
          t.type==='podcast-episode'?'Подкаст. Сохранён как есть.':
          'Яндекс не вернул данные — '+C.missing(t).join(', ')+'. ID '+r.old.id+
          (r.file?' · есть совпадение в каталоге.':'.');
        visited++;continue;
      }
      const k=key(t,!!opts.deep,r.flagged,r.report);
      const saved=resume?null:savedFor(r);
      if(saved&&(!C.missing(t).length||saved.partial&&C.artist(t))){
        if(saved.limited==='extra')t.extraFailed=true;
        if(saved.limited){
          r.retryDeep=saved.fromDeep;
          // Older cache entries lack a step mask. In normal mode only the
          // credits query could have failed, except for special reports.
          t.retryMask=saved.mask??(!saved.fromDeep||saved.limited==='reduced'?2:0);
        }
        if(saved.limited==='reduced')t.reduced=true;
        r.fromCache=true;
        process(r,saved.hits,true);
        continue;
      }
      if(refine)C.decide(r,refining.get(r).retryHits||[],index,opts.files,opts.deep,opts.prefer);
      restoreChoice(r);
      if(!unique.has(k)){
        const job={batch:[]};
        unique.set(k,job);jobs.push(job);
      }
      unique.get(k).batch.push(r);
    }
    // Resolve previously reported songs first. Only the search queue is reordered.
    jobs.sort((a,b)=>Number(!!b.batch[0].report)-Number(!!a.batch[0].report));
    api.prepareSearch?.(jobs.map(job=>job.batch[0].track));
    show('Обработано',true);
    const worker=async()=>{
      while(!plan.stopped&&!api.stopped&&!api.quick&&at<jobs.length){
        const {batch}=jobs[at++],r=batch[0],t=r.track;
        const wasMissing=C.missing(t).length>0;
        try{
          api.check();
          const prior=refining.get(r);
          const retry=prior?{mask:prior.track.retryMask}:null;
          const searchDeep=!!(opts.deep||prior?.retryDeep);
          const hits=await api.search(t,searchDeep,s=>show('Пауза Яндекса · '+s+' с',true),opts.files&&r.exact>0,retry);
          if(!Array.isArray(hits))throw Error('Некорректный результат поиска');
          const partial=!t.durationMs;
          const keep=h=>partial?C.forReview(t,h):C.sameSong(t,h);
          const kept=hits.filter(keep).map(compact);
          api.diag?.search(hits.length,kept.length,partial);
          if(prior){
            // Keep previously verified editions when an optional response is
            // empty. A newly returned card with the same ID takes precedence.
            const seen=new Set(hits.map(h=>C.id(h.id)));
            for(const h of prior.retryHits||[]){
              if(!seen.has(C.id(h.id))&&keep(h)){kept.push(h);seen.add(C.id(h.id));}
            }
          }
          if(!C.missing(t).length||partial&&t.title&&C.artist(t)){
            const savedKey=key(t,searchDeep,r.flagged,r.report);
            const limited=t.extraFailed?'extra':t.reduced?'reduced':undefined;
            if(!limited||!valid(old[savedKey])||old[savedKey].limited)
              cache.set(savedKey,{time:Date.now(),hits:kept,partial,limited,
                unavailable:unavailable(t)||undefined,mask:limited?t.retryMask:undefined});
            if(++changes%40===0)flush();
          }
          for(const item of batch){
            if(wasMissing&&!C.missing(t).length){
              // Re-apply exact-file duration checks after recovery.
              const restored=C.row({...item.old,track:{...t}},index);
              Object.assign(item,restored);plan.recovered++;
            }
            if(item.track!==t){
              item.track.searchMethod=t.searchMethod;
              item.track.extraFailed=t.extraFailed;
              item.track.reduced=t.reduced;
              item.track.retryMask=t.retryMask;
            }
            if(t.extraFailed||t.reduced)item.retryDeep=searchDeep;
            process(item,kept);
          }
          consecutive=0;
        }catch(e){
          if(api.stopped||api.quick||e.deferred)break;
          api.diag?.error(e,'search');
          for(const item of batch){
            if(refine){
              Object.assign(item,refining.get(item));retain(item);
              continue;
            }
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
    // Cancellation, access errors and network failures during refinement
    // must leave the last successful plan usable, including manual choices.
    for(const [item,prior] of refining)if(item.state==='pending'){
      Object.assign(item,prior);retain(item);
    }
    if(changes)flush();
    plan.pending=rows.filter(r=>r.state==='pending').length;
    plan.quick=!!(api.quick&&plan.pending);
    plan.incomplete=!!(plan.pending || plan.failures || plan.stopped&&!refine);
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
        if(!r.review&&r.prefer&&!r.manual&&r.choice==='file'&&r.hits.length===1&&C.isExplicit(r.hits[0])){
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
