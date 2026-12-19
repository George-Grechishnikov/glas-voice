const ALIGN=4,jitterSamples=320
type Span={ms:number,endMs:number}
// On this recorder, even A-law silence decodes to ±8. Only a gap in
// the packet clock leaves literal zeroes in the PCM. Count internal
// holes only, never the lead-in, hangup or the other channel's tail.
export function inputHoles(pcm:Buffer):Span[]{
  const holes:Span[]=[]
  let end=-1
  for(let p=0;p+ALIGN<=pcm.length;p+=ALIGN){
    if(!pcm[p]&&!pcm[p+1])continue
    const sample=p/ALIGN
    if(end>=0&&sample-end>jitterSamples)holes.push({ms:Math.round(end/8),endMs:Math.round(sample/8)})
    end=sample+1
  }
  return holes
}
