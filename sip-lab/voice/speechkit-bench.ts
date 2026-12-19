// Offline only. No PBX, HTTP, service credentials or model calls. Compare the
// local detector with word times from the single completed recognition probe.
// This cannot measure time to a remote final or to the assistant's voice.
import {strict as assert} from 'node:assert'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {pcma} from './pcma.ts'
import {PhoneInput} from './input.ts'
import {SpeechFrames,pauseMs} from './speechkit.ts'

const probe=join(import.meta.dirname,'../.runtime/speechkit-replay/result.json')
const dir=join(import.meta.dirname,'../../platform/.runtime/audio')
// Select individual local regression recordings by duration, never by caller ID.
export function localCapture(durationMs:number){
  if(!existsSync(dir))return
  const candidates=readdirSync(dir).filter(name=>{
    if(!/^[a-f0-9-]{36}\.wav$/u.test(name))return false
    const st=lstatSync(join(dir,name))
    return st.isFile()&&st.size===44+durationMs*32&&!(st.mode&0o077)&&st.uid===process.getuid?.()
  })
  if(candidates.length!==1)return
  const wav=readFileSync(join(dir,candidates[0]))
  assert.equal(wav.readUInt16LE(22),2)
  assert.equal(wav.readUInt32LE(24),8000)
  assert.equal(wav.readUInt16LE(34),16)
  const encode=new Map([...pcma].map((s,i)=>[s,i]))
  const bytes:number[]=[],clock:number[]=[],playing=new Uint8Array(Math.ceil(wav.length/640))
  for(let i=44;i<wav.length;i+=4){
    const sample=wav.readInt16LE(i)
    if(!sample)continue // WAV gaps were never sent to the VAD.
    const code=encode.get(sample)
    assert.ok(code!==undefined)
    if(wav.readInt16LE(i+2))playing[Math.floor(bytes.length/160)]=1
    bytes.push(code)
    clock.push((i-44)/32)
  }
  return {audio:Buffer.from(bytes),playing,clock}
}

type Recognized={text:string,endMs:number,words:{ms:number,endMs:number}[]}
export function archive(){
  if(!existsSync(probe)||!existsSync(dir))return
  const info=lstatSync(probe)
  assert.ok(info.isFile()&&!(info.mode&0o077)&&info.uid===process.getuid?.())
  const report=JSON.parse(readFileSync(probe,'utf8'))
  assert.equal(report.status,'completed')
  assert.equal(report.channel,0)
  assert.equal(report.durationMs,156348)
  const finals=(report.finals as Recognized[]).filter(f=>f.words.length&&f.text.trim())
  const samples=report.durationMs*8
  const encode=new Map([...pcma].map((x,i)=>[x,i]))
  for(const name of readdirSync(dir)){
    if(!/^[a-f0-9-]{36}\.wav$/u.test(name))continue
    const path=join(dir,name),file=lstatSync(path)
    if(!file.isFile()||file.size!==samples*4+44||file.mode&0o077||file.uid!==process.getuid?.())continue
    const wav=readFileSync(path)
    if(wav.toString('ascii',0,4)!=='RIFF'||wav.readUInt16LE(22)!==2||
        wav.readUInt32LE(24)!==8000||wav.readUInt16LE(34)!==16)continue
    const frames=wav.subarray(44)
    const mono=Buffer.alloc(samples*2)
    for(let i=0;i<samples;i++)mono.writeInt16LE(frames.readInt16LE(4*i),2*i)
    if(createHash('sha256').update(mono).digest('hex')!==process.env.GLAS_TEST_AUDIO_SHA256)continue
    const audio=Buffer.alloc(samples)
    const playing=new Uint8Array(Math.ceil(samples/160))
    for(let i=0;i<samples;i++){
      const n=mono.readInt16LE(2*i)
      // Gaps in the WAV have literal 0s. All recorded packets are A-law.
      const sample=n===0?0xd5:encode.get(n)
      if(sample===undefined)throw Error('unexpected_pcm')
      audio[i]=sample
      if(frames.readInt16LE(4*i+2)!==0)playing[Math.floor(i/160)]=1
    }
    return {audio,playing,finals}
  }
}

export function replay(track:NonNullable<ReturnType<typeof archive>>,pause=pauseMs){
  const {audio,playing,finals}=track
  const input=new PhoneInput()
  let at=0,start=0,bytes=0,packets=0,boundaries=0
  const turns:{start:number,last:number,offset:number,at:number}[]=[]
  const frames=new SpeechFrames(event=>{
    if('audio' in event){
      const size=Buffer.byteLength(event.audio,'base64')
      assert.ok(size>0&&size<=640&&size%2===0)
      bytes+=size
      packets++
    }else if('eou' in event){
      assert.equal(event.eou,++boundaries)
      assert.equal(turns.at(-1)?.offset,bytes/16)
    }
  },{
    start:(_id,_buffer,onset)=>{start=onset},
    stop:(_id,offset,last)=>turns.push({start,last,offset,at})
  },pause)
  for(let i=0;i<audio.length;i+=160){
    const chunk=audio.subarray(i,i+160)
    at=(i+chunk.length)/8
    frames.push(input.push(chunk,!!playing[i/160]))
  }
  frames.push(input.finish())
  frames.finish()
  assert.equal(bytes,audio.length*2)
  assert.equal(boundaries,turns.length)
  // Match by overlap with the last recognized word. Don't count an
  // earlier break within a long utterance as the latency of its answer.
  const waits:number[]=[]
  for(const f of finals){
    const word=f.words.at(-1)!
    const turn=turns.findLast(t=>t.start<word.endMs&&t.last>word.ms)
    if(turn)waits.push(turn.at-word.endMs)
  }
  waits.sort((a,b)=>a-b)
  const splits=turns.filter(t=>finals.some(f=>f.words[0].ms<t.at&&f.endMs>t.at)).length
  const n=waits.length
  return {pause,packets,turns:turns.length,observed:finals.length,matched:n,splits,
    p50:n?(waits[Math.floor((n-1)/2)]+waits[Math.floor(n/2)])/2:null,
    p90:n?waits[Math.ceil(.9*n)-1]:null,early:waits.filter(ms=>ms<0).length}
}
if(import.meta.main){
  const track=archive()
  if(!track)throw Error('Нет локальной пробы и её исходной двухканальной записи')
  console.table([...new Set([280,340,380,420,460,pauseMs,520])].map(p=>replay(track,p)))
}
