import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { WebSocket, WebSocketServer } from 'ws'
import { conduct, notify, type Options, type Result } from '../../sip-lab/voice/campaign.ts'
import { claimT2, startT2, type T2Grant } from './t2-line.ts'

const startFrame = 'MEDIA_START format:alaw ptime:20 optimal_frame_size:160'
const details = { transport: 't2' }
// Older controllers emitted "ringing" even during HFP dialing. A disappearing
// call alone cannot establish that the recipient had a chance to answer.
export function t2EndReason(event: string, alerting: boolean) {
  if (event === 'unanswered') return alerting ? 'unanswered' : 't2_unconfirmed'
  if (event === 'alert_ended') return 't2_alert_ended'
  if (event === 'dial_ended' || event === 'dial_timeout') return 't2_unconfirmed'
  return event === 'busy' ? 'busy' : 't2_controller'
}
const failed = (reason: string): Result => ({
  status: reason === 'unanswered' ? 'no_answer' : reason === 'busy' ? 'busy' : 'failed',
  durationMs: 0, transcript: [], metrics: { ...details, reason, recording: false }
})

// Backstops for crm-t2.py. Allow D-Bus startup, 28 s for network setup,
// 45 s from the first alert, a final state check, and 5 s for SCO setup.
// Each phase can arm its own watchdog once, even for duplicate HFP events.
export class T2DialClock {
  readonly metrics: Record<string, boolean | number | string> = {}
  phase: 'setup' | 'alerting' | 'media' = 'setup'
  private dialAt?: number
  private alertAt?: number
  private answerAt?: number

  get timeoutMs() {
    return { setup: 39_000, alerting: 50_000, media: 8_000 }[this.phase]
  }

  start(now: number) {
    this.dialAt ??= now
  }

  alert(now: number) {
    if (this.phase !== 'setup') return false
    this.phase = 'alerting'
    this.alertAt = now
    this.metrics.t2Alerting = true
    if (this.dialAt !== undefined) this.metrics.t2ToAlertMs = Math.round(now - this.dialAt)
    return true
  }

  finish(now: number) {
    if (this.dialAt !== undefined) this.metrics.t2DialMs ??= Math.round(now - this.dialAt)
    if (this.alertAt !== undefined) this.metrics.t2AlertMs ??= Math.round(now - this.alertAt)
  }

  answer(now: number) {
    if (this.phase === 'media') return false
    this.finish(now)
    this.phase = 'media'
    this.answerAt = now
    this.metrics.t2Answered = true
    return true
  }

  media(now: number) {
    if (this.answerAt !== undefined) this.metrics.t2MediaMs = Math.round(now - this.answerAt)
  }
}

// The bridge speaks the same PCMA + MARK/FLUSH protocol as the SIP relay.
// Only this process has the single-use tag, handed to the paired agent on stdin.
export async function dialT2(opts: Options, api: WebSocket, grant: T2Grant, authorized: () => Promise<boolean>) {
  const path = '/media?calltag=' + randomBytes(16).toString('hex')
  const server = new WebSocketServer({
    host: '127.0.0.1', port: 0, maxPayload: 6400, perMessageDeflate: false,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) => req.url === path && !req.headers.origin &&
      req.headers['sec-websocket-protocol'] === 'media' && server.clients.size === 0
  })
  let media: WebSocket | undefined
  try {
    await once(server, 'listening')
    const endpoint = server.address()
    if (!endpoint || typeof endpoint === 'string') return failed('t2_media')
    if (!await authorized() || opts.signal.aborted || api.readyState !== WebSocket.OPEN ||
        !claimT2(grant, opts.id)) return failed('authorization_changed')

    const child = startT2(grant.owner)
    const control = createInterface({ input: child.stdout })
    const clock = new T2DialClock()
    const { metrics } = clock
    let started = false, linked = false, speaking = false
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
    const outcome = Promise.withResolvers<Result>()
    const stop = () => { if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end() }
    const fail = (why: string) => {
      clock.finish(performance.now())
      if (speaking) media?.terminate()
      else outcome.resolve(failed(why))
      stop()
    }
    const onCancel = () => { if (!speaking) fail('aborted') }
    const onApiClose = () => { if (!speaking) fail('gigachat_unavailable') }
    let timer: NodeJS.Timeout | undefined
    function watch() {
      clearTimeout(timer)
      timer = setTimeout(() => {
        metrics.t2TimeoutStage = clock.phase
        fail('t2_connect_timeout')
      }, clock.timeoutMs)
    }
    watch()
    function begin() {
      if (speaking || clock.phase !== 'media' || !started || !linked || !media) return
      if (opts.signal.aborted || child.stdin.writableEnded || media.readyState !== WebSocket.OPEN) return fail('t2_closed')
      clearTimeout(timer)
      clock.media(performance.now())
      speaking = true
      try {
        conduct({ ...opts, drainReceiver: true }, media, api).then(outcome.resolve, outcome.reject)
      } catch (e) { outcome.reject(e) }
    }
    opts.signal.addEventListener('abort', onCancel, { once: true })
    api.once('close', onApiClose)
    child.once('error', () => fail('t2_controller'))
    child.stdin.on('error', () => { if (!speaking) fail('t2_controller') })
    control.on('line', event => {
      if (event === 'dial_started') clock.start(performance.now())
      else if (event === 'dialing' || event === 'ringing') metrics.t2Dialing = true
      else if (event === 'dial_recheck') metrics.t2DialRecheck = true
      else if (event === 'alert_recheck') metrics.t2AlertRecheck = true
      else if (event === 'alerting') {
        if (child.stdin.writableEnded || !clock.alert(performance.now())) return
        watch()
        notify(opts, 'ringing', details)
      } else if (event === 'answered') {
        if (child.stdin.writableEnded || !clock.answer(performance.now())) return
        watch()
        notify(opts, 'answered', details)
        begin()
      } else if (event === 'sco') {
        metrics.t2Sco = linked = true
        begin()
      } else if (event === 'idle') metrics.t2Idle = true
      else if (event === 'rx') metrics.t2Rx = true
      else if (event === 'tx') metrics.t2Tx = true
      else if (event === 'remote_end' || event === 'time_limit') {
        metrics.t2ControllerEnd ??= event
        if (speaking) media?.close(1000)
        else fail('t2_no_audio')
      } else if (event === 'bridge_end') {
        metrics.t2ControllerEnd ??= event
        if (!speaking) fail('t2_bridge')
      } else {
        // Retain a diagnostic category, never an arbitrary child output line.
        if (['dial_ended', 'alert_ended', 'dial_timeout', 'unanswered', 'other_call',
          'changed', 'sco_unavailable', 'wrong_device', 'check_line', 'busy', 'unavailable'].includes(event))
          metrics.t2ControllerEnd ??= event
        fail(t2EndReason(event, metrics.t2Alerting === true))
      }
    })
    child.once('close', () => {
      if (!speaking) fail('t2_closed')
      else if (media?.readyState === WebSocket.OPEN) media.terminate()
    })
    server.on('error', () => fail('t2_media'))
    server.on('connection', ws => {
      if (media || child.stdin.writableEnded || opts.signal.aborted) return ws.terminate()
      media = ws
      ws.on('error', () => { if (!speaking) fail('t2_media') })
      ws.once('close', code => {
        // The HFP hangup and the PCM bridge closing are separate events.
        // Only retain the numeric WebSocket code, never the peer's text.
        metrics.t2MediaCloseCode = code
        if (!speaking) fail('t2_closed')
        else stop()
      })
      ws.once('message', (frame, binary) => {
        if (binary || frame.toString() !== startFrame) return fail('media_format')
        started = true
        begin()
      })
    })
    let result: Result
    try {
      child.stdin.write(JSON.stringify({ target: grant.target, url: 'ws://127.0.0.1:' + endpoint.port + path }) + '\n')
      result = await outcome.promise
    } finally {
      clearTimeout(timer)
      opts.signal.removeEventListener('abort', onCancel)
      api.off('close', onApiClose)
      stop()
      // The physical line is released by the controller even if Node exits.
      const grace = setTimeout(() => child.kill('SIGTERM'), 5200)
      await exited
      clearTimeout(grace)
      control.close()
    }
    Object.assign(result.metrics, details, metrics)
    return result
  } finally {
    media?.terminate()
    server.close()
  }
}
