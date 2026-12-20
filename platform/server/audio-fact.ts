import type { Fact } from '../shared.ts'
import { recognitionConflicts } from '../shared.ts'
import { audioProof, isolatedTurn, overlaps, recoveredMeasurement } from '../language/turn-audio.ts'
import { taxSignal } from '../language/tax.ts'
import { cropMentions } from '../language/crops.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { vat, type EvidenceText } from './analysis-field.ts'
import { currentLot, lotReference } from './analysis-lot.ts'
import { answerPrompt, statedRate } from './commercial.ts'
import { answered, citation, recordedReply } from './recorded-reply.ts'

const hedge = /(?:^|[^\p{L}])(?:примерно|около|где-то|порядка|почти|если|может|вроде|наверно|плюс|минус|максимум|минимум|до|от|или|либо|нет|не|по|кажд\p{L}*|вместе|всего|итого)(?!\p{L})|[?~±]|\d\s*[-–—]\s*\d/u
const qualityNames = {
  protein: /протеин|бел(?:ок|к)/u,
  moisture: /влажност/u,
  gluten: /клейковин/u
}

function singleLot(text: string, own: string, anchors: string[]) {
  const match = lotReference(text, undefined, own, anchors)
  return cropMentions(text).length ? match === true : match !== false
}

// Preserve the supplier's wording. A class has to be named explicitly,
// for wheat only. A colloquial score or lab percentage is not a class.
export function statedGrade(call: EvidenceText, at: number, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const line = call.transcript[at], ask = call.transcript[at - 1]
  if (own !== 'пшениц' || proof.value !== line.text.trim() || proof.quote !== proof.value ||
      !answered(call, at) || !currentLot(call.transcript, at, own, anchors)) return
  const question = norm(answerPrompt(ask.text))
  if (!question.endsWith('?') || !/класс/u.test(question) || tradeNumbers(question).length ||
      /или|либо|процент|рубл|тонн|цен[ауеы]/u.test(question)) return
  const grade = (text: string) => norm(text).replace(/[.! ]+$/u, '').trim()
  const stated = grade(line.text)
  if (!/^пшеница (?:первого|второго|третьего|четвертого|пятого|[1-5]-?го) класса$/u.test(stated)) return
  const audio = recordedReply(call, line, text => grade(text) === stated)
  if (audio) return { ...proof, audio, related: [citation(ask)] }
}

// Only corroborate a self-contained answer with its own unit. The original
// line remains the citation. A second decode is never supplier assent.
export function measuredAnswer(call: EvidenceText, at: number, field: string, proof: Fact, own: string, anchors: string[]) {
  const line = call.transcript[at], ask = call.transcript[at - 1]
  const value = proof.value
  if (typeof value !== 'number' || value <= 0 || line.text.trim() !== proof.quote ||
      ask?.speaker !== 'assistant' || ask.source === 'local' || ask.ms >= line.ms ||
      !singleLot(ask.text, own, anchors) || !singleLot(line.text, own, anchors) ||
      !cropMentions(line.text).length && !currentLot(call.transcript, at, own, anchors)) return
  const question = norm(answerPrompt(ask.text))
  const volume = field === 'volume'
  if (volume ? !/объем|сколько|вес|масса|тонн/u.test(question) || /за тонну|цен[ау]|рубл/u.test(question)
      : !Object.hasOwn(qualityNames, field) || value > 100 || !/качеств|анализ|влажност|белок|протеин|клейковин/u.test(question)) return
  function agrees(text: string) {
    const s = norm(text)
    const ns = tradeNumbers(text)
    if (ns.length !== 1 || ns[0].value !== value || ns[0].shorthand || ns[0].superseded ||
        hedge.test(numericText(text)) || !singleLot(text, own, anchors) ||
        /за парти|продал|ранее|уже нет|год[ау]? назад|есть ли|куплю|купить|машин|мешк|вагон|несколько|ндс|[?]/u.test(s)) return false
    if (volume) return ns[0].unit === 't' && ns[0].role === 'volume'
    const labels = Object.entries(qualityNames).filter(([, pattern]) => pattern.test(s))
    return ns[0].unit === '%' && labels.length === 1 && labels[0][0] === field
  }
  if (compareReadings(call).some(d => d.ms === line.ms)) return
  const related = [{ ms: ask.ms, quote: ask.text }]
  if (call.metrics.transcriptTransportLost) {
    if (!agrees(line.text) || recognitionConflicts(call).some(d => d.ms === line.ms)) return
    const audio = recoveredMeasurement(call, line.ms, agrees)
    if (audio) return { ...proof, audio, related }
    return
  }
  const turn = isolatedTurn(call, line.ms)
  if (!turn) return
  const state = call.transcriptState!
  const both = state.gigaPass?.filter(g => g.ms === line.ms && g.endMs === turn.span.endMs)
  const plain = (s: string) => numericText(s).replace(/[.! ]+$/u, '') === String(value)
  const spans = call.metrics.transcriptSpans
  const questionEnd = Array.isArray(spans) ? spans.find(s => s.speaker === 'assistant' && s.ms === ask.ms)?.endMs : undefined
  // A number alone needs an explicit single-unit question, the complete
  // playback of that question and both local heads on the same interval.
  const bare = volume && plain(line.text) && /сколько тонн(?!\p{L})/u.test(question) &&
    !/или|руб|процент|класс|количество машин/iu.test(question) && !tradeNumbers(question).length &&
    Number.isFinite(questionEnd) && questionEnd <= line.ms && line.ms - questionEnd < 5000 &&
    !state.gaps.some(g => g.ms < line.ms && g.endMs > ask.ms && (g.speaker === 'assistant' || g.proposal))
  if (!bare && !agrees(line.text)) return
  const check = bare ? plain : agrees
  // A third reading with a different number must never be treated as silence.
  const opposes = (s: string) => tradeNumbers(s).some(n => n.value !== value ||
    n.unit === 'incompatible' || n.superseded) || hedge.test(numericText(s))
  if (both?.some(g => opposes(g.raw) || opposes(g.text))) return
  if (!bare) {
    const audio = audioProof(call, line.ms, agrees)
    if (audio) return { ...proof, audio, related }
  }
  // GigaAM may also have produced the live words on the local route.
  // Running that same model again is not a second source.
  if (call.giga && !call.gigaSpeechkit) return
  if (!both?.length || state.gigaStatus !== 'processed' || !both.every(g => check(g.text) && check(g.raw))) return
  const other = [...state.secondPass ?? [], ...state.focusedPass ?? []]
  if (other.some(g => overlaps(g, turn.span) && g.text && (opposes(g.text) ||
      tradeNumbers(g.text).length && !check(g.text)))) return
  return { ...proof, related, audio: { ms: line.ms, endMs: turn.span.endMs, method: 'giga' as const } }
}

// A corrected price can supersede an earlier disputed reading only when
// the seller says the full amount again. All units come from the original
// question. A model's guess, an affirmative or a missing turn is insufficient.
export function restatedPrice(call: EvidenceText, at: number, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const lines = call.transcript, sale = lines[at], value = proof.value
  if (typeof value !== 'number' || proof.quote !== sale.text.trim() || sale.source ||
      !currentLot(lines, at, own, anchors) || !/сумм|сколько|цен/iu.test(lines[at - 1]?.text ?? '')) return
  const rubles = (text: string) => {
    const ns = tradeNumbers(text)
    if (ns.length !== 1 || ns[0].currency !== 'RUB' || ns[0].unit !== 'missing' || ns[0].shorthand ||
        !/^(?:ну[ ,]+)?\d+(?:[.,]\d+)? (?:рублей|рубля|рубль|руб|₽)[.! ]*$/u.test(numericText(text))) return
    return ns[0].value
  }
  if (rubles(sale.text) !== value) return
  const audio = audioProof(call, sale.ms, text => rubles(text) === value)
  if (!audio) return
  const old = lines.findLastIndex((l, i) => i < at && l.speaker === 'user')
  const earlier = lines[old]
  if (!earlier || earlier.source || !rubles(earlier.text) || rubles(earlier.text) === value ||
      !currentLot(lines, old, own, anchors) || recognitionConflicts(call).some(d => d.ms === earlier.ms)) return
  const disputes = compareReadings(call).filter(d => d.ms === earlier.ms)
  if (!disputes.length || disputes.some(d => d.field !== 'price' || rubles(d.local.text) !== value)) return
  // Restrict inheritance to a continuous clarification of the same
  // ex-works price. A switch of side, lot, basis or topic breaks the link.
  for (let i = at - 1; i >= Math.max(0, at - 7); i--) {
    const q = lines[i]
    if (sale.ms - q.ms > 40000 || q.source || !singleLot(q.text, own, anchors)) return
    if (i === old) continue
    const text = norm(q.text)
    if (q.speaker !== 'assistant' || /достав|за (?:кг|всю|весь|рейс|партию)|килограмм|друг\p{L}* парти|предлагали|доплат|скидк|суммарно|или|рынк/u.test(text)) return
    const prompt = answerPrompt(q.text)
    if (i < old && /за (?:одну )?тонну/iu.test(prompt) && !tradeNumbers(prompt).length &&
        statedRate('price', value, sale.text, sale.text, prompt)) {
      return { ...proof, audio: { ...audio, supersedesMs: earlier.ms }, related: [{ ms: q.ms, quote: prompt }] }
    }
    if (!/сумм|цен|рубл|повтор|тонну/u.test(text)) return
  }
}

// A contextual decode may omit the first answer entirely. Its absence
// must not veto an explicit later restatement. Check the original isolated
// turn and require both GigaAM readings to actually name the tax.
function earlierTaxReply(call: EvidenceText, at: number, mode: boolean) {
  const lines = call.transcript
  const index = lines.findLastIndex((l, i) => i < at && l.speaker === 'user' &&
    lines[i - 1]?.speaker === 'assistant' && /ндс/iu.test(lines[i - 1].text) &&
    /включ[её]н|входит/iu.test(lines[i - 1].text))
  if (index < 3 || !answered(call, index)) return
  const prompt = norm(answerPrompt(lines[index - 1].text))
  if (!prompt.endsWith('?') || !/включен|входит/u.test(prompt) ||
      /(?:^| )(?:не|или|либо|без)(?!\p{L})|достав|скидк|сверху/u.test(prompt) || tradeNumbers(prompt).length) return
  const reply = lines[index]
  const matches = (text: string) => {
    const numbers = tradeNumbers(text)
    return taxSignal(text, true) === mode && !/если|может|вроде|наверно|уточн|или|либо|вместо|[?]/iu.test(text) &&
      numbers.length <= 1 && numbers.every(n => n.unit === '%' && !n.superseded && n.value <= 100)
  }
  const readings = call.transcriptState?.gigaPass?.filter(g => g.ms === reply.ms)
  if (!readings?.length || !readings.every(g => vat(g.raw) === mode && vat(g.text) === mode &&
      /ндс/iu.test(g.raw) && /ндс/iu.test(g.text)) || !recordedReply(call, reply, matches)) return
  return index
}

// Require a later, explicit statement of tax on the same quoted amount,
// plus the earlier price question for this one lot. A vote cannot resolve
// "included" versus "excluded" on a damaged reply.
export function restatedTax(call: EvidenceText, at: number, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const state = call.transcriptState, lines = call.transcript, line = lines[at]
  const mode = vat(String(proof.value))
  if (call.giga && !call.gigaSpeechkit || state?.gigaStatus !== 'processed' || mode == null || line.source || line.ms === call.metrics.transcriptTailMs ||
      proof.quote !== line.text.trim() || !currentLot(lines, at, own, anchors) || !singleLot(line.text, own, anchors) ||
      !/повтор|свер|продублир/iu.test(lines[at - 1]?.text ?? '') || lines[at - 1]?.speaker !== 'assistant') return
  const price = (text: string) => {
    const ns = tradeNumbers(text), amount = ns.filter(n => n.role === 'price')
    if (amount.length !== 1 || amount[0].currency !== 'RUB' || amount[0].unit === 'incompatible' || amount[0].basis === 'kg' ||
        ns.some(n => n.superseded || n.shorthand || !['price','volume'].includes(n.role)) ||
        /[?]|вместо|если|достав|итого|весь объем|всю партию|раньше|чужая|примерно|плюс минус/iu.test(text)) return
    return amount[0].value
  }
  const amount = price(line.text)
  if (!amount || vat(line.text) !== mode || !/ндс/iu.test(line.text) || compareReadings(call).some(d => d.ms === line.ms)) return
  const echoes = state.gigaPass?.filter(g => g.ms === line.ms)
  const same = (s: string) => price(s) === amount && vat(s) === mode
  if (!echoes?.length || !echoes.every(g => same(g.text) && same(g.raw))) return
  const disputed = compareReadings(call).findLast(d => d.field === 'vat' && d.ms < line.ms)
  const old = disputed ? lines.findIndex(l => l.speaker === 'user' && l.ms === disputed.ms)
    : earlierTaxReply(call, at, mode)
  if (old == null || old < 3 || line.ms - lines[old].ms > 60000) return
  const original = lines[old]
  const sale = lines[old - 2], ask = lines[old - 3]
  if (!sale || sale.speaker !== 'user' || sale.source || ask?.speaker !== 'assistant' ||
      !currentLot(lines, old - 2, own, anchors) || !statedRate('price', amount, sale.text, sale.text, answerPrompt(ask.text)) ||
      [...compareReadings(call), ...recognitionConflicts(call)].some(d => d.ms === sale.ms)) return
  if (lines.slice(old, at).some(l => !singleLot(l.text, own, anchors) || l.source === 'local' ||
      /за партию|достав|измен|вместо|исправ|другой|другая|скидк/iu.test(l.text) ||
      l.speaker === 'user' && l.ms !== original.ms && /рубл|ндс|цен[ау]|налог/iu.test(l.text))) return
  return { ...proof, audio: { method: 'giga', ms: line.ms, endMs: echoes[0].endMs, supersedesMs: original.ms },
    related: [citation(sale)] }
}
