import type { Call, Field, Item, Fact, Mention, Result } from '../shared.ts'
import { compareReadings, quoteSource, tradeNumbers, numericText } from '../server/analysis-language.ts'

export const cell=(r:Result|null,item:Item|null,f:Field):Fact=>
  (f.scope==='contact'?r?.fields[f.id]:item?.fields[f.id])??{value:null}
export const rowsFor=(r:Result|null):(Item|null)[]=>r?.items.length?r.items:[null]

type Clip={ms:number,text:string,label:string}
export type Indicator={
  id:string,label:string,text:string,kind:'saved'|'check'|'empty',
  note:string,clips:Clip[],ms?:number,field?:Field
}
const labels:Record<string,string>={volume:'Объём',price:'Цена',delivered_price:'С доставкой',protein:'Протеин',moisture:'Влажность',gluten:'Клейковина',buyer_quote_request:'Заявка на расчёт'}
const formatNumber=(value:number)=>value.toLocaleString('ru-RU',{maximumSignificantDigits:16})
const factText=(f:Field,v:NonNullable<Fact['value']>)=>{
  if(typeof v==='boolean')return v?'Да':'Нет'
  if(typeof v==='number')return formatNumber(v)+(['price','delivered_price'].includes(f.id)?'\u00a0₽/т':f.id==='volume'?'\u00a0т':['protein','moisture','gluten'].includes(f.id)?'\u00a0%':'')
  return v
}
const unitPerTonne=/(?:за\s+тонну|на\s+тонну|\/\s*т)(?!\p{L})/iu

// An observation is a display-only aid. Its evidence never becomes a Fact or
// a webhook value. The older receipt format had no per-lot links.
function forField(m:Mention,f:Field,item:Item|null,single:boolean){
  if(m.field!==f.id)return false
  if(f.scope==='contact')return m.itemId==null
  return !!item&&(m.itemId===item.itemId||m.itemId===undefined&&single)
}

const observation=(field:Field,m:Mention,local?:string)=>{
  const raw={text:m.quote,note:m.status==='unclear'?'Плохо слышно':'Сверить по записи'}
  const role=field.id==='vat'?'percent':field.id==='delivered_price'?'price':field.id
  if(!['price','volume','percent'].includes(role))return raw
  const values=tradeNumbers(m.quote).filter(n=>!n.superseded&&n.role===role)
  if(values.length!==1||/(?:^|\s)(?:не|до|от|около|примерно|минимум|максимум|порядка|больше|меньше|почти|вместо|между)\s/iu.test(m.quote))return raw
  const [v]=values
  if(!(v.value>0)||!Number.isFinite(v.value))return raw
  const amount=formatNumber(v.value)
  if(local&&!tradeNumbers(local).some(n=>n.role===v.role&&n.value===v.value))return {text:'Разные значения',note:'Сверить по записи'}
  if(role==='volume'&&v.unit==='t')return {text:amount+'\u00a0т',note:'Подтвердить объём'}
  if(role==='price'){
    if(v.unit==='RUB/t'&&!local)return {text:amount+'\u00a0₽/т',note:'Подтвердить цену'}
    if(unitPerTonne.test(m.quote)&&(!local||unitPerTonne.test(local)))return {text:amount+'\u00a0за тонну',note:'Уточнить валюту'}
  }
  if(role==='percent'&&/ндс/iu.test(m.quote)&&!/(?:с|без)\s+ндс|включ|сверху/iu.test(m.quote))
    return {text:amount+'\u00a0%',note:'Входит ли в цену?'}
  return raw
}

const noData:Record<string,string>={shipping:'Уточнить отгрузку',price:'Узнать цену',volume:'Уточнить объём',vat:'Уточнить НДС'}
const issueText={replaced:'Заменено',stated:'Собеседник',unclear:'Неразборчиво'}
const terms=/(?:протеин|влажность|клейковина|сорность|масличность|белок|натура)(?!\p{L})/iu

// Unlinked speech is an observation about the conversation, never one
// copy of a price or volume in each row of a multi-lot table.
export function unassigned(call:Call|undefined,fields:Field[]){
  if(!call||call.analysis?.status!=='completed')return []
  const lines=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
  return call.analysis.mentions.flatMap(m=>{
    const f=fields.find(field=>field.id===m.field&&field.scope==='item')
    if(!f||m.itemId!=null||m.status==='replaced'||m.source!=='stream'||!quoteSource(lines,m))return []
    if(call.result?.items.some(it=>{
      const fact=it.fields[m.field]
      return fact?.ms===m.ms&&fact.value!=null&&!!fact.quote&&
        (fact.quote.includes(m.quote)||m.quote.includes(fact.quote))
    }))return []
    return [{field:m.field,label:labels[m.field]??f.label,quote:m.quote,ms:m.ms,status:m.status}]
  })
}

export function indicators(r:Result|null,call:Call|undefined,item:Item|null,fields:Field[]):Indicator[]{
  const single=r?.items.length===1
  const show=!!call&&call.analysis?.status==='completed'&&!!r&&r.refusal==='active'
  const lines=call?.transcript.filter(l=>l.speaker==='user')??[]
  const quotes=show?call.analysis!.mentions.filter(m=>m.source==='stream'&&quoteSource(lines,m)):[]
  const differences=show?compareReadings(call):[]
  const output:Indicator[]=[]
  for(const field of fields){
    if(!item&&field.scope==='item')continue
    const id=field.id,label=id==='price'&&fields.some(f=>f.id==='delivered_price')?'С места':labels[id]??field.label
    const fact=cell(r,item,field)
    const quoteRequested=!!item?.fields.buyer_quote_request?.value
    const blocked=quoteRequested&&(id==='price'||id==='vat')
    const mentions=quotes.filter(m=>forField(m,field,item,single)).sort((a,b)=>a.ms-b.ms)
    const clips:Clip[]=mentions.map(m=>({ms:m.ms,label:issueText[m.status],text:m.quote}))
    const active=mentions.filter(m=>m.status!=='replaced')
    const last=mentions.at(-1)
    const candidate=last?.status!=='replaced'?last:undefined
    const difference=candidate&&differences.find(d=>d.field===id&&id!=='quality'&&d.ms===candidate.ms&&
      (d.live===candidate.quote||d.live.includes(candidate.quote)))
    if(difference)clips.push({ms:difference.local.ms,label:'На Mac · черновик',text:difference.local.text})
    const base={field,id,label,clips}
    if(fact.value!=null){
      if(fact.ms!=null&&fact.quote&&!clips.some(m=>m.ms===fact.ms&&m.text===fact.quote))
        clips.push({ms:fact.ms,text:fact.quote,label:'Источник'})
      for(const q of fact.related??[])clips.push({ms:q.ms,text:q.quote,label:'Основание'})
      output.push({...base,kind:'saved',text:factText(field,fact.value),ms:fact.ms,
        note:fact.confirmedMs!=null?'Подтверждено':fact.toolCallId?'Из API':'Со слов собеседника'})
    }else if(blocked){
      output.push({...base,kind:'empty',text:'—',note:'Нужен расчёт'})
    }else if(candidate){
      const summary=observation(field,candidate,difference?.local.text)
      const multiple=active.some(m=>observation(field,m).text!==observation(field,candidate).text)
      output.push({...base,kind:'check',ms:difference?.local.ms??candidate.ms,...(multiple?
        {text:'Несколько вариантов',note:'Сверить по записи'}:summary)})
    }else{
      output.push({...base,kind:'empty',text:'—',note:id==='vat'&&item?.fields.price?.value!=null?'Уточнить НДС':field.required?(noData[id]??'Уточнить'):'Необязательно'})
    }

    // An unassigned acoustic clue can only be shown separately in a single-lot call.
    if(id!=='quality'||!single||!item)continue
    for(const d of differences.filter(d=>d.field==='quality')){
      const term=d.local.text.match(terms)?.[0]
      if(!term)continue
      const numbers=tradeNumbers(d.local.text)
      const simple=numbers.length===1&&numbers[0].role==='other'&&
        numericText(d.local.text).replace(/[.!? ]+$/u,'').endsWith(' '+numbers[0].value)
      output.push({id:'local-'+d.local.ms,label:term[0].toUpperCase()+term.slice(1).toLowerCase(),kind:'check',
        text:simple?formatNumber(numbers[0].value):d.local.text,
        note:simple?'В каких единицах?':'Сверить показатель',ms:d.local.ms,
        clips:[{ms:d.ms,text:d.live,label:'В потоке'},{ms:d.local.ms,text:d.local.text,label:'На Mac · черновик'}]})
    }
  }
  return output
}
