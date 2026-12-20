import { randomUUID } from 'node:crypto'
import { readFileSync, lstatSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { directChannelId, RtcpStats } from './rtcp.ts'

export const callerId = 'robot'
export const extension = 'labuser'
type Message = Record<string, string>
export type SipClient='Zoiper'|'Linphone'|'SIP'

// User-Agent is self-reported. Only expose the product label, never the
// contact URI, device/version string or other REGISTER fields to the UI.
export function sipClient(userAgent:string):SipClient{
  if(/\bzoiper/i.test(userAgent))return 'Zoiper'
  if(/\b(?:lib)?linphone/i.test(userAgent))return 'Linphone'
  return 'SIP'
}

export function localToken(file: 'ami' | 'voice-control') {
  const path = join(import.meta.dirname, '..', '.runtime', file)
  const info = lstatSync(path)
  if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('local_permissions')
  const token = readFileSync(path, 'utf8').trim()
  if (!token || /[\r\n]/.test(token)) throw Error('local_config')
  return token
}

// Dedicated AMI connection. Only constants and random identifiers enter AMI.
// User-supplied campaign values and API traffic never become origination arguments.
export class LocalPhone {
  private socket: Socket
  private pending = new Map<string, { resolve:(text:string)=>void, reject:()=>void, contact?:(m:Message)=>void }>()
  private buffer = ''
  private action = randomUUID()
  private channelId = randomUUID()
  private observedId?:string
  readonly quality = new RtcpStats()
  private channel = ''
  private released = false
  private channelKnown?: ()=>void
  private failureTimer?: NodeJS.Timeout
  private stopped = false
  private started = 0
  private originated = false
  private connected = false
  onFailure?: (state:'busy'|'failed'|'no_answer',reason:string)=>void
  onRinging?: ()=>void

  constructor(path?: string) {
    this.socket = path ? createConnection({path}) : createConnection({host:'127.0.0.1', port:15038})
    this.socket.setEncoding('utf8')
    this.socket.on('error', () => this.socket.destroy())
    this.socket.on('close', () => {
      clearTimeout(this.failureTimer)
      this.channelKnown?.()
      for (const waiter of this.pending.values()) waiter.reject()
      if (this.originated && !this.stopped && !this.connected) this.onFailure?.('failed','ami_disconnected')
    })
    this.socket.on('data', data => {
      this.buffer += data
      if (this.buffer.length > 512_000) return this.socket.destroy()
      let end
      while ((end=this.buffer.indexOf('\r\n\r\n')) >= 0) {
        const response = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end+4)
        const msg: Message = Object.create(null)
        for (const line of response.split('\r\n')) {
          const index = line.indexOf(': ')
          if (index >= 0) msg[line.slice(0,index)] = line.slice(index+2)
        }
        if (msg.Event==='ContactList'||msg.Event==='ContactListComplete'){
          this.pending.get(msg.ActionID)?.contact?.(msg)
        }else if (msg.Event) this.event(msg)
        else if (msg.Response && msg.ActionID) {
          const waiter = this.pending.get(msg.ActionID)
          if (msg.Response === 'Success') {
            // PJSIPShowContacts returns its rows after the initial ACK.
            if(!waiter?.contact)waiter?.resolve(response)
          }
          else waiter?.reject()
        }
      }
    })
  }

  private event(msg: Message) {
    if(msg.Event==='RTCPReceived'||msg.Event==='RTCPSent'){
      this.quality.accept(msg,this.observedId??this.channelId)
      return
    }
    if (!this.originated) return
    const ours = msg.Uniqueid === this.channelId
    const channel = ours ? msg.Channel : msg.DestUniqueid === this.channelId ? msg.DestChannel : undefined
    if (channel && /^PJSIP\/labuser-[0-9a-f]+$/i.test(channel)) {
      this.channel = channel
      this.channelKnown?.()
      if (msg.ChannelStateDesc === 'Ringing' || msg.DialStatus === 'RINGING') this.onRinging?.()
      if (ours && msg.Event === 'Hangup') {
        this.released = true
        if (this.connected || this.stopped) return
        if (msg.Cause === '21') this.onFailure?.('failed','sip_rejected')
        else if (msg.Cause === '17') this.onFailure?.('busy','sip_busy')
        else if (['18','19'].includes(msg.Cause)) this.onFailure?.('no_answer','sip_no_answer')
      }
    }
    if (msg.Event === 'OriginateResponse' && msg.ActionID === this.action && !this.connected && !this.stopped) {
      if (msg.Response === 'Failure') {
        const timedOut = performance.now()-this.started >= 29_000
        const state = msg.Reason === '5' ? 'busy' : ['1','3'].includes(msg.Reason) || timedOut ? 'no_answer' : 'failed'
        this.released = true
        this.channelKnown?.()
        // Asterisk can deliver this coarse reason before the Q.850 Hangup
        // cause. Give an explicit rejection precedence over a retryable result.
        clearTimeout(this.failureTimer)
        this.failureTimer = setTimeout(()=>this.onFailure?.(state,'sip_'+state),250)
      }
    }
  }

  private request(action:string, fields:Message, id:string=randomUUID(),contact?:(m:Message)=>void) {
    return new Promise<string>((resolve,reject) => {
      if (this.socket.destroyed) return reject(Error('ami_offline'))
      const timer = setTimeout(()=>finish(), contact?550:2700)
      const finish = (response?:string) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (response) resolve(response)
        else reject(Error('ami_unavailable'))
      }
      this.pending.set(id, {resolve:finish, reject:()=>finish(),contact})
      this.socket.write(['Action: '+action,'ActionID: '+id,
        ...Object.entries(fields).map(([k,v])=>k+': '+v),'',''].join('\r\n'))
    })
  }

  async login(events:boolean) {
    await this.request('Login',{Username:'localapp',Secret:localToken('ami'),Events:events?'call,reporting':'off'})
  }

  // The standalone launcher exits after Originate. Observe only its own
  // media session, without a second Originate or a persistent AMI listener.
  async observeDirect(tag:string) {
    this.observedId=directChannelId(tag)
    await this.request('Login',{Username:'localapp',Secret:localToken('ami'),Events:'reporting'})
  }

  async state() {
    const contacts = await this.request('Command',{Command:'pjsip show contacts'})
    const channels = await this.request('Command',{Command:'core show channels count'})
    const active = /Output:\s*(\d+) active channels?\b/i.exec(channels)
    if (!active) throw Error('ami_channels_unknown')
    return { registered:/Contact:\s+labuser\/sip:.*\bAvail\b/i.test(contacts), busy:Number(active[1]) > 0 }
  }

  // Optional display information. Never use a UA as a dial target or as
  // proof of identity. The existing PBX availability check stays authoritative.
  async client():Promise<SipClient>{
    const id=randomUUID()
    const rows:SipClient[]=[]
    try {
      await this.request('PJSIPShowContacts',{},id,msg=>{
        if(msg.Event==='ContactListComplete')this.pending.get(id)?.resolve('complete')
        else if(msg.Endpoint===extension&&/^(?:Reachable|Avail)$/i.test(msg.Status))
          rows.push(sipClient(msg.UserAgent??''))
      })
    }catch{return 'SIP'}
    return rows.length===1?rows[0]:'SIP'
  }

  async originate(tag:string) {
    if (!/^[0-9a-f]{32}$/.test(tag) || this.originated || this.stopped || this.observedId) throw Error('invalid_reservation')
    this.originated = true
    this.started = performance.now()
    await this.request('Originate',{
      Channel:'PJSIP/labuser', ChannelId:this.channelId, Application:'Dial',
      Data:'WebSocket/voice/c(alaw)v(calltag='+tag+'),10,S(178)',
      CallerID:'Voice Lab <robot>', Timeout:'30000', Async:'true'
    }, this.action)
  }

  answered() { this.connected = true }

  private async hangup() {
    if (!this.channel || this.released) return
    const channel = this.channel
    this.channel = ''
    await this.request('Hangup', {Channel:channel}).catch(()=>{})
  }

  async close() {
    this.stopped = true
    clearTimeout(this.failureTimer)
    // Before the media path opens, only AMI can cancel a ringing extension.
    if (this.originated && !this.connected && !this.socket.destroyed) {
      if (!this.channel && !this.released) await new Promise<void>(resolve => {
        const timer = setTimeout(done,2800)
        const self = this
        function done() {
          clearTimeout(timer)
          self.channelKnown = undefined
          resolve()
        }
        this.channelKnown = done
      })
      await this.hangup()
    }
    this.socket.destroy()
  }
}
