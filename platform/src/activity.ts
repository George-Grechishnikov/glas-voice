import type {Action,Call,Campaign,Contact,Result} from '../shared.ts'

export type Card = {
  key:string, call?:Call, attempt?:Call, contact?:Contact, company:string, phone:string, result:Result|null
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
  return (!c.result||c.result.refusal==='active') && nextStep(c.contact,c.result)==='manager_review'
}
export function permitted(c:Campaign,p:Contact){
  return !!c.version && !p.paused && p.authorizedVersion===c.version && p.phone==='sip:labuser'
    && p.attempts<c.config.phone.attempts && (!p.result||p.result.refusal==='active')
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
      if(['busy','no_answer','failed','rejected'].includes(contact.status))
        list.push({key:'contact-'+contact.id,attempt,contact,company:contact.company,phone:contact.phone,result:null})
      continue
    }
    // A card can keep an earlier business result after a busy/no-answer attempt.
    // Never open or correct an unrelated transcript in that case.
    const signature = JSON.stringify(result)
    const call = candidate?.result===result || JSON.stringify(candidate?.result)===signature ? candidate :
      history.get(contact.id)?.filter(c=>JSON.stringify(c.result)===signature).sort((a,b)=>b.started.localeCompare(a.started))[0]
    list.push({key:'contact-'+contact.id,call,attempt,contact,company:contact.company,phone:contact.phone,result})
  }
  for (const [id,call] of latest) if(!represented.has(id) && call.result)
    list.push({key:'call-'+call.id,call,company:call.company,phone:call.phone,result:call.result})
  return list.sort((a,b)=>(b.attempt?.started ?? b.call?.started ?? '').localeCompare(a.attempt?.started ?? a.call?.started ?? ''))
}

export const answeredCalls=(calls:Call[])=>calls.filter(a=>a.source==='platform'&&a.status==='answered'&&a.contactId)
export function blockedLine(contacts:Contact[]){
 return contacts.some(p=>p.phone==='sip:labuser'&&p.result&&p.result.refusal!=='active')
}

export function dialState(c:Campaign,contacts:Contact[],calls:Call[],active:string|null){
 const live=calls.find(a=>a.id===active)
 const scheduled=contacts.filter(p=>permitted(c,p)&&p.scheduled&&Number.isFinite(Date.parse(p.scheduled)))
 const running=contacts.some(p=>live&&p.id===live.contactId&&!p.paused&&p.authorizedVersion===c.version)||scheduled.length>0
 const tried=contacts.filter(p=>p.attempts>0).length
 const label=!c.version?'Черновик':c.paused?'На паузе':live?'Идёт звонок':scheduled.length?'Ждёт перезвона':!tried?'Не запускалась':'Нет активных звонков'
 return {label,running,live,scheduled,tried}
}

export function activity(c:Campaign,contacts:Contact[],calls:Call[],active:string|null){
 const spoken=new Set(answeredCalls(calls).map(a=>a.contactId)).size
 const cards=cardsFor(contacts,calls)
 const items=cards.reduce((sum,p)=>sum+(p.result?.items.length??0),0)
 const review=cards.filter(needsReview).length
 return {...dialState(c,contacts,calls,active),spoken,items,review}
}
