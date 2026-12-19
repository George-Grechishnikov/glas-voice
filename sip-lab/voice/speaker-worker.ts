// One private process per call. Native inference must never block PBX frames.
// Only decisions and timing leave this process. No model or audio is uploaded.
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {pcma} from './pcma.ts'

const model=join(import.meta.dirname,'../.runtime/speakers/wespeaker_en_voxceleb_resnet34_LM.onnx')
const expected='ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b'
if(!process.send||createHash('sha256').update(readFileSync(model)).digest('hex')!==expected)process.exit(1)
const {SpeakerEmbeddingExtractor}=createRequire(import.meta.url)('sherpa-onnx-node')
const extractor=new SpeakerEmbeddingExtractor({model,numThreads:1,provider:'cpu',debug:false})
function vector(data:Uint8Array){
  const stream=extractor.createStream()
  const samples=Float32Array.from(data,x=>pcma[x]/32768)
  stream.acceptWaveform({samples,sampleRate:8000})
  stream.inputFinished()
  samples.fill(0)
  if(!extractor.isReady(stream))throw Error('voice_frames')
  const v:Float32Array=extractor.compute(stream,false)
  const norm=Math.hypot(...v)
  if(!norm||!Number.isFinite(norm))throw Error('voice_vector')
  for(let i=0;i<v.length;i++)v[i]/=norm
  return v
}
let first:Buffer|undefined,anchor:Float32Array|undefined
let refs=0
process.on('message',(event:{reset:true}|{serial:number,pcm:Buffer,enroll:boolean})=>{
  if('reset' in event){
    first?.fill(0)
    anchor?.fill(0)
    first=anchor=undefined
    refs=0
    return
  }
  const {serial,pcm,enroll}=event
  if(!Buffer.isBuffer(pcm)||pcm.length>19200||pcm.length<2400)process.exit(1)
  const v=vector(pcm)
  const similarity=anchor?v.reduce((sum,n,i)=>sum+n*anchor![i],0):null
  // Only extend with another matching, distinct, transcribed near-side turn.
  // Never update a completed anchor, including when a louder person enters.
  if(enroll&&pcm.length>=7200){
    if(!anchor){
      anchor=v
      first=Buffer.from(pcm)
      refs=1
    }else if(first&&similarity!==null&&similarity>=.25){
      const combined=Buffer.concat([first,pcm])
      anchor.fill(0)
      anchor=vector(combined)
      first.fill(0)
      first=undefined
      combined.fill(0)
      refs=2
    }
  }
  if(v!==anchor)v.fill(0)
  pcm.fill(0)
  process.send?.({serial,similarity,refs})
})
process.once('disconnect',()=>process.exit(0))
process.send({ready:true})
