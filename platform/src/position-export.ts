import type { Campaign,Contact,Fact,Result,Field } from '../shared.ts'
import { provisionalFact } from '../shared.ts'
import {actionText,nextStep,permitted,stageId,manualStage,type Card} from './activity.ts'
import {cell,evidenceClips,factStatus,indicators,isPrice,itemAmount,projectedMentions,rowsFor,unassigned as unassignedMentions} from './position-data.ts'
import {columnKey,fieldIndex,positionNumber,roleIndex,tableFields} from './position-fields.ts'

export const refusalText = {active:'Без отказа',refused_non_target:'Нецелевой',refused_do_not_call:'Не звонить'}
export const fmt = (v:Fact['value']|undefined) => v == null ? '—' : typeof v==='boolean' ? v?'Да':'Нет' : String(v)
export const timestamp = (ms:number) => Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
export const source = (f:Fact|undefined) => f?.toolCallId ? 'API · '+f.toolCallId :
  f?.quote ? [f,...(f.related??[])].map(q=>(q.ms!=null ? timestamp(q.ms)+' · ' : '')+'«'+q.quote+'»').join(' / ') : ''
export function csvCell(value:unknown){
  let s = value == null ? '' : String(value)
  if (typeof value==='string' && /^(?:[\t\r\n]|[\s\u0000-\u001f\u200b-\u200f]*[=+@\-＝＋＠－])/u.test(s)) s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
export const stageLabel = (campaign:Campaign,r:Result|null,p?:Contact)=>campaign.config.stages.find(s=>s.id===stageId(p,r))?.label ?? 'Без этапа'
export const stepLabel = (c:Card) => {
  const action=nextStep(c.contact,c.result)
  return action?actionText[action]:'—'
}
export const enabled=(campaign:Campaign,p?:Contact)=>!!p?.scheduled&&!campaign.paused&&permitted(campaign,p)

// Reserve metadata and all evidence headers together. Labels may recur
// when two versions of a campaign assign different meanings to a field.
function fieldHeaders(fields: Field[], reserved: string[], suffixes = ['']) {
  const used = new Set(reserved)
  return fields.flatMap(field => {
    const base = (field.scope === 'contact' ? 'По контакту · ' : '') + field.label
    let label = base
    for (let n = 2; suffixes.some(suffix => used.has(label + suffix)); n++) label = base + ' · ' + n
    const headers = suffixes.map(suffix => label + suffix)
    headers.forEach(header => used.add(header))
    return headers
  })
}

export type ProjectedCard = Card & {originalResult?:Result}
// Keep a compact sheet for comparing offers separate from the full audit
// export. Never substitute an unconfirmed quote or a lump sum for a unit price.
export function serializeTable(cards:ProjectedCard[], campaign:Campaign, fields:Field[]) {
  const fixed = ['Контакт', '№ позиции']
  const header = [...fixed, ...fieldHeaders(fields, fixed)]
  const rows = cards.flatMap(({ company, phone, call, result, originalResult }) => {
    const index = fieldIndex(call?.schema?.fields ?? campaign.config.fields)
    const all = originalResult ?? result
    return rowsFor(result).map(item => {
      const ordinal = positionNumber(all, item)
      return [company || phone || 'Без названия', ordinal, ...fields.map(column => {
        const field = index.get(columnKey(column))
        if (!field) return null
        const fact = cell(result, item, field)
        if (fact.value == null || provisionalFact(fact)) return null
        return typeof fact.value === 'boolean' ? fmt(fact.value) : fact.value
      })]
    })
  })
  return '\uFEFF' + [header, ...rows].map(row => row.map(csvCell).join(';')).join('\r\n')
}

export function serializeCards(cards:ProjectedCard[],campaign:Campaign,format:'csv'|'json'){
  const fields = campaign.config.fields
  // Keep the original result intact. Add a human-readable price status and
  // the source clips even for drafts. Shared notes belong to the call once.
  const pending=(result:Card['result'],call:Card['call'],item:ReturnType<typeof rowsFor>[number],index:number)=>
    indicators(result,call,item,call?.schema?.fields??fields)
      .filter(v=>v.kind==='check'&&(!index||v.field?.scope!=='contact'))
      .map(({id,label,text,note,ms,clips,field})=>
        ({itemId:field?.scope==='contact'?null:item?.itemId??null,id,label,text,note,ms,clips}))
  let body:string
  if(format==='json') {
    body=JSON.stringify({
      campaignId:campaign.id,fields,stages:campaign.config.stages,timezone:campaign.config.phone.timezone,
      records:cards.map(({company,phone,contact,call,attempt,result,originalResult})=>{
        const schema=call?.schema?.fields??fields
        const role=roleIndex(schema)
        return {company,phone,
        contactId:contact?.id ?? call?.contactId,callId:call?.id??attempt?.id,version:call?.version??attempt?.version,
        started:call?.started??attempt?.started,status:contact?.status ?? call?.status,
        lastCallId:contact?.lastCallId??call?.id,lastAttemptAt:attempt?.started??call?.started,
        resultCallId:call?.id??null,schema:call?.schema,attempts:contact?.attempts,scheduled:contact?.scheduled,
        nextAction:nextStep(contact,result)??null,paused:contact?.paused,campaignPaused:!!campaign.paused,
        autoScheduled:enabled(campaign,contact),result,stageId:stageId(contact,result),stageOverride:manualStage(contact),
        callbackJob:contact?.callbackJob,retryJob:contact?.retryJob,
        prices:result?.items.flatMap(item=>Object.entries(item.fields).flatMap(([id,fact])=>
          isPrice(role(id))&&fact.value!=null&&!provisionalFact(fact)?[{itemId:item.itemId,id,status:factStatus(role(id),fact),...fact}]:[]))??[],
        amounts:result?.items.flatMap(item=>{
          const amount=itemAmount(call,item,schema)
          return amount?[{itemId:item.itemId,...amount}]:[]
        })??[],
        sources:rowsFor(result).flatMap((item,i)=>Object.entries({...item?.fields,...(!i?result?.fields:{})})
          .flatMap(([id,fact])=>fact.value==null?[]:[{itemId:item?.fields[id]?item.itemId:null,
            id,status:factStatus(role(id),fact),toolCallId:fact.toolCallId,clips:evidenceClips(call,fact)}])),
        mentions:projectedMentions(call,schema).filter(m=>!originalResult || m.itemId==null ||
          result?.items.some(item=>item.itemId===m.itemId)),
        unassigned:unassignedMentions(call,schema),
        unconfirmed:rowsFor(result).flatMap((item,i)=>pending(originalResult??result,call,item,i))}
      })
    },null,2)
  } else {
    // Keep retired fields alongside the current schema. A change of meaning
    // under the same ID must not relabel an earlier value or its evidence.
    const columns=tableFields(fields,cards)
    const fixed=['Звонок','Контакт','Версия','Начало','Предприятие','Телефон','Статус','Этап',
      'Действие','Статус отказа','Причина по разговору','Источник отказа','Запрос перезвона','Перезвон UTC','План UTC',
      'Последняя попытка','Время попытки UTC','Попыток','Контакт на паузе','Кампания на паузе','Автоповтор разрешён','ID позиции',
      'Названная сумма, ₽','За что названа сумма','Сумма · цитаты с ролями',
    ]
    const end=['Черновики','Цитаты к черновикам','Без привязки к партии · по звонку']
    const suffixes=['',' · источник',' · пересказ робота, мс',' · подтверждение продавца, мс',
      ' · цитаты с ролями',' · статус',' · источник, мс']
    const header=[...fixed,...fieldHeaders(columns,[...fixed,...end],suffixes),...end]
    const data=cards.flatMap(card=>{
      const {company,phone,call,attempt,contact,result:r}=card
      const schema=call?.schema?.fields??fields
      const indexByKey=fieldIndex(schema)
      return rowsFor(r).map((item,index)=>{
        const drafts=pending(card.originalResult??r,call,item,index)
        const amount=itemAmount(call,item,schema)
        return [
          call?.id??attempt?.id,contact?.id ?? call?.contactId,call?.version??attempt?.version,call?.started??attempt?.started,
          company,phone,contact?.status ?? call?.status,stageLabel(campaign,r,contact),stepLabel(card),
          r?.conversationDeclined?'Отказ от разговора':r?refusalText[r.refusal]:null,r?.reason,source(r?.evidence?.refusal??r?.evidence?.declined),
          source(r?.evidence?.callback),r?.callbackAt,contact?.scheduled,contact?.lastCallId??call?.id,attempt?.started??call?.started,contact?.attempts,
          contact&&fmt(contact.paused),fmt(!!campaign.paused),fmt(enabled(campaign,contact)),item?.itemId,
          amount?.rubles,amount?.basisLabel,
          amount?.clips.map(q=>q.label+' · '+timestamp(q.ms)+' · «'+q.text+'»').join(' | '),
          ...columns.flatMap(column=>{
            const f=indexByKey.get(columnKey(column))
            if(!f)return Array(suffixes.length).fill('')
            const v=cell(index&&f.scope==='contact'?null:r,item,f)
            if(v.value==null||provisionalFact(v))return Array(suffixes.length).fill('')
            return [v.value,source(v),v.readbackMs,v.confirmedMs,
              evidenceClips(call,v).map(q=>q.label+' · '+timestamp(q.ms)+' · «'+q.text+'»').join(' | '),factStatus(f,v),v.ms]
          }),
          drafts.map(v=>[v.itemId===null?'По контакту':'',v.label,v.text,v.note,v.ms!=null?timestamp(v.ms):''].filter(Boolean).join(' · ')).join(' | '),
          drafts.flatMap(v=>v.clips.map(q=>[v.itemId===null?'По контакту':'',v.label,q.label,timestamp(q.ms),'«'+q.text+'»'].filter(Boolean).join(' · '))).join(' | '),
          index===0?unassignedMentions(call,schema).map(m=>m.label+' · '+timestamp(m.ms)+' · '+m.quote).join(' | '):''
        ]
      })
    })
    body='\uFEFF'+[header,...data].map(line=>line.map(csvCell).join(';')).join('\r\n')
  }
  return body
}
