import { hasSound } from './pcma.ts'
import { phoneVad } from './profiles.ts'

// Media time tracks the recording and may advance in bursts. Arrival times
// use the monotonic wall clock. Never subtract values from different clocks.
export class CampaignTiming {
  private readonly elapsed: () => number
  private lastVad?: number
  private waitingForSound?: number
  private lastSpeechEnd?: number
  private lastSpeechPacket?: number
  private usedTool = false
  private firstPacket?: number
  private replies = 0

  private pendingText?: number
  private lastCut = -Infinity
  private acknowledgements = 0
  private readonly firstTextMs: number[] = []
  private readonly bargeClearMs: number[] = []
  private readonly flushTimesMs: number[] = []
  private readonly latenciesMs: number[] = []
  private readonly sinceSpeechMs: number[] = []
  private readonly audibleAfterVadMs: number[] = []
  private readonly audibleSinceSpeechMs: number[] = []
  private readonly ordinaryVoiceMs: number[] = []
  private readonly ordinaryPacketToAckMs: number[] = []
  private readonly toolVoiceMs: number[] = []
  private readonly clarificationMs: number[] = []

  constructor(elapsed: () => number) {
    this.elapsed = elapsed
  }

  get hasAudio() {
    return this.firstPacket !== undefined
  }

  get waitingForText() {
    return this.pendingText !== undefined
  }

  expectText() {
    this.pendingText = this.elapsed()
  }

  cancelText() {
    this.pendingText = undefined
  }

  receiveText() {
    if (this.pendingText === undefined) return
    this.firstTextMs.push(this.elapsed() - this.pendingText)
    this.pendingText = undefined
  }

  get lastInterruption() {
    return this.lastCut
  }

  get flushCount() {
    return this.acknowledgements
  }

  confirmFlush() {
    this.acknowledgements++
  }

  // A timed-out flush is not an ACK. Keep PBX queue latency separate
  // from the caller's full delay, which includes speech detection.
  interrupted(started: number, previousAcks: number, packetArrival?: number) {
    this.lastCut = this.elapsed()
    const queueMs = this.elapsed() - started
    this.flushTimesMs.push(queueMs)
    if (packetArrival !== undefined && this.flushCount !== previousAcks && packetArrival <= started) {
      this.bargeClearMs.push(this.elapsed() - packetArrival)
    }
    return queueMs
  }

  startSpeech() {
    this.waitingForSound = undefined
    this.usedTool = false
  }

  endSpeech(detectedAt: number, mediaEnd?: number, packetArrival?: number) {
    this.lastVad = detectedAt
    this.waitingForSound = detectedAt
    this.lastSpeechEnd = mediaEnd
    this.lastSpeechPacket = packetArrival
  }

  markTool() {
    this.usedTool = true
  }

  // Acknowledge a caption boundary even for silent lead-in. Only an eligible
  // reply can consume the pending VAD timestamp.
  firstChunk(ms: number, eligible: boolean) {
    this.firstPacket ??= ms
    this.replies++
    if (!eligible || this.lastVad === undefined || this.lastVad < 0) return
    const delta = Math.max(0, ms - this.lastVad)
    this.latenciesMs.push(delta)
    const sinceSpeech = this.lastSpeechEnd === undefined
      ? delta + phoneVad.silence_duration_ms
      : Math.max(0, ms - this.lastSpeechEnd)
    this.sinceSpeechMs.push(sinceSpeech)
    this.lastVad = undefined
    return delta
  }

  // Called only for a confirmed, non-aside packet. A silent or cancelled
  // clarification must not spend the caller's single repair attempt.
  audible(ms: number, packet: Buffer, clarification: boolean): boolean {
    if (this.waitingForSound === undefined || !hasSound(packet)) return false
    this.audibleAfterVadMs.push(Math.max(0, ms - this.waitingForSound))
    this.waitingForSound = undefined
    if (this.lastSpeechEnd === undefined || ms < this.lastSpeechEnd) return true
    const wait = ms - this.lastSpeechEnd
    this.audibleSinceSpeechMs.push(wait)
    if (clarification) this.clarificationMs.push(wait)
    else if (this.usedTool) this.toolVoiceMs.push(wait)
    else {
      this.ordinaryVoiceMs.push(wait)
      if (this.lastSpeechPacket !== undefined) {
        this.ordinaryPacketToAckMs.push(Math.max(0, this.elapsed() - this.lastSpeechPacket))
      }
    }
    return true
  }

  metrics(externalDecoder: boolean) {
    const sorted = [...this.latenciesMs].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    const latencyMs = sorted.length ? (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null
    return {
      replies: this.replies,
      interruptions: this.flushTimesMs.length,
      flushTimesMs: this.flushTimesMs,
      bargeClearMs: this.bargeClearMs,
      bargeClock: 'pbx_packet_received',
      firstAudioMs: this.firstPacket ?? null,
      latencyMs,
      latenciesMs: this.latenciesMs,
      sinceSpeechMs: this.sinceSpeechMs,
      audibleAfterVadMs: this.audibleAfterVadMs,
      audibleSinceSpeechMs: this.audibleSinceSpeechMs,
      ordinaryVoiceMs: this.ordinaryVoiceMs,
      ordinaryPacketToAckMs: this.ordinaryPacketToAckMs,
      toolVoiceMs: this.toolVoiceMs,
      ...(externalDecoder ? { firstTextMs: this.firstTextMs, clarificationMs: this.clarificationMs } : {})
    }
  }
}
