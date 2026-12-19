import {pcma} from './pcma.ts'

// Only the local "Локальный голос" voice. PCMA at 8 kHz, one byte per sample.
export const localTempo:1|1.05=1
const edge=320, overlap=112 // keep both 40 ms edges, crossfade for 14 ms
const blend=Float64Array.from({length:overlap},(_,i)=>(1-Math.cos(Math.PI*i/(overlap-1)))/2)

// G.711 encoding is needed only inside the crossfades.
function alaw(value:number){
  const sample=Math.round(value)
  const magnitude=sample<0?-sample-1:sample
  const segment=Math.max(0,24-Math.clz32(magnitude))
  const bits=(segment<<4)|((magnitude>>Math.max(4,segment+3))&15)
  return bits^(sample<0?0x55:0xd5)
}

// A phone packet can end in room noise even when speech ended earlier.
// Fade only a contiguous, low-level tail. Never cut samples, lengthen the
// turn or alter an active final vowel. The stored phrase bank is immutable.
export function softenRoomTone(input:Buffer){
  const step=40 // 5 ms, A-law at 8 kHz
  let length=0
  for(let end=input.length;end>=step&&length<step*9;end-=step){
    let energy=0,peak=0
    for(let i=end-step;i<end;i++){
      const sample=pcma[input[i]]
      energy+=sample*sample
      peak=Math.max(peak,Math.abs(sample))
    }
    if(energy>step*32768**2*10**(-33/10)||peak>2400)break
    length+=step
  }
  if(length<2*step)return input
  const out=Buffer.from(input)
  for(let i=0;i<length;i++){
    const j=out.length-length+i
    out[j]=alaw(pcma[input[j]]*(1+Math.cos(Math.PI*i/(length-1)))/2)
  }
  return out
}

// Waveform-similarity overlap-add. Every ~200 ms find a near-matching
// stretch of waveform about 10 ms ahead. Slide both the overlap and the
// skip to follow the pitch period or shorten a quiet interval. Keep the
// sample clock unchanged. Carry rounding into the next interval.
export function localSpeech(data:Buffer,tempo:1|1.05=localTempo){
  if(tempo===1||data.length<2*edge+overlap+480)return Buffer.from(data)
  const out=Buffer.alloc(Math.round(data.length/tempo))
  const remove=data.length-out.length
  const count=Math.max(1,Math.round(remove/80))
  const pcm=new Int16Array(data.length)
  for(let i=0;i<pcm.length;i++)pcm[i]=pcma[data[i]]
  let src=0,dst=0
  for(let n=0;n<count;n++){
    const start=Math.max(src,edge,Math.floor(n*data.length/count))
    const end=Math.min(data.length-edge,Math.floor((n+1)*data.length/count))
    const target=Math.round(remove*(n+1)/count)-(src-dst)
    const radius=n===count-1?0:24
    let best=Infinity,at=start,skip=target
    for(let d=target-radius;d<=target+radius;d++){
      // Rolling squared error, preferring the target shift in silence.
      const last=end-overlap-d
      let cost=(d-target)**2*64
      for(let j=start;j<start+overlap;j++)cost+=(pcm[j]-pcm[j+d])**2
      for(let j=start;;j+=2){
        if(cost<best){best=cost;skip=d;at=j}
        if(j+2>last)break
        const k=j+overlap
        cost+=(pcm[k]-pcm[k+d])**2+(pcm[k+1]-pcm[k+d+1])**2
             -(pcm[j]-pcm[j+d])**2-(pcm[j+1]-pcm[j+d+1])**2
      }
    }
    dst+=data.copy(out,dst,src,at)
    for(let j=0;j<overlap;j++){
      const a=pcm[at+j],b=pcm[at+skip+j]
      out[dst++]=alaw(a+(b-a)*blend[j])
    }
    src=at+skip+overlap
  }
  data.copy(out,dst,src)
  return out
}
