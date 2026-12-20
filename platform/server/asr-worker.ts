import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const base = resolve(import.meta.dirname, '..')
const queueSeconds = 45
const budgets = { 'giga-review.py': 30, 'relisten.py': 18, 'second-pass.py': 45, 'recover.py': 45 }
type Script = keyof typeof budgets
type WhisperScript = Exclude<Script, 'giga-review.py'>
export type WhisperPass = (script: WhisperScript, spans: unknown[]) => Promise<string>
const stats = { pending: 0, completed: 0, failed: 0, aborted: 0, lastWaitMs: 0, maxWaitMs: 0 }

export function interpreter() {
  const weights = process.platform === 'linux' ? 'large-v3-turbo.pt' : 'weights.safetensors'
  if (!existsSync(join(base, '.runtime/whisper-turbo', weights))) return
  return [process.env.GLAS_ASR_PYTHON, join(base, '.runtime/asr/bin/python'),
    join(homedir(), 'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python')]
    .find((f): f is string => !!f && f.startsWith('/') && existsSync(f))
}

export function asrStatus() { return { ...stats, configured: !!interpreter() } }

// One bounded reply per request. Never retain a worker across recordings.
// A failed pass invalidates the process so the next decoder can still run.
function decoder(python: string, file: string, signal: AbortSignal, giga: boolean) {
  const started = performance.now()
  const child = spawn(python, ['-I', '-B', join(base, 'scripts/asr-worker.py'),
    giga ? 'giga-review' : 'whisper', file, String(queueSeconds)], {
    stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
    env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin', HOME: homedir(), HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', LC_ALL: 'en_US.UTF-8',
      GLAS_GIGA_CUDA: process.env.GLAS_GIGA_CUDA === '1' ? '1' : '0' }
  })
  let ready = false
  let pending: { resolve: (value: string) => void, reject: (error: Error) => void, limit: number } | undefined
  let buffer = ''
  function fail() {
    pending?.reject(new Error('decoder_unavailable'))
    pending = undefined
    if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
  }
  child.on('error', fail)
  child.once('close', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    if (!pending) return fail()
    buffer += chunk
    if (Buffer.byteLength(buffer) > pending.limit) return fail()
    if (!ready) {
      const first = buffer.indexOf('\n')
      if (first < 0) return
      if (buffer.slice(0, first) !== 'ready') return fail()
      buffer = buffer.slice(first + 1)
      ready = true
      stats.lastWaitMs = Math.round(performance.now() - started)
      stats.maxWaitMs = Math.max(stats.maxWaitMs, stats.lastWaitMs)
    }
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    if (newline !== buffer.length - 1) return fail()
    pending.resolve(buffer.slice(0, newline))
    pending = undefined
    buffer = ''
  })
  return {
    get closed() { return child.killed || child.exitCode !== null || child.signalCode !== null },
    close() { child.stdin.end() },
    async pass(script: Script, spans: unknown[]) {
      signal.throwIfAborted()
      if (pending) throw new Error('decoder_busy')
      const seconds = budgets[script]
      const timeout = setTimeout(fail, ((ready ? 0 : queueSeconds) + seconds + 2) * 1000)
      stats.pending++
      try {
        const reply = await new Promise<string>((resolve, reject) => {
          pending = { resolve, reject, limit: script === 'relisten.py' ? 128000 : 500000 }
          if (giga) child.stdin.end(JSON.stringify(spans))
          else child.stdin.write(JSON.stringify([script, seconds, spans]) + '\n')
        })
        signal.throwIfAborted()
        stats.completed++
        return reply
      } catch (error) {
        if (signal.aborted) stats.aborted++
        else stats.failed++
        fail()
        throw error
      } finally {
        clearTimeout(timeout)
        stats.pending--
      }
    }
  }
}

export async function withWhisper<T>(path: string, signal: AbortSignal, task: (pass: WhisperPass) => Promise<T>) {
  let worker: ReturnType<typeof decoder> | undefined
  try {
    return await task(async (script, spans) => {
      signal.throwIfAborted()
      const python = interpreter()
      if (!python) throw new Error('whisper_unavailable')
      if (!worker || worker.closed) worker = decoder(python, path, signal, false)
      return worker.pass(script, spans)
    })
  } finally { worker?.close() }
}

export async function gigaPass(python: string, path: string, signal: AbortSignal, spans: unknown[]) {
  signal.throwIfAborted()
  const worker = decoder(python, path, signal, true)
  try { return await worker.pass('giga-review.py', spans) }
  finally { worker.close() }
}
