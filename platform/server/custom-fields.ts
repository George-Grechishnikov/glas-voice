import { createHash } from 'node:crypto'
import { fieldRole } from '../field-roles.ts'
import { recognitionConflicts, type Call, type Config, type Fact, type Field, type Item, type Line, type Mention, type Result } from '../shared.ts'
import { blank, empty, hasWord, same } from './analysis-field.ts'
import { compareReadings, norm } from './analysis-language.ts'
import { callRefusal } from './refusal-language.ts'
import { callbackDateField, collectCallbackDate } from './custom-callback.ts'
import {
  answerFact, askedAbout, directFollowUp, isUncertain, labelledAnswer, quotedInRow,
  rowReference, sameAnchorSource, spokenName
} from './custom-evidence.ts'

type Attempt = { field: Field, item?: Item, proof?: Fact, mention: Mention, asked: boolean, index: number }
type Target = { field: Field, answer: string, asked: boolean }

function candidates(fields: Field[], user: Line, question?: Line): Target[] {
  const spoken = fields.flatMap(field => {
    const answer = labelledAnswer(field, user.text)
    return answer === undefined ? [] : [{ field, answer, asked: !!question && askedAbout(field, question) }]
  })
  if (spoken.length || !question) return spoken
  const exact = fields.filter(f => f.question && hasWord(question.text, f.question))
  const matched = exact.length ? exact : fields.filter(f => askedAbout(f, question))
  return matched.map(field => ({ field, answer: user.text, asked: true }))
}

function mention(field: Field, user: Line, item?: Item): Mention {
  return { field: field.id, itemId: item?.itemId ?? null, ms: user.ms, quote: user.text.trim(), source: 'stream', status: 'unclear' }
}

// Keep ambiguous values out of the card. A later unambiguous answer can
// resolve an earlier failed attempt. Two different supported values require
// review, even when only the last one would satisfy the campaign's rule.
function settle(result: Result, attempts: Attempt[]) {
  const { field, item } = attempts[0]
  if (field.scope === 'item' && !item) return
  const destination = item?.fields ?? result.fields
  const existing = destination[field.id]
  const supported = attempts.filter(a => a.proof)
  const proof = supported[0]?.proof
  if (proof && supported.every(a => same(a.proof!.value, proof.value)) &&
      (empty(existing?.value) || same(existing.value, proof.value)) && attempts.at(-1)?.proof) {
    if (empty(existing?.value)) destination[field.id] = proof
    for (const a of attempts) a.mention.status = a.proof ? 'stated' : 'replaced'
    return
  }
  for (const a of attempts) a.mention.reason = proof
    ? 'Условия противоречат друг другу или требуют уточнения.'
    : 'В ответе нет однозначного значения поля.'
  const [previous, latest] = attempts.slice(-2)
  if (latest?.asked && previous?.asked && !latest.proof && !previous.proof &&
      latest.index - previous.index === 2 && !result.evidence?.clarification) {
    const { ms, quote } = latest.mention
    result.evidence ??= {}
    result.evidence.clarification = { value: true, ms, quote, related: [{ ms: previous.mention.ms, quote: previous.mention.quote }] }
  }
}

function anchorNames(field: Field, answer: string) {
  const name = spokenName(answer)
  if (!name || /(?:^|\s)(?:или|либо|нет|не|но|также|еще)(?!\p{L})/u.test(norm(name))) return []
  if (field.type === 'text') {
    // A free-form list cannot be partitioned without knowing which words
    // are part of the name. An enum gives an explicit dictionary.
    if (/[,;]|(?:^|\s)(?:и|я|вы|мы|он|они|мне|вам|сегодня|завтра|нет|только)(?!\p{L})/iu.test(name) ||
        name.split(/\s+/u).length > 6) return []
    return [name]
  }
  if (field.type !== 'enum') return []
  if (field.options?.some(o => same(o, name))) return [name]
  const names = name.split(/[,;]|\s+и\s+/iu).map(s => s.trim())
  if (new Set(names.map(norm)).size !== names.length || names.some(n => !field.options?.some(o => same(o, n)))) return []
  return names
}

function openRows(config: Config, call: Call, result: Result, index: number, anchor: Field,
  answer: string, question: string, disputed: Set<string>) {
  const proofs = anchorNames(anchor, answer).map(name => answerFact(config, call, index, anchor, name, question))
  if (!proofs.length || !proofs.every((p): p is Fact => !!p)) return []
  const rows: Item[] = []
  for (const proof of proofs) {
    const saved = result.items.filter(row => same(row.fields[anchor.id]?.value, proof.value))
    if (saved.length > 1 || saved.some(row => !sameAnchorSource(row.fields[anchor.id], proof))) {
      disputed.add(norm(String(proof.value)))
      continue
    }
    if (saved.length) { rows.push(saved[0]); continue }
    const key = [call.id, anchor.id, proof.ms, norm(String(proof.value))]
    const itemId = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24)
    rows.push({ itemId, fields: { ...blank(config, 'item'), [anchor.id]: proof } })
  }
  if (rows.length !== proofs.length) return []
  for (const row of rows) if (!result.items.includes(row)) result.items.push(row)
  return rows
}

// No network, audio or database access. A question identifies an expected
// field, but never supplies its value. Never promote ASR hypotheses to facts.
export function collectCustomFields(config: Config, call: Call, result: Result, mentions: Mention[]): void {
  if (call.status !== 'answered' || result.refusal !== 'active' || result.conversationDeclined || callRefusal(call.transcript)) return
  collectCallbackDate(config, call, result, mentions)
  const custom = config.fields.filter(f => !callbackDateField(f) && (!fieldRole(f) || fieldRole(f) === 'item_anchor'))
  if (!custom.length) return
  const anchors = config.fields.filter(f => f.scope === 'item' && ['item_anchor', 'culture'].includes(fieldRole(f) ?? ''))
  const anchor = anchors.length === 1 ? anchors[0] : undefined
  const unsafe = new Set([...recognitionConflicts(call), ...compareReadings(call)].map(d => d.ms))
  const groups = new Map<string, Attempt[]>()
  const pending: Mention[] = []
  const disputed = new Set<string>()
  const reference = (line: Line) => anchor && rowReference(result.items, anchor, line, disputed)
  const hasGap = (from: number, to: number) => call.transcriptState?.gaps.some(g => !g.reviewed && g.ms <= to && g.endMs >= from)
  let current: { row: Item, index: number } | undefined
  for (const [index, line] of call.transcript.entries()) {
    if (line.source === 'local' || !line.text.trim()) { current = undefined; continue }
    if (line.speaker !== 'user') continue
    const prev = call.transcript[index - 1]
    const question = prev?.speaker === 'assistant' && prev.source !== 'local' && line.ms > prev.ms &&
      (prev.text.includes('?') || custom.some(f => f.question && hasWord(prev.text, f.question))) ? prev : undefined
    const targets = candidates(custom, line, question)
    const start = question?.ms ?? line.ms
    const unsafeLine = hasGap(start, line.ms) || unsafe.has(line.ms) || call.metrics.transcriptTailMs === line.ms ||
      !!question && (question.text.match(/\?/gu)?.length ?? 0) > 1
    const prior: Item | undefined = current && current.index === index - 2 && question &&
      !hasGap(call.transcript[current.index].ms, line.ms) ? current.row : undefined
    const prompted = question && reference(question), answered = reference(line)
    const conflict = prompted === 'ambiguous' || answered === 'ambiguous' || (prompted && answered && prompted !== answered)
    // Drop the cursor at every change of topic. Only a verified introduction
    // or a checked item response can carry it to the very next exchange.
    current = undefined
    if (!targets.length) {
      if (!unsafeLine && !conflict && answered && quotedInRow(answered, line)) {
        current = { row: answered, index }
      }
      continue
    }
    const clear = targets.length === 1 && !unsafeLine && !isUncertain(line.text)
    for (const { field, answer, asked } of targets) {
      if (fieldRole(field) === 'item_anchor') {
        const rows = clear && anchor === field ? openRows(config, call, result, index, field, answer, question?.text ?? '', disputed) : []
        if (rows.length === 1) current = { row: rows[0], index }
        if (!rows.length) {
          for (const row of result.items) {
            const name = row.fields[field.id]?.value
            if (typeof name === 'string' && hasWord(line.text, name)) disputed.add(norm(name))
          }
          pending.push({ ...mention(field, line), reason: 'Не удалось однозначно определить позицию.' })
        }
        for (const row of rows) pending.push({ ...mention(field, line, row), status: 'stated' })
        continue
      }
      const named = !conflict ? answered ?? prompted : undefined
      const follow = question && asked && directFollowUp(field, question) ? prior : undefined
      const item = field.scope === 'item' && !conflict ? named ?? follow : undefined
      const record = mention(field, line, item)
      const key = JSON.stringify([field.id, record.itemId])
      const attempts = groups.get(key) ?? []
      // The reply to a readback belongs to the preceding fact. It is not
      // a second attempt to extract the same number from an isolated yes.
      if (attempts.some(a => a.proof?.confirmedMs === line.ms)) continue
      pending.push(record)
      if (field.scope === 'item' && !item) { record.reason = 'Неясно, к какой позиции относится ответ.'; continue }
      let proof = clear ? answerFact(config, call, index, field, answer, question?.text ?? '') : undefined
      if (item && proof?.readbackMs != null) {
        const recap = reference(call.transcript[index + 1])
        if (recap && recap !== item) proof = undefined
      }
      if (item && proof) current = { row: item, index }
      attempts.push({ field, item, proof, mention: record, index, asked: asked && !unsafeLine && targets.length === 1 && !line.text.includes('?') })
      groups.set(key, attempts)
    }
  }
  for (const attempts of groups.values()) settle(result, attempts)
  for (const m of pending) {
    if (!mentions.some(old => old.ms === m.ms && old.field === m.field && old.itemId === m.itemId && old.quote === m.quote)) mentions.push(m)
  }
}
