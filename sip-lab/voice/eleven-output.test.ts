import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket } from 'ws'
import { conduct } from './campaign.ts'
import { ElevenOutput, type Synthesize } from './eleven-output.ts'
import { selectProfile } from './profiles.ts'
import { continuation } from './intro.ts'

const source=resolve(import.meta.dirname,'../.runtime/fixtures/tts')
const line='Угу, поняла. А пятнадцать тысяч за тонну — это уже с НДС?'
const message={id:'part',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:line}]}
const delta={type:'response.output_text.delta',item_id:message.id,content_index:0,response_id:'reply'}
const answer={id:'reply',status:'completed',output:[message]}
function localStream(){
  const hooks:Parameters<Synthesize>[0][]=[]
  const sent:string[]=[]
  let finishes=0,cancels=0
  const synth:Synthesize=h=>{
    hooks.push(h)
    return {write:s=>sent.push(s),finish:()=>finishes++,cancel:()=>cancels++}
  }
  return {synth,hooks,sent,counts:()=>({finishes,cancels})}
}
test('Оба локальных голоса запрашивают только текст с тем же микрофонным трактом',()=>{
  const female=selectProfile('eva').session, male=selectProfile('omni').session
  assert.deepEqual(female.audio.input,male.audio.input)
  for(const session of [female,male]){
    assert.deepEqual(session.output_modalities,['text'])
    assert.equal('output' in session.audio,false)
  }
  assert.match(continuation('eva'),/остановилась/)
  assert.doesNotMatch(continuation('eva'),/В истории осталось/)
})
test('Озвучиваем только ответ ассистента, до финала, без дублирования и без неполных сообщений',()=>{
  const lab=localStream(), failures:string[]=[]
  const out=new ElevenOutput(lab.synth,{
    enqueue(){}, audio(){assert.fail()}, finish(){assert.fail()},fail:r=>failures.push(r)
  })
  out.response({...answer,output:[{...message,role:'user'},{...message,type:'function_call'}]})
  assert.equal(lab.hooks.length,0)
  out.text({...delta,delta:line.slice(0,8)},false)
  assert.equal(lab.sent.join(''),line.slice(0,8))
  out.text({...delta,delta:line.slice(8)},false)
  out.text({...delta,text:line},true)
  out.response(answer)
  assert.equal(lab.sent.join(''),line)
  assert.equal(lab.counts().finishes,1)
  out.response({...answer,output:[{...message,status:'incomplete'}]})
  assert.deepEqual(failures,['eleven_incomplete'])
  assert.equal(lab.counts().cancels,1)
  lab.hooks[0].done()
  assert.deepEqual(failures,['eleven_incomplete'])
})

// Protocol events are local. Replay the Russian reference already produced
// by GPT-Live. No account, external request, SIP connection or campaign DB.
class Wire extends EventEmitter {
  readyState:number=WebSocket.OPEN
  bufferedAmount=0
  text:string[]=[]
  audio:Buffer[]=[]
  send(data:string|Buffer){
    if(typeof data==='string')this.text.push(data)
    else this.audio.push(Buffer.from(data))
  }
  close(){this.readyState=WebSocket.CLOSED}
  terminate(){this.close()}
  event(e:unknown){this.emit('message',Buffer.from(JSON.stringify(e)),false)}
  ack(id:string){this.emit('message',Buffer.from('MEDIA_MARK_PROCESSED '+id),false)}
  ws(){return this as unknown as WebSocket}
}
for(const mode of ['complete','before-audio','during-audio','error'] as const){
  test('Кампания · подтверждение АТС и прерывание · '+mode,async t=>{
    const wav=join(source,'price/after.wav')
    if(!existsSync(wav)||spawnSync('ffmpeg',['-version']).status!==0)return t.skip('Нет исходной пробы голоса или FFmpeg')
    assert.equal(JSON.parse(readFileSync(join(source,'index.json'),'utf8')).scenes[1].line,line)
    const pcma=execFileSync('ffmpeg',['-v','error','-i',wav,'-ac','1','-ar','8000','-f','alaw','pipe:1'])
    const tmp=mkdtempSync(join(tmpdir(),'glas-tts-'))
    const api=new Wire(),pbx=new Wire(),lab=localStream(),abort=new AbortController()
    const lines:unknown[]=[]
    const task=conduct({
      id:'',callerId:'robot',voice:'eva',instructions:'',tools:[],
      onTool:async()=>assert.fail(),onEvent:(type,e)=>{if(type==='transcript')lines.push(e.text)},
      recordingPath:join(tmp,'replay.wav'),signal:abort.signal
    },pbx.ws(),api.ws(),lab.synth)
    t.after(async()=>{abort.abort();api.emit('close');await task;rmSync(tmp,{recursive:true,force:true})})
    api.event({type:'response.created',response:{id:answer.id}})
    api.event({...delta,delta:line})
    api.event({...delta,type:'response.output_text.done',text:line})
    api.event({type:'response.done',response:answer})
    assert.equal(lab.sent.join(''),line)
    assert.equal(lines.length,0)
    const h=lab.hooks[0]
    if(mode==='error')h.error('eleven_rejected')
    else if(mode==='complete'){
      h.audio(pcma)
      h.done()
      assert.equal(lines.length,0)
      for(let i=0;i<pbx.text.length;i++){
        const mark=pbx.text[i]
        if(mark.startsWith('MARK_MEDIA '))pbx.ack(mark.split(' ')[1])
      }
      assert.deepEqual(lines,[line])
      assert.deepEqual(Buffer.concat(pbx.audio).subarray(0,pcma.length),pcma)
    }else{
      if(mode==='during-audio'){
        h.audio(pcma)
        pbx.ack('m1')
      }
      api.event({type:'input_audio_buffer.speech_started',item_id:'speech',audio_start_ms:0})
      const barrier=pbx.text.find(x=>x.startsWith('MARK_MEDIA b'))
      if(barrier)pbx.ack(barrier.split(' ')[1])
      await Promise.resolve()
      assert.equal(lab.counts().cancels,1)
      const packets=pbx.audio.length
      h.audio(pcma);h.done()
      assert.equal(pbx.audio.length,packets)
      const events=api.text.map(s=>JSON.parse(s))
      assert.equal(events.filter(e=>e.type==='conversation.item.delete'&&e.item_id===message.id).length,1)
      assert.ok(!events.some(e=>e.type==='conversation.item.truncate'))
      assert.equal(lines.length,0)
    }
    abort.abort()
    api.emit('close')
    const result=await task
    assert.deepEqual(result.transcript.map(l=>l.text),mode==='complete'?[line]:[])
    assert.equal(result.metrics.ttsCharacters,line.length)
    if(mode==='error')assert.equal(result.metrics.reason,'omni_synthesis_failed')
    if(mode==='during-audio')assert.equal(result.metrics.interruptedAssistantLines,1)
  })
}
