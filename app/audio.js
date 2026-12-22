'use strict';
// Convert clear AAC audio to a format accepted by the existing FLAC uploader.
// Verbatim FLAC subframes avoid a second lossy encode. No plug-ins or remote codecs.
const RepriseAudio=(()=>{
  const cap=96*1024*1024;
  const crcTable=(bits,poly)=>Array.from({length:256},(_,n)=>{
    let a=n<<(bits-8);
    for(let i=0;i<8;i++)a=(a<<1)^((a&(1<<(bits-1)))?poly:0);
    return a&((1<<bits)-1);
  });
  const crc8=crcTable(8,0x07),crc16=crcTable(16,0x8005);
  const invalid=()=>Error('Контейнер не содержит поддерживаемую аудиодорожку.');
  function type(b){
    if(b[0]===102&&b[1]===76&&b[2]===97&&b[3]===67)return 'flac';
    if(b[4]===102&&b[5]===116&&b[6]===121&&b[7]===112)return 'mp4';
    if(b[0]===255&&(b[1]&246)===240)return 'aac';
    if(b[0]===73&&b[1]===68&&b[2]===51 || b[0]===255&&(b[1]&224)===224)return 'mp3';
    if(b[0]===79&&b[1]===103&&b[2]===103&&b[3]===83)return 'ogg';
    if(b[0]===26&&b[1]===69&&b[2]===223&&b[3]===163)return 'webm';
    return '';
  }
  function mp4Rate(bytes){
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let rate=0,streams=0,count=0;
    function boxes(pos,end,depth){
      if(depth>10)throw invalid();
      while(pos+8<=end){
        let size=view.getUint32(pos),header=8;
        if(size===1){
          if(pos+16>end||view.getUint32(pos+8))throw invalid();
          size=view.getUint32(pos+12);header=16;
        }else if(!size)size=end-pos;
        if(++count>40000||size<header||pos+size>end)throw invalid();
        const kind=String.fromCharCode(...bytes.subarray(pos+4,pos+8)),at=pos+header;
        if(['enca','encv','pssh','sinf'].includes(kind))throw invalid();
        if(['moov','trak','mdia','minf','stbl'].includes(kind))boxes(at,pos+size,depth+1);
        if(kind==='stsd'){
          if(size<header+8||view.getUint32(at+4)!==1)throw invalid();
          boxes(at+8,pos+size,depth+1);
        }
        if(kind==='hdlr'&&at+12<=pos+size&&view.getUint32(at+8)===0x76696465)throw invalid();
        if(kind==='mp4a'){
          if(at+28>pos+size)throw invalid();
          rate=view.getUint16(at+24); streams++;
        }
        pos+=size;
      }
    }
    boxes(0,bytes.length,0);
    if(streams!==1||rate<8000||rate>48000)throw invalid();
    return rate;
  }
  function flac(pcm){
    const rate=pcm.sampleRate,channels=pcm.numberOfChannels,n=pcm.length,block=4096;
    if(![1,2].includes(channels)||rate<8000||rate>48000||n<16)throw invalid();
    const bound=42+n*channels*2+Math.ceil(n/block)*16;
    if(bound>cap)throw Error('После преобразования аудио превышает 96 МиБ.');
    const data=new Uint8Array(bound),view=new DataView(data.buffer);
    data.set([102,76,97,67,128,0,0,34]);
    view.setUint16(8,block);view.setUint16(10,block);
    view.setUint32(18,rate*4096+((channels-1)<<9)+(15<<4));view.setUint32(22,n);
    const planes=Array.from({length:channels},(_,c)=>pcm.getChannelData(c));
    let pos=42;
    for(let start=0,num=0;start<n;start+=block,num++){
      const len=Math.min(block,n-start),head=pos;
      data[pos++]=255;data[pos++]=248;data[pos++]=0x70;data[pos++]=((channels-1)<<4)|8;
      if(num<128)data[pos++]=num;
      else{
        if(num<2048)data[pos++]=192|(num>>6);
        else{data[pos++]=224|(num>>12);data[pos++]=128|((num>>6)&63);}
        data[pos++]=128|(num&63);
      }
      view.setUint16(pos,len-1);pos+=2;
      let c=0;
      for(let i=head;i<pos;i++)c=crc8[c^data[i]];
      data[pos++]=c;
      for(const plane of planes){
        data[pos++]=2;
        for(let i=start;i<start+len;i++){
          const val=Math.min(32767,Math.max(-32768,Math.round(plane[i]*32768)));
          data[pos++]=val>>8;data[pos++]=val;
        }
      }
      c=0;
      for(let i=head;i<pos;i++)c=crc16[(c>>8)^data[i]]^((c<<8)&65535);
      view.setUint16(pos,c);pos+=2;
    }
    return new Blob([data.subarray(0,pos)],{type:'audio/flac'});
  }
  async function convert(blob,kind,expected){
    const raw=await blob.arrayBuffer();
    const rate=kind==='mp4'?mp4Rate(new Uint8Array(raw)):kind==='aac'?44100:48000;
    if(expected>660000)throw Error('Слишком длинная запись для преобразования.');
    let audio;
    try{
      const ctx=new OfflineAudioContext(2,1,rate);
      audio=await ctx.decodeAudioData(raw);
    }catch{throw Error('Не удалось прочитать '+kind.toUpperCase()+'. Проверь обновление WebView2.');}
    if(!audio.duration || Math.abs(audio.duration*1000-expected)>30000)
      throw Error('Длительность аудиодорожки отличается от ожидаемой.');
    return flac(audio);
  }
  return {type,mp4Rate,flac,convert};
})();
if(typeof module!=='undefined')module.exports=RepriseAudio;
