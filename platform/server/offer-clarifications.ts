import type { Call } from '../shared.ts'
import type { Extraction } from './analysis.ts'
import { norm, tradeNumbers } from './analysis-language.ts'
import { answerPrompt } from './commercial.ts'
import { unavailableMeasurement } from './conversation-patterns.ts'

const vagueGrade = /(?:высш|высок|лучш|преми|десяточк|двадцатк)/u

// One seller answer counts at most once. Only two consecutive exchanges
// about the same metric of the same lot may trigger a failed clarification.
// A later correction or an answer containing an actual measurement wins.
export function failedQualityChecks(call: Call, draft: Extraction, metrics: Record<string, RegExp>): Extraction['failedClarifications'] {
  const failed = new Map<string, Extraction['failedClarifications']>()
  for (const entry of draft.review) {
    if (!entry.itemId || !Object.hasOwn(metrics, entry.field)) continue
    const { line, quote } = entry.source
    const reply = call.transcript[line], prompt = call.transcript[line - 1]
    const key = JSON.stringify([entry.itemId, entry.field])
    const previous = failed.get(key)
    failed.delete(key)
    if (entry.status !== 'unclear' || reply?.speaker !== 'user' || reply.source === 'local' ||
        prompt?.speaker !== 'assistant' || prompt.source === 'local' || quote !== reply.text.trim()) continue
    const question = norm(answerPrompt(prompt.text))
    if (!metrics[entry.field].test(question) || Object.values(metrics).filter(pattern => pattern.test(question)).length !== 1) continue
    if (tradeNumbers(quote).length || quote.includes('?')) continue
    const text = norm(quote)
    if (!unavailableMeasurement(text) && !(entry.field === 'wheat_class' && vagueGrade.test(text))) continue
    const prior = previous?.at(-1)
    failed.set(key, prior && prior.line === line - 2 ? [prior, entry.source] : [entry.source])
  }
  return [...failed.values()].find(pair => pair.length === 2) ?? []
}
