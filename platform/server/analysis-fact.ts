import { isDeepStrictEqual } from 'node:util'
import { gapPrice } from './gap-price.ts'
import { sharedWeight } from './shared-weight.ts'
import { listWeight } from './weight-list.ts'
import { measuredAnswer, restatedPrice, restatedTax, statedGrade } from './audio-fact.ts'
import { repeatedWeight } from './seller-weight.ts'
import { sellerCorrection } from './seller-correction.ts'
// Verify one proposed CRM field against the actual dialogue, in order of evidential strength.
import { provisionalFact, recognitionConflicts, type Config, type Fact, type Field } from '../shared.ts'
import {
  affirmative,
  compatible,
  hasUnits,
  hasWord,
  protectedKind,
  quoted,
  same,
  speaks,
  taxReply,
  type EvidenceText,
  vat,
  visibleTools
} from './analysis-field.ts'
import { appointment, compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import {
  acceptedRate,
  anchorPosition,
  cropStem,
  currentLot,
  inheritedRate,
  listRecap,
  localPart,
  lotReference,
  revisedRate
} from './analysis-lot.ts'
import {
  answerPrompt,
  appliesToQuote,
  asksBuyer,
  commercialField,
  commonTax,
  exchange,
  loadingRequest,
  possibleQuantity,
  procurement,
  repeatedStatement,
  requestsBuyerLoading,
  sameCondition,
  statedRate,
  tonneAnswer
} from './commercial.ts'
import { cropMentions } from './conversation-patterns.ts'
import { readOfferAmount } from './offer-amount.ts'
import { priceWithCurrency } from './offer-restatement.ts'
import { statedTax, taxRecap } from './seller-tax.ts'
import { splitRate } from './split-rate.ts'

function toolSource(config: Config, call: EvidenceText, field: Field, fact: Fact, anchor?: string): Fact | null {
  if (protectedKind(field) || procurement(config) && commercialField(field.id) || fact.quote || fact.ms != null || fact.confirmedMs != null) return null
  const actions = visibleTools(config, call).filter(t => t.id === fact.toolCallId)
  if (actions.length !== 1) return null
  const action = actions[0]
  const rows = action.result.filter(row => !anchor || Object.values(row).some(v => typeof v === 'string' && anchorPosition(norm(v), anchor) >= 0))
  const candidates = rows.flatMap(row => Object.entries(row)
    .filter(([k]) => same(k, field.id) || same(k, field.label)).map(([, v]) => v))
  return candidates.length && candidates.every(value => value === fact.value) ? { value: fact.value, toolCallId: action.id } : null
}

export function verifiedFact(config: Config, call: EvidenceText, field: Field, fact: Fact, own?: string, anchors: string[] = []): Fact | null {
  if (provisionalFact(fact)) {
    if (!own || field.scope !== 'item' || field.id !== 'price' || !procurement(config) ||
        fact.value !== null || !fact.draftRubles || !compatible(field, fact.draftRubles)) return null
    const candidate = fact.audio?.method === 'gap' ? gapPrice(call, own, anchors) :
      splitRate(call, call.transcript.findIndex(l => l.speaker === 'user' && l.ms === fact.ms), own, anchors)
    return candidate && isDeepStrictEqual(fact, candidate) ? candidate : null
  }
  if (!compatible(field, fact.value)) return null
  if (fact.toolCallId) return toolSource(config, call, field, fact, own)
  if (own && field.id === 'volume' && field.scope === 'item' && procurement(config) && fact.confirmedMs == null) {
    const listed = listWeight(call, fact, own, anchors)
    if (listed) return listed
    const each = anchors.includes(own) && sharedWeight(call, anchors)
    if (each && each.value === fact.value && each.ms === fact.ms && each.quote === fact.quote) return each
  }
  const match = sourceContext(config, call, field, fact, own, anchors)
  if (!match) return null
  const { src, proof, prev, context, scoped, referenced, asked, loading, pickup, kind } = match
  if (field.type === 'date' || field.type === 'datetime') {
    if (!call.started || !norm(context).includes(norm(src.quote))) return null
    const when = appointment(src.quote, call.started, config.phone, field.id !== 'sale_date')
    if (!when?.explicitDay) return null
    if (field.type === 'date') return when.date === fact.value ? proof : null
    return when.explicitTime && Date.parse(when.utc) === Date.parse(String(fact.value)) ? proof : null
  }
  if (scoped && ['protein', 'moisture', 'gluten', 'volume', 'price', 'delivered_price'].includes(field.id) && typeof fact.value !== 'number') return null
  const sourcePart = referenced(src.quote).length ? localPart(src.quote, own, anchors) : src.quote
  if (!sourcePart) return null
  const numericExchange = scoped && typeof fact.value === 'number'
  if (scoped && /^(?:vat|delivered_vat|floor_vat)$/u.test(field.id) &&
      compareReadings(call).some(d => d.ms === src.line.ms && d.field === 'vat')) return null
  if (scoped && own && field.id === 'vat' && fact.confirmedMs == null && sourcePart === src.line.text.trim()) {
    const recap = taxRecap(call, src.index, own, anchors)
    if (recap && fact.value === recap.value && !hasLaterCorrection(match)) return recap
  }
  if (scoped && field.id === 'vat' && fact.value === taxReply(call, src.index) && sourcePart === src.line.text &&
    (fact.confirmedMs == null || fact.confirmedMs === src.line.ms)) {
    const sale = call.transcript[src.index - 2]
    if (sale?.speaker !== 'user' || sale.source === 'local' || !tradeNumbers(sale.text).some(n => n.role === 'price') ||
      cropMentions(sale.text).length > 1 || own && lotReference(sale.text, undefined, own, anchors) === false) return null
    return { ...proof, readbackMs: prev.ms, confirmedMs: src.line.ms, related: [{ ms: sale.ms, quote: sale.text }] }
  }
  if (loading) {
    if (!asked || sourcePart !== src.line.text.trim() || !requestsBuyerLoading(asked, sourcePart, call.transcript[src.index + 1]?.text ?? '')) return null
  } else if (scoped && field.id === 'vat' && commonTax(src.line.text)) {
    if (fact.value !== commonTax(src.line.text) || fact.confirmedMs != null || !own) return null
  } else if (!numericExchange && (!speaks(field, fact.value, sourcePart) || !speaks(field, fact.value, context))) return null
  if (scoped && ['buyer_quote_request', 'other_bid', 'bid_gap', 'negotiation_floor', 'wheat_class'].includes(field.id)
    && !appliesToQuote(field, context, asked ?? '')) return null
  if (scoped && field.id === 'buyer_quote_request' && !asksBuyer(src.quote)) return null
  const critical = loading || field.type === 'number' || !!kind ||
    (scoped && field.id === 'wheat_class') || typeof fact.value === 'string' && /\d/u.test(numericText(fact.value))
  if (pickup) {
    const address = verifyPickup(match)
    if (address) return address
  }
  if (!critical) return proof
  if (recognitionConflicts(call).some(c => c.ms === src.line.ms)) return null
  if (['volume', 'price'].includes(field.id) && (typeof fact.value !== 'number' || fact.value <= 0)) return null
  if (hasLaterCorrection(match)) return null
  if (own && field.scope === 'item' && (field.id === 'volume' || field.id === 'price') && fact.confirmedMs == null) {
    const correction = sellerCorrection(call, src.index, field.id, proof, own, anchors)
    if (correction) return correction
  }
  if (scoped && own && fact.confirmedMs == null && (
    field.id === 'vat' && commonTax(src.line.text) || field.id === 'volume' && cropMentions(call.transcript[src.index + 1]?.text ?? '').length > 1)) {
    return listRecap(call, src.index, proof, own, anchors, field.id)
  }
  const exchangeContext = { ...match, numericExchange, sourcePart }
  // Prefer an explicit confirmation. A paraphrase may corroborate a
  // supplier statement, but must never add a confirmation timestamp.
  return confirmedTax(match)
    ?? (scoped && own && field.id === 'vat' && fact.confirmedMs == null
      ? restatedTax(call, src.index, proof, own, anchors) : undefined)
    ?? confirmedReadback(exchangeContext)
    ?? repeatedFact(exchangeContext)
    ?? (scoped && own && field.id === 'vat' && fact.confirmedMs == null
      ? statedTax(call, src.index, field, proof, own, anchors) : undefined)
    ?? (scoped && own && field.id === 'volume' && fact.confirmedMs == null
      ? repeatedWeight(call, src.index, proof, own, anchors) : undefined)
    ?? (scoped && own && field.id === 'wheat_class' && fact.confirmedMs == null
      ? statedGrade(call, src.index, proof, own, anchors) : undefined)
    ?? (scoped && own && fact.confirmedMs == null && ['volume', 'protein', 'moisture', 'gluten'].includes(field.id)
      ? measuredAnswer(call, src.index, field.id, proof, own, anchors) : undefined)
    ?? statedPrice(exchangeContext)
}

function sourceContext(config: Config, call: EvidenceText, field: Field, fact: Fact, own: string | undefined, anchors: string[]) {
  let src = quoted(call, fact)
  // The crop name can occur twice in the same sentence. In that case
  // retain the full original sentence, never guess which occurrence.
  if (!src && field.id === 'culture' && fact.ms != null && fact.quote && !fact.toolCallId) {
    const matching = call.transcript.filter(l => l.speaker === 'user' && l.ms === fact.ms && l.text.includes(fact.quote!))
    if (matching.length === 1 && matching[0].text.split(fact.quote).length > 2 && hasWord(fact.quote, String(fact.value)))
      src = quoted(call, { ...fact, quote: matching[0].text })
  }
  if (!src) return null
  if (src.line.source === 'local') return null
  const proof: Fact = { value: fact.value, quote: src.quote, ms: src.line.ms }
  const prev = call.transcript[src.index - 1]
  const bound = localPart(src.line.text, own, anchors)
  const referenced = (s: string) => anchors.filter(a => anchorPosition(norm(s), a) >= 0)
  const detailed = procurement(config)
  const scoped = detailed && commercialField(field.id)
  const loading = detailed && field.id === 'shipping' && field.type === 'text' && fact.value === loadingRequest
  const rate = field.scope === 'item' && ['price', 'delivered_price'].includes(field.id) &&
    config.fields.some(f => f.id === 'culture' && f.scope === 'item')
  const pickup = detailed && field.scope === 'item' && field.id === 'pickup_point'
  const follow = rate || loading || pickup || scoped && ['protein', 'moisture', 'gluten', 'volume', 'vat', 'delivered_vat', 'floor_vat'].includes(field.id)
  const continuing = follow && own && !bound && !referenced(src.line.text).length && !cropMentions(src.line.text).length &&
    currentLot(call.transcript, src.index, own, anchors)
  const asked = prev?.speaker === 'assistant' && prev.source !== 'local' ?
    localPart(prev.text, own, anchors) ?? (continuing && !referenced(prev.text).length ? prev.text : null) : null
  const context = bound ?? (continuing ? src.line.text : null) ?? (asked && referenced(prev.text).length === 1
    && !referenced(src.line.text).length ? src.line.text : null)
  if (!context) return null
  return {
    call, field, fact, own, anchors, src, proof, prev, referenced,
    detailed, scoped, loading, rate, pickup, follow, asked, context,
    kind: protectedKind(field)
  }
}

type SourceContext = NonNullable<ReturnType<typeof sourceContext>>
type ExchangeContext = SourceContext & { numericExchange: boolean, sourcePart: string }

function verifyPickup(match: SourceContext): Fact | undefined {
  const { call, fact, asked, src, proof, prev } = match
  if (asked && /откуда|забир|отгруз|самовывоз/u.test(norm(answerPrompt(asked)))) {
    const after = call.transcript[src.index + 1]
    const place = norm(String(fact.value)).match(/\p{L}{4,}/gu) ?? []
    // The address is always the supplier's quote. The paraphrase can
    // corroborate it across changes of grammatical case, never extend it.
    if (after?.speaker === 'assistant' && after.source !== 'local' && !after.text.includes('?') &&
      !/не |друг|вместо/u.test(norm(after.text)) && /отгруз|забир|склад|самовывоз/u.test(norm(after.text)) &&
      !cropMentions(after.text).length && place.length >= 2 && place.every(word =>
        norm(after.text).includes(word.replace(/(?:ого|ому|ой|ая|ый|ий|ом|а|е|и|ы|у)$/u, ''))) &&
      !call.transcriptState?.gaps.some(g => g.speaker === 'assistant' && g.reason === 'interrupted' && g.ms >= after.ms && g.ms < (call.transcript[src.index + 2]?.ms ?? Infinity)))
      return { ...proof, readbackMs: after.ms, related: [{ ms: prev.ms, quote: answerPrompt(prev.text) }] }
  }
}

function hasLaterCorrection(match: SourceContext): boolean {
  const { call, field, fact, own, anchors, src, referenced, follow, scoped, loading, rate, kind } = match
  // A correction invalidates the earlier figure even if the earlier readback
  // was accepted. Do not invalidate the other item or its unchanged fields.
  for (let i = src.index + 1; i < call.transcript.length; i++) {
    const later = call.transcript[i]
    if (later.speaker !== 'user') continue
    const question = call.transcript[i - 1]
    // A reply can omit the crop when the preceding question explicitly
    // named just that one. Apply the same rule to corrections and evidence.
    const part = localPart(later.text, own, anchors) ?? (follow && own && !referenced(later.text).length &&
      currentLot(call.transcript, i, own, anchors) ? later.text : null) ?? (question?.speaker === 'assistant' &&
        referenced(question.text).length === 1 && localPart(question.text, own, anchors) &&
        !referenced(later.text).length ? later.text : null)
    if (!part) continue
    const prompt = question?.speaker === 'assistant' ? answerPrompt(question.text) : ''
    if (scoped && !sameCondition(field, part, prompt)) continue
    const text = norm(part)
    const corrected = /неверно|исправ|ошиб|поправ|на самом деле|не так|перепутал|вместо|не \d|(?:^| )а[ ,]+нет(?!\p{L})|забыл|точнее|вернее/u.test(numericText(text))
    if (loading && (corrected || /погруз|загруз|грузить|грузите|сами |передумал/u.test(text))) return true
    const numbers = tradeNumbers(text)
    const quantity = scoped && possibleQuantity(text, prompt)
    const tax = /ндс/u.test(text)
    const price = !quantity && !(tax && !corrected && numbers.every(n => n.role === 'percent')) &&
      (/цен[аеыу]|руб|₽/u.test(text) || numbers.some(n => n.role === 'price') ||
        rate && numbers.length === 1 && numbers[0].role === 'other' && /цен[аеыу]|за тонну|руб|₽/iu.test(prompt))
    const volume = quantity || /объем/u.test(text) || numbers.some(n => n.role === 'volume')
    const quality = scoped && ['protein', 'gluten', 'moisture', 'wheat_class'].includes(field.id)
    const relevant = kind === 'price' ? price : kind === 'volume' ? volume : kind === 'vat' ? tax : quality
    if (scoped && field.id === 'price' && asksBuyer(text)) return true
    if (scoped && field.id === 'wheat_class' && !affirmative(later) && /класс/u.test(text + ' ' + norm(prompt)) &&
      !speaks(field, fact.value, part)) return true
    if (relevant && (corrected || (kind === 'vat' ? vat(text) !== undefined : /\d/u.test(numericText(text)))) &&
      !speaks(field, fact.value, part)) return true
    if (corrected && !price && !volume && !tax && !speaks(field, fact.value, part)) return true
  }
  return false
}

function confirmedTax(match: SourceContext): Fact | undefined {
  const { call, field, fact, asked, src, proof, prev, context, scoped, kind } = match
  // A closed VAT question can itself be the check when the supplier
  // explicitly confirms AND states the same tax treatment in the answer.
  // A percentage, a bare yes or a multiple-choice question cannot do this.
  if (scoped && kind === 'vat' && field.id === 'vat' && asked && prev?.speaker === 'assistant' &&
    (fact.confirmedMs == null || fact.confirmedMs === src.line.ms) && affirmative(src.line) &&
    /ндс/iu.test(asked) && /\?\s*$/u.test(asked) && !/(?:или|либо|какой|сколько|не включ)/iu.test(asked) &&
    vat(asked.replaceAll('?', '')) === vat(context) && sameCondition(field, context, asked) &&
    !tradeNumbers(asked).length && tradeNumbers(context).every((n, i) => i === 0 && n.role === 'percent')) {
    const spans = call.metrics.transcriptSpans
    const end = Array.isArray(spans) ? spans.find(s => s?.speaker === 'assistant' && s.ms === prev.ms)?.endMs : undefined
    if ((!Number.isFinite(end) || end <= src.line.ms) && !call.transcriptState?.gaps.some(g =>
      !g.reviewed && g.ms < src.line.ms && g.endMs > prev.ms && !(g.speaker === 'user' && g.reason === 'audio_uncommitted' &&
        g.acoustic === 'quiet' && !g.proposal && g.ms >= prev.ms && g.ms < end && g.endMs <= end + 300 && g.endMs <= src.line.ms)))
      return { ...proof, readbackMs: prev.ms, confirmedMs: src.line.ms }
  }
}

function confirmedReadback(match: ExchangeContext): Fact | undefined {
  const {
    call, field, fact, own, anchors, src, proof, prev, referenced,
    scoped, loading, follow, asked, context, kind, numericExchange, sourcePart
  } = match
  // A readback is not a source on its own. It must follow the supplier's words and be accepted.
  for (let i = src.index + 1; i < call.transcript.length; i++) {
    const yes = call.transcript[i]
    if (yes.speaker !== 'user') continue
    if (fact.confirmedMs != null && fact.confirmedMs !== yes.ms) continue
    const readback = call.transcript[i - 1]
    if (readback?.speaker !== 'assistant' || readback.source === 'local' || yes.source === 'local' || !affirmative(yes)) continue
    const timing = readbackTiming(match, i)
    if (!timing) continue
    const { rateRepeat, cleanExchange } = timing
    const spoken = localPart(readback.text, own, anchors) ?? ((scoped || loading) && follow && own &&
      (i === src.index + 2 || i === src.index + 4) && !referenced(readback.text).length && !cropMentions(readback.text).length &&
      currentLot(call.transcript, i - 1, own, anchors) ? readback.text : null)
    if (!spoken) continue
    if (rateRepeat && cleanExchange) return { ...proof, readbackMs: readback.ms, confirmedMs: yes.ms, related: [rateRepeat] }
    if (scoped || loading) {
      // A yes to a new question is not confirmation of the preceding
      // statement. A brief "верно?" still refers to that statement.
      const lastQuestion = answerPrompt(spoken)
      if (lastQuestion !== spoken.trim() &&
        !/^(?:все |всё |это |я )?(?:верно|правильно|так|все так|всё так|подтверждаете|правильно понял[а]?)\s*\?$/iu.test(lastQuestion) &&
        (numericExchange && !tradeNumbers(lastQuestion).some(n => n.value === fact.value) ||
          kind === 'vat' && !/ндс/iu.test(lastQuestion))) continue
      if (!/(?:верно|правильно|подтвержда|все так|готовы отдать|так и есть|согласны)|\?\s*$/u.test(norm(spoken)) ||
        /(?:\sили\s|\sлибо\s|сколько|какая|какой|куда|когда|откуда)/u.test(norm(spoken)) ||
        !/^(?:да|ага|верно|точно|подтверждаю|правильно|все (?:так|верно|правильно)|так и есть|именно|совершенно верно)(?:[,.! ]+(?:да|верно|правильно|все верно|(?:с|без) ндс))*[,.! ]*$/u.test(norm(yes.text))) continue
      if (loading) {
        if (i !== src.index + 2 || !asked || !requestsBuyerLoading(asked, sourcePart, spoken)) continue
        return { ...proof, related: [{ ms: prev.ms, quote: prev.text }], readbackMs: readback.ms, confirmedMs: yes.ms }
      }
      const taxRead = vat(spoken.replaceAll('?', ''))
      if (vat(yes.text) !== undefined && taxRead !== undefined && vat(yes.text) !== taxRead) continue
      const prior = call.transcript.slice(Math.max(0, src.index - 4), Math.max(0, src.index - 1)).reverse()
      const otherLot = prior.findIndex(l => referenced(l.text).some(a => a !== own))
      const adjacent = otherLot < 0 ? prior : prior.slice(0, otherLot)
      if (adjacent[0] && call.transcriptState?.gaps.some(g => !g.reviewed && g.ms < src.line.ms && g.endMs > adjacent[0].ms)) adjacent.length = 0
      const unit = i === src.index + 4 ? call.transcript[i - 2] : undefined
      const unitQuestion = unit && call.transcript[i - 3]
      const unitResponse = unit?.speaker === 'user' && unit.source !== 'local' && unitQuestion?.speaker === 'assistant' &&
        unitQuestion.source !== 'local' && (
          field.id === 'volume' ? tonneAnswer(unit.text) && /чего|единиц|в чем|тонн/iu.test(unitQuestion.text) &&
            tradeNumbers(unitQuestion.text).every(n => n.value === fact.value) :
            /^процент(?:ов|а|ы)?[.! ]*$/u.test(norm(unit.text)) && /единиц|процент/u.test(norm(unitQuestion.text))
        ) ? unit : undefined
      const next = exchange({
        id: field.id, value: fact.value, source: context, quote: sourcePart, asked: asked ?? '',
        readback: spoken, direct: i === src.index + 2, nearby: adjacent.map(l => l.text), unitAnswer: unitResponse?.text,
        previousBid: adjacent[0]?.speaker === 'user' ? adjacent[0].text : undefined,
        previousQuestion: adjacent[1]?.speaker === 'assistant' ? adjacent[1].text : undefined
      })
      if (!next) continue
      if (!numericExchange && !speaks(field, fact.value, spoken, true)) continue
      const linked = next === 'spread' ? adjacent[0] : unitResponse
      if (linked) proof.related = [{ ms: linked.ms, quote: linked.text }]
    } else if (!speaks(field, fact.value, spoken, true) || !hasUnits(field, fact.value, context, spoken, asked)) continue
    return { ...proof, readbackMs: readback.ms, confirmedMs: yes.ms }
  }
}

function readbackTiming(match: ExchangeContext, i: number) {
  const { call, field, src, scoped, asked, own, proof } = match
  const yes = call.transcript[i], readback = call.transcript[i - 1]
  // Input timestamps include 300 ms of VAD pre-roll. Do not treat
  // simultaneous speech as agreement with an unfinished question.
  const spans = call.metrics.transcriptSpans
  const end = Array.isArray(spans) ? spans.find(s => s?.speaker === 'assistant' && s.ms === readback.ms)?.endMs : undefined
  const inserted = call.transcriptState?.gaps.some(g => g.reviewed && !g.background && g.speaker === 'user' && g.ms === yes.ms)
  const answerAt = yes.ms + (inserted ? 0 : 300)
  if (Number.isFinite(end) && end > answerAt) return
  // An echo wholly attributable to playback before the recognized
  // answer does not contradict a directly repeated quality measurement.
  // Any actual proposal, interruption or unplaced speech still blocks it.
  const directQuality = scoped && ['protein', 'gluten', 'moisture'].includes(field.id) && i === src.index + 2
  const rateRepeat = scoped && i === src.index + 4 && acceptedRate(call.transcript, src.index, asked ?? '', own, field, proof)
  // The local pass must have finished without proposing speech. Ignore
  // only a quiet interval or a short detector trigger during playback.
  // Unknown speech *between* turns and any actual interruption still veto.
  const decoded = call.transcriptState?.local === 'processed' && call.transcriptState.secondStatus === 'processed'
  const cleanExchange = decoded && (directQuality || rateRepeat) && Number.isFinite(end) && end <= yes.ms &&
    !call.transcriptState?.unplaced?.length &&
    !compareReadings(call).some(d => d.ms >= src.line.ms && d.ms <= yes.ms) &&
    !recognitionConflicts(call).some(d => d.ms >= src.line.ms && d.ms <= yes.ms)
  if (call.transcriptState?.gaps.some(g => !g.reviewed && g.ms <= answerAt && g.endMs >= src.line.ms &&
    !(directQuality && g.reason === 'audio_uncommitted' && g.speaker === 'user' && g.acoustic === 'possible_echo' &&
      !g.proposal && g.ms >= readback.ms && g.ms < end && g.endMs <= yes.ms) &&
    !(cleanExchange && !g.proposal && g.speaker === 'user' && g.endMs <= yes.ms && g.endMs - g.ms <= 1000 &&
      !call.transcriptState?.secondPass?.some(segment => segment.ms < g.endMs && segment.endMs > g.ms) &&
      (g.reason === 'empty_transcript' || g.reason === 'audio_uncommitted') &&
      (g.acoustic === 'quiet' || g.ms >= readback.ms - 300 && g.endMs > readback.ms && g.endMs <= end)))) return
  if (call.transcriptState?.gaps.some(g => g.speaker === 'assistant' && g.reason === 'interrupted' && g.ms >= readback.ms && g.ms <= answerAt)) return
  return { rateRepeat, cleanExchange }
}

function repeatedFact(match: ExchangeContext): Fact | undefined {
  const { call, field, fact, own, anchors, src, proof, prev, scoped, asked, context, sourcePart } = match
  // The prompt, answer and *spoken* recap can agree even when the
  // manager immediately moves on. In that case the source is the seller.
  // Never invent an affirmative reply or accept an ASR draft on its own.
  if (scoped && fact.confirmedMs == null && ['protein', 'gluten', 'moisture', 'volume', 'vat'].includes(field.id) &&
    src.line.ms !== call.metrics.transcriptTailMs && !src.line.text.includes('?') &&
    !compareReadings(call).some(d => d.ms === src.line.ms)) {
    const next = call.transcript[src.index + 1], reaction = call.transcript[src.index + 2]
    const spans = call.metrics.transcriptSpans
    const end = Array.isArray(spans) ? spans.find(s => s.speaker === 'assistant' && s.ms === next?.ms)?.endMs : undefined
    if (next?.speaker === 'assistant' && next.source !== 'local' && Number.isFinite(end) && next.ms > src.line.ms &&
      !(reaction && reaction.ms + 300 < end) &&
      !call.transcriptState?.gaps.some(g => !g.reviewed && g.ms < end && g.endMs > next.ms &&
        (g.speaker === 'assistant' || !!g.proposal)) &&
      !(reaction?.speaker === 'user' && /^(?:не так|нет|неверно|неправильно|ошиб|не |поправ|стоп|погод|я не)/u.test(norm(reaction.text))) &&
      (own == null || lotReference(next.text, undefined, own, anchors) !== false) &&
      !cropMentions(next.text).some(c => own && cropStem(c.word) !== own)) {
      const recap = next.text.split(/(?<=[.!?;])\s+/u).filter(p => !p.includes('?'))
      const matches = recap.filter(s => {
        if (field.id === 'vat') {
          // Only the seller supplies the percentage. A paraphrase may
          // independently establish the inclusion mode, never the rate.
          const label = vat(String(fact.value))
          const spokenRates = tradeNumbers(s).filter(n => n.role === 'percent')
          const rates = tradeNumbers(String(fact.value)).filter(n => n.role === 'percent')
          return label != null && vat(s) === label && /ндс/iu.test(s) && /ндс/iu.test(sourcePart) &&
            /ндс/iu.test(answerPrompt(asked ?? '')) && sameCondition(field, context, asked ?? '') &&
            !/или |если |возможно|наверно|не уверен/iu.test(s) &&
            (!spokenRates.length || spokenRates.length === 1 && rates.length === 1 && rates[0].value === spokenRates[0].value)
        }
        return typeof fact.value === 'number' && repeatedStatement(field.id, fact.value, context, sourcePart, asked ?? '', s)
      })
      if (matches.length === 1) {
        proof.readbackMs = next.ms
        if (asked && prev?.speaker === 'assistant') proof.related = [{ ms: prev.ms, quote: answerPrompt(prev.text) }]
        return proof
      }
    }
  }
}

function statedPrice(match: ExchangeContext): Fact | null {
  const { call, field, fact, own, anchors, src, proof, prev, referenced, detailed, rate, context, sourcePart } = match
  if (rate && typeof fact.value === 'number') {
    if (src.line.source !== 'reviewed' && src.line.ms === call.metrics.transcriptTailMs) return null
    if (compareReadings(call).some(d => d.field === 'price' && d.ms === src.line.ms)) return null
    // A common question can apply to two separately named lots in one
    // answer. Only borrow units from the last question, never a recap.
    const prompt = prev?.speaker === 'assistant' && prev.source !== 'local'
      ? prev.text.split(/(?<=[.!?])\s+/u).at(-1) ?? '' : ''
    const applicable = !own || !referenced(prompt).length || referenced(prompt).includes(own)
    const question = applicable ? prompt : ''
    const amount = field.id === 'price' && detailed && sourcePart === src.line.text ? readOfferAmount(call, src.index) : undefined
    if (amount?.basis === 'tonne' && fact.value === amount.rubles && sameCondition(field, context, question) && !asksBuyer(context)) {
      const { basis, rubles, ...link } = amount
      return { value: rubles, ...link }
    }
    if (statedRate(field.id, fact.value, context, sourcePart, question)) {
      if (question) proof.related = [{ ms: prev.ms, quote: question }]
      return proof
    }
    if (detailed && field.id === 'price' && (fact.confirmedMs == null || fact.confirmedMs === call.transcript[src.index + 2]?.ms)) {
      const revised = revisedRate(call, src.index, own, anchors, proof)
      if (revised) return revised
      if (fact.confirmedMs == null) return inheritedRate(call, src.index, own, anchors, proof)
        ?? (own ? priceWithCurrency(call, src.index, proof, own, anchors) ??
          restatedPrice(call, src.index, proof, own, anchors) : undefined) ?? null
    }
  }
  return null
}
