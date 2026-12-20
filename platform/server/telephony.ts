// The internal SIP extension and the single-use T2 test line are mutually
// exclusive. Neither transport accepts a destination from the HTTP request.
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { WebSocket } from 'ws'
import { pbx } from './private-pbx.ts'
import { LocalPhone, callerId, extension, localToken } from '../../sip-lab/voice/local-ami.ts'
import { conduct, connectCampaign, notify, type Options, type Result } from '../../sip-lab/voice/campaign.ts'
import { omniConfigured } from '../../sip-lab/voice/omni.ts'
import { gigaChatConfigured } from '../../sip-lab/voice/gigachat.ts'
import { gigaamConfigured } from '../../sip-lab/voice/gigaam.ts'
import { speechkitConfigured } from '../../sip-lab/voice/speechkit.ts'
import { yandexDialogConfigured } from '../../sip-lab/voice/yandex-dialog.ts'
import { isCampaignVoice, type PhoneStatus, type VoiceStatus } from '../shared.ts'
import { inspectT2, readT2Grant, t2Enabled, type T2Grant } from './t2-line.ts'
import { dialT2 } from './t2-media.ts'
import { blockedNumber } from './store.ts'

// Only report local configuration. Network authentication happens on the call path.
export function voiceStatus():VoiceStatus {
  return {gigaamConfigured:gigaamConfigured(),gigaChatConfigured:gigaChatConfigured(),omniConfigured:omniConfigured('omni'),evaConfigured:omniConfigured('eva'),speechkitConfigured:speechkitConfigured(),yandexDialogConfigured:yandexDialogConfigured()}
}

let dialing = false

async function health() {
  if (pbx) return pbx.health()
  const response = await fetch('http://127.0.0.1:8787/health',{
    redirect:'error',signal:AbortSignal.timeout(1800)
  })
  if (!response.ok) throw Error('voice_offline')
  const health = await response.json() as {ready:boolean,platform:boolean,busy:boolean}
  if (!health.ready || !health.platform) throw Error('voice_update')
  return {busy:health.busy}
}

export async function phoneStatus():Promise<PhoneStatus> {
  if (t2Enabled) {
    const status: PhoneStatus = {
      ...voiceStatus(), transport: 't2', online: true, registered: false, busy: dialing, callerIds: [callerId], extension,
      detail: dialing ? 'Т2 · линия занята' : 'Т2 · нужно новое разрешение на звонок'
    }
    const permit = readT2Grant()
    if (!permit || dialing) return status
    if (await blockedNumber(permit.target)) return { ...status, detail: 'Т2 · номер в стоп-листе' }
    const check = await inspectT2(permit.owner)
    return { ...status, registered: check === 'ready', online: check !== 'offline', busy: check === 'busy',
      detail: check === 'ready' ? 'Т2 · iPhone подключён' : check === 'busy' ? 'Т2 · линия занята' : 'Т2 · проверьте Bluetooth и звук iPhone' }
  }
  const phone = new LocalPhone(pbx?.ami)
  const status:PhoneStatus = {
    ...voiceStatus(),
    ...(pbx && { vpnHost: pbx.address, vpnLocalOnly: process.env.GLAS_WG_BIND?.startsWith('127.0.0.1:') }),
    online:false,registered:false,busy:dialing,callerIds:[callerId],extension,detail:pbx?'Серверная АТС недоступна':'Локальная АТС недоступна'
  }
  try {
    await phone.login(false)
    const sip = await phone.state()
    status.registered = sip.registered
    if(sip.registered)status.client=await phone.client()
    status.busy ||= sip.busy
    status.detail = 'Голосовой сервер недоступен'
    const live = await health()
    status.busy ||= live.busy
    status.online = true
    if (status.busy) status.detail = 'Линия занята'
    else if (status.registered) status.detail = 'SIP-линия готова'
    else if (status.vpnLocalOnly) status.detail = 'WireGuard доступен только внутри сервера'
    else status.detail = pbx ? 'Откройте WireGuard и Zoiper на iPhone' : 'Зарегистрируйте labuser в локальной АТС'
  } catch (e) {
    if (e instanceof Error && e.message==='voice_update') status.detail='Перезапустите голосовой сервер с поддержкой платформы'
  } finally { await phone.close() }
  return status
}

function reserve(tag:string,signal:AbortSignal):Promise<WebSocket> {
  const ws = new WebSocket(pbx?.mediaUrl ?? 'ws://127.0.0.1:8787/media','platform',{
    headers:{authorization:'Bearer '+(pbx?.token ?? localToken('voice-control')),'X-Call-Tag':tag},
    handshakeTimeout:2000,followRedirects:false,maxPayload:65500,perMessageDeflate:false
  })
  ws.on('error',()=>{})
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(fail,2800)
    function remove() {
      clearTimeout(timer)
      signal.removeEventListener('abort',fail)
      ws.off('close',fail)
      ws.off('message',onMessage)
    }
    function fail() {
      remove()
      ws.terminate()
      reject(Error('media_reservation_failed'))
    }
    function onMessage(data:WebSocket.RawData,binary:boolean) {
      if(binary || data.toString()!=='RESERVED') return fail()
      remove()
      resolve(ws)
    }
    ws.once('message',onMessage)
    ws.once('close',fail)
    signal.addEventListener('abort',fail,{once:true})
    if(signal.aborted) fail()
  })
}

function notAnswered(reason:string,status:'failed'|'busy'|'no_answer'='failed'):Result {
  return {status,transcript:[],durationMs:0,metrics:{reason,recording:false,callerId,extension}}
}

function ring(phone:LocalPhone,tag:string,media:WebSocket,api:WebSocket,opts:Options) {
  return new Promise<Result>((resolve,reject)=>{
    let settled=false
    let rang=false
    const details={callerId,extension}
    const timer=setTimeout(()=>fail('no_answer','ring_timeout'),34_000)
    const aborted=()=>fail('failed','aborted')
    const disconnected=()=>fail('failed','transport_closed')
    function detach() {
      settled=true
      clearTimeout(timer)
      phone.onFailure=phone.onRinging=undefined
      opts.signal.removeEventListener('abort',aborted)
      media.off('close',disconnected)
      api.off('close',disconnected)
      media.off('message',start)
    }
    function fail(status:'failed'|'busy'|'no_answer',reason:string) {
      if(settled) return
      detach()
      resolve(notAnswered(reason,status))
    }
    function ringing() {
      if(settled||rang) return
      rang=true
      notify(opts,'ringing',details)
    }
    function start(data:WebSocket.RawData,binary:boolean) {
      if(settled) return
      const [event,...fields]=data.toString().trim().split(/\s+/)
      const info=Object.fromEntries(fields.map(s=>s.split(':',2)))
      if(binary||event!=='MEDIA_START'||info.format!=='alaw'||info.ptime!=='20'||info.optimal_frame_size!=='160')
        return fail('failed','media_format')
      detach()
      phone.answered()
      notify(opts,'answered',details)
      conduct({...opts, drainReceiver: !!pbx},media,api).then(resolve,reject)
    }
    phone.onFailure=fail
    phone.onRinging=ringing
    media.once('message',start)
    media.once('close',disconnected)
    api.once('close',disconnected)
    opts.signal.addEventListener('abort',aborted,{once:true})
    if(opts.signal.aborted) return aborted()
    if(api.readyState!==WebSocket.OPEN||media.readyState!==WebSocket.OPEN) return disconnected()
    void phone.originate(tag).catch(()=>fail('failed','originate_failed'))
  })
}

export async function dial(opts:Options,stillAuthorized:()=>Promise<boolean>, t2?: T2Grant):Promise<Result> {
  if (t2Enabled !== !!t2 || t2 && (!opts.giga || !opts.speechkit || opts.voice !== 'omni')) return notAnswered('authorization_changed')
  if(dialing) return notAnswered('line_busy','busy')
  if(opts.signal.aborted) return notAnswered('aborted')
  if(!isCampaignVoice(opts.voice)||!omniConfigured(opts.voice))return notAnswered('omni_unavailable')
  if(opts.giga&&(opts.yandexOnly||opts.tools.length))return notAnswered('giga_route_conflict')
  if(opts.giga&&!opts.speechkit&&!gigaamConfigured())return notAnswered('gigaam_unavailable')
  if(opts.giga&&!gigaChatConfigured())return notAnswered('gigachat_unavailable')
  if(opts.speechkit&&!speechkitConfigured())return notAnswered('speechkit_unavailable')
  if(opts.yandexOnly&&(!opts.speechkit||!yandexDialogConfigured()))return notAnswered('yandex_dialog_unavailable')
  if(!opts.id || opts.callerId!==callerId) return notAnswered('invalid_caller')
  if(!isAbsolute(opts.recordingPath)||existsSync(opts.recordingPath)) return notAnswered('invalid_recording_path')
  try { accessSync(dirname(opts.recordingPath),constants.W_OK) }
  catch { return notAnswered('recording_unavailable') }
  dialing=true
  const phone=new LocalPhone(pbx?.ami)
  let media:WebSocket|undefined,api:WebSocket|undefined
  let stage='ami_unavailable'
  try {
    notify(opts,'dialing',{callerId,extension})
    if (t2) {
      stage = 'gigachat_unavailable'
      api = await connectCampaign(opts)
      stage = 't2_media'
      return await dialT2(opts, api, t2, stillAuthorized)
    }
    await phone.login(true)
    const sip=await phone.state()
    if(!sip.registered) return notAnswered('sip_not_registered')
    stage='voice_offline'
    if(sip.busy||(await health()).busy) return notAnswered('line_busy','busy')
    if(opts.signal.aborted) return notAnswered('aborted')
    // The local voice can take a minute to warm up. Do not spend that
    // time inside the media relay's 225 s reservation for a 3-minute call.
    stage=opts.giga?'gigachat_unavailable':opts.yandexOnly?'yandex_dialog_unavailable':'realtime_unavailable'
    api=await connectCampaign(opts)
    if(opts.signal.aborted) return notAnswered('aborted')
    stage='voice_offline'
    if((await health()).busy)return notAnswered('line_busy','busy')
    const tag=randomBytes(16).toString('hex')
    stage='media_reservation_failed'
    media=await reserve(tag,opts.signal)
    if(opts.signal.aborted) return notAnswered('aborted')
    stage='ami_unavailable'
    const check=await phone.state()
    if(!check.registered) return notAnswered('sip_not_registered')
    if(check.busy) return notAnswered('line_busy','busy')
    stage='authorization_changed'
    if(!await stillAuthorized())return notAnswered(stage)
    stage='media_failed'
    const result=await ring(phone,tag,media,api,opts)
    if(result.status==='answered')Object.assign(result.metrics,phone.quality.metrics())
    return result
  } catch (e) {
    if(opts.signal.aborted)return notAnswered('aborted')
    if(e instanceof Error){
      if(e.message.startsWith('omni_'))return notAnswered('omni_unavailable')
      if(opts.giga&&e.message.startsWith('gigaam'))return notAnswered('gigaam_unavailable')
      if(opts.speechkit&&e.message.startsWith('speechkit_'))return notAnswered('speechkit_unavailable')
      if(opts.yandexOnly&&e.message.startsWith('yandex'))return notAnswered(
        e.message==='yandex_dialog_failed'?'yandex_dialog_failed':'yandex_dialog_unavailable')
    }
    return notAnswered(stage)
  } finally {
    media?.close()
    api?.close()
    await phone.close()
    dialing=false
  }
}
