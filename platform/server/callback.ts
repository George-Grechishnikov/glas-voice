import type {Call,Config,Fact,Line} from '../shared.ts'
import {appointment,norm,numericText} from './analysis-language.ts'
import {inWindow} from './domain.ts'
import {callRefusal,endConversation,isDoNotCall} from './refusal-language.ts'

export type CallbackRequest=
  |{kind:'none'}
  |{kind:'cancel'|'unclear',reason:string}
  |{kind:'timed',at:string,reason:string,proof:Fact,withinWindow:boolean,explicitDay:boolean}

const request=/(?<!\p{L})(?:(?:пере|по)?звони(?:те)?|перезванивай(?:те)?|набер(?:и|ите)|набирай(?:те)?|свяжи(?:сь|тесь)|созвонимся|перезвонить (?:мне|нам)|(?:можете|можно|давайте) (?:(?:мне|нам|вы) )?(?:(?:пере|по)?звонить|набрать|созвониться))(?!\p{L})/u
const decline=/(?<!\p{L})(?:не (?:нужно |надо |стоит |вздумайте )?(?:(?:мне|нам|сюда|больше|никогда) )*(?:(?:по|пере)?звон|перезван|наб[ие]р|связ|беспокои)|(?:пере|по)?звон\p{L}* (?:больше )?не (?:надо|нужно|стоит)|(?:пере|по)звон(?:ю|им)(?!\p{L})|(?:я |мы )?сам(?:а|и)? набер(?:у|ем)|отмен\p{L}* (?:пере)?звон|не (?:хочу|желаю) (?:больше )?(?:ваших )?звонков)/u
const revoked=/^(?:ну,? )?(?:нет|не надо|не нужно|отмена|передумал[аи]?|отмени(?:те)?|не получится|не смогу|неудобно|не удобно|пока не стоит)[,.! ]*$/u
const corrected=/(?:^|[\s,])(?:нет|ошиб\p{L}*|перепут\p{L}*|точнее|вернее|лучше|вместо|не в|не получится|не смогу|неудобно|не удобно|перенес\p{L}*|в другое время|попозже|позже)(?!\p{L})/u
const askTime=/(?:когда|во сколько|в котор\p{L}* час|како\p{L}* (?:время|день)|уточн\p{L}* (?:время|дату|час)|сколько (?:часов|минут))/u
const callTopic=/перезвон|перезван|позвон|звонок|звонка|связаться|созвон|набрать|набер(?:у|ем)|звонить|звоним/u
const goods=/тонн|цен[аеыу]|рубл|₽|самовывоз|выв[ео]з|забир|забр|отгруз|погруз|достав|процент|%|ндс|продаж|прода[еюмлт]|продать|класс|протеин|влажност|клейковин|склад|урожай/u
const calendar=/(?<!\p{L})(?:сегодня|(?:после)?завтра|понедельник|вторник|сред[ауые]|четверг|пятниц|суббот|воскресень|январ|феврал|март|апрел|ма[еяй](?!\p{L})|июн|июл|август|сентябр|октябр|ноябр|декабр|\d{1,2}[./]\d{1,2}|\d{4}-\d{2}-\d{2}|через (?:(?:\p{L}+|\d+) )?(?:день|дня|дней|недел|месяц))/u
const timeWords=/(?:\d|утром|вечер|позже|потом|обед|полдень|полночь|час|минут|через|днем|ночью|на неделе)/u
const unclear=(reason='Уточните точные дату и время перезвона.'):CallbackRequest=>({kind:'unclear',reason})
const cancel=(reason='Собеседник отменил перезвон.'):CallbackRequest=>({kind:'cancel',reason})
const cite=(l:Line)=>({ms:l.ms,quote:l.text})

// Keep the exact recording clock. The dial timestamp can precede pickup by
// many seconds. Replaying a call tomorrow must yield the same scheduled time.
function reference(call:Call,l:Line){
  const start=Date.parse(call.started)
  const media=call.ended&&call.durationMs>0?Date.parse(call.ended)-call.durationMs:start
  return new Date(Math.max(start,media)+l.ms).toISOString()
}

function timeText(text:string){
  // An explicit replacement inside one answer takes precedence. Without a
  // correction marker, two alternatives cannot produce a booking.
  const sections=text.split(/[,;.]\s*(?:нет,? |лучше |точнее,? |вернее,? )|(?<=не в [\d:]{1,5}),? а (?=в )/u)
  let last=sections.at(-1)!
  const day=sections.slice(0,-1).join(' ').match(/(?<!\p{L})(?:сегодня|(?:после)?завтра)(?!\p{L})/u)
  if(day&&!calendar.test(last)&&!last.includes('через'))last=day[0]+' '+last
  return last.replace(/через полчаса/u,'через 30 минут')
    .replace(/через полтора часа/u,'через 90 минут')
    .replace(/через час(?!\p{L})/u,'через 1 час')
    .replace(/через минуту(?!\p{L})/u,'через 1 минуту')
    .replace(/(?:в )?полдень/u,'в 12:00')
    .replace(/(?:в )?полночь/u,'в 00:00')
    .replace(/в час(?!\p{L})/u,'в 1 час')
}

type Prior={day?:string,clock?:string,evening?:boolean}
const periodOnly=/^(?:ну[, ]+|именно |да[, ]+)?(?:утра|утром|вечера|вечером)[,.! ?]*$/u
const markedPeriod=/(?:утра|утром|вечера|вечером|днем|ночи|ночью)(?!\p{L})/u
function parseTime(text:string,start:string,phone:Config['phone'],prior:Prior){
  const s=timeText(text)
  if(goods.test(s)||/\b\d{6,}\b|\d{1,2}:\d{2}:\d|[а-я]ского времени|по (?:вашему|нашему)/u.test(s))return
  if(/по (?:москве|мск)|московско\p{L}* врем/u.test(s)&&phone.timezone!=='Europe/Moscow')return
  if(/(?<!\p{L})(?:после |раньше |позже |позднее |до |(?:не|кроме) в |примерно|половин|четверт|часа в |если |не знаю|не помню|может быть|наверно|около |между |либо |или |вчера|на следующей|в следующий|не смогу|не получится|неудобно)/u.test(s))return
  const normalized=numericText(s)
  const relative=/через \d+ (?:час|минут)/u.test(normalized)
  if(relative&&((normalized.match(/\d+/gu)??[]).length!==1||calendar.test(s)))return
  if(!relative&&/через /u.test(s)&&!calendar.test(s))return
  if((normalized.match(/(?<!\p{L})(?:в|во|к|на) \d+(?!\d)/gu)??[]).length>1)return
  const day=calendar.test(s)
  // A naked clock answer can follow a question about minutes or the hour.
  const raw=/^(?:ну[, ]+|да[, ]+|нет[, ]+|лучше |давайте )*(\d{1,2}(?: \d{1,2})?)(?: часов?)?[ .!]*$/u.exec(normalized)
  const clock=raw?'в '+raw[1]:s
  let wording=clock
  // SpeechKit can end a phrase between the digits and a daypart, then
  // deliver a separate day after the agent asks for it. Never take the
  // clock from the agent. Only retain PM on a repeat of the same hour.
  if(prior.clock&&!relative){
    const [h,m]=prior.clock.split(':').map(Number)
    const match=s.match(/(?:^|\D)(\d{1,2}):(\d{2})(?!\d)/u)
    if(periodOnly.test(s)){
      if(h===0||h===12)return
      wording='в '+(h%12)+':'+String(m).padStart(2,'0')+' '+s
    }else if(day&&!timeWords.test(numericText(s))&&!markedPeriod.test(s)){
      wording=s+' в '+prior.clock
    }else if(prior.evening&&match&&Number(match[1])===h-12&&Number(match[2])===m&&
        !markedPeriod.test(s)&&!corrected.test(s))wording+=' вечера'
  }
  if(!relative&&!day&&prior.day)wording=prior.day+' '+wording
  const when=appointment(wording,start,phone)
  if(when?.explicitTime)return when
  if(day&&prior.clock&&!/\d+ :|(?<!\p{L})в \d|утро|вечер|обед|час|минут/u.test(normalized)&&when?.explicitDay&&!when.monthOnly)
    return appointment(wording+' в '+prior.clock,start,phone)
  if(!day&&!prior.day&&!relative&&!when){
    // Only a clock without a day rolls over. Never change an explicit
    // "today", a disputed time, or a request that later became overdue.
    const tomorrow=appointment('завтра '+wording,start,phone)
    if(tomorrow?.explicitTime)return {...tomorrow,explicitDay:false}
  }
  return when
}

function advance(when:ReturnType<typeof parseTime>,config:Config):Prior{
  if(!when)return {}
  const at=Temporal.Instant.from(when.utc).toZonedDateTimeISO(config.phone.timezone)
  return {day:when.explicitDay?when.date:undefined,
    clock:when.explicitTime?at.toPlainTime().toString({smallestUnit:'minute'}):undefined,
    evening:when.explicitTime&&at.hour>12}
}

// A caller may reject one time and explicitly ask for a different one.
// Only parse the new request. Keep the unabridged line as evidence.
function afterTimeRestriction(s:string){
  if(!decline.test(s)||isDoNotCall(s)||/если |никогда|другой номер|по номеру/u.test(s))return s
  const marker=/(?:[,;.!]\s*| (?:а|но) )(?:(?:а|но|лучше) )?(?=(?:перезвоните|позвоните|наберите|звоните)(?!\p{L}))/u.exec(s)
  if(!marker)return s
  const before=s.slice(0,marker.index)
  if(!endConversation(before)||!/(?:сейчас|сегодня|завтра|утром|вечером|днем|ночью|после |до |в \d)/u.test(before))return s
  return s.slice(marker.index+marker[0].length)
}

// Follow the user's clock across pause-split transcripts. A model's own
// question can establish the subject, but it never contributes a number.
export function callbackTurn(config:Config,words:string,question:string,prior:string,now=new Date(),
  history:readonly Pick<Line,'text'|'speaker'>[]=[]){
  const s=afterTimeRestriction(norm(words)),q=norm(question),p=norm(prior)
  if(decline.test(s)||revoked.test(s)||goods.test(s)||/если |другой номер|по номеру/u.test(s))return
  const asked=askTime.test(q)&&!goods.test(q)
  const tail=history.slice(-9)
  // Remove the current suffix, including a phrase composed of two finals.
  let start=tail.length,joined=''
  while(start&&joined.length<s.length&&tail[start-1].speaker==='user')
    joined=norm(tail[--start].text+' '+joined)
  const past=tail.slice(0,joined===s?start:tail.length)
  let context=false
  let state:Prior={}
  const anchor=now.toISOString()
  try{
    for(const l of past){
      const a=norm(l.text)
      if(goods.test(a)||decline.test(a)||revoked.test(a)){context=false;state={};continue}
      if(l.speaker!=='user')continue
      if(request.test(a))context=true
      if(context&&(calendar.test(a)||timeWords.test(numericText(a))||periodOnly.test(a))){
        const parsed=parseTime(a,anchor,config.phone,state)
        state=advance(parsed,config)
      }
    }
    const direct=request.test(s)
    if(!direct&&!context&&!(asked&&(callTopic.test(q)||request.test(p))))return
    if(!timeWords.test(numericText(s))&&!calendar.test(s)&&!periodOnly.test(s))
      return direct&&!/позже|потом/u.test(s)?'both':undefined
    if(!context&&asked&&request.test(p))state=advance(parseTime(p,anchor,config.phone,{}),config)
    const when=parseTime(s,anchor,config.phone,state)
    if(!when||when.monthOnly)return direct||asked||context?'both':undefined
    if(!when.explicitTime)return when.explicitDay?'clock':'both'
    if(!inWindow(config,new Date(when.utc)))return 'outside'
    if(!when.explicitDay&&!/через /u.test(s))return 'day'
    return 'complete'
  }catch{return}
}

// The assistant can establish the topic but never provide the date, the
// amount of a delay, a replacement time or permission to schedule a call.
export function callbackRequest(config:Config,call:Call):CallbackRequest{
  try{return readRequest(config,call)}
  catch{return unclear('Не удалось проверить время перезвона. Проверьте запись и часовой пояс.')}
}

function readRequest(config:Config,call:Call):CallbackRequest{
  if(call.status!=='answered')return {kind:'none'}
  if(call.result&&call.result.refusal!=='active')return cancel('Для этого контакта действует запрет на повторный звонок.')
  const refusal=callRefusal(call.transcript)
  if(refusal?.kind==='ban')return cancel('Собеседник попросил больше не звонить.')
  if(refusal?.kind==='stop'||call.result?.conversationDeclined)return cancel('Собеседник попросил закончить разговор.')
  let decision:CallbackRequest={kind:'none'}
  let prior:Prior={}
  let context=false,asked=false
  const sources:Line[]=[]
  for(const l of call.transcript){
    if(l.source==='local'||!l.text.trim())continue
    const raw=norm(l.text)
    if(l.speaker==='assistant'){
      const question=raw.split(/(?<=[.!])\s+/u).at(-1)!
      const schedule=askTime.test(question)&&!goods.test(question)
      asked=schedule&&(callTopic.test(question)||context)
      if(goods.test(question)&&!asked)context=false
      continue
    }
    const qualified=asked
    asked=false
    const s=afterTimeRestriction(raw)
    if(s!==raw){context=false;prior={};sources.length=0}
    const direct=request.exec(s)
    if(decline.test(s)){
      const stopped=cancel('Собеседник отказался от перезвона или свяжется сам.')
      decision=stopped;context=false;prior={};sources.length=0
      continue
    }
    if(!direct&&!qualified&&!context)continue
    if(!direct&&context&&revoked.test(s)){
      decision=cancel()
      context=false;prior={};sources.length=0
      continue
    }
    // The part preceding an imperative may describe a quantity, price or
    // future sale. Do not copy its numbers into the time of the callback.
    const part=direct&&goods.test(s.slice(0,direct.index))?s.slice(direct.index):s
    if(!direct&&goods.test(part)){context=false;continue}
    if(!direct&&!calendar.test(s)&&!timeWords.test(numericText(s))&&!corrected.test(s))continue
    if(!context){prior={};sources.length=0}
    context=true
    sources.push(l)
    if(call.metrics.transcriptTailMs===l.ms&&l.source!=='reviewed'){
      decision=unclear('Реплика о перезвоне прервалась. Прослушайте конец записи.')
      continue
    }
    if(/если |другой номер|по номеру|(?:звоните|наберите|свяжитесь) (?:ему|ей|им|туда|директору|бухгалтеру|менеджеру|начальнику)|\+?\d[\d ()-]{8,}\d/u.test(s.replace(/\d{4}-\d{2}-\d{2}/gu,''))){
      decision=unclear('Уточните условия и адресата перезвона.')
      prior={}
      continue
    }
    if(!Number.isSafeInteger(l.ms)||l.ms<0||!config.phone.timezone||
      ![config.phone.start,config.phone.end].every(v=>/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(v)))
      return unclear('Проверьте время реплики и рабочие часы кампании.')
    const when=parseTime(part,reference(call,l),config.phone,prior)
    if(!when||when.monthOnly||!when.explicitTime){
      prior=when?.explicitDay?{day:when.date}:{}
      decision=unclear()
      continue
    }
    const at=when.utc
    prior=advance(when,config)
    const withinWindow=inWindow(config,new Date(at))
    const related=sources.slice(0,-1).map(cite)
    const proof:Fact={value:at,...cite(l),...(related.length?{related}:{})}
    const date=when.explicitDay?'По просьбе собеседника.':'Дата не названа. Выбрано ближайшее указанное время.'
    // A precise delay is sufficient for scheduling, but not a calendar
    // day stated by the caller. Keep the distinction in the evidence API.
    const explicitDay=when.explicitDay&&sources.some(source=>calendar.test(norm(source.text)))&&
      !sources.some(source=>/через \d+ (?:час|минут)/u.test(numericText(timeText(norm(source.text)))))
    decision={kind:'timed',at,proof,withinWindow,explicitDay,reason:withinWindow?date:date+' Вне часов звонков кампании.'}
  }
  return decision
}
