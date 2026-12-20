import { isDeepStrictEqual } from 'node:util'
import { fieldRole } from '../field-roles.ts'
import { recognitionConflicts, type Call, type Config, type Field, type Mention, type Result } from '../shared.ts'
import { compareReadings, norm, quoteSource } from './analysis-language.ts'
import { callbackRequest } from './callback.ts'

// Other dates in the campaign keep their own source. In particular a
// promised sale or a future shipment is not a request for a return call.
const returning = /(?<!\p{L})(?:перезвон(?:а|е|у|ом|ка|ить|ите|и|им|ишь|или)?|перезванивать|(?:обратн|повторн)\p{L}* звон\p{L}*)(?!\p{L})/u
const personalRequest = /(?<!\p{L})(?:когда|во сколько|на (?:какое время|какой день)|попросил\p{L}*).{0,55}(?:позвонить|набрать|связаться)(?!\p{L})/u
const different = /(?:отгруз|поставк|доставк|продаж|встреч|оплат|прошл|предыдущ|фактическ|отмен|запрет|запасн|(?:^|\s)(?:не|сам|сама|сами)(?!\p{L}))/u

export function callbackDateField(field: Field) {
  if (field.type !== 'datetime' || field.scope !== 'contact' || fieldRole(field)) return false
  const label = norm(field.label), question = norm(field.question ?? '')
  return !different.test(label + ' ' + question) &&
    [label, question].some(text => returning.test(text) || personalRequest.test(text))
}

// The scheduler can pick a nearest day for a bare clock. A CRM fact
// requires an explicit day as well as a clock from the caller. Re-run the
// existing resolver against the current transcript and campaign timezone,
// never against the wall clock or a time proposed by the assistant.
export function collectCallbackDate(config: Config, call: Call, result: Result, mentions?: Mention[]) {
  const targets = config.fields.filter(callbackDateField)
  const proof = result.evidence?.callback
  if (targets.length !== 1 || result.refusal !== 'active' || result.conversationDeclined ||
      !result.callbackAt || proof?.value !== result.callbackAt || proof.ms == null || !proof.quote) return
  const request = callbackRequest(config, { ...call, result })
  if (request.kind !== 'timed' || !request.explicitDay || request.at !== result.callbackAt ||
      !isDeepStrictEqual(request.proof, proof)) return
  const caller = call.transcript.filter(line => line.speaker === 'user' && line.source !== 'local')
  const conflicts = new Set([...recognitionConflicts(call), ...compareReadings(call)].map(diff => diff.ms))
  for (const citation of [...proof.related ?? [], proof]) {
    const ms = citation.ms
    if (ms == null || conflicts.has(ms) || !quoteSource(caller, citation) ||
        call.transcriptState?.gaps.some(g => g.speaker === 'user' && !g.reviewed && g.ms <= ms && g.endMs > ms)) return
  }
  const id = targets[0].id
  const existing = result.fields[id]
  if (existing?.value != null && !isDeepStrictEqual(existing, proof)) return
  result.fields[id] = proof
  if (mentions && !mentions.some(m => m.field === id && m.ms === proof.ms && m.quote === proof.quote)) {
    mentions.push({ field: id, itemId: null, ms: proof.ms, quote: proof.quote, source: 'stream', status: 'stated',
      ...(proof.related ? { related: proof.related } : {}) })
  }
}
