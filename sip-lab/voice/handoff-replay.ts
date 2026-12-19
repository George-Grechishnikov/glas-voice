// Local diagnostic. Replay only previously observed missing cloud finals.
// Measure the interval from the detected endpoint to a local answer, never
// the latency of a full dialogue. The child process has no ASR or SIP client.
import {strict as assert} from 'node:assert'
import {spawn} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import type {State} from '../../platform/shared.ts'
import {distribution} from '../../platform/voice-statistics.ts'
import {GigaAMStandby} from './gigaam-standby.ts'
import {gigaamConfigured} from './gigaam.ts'
import {PhoneInput} from './input.ts'
import {SpeechFrames,SpeechKit} from './speechkit.ts'
import {localCapture} from './speechkit-bench.ts'

async function replay(clip:Buffer,local:GigaAMStandby,eager:boolean){
  const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{
    stdio:['pipe','pipe','ignore'],env:{}
  })
  const port=new SpeechKit({
    predecodeDuringPause:eager,prepare:()=>local.prepare(),transcribe:pcm=>local.transcribe(pcm),close(){}
  },()=>sink)
  let stopped:number|undefined
  const done=Promise.withResolvers<{ms:number,text:string}>()
  const timer=setTimeout(()=>done.reject(Error('replay_timeout')),8000)
  try{
    await port.prepare()
    port.listen({
      start(){},stop(){stopped=performance.now()},
      error(){done.reject(Error('local_decoder_failed'))},
      final(id,text){
        if(id!=='stt_1'||stopped===undefined)return done.reject(Error('unexpected_turn'))
        done.resolve({text,ms:Math.round(performance.now()-stopped)})
      }
    })
    for(let i=0;i<clip.length;i+=160){
      port.push(clip.subarray(i,i+160))
      if(sink.stdin.writableLength>=8192)
        await new Promise<void>((ok,fail)=>sink.stdin.write('',e=>e?fail(e):ok()))
      // Re-create the last half-second of the caller clock in real time.
      if(clip.length-i<=480*8&&i+160<clip.length)await delay(20)
    }
    const result=await done.promise
    assert.deepEqual(port.metrics().localSttTurns,[1])
    return result
  }finally{clearTimeout(timer);port.close()}
}

async function run(){
  const response=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(response.ok)
  const state:State=await response.json()
  assert.ok(!state.active&&!state.phone.busy,'Линия занята')
  const calls=state.calls.filter(c=>c.gigaSpeechkit&&c.ended&&c.status==='answered'&&c.recording)
    .sort((a,b)=>b.started.localeCompare(a.started)).slice(0,3)
  assert.ok(gigaamConfigured(),'Нужна установленная модель GigaAM')
  const local=new GigaAMStandby()
  const regular:number[]=[],parallel:number[]=[]
  let changed=0,empty=0,skipped=0
  try{
    await local.prepare()
    for(const call of calls){
      const {speechkitLateTurns:late,speechkitEndpointMs:ends}=call.metrics
      if(!Array.isArray(late)||!late.length||!Array.isArray(ends))continue
      const source=localCapture(call.durationMs)
      if(!source){skipped+=late.length;continue}
      const mic=new PhoneInput(),parts:Buffer[]=[],cuts:{start:number,end:number}[]=[]
      const frames=new SpeechFrames(()=>{},{
        start(_id,ms){cuts.push({start:8*ms,end:0})},
        stop(_id,ms){cuts.at(-1)!.end=8*ms}
      })
      const feed=(p:Buffer)=>{parts.push(p);frames.push(p)}
      for(let i=0;i<source.audio.length;i+=160)
        feed(mic.push(source.audio.subarray(i,i+160),!!source.playing[i/160]))
      feed(mic.finish())
      frames.finish()
      if(cuts.length!==ends.length){skipped+=late.length;continue}
      const track=Buffer.concat(parts)
      for(const n of late){
        const cut=cuts[n-1]
        if(!Number.isSafeInteger(n)||!cut||cut.end<=cut.start||cut.end>track.length||ends[n-1]!==480){
          skipped++
          continue
        }
        const clip=track.subarray(cut.start,cut.end)
        const before=await replay(clip,local,false)
        const after=await replay(clip,local,true)
        regular.push(before.ms)
        parallel.push(after.ms)
        if(after.text!==before.text)changed++
        if(!after.text)empty++
      }
      track.fill(0)
    }
  }finally{local.close()}
  console.log(JSON.stringify({calls:calls.length,skipped,changed,empty,
    regularMs:distribution(regular),parallelMs:distribution(parallel)},null,2))
}

if(import.meta.main)await run()
