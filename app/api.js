'use strict';
const ProviderList=typeof module!=='undefined'?require('./catalog.js'):Catalog;
const R = typeof module!=='undefined'?require('./core.js'):Reprise;
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
let seq=0;
const pending = new Map();
function native(op,detail={},timeout=55000) {
  return new Promise((resolve,reject)=>{
    if(!globalThis.chrome?.webview) return reject(Error('Распакуй архив полностью и открой Reprise.exe.'));
    const id=++seq;
    const timer=setTimeout(()=>{
      pending.delete(id);
      reject(Error('Время ожидания истекло. Проверь соединение и запусти проверку заново.'));
    },timeout);
    pending.set(id,result=>{
      clearTimeout(timer);
      if(result.error) reject(Error(result.error)); else resolve(result.reply ?? result);
    });
    globalThis.chrome.webview.postMessage({op,id,...detail});
  });
}
globalThis.chrome?.webview?.addEventListener('message',e=>{
  const finish=pending.get(e.data?.id);
  if (finish) {pending.delete(e.data.id);finish(e.data);}
});
function httpError(status) {
  const msg={
    0:'Сервис не ответил. Открой Яндекс Музыку и проверь, что сайт доступен.',
    400:'Яндекс отклонил запрос. Возможно, формат данных изменился.',
    401:'Войди в Яндекс Музыку в окне приложения.',
    403:'Яндекс запретил операцию. Проверь вход и доступность музыки в аккаунте.',
    404:'Яндекс не нашёл запрошенный трек или плейлист.',
    409:'Плейлист изменился во время сборки. Обнови список.',
    412:'Плейлист изменился во время сборки. Обнови список.',
    429:'Яндекс ограничил частоту запросов. Повтори проверку позже.'
  };
  const err=Error(msg[status] || ('Ошибка Яндекс Музыки (HTTP '+status+').'));
  err.status=status; return err;
}
class MusicApi {
  constructor(send=native,pause=wait) {this.send=send;this.pause=pause;this.uid='';this.stopped=false;this.resetQueue();}
  check(){if(this.stopped) throw Error('Остановлено. Уже записанные треки останутся в приватных плейлистах.');}
  // Keep the service's explicit backoff independent from transport errors.
  observeSearch(status){
    if(status!==0&&status!==200)return;
    this.recentSearch.push(status);
    if(this.recentSearch.length>12)this.recentSearch.shift();
    if(status===0){
      this.goodReads=0;
      if(this.recentSearch.filter(x=>x===0).length>=3){
        this.networkGap=Math.min(275,this.networkGap+55);
        this.nextQuery=Math.max(this.nextQuery,Date.now()+this.networkGap);
      }
    }else if(++this.goodReads>=12){
      this.goodReads=0;
      this.networkGap=Math.max(165,this.networkGap-35);
    }
  }
  async call(path,method='GET',body=null,format='form',mode='standard') {
    this.check();
    const q={path,method,body,format},search=path.startsWith('search?');
    const request=async()=>{
      const start=Date.now();
      let result;
      try{result=await this.send('music',{q});return result;}
      finally{
        if(search){
          this.observeSearch(result?.status);
          this.diag?.attempt?.(mode,this.networkGap);
        }
        this.diag?.http(path,result?.status,Date.now()-start,result?.failure);
      }
    };
    let result=await request();
    // Retry only idempotent reads. All search attempts share the same paced queue.
    // Reserve the third attempt for a different title-only query.
    const retryLimit=method!=='GET'||mode==='extra'||mode==='title'?0:search&&mode!=='primary'?2:1;
    for(let attempt=0;attempt<retryLimit;attempt++){
      if(result.status!==0&&(attempt>0||!(result.status>=500)))break;
      if(search&&(this.quick||this.halt||attempt>0&&this.networkGap>165))break;
      const delay=search&&result.status===0?(attempt?1600:450):1200;
      if(result.retryAfter>0&&result.retryAfter*1000>delay)break;
      await this.pause(delay);
      this.check();
      if(search)await this.slot();
      if(this.diag)this.diag.retries++;
      result=await request();
    }
    if (!(result.status>=200 && result.status<300)) throw Object.assign(httpError(result.status),{retryAfter:result.retryAfter});
    const d=result.data;
    return d && typeof d.result==='object' && d.result!==null ? d.result : d;
  }
  async auth() {
    const s=await this.call('account/status');
    const a=s?.account;
    if (!R.pos(a?.uid)) throw httpError(401);
    if (this.uid && this.uid!==String(a.uid)) throw Error('Аккаунт сменился. Обнови список плейлистов.');
    this.uid=String(a.uid);
    return a.displayName || a.login || ('Профиль '+this.uid);
  }
  path(s) {
    if(!R.pos(this.uid)) throw httpError(401);
    return 'users/'+this.uid+'/playlists/'+s;
  }
  list(){return this.call(this.path('list'));}
  async playlist(kind, rich=false) {
    if(!R.pos(kind)) throw Error('Некорректный номер плейлиста.');
    const read=async flag=>{
      const p=await this.call(this.path(kind)+'?richTracks='+flag+'&_t='+Date.now());
      if(String(p?.kind)!==String(kind) || (p.owner?.uid && String(p.owner.uid)!==this.uid))
        throw Error('Яндекс вернул другой плейлист.');
      return p;
    };
    let p=await read(rich);
    const incomplete=()=>!Array.isArray(p.tracks) ? p.trackCount!==0 :
      p.trackCount!=null && +p.trackCount!==p.tracks.length;
    if(incomplete() && rich){
      const compact=await read(false);
      p={...compact,trackCount:compact.trackCount??p.trackCount};
    }
    if(incomplete() && String(kind)==='3' && p.trackCount!=null){
      const library=await this.call('users/'+this.uid+'/likes/tracks');
      const tracks=library?.library?.tracks;
      if(Array.isArray(tracks)&&tracks.length===+p.trackCount) p={...p,tracks};
    }
    R.refs(p);
    return p;
  }
  async source(kind,progress=()=>{},index=new Map(),{resume,recent}={}){
    const p=await this.playlist(kind,true);
    if(resume&&!R.same(R.refs(p),resume.rows.map(r=>r.old)))
      throw Error('Исходный плейлист изменился. Нажми «Заново без кэша».');
    const records=new Map();
    const items=(p.tracks||[]).filter((_,i)=>!resume||['pending','error'].includes(resume.rows[i].state));
    for(const item of items){
      const key=R.ref(item).id;
      const outer=item.track&&(!item.track.id||R.id(item.track.id)===key)
        ?R.normalize({...item,track:null},records.get(key)):records.get(key);
      const t=R.normalize(item,outer);
      t.id=key;records.set(key,t);
    }
    const numeric=[...records.keys()].filter(id=>R.pos(id)&&records.get(id).type!=='podcast-episode');
    const needs=id=>{
      const t=records.get(id);
      return R.missing(t).length||!t.artists?.every(a=>R.pos(a.id));
    };
    const pending=()=>numeric.filter(needs);
    const initial=pending(),wanted=new Set(initial);
    if(!initial.length){
      for(const item of items){
        const key=R.ref(item).id;
        if(R.pos(key)&&R.missing(R.normalize(item)).length)item.track=records.get(key);
      }
      return p;
    }
    const update=(entry,fallbackId)=>{
      const value=entry?.track||entry;
      if(!value)return;
      const key=R.id(value.id||entry?.id||fallbackId);
      if(!records.has(key)||!needs(key))return;
      const before=records.get(key),after=R.normalize(entry,before);
      after.id=key;
      if(R.missing(after).length<=R.missing(before).length)records.set(key,after);
    };
    const show=()=>progress('Восстанавливаю данные треков',initial.length-pending().length,initial.length);
    show();
    const optional=async fn=>{
      try{return await fn();}
      catch(e){
        this.check();
        if([401,403,429].includes(e.status))throw e;
        if(!e.deferred)this.diag?.error(e,'metadata');
        return null;
      }
    };
    // The compact playlist and the track endpoint sometimes omit different fields.
    for(let i=0;i<initial.length;i+=80){
      const hit=await optional(()=>this.tracks(initial.slice(i,i+80)));
      if(hit)for(const [key,t] of hit)update(t,key);
      show();
    }
    const rest=pending();
    for(let i=0;i<rest.length;i+=50){
      const keys=rest.slice(i,i+50);
      const res=await optional(()=>this.call('tracks','POST',{'track-ids':keys,'with-positions':'true'}));
      const list=Array.isArray(res)?res:res?.tracks;
      if(Array.isArray(list))for(const entry of list)update(entry);
      show();
    }
    // A cheap batch refresh can supply a newly available duration. Avoid repeating
    // individual detail calls for recently searched cards still missing the same field.
    const remaining=()=>this.quick?[]:pending().filter(key=>!recent?.(records.get(key)));
    if(remaining().length&&index.sources?.length){
      const meta=await optional(readCatalogMetadata);
      if(meta)for(const key of remaining()){
        const info=meta.get(key);
        if(!info)continue;
        const before=records.get(key);
        const available=before.artists?.filter(a=>R.pos(a.id))||[];
        if(available.some(a=>!info.artists.some(b=>String(b.id)===String(a.id))))continue;
        const t=R.normalize(before,info);
        if(!R.artist(t))t.artists=info.artists;
        records.set(key,t);
      }
      show();
    }
    if(remaining().length){
      const ids=new Set(remaining()),albums=new Map();
      for(const item of items){
        const {id,albumId}=R.ref(item);
        if(!ids.has(id))continue;
        const album=albumId||records.get(id).albums?.[0]?.id;
        if(R.pos(album)){
          if(!albums.has(String(album)))albums.set(String(album),[]);
          albums.get(String(album)).push(id);
        }
      }
      for(const [album,trackIds] of albums){
        if(this.quick)break;
        if(!trackIds.some(needs))continue;
        const list=await optional(()=>this.albumTracks(album));
        for(const entry of list||[])update(entry);
        show();
      }
      for(const id of remaining()){
        if(this.quick)break;
        this.check();
        if(!needs(id))continue;
        const detail=await optional(()=>this.fullInfo(id));
        const exact=item=>R.id(item?.track?.id??item?.id)===id;
        if(exact(detail))update(detail);
        for(const entry of [detail?.track?.matchedTrack,detail?.track?.substituted,
          ...(Array.isArray(detail?.alsoInAlbums)?detail.alsoInAlbums:[])]){
          if(needs(id)&&exact(entry))update(entry);
        }
        // A detail response sometimes supplies an album that the playlist lacked.
        const album=records.get(id).albums?.[0]?.id;
        if(needs(id)&&R.pos(album)&&!albums.has(String(album))){
          albums.set(String(album),[id]);
          const list=await optional(()=>this.albumTracks(album));
          for(const item of list||[])update(item);
        }
        show();
      }
    }
    let recovered=0;
    for(const item of items){
      const key=R.ref(item).id;
      if(!R.pos(key)||(item.track||item).type==='podcast-episode')continue;
      if(!wanted.has(key)&&!R.missing(R.normalize(item)).length)continue;
      const record=records.get(key);
      if(R.missing(R.normalize(item)).length&&!R.missing(record).length)recovered++;
      item.track=record;
    }
    p.recovered=recovered;
    return p;
  }
  async tracks(ids) {
    const known=new Map();
    for(let i=0;i<ids.length;i+=80) {
      this.check();
      const chunk=ids.slice(i,i+80);
      if(!chunk.every(R.validId)) throw Error('Некорректный номер трека.');
      const data=await this.call('tracks?track-ids='+chunk.join(','));
      const list=Array.isArray(data)?data:data?.tracks;
      if (!Array.isArray(list)) throw Error('Нет данных о версиях треков.');
      for(const row of list){
        const t=row?.track||row;
        if(t?.id)known.set(R.id(t.id),R.normalize(row));
      }
    }
    return known;
  }
  resetQueue(){
    this.tail=Promise.resolve();this.nextQuery=0;this.spacing=165;
    this.networkGap=165;this.goodReads=0;this.recentSearch=[];
    this.artistGroups=new Map();this.discographies=new Map();
    this.details=new Map();this.cooling=null;this.halt=false;this.albums=new Map();this.artists=new Map();
  }
  async slot(){
    const before=this.tail;
    let unlock;
    this.tail=new Promise(resolve=>{unlock=resolve;});
    try{
      await before;
      if(this.cooling)await this.cooling;
      this.check();
      const delay=this.nextQuery-Date.now();
      if(delay>0)await this.pause(delay);
      if(this.cooling)await this.cooling;
      this.check();
      if(this.halt||this.quick)throw Object.assign(Error('Проверка приостановлена'),{deferred:true});
      this.nextQuery=Date.now()+Math.max(this.spacing,this.networkGap);
    }finally{unlock();}
  }
  async throttle(seconds,notice){
    if(!this.cooling){
      if(this.diag)this.diag.pauseSeconds+=seconds;
      this.spacing=Math.min(1400,this.spacing*2);
      this.cooling=(async()=>{
        for(let s=seconds;s>0;s--){this.check();if(this.quick)break;notice(s);await this.pause(1000);}
      })().finally(()=>{this.cooling=null;});
    }
    await this.cooling;
  }
  async limited(path,notice=()=>{},mode='standard'){
    for(let tries=0;;tries++){
      await this.slot();
      try{return await this.call(path,'GET',null,'form',mode);}
      catch(e){
        if(e.status!==429)throw e;
        const seconds=Math.max(15*(tries+1),Number(e.retryAfter)||0);
        if(tries>=2||seconds>120){this.halt=true;throw e;}
        await this.throttle(seconds,notice);
      }
    }
  }
  async albumTracks(id,notice){
    if(!R.pos(id))return [];
    const key=String(id);
    if(!this.albums.has(key)){
      const result=this.limited('albums/'+id+'/with-tracks',notice).then(album=>{
        if(!album||String(album.id)!==key)return [];
        const data=(Array.isArray(album.volumes)?album.volumes.flat():album.tracks||[]);
        return data.filter(t=>t?.id).map(t=>R.normalize({...t,albums:t.albums?.length?t.albums:
          [{id:key,title:album.title,version:album.version}]}));
      }).catch(e=>{this.albums.delete(key);throw e;});
      this.albums.set(key,result);
    }
    return this.albums.get(key);
  }
  async fullInfo(id,notice){
    if(!R.pos(id))return null;
    const key=String(id);
    if(!this.details.has(key)){
      const job=this.limited('tracks/'+key+'/full-info',notice).catch(e=>{this.details.delete(key);throw e;});
      this.details.set(key,job);
    }
    return this.details.get(key);
  }
  async releasesFor(artist,notice){
    const key=String(artist);
    if(!R.pos(key))return [];
    if(!this.artists.has(key)){
      const request=(async()=>{
        const out=[];
        for(let page=0;page<8;page++){
          const data=await this.limited('artists/'+key+'/tracks?page='+page+'&page-size=100',notice);
          const list=data?.tracks;
          if(!Array.isArray(list)||!list.length)break;
          out.push(...list.map(t=>R.normalize(t)));
          if(list.length<100 || (data.pager?.total && out.length>=data.pager.total))break;
        }
        return out;
      })().catch(e=>{this.artists.delete(key);throw e;});
      this.artists.set(key,request);
    }
    return this.artists.get(key);
  }
  prepareSearch(tracks){
    // Count distinct uncached recordings, not repeated playlist positions.
    for(const t of tracks){
      const artist=String(t.artists?.[0]?.id);
      if(!R.pos(artist)||!t.durationMs||R.report(t)||R.isClean(t))continue;
      if(!this.artistGroups.has(artist))this.artistGroups.set(artist,[]);
      this.artistGroups.get(artist).push(t);
    }
  }
  async artistMatches(track,notice,fallback=false){
    const artist=String(track.artists?.[0]?.id),group=this.artistGroups.get(artist);
    const count=group?.length||0;
    if(!track.durationMs||!R.pos(artist)||R.report(track)||R.isClean(track)||(!fallback&&count<5&&!this.discographies.has(artist)))return null;
    if(!this.discographies.has(artist)){
      const maxPages=Math.min(8,Math.max(1,Math.floor(count/2)));
      const read=async()=>{
        const byId=new Map();
        let total;
        for(let page=0;page<maxPages;page++){
          const response=await this.limited('artists/'+artist+'/tracks?page='+page+'&page-size=100',notice,'extra');
          const list=response?.tracks,pager=response?.pager,n=Number(pager?.total);
          if(!Number.isSafeInteger(n)||n<1||n>100*maxPages||!Array.isArray(list)||!list.length||
             (page&&n!==total)||(pager.page!=null&&+pager.page!==page))return null;
          total=n;
          for(const item of list){
            const t=R.normalize(item),id=R.id(t.id);
            if(!R.pos(id)||byId.has(id)||!t.title||!t.durationMs||!t.artists.some(a=>String(a.id)===artist))return null;
            byId.set(id,t);
          }
          if(byId.size===total){
            // Keep only matching cards across artists, not the entire catalog.
            const results=new Map();
            for(const t of group||[track]){
              if(!R.sameSong(t,byId.get(R.id(t.id))))continue;
              const hits=[];
              for(const candidate of byId.values())if(R.sameSong(t,candidate))hits.push(candidate);
              results.set(t,hits);
            }
            return results;
          }
          if(byId.size>total)return null;
        }
        return null;
      };
      // A missing or truncated discography never counts as a completed search.
      this.discographies.set(artist,read().catch(e=>{
        if(this.stopped||e.deferred||[401,403,429].includes(e.status))throw e;
        return null;
      }));
    }
    const matches=await this.discographies.get(artist);
    return matches?.get(track)||null;
  }
  async search(track,deep=false,notice=()=>{},direct=false,refine=null) {
    const report=R.report(track);
    const retryOnly=refine&&!report&&Number.isInteger(refine.mask)&&refine.mask>=1&&refine.mask<=3;
    const grouped=!refine&&await this.artistMatches(track,notice);
    if(grouped){
      track.searchMethod='artist';
      return grouped;
    }
    const primary=track.artists?.[0]?.name || R.artist(track);
    const {title,guests}=R.credits(track);
    const first=[primary,title].filter(Boolean).join(' ');
    const tried=new Set(),hits=[];
    const ask=async(term,page=0,kind='track',mode='extra')=>{
      const text=term.replace(/\s+/g,' ').trim();
      const key=kind+'/'+page+'/'+text.toLowerCase();
      if(!text||tried.has(key))return {};
      tried.add(key);
      const params=new URLSearchParams({text,type:kind,page:String(page),nocorrect:'true'});
      const res=await this.limited('search?'+params,notice,mode);
      const field=kind+'s';
      if(!res||typeof res!=='object'||(!(field in res)&&!('searchRequestId' in res)&&!('text' in res))||
        (res[field]&&!Array.isArray(res[field].results)&&res[field].total!==0))
        throw Error('Яндекс прислал неполный ответ поиска.');
      const result=res[field]||{results:[]};
      if(kind==='track')for(const entry of result.results||[]){
        const t=R.normalize(entry);
        if(!R.pos(t.id))continue;
        if(mode==='title'&&!R.sameCredits(track,t))continue;
        // Recover only from an exact ID, never from the title of a different song.
        if(R.id(t.id)===R.id(track.id)&&R.missing(track).length)
          Object.assign(track,R.normalize(t,track),{id:R.id(track.id)});
        hits.push(t);
      }
      return result;
    };
    let page;
    if(!retryOnly){
      const canShorten=!!(primary&&title&&first!==title);
      try{page=await ask(first,0,'track',canShorten?'primary':'standard');}
      catch(e){
        if(this.stopped||e.deferred||e.status!==0||e.retryAfter>0)throw e;
        // A response to a broader query may consist entirely of namesakes.
        // Require a verified recording or a valid manual choice before using it.
        let verified=false;
        if(canShorten){
          try{await ask(title,0,'track','title');}
          catch(err){
            if(this.stopped||err.deferred||[401,403,429].includes(err.status)||err.retryAfter>0)throw err;
          }
          verified=hits.some(h=>R.id(h.id)===R.id(track.id)&&
            (!track.durationMs||R.sameSong(track,h)))||
            (track.durationMs?R.candidates(track,hits,new Map(),true).length>0:hits.some(h=>R.forReview(track,h)));
          if(verified)track.searchMethod='titleFallback';
        }
        if(!verified){
          const backup=await this.artistMatches(track,notice,true);
          if(!backup)throw e;
          track.searchMethod='artistFallback';
          return backup;
        }
      }
    }
    const optional=async fn=>{
      try{return await fn();}
      catch(e){
        if(this.stopped||[401,403,429].includes(e.status))throw e;
        if(e.deferred){
          if(!this.quick)throw e;
          track.reduced=true;
        }else track.extraFailed=true;
        return null;
      }
    };
    // Only store a bit mask of missed steps. Rebuild requests from validated
    // track metadata, never from URLs or query strings in local storage.
    const extraQuery=async(term,page=0,kind='track')=>{
      const result=await optional(()=>ask(term,page,kind));
      if(!report&&result===null)track.retryMask=(track.retryMask||0)|(page?1:2);
      return result;
    };
    const full=[R.artist(track),...guests,title].join(' ');
    const more=full===first?title+' '+primary+' explicit':full;
    if(retryOnly){
      if(refine.mask&1)await extraQuery(first,1);
      if(refine.mask&2)await extraQuery(more);
      return hits;
    }
    const precise=()=>hits.some(t=>R.match(track,t));
    const containsOriginal=()=>hits.some(t=>R.id(t.id)===R.id(track.id));
    const targeted=report||R.isClean(track)||guests.length||track.artists?.length>1;
    // Additional requests cannot invalidate a valid first page. When the network
    // is struggling, avoid generic "explicit" probes that repeat a known recording.
    if(deep && page?.total>hits.length && hits.length && (!direct||report)&&!precise())
      await extraQuery(first,1);
    if((!direct||report)&&!precise()&&(deep||guests.length||track.artists?.length>1||report)){
      if(refine||targeted||!containsOriginal()||this.networkGap===165)await extraQuery(more);
      else {track.reduced=true;track.retryMask=(track.retryMask||0)|2;}
    }
    if(report&&!direct){
      const info=await optional(()=>this.fullInfo(track.id,notice));
      if(info?.track && R.id(info.track.id)===R.id(track.id)){
        for(const h of [...(info.alsoInAlbums||[]),...(info.similarTracks||[]),info.track.matchedTrack]){
          if(h?.id)hits.push(R.normalize(h));
        }
      }
      for(const name of report.names)await extraQuery(report.artist+' '+name);
      if(report.album){
        await extraQuery(report.artist+' '+report.album+' '+report.names[0]);
        const albums=await extraQuery(report.artist+' '+report.album,0,'album');
        const artist=track.artists?.[0];
        const clean=s=>String(s||'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
        const matches=(albums?.results||[]).filter(a=>R.pos(a.id)&&
          clean(a.title)===clean(report.album)&&a.artists?.some(v=>R.pos(artist?.id)&&String(v.id)===String(artist.id)));
        for(const a of matches.slice(0,6)){
          hits.push(...(await optional(()=>this.albumTracks(a.id,notice))||[]));
        }
      }
      if(!precise()){
        const list=await optional(()=>this.releasesFor(track.artists?.[0]?.id,notice));
        for(const entry of list||[])if(R.sameSong(track,entry))hits.push(entry);
      }
    }
    return hits;
  }
  async create(title,source) {
    const p=await this.call(this.path('create'),'POST',{title,visibility:'private'});
    if (!R.pos(p?.kind)) throw Error('Яндекс не подтвердил создание плейлиста.');
    const pl=await this.playlist(p.kind);
    R.assertOutput(pl,this.uid,p.kind,source);
    if(R.refs(pl).length) throw Error('Созданная копия уже содержит треки.');
    return pl;
  }
  async insert(kind,revision,at,tracks) {
    if(!R.pos(kind) || +kind<1000 || !tracks.length) throw Error('Недопустимая цель.');
    const diff=JSON.stringify([{op:'insert',at,tracks}]);
    return this.call(this.path(kind)+'/change-relative','POST',{revision:String(revision),diff});
  }
  async upload(kind,row,blob) {
    const ext=blob.type==='audio/flac'||(!blob.type&&row.file?.format==='flac')?'flac':'mp3';
    const name=(R.artist(row.track)+' - '+(row.track.title||row.old.id))
      .replace(/[\x00-\x1f\\/:*?"<>|]/g,' ').slice(0,110)+'.'+ext;
    const q=new URLSearchParams({uid:this.uid,'playlist-id':this.uid+':'+kind,path:name});
    if(!(blob instanceof Blob) || !blob.size || blob.size>MAX_AUDIO)throw Error('Неподдерживаемый размер аудио');
    const target=await this.call('loader/upload-url?'+q,'POST');
    const key=target?.['ugc-track-id'], address=target?.['post-target'];
    if(!R.validId(key)|| R.pos(key)|| !address) throw Error('Яндекс не выдал адрес для новой записи.');
    this.check();
    try{
      for(let offset=0;offset<blob.size;offset+=1048576){
        this.check();
        const base64=await toBase64(blob.slice(offset,offset+1048576));
        await this.send('part',{offset,base64});
      }
      this.check();
      await this.send('upload',{address,name,length:blob.size},190000);
    }catch(e){await this.send('discard',{}).catch(()=>{});throw e;}
    return key;
  }
  async tag(key,track) {
    if(!R.validId(key)||R.pos(key)||!track.title) return;
    await this.call('ugc/tracks/'+key+'/change','POST',
      {title:String(track.title).slice(0,180),artist:R.artist(track).slice(0,180)},'json');
  }
}
async function bounded(url,limit) {
  const res=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
    signal:AbortSignal.timeout(limit>10000000?125000:20000),cache:'no-store'});
  if(!res.ok || !res.body || Number(res.headers.get('content-length'))>limit)
    throw Error('Файл базы недоступен или слишком большой.');
  const parts=[],stream=res.body.getReader();
  let n=0;
  while(true){
    const {done,value}=await stream.read();
    if(done) break;
    n+=value.byteLength;
    if(n>limit) {await stream.cancel();throw Error('Превышен размер файла.');}
    parts.push(value);
  }
  return new Blob(parts);
}
const MAX_AUDIO=96*1024*1024;
async function readCatalogMetadata(){
  // The endpoint is constant. No track IDs or browsing credentials are sent.
  const url='https://raw.githubusercontent.com/Tsifrokayf/YandexMusic-Lyudskoe/refs/heads/main/manager/app/src/main/assets/universal/uncensored_tracks.tsv';
  const text=await (await bounded(url,4*1024*1024)).text(),items=new Map();
  for(const line of text.split(/\r?\n/)){
    const [id,title,credits,ms]=line.split('\t');
    if(!R.pos(id)||!title||title.length>280||!(ms>0&&ms<3600000))continue;
    const artists=(credits||'').split('\x1e').map(pair=>{
      const [id,name]=pair.split('\x1f');return {id,name};
    });
    if(!artists.length||!artists.every(a=>R.pos(a.id)&&a.name&&a.name.length<180))continue;
    items.set(id,{id,title,artists,durationMs:+ms});
  }
  return items;
}
async function loadIndex(diag){
  return ProviderList.load(async url=>JSON.parse(await (await bounded(url,8*1024*1024)).text()),diag);
}
function toBase64(blob) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(',')[1]);
    reader.onerror=()=>reject(Error('Не удалось прочитать аудио.'));
    reader.readAsDataURL(blob);
  });
}
async function checkAudio(blob,row) {
  const expected=Number(row.track.durationMs||row.file.ms);
  if(!(expected>0))throw Error('Неизвестна длительность оригинала.');
  if(blob.size>MAX_AUDIO||blob.size<256)throw Error('Недопустимый размер файла.');
  const buf=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  let kind=RepriseAudio.type(buf);
  row.detectedFormat=kind||'unknown';
  if(!kind)throw Error('Формат источника не распознан. Файл не загружен.');
  if(!['flac','mp3'].includes(kind)){
    blob=await RepriseAudio.convert(blob,kind,expected);kind='flac';
  }else if(row.file.format && row.file.format!=='auto' && row.file.format!==kind){
    throw Error('Формат отличается от явно заданного расширения.');
  }
  blob=blob.slice(0,blob.size,kind==='flac'?'audio/flac':'audio/mpeg');
  const audio=new Audio();
  const path=URL.createObjectURL(blob);
  try{
    const duration=await new Promise(resolve=>{
      const done=value=>{clearTimeout(timeout);resolve(value);};
      const timeout=setTimeout(()=>done(0),15000);
      audio.onloadedmetadata=()=>done(audio.duration*1000);
      audio.onerror=()=>done(0);
      audio.preload='metadata';audio.src=path;
    });
    if(!Number.isFinite(duration)||!duration || !R.fits(row,row.file,duration))
      throw Error('Не совпала длительность файла.');
    if(row.file.ms && Math.abs(duration-row.file.ms)>5000)
      throw Error('Файл не соответствует описанию источника.');
  }finally{audio.removeAttribute('src');audio.load();URL.revokeObjectURL(path);}
  return blob;
}
async function getAudio(row){
  const blob=row.file.local||await bounded(row.file.url,MAX_AUDIO);
  return checkAudio(blob,row);
}
if(typeof module!=='undefined')module.exports={MusicApi,httpError,loadIndex,bounded};
