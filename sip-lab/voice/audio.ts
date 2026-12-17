import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import loadVad, { VADMode, VADEvent } from '@ozymandiasthegreat/vad'

export const MS = 20
export const BYTES = 640
const VAD = await loadVad()

// Только фразы робота попадают в say и ffmpeg, до открытия порта.
function pcm(args: string[]) {
  const raw = execFileSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', ...args, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'
  ], { timeout: 15_000, maxBuffer: 2_000_000 })
  if (!raw.length) throw new Error('Пустой звуковой файл')
  const padded = Buffer.alloc(Math.ceil(raw.length / BYTES) * BYTES)
  raw.copy(padded)
  return padded
}

export function prepare() {
  const dir = mkdtempSync(join(tmpdir(), 'sip-lab-'))
  let index = 0
  function say(words: string) {
    const file = join(dir, String(++index) + '.aiff')
    execFileSync('/usr/bin/say', ['-v', 'Milena', '-r', '175', '-o', file, words], { timeout: 15_000 })
    return pcm(['-i', file])
  }
  try {
    return {
      welcome: say('Здравствуйте! Это автоматическая проверка связи. После сигнала скажите пару слов. Я повторю их один раз. Разговор не сохраняется.'),
      tone: pcm(['-f', 'lavfi', '-i', 'sine=frequency=850:duration=0.2:sample_rate=16000',
        '-af', 'afade=t=in:d=0.01,afade=t=out:st=0.18:d=0.02']),
      heard: say('Я вас слышу! Вот как звучит ваш голос.'),
      quiet: say('Мне не удалось расслышать ответ. Проверьте микрофон и попробуйте ещё раз.'),
      bye: say('Спасибо за проверку. До свидания!')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Накопитель для сообщений любой длины. libfvad читает весь ArrayBuffer,
// поэтому каждый вызов получает отдельный кадр без смещения в пуле Node.
export class Listener {
  private vad = new VAD(VADMode.AGGRESSIVE, 16_000)
  private frame = Buffer.alloc(BYTES)
  private offset = 0
  private frames: Buffer[] = []
  private window: boolean[] = []
  private quietFrames = 0
  detected = false

  push(chunk: Buffer): boolean {
    let pos = 0
    while (pos < chunk.length) {
      const n = chunk.copy(this.frame, this.offset, pos, pos + BYTES - this.offset)
      pos += n
      this.offset += n
      if (this.offset < BYTES) continue
      this.offset = 0
      const result = this.vad.processFrame(new Int16Array(this.frame.buffer))
      if (result === VADEvent.ERROR) throw new Error('VAD')
      const voiced = result === VADEvent.VOICE
      this.frames.push(this.frame)
      this.frame = Buffer.alloc(BYTES)
      if (!this.detected) {
        this.window.push(voiced)
        if (this.window.length > 20) this.window.shift()
        if (this.frames.length > 30) this.frames.shift()!.fill(0)
        // 240 мс активности за 400 мс, с запасом на начало фразы.
        this.detected = this.window.filter(Boolean).length >= 12
      }
      this.quietFrames = voiced ? 0 : this.quietFrames + 1
      if (this.detected && (this.quietFrames >= 35 || this.frames.length >= 200)) return true
    }
    return false
  }

  finish(): Buffer | undefined {
    const end = this.frames.length - Math.max(0, this.quietFrames - 6)
    const clip = this.detected ? Buffer.concat(this.frames.slice(0, end)) : undefined
    this.vad.destroy()
    this.frame.fill(0)
    for (const frame of this.frames) frame.fill(0)
    this.frames.length = 0
    return clip
  }
}
