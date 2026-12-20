import { logicalValue, numericLimit } from '../field-rules.ts'
import { fieldRole } from '../field-roles.ts'
import { bindFields } from './schema-binding.ts'
// Turn verified facts and refusal evidence into the next CRM action.
import { hasProvisionalFacts, type Action, type Call, type Config, type Fact, type Field, type Result, type Rule } from '../shared.ts'
import { blank, empty, same } from './analysis-field.ts'
import { procurement } from './commercial.ts'
import { classifyRecipient, wrongRecipient } from './recipient.ts'
import { callRefusal } from './refusal-language.ts'

export const validStage = (cfg: Pick<Config, 'stages'>, id: unknown) => cfg.stages.find(s => s.id === id)?.id ?? null

const scheduling = (a: Action) => a === 'schedule_date' || a === 'callback_evening'

function matches(field: Field, rule: Rule, value: Fact['value'] | undefined) {
  if (rule.op === 'empty') return empty(value)
  if (empty(value)) return false
  if (rule.op === 'filled') return true
  if (rule.op === 'eq') {
    if (typeof value === 'boolean') return value === logicalValue(rule.value)
    if (typeof value === 'number') return value === numericLimit(rule.value)
    if (field.type === 'datetime') return Date.parse(String(value)) === Date.parse(rule.value)
    if (field.type === 'enum') return value === rule.value
    return same(value, rule.value)
  }
  const n = numericLimit(rule.value)
  if (n == null || typeof value !== 'number') return false
  return rule.op === 'gt' ? value > n : rule.op === 'lt' && value < n
}

function blockContact(config: Pick<Config, 'stages'>, result: Result): Result {
  const stageId = result.refusal === 'refused_non_target' ? validStage(config, 'nontarget') : result.stageId
  return {
    ...result, stageId, action: 'manager_review', callbackAt: null,
    reason: result.refusal === 'refused_do_not_call' ? 'Собеседник просил не звонить. Автодозвон остановлен.' : 'Нецелевой контакт. Автодозвон остановлен.'
  }
}

/** Does not set the technical status. Only the PBX owns it. */
export function decide(config: Config, result: Result, eveningRequest?: boolean): Result {
  const binding = bindFields(config)
  if (binding) return binding.output(decide(binding.config, binding.input(result), eveningRequest))
  const r = { ...result }
  // An old acceptance receipt is never an input to a fresh decision.
  delete r.acceptance
  const stage = r.evidence?.stage?.value ?? r.stageId
  r.stageId = validStage(config, stage)
  if (r.refusal !== 'active') return blockContact(config, r)
  if (r.conversationDeclined) return { ...r, action: 'manager_review', callbackAt: null }
  if (hasProvisionalFacts(r))
    return { ...r, action: 'manager_review', reason: 'Цена восстановлена по фрагментам записи. Сверьте её с аудио.' }
  const values = (f: Field) => f.scope === 'contact' ? [r.fields[f.id]?.value] : r.items.map(it => it.fields[f.id]?.value)
  const callback = r.callbackAt && Number.isFinite(Date.parse(r.callbackAt)) ? r.callbackAt : null
  const agreed = !!callback && r.evidence?.callback?.value === callback && !!r.evidence.callback.quote
  const detailed = procurement(config)
  const wants = (id: string) => config.fields.some(f => f.id === id && f.scope === 'item')
  const requested = detailed && r.items.some(it => !empty(it.fields.buyer_quote_request?.value))
  const rule = config.rules.find(rule => {
    if (detailed && rule.id === 'check_price' && r.stageId !== 'offer') return false
    // The starter template asks for a price only while collecting an offer.
    // An explicitly agreed appointment completes the current conversation.
    if (agreed && rule.id === 'check_price' && rule.field === 'price' && rule.op === 'empty' &&
      rule.stageId === 'offer' && rule.action === 'manager_review') return false
    const field = config.fields.find(f => f.id === rule.field)
    return field && values(field).some(value => matches(field, rule, value))
  })
  if (rule?.stageId) r.stageId = validStage(config, rule.stageId)
  const evening = r.stageId === 'evening' || (eveningRequest ?? /вечер/iu.test(r.evidence?.callback?.quote ?? ''))
  const action = rule?.action ?? (callback || evening || r.stageId === 'later'
    ? evening ? 'callback_evening' : 'schedule_date'
    : 'complete')
  // A positive contact rule cannot prove an obligatory row exists.
  // Procurement separately allows an explicit no-stock stage without lots.
  const requiresRow = !config.fields.some(f => f.id === 'culture') && !r.items.length
  const absent = config.fields.filter(f => f.required &&
    ((requiresRow && f.scope === 'item') || values(f).some(empty)))
  let review = ''
  if (requested) review = 'Передать партию на расчёт. Продавец просит покупателя первым назвать цену. Повторно запрашивать её и НДС не нужно.'
  else if (r.evidence?.clarification) review = 'После повторных уточнений данные остались неоднозначными.'
  else if (!r.stageId && !callback) review = 'Нет подтверждённого этапа.'
  else if (r.stageId === 'nontarget') review = 'Требуется подтверждение причины отказа.'
  else if (scheduling(action) && !callback) review = 'Не удалось однозначно определить время перезвона.'
  else if (!scheduling(action) && r.stageId === 'offer' && config.fields.some(f => f.scope === 'item') && !r.items.length)
    review = 'Нет подтверждённых позиций.'
  else if (detailed && r.stageId === 'offer' && !scheduling(action) && r.items.some(({ fields: f }) =>
    f.price?.value != null && wants('vat') && f.vat?.value == null || f.delivered_price?.value != null &&
    ((wants('delivered_vat') && f.delivered_vat?.value == null) || (wants('delivery_to') && f.delivery_to?.value == null))))
    review = r.items.some(it => it.fields.delivered_price?.value != null) ?
      'Проверьте НДС по партиям и пункт доставки.' : 'Уточните НДС по партиям.'
  else if (detailed && rule?.id === 'check_price' && r.items.some(it => it.fields.price?.value == null))
    review = 'Неясна цена с места. Проверьте сумму, единицу веса и партию.'
  else if (absent.length && !scheduling(action) && action !== 'manager_review')
    review = 'Не заполнены обязательные поля — ' + absent.map(f => f.label).join(', ') + '.'
  const source = rule ? 'Правило ' + rule.id : config.stages.find(s => s.id === r.stageId)?.label ?? 'Просьба о перезвоне'
  const reason = review || source + (scheduling(action) && callback ? '. Срок рассчитан по времени кампании.' : '')
  return { ...r, action: review ? 'manager_review' : action, callbackAt: callback, reason }
}

export function isNonTarget(text: string) {
  return classifyRecipient(text) === 'wrong'
}

// A cloud provider's stage or a guessed ASR gap is never a reason to block
// a number. The same check applies after interruptions and on local review.
export function recipientRefusal(config: Pick<Config, 'fields' | 'stages'>, call: Pick<Call, 'status' | 'transcript'>): Result | undefined {
  if (call.status !== 'answered') return
  const refusalTurn = callRefusal(call.transcript)
  const stop = refusalTurn?.kind === 'ban' ? refusalTurn.line : undefined
  const grain = config.fields.some(f => fieldRole(f) === 'culture')
  const source = stop ?? (grain ? wrongRecipient(call.transcript) : undefined)
  if (!source) return
  const refusal = stop ? 'refused_do_not_call' : 'refused_non_target'
  const stageId = stop ? null : validStage(config, 'nontarget')
  const part = stop && refusalTurn?.continuation
  const proof = { ms: source.ms, quote: source.text, ...(part ? { related: [{ ms: part.ms, quote: part.text }] } : {}) }
  return blockContact(config, {
    stageId, refusal, action: 'manager_review', reason: '', callbackAt: null,
    items: [], fields: blank(config, 'contact'), evidence: {
      refusal: { ...proof, value: refusal },
      ...(stageId ? { stage: { ...proof, value: stageId } } : {})
    }
  })
}

// A refusal of the current conversation is a review task. Preserve facts
// already supplied and their citations, but never an earlier callback.
export function withConversationDecline(call: Pick<Call, 'status' | 'transcript'>, result: Result): Result {
  if (call.status !== 'answered' || result.refusal !== 'active') return result
  const refusal = callRefusal(call.transcript)
  if (refusal?.kind !== 'stop') return result
  const { line: stop, continuation: part } = refusal
  const evidence = {
    ...result.evidence, declined: {
      value: true, ms: stop.ms, quote: stop.text,
      ...(part ? { related: [{ ms: part.ms, quote: part.text }] } : {})
    }
  }
  delete evidence.callback
  return {
    ...result, conversationDeclined: true, evidence, callbackAt: null, action: 'manager_review',
    reason: 'Собеседник попросил закончить разговор. Автоперезвон отменён. Номер не в стоп-листе.'
  }
}

export function fallback(config: Config, call: Pick<Call, 'status' | 'transcript'>, reason: string): Result {
  const technical = call.status === 'busy' || call.status === 'no_answer'
  return recipientRefusal(config, call) ?? withConversationDecline(call, {
    stageId: null, action: technical ? 'retry' : 'manager_review', refusal: 'active',
    callbackAt: null, reason, fields: blank(config, 'contact'), items: []
  })
}

export function localYandexReview(config: Config, call: Pick<Call, 'status' | 'transcript'>): Result {
  const result = fallback(config, call, 'Локальная проверка запрета звонить. Условия и позиции нужно сверить вручную по записи.')
  return { ...result, action: 'manager_review' }
}
