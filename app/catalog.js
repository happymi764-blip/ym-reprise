'use strict';
// Each parser constructs URLs from fixed components. The manifests are data only.
const Catalog=(()=>{
  const raw='https://raw.githubusercontent.com/';
  const sources=[
    ['FkCensorData','fcensor-data/FkCensorData'],
    ['FckCensorData','Hazzz895/FckCensorData'],
    ['Kajitsy','Kajitsy/FckCensorData'],
    ['Yumshanova','yumshanova/FckCensorData'],
    ['Seuyh','seuyh/FckCensorDataAdditional'],
    ['UnCensored','Mag1c3R/Yandex-Music-UnCensored-Data','extra.json','Mag1c3R/Yandex-Music-UnCensored-Tracks'],
    ['Artikl95','artikl95-source/FckCensorData','list_v2_combined.json'],
    ['S4YN3X','S4YN3X/FkCensorData'],
    ['YMC','Sup4ik-cmd/ymc-replacements','manifest.json']
  ].map(([label,repo,file='list_v2.json',store=repo])=>({label,repo,store,url:raw+repo+'/refs/heads/main/'+file}));
  const plausible=id=>/^[1-9]\d{0,9}$/.test(String(id));
  function parse(doc,i=0){
    const spec=sources[i],entries=[];
    if(!spec)throw Error('Неизвестный источник');
    const add=(id,ext,repo,duration,version,meta,tag)=>{
      const key=String(id);
      if(!/^[1-9]\d{0,15}$/.test(key)||!['','.mp3','.flac'].includes(ext))return;
      const v= /^(?:[0-9]{1,18}|[a-f0-9]{16})$/i.test(String(version))?String(version):'';
      const ms=Number(duration||meta?.durationMs);
      const file={source:spec.label,ref:key,ms:ms>0&&ms<3600000?ms:0,
        format:ext?ext.slice(1):'auto',key:(tag||spec.label)+'/'+key+ext+'@'+v,
        url:raw+repo+'/refs/heads/main/tracks/'+key+ext+(v?'?v='+v:'')};
      const info=typeof meta?.title==='string' && Array.isArray(meta.artists) && meta.artists.every(a=>a && a.id)
        ?{title:meta.title,version:meta.version,artists:meta.artists,durationMs:file.ms}:null;
      entries.push({file,info});
    };
    if(i===8){
      for(const t of doc?.tracks||[]) {
        // Synthetic IDs and fallback play IDs must not be applied to other recordings.
        if(t?.file && String(t.id)===String(t.file) && plausible(t.id))
          add(t.id,'',spec.store,t.duration_ms,null,null);
      }
    }else{
      if(!Array.isArray(doc?.sources))throw Error('Нет списка дорожек');
      const metas=new Map();
      for(const s of doc.sources)for(const [id,t] of Object.entries(s.tracks||{}))
        if(t?.title)metas.set(id,t);
      for(const s of doc.sources)for(const group of (s.tracksStorages||[])){
        let repo=spec.store,tag='';
        const ext=i===5?'.mp3':'';
        if(!i){
          const m=/^raw\.githubusercontent\.com\/fcensor-data\/FkCensorData_(\d{2,3})\/refs\/heads\/main\/tracks\/%%$/.exec(group.urlTemplate);
          if(!m)continue;
          repo+='_'+m[1];tag=m[1];
        }
        if(group.urlTemplate!=='raw.githubusercontent.com/'+repo+'/refs/heads/main/tracks/%%'+ext)continue;
        for(const t of group.trackIds||[]){
          const id=String(t?.id??t);
          add(id,ext,repo,t?.durationMs,t?.v,metas.get(id),tag);
        }
        for(const [id,path] of Object.entries(group.tracks||{})){
          if(path!==id+'.mp3' && path!==id+'.flac')continue;
          add(id,path.slice(id.length),repo,0,null,metas.get(id),tag);
        }
      }
    }
    if(!entries.length)throw Error('Неизвестный или пустой список');
    return entries;
  }
  function merge(groups) {
    const index=new Map(),byName=new Map(),all=new Set();
    for(const group of groups)for(const {file,info} of group){
      if(all.has(file.url))continue;
      all.add(file.url);
      if(plausible(file.ref)){
        if(!index.has(file.ref)) index.set(file.ref,[]);
        index.get(file.ref).push(file);
      }
      if(info && info.durationMs>0){
        const title=RepriseKey(info);
        if(!byName.has(title))byName.set(title,[]);
        byName.get(title).push({file,info});
      }
    }
    index.byName=byName;
    index.urls=all.size;
    index.sources=groups.filter(g=>g.length).map(g=>g[0].file.source);
    return index;
  }
  const RepriseKey=t=>String(t.title||'').toLowerCase().normalize('NFKC').replace(/ё/g,'е').replace(/\s*[(\[].*$/,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const entries=(index,id)=>{
    const set=index.get(String(id));return Array.isArray(set)?set:set?[set]:[];
  };
  const similar=(index,t)=>index.byName?.get(RepriseKey(t))||[];
  async function load(read,diag) {
    const failed=[], groups=[];
    // Parallelism is limited to keep startup light and results deterministic.
    for(let i=0;i<sources.length;i+=3){
      const chunk=await Promise.all(sources.slice(i,i+3).map(async(spec,k)=>{
        const start=Date.now();
        try {
          const data=parse(await read(spec.url),i+k);
          diag?.catalog(spec.label,data.length,Date.now()-start);
          return data;
        }catch(e){
          diag?.catalog(spec.label,0,Date.now()-start,e);
          failed.push(spec.label);return [];
        }
      }));
      groups.push(...chunk);
    }
    const index=merge(groups);index.failed=failed;
    return index;
  }
  return {sources,parse,merge,load,entries,similar,plausible};
})();
if(typeof module!=='undefined')module.exports=Catalog;
