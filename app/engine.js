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
    this.progress('Читаю плейлист',0,1);
    const pl=await api.source(src);
    const rows=(pl.tracks||[]).map(item=>C.row(item,index));
    if (!rows.length) throw Error('В этом плейлисте нет треков.');
    const want=r=> C.pos(r.old.id) && r.track.title && C.artist(r.track) &&
      (r.flagged || opts.deep && !C.isExplicit(r.track)) && !(opts.files && r.file && !C.isClean(r.track));
    const total=rows.filter(want).length;
    let done=0,failures=0;
    const cache=new Map();
    for (const r of rows) {
      api.check();
      let hits=[];
      if (want(r)) {
        this.progress('Ищу другие издания',++done,total);
        if(!cache.has(r.old.id)) {
          if(done>1) await api.pause(400);
          try {cache.set(r.old.id,await api.search(r.track));}
          catch(e){
            api.check();
            if([401,403,429].includes(e.status) || ++failures>=3) throw e;
            r.note='Поиск не ответил';r.failed=true;
          }
        }
        hits=cache.get(r.old.id)||[];
      }
      C.decide(r,hits,index,opts.files);
    }
    return {src:String(src),name:String(src)==='3'?'Мне нравится':pl.title,rows,failures};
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
    const {api}=this, {src,rows}=plan;
    const need=new Map(rows.filter(r=>r.choice==='file' && r.file).map(r=>[r.file.key,r]));
    const ready=new Map(), problems=new Map();
    if(!need.size) return {ready,problems};
    let folder=await this.existing(this.get('folder'),src);
    let known=this.get('files')||{};
    const present=new Set(folder?C.refs(folder).map(t=>t.id):[]);
    const pendingFiles=new Map();
    let count=0;
    for(const [key,r] of need){
      this.progress('Проверяю и загружаю файлы',++count,need.size);
      api.check();
      if(known[key] && present.has(known[key])) {pendingFiles.set(key,known[key]);continue;}
      let b64;
      try{b64=await this.audio(r);}
      catch(e){problems.set(key,e.message||'Файл недоступен');continue;}
      api.check();
      if(!folder) {
        folder=await api.create('Reprise · Файлы',src);
        this.put('folder',folder.kind);
      }
      const id=await api.upload(folder.kind,r,b64);
      known[key]=id;this.put('files',known);
      pendingFiles.set(key,id);
      await api.pause(450);
    }
    // Never insert a file until the music service has finished processing it.
    for(let attempt=0;pendingFiles.size && attempt<15;attempt++) {
      if(attempt) await api.pause(2200);
      api.check();
      this.progress('Яндекс обрабатывает аудио',need.size-pendingFiles.size,need.size);
      const tracks=await api.tracks([...pendingFiles.values()]);
      for(const [key,id] of pendingFiles){
        const t=tracks.get(id);
        if(!t|| t.state==='processing'||t.available===false || t.availableForListening===false)continue;
        if(!t.durationMs)continue;
        const r=need.get(key);
        const oldDuration=r.track.durationMs||r.file.ms;
        if(Math.abs(t.durationMs-oldDuration)>5000) problems.set(key,'Длительность после загрузки не совпала');
        else {
          if(!present.has(id)) {
            try {await api.tag(id,r.track);}
            catch(e){api.check();if([401,403,429].includes(e.status))throw e;r.note='Теги файла оставлены как есть';}
          }
          ready.set(key,{id});
        }
        pendingFiles.delete(key);
      }
    }
    for(const [key] of pendingFiles) problems.set(key,'Яндекс ещё не обработал файл');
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
    const {ready,problems}=await this.filesFor(plan);
    const want=rows.map(r=>{
      const to=C.selected(r);
      if(!to.file) return to;
      if(problems.has(to.file.key)){r.note=problems.get(to.file.key);r.failed=true;}
      return ready.get(to.file.key)||r.old;
    });
    const changed=want.reduce((n,t,i)=>n+(t.id!==before[i].id?1:0),0);
    if(!changed) throw Error('Проверенных замен пока нет. Итоговая копия не создана. Проверь причины в списке.');
    api.check();
    if(ready.size){await api.auth();await checkSource();}
    this.progress('Сверяю с прошлой сборкой',0,1);
    const old=this.get('output.'+src);
    const result=(pl,reused)=>({pl,changed,reused,problems:problems.size,files:ready.size});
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
