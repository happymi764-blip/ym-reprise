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
  function duration(raw){
    // Reject placeholders such as "0". Do not guess the unit of a short unlabelled number.
    for(const obj of [raw,raw?.metaData,raw?.metadata]){
      if(!obj)continue;
      for(const ms of [obj.durationMs,obj.duration_ms,obj.durationMillis,obj.durationMilliseconds,
        obj.durationSec*1000,obj.durationSeconds*1000,obj.duration_sec*1000,
        obj.duration>10000?obj.duration:0]){
        if((typeof ms==='number'||typeof ms==='string')&&Number.isFinite(+ms)&&+ms>0)return Math.round(+ms);
      }
    }
    return 0;
  }
  function normalize(input,extra={}){
    const raw=input?.track||input||{},old=extra||{};
    const t={...old,...raw};
    const meta=raw.metaData||raw.metadata||{};
    const linked=[raw.matchedTrack,raw.substituted].find(x=>x?.id && id(x.id)===id(raw.id))||{};
    const pick=(...values)=>values.find(x=>typeof x==='string'&&x.trim())?.trim();
    t.title=pick(raw.title,raw.name,raw.trackTitle,meta.title,linked.title,old.title);
    if(!t.version&&old.version)t.version=old.version;
    const wrapper=input?.track&&(!input.id||!raw.id||id(input.id)===id(raw.id))?input:null;
    t.durationMs=duration(raw)||duration(wrapper)||duration(linked)||duration(old);
    if(!t.albums?.length&&old.albums?.length)t.albums=old.albums;
    let list=Array.isArray(raw.artists)?raw.artists:[];
    if(!list.length&&raw.artist)list=[raw.artist];
    if(!list.length&&Array.isArray(linked.artists))list=linked.artists;
    if(!list.length&&(meta.artist||raw.ugcArtistName))list=[meta.artist||raw.ugcArtistName];
    if(!list.length)list=old.artists||[];
    t.artists=list.filter(Boolean).map((a,i)=>{
      const name=typeof a==='string'?a:pick(a.name,a.title,a.artist?.name);
      const id=a.id||a.artistId||a.artist?.id||(i===0?raw.artistId:null);
      const prior=old.artists?.find(b=>id?String(b.id)===String(id):name&&norm(b.name)===norm(name));
      return {name:name||prior?.name,id:id||prior?.id};
    });
    if(t.artists.length&&t.artists.every(a=>!a.name)&&old.artists?.some(a=>a.name)&&
      !t.artists.some(a=>a.id))t.artists=old.artists;
    return t;
  }
  const missing=t=>[!t.title&&'название',!artist(t)&&'исполнитель',!t.durationMs&&'длительность'].filter(Boolean);
  // These reports name a recording, never a replacement. Every candidate is checked again.
  const compactName=x=>norm(x).replace(/ /g,'');
  function report(t){
    const a=(t.artists||[]).map(v=>compactName(v.name)),title=norm(credits(t).title);
    if(a.includes('tfest')&&['хайп','hype','khaip','khayp'].includes(title))
      return {names:['Хайп','Hype','Khayp','Khaip'],album:'Молодость 97',artist:'T-Fest'};
    if(a.includes('bumblebeezy')&&['cook this shit up','cook this sh t up','cook this s t up'].includes(title))
      return {names:['Cook This Shit Up','Cook This Sh*t Up'],album:'Васаби 2',artist:'Bumble Beezy'};
    if(a.includes('tfest')&&title==='manager')return {names:['Manager'],album:'Выйди и зайди нормально',artist:'T-Fest'};
    if(a.includes('lildrughill')&&title==='тайная комната')return {names:['Тайная комната'],artist:'LILDRUGHILL'};
    if(a.includes('yanix')&&['трэп хата','хата'].includes(title))return {names:['Трэп хата','Хата'],artist:'Yanix'};
    return null;
  }
  function equalTitle(t,h,a,b){
    if(norm(a.title)===norm(b.title))return true;
    const known=report(t);
    return !!known && known.names.some(n=>norm(n)===norm(b.title));
  }
  function rank(t,h) {
    const marked=isExplicit(h),strong=explicitLabel.test([h.title,h.version].join(' '));
    const sameAlbum=norm(t.albums?.[0]?.title)===norm(h.albums?.[0]?.title) && !!t.albums?.[0]?.title;
    return (strong?100:0)+(marked?40:0)+(sameAlbum?5:0)+(Number(h.id)<Number(t.id)?1:0)
      -Math.abs(t.durationMs-h.durationMs)/1000;
  }
  function sameSong(t,h) {
    return !!t && !!h && Number.isFinite(+t.durationMs) && +t.durationMs>0 &&
      Number.isFinite(+h.durationMs) && +h.durationMs>0 && Math.abs(t.durationMs-h.durationMs)<=3000 &&
      sameCredits(t,h);
  }
  function sameCredits(t,h) {
    if(!t?.title||!h?.title)return false;
    const a=credits(t),b=credits(h);
    if(!norm(a.title)||!equalTitle(t,h,a,b)||a.version!==b.version)return false;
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
  function playableAlternative(t,hit) {
    return pos(hit?.id) && id(t.id)!==id(hit.id) &&
      id(t.realId||t.id)!==id(hit.realId||hit.id) && hit.available!==false &&
      hit.availableForListening!==false && hit.type!=='podcast-episode' &&
      !isClean(hit);
  }
  function alternative(t,hit){return playableAlternative(t,hit)&&sameSong(t,hit);}
  // A duration-free match is useful for listening, never for automatic replacement.
  function forReview(t,hit){
    if(t.durationMs||!artist(t)||!playableAlternative(t,hit)||!(hit.durationMs>0)||
        !Number.isFinite(+hit.durationMs)||!t.title||!hit.title)return false;
    const a=credits(t),b=credits(hit);
    if(!norm(a.title)||norm(a.title)!==norm(b.title)||a.version!==b.version)return false;
    if(sameCredits(t,hit))return true;
    // A compact card may omit artist IDs. Require every credited name in order,
    // no guest ambiguity, and no conflict between IDs present on both sides.
    const names=t.artists||[],others=hit.artists||[];
    return !a.guests.length&&!b.guests.length&&names.length>0&&names.length===others.length&&
      names.some(person=>!pos(person.id))&&names.every((person,i)=>{
        const other=others[i],name=norm(person.name);
        return !!name&&name===norm(other.name)&&pos(other.id)&&(!pos(person.id)||String(person.id)===String(other.id));
      });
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
  function fits(row,file,duration) {
    const expected=Number(row.track.durationMs||file.ms);
    if(!(duration>0 && expected>0))return false;
    if(Math.abs(duration-expected)<=tolerance(row,file))return true;
    // This catalog entry had two different edits of the same recording.
    // Only trust the known source durations for the exact title, artist and ID.
    return row.old.id==='111857721' && file.ref===row.old.id &&
      norm(row.track.title)==='скажи мне кто ты' && row.track.artists?.some(a=>String(a.id)==='8548866') &&
      Math.abs(expected-132160)<2000 &&
      (file.source==='FkCensorData' && Math.abs(duration-118378)<1500 ||
       file.source==='YMC' && Math.abs(duration-114059)<1500);
  }
  function row(item,index) {
    const old=ref(item), track={...normalize(item),id:old.id};
    const direct=track.type==='podcast-episode'?[]:Sources.entries(index,old.id);
    const files=direct.filter(f=>track.durationMs?(!f.ms||fits({old,track},f,f.ms)):f.ms>0);
    return {track,old,files,exact:files.length,file:files[0]||null,flagged:!!direct.length||isClean(track),
      hits:[],choice:'keep',note:direct.length&&!files.length?(track.durationMs?'Другая длительность в базе':'Нет длительности для сверки файла'):'',failed:false,
      state:'pending',manual:false};
  }
  function decide(r,hits,index,allowFiles,deep=false,prefer=false) {
    r.report=report(r.track);
    r.prefer=prefer;
    r.review=!r.track.durationMs;
    if(r.review){
      const manual=new Map();
      for(const h of hits)if(forReview(r.track,h)&&!index.has(id(h.id))&&!manual.has(id(h.id)))
        manual.set(id(h.id),h);
      r.hits=[...manual.values()].sort((a,b)=>Number(isExplicit(b))-Number(isExplicit(a))).slice(0,8);
    }else r.hits=candidates(r.track,hits,index,deep||prefer||!!r.report);
    const found=r.files.slice(0,r.exact);
    const add=f=>{
      if(!found.some(v=>v.key===f.key) && (!f.ms||Math.abs(f.ms-r.track.durationMs)<=5000))found.push(f);
    };
    // A new pressing may have a different ID for the same recording.
    if(Sources.plausible(r.old.id) && r.track.type!=='podcast-episode'){
      for(const h of hits){
        if(sameSong(r.track,h)){
          for(const f of Sources.entries(index,id(h.id)))add(f);
        }else if(r.review&&forReview(r.track,h)){
          // An indexed edition is excluded from the Yandex menu. Offer its
          // independently timed file for manual review without timing the original.
          for(const f of Sources.entries(index,id(h.id))){
            if(f.ref!==id(h.id)||found.some(v=>v.key===f.key))continue;
            if(f.ms&&Math.abs(f.ms-h.durationMs)>5000)continue;
            found.push({...f,ms:f.ms||h.durationMs});
          }
        }
      }
      for(const {file,info} of Sources.similar(index,r.track))if(sameSong(r.track,info))add(file);
    }
    r.files=found;r.file=found[0]||null;
    r.related=!!r.file&&!r.exact;
    return choose(r,allowFiles);
  }
  function choose(r,allowFiles,prefer=r.prefer){
    r.prefer=prefer;
    if(r.review||!r.track.durationMs){
      r.choice='keep';r.suggested=false;return r;
    }
    const marked=r.hits.filter(isExplicit);
    const reliable=r.flagged || !isExplicit(r.track) ||
      (marked.length===1 && explicitLabel.test([marked[0].title,marked[0].version].join(' ')) &&
       !explicitLabel.test([r.track.title,r.track.version].join(' ')));
    const autoFile=allowFiles&&r.file&&(r.exact||isClean(r.track)&&new Set(r.files.map(f=>f.ref)).size===1);
    // Two E marks alone cannot identify which recording was muted.
    r.choice=autoFile?'file':reliable && marked.length===1?'id:'+marked[0].id:'keep';
    r.suggested=false;
    if(prefer && r.choice==='keep'){
      const sameFileGroup=r.files.length && new Set(r.files.map(f=>f.ref)).size===1;
      const best=[...r.hits].sort((a,b)=>rank(r.track,b)-rank(r.track,a));
      if(allowFiles&&sameFileGroup)r.choice='file';
      else if(best.length && (r.report || best.length===1 ||
        rank(r.track,best[0])-rank(r.track,best[1])>=4)){
        r.choice='id:'+best[0].id;
      }
      r.suggested=r.choice!=='keep';
    }
    return r;
  }
  function selected(r) {
    if(r.choice==='local'&&r.local)return {file:r.local};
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
  return {pos,id,validId,ref,refs,same,parseIndex,isClean,isExplicit,artist,strip,credits,normalize,missing,report,rank,tolerance,fits,sameSong,sameCredits,forReview,match,candidates,row,decide,choose,selected,assertOutput,append};
})();
if (typeof module!=='undefined') module.exports=Reprise;
