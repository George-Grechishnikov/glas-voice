import { connection, selectProfile, pbxCommand, pbxEvent, type Profile } from './profiles.ts'
import { WebSocket } from 'ws'
import { Playout } from './playout.ts'
import { OmniVoice } from './omni.ts'
import { linkOmni } from './omni-call.ts'
import { unsupportedOption } from './recognition.ts'
import { PhoneInput } from './input.ts'
import { ElevenOutput, prepareEleven, type Synthesize } from './eleven-output.ts'

type Logger = (name:string, fields?:Record<string,string|number>)=>void
const original = [
    'Ты голосовой ИИ-помощник команды, которая разрабатывает робота для закупки зерна. Сейчас пробный звонок участнику команды.',
    'В начале по-русски кратко поздоровайся, представься голосовым ИИ-помощником по закупке зерна, скажи, что тебя можно перебивать, и спроси, что обсудим.',
    'Веди живой разговор на русском. Следуй за темой человека. Не читай анкету. Слушай, реагируй на уточнения, задавай по одному вопросу.',
    'Говори естественно и коротко, обычно одно-два предложения. При перебивании сразу слушай, отвечай на последнюю реплику. Не продолжай прерванную фразу без просьбы.',
    'Если речь о реальном предложении зерна, уточни по смыслу культуру, тонны, качество, место отгрузки, цену и условия. Не переспрашивай известное. Уточняй неразборчивое.',
    'Не выдумывай факты, поставщиков, цены, объёмы, возможности и договорённости. У тебя нет доступа к рынку и базе. Нельзя обещать сделку, запись или обратный звонок.',
    'Не запрашивай персональные или платёжные данные. На прощание попрощайся одной фразой.'].join('\n')

// Only the local controller can create a session. No audio or generation before answer.
let preparing=false
let pending: {ws:WebSocket,pcm:boolean,local?:OmniVoice,synth?:Synthesize}|undefined
let warm:OmniVoice|undefined
let cool:NodeJS.Timeout|undefined
let expiry: NodeJS.Timeout|undefined

export function sessionPending() { return preparing || !!pending }

export function disarm() {
  clearTimeout(expiry)
  clearTimeout(cool)
  warm?.close()
  warm=undefined
  pending?.local?.close()
  const ws=pending?.ws
  pending=undefined
  ws?.close()
}

const safe=(value:unknown)=>typeof value==='string' && /^[a-zA-Z0-9._-]{1,90}$/.test(value) ? value : 'unknown'
export async function prepareRealtime(probe:boolean, log:Logger, profile:Profile) {
  if (preparing || pending) throw Error('busy')
  preparing=true
  let local:OmniVoice|undefined
  try {
    const settings=selectProfile(profile,original)
    const {model,pcm,format,session,voice,provider}=settings
    const synth=profile==='elevenlabs'?prepareEleven():undefined
    let dest: ReturnType<typeof connection>
    try {dest=connection(settings)} catch {throw Error('check_local_'+provider+'_key')}
    if(profile==='omni') {
      clearTimeout(cool)
      local=warm?.alive?warm:OmniVoice.forCall(log)
      warm=undefined
      if(!local.alive) await local.prepare()
    }
    const ws=new WebSocket(dest.url,{
      headers:{Authorization:dest.authorization}, handshakeTimeout:9000, perMessageDeflate:false,
      followRedirects:false, maxPayload:4*1024*1024
    })
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>fail('api_timeout'),12000)
      let settled=false
      function fail(reason:string) {
        if (settled) return
        settled=true
        clearTimeout(timer)
        ws.terminate()
        reject(Error(reason))
      }
      ws.on('error',()=>fail('api_connection_error'))
      ws.on('unexpected-response',(_,res)=>{res.resume(); fail('api_http_'+res.statusCode)})
      ws.on('close',()=>{
        if (pending?.ws===ws) disarm()
        fail('api_disconnected')
      })
      let minimal=profile==='omni'&&model==='gpt-realtime-2.1-mini'
      const configure=()=>ws.send(JSON.stringify({type:'session.update',session:minimal?
        {...session,reasoning:{effort:'minimal'}}:session}))
      const setup=(raw:WebSocket.RawData)=>{
        try {
          const e=JSON.parse(raw.toString())
          if(e.type==='error'&&minimal&&e.error&&['reasoning','unspecified'].includes(unsupportedOption(e.error)??'')){
            minimal=false
            return configure()
          }
          if(e.type==='error') return fail('api_'+safe(e.error?.code))
          if(!pcm && e.type==='session.created') configure()
          if(e.type!=='session.updated'||settled) return
          const a=e.session.audio
          if(profile==='omni') {
            const vad=a.input.turn_detection
            if(a.input.format.type!=='audio/pcma' || vad?.type!=='server_vad' ||
               vad.create_response!==false || vad.interrupt_response!==false ||
               e.session.output_modalities?.join()!=='text' || !local?.alive)
              return fail('unsupported_omni_session')
          } else if(synth) {
            if(a.input.format.type!=='audio/pcma'||a.input.turn_detection?.type!=='server_vad'||
              !a.input.turn_detection.interrupt_response||!a.input.turn_detection.create_response||
              e.session.output_modalities?.join()!=='text') return fail('unsupported_eleven_session')
          } else if(a.input.format.type!==format.type || a.output.format.type!==format.type ||
             a.output.voice!==voice || a.input.turn_detection?.type!=='server_vad' ||
             (pcm && (a.output.role!=='casual'||a.input.format.rate!==16000||a.output.format.rate!==16000)) ||
             (!pcm && (!a.input.turn_detection.interrupt_response || !a.input.turn_detection.create_response)))
            return fail('unsupported_session')
          settled=true
          clearTimeout(timer)
          ws.off('message',setup)
          log(probe?'realtime_probe':'realtime_ready',{provider,profile,voice,model,codec:format.type})
          resolve()
        }catch {fail('api_setup_error')}
      }
      ws.on('message',setup)
      if(pcm) ws.once('open',()=>ws.send(JSON.stringify({type:'session.update',session})))
    })
    if(probe) {
      ws.close()
      if(local) {
        warm=local
        cool=setTimeout(()=>{warm?.close();warm=undefined},240_000)
      }
    }
    else {
      pending={ws,pcm,local,synth}
      expiry=setTimeout(()=>{log('realtime_no_answer');disarm()},36_000)
    }
    return {model,profile,voice,pcm}
  } catch(e) {local?.close();throw e} finally { preparing=false }
}

// A lab-only check of the actual Asterisk control channel. No microphone or model.
function checkBridge(pbx:WebSocket, log:Logger,pcm:boolean) {
  const codec=pcm?'slin16':'alaw'
  const started=performance.now()
  let phase=0
  pbx.on('message',(data,binary)=>{
    if(binary) return
    let event:string
    try {event=pbxEvent(pcm,data.toString())} catch {pbx.close();return}
    if(event==='MEDIA_MARK_PROCESSED check' && phase===0) {
      phase++
      pbx.send(pbxCommand(pcm,'FLUSH_MEDIA'))
      pbx.send(pbxCommand(pcm,'MARK_MEDIA cleared'))
    } else if(event==='MEDIA_MARK_PROCESSED cleared' && phase===1) {
      phase++
      log(codec+'_bridge_ok',{ms:Math.round(performance.now()-started)})
    }
  })
  pbx.once('close',()=>{if(phase!==2) log(codec+'_bridge_failed')})
  pbx.send(pbxCommand(pcm,'MARK_MEDIA check'))
}

export function linkRealtime(pbx:WebSocket, log:Logger,pcm=false) {
  if(!pending) return checkBridge(pbx,log,pcm)
  if(pending.pcm!==pcm) return pbx.close()
  const bytesPerMs=pcm?32:8
  const api: WebSocket=pending.ws
  const local=pending.local
  const synth=pending.synth
  clearTimeout(expiry)
  pending=undefined
  if(api.readyState!==WebSocket.OPEN) {local?.close();pbx.close();return}
  if(local)return linkOmni(pbx,api,local,log)
  const start=performance.now()
  const elapsed=()=>Math.round(performance.now()-start)
  let ended=false, speaking=false, input=0, output=0, turns=0, replies=0, breaks=0
  let lastEnd=0, active='', first=true, audioStarted=false
  const ignored=new Set<string>()
  const play=new Playout(pbx,log,stop,pcm)
  function push(data:Buffer,id:string,index:number){
    if(!audioStarted) {
      audioStarted=true
      replies++
      log('audio_out',{at:elapsed(),since_stop_ms:elapsed()-lastEnd})
    }
    output+=data.length
    play.push(id,index,data)
  }
  const tts=synth?new ElevenOutput(synth,{
    enqueue(){},audio:(id,index,data)=>{if(!ended)push(data,id,index)},
    finish:(id,index)=>play.finish(id,index),fail:stop
  }):undefined
  const removed=new Set<string>()
  function forgetText(id:string){
    if(removed.has(id)||ended)return
    removed.add(id)
    send({type:'conversation.item.delete',item_id:id,event_id:'discard_tts_'+removed.size})
  }
  const microphone=pcm?undefined:new PhoneInput()
  const deadline=setTimeout(()=>stop('time_limit'),175_000)
  const greeting=setTimeout(()=>{
    if(first&&!speaking&&!active)send(pcm?{type:'response.create'}:
      {type:'response.create',response:{metadata:{purpose:'opening'}}})
  },350)
  function stop(reason:string) {
    if(ended) return
    ended=true
    clearTimeout(deadline)
    clearTimeout(greeting)
    microphone?.finish()
    tts?.cancel()
    play.close()
    api.close()
    if(pbx.readyState===WebSocket.OPEN) {
      pbx.send(pbxCommand(pcm,'FLUSH_MEDIA'))
      pbx.send(pbxCommand(pcm,'HANGUP'))
    }
    setTimeout(()=>{pbx.terminate();api.terminate()},1500).unref()
    log('realtime_end',{reason,ms:elapsed(),mic_ms:Math.round(input/bytesPerMs),generated_ms:Math.round(output/bytesPerMs),turns,replies,interruptions:breaks,...play.stats()})
  }
  function send(data:Record<string,unknown>) {
    if(ended) return
    if(api.readyState!==WebSocket.OPEN || api.bufferedAmount>40_000) return stop('api_transport')
    api.send(JSON.stringify(data))
  }
  async function interrupt() {
    const t=elapsed()
    if(active) {
      ignored.add(active)
      if(pcm) send({type:'response.cancel',response_id:active})
    }
    if(tts)for(const id of tts.cancel())forgetText(id)
    const cuts=await play.interrupt() // also flush audio after response.done
    if(ended || !cuts.length) return
    breaks++
    for(const cut of cuts) {
      if(tts)forgetText(cut.item_id)
      else send({type:'conversation.item.truncate',...cut})
      log('barge_in',{queue_ms:elapsed()-t,played_ms:cut.audio_end_ms})
    }
  }
  log('realtime_start',{codec:pcm?'slin16':'alaw'})
  pbx.on('close',()=>stop('phone_closed'))
  pbx.on('error',()=>stop('pbx_error'))
  api.on('error',()=>stop('api_error'))
  api.on('close',()=>stop('api_closed'))
  pbx.on('message',(raw,binary)=>{
    if(ended) return
    if(!binary) {
      try {play.control(pbxEvent(pcm,raw.toString()))} catch {stop('control_error')}
      return
    }
    if(!Buffer.isBuffer(raw)||!raw.length) return
    input+=raw.length
    const audio=microphone?microphone.push(raw,play.playing):raw
    if(audio.length)send({type:'input_audio_buffer.append',audio:audio.toString('base64')})
  })
  api.on('message',raw=>{
    if(ended) return
    try {
      const e=JSON.parse(raw.toString())
      switch(e.type) {
        case 'input_audio_buffer.speech_started':
          speaking=true
          first=false
          clearTimeout(greeting)
          log('speech_start',{at:elapsed()})
          void interrupt().catch(()=>stop('flush_error'))
          break
        case 'input_audio_buffer.speech_stopped':
          speaking=false
          turns++
          lastEnd=elapsed()
          log('speech_stop',{at:lastEnd})
          break
        case 'conversation.item.truncated':
          log('truncated',{ms:e.audio_end_ms})
          break
        case 'response.created':
          if(ignored.has(e.response.id)||active===e.response.id)break
          if(speaking||e.response.metadata?.purpose==='opening'&&!first) {
            ignored.add(e.response.id)
            send({type:'response.cancel',response_id:e.response.id})
            break
          }
          active=e.response.id
          first=false
          audioStarted=false
          break
        case 'response.output_text.delta':
        case 'response.output_text.done':
          if(tts&&!speaking&&active===e.response_id&&!ignored.has(e.response_id))
            tts.text(e,e.type==='response.output_text.done')
          break
        case 'response.output_audio.delta': {
          if(speaking||active!==e.response_id||ignored.has(e.response_id))return
          if(tts)return stop('eleven_unexpected_audio')
          const data=Buffer.from(e.delta,'base64')
          push(data,e.item_id,e.content_index)
          break
        }
        case 'response.output_audio.done':
          play.finish(e.item_id,e.content_index)
          break
        case 'response.done': {
          const r=e.response
          if(r.id!==active)break
          if(ignored.has(r.id)||speaking){active='';break}
          if(tts){
            if(r.status==='completed')tts.response(r)
            else void interrupt().catch(()=>stop('flush_error'))
          }
          active=''
          log('response_done',{status:safe(r.status),tokens:r.usage?.total_tokens??0})
          if(r.status==='failed') stop('failed_'+safe(r.status_details?.error?.code))
          break
        }
        case 'error': {
          const code=safe(e.error?.code)
          if(tts&&e.error?.event_id?.startsWith('discard_tts_')&&code==='item_not_found')break
          log('api_error',{code,param:safe(e.error?.param)})
          if(!['response_cancel_not_active','conversation_already_has_active_response','audio_end_ms_out_of_bounds'].includes(code))
            stop('api_'+code)
          break
        }
      }
    } catch { stop('stream_error') }
  })
}
