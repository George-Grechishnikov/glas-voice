// The platform reserves one media path. Only the authenticated controller can
// choose its random routing tag. Ordinary CLI calls never go through this relay.
import type { IncomingMessage } from 'node:http'
import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'

type Reservation = { controller: WebSocket, path: string, phone?: WebSocket }

export function platformRelay(secret: string) {
  let slot: Reservation | undefined
  let direct: {path:string,timer:NodeJS.Timeout}|undefined
  function releaseDirect(){
    clearTimeout(direct?.timer)
    direct=undefined
  }
  // Asterisk can keep the last URI parameters when v(...) is omitted.
  // Give every direct call and local bridge test its own explicit, one-use tag.
  function reserveDirect(ms:number){
    if(slot||direct)throw Error('busy')
    const tag=randomBytes(16).toString('hex')
    direct={path:'/media?calltag='+tag,timer:setTimeout(releaseDirect,ms).unref()}
    return tag
  }

  function available(req: IncomingMessage, idle: boolean) {
    if (req.headers.origin !== undefined) return false
    const protocol = req.headers['sec-websocket-protocol']
    if (protocol === 'platform') {
      return idle && !slot && !direct && req.url === '/media' && req.headers.authorization === 'Bearer ' + secret &&
        /^[0-9a-f]{32}$/.test(String(req.headers['x-call-tag']))
    }
    if (protocol !== 'media') return false
    if (slot) return !slot.phone && req.url === slot.path
    return idle && !!direct && req.url === direct.path
  }

  function accept(ws: WebSocket, req: IncomingMessage): boolean {
    if (ws.protocol === 'platform') {
      const current: Reservation = {controller:ws, path:'/media?calltag=' + req.headers['x-call-tag']}
      slot = current
      const timer = setTimeout(() => ws.terminate(), 225_000)
      ws.on('error', () => ws.terminate())
      ws.on('close', () => {
        clearTimeout(timer)
        if (slot === current) slot = undefined
        const phone = current.phone
        if (phone?.readyState === WebSocket.OPEN) {
          phone.send('FLUSH_MEDIA')
          phone.send('HANGUP')
          phone.close()
        }
      })
      ws.on('message', (data, binary) => {
        const phone = current.phone
        if (phone?.readyState !== WebSocket.OPEN || phone.bufferedAmount > 64000) return ws.terminate()
        phone.send(data, {binary})
      })
      ws.send('RESERVED')
      return true
    }
    const current = slot
    if (!current) {
      if(!direct||req.url!==direct.path){ws.terminate();return true}
      releaseDirect()
      return false
    }
    if (current.phone || req.url !== current.path) {
      ws.terminate()
      return true
    }
    const controller = current.controller
    current.phone = ws
    ws.on('error', () => ws.terminate())
    ws.on('close', () => controller.close())
    ws.on('message', (data, binary) => {
      if (controller.readyState !== WebSocket.OPEN || controller.bufferedAmount > 64000) return ws.terminate()
      controller.send(data, {binary})
    })
    return true
  }
  return {available, accept,reserveDirect,releaseDirect,directPending:()=>!!direct}
}
