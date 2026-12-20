import { bindFields } from './schema-binding.ts'
import { callbackDateField, collectCallbackDate } from './custom-callback.ts'
// Verify whole conversations. Resolve cross-field conflicts before applying campaign rules.
import { type Call, type Config, type Field, type Item, type Result } from '../shared.ts'
import { decide, fallback, recipientRefusal, validStage, withConversationDecline } from './analysis-decision.ts'
import { verifiedFact } from './analysis-fact.ts'
import { blank, empty, missing, quoted, type Evidence, type Fields } from './analysis-field.ts'
import { appointment, norm, tradeNumbers } from './analysis-language.ts'
import { cropStem, currentLot, lotReference, sellerAnchors, verifiedOfferAmount } from './analysis-lot.ts'
import { callbackRequest } from './callback.ts'
import { commonTax, procurement, sameCondition } from './commercial.ts'

const declinesCallback = (text: string) => /(?:^|[^\p{L}])(?:не (?:надо|нужно|хочу|стоит|(?:пере|по)?звон|набер|набира|свяж|связыва)|я сам|мы сами|(?:я |мы )?(?:перезвоню|перезвоним|позвоню|позвоним|наберу|наберем)(?!\p{L}))/u.test(norm(text))

const callbackWords = (text: string) => /(?:перезвон|позвон|набер|набира|созвон|свяж|связыва|звони)/u.test(norm(text))

// The optional collector is used only for evidence verified on-device.
export type LocalCollector = (result: Result) => void
export function verifyResult(config: Config, call: Call, result: Result, collect?: LocalCollector): Result {
  const binding = bindFields(config)
  if (binding) return binding.output(verifyResult(binding.config, call, binding.input(result), collect))
  if (call.status !== 'answered') return fallback(config, call, 'Технический исход — ' + call.status)
  const refusal = recipientRefusal(config, call)
  if (refusal?.refusal === 'refused_non_target') return refusal
  const issues = new Set<string>()
  const evidence: Evidence = {}
  const fields = fieldVerifier(config, call, issues)
  const items = verifyItems(config, call, result, issues, fields)
  const verified: Result = {
    items, fields: fields('contact', result.fields), refusal: 'active', stageId: null, action: 'manager_review',
    reason: '', callbackAt: null, evidence
  }
  const stage = quoted(call, result.evidence?.stage)
  const stageId = validStage(config, result.evidence?.stage?.value ?? result.stageId)
  if (stageId === 'nontarget') issues.add('Не подтверждена непрофильность контакта.')
  else if (stage && stageId) {
    verified.stageId = stageId
    evidence.stage = { value: verified.stageId, quote: stage.quote, ms: stage.line.ms }
  }
  if (refusal) {
    verified.refusal = refusal.refusal
    evidence.refusal = refusal.evidence?.refusal
  } else if (result.refusal !== 'active') issues.add('Проверить основание отказа до повторного контакта.')
  resolveCallback(config, call, result, verified, evidence, issues)
  // During re-verification the local collector is absent. Reconstruct the
  // fact from the same caller citations, including a split calendar/clock.
  if (!collect) {
    collectCallbackDate(config, call, verified)
    for (const f of config.fields.filter(callbackDateField)) {
      const previous = result.fields[f.id]?.value
      if (!empty(previous) && verified.fields[f.id]?.value !== previous) {
        verified.fields[f.id] = missing()
        issues.add('Нет однозначного подтверждения поля «' + f.label + '».')
      }
    }
  }
  const failed = quoted(call, result.evidence?.clarification)
  if (failed) evidence.clarification = { value: true, ms: failed.line.ms, quote: failed.quote }
  if (collect && verified.refusal === 'active') collect(verified)
  const decision = withConversationDecline(call, decide(config, verified))
  if (decision.refusal !== 'active' || decision.conversationDeclined) return decision
  if (issues.size) return { ...decision, action: 'manager_review', reason: [...issues, ...(decision.action === 'manager_review' ? [decision.reason] : [])].join(' ') }
  return decision
}

function fieldVerifier(config: Config, call: Call, issues: Set<string>) {
  return (scope: Field['scope'], raw: Fields, own?: string, anchors?: string[], source = call) => {
    const out = blank(config, scope)
    for (const f of config.fields.filter(f => f.scope === scope)) {
      const proposed = raw[f.id]
      if (!proposed || (empty(proposed.value) && proposed.draftRubles == null) || callbackDateField(f)) continue
      const checked = verifiedFact(config, source, f, proposed, own, anchors)
      if (checked) out[f.id] = checked
      else issues.add(['price', 'delivered_price'].includes(f.id) ? 'Не удалось однозначно определить сумму для поля «' + f.label + '».' : 'Нет однозначного подтверждения поля «' + f.label + '».')
    }
    return out
  }
}

function verifyItems(config: Config, call: Call, result: Result, issues: Set<string>, fields: ReturnType<typeof fieldVerifier>): Item[] {
  const idField = config.fields.find(f => f.scope === 'item' && (f.id === 'culture' || f.id === 'item_anchor'))
    ?? config.fields.find(f => f.scope === 'item' && (f.type === 'text' || f.type === 'enum'))
  const names = result.items.map(item => {
    if (!idField) return undefined
    const f = item.fields[idField.id]
    if (!f || !verifiedFact(config, call, idField, f) || typeof f.value !== 'string') return undefined
    return cropStem(f.value) || undefined
  })
  const proposed = [...new Set(names.filter((s): s is string => !!s))]
  const anchors = idField?.id === 'culture' && procurement(config)
    ? sellerAnchors(call.transcript, proposed) : proposed
  // Two lots of the same crop are distinct when introduced in different
  // supplier turns. Bound their evidence to those turns, never array order.
  const intro = result.items.map(item => {
    const identity = idField && quoted(call, item.fields[idField.id])
    if (identity) return identity.index
    const lines = Object.values(item.fields).flatMap(f => {
      const proof = quoted(call, f)
      return proof ? [proof.index] : []
    })
    return lines.length ? Math.min(...lines) : undefined
  })
  const items: Item[] = []
  const ids = new Set<string>()
  result.items.forEach((item, i) => {
    const anchor = names[i]
    if (!item.itemId || ids.has(item.itemId)) {
      issues.add('Невозможно однозначно различить позиции.')
      return
    }
    ids.add(item.itemId)
    let source = call, raw = item.fields
    const sameName = names.flatMap((name, j) => name === anchor ? [intro[j]] : [])
    if (sameName.length > 1 || !anchor && (result.items.length > 1 || anchors.length > 1)) {
      const start = intro[i]
      const times = anchor ? sameName : intro
      const next = times.filter((index): index is number => index !== undefined && start !== undefined && index > start)
      if (start === undefined || times.filter(t => t === start).length > 1 || !anchor && !!idField) {
        issues.add('Нужно разделить позиции по репликам собеседника.')
        // A shared introduction is evidence for the name only, not for
        // assigning any of the quantities to a particular lot.
        raw = anchor && idField ? { [idField.id]: item.fields[idField.id] } : {}
      } else {
        source = { ...call, transcript: call.transcript.slice(start, next.length ? Math.min(...next) : undefined), tools: [] }
      }
    }
    const row = fields('item', raw, anchor, anchors, source)
    if (procurement(config)) reconcileTerms(config, row, source, anchor, anchors, issues)
    const amount = item.amount && anchor && procurement(config) && !row.buyer_quote_request?.value ?
      verifiedOfferAmount(source, item.amount.ms, anchor, anchors) : undefined
    if (amount?.basis === 'tonne' && !row.price?.value) {
      const def = config.fields.find(f => f.id === 'price' && f.scope === 'item')
      const fact = def && verifiedFact(config, source, def, { ms: amount.ms, quote: amount.quote, value: amount.rubles }, anchor, anchors)
      if (fact) row.price = fact
    }
    if (Object.values(row).some(f => !empty(f.value))) items.push({ itemId: item.itemId, fields: row, ...amount ? { amount } : {} })
    else issues.add('Позиция не подтверждена источниками.')
  })
  return items
}

function reconcileTerms(config: Config, row: Fields, source: Call, anchor: string | undefined, anchors: string[], issues: Set<string>) {
  for (const [amount, tax] of [['price', 'vat'], ['delivered_price', 'delivered_vat'], ['negotiation_floor', 'floor_vat']]) {
    const quote = row[tax], rate = row[amount]
    if (quote?.ms == null) continue
    // A later seller correction invalidates a tax answer for the old
    // amount. Do not copy it to a new rate or a different delivery basis.
    const taxAt = quote.ms
    const mismatchedSharedTax = tax === 'vat' && commonTax(quote.quote ?? '') && rate?.ms !== taxAt
    if (mismatchedSharedTax) {
      row[tax] = missing()
      continue
    }
    if (rate?.ms == null || rate.ms <= taxAt) continue
    const priorRate = source.transcript.some((line, index) => {
      if (line.speaker !== 'user' || line.source === 'local') return false
      if (line.ms > taxAt || line.ms < (row.culture?.ms ?? 0)) return false
      if (anchor) {
        const explicit = lotReference(line.text, undefined, anchor, anchors)
        if (!(explicit ?? currentLot(source.transcript, index, anchor, anchors))) return false
      }
      return tradeNumbers(line.text).some(n => n.role === 'price' && n.value !== rate.value)
    })
    if (priorRate) row[tax] = missing()
  }
  // A repeated amount with the rate alone needs the earlier verified
  // price. The answer about inclusion belongs only to that same offer.
  if (row.vat?.audio?.clarification === 'tax_rate' &&
      (row.price?.ms == null || row.price.ms !== row.vat.related?.[0]?.ms)) {
    row.vat = missing()
    issues.add('Нужно сверить НДС с исходной ценой партии.')
  }
  if (row.vat?.ms != null && row.vat.confirmedMs === row.vat.ms) {
    // «Эта цена» must refer to the verified seller rate for this lot.
    // An intervening delivery/negotiation quote breaks the link.
    const start = row.price?.ms, question = row.vat.readbackMs
    if (start == null || question == null || start >= question || row.vat.related?.some(q => q.ms !== start) ||
      source.transcript.some(l =>
        l.ms > start && l.ms < question && (l.source === 'local' || !sameCondition(config.fields.find(f => f.id === 'vat')!, l.text, '') ||
          l.speaker === 'user' && tradeNumbers(l.text).some(n => n.role === 'price')))) {
      row.vat = missing()
      issues.add('Нужно уточнить, к какой цене относится НДС.')
    }
  }
  if (row.buyer_quote_request?.value) {
    // A request for OUR quote is not the supplier's price. Resolve the
    // branch per lot, even if extraction proposed a price for both roles.
    if (row.price) row.price = missing()
    if (row.vat) row.vat = missing()
  }
}

function resolveCallback(config: Config, call: Call, result: Result, verified: Result, evidence: Evidence, issues: Set<string>) {
  const request = call.transcript.findLast(l => l.speaker === 'user' &&
    /(?:^|[^\p{L}])(?:(?:пере|по)?звони(?:те)?|наберите|набирайте|свяжитесь)(?!\p{L})/u.test(norm(l.text)) &&
    !declinesCallback(l.text))
  const cb = quoted(call, result.evidence?.callback) ?? (request ?
    quoted(call, { value: true, quote: request.text, ms: request.ms }) : undefined)
  // The Giga route can receive the hour, AM/PM and date as separate
  // finals. Use the same seller-only resolution as the actual queue.
  const resolved = call.giga && verified.refusal === 'active' ? callbackRequest(config, { ...call, result: verified }) : undefined
  if (resolved?.kind === 'timed') {
    verified.callbackAt = resolved.at
    evidence.callback = resolved.proof
  } else if (resolved?.kind === 'cancel' || resolved?.kind === 'unclear') {
    issues.add(resolved.reason)
  } else if (cb && verified.refusal === 'active') {
    const when = appointment(cb.line.text, call.started, config.phone)
    const requested = !declinesCallback(cb.line.text) && (request === cb.line ||
      cb.index > 0 && call.transcript[cb.index - 1].speaker === 'assistant' && callbackWords(call.transcript[cb.index - 1].text))
    const changed = call.transcript.slice(cb.index + 1).some(l => l.speaker === 'user' &&
      (declinesCallback(l.text) || /(?:^|[^\p{L}])(?:передумал|отмен|лучше |не получится|в другое время|не смогу|неудобно|не удобно)/u.test(norm(l.text)) ||
        /^(?:нет|неверно|неправильно)(?!\p{L})/u.test(norm(l.text))))
    if (when && !when.explicitTime && procurement(config)) {
      issues.add('Уточните время звонка. Час начала рабочего окна не подтверждён собеседником.')
    } else if (when && requested && !changed && !(request && request.ms > cb.line.ms)) {
      verified.callbackAt = when.utc
      evidence.callback = { value: when.utc, quote: cb.line.text, ms: cb.line.ms }
    } else issues.add('Согласуйте дату и время перезвона.')
  } else if (result.callbackAt || result.evidence?.callback) issues.add('Нет подтверждения перезвона.')
}
