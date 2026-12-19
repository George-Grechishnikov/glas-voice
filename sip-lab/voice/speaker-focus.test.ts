import {strict as assert} from 'node:assert'
import {existsSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import test from 'node:test'
import {PhoneInput} from './input.ts'
import {SpeakerFocus} from './speaker-focus.ts'
import {localCapture} from './speechkit-bench.ts'
import {SpeechFrames} from './speechkit.ts'
import {GigaAMStandby} from './gigaam-standby.ts'
import {gigaamConfigured} from './gigaam.ts'
import {pcma} from './pcma.ts'

const modelDir=join(import.meta.dirname,'../.runtime/speakers')
const proof=join(modelDir,'proof')
// Start offsets of all 8 nonempty caller finals on the real 98.885 s call.
// The application reports the 120 ms pre-roll too. No text or audio is stored here.
const labels=new Set([9226,15726,25986,37646,43720,50787,59525,86887])
function utterances(){
  const capture=localCapture(98885)
  if(!capture)return
  const {audio,clock,playing}=capture
  const input=new PhoneInput()
  const pieces:Buffer[]=[]
  const bounds:{start:number,end:number}[]=[]
  let start=0
  const frames=new SpeechFrames(()=>{},{
    start(_id,_off,onset){start=onset},
    stop(_id,end){if(labels.has(Math.round(clock[(start-120)*8])))bounds.push({start,end})}
  })
  for(let i=0;i<audio.length;i+=160){
    const block=input.push(audio.subarray(i,i+160),!!playing[i/160])
    pieces.push(block)
    frames.push(block)
  }
  const tail=input.finish()
  pieces.push(tail)
  frames.push(tail)
  frames.finish()
  assert.equal(bounds.length,labels.size)
  const clean=Buffer.concat(pieces)
  return bounds.map(({start,end})=>clean.subarray(start*8,end*8))
}

// Exercise the playback policy separately. No added noise, edited words,
// mixing, calls, cloud access or synthetic test voices. Run at recorded speed
// until acceptance. Do not equate time to a decision with an Asterisk ACK.
async function assess(focus:SpeakerFocus,audio:Buffer,id:string,guarded:boolean,hasWords=true){
  let when:number|undefined
  const base=performance.now()
  focus.begin(id,guarded,()=>{when=Math.round(performance.now()-base)})
  const detector=new SpeechFrames(()=>{},{
    start(){},stop(){},
    frame(_id,...frame){focus.observe(id,...frame)},
    confirmed(){focus.sustained(id)}
  })
  for(let i=0;i<Math.min(audio.length,8*2500);i+=160){
    const due=base+i/8+20-performance.now()
    if(due>0&&when===undefined)await wait(due)
    detector.push(audio.subarray(i,i+160))
    if(when!==undefined&&guarded)break
  }
  await wait(120)
  focus.boundary(id)
  const verdict=focus.final(id,hasWords)
  return {when,verdict}
}

test('Голос собеседника · свои реплики, независимые записи и сброс профиля',async t=>{
  const parts=utterances()
  if(!parts||!existsSync(join(modelDir,'wespeaker_en_voxceleb_resnet34_LM.onnx')))return t.skip('Нет локальной дорожки или модели')
  const f=new SpeakerFocus()
  t.after(()=>f.close())
  await f.prepare()
  assert.equal(f.stats().speakerMode,'local')
  const accepted:number[]=[]
  let enroll=0,passed=0
  for(const [index,part] of parts.entries()){
    const guarded=f.stats().speakerRefs===2
    const {when,verdict}=await assess(f,part,'turn'+index,guarded)
    if(verdict==='allow')passed++
    if(!guarded){enroll++;await wait(250)}
    else if(when!==undefined)accepted.push(when)
  }
  assert.equal(f.stats().speakerRefs,2)
  assert.equal(passed,parts.length)
  assert.equal(accepted.length,parts.length-enroll)
  t.diagnostic('Реплик '+parts.length+', до фиксации профиля '+enroll+', принятых '+passed+', решение при защите воспроизведения (мс) '+accepted.join(', '))
  if(existsSync(proof)){
    const sources=readdirSync(proof).filter(x=>/^speaker[12]_[ab]_(cn|en)_16k\.alaw$/.test(x))
    let triggered=0,discarded=0
    for(const file of sources){
      const samples=readFileSync(join(proof,file))
      const mic=new PhoneInput()
      const filtered=Buffer.concat([mic.push(samples,true),mic.finish()])
      const {when,verdict}=await assess(f,filtered,file,true)
      if(when!==undefined)triggered++
      if(verdict!=='allow')discarded++
    }
    t.diagnostic('Внешних записей '+sources.length+', остановок '+triggered+', отложено или отклонено '+discarded)
    assert.equal(triggered,0)
    assert.equal(discarded,sources.length)
  }
  const ms=f.stats().speakerCheckMs.toSorted((a,b)=>a-b)
  t.diagnostic('Проверок '+ms.length+', медиана '+ms[Math.floor(ms.length/2)]+' мс, P90 '+ms[Math.ceil(ms.length*.9)-1]+' мс')
  f.close()
  const next=new SpeakerFocus()
  try{
    await next.prepare()
    assert.equal(next.stats().speakerRefs,0)
  }finally{next.close()}
})

test('После эха слышен ответ абонента, тихое продолжение времени ждёт финала',async t=>{
  const capture=localCapture(175401)
  if(!capture||!gigaamConfigured()||!existsSync(modelDir))return t.skip('Нет локальной записи или моделей')
  const {audio,clock,playing}=capture
  const focus=new SpeakerFocus(),standby=new GigaAMStandby(),input=new PhoneInput()
  t.after(()=>{focus.close();standby.close();audio.fill(0)})
  await Promise.all([standby.prepare(),focus.prepare()])
  const parts:Buffer[]=[]
  for(let i=0;i<audio.length;i+=160)parts.push(input.push(audio.subarray(i,i+160),!!playing[i/160]))
  parts.push(input.finish())
  const gated=Buffer.concat(parts)
  const turns:{id:string,start:number,onset:number,ms:number,end:number,last:number,confirmed?:number,
    frames:[Buffer,boolean,boolean,boolean][]}[]=[]
  const frames=new SpeechFrames(()=>{},{
    start(id,start,onset){turns.push({id,start,onset,ms:Math.round(clock[start*8]),end:0,last:0,frames:[]})},
    frame(_id,...f){turns.at(-1)!.frames.push(f)},
    confirmed(){const t=turns.at(-1)!;t.confirmed=t.frames.length},
    stop(_id,end,last){Object.assign(turns.at(-1)!,{end,last})}
  })
  frames.push(gated)
  frames.finish()
  assert.equal(turns.length,39)
  // Select the two clean voice references, the short response after
  // playback, and the final callback request with surrounding overlaps.
  const selected=new Set([9756,16210,21659,158141,161501,163741,166821,169001,172781])
  const verified=new Map<number,string>()
  for(const {id,start,onset,ms,end,last,confirmed,frames} of turns){
    if(!selected.has(ms)&&ms!==35119&&ms!==79883)continue
    const pcm=Buffer.alloc((end-start)*16)
    for(let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(pcma[gated[start*8+i]],2*i)
    const result=await standby.transcribe(pcm)
    pcm.fill(0)
    if(ms===35119){
      assert.match(result.text,/пшеница.*ячмень.*горох/iu)
      continue
    }
    if(ms===79883){
      assert.match(result.text,/за тонну.*13 576 рублей/iu)
      continue
    }
    const inPlayback=!!playing[onset/20]
    // At 163741 ms a reply was already pending; actual playback
    // started later. Keep the two conditions distinct in this replay.
    const guarded=inPlayback||ms===161501||ms===163741||ms===166821
    let interrupted=false
    focus.begin(id,guarded,()=>{interrupted=true},{onset,playing:inPlayback})
    const began=performance.now()
    for(const [i,frame] of frames.entries()){
      const delay=began+(i+1)*20-performance.now()
      if(delay>0)await wait(delay)
      focus.observe(id,...frame,!!playing[onset/20+i])
      if(i+1===confirmed)focus.sustained(id)
    }
    focus.boundary(id,last)
    const verdict=focus.final(id,!!result.text)
    if(verdict==='allow')verified.set(ms,result.text)
    if(ms===163741||ms===166821||ms===172781)assert.equal(interrupted,false)
  }
  assert.equal(focus.stats().speakerRefs,2)
  assert.equal(focus.stats().speakerTailChecks,1)
  assert.equal(focus.stats().speakerContinuations,1)
  assert.match(verified.get(21659)??'',/^да[.!]?$/iu)
  assert.match(verified.get(163741)??'',/^вечер/iu)
  assert.ok(!verified.has(166821)&&!verified.has(172781))
})

test('Первый короткий всплеск не отбирает реплику до настройки голоса',async t=>{
  const capture=localCapture(72146)
  if(!capture)return t.skip('Нет локальной записи')
  const f=new SpeakerFocus()
  t.after(()=>f.close())
  await f.prepare()
  const {audio,clock,playing}=capture
  const mic=new PhoneInput()
  const chunks:Buffer[]=[]
  const end=clock.findIndex(t=>t>=1943)
  for(let i=0;i<end;i+=160)chunks.push(mic.push(audio.subarray(i,Math.min(end,i+160)),!!playing[i/160]))
  chunks.push(mic.finish())
  const clip=Buffer.concat(chunks).subarray(clock.findIndex(t=>t>=836))
  const {when}=await assess(f,clip,'burst',true,false)
  assert.equal(when,undefined)
  assert.equal(f.stats().speakerRefs,0)
})
