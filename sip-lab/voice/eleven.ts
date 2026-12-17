import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket } from 'ws'

export type ElevenConfig = { key:string, voiceId:string }
export interface ElevenStream {
  write(delta:string):void
  finish():void
  cancel():void
}
type Hooks = { audio:(alaw:Buffer)=>void, done:()=>void, error:(code:string)=>void }
type Connect = (url:URL,options:WebSocket.ClientOptions)=>WebSocket
export const elevenModel = 'eleven_flash_v2_5'
export const elevenSettings = {stability:0.46,similarity_boost:0.75,speed:1,use_speaker_boost:false} as const

function localSetting(kind:'key'|'voice') {
  const file=join(import.meta.dirname,'../.runtime','elevenlabs.'+kind)
  let fd:number|undefined
  try {
    // Validate the open descriptor, never follow a link to another secret.
    fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    const stat=fstatSync(fd)
    const mode=stat.mode&0o7777
    if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.size>1024||
        !(mode===0o600 || (kind==='voice' && mode===0o644))) throw Error()
    return readFileSync(fd,'utf8')
  } catch(e) {
    const missing=(e as NodeJS.ErrnoException).code==='ENOENT'
    throw Error('eleven_'+kind+(missing?'_missing':'_permissions'))
  } finally { if(fd!==undefined)closeSync(fd) }
}

export function validateElevenConfig(config:ElevenConfig):ElevenConfig {
  const key=config.key.trim(),voiceId=config.voiceId.trim()
  if(!/^[A-Za-z0-9._-]{16,512}$/.test(key)) throw Error('eleven_key_invalid')
  if(!/^[A-Za-z0-9_-]{8,128}$/.test(voiceId)) throw Error('eleven_voice_invalid')
  return {key,voiceId}
}

export function elevenConfig():ElevenConfig {
  return validateElevenConfig({
    key:process.env.ELEVENLABS_API_KEY??localSetting('key'),
    voiceId:process.env.ELEVENLABS_VOICE_ID??localSetting('voice')
  })
}

// One independent stream per assistant content part. No reconnection or replay
// after cancellation, even when the previous generation has not drained yet.
export function createEleven(config:ElevenConfig,hooks:Hooks,
    connect:Connect=(url,options)=>new WebSocket(url,options)):ElevenStream {
  const {key,voiceId}=validateElevenConfig(config)
  const url=new URL('wss://api.elevenlabs.io/v1/text-to-speech/'+voiceId+'/stream-input')
  url.searchParams.set('model_id',elevenModel)
  url.searchParams.set('language_code','ru')
  url.searchParams.set('output_format','alaw_8000')
  const ws=connect(url,{
    headers:{'xi-api-key':key},followRedirects:false,perMessageDeflate:false,
    handshakeTimeout:4500,maxPayload:1024*1024
  })
  let ready=false,ending=false,closed=false,sent=false,received=false
  let pending='',characters=0
  const idle=setTimeout(()=>stop('eleven_timeout'),6500)

  function stop(reason:'done'|'cancel'|string) {
    if(closed)return
    closed=true
    clearTimeout(idle)
    pending=''
    if(reason==='done') {
      ws.close()
      hooks.done()
    } else {
      ws.terminate()
      if(reason!=='cancel')hooks.error(reason)
    }
  }

  function send(message:Record<string,unknown>) {
    if(closed)return false
    if(ws.readyState!==WebSocket.OPEN||ws.bufferedAmount>64_000) {
      stop('eleven_transport')
      return false
    }
    try { ws.send(JSON.stringify(message)) }
    catch { stop('eleven_transport');return false }
    return true
  }

  function drain() {
    if(!ready||closed)return
    // OpenAI deltas can split Russian words. ElevenLabs expects one trailing
    // space per message, so only transmit complete words until the final delta.
    const boundary=ending?pending.length:pending.lastIndexOf(' ')+1
    const text=pending.slice(0,boundary).trim()
    pending=pending.slice(boundary)
    if(text) {
      sent=true
      if(!send({text:text+' '}))return
      idle.refresh()
    }
    if(ending) {
      if(!sent)return stop('eleven_empty_input')
      // EOS forces short replies through even below the first 50 characters.
      if(send({text:''}))idle.refresh()
    }
  }

  ws.once('open',()=>{
    if(!send({text:' ',voice_settings:elevenSettings,
      generation_config:{chunk_length_schedule:[50,100,160,240]}}))return
    ready=true
    idle.refresh()
    drain()
  })
  ws.on('message',(raw,binary)=>{
    if(closed)return
    if(binary||!ready||!sent)return stop('eleven_protocol')
    try {
      const event=JSON.parse(raw.toString())
      if(!event||typeof event!=='object')return stop('eleven_protocol')
      if(event.error||event.detail)return stop('eleven_rejected')
      const final=event.isFinal===true||event.is_final===true
      if(event.audio!=null&&event.audio!=='') {
        const encoded=event.audio
        if(typeof encoded!=='string'||encoded.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
          return stop('eleven_audio_invalid')
        const audio=Buffer.from(encoded,'base64')
        received=true
        idle.refresh()
        hooks.audio(audio)
      } else if(!final)return stop('eleven_protocol')
      if(final)stop(!ending?'eleven_protocol':received?'done':'eleven_no_audio')
    } catch {stop('eleven_protocol')}
  })
  ws.on('unexpected-response',(_,response)=>{
    response.resume()
    stop('eleven_http_'+(response.statusCode??0))
  })
  ws.on('error',()=>stop('eleven_connection'))
  ws.once('close',()=>stop('eleven_closed'))

  return {
    write(delta) {
      if(closed||ending||!delta)return
      characters+=delta.length
      if(characters>4096)return stop('eleven_text_limit')
      pending+=delta.replace(/\s+/gu,' ')
      drain()
    },
    finish() {
      if(closed||ending)return
      ending=true
      drain()
    },
    cancel() {stop('cancel')}
  }
}
