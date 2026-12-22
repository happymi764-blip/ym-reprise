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
  constructor(send=native,pause=wait) {this.send=send;this.pause=pause;this.uid='';this.stopped=false;}
  check(){if(this.stopped) throw Error('Остановлено. Уже записанные треки останутся в приватных плейлистах.');}
  async call(path,method='GET',body=null,format='form') {
    this.check();
    const q={path,method,body,format};
    let result=await this.send('music',{q});
    if (method==='GET' && (result.status===0 || result.status>=500)) {
      await this.pause(1200);this.check();result=await this.send('music',{q});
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
  async source(kind) {
    const p=await this.playlist(kind,true);
    const missing=(p.tracks||[]).filter(t=>{
      const a=t.track||t;
      return R.pos(R.ref(t).id) && (!a.title||!a.durationMs||!R.artist(a));
    });
    if(missing.length){
      const data=await this.tracks([...new Set(missing.map(t=>R.ref(t).id))]);
      for(const t of missing) t.track=data.get(R.ref(t).id)||t.track||null;
    }
    return p;
  }
  async tracks(ids) {
    const known=new Map();
    for(let i=0;i<ids.length;i+=80) {
      this.check();
      const chunk=ids.slice(i,i+80);
      if(!chunk.every(R.validId)) throw Error('Некорректный номер трека.');
      const list=await this.call('tracks?track-ids='+chunk.join(','));
      if (!Array.isArray(list)) throw Error('Нет данных о версиях треков.');
      for(const t of list) if(t?.id) known.set(R.id(t.id),t);
    }
    return known;
  }
  async search(track,deep=false,notice=()=>{}) {
    const primary=track.artists?.[0]?.name || R.artist(track);
    const {title,guests}=R.credits(track);
    const first=primary+' '+title;
    const ask=async(term,page=0)=>{
      for(let tries=0;;tries++){
        this.check();
        try {
          const params=new URLSearchParams({text:term,type:'track',page:String(page),nocorrect:'true'});
          const res=await this.call('search?'+params);
          if(!res || typeof res!=='object' || (!('tracks' in res) && !('searchRequestId' in res) && !('text' in res)) || (res.tracks && !Array.isArray(res.tracks.results) && res.tracks.total!==0))
            throw Error('Яндекс прислал неполный ответ поиска.');
          return res.tracks||{results:[]};
        } catch(e) {
          if(e.status!==429 || tries>=2)throw e;
          const seconds=Math.max(15*(tries+1),e.retryAfter||0);
          if(seconds>120)throw e;
          for(let s=seconds;s>0;s--){this.check();notice(s);await this.pause(1000);}
        }
      }
    };
    const page=await ask(first);
    const hits=[...(page.results||[])];
    const more=async(term,n=0)=>{
      await this.pause(450);this.check();
      hits.push(...((await ask(term,n)).results||[]));
    };
    if(deep && (page.total||0)>hits.length && hits.length)await more(first,1);
    if((deep || guests.length || track.artists?.length>1) && !hits.some(h=>R.match(track,h))){
      const full=[R.artist(track),...guests,title].join(' ');
      const extra=full===first?title+' '+primary+' explicit':full;
      if(extra!==first)await more(extra);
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
    const ext=row.file?.format==='flac'?'flac':'mp3';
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
async function loadIndex(){
  return ProviderList.load(async url=>JSON.parse(await (await bounded(url,8*1024*1024)).text()));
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
  const flac=buf[0]===102&&buf[1]===76&&buf[2]===97&&buf[3]===67;
  const mp3=buf[0]===73&&buf[1]===68&&buf[2]===51||buf[0]===255&&(buf[1]&224)===224;
  if(row.file.format==='flac'?!flac:!mp3)throw Error('Формат аудио не совпал с ожидаемым.');
  const audio=new Audio();
  const path=URL.createObjectURL(blob.slice(0,blob.size,flac?'audio/flac':'audio/mpeg'));
  try{
    const duration=await new Promise(resolve=>{
      const done=value=>{clearTimeout(timeout);resolve(value);};
      const timeout=setTimeout(()=>done(0),15000);
      audio.onloadedmetadata=()=>done(audio.duration*1000);
      audio.onerror=()=>done(0);
      audio.preload='metadata';audio.src=path;
    });
    if(!Number.isFinite(duration)||!duration || Math.abs(duration-expected)>R.tolerance(row,row.file))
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
