import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { disarm, prepareRealtime, linkRealtime, sessionPending } from './realtime.ts'
import { platformRelay } from './relay.ts'
import { profileOf } from './profiles.ts'
import { LocalPhone } from './local-ami.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { BYTES, Listener, MS, prepare } from './audio.ts'

function log(event: string, fields: Record<string, string | number> = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }))
}

const prompts = prepare()
const host = '127.0.0.1'
const port = 8787
const controller = randomBytes(32).toString('hex')
const relay = platformRelay(controller)
writeFileSync(join(import.meta.dirname,'../.runtime/voice-control'),controller,{mode:0o600})
const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      ready:true, platform:true, busy:media.clients.size > 0 || sessionPending() || relay.directPending()
    }))
  } else if (req.method==='POST' && !req.headers.origin &&
      req.headers.authorization==='Bearer '+controller &&
      ['/probe','/prepare','/bridge','/echo','/disarm'].includes(req.url??'')) {
    if(req.url==='/disarm') { relay.releaseDirect(); disarm(); res.writeHead(204).end(); return }
    if(media.clients.size||sessionPending()||relay.directPending()) { res.writeHead(409).end('busy'); return }
    try {
      const profile=profileOf(req.headers['x-voice-profile'])
      const settings=req.url==='/bridge'||req.url==='/echo'?{profile,pcm:false}:
        await prepareRealtime(req.url==='/probe', log,profile)
      const tag=req.url==='/probe'?undefined:relay.reserveDirect(req.url==='/bridge'?6000:36000)
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify({...settings,tag}))
    } catch (e) {
      const code=e instanceof Error && /^[a-zA-Z0-9._-]{1,100}$/.test(e.message) ? e.message : 'unavailable'
      log('prepare_failed',{code})
      res.writeHead(503).end(code)
    }
  } else res.writeHead(404).end()
})

const media = new WebSocketServer({
  server, path: '/media', maxPayload: 65500, perMessageDeflate: false,
  verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
    relay.available(req, media.clients.size === 0 &&
      (req.headers['sec-websocket-protocol'] !== 'platform' || !sessionPending()))
})

function session(ws: WebSocket) {
  let started = false
  let ending = false
  let paused = false
  let listener: Listener | undefined
  let clip: Buffer | undefined
  let listenTimer: NodeJS.Timeout | undefined
  const deadline = setTimeout(() => hangup('timeout'), 45_000)
  const handshake = setTimeout(() => hangup('start_timeout'), 5_000)
  const active = () => !ending && ws.readyState === WebSocket.OPEN

  function dispose() {
    clearTimeout(deadline)
    clearTimeout(handshake)
    clearTimeout(listenTimer)
    listener?.finish()?.fill(0)
    listener = undefined
    clip?.fill(0)
    clip = undefined
  }

  function hangup(reason: string) {
    if (ending) return
    ending = true
    dispose()
    log('hangup', { reason })
    if (ws.readyState === WebSocket.OPEN) ws.send('HANGUP')
    setTimeout(() => ws.terminate(), 1200).unref()
  }

  // Держим около трёх кадров запаса, не отправляем фразу целиком.
  async function play(samples: Buffer) {
    let next = performance.now() - 3 * MS
    for (let pos = 0; pos < samples.length; pos += BYTES) {
      while (active() && (paused || ws.bufferedAmount > BYTES * 8)) await wait(MS)
      if (!active()) return
      ws.send(samples.subarray(pos, pos + BYTES), { binary: true })
      const now = performance.now()
      next = Math.max(next + MS, now - 2 * MS)
      if (next > now) await wait(next - now)
    }
    await wait(4 * MS)
  }

  async function welcome() {
    await wait(350)
    if (!active()) return
    await play(prompts.welcome)
    if (!active()) return
    await play(prompts.tone)
    await wait(150) // пропускаем хвост сигнала от громкой связи
    if (!active()) return
    listener = new Listener()
    log('listening')
    listenTimer = setTimeout(finishListening, 8500)
  }

  function finishListening() {
    if (!listener || !active()) return
    clearTimeout(listenTimer)
    clip = listener.finish()
    listener = undefined
    void respond().catch(() => hangup('response_error'))
  }

  async function respond() {
    if (clip) {
      const ms = clip.length / BYTES * MS
      log('voice_detected', { ms })
      await play(prompts.heard)
      if (!active() || !clip) return
      log('playback', { ms })
      await play(clip)
      clip?.fill(0)
      clip = undefined
      await wait(300)
    } else {
      log('no_voice')
      await play(prompts.quiet)
    }
    if (!active()) return
    await play(prompts.bye)
    await wait(450)
    if (active()) hangup('complete')
  }

  ws.on('message', (raw, binary) => {
    if (!active()) return
    try {
      if (binary) {
        if (Buffer.isBuffer(raw) && listener?.push(raw)) finishListening()
        return
      }
      const [event, ...fields] = raw.toString().trim().split(/\s+/)
      if (event === 'MEDIA_XOFF') paused = true
      if (event === 'MEDIA_XON') paused = false
      if (event !== 'MEDIA_START' || started) return
      const info = Object.fromEntries(fields.map(item => item.split(/[:=]/, 2)))
      if (info.optimal_frame_size !== String(BYTES) ||
          (info.ptime && info.ptime !== String(MS)) ||
          (info.format && info.format !== 'slin16')) {
        hangup('unsupported_format')
        return
      }
      clearTimeout(handshake)
      started = true
      log('media_start')
      void welcome().catch(() => hangup('prompt_error'))
    } catch {
      hangup('media_error')
    }
  })
  ws.on('error', () => hangup('transport_error'))
  ws.on('close', () => {
    ending = true
    dispose()
    log('closed')
  })
}

media.on('connection', (ws,req)=>{
  if(relay.accept(ws,req)) return
  const tag=/^\/media\?calltag=([a-f0-9]{32})$/.exec(req.url??'')?.[1]
  if(tag&&sessionPending()){
    const observer=new LocalPhone()
    // Diagnostics are optional and must never delay or interrupt live audio.
    void observer.observeDirect(tag).catch(()=>{void observer.close()})
    ws.once('close',()=>{
      log('rtcp',observer.quality.metrics())
      void observer.close()
    })
  }
  const timer=setTimeout(()=>ws.terminate(),5000)
  ws.once('close',()=>clearTimeout(timer))
  ws.on('error',()=>ws.terminate())
  ws.once('message',(raw,binary)=>{
    clearTimeout(timer)
    if(binary) return ws.close()
    const line=raw.toString().trim()
    if(line.startsWith('{')) {
      try {
        const info=JSON.parse(line)
        if(info.event!=='MEDIA_START'||info.format!=='slin16'||info.ptime!==20||info.optimal_frame_size!==640)
          return ws.close()
        log('slin16_start',{frame_bytes:640})
        linkRealtime(ws,log,true)
      } catch {ws.close()}
      return
    }
    const [event,...fields]=line.split(/\s+/)
    if(event!=='MEDIA_START') return ws.close()
    const info=Object.fromEntries(fields.map(item=>item.split(/[:=]/,2)))
    if(info.format==='alaw' && info.ptime==='20' && info.optimal_frame_size==='160') {
      log('alaw_start',{frame_bytes:160})
      linkRealtime(ws,log)
    } else {
      session(ws)
      ws.emit('message',raw,binary)
    }
  })
})
server.listen(port, host, () => log('ready', { host, port }))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    disarm()
    for (const ws of media.clients) ws.terminate()
    media.close()
    server.close()
  })
}
