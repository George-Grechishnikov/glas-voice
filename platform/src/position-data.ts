import {provisionalFact,recognitionConflicts} from '../shared.ts'
import type { Call, Field, Item, Fact, Mention, OfferAmount, Result } from '../shared.ts'
import { compareReadings, quoteSource, tradeNumbers, numericText } from '../language/evidence.ts'
import {cropIds} from '../language/crops.ts'
import {fieldRole} from '../field-roles.ts'
import {itemFact,roleIndex} from './position-fields.ts'

export const cell=(r:Result|null,item:Item|null,f:Field):Fact=>
  (f.scope==='contact'?r?.fields[f.id]:item?.fields[f.id])??{value:null}
export const rowsFor=(r:Result|null):(Item|null)[]=>r?.items.length?r.items:[null]
export function isPrice(field:Field|string) {
  const role=typeof field==='string'?field:fieldRole(field)
  return role==='price'||role==='delivered_price'
}
export const factStatus=(field:Field|string,fact:Fact)=>fact.value==null&&fact.draftRubles==null?'':fact.confirmedMs!=null?'Подтверждено':
  fact.toolCallId?'Из API':fact.audio?.method==='gap'?'Восстановлено · сверить':
    fact.audio?.clarification==='split'?'Цена из двух фрагментов · сверить':
    fact.audio?'Сверено по записи':isPrice(field)||fact.readbackMs!=null?'Со слов продавца':'Со слов собеседника'

type Clip={ms:number,text:string,label:string,speaker?:'assistant'|'user'}
type Reference={ms:number,quote:string}
export function sourceClip(call:Call|undefined,q:Reference):Clip{
  const key=(s:string)=>s.toLowerCase().replaceAll('ё','е')
  const lines=call?.transcript.filter(l=>l.source!=='local'&&l.ms===q.ms&&key(l.text).includes(key(q.quote)))??[]
  const line=lines.length===1?lines[0]:undefined
  const speaker=line?.speaker
  const start=line?key(line.text).indexOf(key(q.quote)):0
  const text=line?line.text.slice(start,start+q.quote.length):q.quote
  return {ms:q.ms,text,speaker,label:speaker==='assistant'?'Реплика робота':speaker==='user'?'Собеседник':'Источник'}
}
function addClip(clips:Clip[],clip:Clip){
  if(!clips.some(c=>c.ms===clip.ms&&c.text===clip.text))clips.push(clip)
}
export function evidenceClips(call:Call|undefined,fact:Fact){
  const clips:Clip[]=[]
  if(fact.value==null&&fact.draftRubles==null)return clips
  if(fact.ms!=null&&fact.quote&&fact.audio?.method!=='gap')clips.push(sourceClip(call,{ms:fact.ms,quote:fact.quote}))
  if(fact.audio?.method==='gap'){
    const {ms,endMs,context}=fact.audio
    const state=call?.transcriptState
    const first=state?.gigaPass?.find(r=>r.ms===ms&&r.endMs===endMs&&r.text.trim()===fact.quote)
    const second=state?.secondPass?.find(r=>r.ms===context.ms&&r.endMs===context.endMs&&r.text.trim()===fact.quote)
    if(first&&second)addClip(clips,{ms,text:first.text,label:'Пропуск · Whisper и GigaAM'})
  }else if(fact.audio){
    const audio=fact.audio
    const rows=audio.method==='giga'?call?.transcriptState?.gigaPass:audio.method==='focused'?call?.transcriptState?.focusedPass:call?.transcriptState?.secondPass
    const match=rows?.find(r=>r.ms===audio.ms&&r.endMs===audio.endMs&&r.text)
    if(match)addClip(clips,{ms:match.ms,text:match.text,label:'Повторное распознавание'})
  }
  for(const [ms,label,speaker] of [[fact.readbackMs,'Пересказ робота','assistant'],[fact.confirmedMs,'Ответ собеседника','user']] as const){
    const line=ms==null?undefined:call?.transcript.find(l=>l.ms===ms&&l.speaker===speaker&&l.source!=='local')
    if(line)addClip(clips,{ms:line.ms,text:line.text,label,speaker})
  }
  for(const q of fact.related??[]){
    const clip=sourceClip(call,q)
    if(!clips.some(c=>c.ms===clip.ms&&c.speaker===clip.speaker&&c.text.includes(clip.text)))addClip(clips,clip)
  }
  return clips.sort((a,b)=>a.ms-b.ms)
}
export type Indicator={
  id:string,label:string,text:string,kind:'saved'|'check'|'empty',
  note:string,clips:Clip[],ms?:number,field?:Field,basis?:OfferAmount['basis']
}
const labels:Record<string,string>={volume:'Объём',price:'Цена',delivered_price:'С доставкой',protein:'Протеин',moisture:'Влажность',gluten:'Клейковина',wheat_class:'Класс пшеницы',buyer_quote_request:'Заявка на расчёт',callback_words:'Перезвон',pickup_point:'Место вывоза'}
// Nominative labels are for display only. Preserve the source's inflection
// in the fact, editable quote, recognition history and exports.
const products=[
  [/^пшениц(?:а|ы|у|е|ей|ою)$/iu,'Пшеница'],[/^пшен(?:о|а|у|ом|е)$/iu,'Пшено'],
  [/^ячмен(?:ь|я|ю|ем|е)$/iu,'Ячмень'],[/^кукуруз(?:а|ы|у|е|ой)$/iu,'Кукуруза'],
  [/^подсолнечник(?:а|у|ом|е)?$/iu,'Подсолнечник'],[/^со(?:я|и|ю|ей|е)$/iu,'Соя'],
  [/^ов(?:[её]с|са|су|сом|се)$/iu,'Овёс'],[/^горох(?:а|у|ом|е)?$/iu,'Горох'],
  [/^рапс(?:а|у|ом|е)?$/iu,'Рапс'],[/^(?:рожь|ржи|рожью)$/iu,'Рожь']
] as const
export function knownProduct(text:string){return products.find(([pattern])=>pattern.test(text.trim()))?.[1]}
export function productLabel(text:string){return knownProduct(text)??text}
export function positionTitle(item:Item,fields?:Field[]){
  const anchor=fields&&itemFact(item,fields,'item_anchor')?.value
  if(typeof anchor==='string'&&anchor.trim())return anchor.trim()
  const name=fields?itemFact(item,fields,'culture')?.value:item.fields.culture?.value
  return typeof name==='string'&&name.trim()?productLabel(name.trim()):''
}
const formatNumber=(value:number)=>value.toLocaleString('ru-RU',{maximumSignificantDigits:16})
// Keep a named amount separate from the per-tonne offer, including in
// multi-lot calls. Do not divide by weight or infer a unit from the bot.
export function itemAmount(call:Call|undefined,item:Item|null,fields=call?.schema?.fields){
  if(!item)return
  let amount=item.amount
  if(!amount&&call?.analysis?.status==='completed'){
    const role=roleIndex(fields)
    const linked=call.analysis.mentions.filter(m=>m.itemId===item.itemId&&m.source==='stream'&&
      m.status!=='replaced'&&isPrice(role(m.field))&&m.amount)
    if(linked.length===1)amount=linked[0].amount
  }
  if(!amount||!Number.isFinite(amount.rubles)||amount.rubles<=0)return
  const basisLabel={unclear:'Уточнить, за тонну или партию',lot:'За всю партию',tonne:'За тонну'}[amount.basis]
  if(!basisLabel)return
  return {...amount,basisLabel,clips:evidenceClips(call,{...amount,value:amount.rubles})}
}
export const factText=(f:Field,v:NonNullable<Fact['value']>)=>{
  const role=fieldRole(f)??''
  if(typeof v==='boolean')return v?'Да':'Нет'
  if(typeof v==='number')return formatNumber(v)+(isPrice(role)?'\u00a0₽/т':role==='volume'?'\u00a0т':['protein','moisture','gluten'].includes(role)?'\u00a0%':'')
  if(role==='wheat_class'){
    const grade=/^пшеница (первого|второго|третьего|четвертого|пятого) класса[.! ]*$/u.exec(v.toLowerCase().replaceAll('ё','е'))
    if(grade)return (['первого','второго','третьего','четвертого','пятого'].indexOf(grade[1])+1)+'-й класс'
  }
  return role==='culture'?productLabel(v):v
}
// A damaged unit may only be *displayed as a draft* if the independent
// recording contains the same amount, the unit and this specific crop.
function volumeReading(call:Call,item:Item,m:Mention,fields:Field[]){
  if(m.status!=='unclear'||m.source!=='stream'||call.analysis?.model!=='local-evidence-v1'||
     call.transcriptState?.secondStatus!=='processed'||!/^\d+(?:[.,]\d+)? тон \p{L}+[.! ]*$/u.test(numericText(m.quote)))return
  const [n]=tradeNumbers(m.quote),[crop]=cropIds(String(itemFact(item,fields,'culture')?.value))
  const live=call.transcript.find(l=>l.speaker==='user'&&l.ms===m.ms)
  if(!live||live.source||!n||n.value<=0||crop==null)return
  const candidates=call.transcriptState.secondPass?.filter(row=>Math.abs(row.ms-m.ms)<=1000&&row.endMs>m.ms)
  if(candidates?.length!==1)return
  const [local]=candidates
  const parts=local.text.split(/\s+и\s+|,\s+|;\s+/iu)
  const matches=parts.filter(s=>{
    const ids=cropIds(s),values=tradeNumbers(s)
    return ids.length===1&&ids[0]===crop&&values.length===1&&values[0].value===n.value&&values[0].unit==='t'&&
      !/(?:^|\s)(?:не|нет|до|около|если|примерно|или)(?:\s|$)/iu.test(s)
  })
  if(matches.length===1)return {value:n.value,local}
}
const scale=/(?<!\p{L})(?:лям(?:а|ов)?|миллион(?:а|ов)?|млн)(?!\p{L})/iu
// Old receipts could attach the same price answer to the previous
// quality question. Do not duplicate that utterance in the metric.
export function projectedMentions(call:Call|undefined,fields=call?.schema?.fields){
  const list=call?.analysis?.mentions??[]
  const role=roleIndex(fields)
  return list.filter(m=>!['protein','gluten','moisture'].includes(role(m.field))||
    /протеин|белок|клейковин|влажност|процент|%/iu.test(m.quote)||
    !list.some(p=>isPrice(role(p.field))&&p.itemId===m.itemId&&p.ms===m.ms&&p.quote===m.quote))
}

// An observation is a display-only aid. Its evidence never becomes a Fact or
// a webhook value. The older receipt format had no per-lot links.
function forField(m:Mention,f:Field,item:Item|null,single:boolean){
  if(m.field!==f.id)return false
  if(f.scope==='contact')return m.itemId==null
  return !!item&&(m.itemId===item.itemId||m.itemId===undefined&&single)
}

const observation=(field:Field,m:Mention,local?:string)=>{
  const binding=fieldRole(field)
  if(binding==='vat'&&m.reason&&!/ндс/iu.test(m.quote))return {text:'Уточнить НДС',note:m.reason}
  if(binding==='wheat_class'&&m.reason)return {text:'Класс неясен',note:m.reason}
  if(['protein','moisture','gluten'].includes(binding??'')&&!tradeNumbers(m.quote).length)
    return {text:'Нет значения',note:m.reason??'Продавец не назвал показатель'}
  if(binding==='pickup_point'&&m.quote.includes('?'))return {text:'Уточнить место',note:m.reason??'Адрес в вопросе собеседника'}
  // An amount in an empty price field is never a unit price. Keep the
  // seller's literal words in the linked clips, not in the value column.
  if(isPrice(field))return {text:'Уточнить цену',note:m.reason||
    (scale.test(m.quote)?'Неясно, за тонну или за всю партию':'Сверить сумму и единицу цены')}
  const raw={text:m.quote,note:m.reason||(m.status==='unclear'?'Требует уточнения':'Сверить по записи')}
  if(binding==='callback_words'&&m.status==='unclear'&&/^([а-яё, ]*?)\d{1,2}:\d{2}[.! ]*$/iu.test(m.quote))
    return {text:m.quote.match(/\d{1,2}:\d{2}/u)![0],note:'Уточнить дату и время'}
  const role=binding==='vat'?'percent':binding
  if(role!=='volume'&&role!=='percent')return raw
  if(role==='percent'&&!local){
    const taxes=m.quote.match(/(?<!\p{L})(?:без|с)\s+ндс(?!\p{L})/giu)
    if(taxes?.length===1&&!/(?:не|или|либо|нет|только)\s|[?]/iu.test(m.quote)&&!tradeNumbers(m.quote).some(n=>n.role==='percent'))
      return {text:/^без/iu.test(taxes[0])?'Без НДС':'С НДС',note:'Уточнить НДС'}
  }
  const values=tradeNumbers(m.quote).filter(n=>!n.superseded&&n.role===role)
  if(values.length!==1||/(?:^|\s)(?:не|до|от|около|примерно|минимум|максимум|порядка|больше|меньше|почти|вместо|между)\s/iu.test(m.quote))return raw
  const [v]=values
  if(!(v.value>0)||!Number.isFinite(v.value))return raw
  const amount=formatNumber(v.value)
  if(local&&!tradeNumbers(local).some(n=>n.role===v.role&&n.value===v.value))return {text:'Разные значения',note:'Сверить по записи'}
  if(role==='volume'&&v.unit==='t')return {text:amount+'\u00a0т',note:'Сверить по записи'}
  if(role==='percent'&&/ндс/iu.test(m.quote)&&!/(?:с|без)\s+ндс|включ|сверху/iu.test(m.quote))
    return {text:amount+'\u00a0%',note:'Входит ли в цену?'}
  return raw
}

const noData:Record<string,string>={shipping:'Уточнить отгрузку',price:'Узнать цену',volume:'Уточнить объём',vat:'Уточнить НДС'}
const issueText={replaced:'Собеседник · исправлено',stated:'Собеседник',unclear:'Собеседник · уточнить'}
const terms=/(?:протеин|влажность|клейковина|сорность|масличность|белок|натура)(?!\p{L})/iu

// Unlinked speech is an observation about the conversation, never one
// copy of a price or volume in each row of a multi-lot table.
export function unassigned(call:Call|undefined,fields:Field[]){
  if(!call||call.analysis?.status!=='completed')return []
  const lines=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
  return projectedMentions(call,fields).flatMap(m=>{
    const f=fields.find(field=>field.id===m.field&&field.scope==='item')
    if(!f||m.itemId!=null||m.status==='replaced'||m.source!=='stream'||!quoteSource(lines,m))return []
    if(call.result?.items.some(it=>{
      const fact=it.fields[m.field]
      return fact?.ms===m.ms&&fact.value!=null&&!!fact.quote&&
        (fact.quote.includes(m.quote)||m.quote.includes(fact.quote))
    }))return []
    return [{field:m.field,label:fieldRole(f)===f.id?labels[f.id]??f.label:f.label,quote:m.quote,ms:m.ms,status:m.status}]
  })
}

export function indicators(r:Result|null,call:Call|undefined,item:Item|null,fields:Field[]):Indicator[]{
  const single=r?.items.length===1
  const show=!!call&&call.analysis?.status==='completed'&&!!r&&r.refusal==='active'
  const lines=call?.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')??[]
  const quotes=show?projectedMentions(call,fields).filter(m=>m.source==='stream'&&quoteSource(lines,m)):[]
  const differences=show?compareReadings(call):[]
  const conflicts=call?recognitionConflicts(call):[]
  const output:Indicator[]=[]
  const amount=itemAmount(call,item,fields)
  const quoteRequested=!!itemFact(item,fields,'buyer_quote_request')?.value
  const hasPrice=itemFact(item,fields,'price')?.value!=null
  const hasDelivery=fields.some(f=>fieldRole(f)==='delivered_price')
  if(amount)output.push({id:'offer_amount',label:'Названная сумма',kind:'saved',basis:amount.basis,
    text:formatNumber(amount.rubles)+'\u00a0₽',ms:amount.ms,note:amount.basisLabel,clips:amount.clips})
  for(const field of fields){
    if(!item&&field.scope==='item')continue
    const role=fieldRole(field)??''
    const label=field.id!==role?field.label:
      role==='price'&&hasDelivery?'Цена с места':labels[role]??field.label
    const fact=cell(r,item,field)
    const displayValue=fact.draftRubles??fact.value
    const blocked=quoteRequested&&(role==='price'||role==='vat')
    const mentions=quotes.filter(m=>forField(m,field,item,single)).sort((a,b)=>a.ms-b.ms)
    const clips:Clip[]=[]
    for(const m of mentions)addClip(clips,{ms:m.ms,label:issueText[m.status],text:m.quote,speaker:'user'})
    for(const m of mentions)for(const q of m.related??[])addClip(clips,sourceClip(call,q))
    const active=mentions.filter(m=>m.status!=='replaced')
    const last=mentions.at(-1)
    const candidate=last?.status!=='replaced'?last:undefined
    const difference=candidate&&differences.find(d=>d.field===role&&role!=='quality'&&d.ms===candidate.ms&&
      (d.live===candidate.quote||d.live.includes(candidate.quote)))
    if(difference)clips.push({ms:difference.local.ms,label:'По записи · черновик',text:difference.local.text})
    const base={field,id:field.id,label,clips}
    if(field.id===role&&role==='price'&&fact.value==null&&mentions.length)base.label='Цена'
    if(field.id===role&&role==='vat'&&fact.value==null&&mentions.length)base.label='НДС'
    if(role==='callback_words'&&r?.callbackAt&&r.evidence?.callback?.quote){
      const f=r.evidence.callback
      if(f.ms!=null&&!clips.some(c=>c.ms===f.ms))clips.push({ms:f.ms,text:f.quote!,label:'Перезвон'})
      const disputed=conflicts.some(c=>c.ms===f.ms||f.related?.some(q=>q.ms===c.ms))
      output.push({...base,kind:disputed?'check':'saved',text:new Date(r.callbackAt).toLocaleString('ru-RU',
        {timeZone:call?.schema?.timezone??'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}),
        ms:f.ms,note:disputed?'Сверить время по записи':'По просьбе собеседника'})
    }else if(displayValue!=null){
      for(const clip of evidenceClips(call,fact))addClip(clips,clip)
      const review=provisionalFact(fact)
      output.push({...base,kind:review?'check':'saved',text:factText(field,displayValue),ms:fact.ms,note:factStatus(role,fact)})
    }else if(blocked){
      output.push({...base,kind:'empty',text:'—',note:'Нужен расчёт'})
    }else if(role==='vat'&&!candidate&&last?.status==='replaced'&&last.reason){
      output.push({...base,kind:'check',ms:last.ms,text:'Уточнить НДС',note:last.reason})
    }else if(candidate){
      const heard=role==='volume'&&item&&call&&active.length===1&&!difference?volumeReading(call,item,candidate,fields):undefined
      if(heard)clips.push({ms:heard.local.ms,label:'По записи · черновик',text:heard.local.text})
      const summary=heard?{text:formatNumber(heard.value)+'\u00a0т',note:'Сверить по записи'}:
        observation(field,candidate,difference?.local.text)
      const multiple=conflicts.some(c=>c.ms===candidate.ms&&tradeNumbers(candidate.quote).length>0)||active.some(m=>{
        if(observation(field,m).text===observation(field,candidate).text)return false
        // A tax rate alone neither confirms nor contradicts a later
        // explicit tax mode. Keep both sources one click away.
        if(role==='vat'&&summary.note==='Уточнить НДС'&&/процент|%/iu.test(m.quote)&&
          !/ндс|без|сверх|плюс|отдельно|не\s+/iu.test(m.quote))return false
        return true
      })
      output.push({...base,kind:'check',ms:isPrice(role)?candidate.ms:difference?.local.ms??candidate.ms,...(multiple&&!isPrice(role)?
        {text:'Несколько вариантов',note:'Сверить по записи'}:summary)})
    }else{
      output.push({...base,kind:'empty',text:'—',note:role==='vat'&&hasPrice?'Уточнить НДС':field.required?(noData[role]??'Уточнить'):'Необязательно'})
    }

    clips.sort((a,b)=>a.ms-b.ms)
    // An unassigned acoustic clue can only be shown separately in a single-lot call.
    if(role!=='quality'||!single||!item)continue
    for(const d of differences.filter(d=>d.field==='quality')){
      const term=d.local.text.match(terms)?.[0]
      if(!term)continue
      const numbers=tradeNumbers(d.local.text)
      const simple=numbers.length===1&&numbers[0].role==='other'&&
        numericText(d.local.text).replace(/[.!? ]+$/u,'').endsWith(' '+numbers[0].value)
      output.push({id:'local-'+d.local.ms,label:term[0].toUpperCase()+term.slice(1).toLowerCase(),kind:'check',
        text:simple?formatNumber(numbers[0].value):d.local.text,
        note:simple?'В каких единицах?':'Сверить показатель',ms:d.local.ms,
        clips:[{ms:d.ms,text:d.live,label:'В потоке'},{ms:d.local.ms,text:d.local.text,label:'По записи · черновик'}]})
    }
  }
  return output
}
