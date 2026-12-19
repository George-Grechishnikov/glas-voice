// Private replay of caller-side A-law packets. The assistant channel only
// indicates playback for PhoneInput. No PBX, provider API or dialogue model.
import {strict as assert} from 'node:assert'
import {lstatSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {GigaAM} from './gigaam.ts'
import {PhoneInput} from './input.ts'
import {pcma} from './pcma.ts'
import {SpeakerFocus} from './speaker-focus.ts'

const runtime=join(import.meta.dirname,'../.runtime')
const report=join(runtime,'gigaam-replay.json')
type Call={id:string,started:string,yandexOnly?:boolean,status:string,durationMs:number,recording:boolean}
type Turn={id:string,ms:number,onsetMs:number,lastSoundMs:number,endMs:number,
  finalMs:number,afterSpeechMs:number,text:string,raw:string,verdict:string}

function recording(call:Call){
  assert.match(call.id,/^[a-f0-9-]{36}$/u)
  const path=join(runtime,'../../platform/.runtime/audio',call.id+'.wav')
  const s=lstatSync(path)
  assert.ok(s.isFile()&&!(s.mode&0o077)&&s.uid===process.getuid?.()&&s.size<=44+181*32000)
  const wav=readFileSync(path)
  assert.equal(wav.toString('ascii',0,4),'RIFF')
  assert.equal(wav.toString('ascii',36,40),'data')
  assert.equal(wav.readUInt16LE(20),1)
  assert.equal(wav.readUInt16LE(22),2)
  assert.equal(wav.readUInt32LE(24),8000)
  assert.equal(wav.readUInt16LE(34),16)
  assert.equal(wav.readUInt32LE(40),wav.length-44)
  const encode=new Map([...pcma].map((s,i)=>[s,i]))
  const n=(wav.length-44)/4,bytes=Buffer.alloc(n)
  const playing=new Uint8Array(Math.ceil(n/160)),clock=new Uint32Array(n)
  let count=0
  for(let i=0;i<n;i++){
    const sample=wav.readInt16LE(44+4*i)
    if(!sample)continue // Literal zeroes mark missing RTP. A-law silence is ±8.
    const code=encode.get(sample)
    assert.ok(code!==undefined)
    if(wav.readInt16LE(46+4*i))playing[Math.floor(count/160)]=1
    clock[count]=i
    bytes[count++]=code
  }
  wav.fill(0)
  function time(ms:number,end=false){
    const sample=Math.round(ms*8)-(end?1:0)
    assert.ok(sample>=0&&sample<count)
    return Math.round((clock[sample]+(end?1:0))/8)
  }
  return {audio:bytes.subarray(0,count),playing,time}
}

async function replay(call:Call){
  const {audio,playing,time}=recording(call)
  const stt=new GigaAM()
  const focus=stt.focus=new SpeakerFocus()
  const mic=new PhoneInput()
  const turns=new Map<string,Turn>()
  const boundaries=new Map<string,number>()
  let playingNow=false,finished=false,failed=false
  const get=(id:string)=>turns.get(id)!
  try{
    await stt.prepare()
    const base=performance.now()
    stt.listen({
      start(id,offset,onset){
        turns.set(id,{id,ms:time(offset),onsetMs:time(onset),lastSoundMs:0,endMs:0,
          finalMs:0,afterSpeechMs:0,text:'',raw:'',verdict:''})
        focus.begin(id,playingNow,()=>{})
      },
      frame:(...frame)=>focus.observe(...frame),
      confirmed:id=>focus.sustained(id),
      stop(id,offset,last){
        focus.boundary(id)
        Object.assign(get(id),{lastSoundMs:time(last,true),endMs:time(offset,true)})
        boundaries.set(id,performance.now())
      },
      hypothesis(id,raw){get(id).raw=raw},
      final(id,text){
        const t=get(id),now=performance.now()
        t.text=text
        t.finalMs=Math.round(now-boundaries.get(id)!)
        t.afterSpeechMs=Math.round(now-base-t.lastSoundMs)
        t.verdict=focus.final(id,!!text)
        boundaries.delete(id)
      },
      error(){failed=true;console.error(stt.metrics().gigaamIssue)}
    })
    for(let i=0;i<audio.length;i+=160){
      assert.ok(!failed,'gigaam_replay')
      const frame=audio.subarray(i,i+160)
      const delay=base+time((i+frame.length)/8,true)-performance.now()
      if(delay>0)await wait(Math.ceil(delay))
      playingNow=!!playing[i/160]
      stt.push(mic.push(frame,playingNow))
    }
    stt.push(mic.finish())
    finished=true
    stt.finish()
    while(boundaries.size&&!failed)await wait(5)
    assert.ok(!failed&&turns.size>0,'gigaam_replay')
    const metrics:ReturnType<GigaAM['metrics']>={...mic.stats(),...stt.metrics()}
    console.log(call.started,turns.size,metrics.gigaamFinalMs)
    return {id:call.id,durationMs:call.durationMs,readyMs:metrics.gigaamReadyMs,
      turns:[...turns.values()],metrics}
  }finally{
    if(!finished)mic.finish()
    stt.close()
    audio.fill(0)
  }
}

if(import.meta.main){
  const response=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error'})
  assert.ok(response.ok)
  const {calls}=await response.json() as {calls:Call[]}
  const chosen=calls.filter(c=>c.yandexOnly&&c.status==='answered'&&c.recording)
    .sort((a,b)=>b.started.localeCompare(a.started)).slice(0,3)
  assert.equal(chosen.length,3)
  const results=await Promise.all(chosen.map(replay))
  const output={model:'v4_rnnt',futureContextMs:160,mode:'realtime',concurrency:chosen.length,calls:results}
  const tmp=report+'.'+process.pid
  writeFileSync(tmp,JSON.stringify(output,null,2)+'\n',{mode:0o600,flag:'wx'})
  renameSync(tmp,report)
}
