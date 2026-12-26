import type {Call,Campaign,Contact} from '../shared.ts'
export * from '../contact-state.ts'
import {type Card,belongsToContact,manualStage,needsReview,permitted,blockedNumbers} from '../contact-state.ts'

// One business result per contact. A subsequent unsuccessful attempt is not a new offer.
export function cardsFor(contacts:Contact[],calls:Call[]):Card[] {
  const list:Card[]=[]
  const latest = new Map<string,Call>()
  const history = new Map<string,Call[]>()
  const byId = new Map(calls.map(c=>[c.id,c]))
  const represented = new Map(contacts.map(c=>[c.id,c]))
  for (const call of calls) {
    if (call.source!=='platform'||!call.result) continue
    if (!call.contactId) {
      list.push({key:'call-'+call.id,call,company:call.company,phone:call.phone,result:call.result})
      continue
    }
    const owner = represented.get(call.contactId)
    if (owner && !belongsToContact(call, owner)) continue
    const prev = latest.get(call.contactId)
    if (!prev || Date.parse(call.started)>Date.parse(prev.started)) latest.set(call.contactId,call)
    if(!history.has(call.contactId)) history.set(call.contactId,[])
    history.get(call.contactId)!.push(call)
  }
  for(const contact of contacts) {
    const linked = contact.lastCallId ? byId.get(contact.lastCallId) : undefined
    const attempt = linked && belongsToContact(linked, contact) ? linked : undefined
    const candidate = attempt?.result ? attempt : latest.get(contact.id)
    // A broken reference is a task for review. Don't display an old number's
    // cached values as an offer by the current recipient.
    const cached = linked && !attempt ? null : contact.result
    const result = cached ?? candidate?.result ?? null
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
// Without a contact list the unit is one journal entry, not one person.
// Never merge test calls into the reach of a campaign with a contact list.
function standaloneHistory(c: Campaign, contacts: Contact[], calls: Call[]) {
  if (!c.version || contacts.length || !calls.length || calls.some(call => call.contactId)) return null
  return { total: calls.length, answered: calls.filter(call => call.status === 'answered') }
}

export function journalAnswers(c: Campaign, contacts: Contact[], calls: Call[]) {
  return standaloneHistory(c, contacts, calls)?.answered ?? answeredCalls(calls)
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
 const dial=dialState(c,contacts,calls,active)
 const history=standaloneHistory(c,contacts,calls)
 const label=history&&!c.paused&&!dial.live&&!dial.running?'Отдельные звонки':dial.label
 const callCounts=history?{total:history.total,answered:history.answered.length}:null
 return {...dial,label,spoken,items,review,callCounts}
}
