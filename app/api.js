'use strict';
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
    if (!(result.status>=200 && result.status<300)) throw httpError(result.status);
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
    const p=await this.call(this.path(kind)+'?richTracks='+rich+'&_t='+Date.now());
    if(String(p?.kind)!==String(kind) || (p.owner?.uid && String(p.owner.uid)!==this.uid))
      throw Error('Яндекс вернул другой плейлист.');
    R.refs(p);
    return p;
  }
  async source(kind) {
    const p=await this.playlist(kind,true);
    const missing=p.tracks?.filter(t=>!(t.track||t).title).map(t=>R.ref(t).id)||[];
    if (missing.length) {
      const data=await this.tracks([...new Set(missing)]);
      for (const t of p.tracks) if (!(t.track||t).title) t.track=data.get(R.ref(t).id)||null;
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
  async search(track) {
    const term=R.artist(track)+' '+R.strip(track.title);
    const res=await this.call('search?'+new URLSearchParams({text:term,type:'track',page:'0',nocorrect:'true'}));
    return res?.tracks?.results||[];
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
  async upload(kind,row,base64) {
    const name=(R.artist(row.track)+' - '+(row.track.title||row.old.id))
      .replace(/[\x00-\x1f\\/:*?"<>|]/g,' ').slice(0,110)+'.mp3';
    const q=new URLSearchParams({uid:this.uid,'playlist-id':this.uid+':'+kind,path:name});
    const target=await this.call('loader/upload-url?'+q,'POST');
    const key=target?.['ugc-track-id'], address=target?.['post-target'];
    if(!R.validId(key)|| R.pos(key)|| !address) throw Error('Яндекс не выдал адрес для новой записи.');
    this.check();
    await this.send('upload',{address,name,base64},155000);
    return key;
  }
  async tag(key,track) {
    if(!R.validId(key)||R.pos(key)||!track.title) return;
    await this.call('ugc/tracks/'+key+'/change','POST',
      {title:String(track.title).slice(0,180),artist:R.artist(track).slice(0,180)},'json');
  }
}
const INDEX='https://raw.githubusercontent.com/fcensor-data/FkCensorData/refs/heads/main/list_v2.json';
async function bounded(url,limit) {
  const res=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
    signal:AbortSignal.timeout(75000),cache:'no-store'});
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
async function loadIndex(){
  const file=await bounded(INDEX,8*1024*1024);
  return R.parseIndex(JSON.parse(await file.text()));
}
async function checkMp3(blob,expected) {
  if (!expected || !(expected>0)) throw Error('Неизвестна длительность оригинала.');
  const buf=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  if (!(buf[0]===73&&buf[1]===68&&buf[2]===51 || buf[0]===255&&(buf[1]&224)===224))
    throw Error('В базе нет читаемого MP3.');
  const audio=new Audio();
  const path=URL.createObjectURL(blob.slice(0,blob.size,'audio/mpeg'));
  try{
    const duration=await new Promise((resolve,reject)=>{
      const done=value=>{clearTimeout(timeout);resolve(value);};
      const timeout=setTimeout(()=>done(0),10000);
      audio.onloadedmetadata=()=>done(audio.duration*1000);
      audio.onerror=()=>done(0);
      audio.preload='metadata';audio.src=path;
    });
    if(!Number.isFinite(duration)||!duration || Math.abs(duration-expected)>5000) throw Error('Не совпала длительность файла.');
  }finally{audio.removeAttribute('src');audio.load();URL.revokeObjectURL(path);}
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(',')[1]);
    reader.onerror=()=>reject(Error('Не удалось прочитать аудио.'));
    reader.readAsDataURL(blob);
  });
}
async function getAudio(row) {
  const file=await bounded(row.file.url,24*1024*1024);
  return checkMp3(file,row.track.durationMs||row.file.ms);
}
if(typeof module!=='undefined') module.exports={MusicApi,httpError,loadIndex,bounded,INDEX};
