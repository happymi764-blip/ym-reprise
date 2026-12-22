'use strict';
// Build reports from numeric counters and closed vocabularies. Never log whole
// API objects, exception strings, headers, paths, clipboard or profile data.
const DiagnosticLog=(()=>{
  const providers=typeof module!=='undefined'?require('./catalog.js'):Catalog;
  const core=typeof module!=='undefined'?require('./core.js'):Reprise;
  const labels=providers.sources.map(s=>s.label);
  const number=value=>Number.isSafeInteger(value)&&value>=0&&value<=2147483647?value:0;
  const oneOf=(s,keys)=>keys.includes(s)?s:'other';
  const provider=s=>s==='С компьютера'?'local':oneOf(s,labels);
  const phases=['idle','login','authorize','catalog','metadata','search','build','audio','publish'];
  const states=['running','ok','partial','stopped','error'];
  const problems=['censored','wrong','missing','playback'];
  const rowStates=['checked','pending','error','partial','skipped'];
  const amount=(obj,key,n=1)=>{obj[key]=(obj[key]||0)+n;};
  const timing=(obj,ms)=>{
    amount(obj,'count');amount(obj,'totalMs',number(ms));obj.maxMs=Math.max(obj.maxMs||0,number(ms));
  };
  const httpStatus=n=>Number.isInteger(n)&&n>=100&&n<=599?n:0;
  const routes=[
    [/^account\/status$/,'auth'],[/^search$/,'search'],[/^tracks$/,'tracks'],
    [/^tracks\/\d+\/full-info$/,'detail'],[/^albums\//,'album'],[/^artists\//,'artist'],
    [/\/likes\/tracks$/,'likes'],[/\/playlists\/list$/,'lists'],[/\/playlists\/create$/,'create'],
    [/\/playlists\/\d+$/,'playlist'],[/\/change-relative$/,'insert'],
    [/^loader\/upload-url$/,'uploadTarget'],[/^ugc\/tracks\//,'tags']
  ];
  const reasons=[
    [/Остановлено/,'stopped'],[/Время ожидания/,'timeout'],[/Аккаунт сменился/,'accountChanged'],
    [/только часть плейлиста/,'truncated'],[/плейлист изменился/,'sourceChanged'],
    [/Порядок треков/,'order'],[/владельца и приватность/,'owner'],
    [/нет треков/,'empty'],[/неполный ответ поиска|результат поиска/,'searchResponse'],
    [/превышает|размер|слишком большой/i,'size'],[/формат|контейнер/i,'format'],
    [/длительность|длительности|описанию источника/i,'duration'],
    [/преобразования|не удалось прочитать/i,'decode'],[/проверенных замен/i,'noReplacement'],
    [/пустой список|списка дорожек/,'manifest'],[/Failed to fetch|NetworkError/,'network']
  ];
  function reason(e){
    if(httpStatus(e?.status))return 'http';
    if(e?.status===0)return 'network';
    if(e?.name==='TimeoutError')return 'timeout';
    if(e?.name==='QuotaExceededError')return 'storage';
    if(e?.name==='SyntaxError')return 'syntax';
    return reasons.find(([pattern])=>pattern.test(String(e?.message||'')))?.[1]||'other';
  }
  const choice=r=>r.choice?.startsWith('id:')?'edition':r.choice?.startsWith('file')?'file':oneOf(r.choice,['local','keep']);
  function why(r,settings){
    if(r.fileError)return r.fallbackId?'fallback':'fileFailed';
    if(r.manual)return 'manual';
    if(r.choice!=='keep')return r.suggested?'suggested':'automatic';
    if(r.state!=='checked')return oneOf(r.state,rowStates);
    if(r.files.length&&!settings.files&&!r.hits.length)return 'filesDisabled';
    if(!r.files.length&&!r.hits.length)return 'noMatch';
    if(!settings.prefer)return 'autoDisabled';
    return 'ambiguous';
  }
  const id=v=>/^[1-9]\d{0,9}$/.test(String(v))?String(v):undefined;
  function mark(r,settings){
    const m={problem:oneOf(r.feedback.problem,problems),state:oneOf(r.state,rowStates),choice:choice(r),
      reason:why(r,settings),editions:r.hits.length,files:r.files.length,exact:number(r.exact),
      sourceExplicit:!!core.isExplicit(r.track),manual:!!r.manual};
    if(r.provider)m.provider=provider(r.provider);
    if(r.feedback.ids===true&&id(r.old.id)){
      m.originalId=id(r.old.id);
      const alt=r.fallbackId || (m.choice==='edition'?r.choice.slice(3):null);
      if(id(alt))m.editionId=id(alt);
    }
    return m;
  }
  function summary(plan){
    const result={};
    for(const k of ['read','checked','pending','partial','skipped','failures','cached','partialCached','retained','recovered','elapsed','byArtist','viaFallback','viaTitle','refinable','refined','extraFailures','reduced'])
      result[k]=number(plan?.[k]);
    result.quick=plan?.quick===true;
    result.catalogCount=number(plan?.index?.sources?.length??plan?.catalogCount);
    result.cacheWriteFailed=plan?.noCache===true;
    return result;
  }
  // Stored data is untrusted. Rebuild the previous checkpoint field by field.
  function previous(p){
    if(!p||p.schema!==1)return null;
    return {schema:1,phase:oneOf(p.phase,phases),state:oneOf(p.state,states),...summary(p),
      elapsedMs:number(p.elapsedMs),errors:number(p.errors),lastHttp:httpStatus(p.lastHttp),
      rateLimits:number(p.rateLimits),changed:number(p.changed),fileProblems:number(p.fileProblems)};
  }
  return class DiagnosticLog {
    constructor(){
      this.prior=null;this.storage=null;this.key=null;
      this.reset('idle');
    }
    reset(phase,settings={}){
      this.previousRun=this.prior;this.start=this.since=Date.now();this.end=null;
      this.phase=oneOf(phase,phases);this.state='running';
      this.settings={};this.configure(settings);
      this.elapsed={};this.requests={};this.catalogs={};this.audio={};this.events=[];this.errors={};
      this.retries=0;this.pauseSeconds=0;this.rateLimits=0;this.lastHttp=0;this.errorCount=0;
      this.candidates={queries:0,empty:0,filtered:0,returned:0,matched:0};
      this.lastCheckpoint=0;
    }
    configure(options){
      for(const key of ['index','files','deep','prefer','automatic','fresh','quick','refine'])
        if(typeof options[key]==='boolean')this.settings[key]=options[key];
    }
    attach(storage,uid){
      this.storage=storage;this.key='rp1.'+uid+'.diagnostic.1';
      try{this.prior=previous(JSON.parse(storage.getItem(this.key)));}catch{this.prior=null;}
      this.previousRun=this.prior;
    }
    stage(name){
      const now=Date.now();
      if(this.end===null)amount(this.elapsed,this.phase,number(now-this.since));
      else this.start+=number(now-this.end);
      this.since=now;this.phase=oneOf(name,phases);this.state='running';this.end=null;
    }
    stop(state){
      if(this.end!==null){this.state=oneOf(state,states);return;}
      this.end=Date.now();this.state=oneOf(state,states);
      amount(this.elapsed,this.phase,number(this.end-this.since));
    }
    checkpoint(plan,done,force=false){
      const now=Date.now();
      if(!this.storage||!this.key||(!force&&now-this.lastCheckpoint<15000))return;
      this.lastCheckpoint=now;
      const p=previous({schema:1,phase:this.phase,state:this.state,...summary(plan),elapsedMs:(this.end??now)-this.start,
        errors:this.errorCount,rateLimits:this.rateLimits,lastHttp:this.lastHttp,changed:done?.changed,fileProblems:done?.problems});
      this.prior=p;
      try{this.storage.setItem(this.key,JSON.stringify(p));}catch{/* Diagnostics must not block playback. */}
    }
    #event(code,detail={}){
      if(this.events.length>=80)this.events.shift();
      this.events.push({ms:number(Date.now()-this.start),phase:this.phase,code,...detail});
    }
    error(e,where='operation',line=0){
      const code=reason(e);amount(this.errors,code);this.errorCount++;
      this.#event(code,{where:oneOf(where,['operation','search','upload','audio','catalog','runtime','promise','metadata','tag','export']),
        status:httpStatus(e?.status),line:number(line)});
    }
    http(path,status,ms,failure){
      const clean=path.split('?')[0],route=routes.find(([pattern])=>pattern.test(clean))?.[1]||'other';
      const record=this.requests[route]??={statuses:{}};
      timing(record,ms);
      const code=httpStatus(status);
      amount(record.statuses,code);
      if(!code){
        const kind=oneOf(failure,['timeout','abort','json','body','fetch']);
        amount(record.noResponse??={},kind);
      }
      if(code===429)this.rateLimits++;
      if(code<200||code>=300){
        this.lastHttp=code;this.#event('requestFailed',{route,status:code,elapsedMs:number(ms)});
      }
    }
    catalog(source,count,ms,e){
      this.catalogs[provider(source)]={entries:number(count),elapsedMs:number(ms),status:e?reason(e):'ok'};
      if(e)this.error(e,'catalog');
    }
    attempt(mode,gap){
      const c=this.candidates;
      amount(c,mode==='title'?'titleRequests':mode==='extra'?'supplementalRequests':'primaryRequests');
      c.maxGapMs=Math.max(c.maxGapMs||0,number(gap));
    }
    search(total,kept,partial=false){
      const c=this.candidates;c.queries++;c.returned+=number(total);c.matched+=number(kept);
      if(partial){amount(c,'untimed');amount(c,'reviewCandidates',number(kept));}
      if(!total)c.empty++;else if(!kept)c.filtered++;
    }
    file(source,step,ms,kind='',e){
      const key=provider(source),row=this.audio[key]??={};
      const action=oneOf(step,['read','upload','reused','timeout','duration']);
      const record=row[action]??={formats:{},errors:{}};
      timing(record,ms);
      if(kind)amount(record.formats,oneOf(kind,['flac','mp3','mp4','aac','ogg','webm','unknown']));
      if(e){
        amount(record.errors,reason(e));this.error(e,step==='upload'?'upload':'audio');
        this.#event('fileFailed',{provider:key,action,reason:reason(e)});
      }
    }
    report(plan,done){
      const now=this.end??Date.now(),elapsed={...this.elapsed};
      if(this.end===null)amount(elapsed,this.phase,number(now-this.since));
      const rows={states:{},choices:{},reasons:{},missing:{title:0,artist:0,duration:0},personal:0,podcasts:0,
        exact:0,related:0,extraFailed:0,manual:0,failedFiles:0,reviewOnly:0,unavailable:0,untimedUnavailable:0,noArtistId:0};
      const marked=[];
      for(const r of plan?.rows||[]){
        amount(rows.states,oneOf(r.state,rowStates));amount(rows.choices,choice(r));amount(rows.reasons,why(r,this.settings));
        if(!core.pos(r.old.id))rows.personal++;
        else if(r.track.type==='podcast-episode')rows.podcasts++;
        else {
          if(!r.track.title)rows.missing.title++;
          if(!core.artist(r.track))rows.missing.artist++;
          if(!r.track.durationMs)rows.missing.duration++;
          if(!r.track.artists?.length||r.track.artists.some(a=>!core.pos(a.id)))rows.noArtistId++;
          if(r.track.available===false||r.track.availableForListening===false){
            rows.unavailable++;
            if(!r.track.durationMs)rows.untimedUnavailable++;
          }
          if(r.review&&(r.files.length||r.hits.length))rows.reviewOnly++;
        }
        if(r.exact)rows.exact++;if(r.related)rows.related++;if(r.manual)rows.manual++;
        if(r.track.extraFailed)rows.extraFailed++;if(r.fileError)rows.failedFiles++;
        if(r.feedback)marked.push(mark(r,this.settings));
      }
      const browser=Number(/(?:Edg|Chrome)\/(\d+)/.exec(globalThis.navigator?.userAgent||'')?.[1]);
      const build=done?{changed:number(done.changed),files:number(done.files),problems:number(done.problems),
        fallback:number(done.fallback),reused:done.reused===true}:null;
      return {schema:1,app:'Reprise',version:'0.4.3',browserMajor:number(browser),phase:this.phase,state:this.state,
        elapsedMs:number(now-this.start),phaseMs:elapsed,settings:this.settings,scan:summary(plan),rows,build,
        requests:this.requests,retries:this.retries,pauseSeconds:this.pauseSeconds,rateLimits:this.rateLimits,
        search:this.candidates,catalogs:this.catalogs,audio:this.audio,errors:this.errors,recent:this.events,
        previous:this.previousRun||null,marked};
    }
  };
})();
if(typeof module!=='undefined')module.exports=DiagnosticLog;
