/* Pure matching and playlist planning. No network, credentials or browser API. */
'use strict';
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
    const items = new Map();
    if (!Array.isArray(doc?.sources)) throw Error('Неизвестный формат списка замен.');
    for (const part of doc.sources) {
      for (const group of part.tracksStorages || []) {
        const m = /^raw\.githubusercontent\.com\/fcensor-data\/FkCensorData_(\d{2,3})\/refs\/heads\/main\/tracks\/%%$/.exec(group.urlTemplate);
        if (!m || !Array.isArray(group.trackIds)) continue;
        for (const item of group.trackIds) {
          const key = String(item?.id ?? item);
          if (!pos(key)) continue;
          const ms = Number(item.durationMs);
          const v = pos(item.v) ? String(item.v) : '';
          const path = 'fcensor-data/FkCensorData_'+m[1]+'/refs/heads/main/tracks/'+key;
          items.set(key,{url:'https://raw.githubusercontent.com/'+path+(v?'?v='+v:''),
            key:m[1]+'/'+key+'@'+v, ms:ms>0 && ms<3600000 ? ms : 0});
        }
      }
    }
    if (!items.size) throw Error('В списке замен нет подходящих записей.');
    return items;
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
  function identity(t) {
    const version = strip('T - '+(t.version||''));
    return norm(strip(t.title))+'|'+norm(version);
  }
  function match(t, hit) {
    if (!pos(hit?.id) || id(t.id)===id(hit.id) || hit.available===false || hit.availableForListening===false ||
        hit.type==='podcast-episode' || !hit.title || !isExplicit(hit) || isClean(hit)) return false;
    if (!t.durationMs || !hit.durationMs || Math.abs(t.durationMs-hit.durationMs)>3000 ||
        identity(t)!==identity(hit) || !norm(strip(t.title))) return false;
    const a=t.artists||[], b=hit.artists||[];
    return a.length>0 && a.length===b.length && a.every((v,i)=>pos(v.id) && String(v.id)===String(b[i]?.id));
  }
  function candidates(t, hits, index) {
    const seen=new Set();
    return hits.filter(h=>{
      if (!match(t,h) || seen.has(id(h.id)) || index.has(id(h.id))) return false;
      seen.add(id(h.id)); return true;
    }).sort((x,y)=> Math.abs(t.durationMs-x.durationMs)-Math.abs(t.durationMs-y.durationMs));
  }
  function row(item, index) {
    const track = item.track || item, old = ref(item), file=index.get(old.id);
    const ok = !!file && (!file.ms || !track.durationMs || Math.abs(file.ms-track.durationMs)<=5000);
    return {track,old,file:ok?file:null, flagged:!!file||isClean(track),
      hits:[], choice:'keep', note:file&&!ok?'Другая длительность в базе':'', failed:false};
  }
  function decide(r, hits, index, allowFiles) {
    r.hits = candidates(r.track,hits,index);
    r.choice = r.hits.length===1 ? 'id:'+r.hits[0].id :
      r.file && allowFiles ? 'file' : 'keep';
    return r;
  }
  function selected(r) {
    if (r.choice==='file' && r.file) return {file:r.file};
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
  return {pos,id,validId,ref,refs,same,parseIndex,isClean,isExplicit,artist,strip,match,candidates,row,decide,selected,assertOutput,append};
})();
if (typeof module!=='undefined') module.exports=Reprise;
