// Field definitions, admissible value types, units and sources shared by each verifier.
import {
  recognitionConflicts,
  type Call,
  type Config,
  type Fact,
  type Field,
  type Line,
  type Result
} from '../shared.ts'
import { norm, numericText, quoteSource, tradeNumbers } from './analysis-language.ts'
import { commercialField, procurement } from './commercial.ts'

export type Fields = Result['fields']

export type Evidence = NonNullable<Result['evidence']>

export const missing = (): Fact => ({ value: null })

export const blank = (cfg: Pick<Config, 'fields'>, scope: Field['scope']): Fields =>
  Object.fromEntries(cfg.fields.filter(f => f.scope === scope).map(f => [f.id, missing()]))

export const empty = (v: Fact['value'] | undefined) => v == null || typeof v === 'string' && !v.trim()

export const same = (a: unknown, b: unknown) => norm(String(a)) === norm(String(b))

export const affirmative = (line: Line) => line.speaker === 'user'
  && /^(?:да|ага|верно|точно|подтверждаю|правильно|все (?:так|верно|правильно)|так и есть|именно|совершенно верно)(?=$|[\s,.!])/u.test(norm(line.text))
  && !/\?|(?:^|[^\p{L}])(?:не(?:т)?(?!\p{L})|неверно|неправильно|но(?!\p{L})|кроме|только|хотя|ой|стоп|поправ|исправ|ошиб|погод|подожд|забыл|перепутал|сомнева|вроде|наверно|возможно|наверное|может быть)/u.test(norm(line.text))

export type EvidenceText = Pick<Call, 'transcript' | 'transcriptState' | 'metrics'> & Partial<Pick<Call, 'tools' | 'started'>>

export function quoted(call: EvidenceText, fact: Fact | undefined) {
  if (!fact || !fact.quote?.trim() || fact.toolCallId) return
  const source = quoteSource(call.transcript.filter(line => line.speaker === 'user'), fact)
  if (source) return { ...source, index: call.transcript.indexOf(source.line) }
}

export const hasWord = (text: string, target: string) => {
  const terms = (s: string) => norm(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return !!terms(target) && (' ' + terms(text) + ' ').includes(' ' + terms(target) + ' ')
}

// A one-word answer can only refer to one closed, positive question.
// Check the same reply a second time on the caller's isolated channel.
// A change of amount is handled below against the actual verified rate.
export function taxReply(call: EvidenceText, index: number) {
  const prev = call.transcript[index - 1], line = call.transcript[index]
  if (!line || line.speaker !== 'user' || line.source || prev?.speaker !== 'assistant' || prev.source === 'local' ||
    !/^(?:а )?(?:ндс (?:в (?:(?:эту|новую) )?(?:цену|сумму) )?(?:входит|включен)|(?:это|цена|сумма) (?:с ндс|с учетом ндс)|в (?:(?:эту|новую) )?(?:цену|сумму) ндс (?:входит|включен)|(?:в (?:(?:эту|новую) )?(?:цену|сумму) )?(?:входит|включен) ндс)\?$/u.test(norm(prev.text))) return
  const response = (s: string) => norm(s).match(/^(да|нет)[.! ]*$/u)?.[1]
  const explicit = response(line.text)
  const state = call.transcriptState
  const heard = state?.focusedPass?.filter(l => l.ms === line.ms && l.text)
  if (!explicit || !heard?.length || heard.some(l => response(l.text) !== explicit) ||
    state?.gaps.some(g => !g.reviewed && g.ms < line.ms && g.endMs > prev.ms &&
      !(g.speaker === 'user' && g.reason === 'audio_uncommitted' && !g.proposal && g.acoustic)) ||
    state?.secondPass?.some(l => l.ms < heard[0].endMs && l.endMs > line.ms && response(l.text) !== explicit) ||
    call.metrics.transcriptTailMs === line.ms || recognitionConflicts(call).some(x => x.ms === line.ms)) return
  const spans = call.metrics.transcriptSpans
  const end = Array.isArray(spans) ? spans.find(s => s.speaker === 'assistant' && s.ms === prev.ms)?.endMs : undefined
  if (!Number.isFinite(end) || end > line.ms || line.ms - end > 5000) return
  return explicit === 'да' ? 'с НДС' : 'без НДС'
}

export const vat = (text: string) => {
  // The rate alone proves nothing about inclusion. Ignore only the rate
  // placed between the tax name and an explicit inclusion/exclusion verb.
  const s = norm(text).replace(/ндс \d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?) (?=(?:не )?(?:включ|вход))/gu, 'ндс ')
  if (/не (?:знаю|уверен|помню)|решим|уточн|неясно|(?:ндс|включен).{0,6}\?/u.test(s) && !/верно|правильно/u.test(s)) return
  const excluded = /(?:^|[^\p{L}])(?:без (?:учета )?ндс|ндс не (?:включ|вход)|не включен[оа]? ндс|не облага|плюс ндс|ндс сверху|сверх цены|не включен)/u.test(s)
  const included = /(?:^|[^\p{L}])(?:с (?:учетом )?ндс|включая ндс|ндс (?:включ|входит)|(?<!не )включен[оа]? ндс|в том числе ндс)|^включен[.!]?$/u.test(s)
  return included === excluded ? undefined : included
}

// User-defined fields have generated IDs. Meaning-sensitive checks must also
// cover newly added versions of a protected field with a descriptive label.
export function protectedKind(field: Field) {
  const label = norm(field.label)
  if (field.id === 'vat' || /(?:^|[^\p{L}])(?:ндс|vat)(?!\p{L})/u.test(label)) return 'vat'
  if (field.id === 'price' || /^(?:цена|стоимость)(?!\p{L})/u.test(label)) return 'price'
  if (field.id === 'volume' || /^(?:объем|масса|вес)(?!\p{L})/u.test(label)) return 'volume'
}

export function compatible(field: Field, value: Fact['value']) {
  if (empty(value)) return false
  switch (field.type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    case 'boolean': return typeof value === 'boolean'
    case 'enum': return typeof value === 'string' && !!field.options?.includes(value)
    case 'date': case 'datetime':
      if (typeof value !== 'string') return false
      try {
        if (field.type === 'date') return /^\d{4}-\d{2}-\d{2}$/u.test(value) && Temporal.PlainDate.from(value).toString() === value
        Temporal.Instant.from(value)
        return true
      } catch { return false }
    default: return typeof value === 'string'
  }
}

// Restrict tonne/ruble checks to fields whose schema requires these units.
// Other zero-code numeric fields keep their own measurement system.
function measure(field: Field) {
  const label = norm(field.label)
  const kind = protectedKind(field)
  if (kind === 'price' && (field.id === 'price' || /(?:₽|руб|рубле|р\.)\s*\/\s*т|за тонну/u.test(label))) return 'price'
  if (kind === 'volume' && (field.id === 'volume' || /(?:^|[^\p{L}])(?:т|тонн[аыу]?)(?!\p{L})/u.test(label))) return 'volume'
}

export function speaks(field: Field, value: Fact['value'], text: string, question = false) {
  const s = norm(text)
  const kind = protectedKind(field)
  if (typeof value === 'string') {
    const numbers = numericText(value).split(' ').filter(token => /^-?\d/u.test(token))
    if (numbers.length) {
      const source = numericText(s).split(' ')
      if (numbers.some(number => !source.includes(number))) return false
      if (/%|процент/u.test(value) && !/%|процент/u.test(s)) return false
    }
  }
  if (kind === 'vat') {
    const meaning = typeof value === 'boolean' ? value : vat(String(value))
    if (meaning === undefined) return false
    return vat(question ? s.replaceAll('?', '') : s) === meaning
  }
  if (typeof value === 'boolean') return value ? affirmative({ speaker: 'user', text, ms: 0 }) : /^(нет|неверно)(?:[\s,.!?]|$)/u.test(s)
  if (typeof value === 'number') {
    const numbered = numericText(s)
    if (/примерно|приблизительно|около |порядка |не более|не менее|с половиной|с лишним|от .+ до |\d\s*[-–—]\s*\d|\d+\s+(?:или|либо)\s+\d+|целых|десятых|сотых/u.test(numbered)) return false
    const tokens = numbered.split(' ')
    const axis = measure(field)
    if (axis) {
      const mentions = tradeNumbers(s)
      const scoped = mentions.filter(n => n.role === axis && !n.superseded)
      if (scoped.length) {
        if (scoped.some(n => n.unit === 'incompatible' || n.value !== value)) return false
      } else if (!mentions.some(n => n.role === 'other' && n.value === value)) return false
    }
    return tokens.some((t, i) => {
      if (!t || Number(t) !== value || ['не', 'минус', 'до', 'после', 'больше', 'меньше', 'от'].includes(tokens[i - 1])) return false
      const unit = tokens[i + 1]
      if (kind === 'price' && /^(?:т|тонн[ауы]?|килограмм.*|кг|кгс|центнер[аов]*|%|процент.*)$/u.test(unit)) return false
      if (kind === 'volume' && /^(?:₽|руб.*|р|доллар.*|евро|%|процент.*)$/u.test(unit)) return false
      return true
    })
  }
  if (!hasWord(text, String(value)) && !hasWord(numericText(text), numericText(String(value)))) return false
  return !hasWord(text, 'не ' + String(value)) && !hasWord(text, 'нет ' + String(value))
}

export function hasUnits(field: Field, value: Fact['value'], source: string, readback: string, asked: string | null) {
  if (typeof value !== 'number') return true
  const axis = measure(field)
  if (!axis) return true
  const expected = axis === 'price' ? 'RUB/t' : 't'
  const mentions = (s: string) => tradeNumbers(s).filter(n => n.role === axis && !n.superseded && n.value === value)
  const initial = mentions(source)
  const confirmation = mentions(readback)
  // A number in isolation might be quality, a date or a rate. Require an
  // explicit measure in the readback and a matching question for bare replies.
  if (!confirmation.length) return false
  if (!initial.length) {
    if (!asked || !asked.includes('?') || tradeNumbers(source).length !== 1) return false
    const price = /цен[аеыу]|стоимост|руб|₽|почем/u.test(norm(asked))
    const mass = /объем|масса|вес|сколько тонн/u.test(norm(asked))
    if (price === mass || price !== (axis === 'price')) return false
  }
  const numbers = [...initial, ...confirmation]
  return numbers.some(n => n.unit === expected) && !numbers.some(n => n.unit === 'incompatible' || n.unit === 'RUB/kg' || n.basis === 'kg')
}

export function visibleTools(config: Config, call: Pick<EvidenceText, 'tools'>) {
  // Only expose scalar leaves which can actually serve as evidence. Keep row boundaries.
  const allowed = new Set(config.fields.filter(f => !protectedKind(f) && !(procurement(config) && commercialField(f.id)))
    .flatMap(f => [norm(f.id), norm(f.label)]))
  const blocked = new Set(config.tools.flatMap(t => [norm(t.secretHeader), norm(t.secretName)]))
  return (call.tools ?? []).filter(t => t.ok && t.status >= 200 && t.status < 300).map(t => {
    const rows: Record<string, unknown>[] = []
    function collect(value: unknown, depth = 0) {
      if (!value || typeof value !== 'object' || depth > 8 || rows.length >= 100) return
      if (Array.isArray(value)) { for (const v of value) collect(v, depth + 1); return }
      const entries = Object.entries(value).filter(([k]) => !blocked.has(norm(k)) &&
        !/password|passphrase|authorization|cookie|secret|token|api[-_]?key|credential|phone|телефон|пароль/iu.test(k))
      const usable = entries.filter(([k, v]) => allowed.has(norm(k)) &&
        (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' &&
          !/(?:bearer\s+|sk-[\w-]{12,})/iu.test(v)))
      if (usable.length) rows.push(Object.fromEntries(usable))
      for (const [, v] of entries) collect(v, depth + 1)
    }
    collect(t.result)
    return { id: t.id, name: t.name, result: JSON.stringify(rows).length <= 12000 ? rows : [] }
  }).filter(t => t.result.length)
}
