import { WebSocket } from 'ws'
import { pbxCommand } from './profiles.ts'

export type Cut = { item_id: string, content_index: number, audio_end_ms: number }
type Log = (event: string, fields?: Record<string, string | number>) => void
type Part = {
  id: string, index: number, frames: Buffer[], total: number,
  sent: number, confirmed: number, finished: boolean
}
type Barrier = {
  id: string, parts: Part[], resolve: (cuts: Cut[]) => void, timer: NodeJS.Timeout
}

const WINDOW = 4 // максимум 80 мс неподтверждённого звука у АТС
const MAX_PARTS = 32
const RECEIVER_FRAMES = 8 // 160 ms, sent only while the channel stays idle

export class Playout {
  private ws: WebSocket
  private pcm: boolean
  private frame: number
  private log: Log
  private fail: (reason: string) => void
  private parts = new Map<string, Part>()
  private retired = new Set<string>()
  private marks = new Map<string, { part: Part, offset: number, packet?: Buffer }>()
  private barrier?: Barrier
  private watchdog?: NodeJS.Timeout
  private tail?: NodeJS.Timeout
  private seq = 0
  private queued = 0
  private paused = false
  private closed = false
  private lastAck?:number
  private intervals=0
  private longest=0
  private gaps=0
  onPlayed?: (itemId:string, index:number) => void
  onConfirmed?: (itemId:string, packet:Buffer,index:number) => void
  // Generation often ends seconds before Asterisk finishes the last packet.
  get playing(){ return !this.closed && this.parts.size>0 }

  stats():Record<string,number>{
    return this.intervals?{pbxAckIntervals:this.intervals,pbxMaxAckMs:Math.round(this.longest),pbxAckGaps:this.gaps}
      :{pbxAckIntervals:0}
  }

  constructor(ws: WebSocket, log: Log, fail: (reason: string) => void, pcm=false) {
    this.pcm = pcm
    this.frame = pcm ? 640 : 160
    this.ws = ws
    this.log = log
    this.fail = fail
  }

  push(itemId: string, index: number, audio: Buffer): void {
    const key = itemId + ':' + index
    if (this.closed || !audio.length || this.retired.has(key)) return
    clearTimeout(this.tail)
    let part = this.parts.get(key)
    if (part?.finished) return
    if (this.queued + audio.length > this.frame * 50 * 60 || (!part && this.parts.size >= MAX_PARTS)) {
      return this.abort('playout_overflow')
    }
    if (!part) {
      part = { id: itemId, index, frames: [], total: 0, sent: 0, confirmed: 0, finished: false }
      this.parts.set(key, part)
    }
    // Копируем только новые байты. Незавершённый кадр ждёт следующую дельту
    // либо finish(), который разрешает отправить его с тишиной в кодеке канала.
    for (let pos = 0; pos < audio.length;) {
      const offset = part.total % this.frame
      if (!offset) part.frames.push(Buffer.alloc(this.frame, this.pcm ? 0 : 0xd5))
      const n = audio.copy(part.frames.at(-1)!, offset, pos, pos + this.frame - offset)
      pos += n
      part.total += n
      this.queued += n
    }
    this.pump()
  }

  finish(itemId: string, index: number): void {
    const part = this.parts.get(itemId + ':' + index)
    if (!part || this.closed) return
    part.finished = true
    this.collect(part)
    this.pump()
  }

  control(line: string): void {
    if (this.closed) return
    const [event, id] = line.trim().split(/\s+/, 2)
    if (event === 'MEDIA_XOFF') this.paused = true
    else if (event === 'MEDIA_XON') this.paused = false
    else if (event === 'MEDIA_MARK_PROCESSED' && id) {
      if (this.barrier?.id === id) return this.settle(false)
      const mark = this.marks.get(id)
      if (!mark) return
      // MARKs share one ordered WebSocket across all parts. Checking only
      // a part's offset misses a lost ACK at the boundary between two parts.
      if (this.marks.keys().next().value !== id ||
          mark.offset <= mark.part.confirmed || mark.offset - mark.part.confirmed > this.frame)
        return this.abort('playout_mark_order')
      this.marks.delete(id)
      // Only time consecutive ACKs when more frames were already queued.
      // A pause between utterances and the FLUSH barrier are not dropouts.
      if(!this.barrier){
        const now=performance.now()
        if(this.lastAck!==undefined){
          const gap=now-this.lastAck
          this.intervals++
          this.longest=Math.max(this.longest,gap)
          if(gap>60)this.gaps++
        }
        this.lastAck=this.marks.size?now:undefined
      }
      mark.part.confirmed = mark.offset
      if (mark.packet) this.onConfirmed?.(mark.part.id, mark.packet, mark.part.index)
      this.collect(mark.part)
      clearTimeout(this.watchdog)
      this.watchdog = undefined
    } else return
    this.pump()
  }

  interrupt(): Promise<Cut[]> {
    clearTimeout(this.tail)
    if (this.closed || !this.parts.size) return Promise.resolve([])
    const parts = this.discard()
    // Пока ждём предыдущую метку-барьер, новые реплики остаются в Node.
    if (this.barrier) return Promise.resolve(this.cuts(parts))
    clearTimeout(this.watchdog)
    this.watchdog = undefined
    return new Promise(resolve => {
      const id = 'b' + ++this.seq
      this.barrier = { id, parts, resolve, timer: setTimeout(() => this.settle(true), 300) }
      // FLUSH_MEDIA удаляет также непройденные метки. До ответа на барьер
      // принимаем подтверждения, которые АТС успела выдать перед очисткой.
      this.send('FLUSH_MEDIA')
      this.send('MARK_MEDIA ' + id)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.tail)
    clearTimeout(this.watchdog)
    this.discard()
    this.marks.clear()
    this.retired.clear()
    if (this.barrier) {
      clearTimeout(this.barrier.timer)
      this.barrier.resolve(this.cuts(this.barrier.parts))
      this.barrier = undefined
    }
  }

  // An ACK confirms delivery to Asterisk, not playback by the SIP client.
  // Some receivers retain the final packets until the next RTP burst. Pace
  // silence one frame at a time, outside the transcript, latency and ACKs.
  // Speech, backpressure and interruptions take precedence immediately.
  drainReceiver(): void {
    clearTimeout(this.tail)
    const quiet = Buffer.alloc(this.frame, this.pcm ? 0 : 0xd5)
    let remaining = RECEIVER_FRAMES
    const step = () => {
      if (this.closed || this.paused || this.barrier || this.playing || this.marks.size ||
          this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 0) return
      if (this.send(quiet) && --remaining) this.tail = setTimeout(step, 20)
    }
    this.tail = setTimeout(step, 20)
  }

  private pump() {
    if (this.closed || this.barrier) return
    // Очередь Asterisk тактируется его таймером. Подтверждение освобождает
    // ровно одно место в окне. Отдельный таймер отправки не нужен.
    for (const part of this.parts.values()) {
      while (!this.paused && this.marks.size < WINDOW && part.frames.length) {
        const size = Math.min(this.frame, part.total - part.sent)
        if (size < this.frame && !part.finished) break
        const packet = part.frames.shift()!
        this.queued -= size
        part.sent += size
        const id = 'm' + ++this.seq
        this.marks.set(id, { part, offset: part.sent, packet: this.onConfirmed ? packet : undefined })
        if (!this.send(packet) || !this.send('MARK_MEDIA ' + id)) return
      }
      if (!part.finished || part.frames.length) break
    }
    if (!this.marks.size && !(this.paused && this.queued)) {
      clearTimeout(this.watchdog)
      this.watchdog = undefined
    } else if (!this.watchdog) {
      this.watchdog = setTimeout(() => this.abort('playout_stalled'), 2500)
    }
  }

  private send(data: string | Buffer): boolean {
    if (this.closed) return false
    try {
      if (this.ws.readyState !== WebSocket.OPEN || this.ws.bufferedAmount > 16_384) {
        this.abort('playout_transport')
        return false
      }
      this.ws.send(typeof data==='string'?pbxCommand(this.pcm,data):data)
      return true
    } catch {
      this.abort('playout_transport')
      return false
    }
  }

  private collect(part: Part) {
    // response.done не означает, что АТС уже передала весь ответ в канал.
    if (part.finished && part.confirmed === part.total) {
      const key = part.id + ':' + part.index
      // A packet ACK can be in flight when FLUSH moves the part out of
      // parts. It still proves completion if it is the very last packet.
      if (!this.parts.delete(key) && !this.barrier?.parts.includes(part)) return
      this.retire(key)
      this.onPlayed?.(part.id,part.index)
    }
  }

  private retire(key: string) {
    this.retired.add(key)
    if (this.retired.size > 256) this.retired.delete(this.retired.values().next().value!)
  }

  private discard(): Part[] {
    this.lastAck=undefined
    const parts = [...this.parts.values()]
    for (const [key, part] of this.parts) {
      this.retire(key)
      for (const frame of part.frames) frame.fill(0)
      part.frames.length = 0
    }
    this.parts.clear()
    this.queued = 0
    return parts
  }

  private cuts(parts: Part[]): Cut[] {
    return parts.filter(p => !p.finished || p.confirmed < p.total).map(p => ({
      item_id: p.id, content_index: p.index, audio_end_ms: Math.floor(p.confirmed * 20 / this.frame)
    }))
  }

  private settle(timeout: boolean) {
    const pending = this.barrier
    if (!pending) return
    clearTimeout(pending.timer)
    this.barrier = undefined
    this.marks.clear()
    const cuts = this.cuts(pending.parts)
    this.log(timeout ? 'playout_barrier_timeout' : 'playout_flushed', { cuts: cuts.length })
    pending.resolve(cuts)
    this.pump()
  }

  private abort(reason: string) {
    if (this.closed) return
    this.close()
    this.fail(reason)
  }
}
