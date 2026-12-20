import { put, pool } from './store.ts'
import { now } from './domain.ts'
import { progress, type ReportProgress } from './review-jobs.ts'
import { asGap, mergeLines } from './transcript.ts'
import { executeTool } from './tools.ts'
import type { Config, Call } from '../shared.ts'
import type { Options } from '../../sip-lab/voice/campaign-contract.ts'

// One journal per call. Serialize immutable snapshots so an older event
// can never replace the final transcript when its database write is slow.
export function callEvents(call: Call, config: Config, signal: AbortSignal) {
  let save = Promise.resolve()
  const inFlight = new Set<ReturnType<typeof executeTool>>()
  let endedAt: string | undefined
  let accepting = true
  let conflict: { after: number, fresh: boolean, reader: string } | undefined
  let mediaStart = 0
  const report: ReportProgress = (stage, count) => {
    call.analysisProgress = progress(call.analysisProgress, stage, count)
  }
  function finishMedia(at?: string) {
    endedAt ??= at ?? now()
    if (call.status === 'answered' && !call.analysisProgress) report('recording')
    return endedAt
  }
  function persist() {
    const data = structuredClone(call)
    save = save.then(() => put('calls', data)).catch(() => console.error('Ошибка сохранения события'))
  }

  const handlers: Pick<Options, 'onEvent' | 'onTool'> = {
    onEvent(event, d) {
      if (event === 'end') { finishMedia(typeof d.endedAt === 'string' ? d.endedAt : undefined); return }
      if (event === 'transcript_gap') {
        const gap = asGap(d)
        if (accepting && gap) { (call.transcriptState ??= { gaps: [], complete: false }).gaps.push(gap); persist() }
        return
      }
      if (!accepting) return
      if (event === 'answered') mediaStart = performance.now()
      if (event === 'answered' || event === 'ringing' || event === 'dialing') call.status = event
      else if (event === 'transcript' && typeof d.text === 'string' && (d.speaker === 'assistant' || d.speaker === 'user')) call.transcript = mergeLines(call.transcript, [{ speaker: d.speaker, text: d.text, ms: Number(d.ms) }])
      else return
      persist()
    },
    async onTool(name, args, toolCallId) {
      if (call.giga || call.yandexOnly && name !== 'search_kb') return { ok: false, error: 'Внешние действия отключены' }
      if (!accepting || signal.aborted || config.tools.some(x => x.name === name && x.trigger === 'after')) return { ok: false, error: 'Операция недоступна' }
      const tool = config.tools.find(t => t.enabled && t.name === name)
      const transaction = tool && tool.method !== 'GET'
      if (transaction && conflict) {
        const turns = call.transcript.filter(t => t.ms > conflict!.after)
        const last = turns.at(-1), question = turns.at(-2)
        if (!conflict.fresh || question?.speaker !== 'assistant' || last?.speaker !== 'user' ||
          !/^(?:да|подтверждаю|согласен|согласна|верно|подходит|хорошо|всё верно)[.!, ]*$/iu.test(last.text.trim())) {
          const denial = {
            id: toolCallId, name, at: now(), ok: false, status: 409, args: {}, result: null,
            error: conflict.fresh ? 'Озвучьте новые условия и получите отдельное явное согласие.' : 'Обновите варианты через настроенный GET и заново согласуйте условия.'
          }
          call.tools.push(denial); persist()
          return denial
        }
        conflict = undefined
      }
      const task = executeTool(pool, config, call.id, name, args, toolCallId)
      inFlight.add(task)
      try {
        const entry = await task
        if (transaction && entry.status === 409) {
          const refresh = entry.result as { status?: number, options?: unknown } | null
          conflict = { after: performance.now() - mediaStart, fresh: refresh?.status === 200 && refresh.options != null, reader: tool.refreshTool }
        } else if (conflict && tool?.method === 'GET' && entry.ok && [tool.id, tool.name].includes(conflict.reader)) {
          conflict = { ...conflict, after: performance.now() - mediaStart, fresh: true }
        }
        if (!call.tools.some(t => t.id === entry.id)) call.tools.push(entry)
        if (accepting) persist()
        return entry
      } finally { inFlight.delete(task) }
    }

  }

  return {
    handlers,
    persist,
    report,
    flush: () => save,
    get endedAt() { return endedAt },
    close() {
      accepting = false
      return finishMedia()
    },
    // A tool may complete after hangup. Wait for its actual status before
    // persisting the final call, even when the audio stream failed.
    joinTools: () => Promise.allSettled(inFlight)
  }
}
