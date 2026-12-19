import {ensure} from './domain.ts'

// Recordings produced by the lab are canonical, uncompressed stereo PCM.
// Work on a private copy and preserve every frame, including silence, so
// switching channels never changes a quote's timestamp.
export function isolatedWave(source:Buffer,channel:'user'|'assistant'){
  ensure(source.length>=44&&source.toString('ascii',0,4)==='RIFF'&&
    source.readUInt32LE(4)===source.length-8&&source.toString('ascii',8,16)==='WAVEfmt '&&
    source.readUInt32LE(16)===16&&source.readUInt16LE(20)===1&&source.readUInt16LE(22)===2&&
    source.readUInt32LE(24)===8000&&source.readUInt32LE(28)===32000&&
    source.readUInt16LE(32)===4&&source.readUInt16LE(34)===16&&source.toString('ascii',36,40)==='data'&&
    source.length%4===0&&source.readUInt32LE(40)===source.length-44,
    'Раздельные дорожки для этой записи недоступны.',422)
  const size=(source.length-44)/2
  const result=Buffer.alloc(44+size)
  source.copy(result,0,0,44)
  result.writeUInt32LE(size+36,4)
  result.writeUInt16LE(1,22)
  result.writeUInt32LE(16000,28)
  result.writeUInt16LE(2,32)
  result.writeUInt32LE(size,40)
  const offset=channel==='user'?44:46
  for(let i=0;i<size;i+=2)result.writeUInt16LE(source.readUInt16LE(offset+i*2),i+44)
  return result
}

// The browser may first probe a WAV with bytes=0-1 or request its suffix.
export function byteRange(size:number,header:string){
  const pair=/^bytes=(\d*)-(\d*)$/i.exec(header)
  if(!pair||(!pair[1]&&!pair[2]))return
  const from=pair[1]?Number(pair[1]):Math.max(0,size-Number(pair[2]))
  const to=pair[1]&&pair[2]?Math.min(size-1,Number(pair[2])):size-1
  if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||from>to||from>=size)return
  return {start:from,end:to}
}
