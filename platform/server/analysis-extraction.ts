import { bindFields } from './schema-binding.ts'
// Decode model proposals into quoted evidence. Keep unverified mentions separate from decisions.
import { type Call, type Config, type Fact, type Field, type Mention, type Result } from '../shared.ts'
import { blank, missing, type Evidence } from './analysis-field.ts'
import { quoteSource, tradeNumbers } from './analysis-language.ts'
import { verifyResult, type LocalCollector } from './analysis-result.ts'
import { asksBuyer, procurement } from './commercial.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'

const lineProof = z.strictObject({ line: z.number().int(), quote: z.string() })

const assertion = z.strictObject({
  field: z.string(), value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  source: lineProof.nullable(), confirmedLine: z.number().int().nullable(), toolCallId: z.string().nullable()
})

const extraction = z.strictObject({
  review: z.array(z.strictObject({ field: z.string(), itemId: z.string().nullable(), source: lineProof, status: z.enum(['replaced', 'stated', 'unclear']) })),
  fields: z.array(assertion),
  items: z.array(z.strictObject({ itemId: z.string(), fields: z.array(assertion) })),
  stage: z.strictObject({ id: z.string(), source: lineProof }).nullable(),
  refusal: z.strictObject({ id: z.enum(['refused_non_target', 'refused_do_not_call']), source: lineProof }).nullable(),
  callback: lineProof.nullable(), failedClarifications: z.array(lineProof), ambiguous: z.boolean()
})

export type Extraction = z.infer<typeof extraction>

const { $schema: _schema, ...schema } = z.toJSONSchema(extraction, { target: 'draft-7' })

export { schema }

const storedItemId = (callId: string, key: string) =>
  createHash('sha256').update(JSON.stringify([callId, key])).digest('hex').slice(0, 24)

function materialize(cfg: Config, call: Call, raw: Extraction, collect?: LocalCollector): Result {
  const line = (source: z.infer<typeof lineProof> | null, value: Fact['value']): Fact | undefined => {
    if (!source) return
    const l = call.transcript[source.line]
    if (l?.speaker !== 'user' || !source.quote.trim() || !l.text.includes(source.quote.trim())) return
    return { value, quote: source.quote.trim(), ms: l.ms }
  }
  let uncertain = raw.ambiguous
  const map = (scope: Field['scope'], changes: Extraction['fields']) => {
    const fields = blank(cfg, scope)
    const latest = new Map<string, number>()
    for (const change of changes) {
      const { field, source, confirmedLine, toolCallId, value } = change
      if (!Object.hasOwn(fields, field)) { uncertain = true; continue }
      const original = line(source, value)
      const position = source?.line ?? -1
      if (latest.has(field) && position <= latest.get(field)!) {
        if (fields[field].value !== value) { fields[field] = missing(); uncertain = true }
        continue
      }
      latest.set(field, position)
      if (value === null) { fields[field] = missing(); continue }
      if (toolCallId && !source) { fields[field] = { value, toolCallId }; continue }
      if (!original || toolCallId) { fields[field] = missing(); uncertain = true; continue }
      if (confirmedLine != null) {
        const confirmed = call.transcript[confirmedLine]
        if (confirmed?.speaker === 'user' && confirmedLine > position) original.confirmedMs = confirmed.ms
        else uncertain = true
      }
      fields[field] = original
    }
    return fields
  }
  const byId = new Map<string, Extraction['fields']>()
  for (const entry of raw.items) {
    if (!entry.itemId.trim()) { uncertain = true; continue }
    const group = byId.get(entry.itemId) ?? []
    group.push(...entry.fields)
    byId.set(entry.itemId, group)
  }
  const items = Array.from(byId, ([key, changes]) => ({
    itemId: storedItemId(call.id, key), fields: map('item', changes)
  }))
  // A direct request for our price takes precedence even if omitted from
  // extraction. Do not assign it to a guessed lot or carry it across a later
  // seller offer. Multiple lots require an explicit link in the extraction.
  if (procurement(cfg) && items.length === 1) {
    const row = items[0].fields
    const at = call.transcript.findLastIndex(l => l.speaker === 'user' && asksBuyer(l.text))
    const turn = call.transcript[at]
    if (turn && row.culture?.ms != null && row.culture.ms <= turn.ms && !row.buyer_quote_request?.value &&
      !call.transcript.slice(at + 1).some(l => l.speaker === 'user' && tradeNumbers(l.text).some(n => n.role === 'price'))) {
      row.buyer_quote_request = { value: turn.text, quote: turn.text, ms: turn.ms }
    }
  }
  const unresolved = new Map<number, Fact>()
  for (const q of raw.failedClarifications) {
    const src = line(q, true)
    if (src && call.transcript[q.line - 1]?.speaker === 'assistant') unresolved.set(q.line, src)
  }
  const stageId = raw.stage?.id ?? null
  const evidence: Evidence = {
    stage: line(raw.stage?.source ?? null, stageId),
    refusal: line(raw.refusal?.source ?? null, raw.refusal?.id ?? null),
    callback: line(raw.callback, true),
    clarification: unresolved.size >= 2 ? [...unresolved.values()].at(-1) : undefined
  }
  if (raw.callback && !evidence.callback || raw.stage && !evidence.stage) uncertain = true
  const verified = verifyResult(cfg, call, {
    fields: map('contact', raw.fields), items, evidence,
    stageId, refusal: raw.refusal?.id ?? 'active', callbackAt: null, action: 'manager_review', reason: ''
  }, collect)
  if (uncertain && verified.refusal === 'active') return {
    ...verified, action: 'manager_review',
    reason: 'Есть противоречия или недостаточно данных для автоматического решения. ' + verified.reason
  }
  return verified
}

// Display only. Check links after verification, since it can discard entire lots.
// Never use a mention as a fact, a rule input, a prompt or a webhook argument.
function mentions(config: Config, call: Call, extracted: Extraction, result: Result): Mention[] {
  const rows: Mention[] = []
  const fields = new Map(config.fields.map(f => [f.id, f.scope]))
  const accepted = new Set(result.items.map(item => item.itemId))
  const links = new Map<string, string | null>()
  for (const { itemId: key } of extracted.items) {
    const id = storedItemId(call.id, key)
    // materialize groups repeated keys. They cannot identify a unique source lot.
    links.set(key, !links.has(key) && accepted.has(id) ? id : null)
  }
  for (const entry of extracted.review) {
    const line = call.transcript[entry.source.line]
    if (!fields.has(entry.field) || line?.speaker !== 'user') continue
    const found = quoteSource([line], entry.source)
    if (!found) continue
    const itemId = fields.get(entry.field) === 'item' && entry.itemId ? links.get(entry.itemId) ?? null : null
    const prior = rows.find(r => r.field === entry.field && r.ms === line.ms && r.quote === found.quote)
    if (prior) {
      if (prior.itemId !== itemId) prior.itemId = null
      if (prior.status !== entry.status) prior.status = 'unclear'
      continue
    }
    rows.push({ field: entry.field, itemId, quote: found.quote, ms: line.ms, source: 'stream', status: entry.status })
  }
  return rows.sort((a, b) => a.ms - b.ms)
}

export function verifyExtraction(config: Config, call: Call, candidate: unknown, collect?: LocalCollector) {
  const raw = extraction.parse(candidate)
  const binding = bindFields(config)
  if (binding) {
    // zod has detached this candidate from the provider's original payload.
    for (const list of [raw.review, raw.fields, ...raw.items.map(item => item.fields)]) {
      for (const entry of list) entry.field = binding.inputKey(entry.field)
    }
    const result = materialize(binding.config, call, raw, collect)
    const rows = mentions(binding.config, call, raw, result)
    return { result: binding.output(result), mentions: binding.mentions(rows) }
  }
  const result = materialize(config, call, raw, collect)
  return { result, mentions: mentions(config, call, raw, result) }
}
