import {z} from 'zod'
import type {Call,Campaign,Contact,Result} from '../shared.ts'
import {fieldRole} from '../field-roles.ts'
import {recipientRefusal} from './analysis.ts'
import {quoteSource} from './analysis-language.ts'
import {ensure} from './domain.ts'
import {clearPlan,eveningRequest} from './follow-up.ts'

const stage=z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,62}$/).nullable()
const instant=z.iso.datetime().nullable()
export const planInput=z.strictObject({
  scheduled:instant.optional(),previous:instant.optional(),callId:z.string().nullable().optional(),
  version:z.number().int().nonnegative().optional(),authorizeCallback:z.boolean().default(false),
  stageId:stage.optional(),previousStageId:stage.optional(),previousStageAt:instant.optional(),
  reviewWithoutTime:z.boolean().default(false),confirmNonTarget:z.boolean().default(false)
})
type Edit=z.infer<typeof planInput>
export function effectiveStage(c:Contact){
  return c.stageOverride&&c.stageOverride.callId===c.lastCallId?c.stageOverride.id:c.result?.stageId??null
}
const changedAt=(c:Contact)=>c.stageUpdatedAt??c.stageOverride?.updatedAt??null
function stamp(c:Contact,clock:number){
  const prior=Date.parse(changedAt(c)??'')
  // Two edits can commit within one millisecond, including a change back
  // to the same date and column. The previous revision must still expire.
  c.stageUpdatedAt=new Date(Number.isFinite(prior)?Math.max(clock,prior+1):clock).toISOString()
  return c.stageUpdatedAt
}

function hasOffer(c:Contact,call:Call){
  if(call.status!=='answered')return false
  // The board may already use a different template. Only the original
  // call can name its product field. Pre-schema calls used "culture".
  const anchors=call.schema?.fields.filter(f=>{
    const role=fieldRole(f)
    return role==='culture'||role==='item_anchor'
  })
  if(anchors&&anchors.length!==1)return false
  const key=anchors?.[0].id??'culture'
  const seller=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
  return c.result?.items.some(item=>{
    const fact=item.fields[key]
    const source=call.result?.items.find(i=>i.itemId===item.itemId)?.fields[key]
    return !!fact?.value&&fact.ms!=null&&source?.value===fact.value&&source.ms===fact.ms&&
      source.quote===fact.quote&&!!quoteSource(seller,fact)
  })
}

// Keep a manager's choice across a review of this call. A product erased
// by a correction can no longer support an explicit offer override.
export function reviewedStage(c:Contact,call:Call,clock=Date.now()){
  if(c.lastCallId!==call.id)return
  const updatedAt=stamp(c,clock)
  const manual=c.stageOverride
  if(!manual)return
  if(manual.callId!==call.id||c.result?.refusal==='refused_do_not_call')delete c.stageOverride
  else if(c.result?.refusal==='refused_non_target'&&manual.id!=='nontarget')delete c.stageOverride
  else if(manual.id==='offer'&&!hasOffer(c,call))c.stageOverride={...manual,id:null,updatedAt}
}

// A manual date always starts paused. A declined conversation cannot
// authorise a dial, even if a stale callback job is still attached.
export function setPausedPlan(person:Contact,scheduled:string|null,authorizeCallback:boolean){
  const declined=person.result?.conversationDeclined
  ensure(!scheduled||!authorizeCallback||!declined,'После отказа от разговора доступно только ручное планирование.',409)
  const job=declined?undefined:person.callbackJob
  clearPlan(person)
  person.planOverride=person.lastCallId??undefined
  if(scheduled){
    person.nextAction='schedule_date'
    person.scheduled=scheduled
    if(job)person.callbackJob={...job,hold:'Время сохранено вручную. Автонабор отключён.'}
  }
  return job
}

// Validate the full edit before touching the contact. No model result or
// transcript in the source call is changed by a board operation.
export function applyContactPlan(c:Contact,b:Edit,campaign:Campaign,source:Call|undefined,blocked:boolean,clock=Date.now()){
  const moving=b.stageId!==undefined
  ensure(moving||b.scheduled!==undefined,'Укажите этап или изменение времени.')
  ensure(c.campaignId===campaign.id,'Контакт относится к другой кампании.',409)
  ensure((!moving&&!b.scheduled)||!blocked&&(!c.result||c.result.refusal==='active'),
    'Номер в базе отказов. Изменить этап или назначить перезвон нельзя.',409)
  // The calendar and the board share a revision. A stale cancellation
  // must not erase a newer appointment, even if its date is unchanged.
  ensure(b.version===campaign.version,'Версия кампании изменилась. Обновите страницу.',409)
  ensure(b.previousStageAt===changedAt(c)&&b.previousStageId===effectiveStage(c)&&
    b.previous===c.scheduled&&b.callId===c.lastCallId,'Карточка изменилась. Откройте её заново.',409)
  ensure(!['dialing','ringing'].includes(c.status),'Дождитесь окончания звонка.',409)
  // A queued job may already be due while the line is busy. A manager can
  // still stop that exact revision without creating or authorising a new date.
  const pausing=!moving&&!b.authorizeCallback&&!c.paused&&b.scheduled===c.scheduled
  ensure(!b.scheduled||pausing||Date.parse(b.scheduled)>clock,'Укажите время в будущем.')
  ensure(!b.authorizeCallback||!moving&&!!b.scheduled,'Автонабор требует отдельного разрешения на выбранное время.',409)
  ensure(!b.confirmNonTarget||b.stageId==='nontarget','Подтверждение относится к другому этапу.')
  const postponed=b.stageId==='later'||b.stageId==='evening'
  ensure(!b.reviewWithoutTime||postponed&&!b.scheduled,'Выберите либо время, либо проверку менеджером.')
  let scheduled=b.scheduled===undefined?c.scheduled:b.scheduled
  if(b.reviewWithoutTime)scheduled=null
  if(postponed&&!b.reviewWithoutTime)ensure(scheduled&&Date.parse(scheduled)>clock,
    'Укажите будущее время перезвона или передайте контакт на проверку без времени.',422)
  let stop:Result|undefined
  if(moving){
    ensure(b.stageId===null||campaign.config.stages.some(s=>s.id===b.stageId),'Этап отсутствует в кампании.',409)
    if(c.lastCallId)ensure(source?.id===c.lastCallId&&source.contactId===c.id&&source.phone===c.phone&&
      source.campaignId===c.campaignId&&source.ended,'Дождитесь окончания звонка и обновите карточку.',409)
    if(b.stageId==='offer')ensure(source&&hasOffer(c,source),'Для этапа «Есть товар» нужна позиция из слов продавца.',422)
    if(b.stageId==='nontarget'){
      ensure(b.confirmNonTarget&&!b.scheduled,'Подтвердите остановку звонков по номеру без назначения времени.',409)
      stop=source&&recipientRefusal(source.schema??campaign.config,source)
      ensure(stop?.refusal==='refused_non_target'&&stop.evidence?.refusal?.quote,
        'В последнем разговоре нет подтверждения непрофильности. Проверьте запись.',422)
      scheduled=null
    }
  }
  const job=setPausedPlan(c,scheduled,b.authorizeCallback)
  if(scheduled&&eveningRequest(campaign.config,{value:scheduled}))c.nextAction='callback_evening'
  const updatedAt=stamp(c,clock)
  if(b.stageId!==undefined)c.stageOverride={id:b.stageId,callId:c.lastCallId,version:campaign.version,updatedAt}
  if(stop)c.result=stop
  return job
}
