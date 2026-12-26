import type {Action,Call,Campaign,Contact,Result} from './shared.ts'

export type Card = {
  key:string, call?:Call, attempt?:Call, contact?:Contact, company:string, phone:string, result:Result|null
}
// A historical contact ID alone is insufficient when the number changed.
export function belongsToContact(call: Call, contact: Contact) {
  return call.source === 'platform' && call.campaignId === contact.campaignId &&
    call.contactId === contact.id && call.phone === contact.phone
}

export function contactForCall(call: Call, contacts?: ReadonlyMap<string, Contact>) {
  const contact = call.contactId && contacts?.get(call.contactId)
  return contact && belongsToContact(call, contact) ? contact : undefined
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
  schedule_date:'Звонок по дате', manager_review:'Есть вопросы'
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

// The stop list follows the dialled number across campaigns, including
// a contact imported after the refusal. Do not copy the other card's facts.
export function blockedNumbers(contacts:Contact[],calls:Call[]){
 const result=new Set<string>()
 for(const entry of [...contacts,...calls]){
   if(entry.result&&entry.result.refusal!=='active')result.add(entry.phone)
 }
 return result
}

export function localTime(zone:string, time:number){
 const parts=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(time)
 const p=Object.fromEntries(parts.map(part=>[part.type,part.value]))
 return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute
}
export function workingAt(zone:string,start:string,end:string,at:number){
 const value=localTime(zone,at).slice(-5)
 return start>=end?value>=start||value<end:value>=start&&value<end
}
