import { connection, selectProfile, pbxCommand, pbxEvent, type Profile } from './profiles.ts'
import { WebSocket } from 'ws'
import { OmniVoice } from './omni.ts'
import { linkOmni } from './omni-call.ts'
import { unsupportedOption } from './recognition.ts'

type Logger = (name:string, fields?:Record<string,string|number>)=>void
// Only the local controller can create a session. No audio or generation before answer.
let preparing=false
let pending: {ws:WebSocket,pcm:boolean,local:OmniVoice}|undefined
let warm:OmniVoice|undefined
let cool:NodeJS.Timeout|undefined
let expiry: NodeJS.Timeout|undefined

export function sessionPending() { return preparing || !!pending }

export function disarm() {
  clearTimeout(expiry)
  clearTimeout(cool)
  warm?.close()
  warm=undefined
  pending?.local.close()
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
    const settings=selectProfile(profile)
    const {model,pcm,format,session,voice,provider}=settings
    let dest: ReturnType<typeof connection>
    try {dest=connection(settings)} catch {throw Error('check_local_'+provider+'_key')}
    clearTimeout(cool)
    if(warm&&(!warm.alive||warm.voice!==profile)){
      warm.close()
      warm=undefined
    }
    local=warm??OmniVoice.forCall(log,profile)
    warm=undefined
    if(!local.alive)await local.prepare()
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
      let minimal=model==='gpt-realtime-2.1-mini'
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
          if(e.type==='session.created') configure()
          if(e.type!=='session.updated'||settled) return
          const a=e.session.audio
          const vad=a.input.turn_detection
          if(a.input.format.type!=='audio/pcma' || vad?.type!=='server_vad' ||
             vad.create_response!==false || vad.interrupt_response!==false ||
             e.session.output_modalities?.join()!=='text' || !local?.alive)
            return fail('unsupported_omni_session')
          settled=true
          clearTimeout(timer)
          ws.off('message',setup)
          log(probe?'realtime_probe':'realtime_ready',{provider,profile,voice,model,codec:format.type})
          resolve()
        }catch {fail('api_setup_error')}
      }
      ws.on('message',setup)
    })
    if(probe) {
      ws.close()
      warm=local
      cool=setTimeout(()=>{warm?.close();warm=undefined},240_000)
    }
    else {
      pending={ws,pcm,local}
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
  const {ws:api,local}=pending
  clearTimeout(expiry)
  pending=undefined
  if(api.readyState!==WebSocket.OPEN) {local.close();pbx.close();return}
  return linkOmni(pbx,api,local,log)
}
