import { one, write, put, pool, pauseNumber } from './store.ts'
import { now, review, nextContact } from './domain.ts'
import { recover, checkedResult } from './transcript.ts'
import { analyze, recipientRefusal, withConversationDecline } from './analysis.ts'
import { analyzeYandex } from './yandex-analysis.ts'
import { withCallback, planCallback, clearPlan } from './follow-up.ts'
import { reviewRecording } from './local-review.ts'
import { executeAfter } from './tools.ts'
import type { Config, Call, Contact } from '../shared.ts'
import { audioPath, analysisKey } from './call-files.ts'

// The stream has stopped. Only the original conversation goes to the
// selected provider. GigaChat conversations use local evidence.
export async function analyzeRecording(call: Call, config: Config, endedAt: string, signal: AbortSignal, persist: () => void) {
  const textOnly = !!(call.giga || call.yandexOnly)
  const recovery = signal.aborted ? Promise.resolve() : recover(call, audioPath(call), signal)
  if (call.yandexOnly && call.yandexAnalysis) {
    // Only the original stream goes to Yandex. The verifier waits for
    // recovery to flag missing speech before accepting any readback.
    const report: Pick<Call, 'analysis'> = {}
    const [attempt] = await Promise.all([
      analyzeYandex(config, { ...call, ended: endedAt }, signal, r => { report.analysis = r }, recovery), recovery
    ])
    call.analysis = report.analysis
    call.result = checkedResult(call, attempt)
  } else if (call.giga && !signal.aborted) {
    await recovery
    persist()
    // Processing stays local for both GigaChat routes. Use the exact
    // published field schema, source lines and final media timestamps.
    if (!signal.aborted) {
      const draft = await reviewRecording(config, { ...call, ended: endedAt }, audioPath(call), signal)
      call.result = draft.result
      call.analysis = draft.analysis
    }
    else call.result = recipientRefusal(config, call) ?? review('Вызов остановлен оператором')
  } else {
    await recovery
    persist()
    const key = textOnly || signal.aborted || !call.transcript.some(t => t.speaker === 'user') ? '' : analysisKey()
    call.result = checkedResult(call, await analyze(config, { ...call, ended: endedAt }, key, signal, r => { call.analysis = r }))
  }
  call.analysisAt = now()
  if (signal.aborted && call.result.refusal === 'active') call.result = review('Вызов остановлен оператором')
}

export async function completeCall(call: Call, config: Config, person: Contact, signal: AbortSignal) {
  const textOnly = !!(call.giga || call.yandexOnly)
  if (call.result) {
    // Check the final transcript even when the generation, recording or
    // post-call extractor was cancelled. No callback may trump a refusal.
    const denial = recipientRefusal(config, call)
    if (denial && call.result.refusal === 'active') call.result = denial
    else call.result = signal.aborted ? withConversationDecline(call, call.result) : withCallback(config, call, call.result)
  }
  const finishedNormally = ['phone_closed', 'end_call', 'time_limit', 'silence_timeout']
    .includes(String(call.metrics.reason))
  const readyForActions = call.status === 'answered' && call.transcriptState?.complete &&
    call.recording && call.transcript.some(line => line.speaker === 'user') &&
    call.result?.action !== 'manager_review'

  if (!textOnly && !signal.aborted && finishedNormally && readyForActions) {
    try { call.tools.push(...await executeAfter(pool, config, call)) } catch { call.error = 'Не удалось подтвердить webhook' }
  }

  // Refusal, callback and contact must become visible in the same commit.
  await write(async q => {
    const live = await one('contacts', person.id, q)
    await put('calls', call, q)
    if (live.lastCallId !== call.id) {
      if (call.result && call.result.refusal !== 'active') await pauseNumber(call.phone, q)
      return
    }
    const next = nextContact(config, live, call)
    const manual = live.planOverride === call.id
    if (call.transcriptState && !call.transcriptState.complete) clearPlan(next)
    if (!signal.aborted && !manual) {
      const current = await one('campaigns', call.campaignId, q)
      const authorized = current.version === call.version &&
        (!!call.callbackOptIn || !live.paused && live.authorizedVersion === call.version && !call.callbackFrom)
      planCallback(config, next, call, authorized)
      if (!next.callbackJob && (!live.authorizedVersion || live.paused || live.authorizedVersion !== current.version)) next.paused = true
    }
    if (signal.aborted) clearPlan(next)
    if (manual) {
      next.scheduled = live.scheduled
      next.nextAction = live.nextAction ?? (live.scheduled ? 'schedule_date' : 'manager_review')
      next.paused = true
    }
    if (next.result && (next.result.refusal !== 'active' || next.result.conversationDeclined)) clearPlan(next)
    if (next.paused) delete next.authorizedVersion
    await put('contacts', next, q)
    if (call.result && call.result.refusal !== 'active') await pauseNumber(call.phone, q)
  })
}
