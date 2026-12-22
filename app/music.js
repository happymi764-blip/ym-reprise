// Runs inside the normal music.yandex.ru page. The browser handles sign-in.
async function requestMusic(q) {
  if (location.origin !== 'https://music.yandex.ru') return {status:401};
  const headers={
    'accept':'application/json',
    'X-Requested-With':'XMLHttpRequest',
    'X-Retpath-Y':'https://music.yandex.ru/',
    'X-Request-Id':crypto.randomUUID(),
    'X-Yandex-Music-Client':'YandexMusicWebNext/1.0.0',
    'X-Yandex-Music-Without-Invocation-Info':'1'
  };
  const init={method:q.method,headers,credentials:'include',redirect:'error',
    cache:'no-store',signal:AbortSignal.timeout(35000)};
  if (q.body!==null && q.method==='POST') {
    if(q.format==='json') {
      headers['Content-Type']='application/json';
      init.body=JSON.stringify(q.body);
    } else {
      const data=new URLSearchParams();
      for(const [key,value] of Object.entries(q.body))
        for(const item of Array.isArray(value)?value:[value])data.append(key,item);
      init.body=data;
    }
  }
  try {
    const resp=await fetch('https://api.music.yandex.ru/'+q.path,init);
    if (!resp.ok) {
      const wait=resp.headers?.get('Retry-After');
      const retryAfter=wait ? Math.max(0,Math.ceil(Number(wait)||((Date.parse(wait)-Date.now())/1000))) : 0;
      return {status:resp.status,retryAfter};
    }
    let json;
    try{json=await resp.json();}
    catch(e){return {status:0,failure:e?.name==='SyntaxError'?'json':'body'};}
    if (json?.error) return {status:400};
    return {status:resp.status, data:json?.invocationInfo && 'result' in json ? json.result : json};
  } catch(e) {
    return {status:0,failure:e?.name==='TimeoutError'?'timeout':e?.name==='AbortError'?'abort':'fetch'};
  }
}
