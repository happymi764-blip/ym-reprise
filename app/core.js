/* Pure matching and playlist planning. No network, credentials or browser API. */
'use strict';
const Sources=typeof module!=='undefined'?require('./catalog.js'):Catalog;
const Reprise = (() => {
  const pos = x => /^[1-9]\d{0,18}$/.test(String(x));
  const id = x => String(x ?? '').split(':')[0];
  const validId = s => pos(s) || /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(String(s));
  const ref = item => {
    const track = item.track || item;
    const t = id(item.id ?? track.id);
    const a = item.albumId ?? track.albums?.[0]?.id;
    if (!validId(t)) throw Error('Яндекс вернул запись без распознаваемого номера. Сборка остановлена.');
    return pos(a) ? {id:t, albumId:String(a)} : {id:t};
  };
  function refs(list) {
    if (!Array.isArray(list?.tracks) && list?.trackCount !== 0)
      throw Error('Яндекс не прислал список треков.');
    const all = (list.tracks || []).map(ref);
    if (list.trackCount != null && +list.trackCount !== all.length)
      throw Error('Яндекс прислал только часть плейлиста. Повтори проверку позже.');
    if (all.length > 10000) throw Error('Слишком много треков для одного плейлиста.');
    return all;
  }
  const same = (a,b) => a.length === b.length && a.every((t,i)=>t.id === b[i]?.id);
  function parseIndex(doc) {
    const index=Sources.merge([Sources.parse(doc)]);
    return new Map([...index].map(([id,files])=>[id,files[0]]));
  }
  const cleanLabel = /(?:^|[^\p{L}\p{N}])(?:clean(?: version| edit)?|censored|без мата|без ненормативной лексики|с цензурой|цензурная версия|radio edit|радиоверсия)(?=$|[^\p{L}\p{N}])/iu;
  const explicitLabel = /(?:^|[^\p{L}\p{N}])(?:explicit(?: version)?|uncensored|dirty version|без цензуры|с матом)(?=$|[^\p{L}\p{N}])/iu;
  const norm = x => String(x||'').toLowerCase().normalize('NFKC').replace(/ё/g,'е')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  function strip(s) {
    return String(s||'').replace(/(?:[\[(]|\s+[-–—]\s+)\s*(?:clean(?: version| edit)?|censored|с цензурой|без мата|без ненормативной лексики|цензурная версия|radio edit|радиоверсия|explicit(?: version)?|uncensored|dirty version|без цензуры|с матом)\s*[)\]]?\s*$/iu,'').trim();
  }
  const tag = t => [t.title,t.version, t.albums?.[0]?.title,t.albums?.[0]?.version].filter(Boolean).join(' ');
  const isClean = t => t.contentWarning==='clean' || cleanLabel.test(tag(t));
  const isExplicit = t => t.explicit===true || t.contentWarning==='explicit' || explicitLabel.test(tag(t));
  const artist = t => (t.artists||[]).map(a=>a.name || a.title).filter(Boolean).join(', ') || t.artist || '';
  // Some releases list a guest in the title, others in the artists array.
  function credits(t){
    const guests=[];
    const extract=(s)=>{
      const raw=strip(s);
      const m=raw.match(/^(?:(.*?)\s+)?(?:[([]\s*)?(?:feat(?:uring)?|ft)\.?\s+([^()[\]]+?)[)\]]?$/iu);
      if(!m)return raw;
      guests.push(...m[2].split(/\s*(?:,|&|\s+(?:и|x|and)\s+)\s*/iu));
      return strip(m[1]);
    };
    const title=extract(t.title);
    const version=extract(t.version);
    return {title,guests,version:norm(strip('T - '+version))};
  }
  function sameSong(t,h) {
    if(!t?.title || !h?.title || !Number.isFinite(+t.durationMs) || !(+t.durationMs>0) ||
       !Number.isFinite(+h.durationMs) || !(+h.durationMs>0) || Math.abs(t.durationMs-h.durationMs)>3000)return false;
    const a=credits(t),b=credits(h);
    if(!norm(a.title)||norm(a.title)!==norm(b.title)||a.version!==b.version)return false;
    const ids=x=>Array.isArray(x.artists)?x.artists.map(a=>String(a?.id)).sort():[];
    const left=ids(t),right=ids(h);
    if(!left.length||!right.length||!left.every(pos)||!right.every(pos))return false;
    const equal=left.join('/')===right.join('/');
    if(!a.guests.length&&!b.guests.length)return equal;
    if(!equal && String(t.artists[0].id)!==String(h.artists[0].id))return false;
    const names=(x,c)=>[...new Set([...x.artists.map(i=>i.name),...c.guests]
      .map(n=>norm(n).replace(/ /g,'')))].sort();
    const x=names(t,a),y=names(h,b);
    if(!x.length||x.includes('')||x.join('/')!==y.join('/'))return false;
    // A guest annotation may supply absent IDs, never override conflicting IDs.
    return equal || left.every(i=>right.includes(i)) || right.every(i=>left.includes(i));
  }
  function alternative(t, hit) {
    return pos(hit?.id) && id(t.id)!==id(hit.id) && hit.available!==false &&
      hit.availableForListening!==false && hit.type!=='podcast-episode' &&
      !isClean(hit) && sameSong(t,hit);
  }
  const match=(t,hit)=>alternative(t,hit)&&isExplicit(hit);
  function candidates(t,hits,index,includeUnmarked=false) {
    const seen=new Set();
    return hits.filter(h=>{
      if (!(includeUnmarked?alternative(t,h):match(t,h)) || seen.has(id(h.id)) || index.has(id(h.id))) return false;
      seen.add(id(h.id));return true;
    }).sort((x,y)=> Number(isExplicit(y))-Number(isExplicit(x)) ||
      Math.abs(t.durationMs-x.durationMs)-Math.abs(t.durationMs-y.durationMs));
  }
  function tolerance(row,file) {
    // Same numeric recording, different intro/outro. Keep other editions strict.
    const ms=Number(row.track.durationMs||file.ms||0);
    return file.ref===row.old.id
      ? Math.min(12000,Math.max(5000,Math.round(ms*0.04))) : 5000;
  }
  function row(item,index) {
    const old=ref(item), track={...(item.track || item),id:old.id};
    const direct=track.type==='podcast-episode'?[]:Sources.entries(index,old.id);
    const files=direct.filter(f=>!f.ms||!track.durationMs||Math.abs(f.ms-track.durationMs)<=tolerance({old,track},f));
    return {track,old,files,exact:files.length,file:files[0]||null,flagged:!!direct.length||isClean(track),
      hits:[],choice:'keep',note:direct.length&&!files.length?'Другая длительность в базе':'',failed:false,
      state:'pending',manual:false};
  }
  function decide(r,hits,index,allowFiles,deep=false) {
    r.hits=candidates(r.track,hits,index,deep);
    const found=r.files.slice(0,r.exact);
    const add=f=>{
      if(!found.some(v=>v.key===f.key) && (!f.ms||Math.abs(f.ms-r.track.durationMs)<=5000))found.push(f);
    };
    // A new pressing may have a different ID for the same recording.
    if(Sources.plausible(r.old.id) && r.track.type!=='podcast-episode'){
      for(const h of hits)if(sameSong(r.track,h))
        for(const f of Sources.entries(index,id(h.id)))add(f);
      for(const {file,info} of Sources.similar(index,r.track))if(sameSong(r.track,info))add(file);
    }
    r.files=found;r.file=found[0]||null;
    r.related=!!r.file&&!r.exact;
    return choose(r,allowFiles);
  }
  function choose(r,allowFiles){
    const marked=r.hits.filter(isExplicit);
    const reliable=r.flagged || !isExplicit(r.track) ||
      (marked.length===1 && explicitLabel.test([marked[0].title,marked[0].version].join(' ')) &&
       !explicitLabel.test([r.track.title,r.track.version].join(' ')));
    const autoFile=allowFiles&&r.file&&(r.exact||isClean(r.track)&&new Set(r.files.map(f=>f.ref)).size===1);
    // Two E marks alone cannot identify which recording was muted.
    r.choice=autoFile?'file':reliable && marked.length===1?'id:'+marked[0].id:'keep';
    return r;
  }
  function selected(r) {
    if (r.choice==='file' && r.file) return {file:r.file};
    if (r.choice.startsWith('file:')) {
      const file=r.files.find(f=>'file:'+f.key===r.choice);
      if(file)return {file};
    }
    const track=r.hits.find(t=>r.choice==='id:'+t.id);
    return track?ref(track):r.old;
  }
  // Only append to a new target or a verified, incomplete run of this app.
  function assertOutput(list, user, kind, source) {
    if (!pos(user) || !pos(kind) || +kind<1000 || String(kind)===String(source) ||
      String(list.kind)!==String(kind) || String(list.owner?.uid)!==String(user) || list.visibility!=='private')
      throw Error('Не удалось подтвердить владельца и приватность копии. Запись остановлена.');
  }
  async function append(api,kind,source,want,progress) {
    let cur=await api.playlist(kind);
    const check = (list,n) => {
      assertOutput(list,api.uid,kind,source);
      const got=refs(list);
      if (got.length> want.length || (n!==undefined && got.length!==n) ||
        !same(got,want.slice(0,got.length))) throw Error('Порядок треков в копии изменился. Запись остановлена.');
      return got.length;
    };
    let at=check(cur);
    while (at<want.length) {
      if (!Number.isSafeInteger(Number(cur.revision)) || Number(cur.revision)<0)
        throw Error('Яндекс не прислал номер версии плейлиста.');
      const batch=want.slice(at,at+100);
      progress(at,want.length);
      await api.insert(kind,cur.revision,at,batch);
      at+=batch.length;
      cur=await api.playlist(kind);
      check(cur,at);
    }
    return cur;
  }
  return {pos,id,validId,ref,refs,same,parseIndex,isClean,isExplicit,artist,strip,credits,tolerance,sameSong,match,candidates,row,decide,choose,selected,assertOutput,append};
})();
if (typeof module!=='undefined') module.exports=Reprise;
