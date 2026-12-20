import type {Action,Call,Campaign,Contact,Result} from '../shared.ts'

export type Card = {
  key:string, call?:Call, attempt?:Call, contact?:Contact, company:string, phone:string, result:Result|null
}
export function manualStage(p?:Contact){
  return p?.stageOverride&&p.stageOverride.callId===p.lastCallId?p.stageOverride:undefined
}
export function stageId(p?:Contact,r=p?.result){
  const manual=manualStage(p)
  return manual?manual.id:r?.stageId??null
}

export const actionText:Record<Action,string> = {
  complete:'Завершено', retry:'Повторить', callback_evening:'Перезвонить вечером',
  schedule_date:'Звонок по дате', manager_review:'На проверку'
}
export function nextStep(contact?:Contact,result=contact?.result):Action|undefined {
  if(result && result.refusal!=='active') return 'manager_review'
  if(contact?.status==='dialing' || contact?.status==='ringing') return undefined
  if(contact?.nextAction) return contact.nextAction
  // Contacts saved before nextAction was introduced can have a valid result
  // from an earlier conversation. It does not describe the latest attempt.
  if(contact?.status==='busy'||contact?.status==='no_answer') return contact.scheduled?'retry':'manager_review'
  if(contact?.status==='rejected'||contact?.status==='failed') return 'manager_review'
  return result?.action
}
export function needsReview(c:Card){
  // Scheduling is independent of incomplete prices or unresolved speech.
  return (!c.result||c.result.refusal==='active') && (manualStage(c.contact)?.id===null||
    nextStep(c.contact,c.result)==='manager_review'||c.result?.action==='manager_review')
}
export function permitted(c:Campaign,p:Contact){
  return !!c.version && !p.paused && p.authorizedVersion===c.version && p.phone==='sip:labuser'
    && p.attempts<c.config.phone.attempts && (!p.result||p.result.refusal==='active'&&!p.result.conversationDeclined)
}

// One business result per contact. A subsequent unsuccessful attempt is not a new offer.
export function cardsFor(contacts:Contact[],calls:Call[]):Card[] {
  const list:Card[]=[]
  const latest = new Map<string,Call>()
  const history = new Map<string,Call[]>()
  const byId = new Map(calls.map(c=>[c.id,c]))
  const represented = new Set(contacts.map(c=>c.id))
  for (const call of calls) {
    if (call.source!=='platform'||!call.result) continue
    if (!call.contactId) {
      list.push({key:'call-'+call.id,call,company:call.company,phone:call.phone,result:call.result})
      continue
    }
    const prev = latest.get(call.contactId)
    if (!prev || Date.parse(call.started)>Date.parse(prev.started)) latest.set(call.contactId,call)
    if(!history.has(call.contactId)) history.set(call.contactId,[])
    history.get(call.contactId)!.push(call)
  }
  for(const contact of contacts) {
    const linked = contact.lastCallId ? byId.get(contact.lastCallId) : undefined
    const attempt = linked?.contactId===contact.id && linked.source==='platform' ? linked : undefined
    const candidate = attempt?.result ? attempt : latest.get(contact.id)
    const result = contact.result ?? candidate?.result ?? null
    if(!result) {
      // Technical attempts have no business facts, stages or quotations.
      if(manualStage(contact)||['busy','no_answer','failed','rejected'].includes(contact.status))
        list.push({key:'contact-'+contact.id,attempt,contact,company:contact.company,phone:contact.phone,result:null})
      continue
    }
    // A card can keep an earlier business result after a busy/no-answer attempt.
    // Never open or correct an unrelated transcript in that case.
    const signature = JSON.stringify(result)
    const confirmed=manualStage(contact)?.id==='nontarget'&&result.refusal==='refused_non_target'&&
      attempt?.transcript.some(l=>l.speaker==='user'&&l.source!=='local'&&l.ms===result.evidence?.refusal?.ms&&l.text===result.evidence?.refusal?.quote)
    const call = confirmed?attempt:candidate?.result===result || JSON.stringify(candidate?.result)===signature ? candidate :
      history.get(contact.id)?.filter(c=>JSON.stringify(c.result)===signature).sort((a,b)=>b.started.localeCompare(a.started))[0]
    list.push({key:'contact-'+contact.id,call,attempt,contact,company:contact.company,phone:contact.phone,result})
  }
  for (const [id,call] of latest) if(!represented.has(id) && call.result)
    list.push({key:'call-'+call.id,call,company:call.company,phone:call.phone,result:call.result})
  return list.sort((a,b)=>(b.attempt?.started ?? b.call?.started ?? '').localeCompare(a.attempt?.started ?? a.call?.started ?? ''))
}

export const answeredCalls=(calls:Call[])=>calls.filter(a=>a.source==='platform'&&a.status==='answered'&&a.contactId)
// The stop list follows the dialled number across campaigns, including
// a contact imported after the refusal. Do not copy the other card's facts.
export function blockedNumbers(contacts:Contact[],calls:Call[]){
 const result=new Set<string>()
 for(const entry of [...contacts,...calls]){
   if(entry.result&&entry.result.refusal!=='active')result.add(entry.phone)
 }
 return result
}
export function blockedLine(contacts:Contact[],calls:Call[]=[]){
 return blockedNumbers(contacts,calls).has('sip:labuser')
}

// A historical correction can block a number while a later card still
// describes an unrelated deal. Link the ban to its own call and proof.
export function refusalCards(cards:Card[],calls:Call[]){
  const entries=new Map<string,Card>()
  function add(card:Card){
    if(!card.result||card.result.refusal==='active')return
    const key=card.phone||card.key
    const prev=entries.get(key)
    if(prev){
      if(prev.result?.refusal!==card.result.refusal){
        if(prev.result?.refusal==='refused_do_not_call')return
      }else if(!card.call||prev.call&&prev.call.started>=card.call.started)return
    }
    entries.set(key,card)
  }
  for(const card of cards)add(card)
  for(const call of calls)if(call.result&&call.result.refusal!=='active')
    add({key:'refusal-'+call.id,call,phone:call.phone,company:call.company,result:call.result})
  return [...entries.values()].sort((a,b)=>(b.call?.started??'').localeCompare(a.call?.started??''))
}

export function dialState(c:Campaign,contacts:Contact[],calls:Call[],active:string|null){
 const live=calls.find(a=>a.id===active)
 const scheduled=contacts.filter(p=>permitted(c,p)&&p.scheduled&&Number.isFinite(Date.parse(p.scheduled)))
   .sort((a,b)=>Date.parse(a.scheduled!)-Date.parse(b.scheduled!))
 const running=contacts.some(p=>live&&p.id===live.contactId&&!p.paused&&p.authorizedVersion===c.version)||scheduled.length>0
 const tried=contacts.filter(p=>p.attempts>0).length
 const label=!c.version?'Черновик':c.paused?'На паузе':live?.analysisProgress?'Идёт анализ':live?'Идёт звонок':scheduled.length?'Ждёт перезвона':!tried?'Не запускалась':'Нет активных звонков'
 return {label,running,live,scheduled,tried}
}

export function activity(c:Campaign,contacts:Contact[],calls:Call[],active:string|null){
 const spoken=new Set(answeredCalls(calls).map(a=>a.contactId)).size
 const cards=cardsFor(contacts,calls)
 const items=cards.reduce((sum,p)=>sum+(p.result?.items.length??0),0)
 const review=cards.filter(needsReview).length
 return {...dialState(c,contacts,calls,active),spoken,items,review}
}
