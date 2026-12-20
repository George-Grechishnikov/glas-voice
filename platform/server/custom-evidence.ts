// A schema can describe the question, never the answer. Parse only the
// caller's exact line and reuse the normal CRM verifier before accepting it.
import type { Call, Config, Fact, Field, Item, Line } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { cropMentions } from '../language/crops.ts'
import { appointment, norm, tradeNumbers } from './analysis-language.ts'
import { hasWord, protectedKind, same, vat } from './analysis-field.ts'
import { verifiedFact } from './analysis-fact.ts'
import { anchorPosition, cropStem } from './analysis-lot.ts'

const uncertain = /(?:^|[^\p{L}])(?:не (?:знаю|уверен|помню|могу|скажу|понял|готов|определил)|пока нет|неизвестно|никак|неясно|отказываюсь|потом|уточню|вроде|наверно|возможно|наверное|может быть|примерно|около|либо|или|кажется|без понятия|затрудняюсь|пожалуй|забыл|подумаю|сомневаюсь|перезвоните|повторите)(?!\p{L})/u
const shortReply = /^(?:да|нет|ага|угу|неа|верно|неверно|правильно|точно|хорошо|ладно|давайте|конечно|подтверждаю|спасибо|здравствуйте|алло|есть|согласен|понял|поняла|ничего|никакой|так|все|все верно)$/u
const negative = /(?:^|[^\p{L}])(?:не|нет|никак|ничего|никогда|отмена|отмените|неверно)(?!\p{L})/u
const relativeDay = /(?:^|\s)(?:сегодня|завтра|послезавтра)(?=\s|$)/gu

function cleanAnswer(text: string) {
  return text.trim().replace(/[.!…]+$/u, '').trim()
}

export function isUncertain(text: string) {
  return /[?…]|\.{2,}/u.test(text) || uncertain.test(norm(text)) || /(?:\d[\s()+-]*){10}/u.test(text)
}

export function spokenName(text: string) {
  return cleanAnswer(text)
    .replace(/^(?:(?:у нас|у меня)\s+)?(?:есть|это)\s+/iu, '')
    .replace(/\s+есть$/iu, '').trim()
}

function booleanAnswer(text: string, question: string) {
  // A positive answer to a negative, either/or or multi-part question
  // is ambiguous. A number suggested by the assistant is not evidence.
  const q = norm(question)
  if (!q || negative.test(q) || /(?:^|\s)(?:или|либо|как\p{L}*|сколько|где|когда|почему|что|кто|зачем)(?!\p{L})/u.test(q) ||
      tradeNumbers(q).length || (q.match(/\?/gu)?.length ?? 0) > 1) return
  if (/^(?:да|ага|да,? (?:верно|конечно)|подтверждаю|верно|все верно)$/u.test(text)) return true
  if (/^(?:нет|неа)$/u.test(text)) return false
}

function valueOf(config: Config, call: Call, field: Field, answer: string, question: string) {
  const clean = cleanAnswer(answer)
  const text = norm(clean)
  if (!text || isUncertain(answer)) return
  const kind = protectedKind(field)
  if (kind === 'vat') {
    const included = vat(answer)
    if (included == null) return
    if (field.type === 'boolean') return included
    if (field.type === 'text') return clean
  }
  if (field.type === 'boolean') return booleanAnswer(text, question)
  if (shortReply.test(text) || negative.test(text)) return
  if (field.type === 'date' || field.type === 'datetime') {
    if ((text.match(relativeDay)?.length ?? 0) > 1) return
    const time = appointment(clean, call.started, config.phone, true)
    if (!time?.explicitDay) return
    return field.type === 'date' ? time.date : time.explicitTime ? time.utc : undefined
  }
  if (field.type === 'number') {
    const numbers = tradeNumbers(clean)
    if (numbers.length !== 1 || numbers[0].superseded || numbers[0].shorthand) return
    if (/%|процент/iu.test(field.label) && numbers[0].unit !== '%') return
    return numbers[0].value
  }
  if (field.type === 'enum') {
    const options = field.options?.filter(option => norm(option) === text)
    return options?.length === 1 ? options[0] : undefined
  }
  if (clean.length > 160 || /[,;!?]|\.\s|(?:^|\s)(?:но|хотя|зато|да|ага|угу|алло|верно|правильно|спасибо|конечно|уточните|подождите|согласен)(?!\p{L})/iu.test(clean)) return
  return clean
}

// The common verifier handles money, units, timing, gaps, confirmation
// and provenance. Limit confirmations to the immediate exchange so that a
// later answer with the same number cannot validate an unrelated fact.
export function answerFact(config: Config, call: Call, index: number, field: Field, answer: string, question: string) {
  const source = call.transcript[index]
  const value = valueOf(config, call, field, answer, question)
  if (value == null) return
  const fact: Fact = { value, quote: source.text.trim(), ms: source.ms }
  if (typeof value === 'number') {
    const readback = call.transcript[index + 1], yes = call.transcript[index + 2]
    if (readback?.speaker !== 'assistant' || (readback.text.match(/\?/gu)?.length ?? 0) !== 1 ||
        yes?.speaker !== 'user' || yes.source === 'local' || isUncertain(yes.text) ||
        negative.test(norm(readback.text))) return
    const recap = tradeNumbers(readback.text)
    if (recap.length !== 1 || recap[0].value !== value) return
    const initial = tradeNumbers(answer)[0]
    if (initial.unit !== 'missing' && initial.unit !== recap[0].unit) return
    if (initial.role !== 'other' && initial.role !== recap[0].role) return
    fact.confirmedMs = yes.ms
  }
  const verified = verifiedFact(config, call, field, fact)
  if (!verified || verified.confirmedMs != null && verified.confirmedMs !== call.transcript[index + 2]?.ms) return
  return verified
}

function fieldLabel(field: Field) {
  // A suffix separated by a comma or parentheses is a unit in the editor.
  const label = field.label.trim()
  if (field.type !== 'number') return label
  return label.replace(/\s*(?:,\s*[^,]{1,14}|\([^()]{1,16}\))$/u, '').trim() || label
}

export function askedAbout(field: Field, line: Line) {
  return hasWord(line.text, fieldLabel(field)) || !!field.question?.trim() && hasWord(line.text, field.question)
}

export function labelledAnswer(field: Field, text: string) {
  const label = norm(fieldLabel(field))
  const original = text.trim().replace(/\s+/gu, ' ')
  if (!label || !norm(original).startsWith(label)) return
  const tail = original.slice(label.length)
  if (!/^(?:\s|[:=–—-])/u.test(tail)) return
  return tail.replace(/^\s*(?:[:=–—-]\s*)?/u, '').trim()
}

// Replaying the same receipt is idempotent. Equal labels in different
// utterances do not prove that the supplier is describing the same object.
export function sameAnchorSource(saved: Fact, offered: Fact) {
  return saved.ms != null && saved.ms === offered.ms && !!saved.quote && saved.quote === offered.quote &&
    same(saved.value, offered.value)
}

// A measurement previously verified against this seller turn is a stronger
// link than speech order. Do not rely on an API value or an ASR hypothesis.
export function quotedInRow(row: Item, line: Line) {
  return line.speaker === 'user' && Object.values(row.fields).some(f =>
    f.value != null && f.ms === line.ms && !!f.quote && line.text.includes(f.quote) && !f.toolCallId)
}

// undefined means that no row was named. "ambiguous" forbids carrying
// over a previous row, including when a new name has not yet been verified.
export function rowReference(items: Item[], anchor: Field, line: Line, disputed: ReadonlySet<string>) {
  const grain = fieldRole(anchor) === 'culture'
  const text = norm(line.text)
  const names = new Set((anchor.options ?? []).filter(option => hasWord(text, option)).map(norm))
  const crops = new Set(grain ? cropMentions(text).map(c => c.id) : [])
  const refs = items.filter(row => {
    const fact = row.fields[anchor.id]
    if (typeof fact?.value !== 'string' || fact.ms == null || fact.ms > line.ms) return false
    const value = norm(fact.value)
    if (disputed.has(value)) return false
    const stem = grain && cropStem(value)
    const mentioned = stem ? anchorPosition(text, stem) !== -1 : hasWord(text, value)
    if (!quotedInRow(row, line) && !mentioned) return false
    names.delete(value)
    if (grain) for (const crop of cropMentions(value)) crops.delete(crop.id)
    return true
  })
  if (refs.length > 1 || names.size || crops.size || [...disputed].some(name => hasWord(text, name))) return 'ambiguous'
  if (!refs.length && (hasWord(text, fieldLabel(anchor)) ||
      /(?:^|\s)(?:оба|обе|следующ\p{L}*|друг\p{L}*|втор\p{L}*|перв\p{L}*)(?!\p{L})/u.test(text))) return 'ambiguous'
  return refs.at(0)
}

// Unnamed follow-ups are allowed only for a direct, known question. A
// partial phrase with extra words could name a different free-text item.
export function directFollowUp(field: Field, question: Line) {
  const words = (s: string) => norm(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const asked = words(question.text)
  if (field.question && words(field.question) === asked) return true
  const stripped = asked.replace(/^(?:а )?(?:как(?:ой|ая|ое|ие|ов|ова|ово)|сколько|где|когда|назовите|уточните) /u, '')
  return !!stripped && stripped === words(fieldLabel(field))
}
