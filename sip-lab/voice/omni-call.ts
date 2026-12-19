import { WebSocket } from 'ws'
import { Playout } from './playout.ts'
import { PhoneInput } from './input.ts'
import { hasSound } from './pcma.ts'
import {helloFor} from './local-profile.ts'
import type { OmniVoice } from './omni.ts'
import { OmniTurnText } from './omni-turn.ts'

type Logger=(name:string,fields?:Record<string,string|number>)=>void
type Voice=Pick<OmniVoice,'voice'|'render'|'cancelPending'|'greeting'|'close'>
type Turn={
  key:string,started:number,response?:string,stream:OmniTurnText,parts:string[],
  sent:number,played:number,rendering:boolean,complete:boolean,firstDelta?:boolean,firstAck?:boolean,firstSound?:boolean
}
const code=(x:unknown)=>typeof x==='string' && /^[a-zA-Z0-9._-]{1,90}$/.test(x)?x:'unknown'

// OpenAI hears only live PCMA. Local TTS gets a single short phrase at a time.
// Out-of-band responses enter history only after an Asterisk playback acknowledgement.
export function linkOmni(pbx:WebSocket,api:WebSocket,tts:Voice,log:Logger) {
  const started=performance.now()
  const at=()=>Math.round(performance.now()-started)
  const play=new Playout(pbx,log,stop)
  const microphone=new PhoneInput()
  let ended=false, speaking=false, input=0, output=0, turns=0, replies=0, breaks=0, lastEnd=0
  let latestSpeech:string|undefined
  let earlyCommit:string|undefined
  const committed=new Set<string>()
  let turn:Turn|undefined,flushing:Turn|undefined
  let watchdog:NodeJS.Timeout|undefined
  const hardStop=setTimeout(()=>stop('time_limit'),175_000)
  const greeting=setTimeout(()=>{
    if(!ended && !speaking && !turn && !turns) {
      turn=createTurn('hello',0)
      turn.complete=true
      turn.parts.push(helloFor(tts.voice))
      speak(turn,tts.greeting)
    }
  },300)
  function stop(reason:string) {
    if(ended)return
    ended=true
    turn=flushing=undefined
    clearTimeout(watchdog)
    clearTimeout(hardStop)
    clearTimeout(greeting)
    microphone.finish()
    play.close()
    tts.close()
    api.close()
    if(pbx.readyState===WebSocket.OPEN) {
      pbx.send('FLUSH_MEDIA')
      pbx.send('HANGUP')
    }
    setTimeout(()=>{pbx.terminate();api.terminate()},1500).unref()
    log('realtime_end',{profile:tts.voice,reason,ms:at(),mic_ms:Math.round(input/8),
      generated_ms:Math.round(output/8),turns,replies,interruptions:breaks,...play.stats()})
  }
  function send(event:Record<string,unknown>) {
    if(ended)return
    if(api.readyState!==WebSocket.OPEN||api.bufferedAmount>40_000)return stop('api_transport')
    api.send(JSON.stringify(event))
  }
  function createTurn(key:string,start:number):Turn {
    const t:Turn={
      key,started:start,parts:[],sent:0,played:0,rendering:false,complete:false,
      stream:new OmniTurnText(phrase=>{
        t.parts.push(phrase)
        pump(t)
      })
    }
    return t
  }
  // Serialize rendering, but begin the next phrase as soon as the first
  // is in Playout. Waiting for the last ACK here would add a second pause.
  function pump(t:Turn){
    const current=()=>turn===t&&!ended&&!speaking
    if(!current()||t.rendering||t.sent===t.parts.length)return
    t.rendering=true
    const text=t.parts[t.sent]
    log('omni_text',{turn:t.key,part:t.sent,since_stop_ms:at()-t.started,characters:text.length})
    void tts.render(text,current).then(data=>{
      if(!current())return
      t.rendering=false
      if(!data.length)return stop('omni_empty_audio')
      speak(t,data)
      pump(t)
    }).catch(()=>{if(current())stop('omni_synthesis_failed')})
  }
  function speak(t:Turn,audio:Buffer) {
    if(ended || speaking || turn!==t || !audio.length)return
    const index=t.sent++
    if(!index){
      replies++
      log('audio_out',{profile:tts.voice,turn:t.key,at:at(),since_stop_ms:at()-t.started})
    }
    output+=audio.length
    play.push(t.key,index,audio)
    play.finish(t.key,index)
  }
  play.onConfirmed=(key,packet)=>{
    if(!turn||turn.key!==key||turn.firstSound||ended)return
    if(!turn.firstAck){
      turn.firstAck=true
      log('omni_first_ack',{turn:key,since_stop_ms:at()-turn.started})
    }
    // ACK of the first frame containing sound is a PBX metric. It does
    // not include the handset jitter buffer or speech-end VAD latency.
    if(hasSound(packet)){
      turn.firstSound=true
      log('omni_first_sound',{turn:key,since_stop_ms:at()-turn.started})
    }
  }
  play.onPlayed=(key,index)=>{
    const t=turn?.key===key?turn:flushing?.key===key?flushing:undefined
    if(!t||ended)return
    if(index!==t.played||index>=t.sent)return stop('omni_playback_order')
    t.played++
    send({type:'conversation.item.create',item:{type:'message',role:'assistant',
      content:[{type:'output_text',text:t.parts[index]}]}})
    log('omni_played',{turn:key,part:index,at:at()})
    if(t===turn&&t.complete&&t.played===t.parts.length)turn=undefined
  }
  function interrupt() {
    const old=turn
    turn=undefined
    clearTimeout(watchdog)
    if(!old)return
    const t=at()
    // A final packet ACK already in flight still counts up to the flush
    // barrier, but never append a late answer after the next user commit.
    if(play.playing&&!flushing)flushing=old
    const cleared=play.interrupt()
    if(old.rendering)tts.cancelPending()
    if(old.response)send({type:'response.cancel',response_id:old.response})
    breaks++
    void cleared.then(cuts=>{
      if(flushing===old)flushing=undefined
      if(!ended)log('barge_in',{queue_ms:at()-t,played_ms:cuts[0]?.audio_end_ms??0,
        stage:old.sent>old.played?'playback':old.rendering?'synthesis':'text'})
    }).catch(()=>stop('flush_error'))
  }
  function respond() {
    if(speaking||ended)return
    if(turn)interrupt()
    flushing=undefined
    turn=createTurn(String(++turns),lastEnd||at())
    watchdog=setTimeout(()=>stop('omni_answer_timeout'),30_000)
    send({type:'response.create',response:{conversation:'none',output_modalities:['text'],
      metadata:{turn:turn.key}}})
  }

  log('realtime_start',{profile:tts.voice,codec:'alaw'})
  pbx.on('close',()=>stop('phone_closed'))
  pbx.on('error',()=>stop('pbx_error'))
  api.on('error',()=>stop('api_error'))
  api.on('close',()=>stop('api_closed'))
  pbx.on('message',(raw,binary)=>{
    if(ended)return
    if(!binary){play.control(raw.toString().trim());return}
    if(!Buffer.isBuffer(raw)||!raw.length)return
    input+=raw.length
    const audio=microphone.push(raw,play.playing)
    if(audio.length)send({type:'input_audio_buffer.append',audio:audio.toString('base64')})
  })
  api.on('message',raw=>{
    if(ended)return
    try {
      const e=JSON.parse(raw.toString())
      switch(e.type) {
        case 'input_audio_buffer.speech_started':
          if(e.item_id&&(e.item_id===latestSpeech||committed.has(e.item_id)))break
          latestSpeech=e.item_id
          earlyCommit=undefined
          speaking=true
          clearTimeout(greeting)
          log('speech_start',{at:at()})
          interrupt()
          break
        case 'input_audio_buffer.speech_stopped':
          if(e.item_id&&latestSpeech&&e.item_id!==latestSpeech)break
          speaking=false
          lastEnd=at()
          log('speech_stop',{at:lastEnd})
          if(earlyCommit&&earlyCommit===e.item_id){
            earlyCommit=undefined
            respond()
          }
          break
        case 'input_audio_buffer.committed':
          if(e.item_id){
            if(committed.has(e.item_id)||latestSpeech&&latestSpeech!==e.item_id)break
            committed.add(e.item_id)
            if(speaking){earlyCommit=e.item_id;break}
          }
          respond()
          break
        case 'response.created':
          if(!turn || e.response.metadata?.turn!==turn.key || speaking || turn.complete ||
             (turn.response && turn.response!==e.response.id))
            send({type:'response.cancel',response_id:e.response.id})
          else turn.response=e.response.id
          break
        case 'response.output_text.delta':
        case 'response.output_text.done':
          if(turn?.response && turn.response===e.response_id){
            if(!turn.firstDelta&&e.type==='response.output_text.delta'){
              turn.firstDelta=true
              log('omni_delta',{turn:turn.key,since_stop_ms:at()-turn.started})
            }
            turn.stream.text(e,e.type==='response.output_text.done')
          }
          break
        case 'response.done': {
          const r=e.response
          log('response_done',{status:code(r.status),tokens:r.usage?.total_tokens??0})
          if(!turn?.response||turn.response!==r.id)break
          turn.response=undefined
          if(r.status!=='completed') {stop('omni_'+code(r.status));break}
          turn.stream.complete(r.output)
          turn.complete=true
          clearTimeout(watchdog)
          if(turn.played===turn.parts.length)turn=undefined
          break
        }
        case 'error': {
          const name=code(e.error?.code)
          log('api_error',{code:name,param:code(e.error?.param)})
          if(name!=='response_cancel_not_active')stop('api_'+name)
          break
        }
      }
    } catch {stop('omni_stream_error')}
  })
}
