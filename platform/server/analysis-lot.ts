// Bind quantities, VAT and revised prices to the correct seller lot.
import { recognitionConflicts, type Fact, type Field, type Line } from '../shared.ts'
import { type EvidenceText, vat } from './analysis-field.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { answerPrompt, asksBuyer, commonTax, sameCondition, statedRate } from './commercial.ts'
import { cropMentions } from './conversation-patterns.ts'
import { readOfferAmount } from './offer-amount.ts'

export function cropStem(s: string) {
  const token = norm(s).replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/gu, ' ').trim()
  return token.length > 4 ? token.replace(/(?:а|ы|у|е|и|я|ю|ь)$/u, '') : token
}

export function anchorPosition(text: string, anchor: string) {
  // Anchors contain only letters, digits and spaces from cropStem.
  const direct = text.search(new RegExp('(?<![\\p{L}\\p{N}])' + anchor.replaceAll(' ', '[^\\p{L}\\p{N}]+') + '(?:[ауыиеяюь]|ом|ем|ой)?(?![\\p{L}\\p{N}])', 'u'))
  if (direct >= 0) return direct
  // Some crop names change their stem in oblique cases. Resolve only
  // whole dictionary entries. Keep the original stem for historic item ids.
  const [entry] = cropMentions(anchor)
  if (entry?.word !== anchor) return -1
  return cropMentions(text).find(c => c.id === entry.id)?.start ?? -1
}

// An extractor may omit a lot. Other crops actually named by the seller
// still delimit the evidence, but must never create CRM rows by themselves.
export function sellerAnchors(lines: Line[], proposed: string[]) {
  const anchors = new Set(proposed)
  for (const line of lines) {
    if (line.speaker !== 'user' || line.source === 'local') continue
    for (const { word } of cropMentions(line.text)) {
      const stem = cropStem(word)
      if (!anchors.has(stem) && !proposed.some(anchor => anchorPosition(word, anchor) >= 0)) anchors.add(stem)
    }
  }
  return [...anchors]
}

// Avoid accepting another row's number merely because a long quote contains both.
export function localPart(text: string, own: string | undefined, anchors: string[]): string | null {
  if (!own || anchors.length < 2) return text
  const plain = norm(text)
  const located = anchors.map(a => ({ a, at: anchorPosition(plain, a) })).filter(x => x.at >= 0).sort((a, b) => a.at - b.at)
  const i = located.findIndex(x => x.a === own)
  if (i < 0 || located.some((x, j) => j !== i && x.at === located[i].at)) return null
  return plain.slice(located.length > 1 ? located[i].at : 0, located[i + 1]?.at)
}

// Distinguish an implicit continuation (undefined) from a conflicting
// reference (false). Multiple names in one sentence require the quoted
// words to fall wholly inside the corresponding name's segment.
export function lotReference(text: string, quote: string | undefined, own: string, anchors: string[]) {
  if (anchors.some(a => !a || !/^[\p{L}\p{N} ]+$/u.test(a))) return false
  const plain = norm(text)
  const found = anchors.filter(a => anchorPosition(plain, a) >= 0)
  if (!found.length) return undefined
  if (found.length === 1) return found[0] === own
  if (!quote) return false
  const part = localPart(text, own, anchors)
  return !!part && part.includes(norm(quote))
}

// A correction can come several turns after the last crop name. A list,
// a change of topic to a different lot or a local draft breaks the link.
export function currentLot(lines: Line[], at: number, own: string, anchors: string[]) {
  for (let i = at - 1; i >= 0; i--) {
    const line = lines[i]
    if (line.source === 'local' || /(?:друг|втор|следующ)\p{L}* парти|обе партии|все вместе|обеих|обоих|суммарно/iu.test(line.text)) return false
    const match = lotReference(line.text, undefined, own, anchors)
    if (match !== undefined) return match
    if (cropMentions(line.text).length) return false
  }
  return false
}

// Only a seller's own line can anchor a shorthand amount. Rebuild the
// evidence instead of trusting an amount or a unit supplied by a client.
export function verifiedOfferAmount(call: EvidenceText, ms: number, own: string, anchors: string[]) {
  const at = call.transcript.findIndex(l => l.speaker === 'user' && l.ms === ms)
  const l = call.transcript[at]
  if (!l || l.source === 'local' || !own || at < 1 || l.ms === call.metrics.transcriptTailMs ||
    recognitionConflicts(call).some(c => c.ms === ms) || compareReadings(call).some(d => d.ms === ms)) return
  const ref = lotReference(l.text, undefined, own, anchors)
  if (ref === false || ref === undefined && (cropMentions(l.text).length || !currentLot(call.transcript, at, own, anchors))) return
  const a = readOfferAmount(call, at)
  if (!a) return
  const end = a.related?.at(-1)?.ms ?? ms
  if (call.transcriptState?.gaps.some(g => g.speaker === 'assistant' && g.reason === 'interrupted' && g.ms >= ms && g.ms <= end)) return
  for (const later of call.transcript.slice(at + 1)) {
    if (later.speaker !== 'user' || later.source === 'local') continue
    if (cropMentions(later.text).length && lotReference(later.text, undefined, own, anchors) !== true) break
    if (asksBuyer(later.text) || /вместо|перепутал|ошибся|поправка|на самом деле/iu.test(later.text) ||
      tradeNumbers(later.text).some(n => n.role === 'price') || readOfferAmount(call, call.transcript.indexOf(later))) return
  }
  return a
}

// A multi-crop recap is useful only if all the quoted numbers line up.
// Do not carry a total across rows or give the last crop's tax to the rest.
export function listRecap(call: EvidenceText, index: number, proof: Fact, own: string, anchors: string[], id: string): Fact | null {
  const { transcript: lines } = call
  const source = lines[index], next = lines[index + 1], answer = lines[index + 2]
  if (next?.speaker !== 'assistant' || next.source === 'local' || source.ms === call.metrics.transcriptTailMs ||
    source.text.includes('?') || compareReadings(call).some(d => d.ms === source.ms) ||
    recognitionConflicts(call).some(c => c.ms === source.ms)) return null
  const spans = call.metrics.transcriptSpans
  const end = Array.isArray(spans) ? spans.find(s => s.speaker === 'assistant' && s.ms === next.ms)?.endMs : undefined
  if (!Number.isFinite(end) || answer && answer.ms + 300 < end ||
    answer?.speaker === 'user' && /^(?:нет|не |ошиб|неверно|стоп|поправ|неправильно)/u.test(norm(answer.text)) ||
    call.transcriptState?.gaps.some(g => !g.reviewed && g.ms < end && g.endMs > next.ms &&
      (g.speaker === 'assistant' || g.proposal))) return null
  const spoken = norm(next.text).split(/(?<=[.!?;])\s+/u)[0]
  if (/[?]|возможно|наверно|не уверен|примерн|или |либо |если |вместо|с доставк/u.test(spoken)) return null
  const names = cropMentions(spoken).map(c => cropStem(c.word))
  if (names.length < 2 || !names.includes(own) || !names.every(n => anchors.includes(n))) return null
  const related = [{ ms: source.ms, quote: source.text }]
  if (id === 'vat') {
    const shared = commonTax(source.text)
    const prompt = lines[index - 1]
    if (!shared || proof.value !== shared || proof.quote !== shared || vat(shared) == null ||
      prompt?.speaker !== 'assistant' || prompt.source === 'local' || !/тонну/iu.test(answerPrompt(prompt.text))) return null
    const asked = answerPrompt(prompt.text)
    const origin = norm(source.text).split(norm(shared))[0]
    if (/(?:^|[\s,])(?:не|нет|только|кроме|плюс|раньше|было|предлагали|доставка|доставкой)(?=[\s,]|$)/u.test(origin)) return null
    const clauses = (text: string) => text.split(/,\s+|\s+и\s+/u).filter(s => tradeNumbers(s).length)
    const first = clauses(origin), second = clauses(spoken)
    if (first.length !== names.length || second.length !== names.length ||
      cropMentions(origin).length !== names.length || spoken.match(/ндс/gu)?.length !== names.length) return null
    for (const [i, name] of names.entries()) {
      const a = first[i], b = second[i]
      const matches = (s: string) => cropMentions(s).length === 1 && anchorPosition(s, name) >= 0
      const amounts = tradeNumbers(a), echo = tradeNumbers(b)
      if (!matches(a) || !matches(b) || vat(b) !== vat(shared) || amounts.length !== 1 || echo.length !== 1 ||
        echo[0].currency !== 'RUB' || echo[0].unit === 'incompatible' || echo[0].basis === 'kg' ||
        amounts[0].value !== echo[0].value || !statedRate('price', amounts[0].value, a, a, asked)) return null
    }
    related.unshift({ ms: prompt.ms, quote: asked })
  } else if (id === 'volume') {
    // The total supplies the unit for the following enumerated weights.
    // The seller must also have named this crop, number AND unit directly.
    const parts = source.text.split(/[,;]\s+|\s+и\s+/iu)
    const [sum, list, ...rest] = spoken.split(':')
    if (!list || rest.length || !/всего|в сумме|суммарно/u.test(sum) || !parts.includes(proof.quote!)) return null
    const weights = list.split(/[,;]\s+|\s+и\s+/u)
    const total = tradeNumbers(sum)
    if (parts.length !== names.length || weights.length !== names.length || total.length !== 1 || total[0].unit !== 't') return null
    let combined = 0
    for (const [i, name] of names.entries()) {
      const a = parts[i], b = weights[i]
      const actual = tradeNumbers(a), echo = tradeNumbers(b)
      if (actual.length !== 1 || echo.length !== 1 || actual[0].value !== echo[0].value || echo[0].value <= 0 ||
        !['missing', 't'].includes(echo[0].unit) || cropMentions(b).length !== 1 || anchorPosition(b, name) < 0 ||
        cropMentions(a).some(c => cropStem(c.word) !== name) ||
        !/^\d+(?:[.,]\d+)? (?:тонн?[аы]? )?\p{L}+[.! ]*$/u.test(numericText(b)) ||
        !/^\d+(?:[.,]\d+)? тонн?[аы]? \p{L}+[.! ]*$/u.test(numericText(a))) return null
      if (name === own && (a !== proof.quote || actual[0].unit !== 't' || actual[0].value !== proof.value ||
        cropMentions(a).length !== 1 || anchorPosition(norm(a), name) < 0)) return null
      combined += echo[0].value
    }
    if (combined !== total[0].value) return null
  } else return null
  return { ...proof, related, readbackMs: next.ms }
}

// The seller may repeat a rate after the line was misheard. A declaration
// followed by an explicit "correct" can verify both the original amount
// and its VAT, but only if the intervening repeat is the same digits.
// Punctuation in the repeat is not an independent source of a price.
export function acceptedRate(lines: Line[], at: number, asked: string, own: string | undefined, field: Field, proof: Fact) {
  const [sale, prompt, repeat, recap, answer] = lines.slice(at, at + 5)
  if (!own || !['price', 'vat'].includes(field.id) || sale.text !== proof.quote ||
    prompt?.speaker !== 'assistant' || repeat?.speaker !== 'user' || recap?.speaker !== 'assistant' ||
    answer?.speaker !== 'user' || [prompt, repeat, recap, answer].some(l => l.source === 'local') ||
    !/^(?:все верно|все правильно|подтверждаю|так и есть|совершенно верно)[.! ]*$/u.test(norm(answer.text)) ||
    !/тонну/u.test(norm(prompt.text)) || !/сумм|рубл|цен[ау]/u.test(norm(prompt.text)) ||
    /или |либо |достав|ндс|вместо/u.test(norm(prompt.text)) || tradeNumbers(prompt.text).length ||
    cropMentions(prompt.text).some(c => cropStem(c.word) !== own) ||
    cropMentions(recap.text).length !== 1 || cropStem(cropMentions(recap.text)[0].word) !== own) return
  const original = tradeNumbers(sale.text), spoken = tradeNumbers(recap.text)
  const n = original[0]
  if (original.length !== 1 || n.currency !== 'RUB' || spoken.length !== 1 || spoken[0].unit !== 'RUB/t' ||
    !Number.isSafeInteger(n.value) || n.value !== spoken[0].value ||
    !statedRate('price', n.value, sale.text, sale.text, asked) ||
    !statedRate('price', n.value, recap.text, recap.text, '') ||
    vat(sale.text) !== vat(recap.text) || !sameCondition(field, sale.text, asked) ||
    !sameCondition(field, recap.text, '') ||
    (field.id === 'price' ? n.value !== proof.value : vat(sale.text) == null || vat(String(proof.value)) !== vat(sale.text))) return
  const digits = repeat.text.trim()
  if (!/^(?:\d+|\d{1,3},?\s+\d{3})[.!]?$/u.test(digits) || digits.replace(/\D/gu, '') !== String(n.value)) return
  return { ms: repeat.ms, quote: repeat.text }
}

// A revised quote may come in response to a different question. Trace
// the unit back to the original price discussion for THIS crop. The
// buyer's recap can corroborate an amount, never supply or rescale it.
export function revisedRate(call: EvidenceText, at: number, own: string | undefined, anchors: string[], proof: Fact): Fact | undefined {
  const lines = call.transcript
  const [sale, echo, yes] = lines.slice(at, at + 3)
  if (!own || typeof proof.value !== 'number' || sale.text !== proof.quote ||
    !/(?:подожди|погодите|исправ|поправ|точнее|вернее|ошиб|вместо|поменя|давайте (?:будет|лучше)|^(?:а )?нет[, ])/iu.test(sale.text) ||
    echo?.speaker !== 'assistant' || yes?.speaker !== 'user' || echo.source === 'local' || yes.source === 'local' ||
    !/^(?:да|верно|правильно|точно|все верно|так и есть)[.! ]*$/u.test(norm(yes.text)) ||
    /[?]|ндс|если|возможно|наверно|примерно|или |либо |достав|за партию/iu.test(echo.text)) return
  const named = cropMentions(echo.text)
  if (named.length !== 1 || cropStem(named[0].word) !== own) return
  const price = tradeNumbers(sale.text), read = tradeNumbers(echo.text)
  if (price.length !== 1 || price[0].currency !== 'RUB' || price[0].value !== proof.value || price[0].superseded ||
    read.length !== 1 || read[0].value !== proof.value || read[0].unit !== 'RUB/t' || read[0].superseded ||
    !statedRate('price', proof.value, echo.text, echo.text, '')) return
  const spans = call.metrics.transcriptSpans
  const end = Array.isArray(spans) ? spans.find(s => s.speaker === 'assistant' && s.ms === echo.ms)?.endMs : undefined
  const state = call.transcriptState
  if (!Number.isFinite(end) || end > yes.ms || echo.ms <= sale.ms || state?.unplaced?.length ||
    state?.gaps.some(g => !g.reviewed && g.ms < yes.ms && g.endMs > sale.ms &&
      !(g.speaker === 'user' && g.reason === 'audio_uncommitted' && !g.proposal &&
        g.ms >= echo.ms - 300 && g.endMs <= end && state.secondStatus === 'processed' &&
        !state.secondPass?.some(s => s.ms < g.endMs && s.endMs > g.ms)))) return
  const context = rateContext(lines, at, own, anchors, proof.value)
  if (!context || context.old === sale) return
  const { ask, question, old } = context
  return { ...proof, readbackMs: echo.ms, confirmedMs: yes.ms, related: [{ ms: ask.ms, quote: question }, { ms: old.ms, quote: old.text }] }
}

function rateContext(lines: Line[], at: number, own: string, anchors: string[], value: number) {
  const sale = lines[at]
  const filler = (l: Line) => l?.speaker === 'user' && !l.source &&
    /^(?:(?:ну|пусть|будет|давайте|тогда|там|это|так|вот|у нас)[, .!]+)*$/u.test(norm(l.text) + ' ')
  const promptAt = (index: number) => index - (filler(lines[index - 1]) ? 2 : 1)
  const revised = /(?:подождите|погодите|исправляю|поправка|точнее|вернее|давайте (?:будет|лучше))(?!\p{L})/iu.test(sale.text)
  let first = at
  if (!filler(lines[at - 1]) && revised) {
    for (let i = at - 1; i >= Math.max(0, at - 8); i--) {
      const l = lines[i]
      if (l.source === 'local' || sale.ms - l.ms > 35000 || lotReference(l.text, undefined, own, anchors) === false ||
        cropMentions(l.text).some(c => cropStem(c.word) !== own) ||
        /партия|партию|суммарно|достав|предлагали|другой|за (?:кг|все)|порог|вместе|отдельно|за рейс|доплат|скидк/iu.test(l.text)) return
      const ns = tradeNumbers(l.text).filter(n => n.role !== 'percent')
      if (!ns.length) continue
      if (l.speaker !== 'user' || ns.length !== 1 || ns[0].currency !== 'RUB' || ns[0].value === value) return
      first = i
      break
    }
    if (first === at) return
  }
  const ask = lines[promptAt(first)]
  if (ask?.speaker !== 'assistant' || ask.source === 'local' || lotReference(ask.text, undefined, own, anchors) === false ||
    first === at && promptAt(first) === at - 1 || sale.ms - ask.ms > 45000) return
  const question = answerPrompt(ask.text)
  const old = lines[first]
  if (!statedRate('price', value, sale.text, sale.text, question) ||
    !statedRate('price', tradeNumbers(old.text)[0].value, old.text, old.text, question)) return
  return { ask, old, question }
}

// A short answer split by endpointing or an interruption that changes
// the previous amount. Only reuse the unit from the original question.
export function inheritedRate(call: EvidenceText, at: number, own: string | undefined, anchors: string[], proof: Fact): Fact | undefined {
  const sale = call.transcript[at]
  if (!own || proof.quote !== sale.text || typeof proof.value !== 'number' || sale.source === 'local') return
  const price = tradeNumbers(sale.text)
  if (price.length !== 1 || price[0].currency !== 'RUB' || price[0].value !== proof.value || price[0].superseded) return
  const replay = call.transcriptState?.focusedPass?.filter(l => l.ms === sale.ms && l.text)
  if (!replay?.length || !replay.every(l => {
    const numbers = tradeNumbers(l.text)
    return numbers.length === 1 && numbers[0].value === proof.value && numbers[0].currency === 'RUB' && !numbers[0].superseded
  })) return
  const context = rateContext(call.transcript, at, own, anchors, proof.value)
  if (context) return { ...proof, related: [{ ms: context.ask.ms, quote: context.question }] }
}
