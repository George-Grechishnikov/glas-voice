import { isDeepStrictEqual } from 'node:util'
import { fieldRole } from '../field-roles.ts'
import { reconciliation } from '../language/evidence.ts'
import { provisionalFact, recognitionReview, type AnalysisReceipt, type Call, type Config, type Fact, type Item, type Mention, type Result } from '../shared.ts'
import { empty, vat } from './analysis-field.ts'
import { verifyResult } from './analysis-result.ts'
import { checkedResult } from './transcript.ts'

// Never infer a correction from the order of ASR drafts. Require an
// explicit link from the verified fact to this earlier seller utterance.
export function addressed(item: Item, mention: Mention) {
  if (mention.itemId !== item.itemId) return false
  const proof = item.fields[mention.field]
  if (!proof || empty(proof.value) || provisionalFact(proof)) return false
  if (proof.audio?.supersedesMs === mention.ms) return true
  return proof.confirmedMs != null && proof.confirmedMs > mention.ms &&
    (proof.ms === mention.ms || proof.related?.some(p => p.ms === mention.ms)) === true
}

function supported(call: Call, proof: Fact | undefined) {
  if (!proof?.quote || proof.ms == null || empty(proof.value) || provisionalFact(proof)) return false
  return call.transcript.some(l => l.speaker === 'user' && l.source !== 'local' &&
    l.ms === proof.ms && l.text.includes(proof.quote!))
}

const positive = (v: Fact['value']) => typeof v === 'number' && Number.isFinite(v) && v > 0

// Each row earns a receipt for the seller's tax-inclusive or tax-exclusive
// rate and volume. Delivery, quality and follow-up are separate questions.
function acceptedTerms(config: Config, call: Call, result: Result, verified: Result, analysis: AnalysisReceipt) {
  const keys = new Map(config.fields.filter(f => f.scope === 'item').map(f => [fieldRole(f), f.id]))
  const crop = keys.get('culture'), weight = keys.get('volume'), rate = keys.get('price'), tax = keys.get('vat')
  if (!crop || !weight || !rate || !tax) return []
  if (analysis.gapPriceConflicts?.length || verified.refusal !== 'active' || verified.conversationDeclined) return []
  const terms = [crop, weight, rate, tax]
  const disputed = new Set([
    ...recognitionReview(call, verified).pending.map(d => d.ms),
    ...reconciliation(call, result).pending.filter(d => d.field !== 'quality').map(d => d.ms)
  ])
  return result.items.filter(item => {
    const row = item.fields
    const checked = verified.items.find(v => v.itemId === item.itemId)
    if (!checked || !terms.every(key => supported(call, row[key]) &&
        isDeepStrictEqual(row[key], checked.fields[key]))) return false
    const inclusion = row[tax].value
    if (!positive(row[weight].value) || !positive(row[rate].value) ||
        !(typeof inclusion === 'boolean' || typeof inclusion === 'string' && vat(inclusion) !== undefined)) return false
    const anchors = terms.flatMap(key => {
      const proof = row[key]
      return [proof.ms, proof.confirmedMs, ...(proof.related ?? []).map(q => q.ms)]
    })
    for (const ms of disputed) {
      // Only a positively attributed different lot can isolate a disagreement.
      const linked = analysis.mentions.filter(m => m.ms === ms && terms.includes(m.field))
      if (anchors.includes(ms) || !linked.length || linked.some(m => !m.itemId || m.itemId === item.itemId)) return false
    }
    return !analysis.mentions.some(m => {
      if (m.status !== 'unclear' || !terms.includes(m.field) || m.itemId && m.itemId !== item.itemId) return false
      if (addressed(item, m)) return false
      // An earlier unassigned amount can precede a later itemised answer.
      // An unassigned crop is a card-level problem, not another price.
      return !!m.itemId || m.field !== crop && m.ms >= row[m.field].ms!
    })
  }).map(item => item.itemId)
}

function unchanged(config: Config, result: Result, verified: Result) {
  if (verified.items.length !== result.items.length || verified.stageId !== result.stageId ||
      verified.refusal !== 'active' || verified.conversationDeclined) return false
  return config.fields.every(field => {
    const same = (a: Fact | undefined, b: Fact | undefined) =>
      empty(a?.value) ? !field.required && empty(b?.value) : isDeepStrictEqual(a, b)
    return field.scope === 'contact' ? same(result.fields[field.id], verified.fields[field.id])
      : result.items.every(it => same(it.fields[field.id], verified.items.find(v => v.itemId === it.itemId)?.fields[field.id]))
  })
}

// Called only on the server after verification. Re-run the rules from the
// published schema. Never promote a refusal, a callback or a manual review.
export function assessOffer(config: Config, call: Call, draft: Result, analysis: AnalysisReceipt): Result {
  const current = { ...call, analysis }
  const input = { ...draft }
  delete input.acceptance
  const result = checkedResult(current, input)
  if (result.refusal !== 'active' || result.conversationDeclined || !result.items.length ||
      !config.fields.some(f => fieldRole(f) === 'culture') || result.stageId !== 'offer') return result

  const usable = call.status === 'answered' && !!call.ended && call.recording && !call.edited &&
    analysis.status === 'completed' && !analysis.localBackup
  const verified = usable ? verifyResult(config, current, result) : undefined
  const terms = verified ? acceptedTerms(config, current, result, verified, analysis) : []
  const roles = new Map(config.fields.filter(f => f.scope === 'item').map(f => [fieldRole(f), f.id]))
  const rate = roles.get('price')
  const requireTerms = rate && roles.has('volume') && roles.has('vat')
  const allRatesChecked = !requireTerms || result.items.every(it => empty(it.fields[rate]?.value) || terms.includes(it.itemId))
  const accepted = allRatesChecked && result.action === 'complete' && !!verified && verified.action === 'complete' &&
    !result.callbackAt && !verified.callbackAt && !result.evidence?.clarification && !call.error &&
    !call.transcriptState?.unplaced?.length && call.transcriptState?.secondStatus !== 'failed' &&
    call.transcriptState?.focusedStatus !== 'failed' && call.transcriptState?.gigaStatus !== 'failed' &&
    !analysis.priceCandidates?.length && !analysis.gapPriceConflicts?.length &&
    !analysis.mentions.some(m => m.status === 'unclear' && !result.items.some(it => addressed(it, m))) &&
    unchanged(config, result, verified)
  if (result.action === 'complete' && !accepted) {
    return { ...result, action: 'manager_review', reason: 'Проверьте неподтверждённые условия и источники по партиям.',
      acceptance: { card: false, terms } }
  }
  return { ...result, acceptance: { card: accepted, terms } }
}
