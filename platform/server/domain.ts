import { ruleProblem } from '../field-rules.ts'
import { fieldRole, roleProblem } from '../field-roles.ts'
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {parse} from 'csv-parse/sync'
import {parsePhoneNumberFromString} from 'libphonenumber-js/max'
import type {Action,Config,Contact,Call,Field,Stage,Result,Campaign} from '../shared.ts'
import {campaignVoices,defaultVoice,isCampaignVoice,voiceProblem,type VoiceStatus,contactColumns,type ContactRow} from '../shared.ts'
export const id=()=>randomUUID()
export const now=()=>new Date().toISOString()
export class Problem extends Error {
  statusCode:number
  constructor(message:string,status=400){super(message);this.statusCode=status}
}
export function ensure(ok:unknown,msg:string,code=400):asserts ok {if(!ok)throw new Problem(msg,code)}
export function ensureVoice(config:Config,status:VoiceStatus):asserts config is Config&{phone:{voice:typeof campaignVoices[number]}}{
 const message=voiceProblem(config.phone.voice,status)
 ensure(!message,message,409)
}
export function dialRequest(body:unknown){
 const b=z.strictObject({
  transport:z.literal('t2').optional(),
  requestId:z.uuid(),version:z.number().int().positive(),consent:z.unknown().optional(),automatic:z.boolean(),
  giga:z.boolean().default(false),retryConsent:z.uuid().optional(),callbackConsent:z.uuid().optional(),gigaConsent:z.uuid().optional(),gigaVoice:z.enum(campaignVoices).optional(),
  speechkit:z.boolean().default(false),speechkitConsent:z.uuid().optional(),
  yandexOnly:z.boolean().default(false),yandexConsent:z.uuid().optional(),yandexAnalysisConsent:z.uuid().optional()
 }).parse(body)
 ensure(b.consent===true,b.automatic
  ?'Подтвердите согласие на звонок с повторами, запись разговора и оплату голосового сервиса.'
  :'Подтвердите согласие на один звонок, запись разговора и оплату голосового сервиса.')
 // Retry consent is scoped to this batch, separately from a seller's
 // requested callback. Reusing the one-shot route consent cannot start it.
 ensure(b.giga&&b.automatic?b.retryConsent===b.requestId:b.retryConsent===undefined,
  'Повторы при занятости или недозвоне требуют отдельного согласия для этого запуска GigaChat.')
 ensure(b.giga?!b.yandexOnly&&b.gigaConsent===b.requestId&&isCampaignVoice(b.gigaVoice)
  :b.gigaConsent===undefined&&b.gigaVoice===undefined,
  'Подтвердите выбранный голос и передачу текста в GigaChat для этого запуска.')
 ensure(b.callbackConsent===undefined||b.giga&&b.callbackConsent===b.requestId,
  'Разрешение на один перезвон должно относиться к выбранному звонку GigaChat.')
 // Tie the separate acknowledgement to the existing one-use request ID.
 ensure(b.speechkit?(!b.automatic||b.giga)&&b.speechkitConsent===b.requestId:b.speechkitConsent===undefined,
  'Для SpeechKit подтвердите передачу данных и расходы для этого запуска.')
 ensure(b.yandexOnly?b.speechkit&&b.yandexConsent===b.requestId:b.yandexConsent===undefined,
  'Отдельно подтвердите использование YandexGPT и SpeechKit для этого звонка.')
 ensure(b.yandexAnalysisConsent===undefined||b.yandexOnly&&b.yandexAnalysisConsent===b.requestId,
  'Подтверждение разбора Яндексом должно относиться к этому звонку.')
 ensure(!b.transport || !b.automatic && !b.callbackConsent && b.giga && b.gigaVoice==='omni' && b.speechkit,
  'Т2 поддерживает только один звонок Гласа через SpeechKit и GigaChat Pro без перезвонов.')
 return b
}
export function ensureSpeechkit(config:Config,status:VoiceStatus,kind:'once'|'auto'|'due',yandexOnly=false,callback=false,retry=false){
 ensure((kind==='once'||!yandexOnly&&(kind==='due'&&callback||retry))&&isCampaignVoice(config.phone.voice),'Проверьте выбранный голос и разрешение на звонок через SpeechKit.',409)
 ensure(status.speechkitConfigured,'Проверьте настройку SpeechKit.',409)
 if(yandexOnly)ensure(status.yandexDialogConfigured,'Проверьте настройку YandexGPT.',409)
}
export function ensureGiga(status:VoiceStatus,kind:'once'|'auto'|'due',speechkit=false,callback=false,retry=false){
 ensure(kind==='once'||kind==='due'&&callback||retry,'Для автоматического звонка GigaChat нужно отдельное разрешение.',409)
 if(speechkit)ensure(status.speechkitConfigured,'Проверьте настройку SpeechKit.',409)
 else ensure(status.gigaamConfigured,'Проверьте установку локальной модели GigaAM-v4.',409)
 ensure(status.gigaChatConfigured,'Проверьте настройки GigaChat.',409)
}
export function allowCloudAnalysis(call:Pick<Call,'yandexOnly'|'giga'>,provider:'openai'|'yandex'='openai'){
 ensure(!call.giga,'Для пробы с GigaChat доступна только локальная проверка.',409)
 ensure(!!call.yandexOnly===(provider==='yandex'),'Провайдер разбора не совпадает с выбранным для этого разговора.',409)
}
const key=z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,62}$/)
const hour=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const ident=z.string().regex(/^[\w-]{1,70}$/)
const kbBytes=6*1024*1024
export const knowledgeSchema=z.array(z.object({
 id:ident,name:z.string().min(1).max(240),format:z.enum(['csv','md','json']),
 content:z.string().min(1).max(kbBytes).refine(s=>!s.includes('\0'))
})).max(64).refine(docs=>docs.reduce((size,d)=>size+Buffer.byteLength(d.content),0)<=kbBytes)

// Drafts keep unfinished editable strings but retain valid IDs, data types,
// structural limits and the same restrictions on the outgoing line.
function configSchema(publish:boolean) {
 const text=(max:number)=>publish ? z.string().trim().min(1).max(max) : z.string().max(max)
 const clock=publish ? hour : hour.or(z.literal(''))
 const toolName=publish ? z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/) : z.string().max(64)
 return z.object({
  name:text(100),manager:text(150),goal:text(2000),instructions:text(12000),
  crmBlocks:z.array(z.object({
    id:ident,title:z.string().trim().min(1).max(80),fields:z.array(key).min(1).max(6)
  })).max(20).optional(),
  fields:z.array(z.object({
   id:key,label:text(200),role:key.optional(),question:z.string().trim().max(160).optional(),type:z.enum(['text','number','date','datetime','boolean','enum']),
   options:z.array(text(200)).max(50).optional(),scope:z.enum(['item','contact']),required:z.boolean()
  })).max(80),
  stages:z.array(z.object({id:key,label:text(200),description:z.string().max(800)})).max(30),
  rules:z.array(z.object({
   id:ident,field:publish?key:key.or(z.literal('')),op:z.enum(['filled','empty','gt','lt','eq']),
   value:z.string().max(200),stageId:z.string().max(63),
   action:z.enum(['complete','manager_review','retry','callback_evening','schedule_date'])
  })).max(100),
  tools:z.array(z.object({
   id:ident,name:toolName,description:z.string().max(800),
   method:z.enum(['GET','POST','PUT','PATCH']),url:text(2048),
   parameters:z.record(z.string(),z.unknown()),secretName:z.string().max(64),
   secretHeader:z.string().max(62),confirmationPath:z.string().max(400),
   refreshTool:z.string().max(80),enabled:z.boolean(),trigger:z.enum(['live','after']).optional()
  })).max(64),
  knowledge:knowledgeSchema,
  phone:z.object({
   adapter:z.literal('sip-lab'),voice:publish?z.enum(campaignVoices):z.enum(campaignVoices).optional(),callerId:z.string().trim().min(1).max(200),
   timezone:z.string().trim().min(1).max(200),start:clock,end:clock,evening:clock,
   attempts:z.number().int().min(publish?1:0).max(10),interval:z.number().int().min(publish?1:0).max(43200)
  })
 })
}
export const schema=configSchema(true)
const draftSchema=configSchema(false)
export function validate(data:unknown,publish=true):Config {
 const res=(publish?schema:draftSchema).safeParse(data)
 if(!res.success) throw new Problem('Проверьте заполнение полей. Ошибка в разделе '+res.error.issues[0].path.join(' → '))
 const c=res.data
 for(const list of [c.fields,c.stages,c.tools,c.rules,c.knowledge,c.crmBlocks??[]])ensure(new Set(list.map(x=>x.id)).size===list.length,'Повторяется идентификатор')
 const blockNames=new Set(['основные'])
 for(const block of c.crmBlocks??[]){
  const title=block.title.normalize('NFKC').trim().toLowerCase().replaceAll('ё','е').replace(/\s+/gu,' ')
  ensure(!blockNames.has(title),'Повторяется название блока CRM.')
  blockNames.add(title)
  ensure(new Set(block.fields).size===block.fields.length,'Поле повторяется в блоке CRM.')
  ensure(block.fields.every(id=>c.fields.some(f=>f.id===id)),'В блоке CRM есть удалённое поле.')
 }
 for(const f of [...c.fields,...c.stages])ensure(!Object.hasOwn(Object.prototype,f.id),'Зарезервированный идентификатор')
 try{Intl.DateTimeFormat('ru',{timeZone:c.phone.timezone})}catch{throw new Problem('Неизвестный часовой пояс')}
 ensure(c.phone.callerId==='robot','Доступен только подтверждённый Caller ID стенда')
 if(publish) {
  ensure(c.phone.start!==c.phone.end,'Начало и конец рабочего окна должны различаться')
  ensure(c.fields.length&&c.stages.length,'Добавьте поля и этапы воронки')
  const conflict=roleProblem(c.fields)
  ensure(!conflict,conflict)
  // Pin inferred roles when a newly created field is published. Later
  // caption edits must not change its role or the original field id.
  for(const f of c.fields){
   const role=fieldRole(f)
   if(!f.role&&role&&f.id!==role)f.role=role
  }
  for(const f of c.fields)if(f.type==='enum') {
   ensure(f.options?.length,'Перечислите варианты для поля «'+f.label+'»')
   ensure(new Set(f.options).size===f.options.length,'Повторяются варианты для поля «'+f.label+'»')
  }
  for(const r of c.rules){
   ensure(c.fields.some(f=>f.id===r.field)&&(!r.stageId||c.stages.some(s=>s.id===r.stageId)),'Проверьте связи правил с полями и этапами')
   if(!['empty','filled'].includes(r.op))ensure(r.value.trim(),'Укажите значение условия правила')
   const problem=ruleProblem(c.fields.find(f=>f.id===r.field)!,r)
   ensure(!problem,problem)
  }
  const names=new Set(['search_kb','end_call'])
  for(const tool of c.tools) {
   ensure(!names.has(tool.name),'Повторяющееся или зарезервированное имя инструмента «'+tool.name+'»')
   names.add(tool.name)
   if(tool.trigger==='after')ensure(tool.method==='POST','Webhook после звонка требует POST')
   else ensure(tool.description.trim(),'Опишите, когда робот должен использовать «'+tool.name+'»')
  }
 }
 return c
}
export function agro():Config {
 const field=(id:string,label:string,type:Field['type']='text',required=true):Field=>({id,label,type,scope:'item',required})
 const stage=(id:string,label:string,description:string):Stage=>({id,label,description})
 return {
  name:'Агро-закупки',manager:'Менеджер по закупкам',goal:'Узнать, какую продукцию хозяйство готово продать, и уточнить условия по каждой партии.',
  instructions:'Представься голосовым ИИ-помощником по закупке зерна. Уточни, удобно ли сейчас говорить. Спроси, какие культуры есть в продаже. По каждой партии отдельно уточняй объём, цену за тонну, НДС, качество и отгрузку. Перепроверь вслух ключевые цифры. Если продукции пока нет, узнай срок следующего контакта. При отказе прекрати опрос.',
  fields:[field('culture','Культура'),field('volume','Объём, т','number'),field('price','Цена, ₽/т','number'),field('vat','НДС'),field('quality','Качество'),field('shipping','Отгрузка'),{id:'sale_date',scope:'contact',label:'Срок продажи',type:'date',required:false}],
  stages:[stage('nontarget','Нецелевой','Хозяйство не производит и не продаёт сельхозпродукцию.'),stage('empty','Целевой без товара','Продукции сейчас нет, срок продажи неизвестен.'),stage('later','Будет продавать позже','Продажа ожидается после уборки или в названную дату.'),stage('evening','Перезвонить вечером','Собеседник попросил перезвонить вечером.'),stage('offer','Есть товар — узнаём цены','Продавец сообщил, что продукция есть. Собрать условия по каждой позиции.')],
  rules:[{id:'check_price',field:'price',op:'empty',value:'',stageId:'offer',action:'manager_review'}],
  tools:[],knowledge:[],phone:{adapter:'sip-lab',voice:defaultVoice,callerId:'robot',timezone:'Europe/Moscow',start:'09:00',end:'20:00',attempts:3,interval:60,evening:'18:30'}
 }
}
export function campaign(config:Config,version=1):Campaign{
 const time=now()
 return {id:id(),version,created:time,updated:time,config,draft:config,dirty:!version}
}
export function contact(campaignId:string,company:string,phone:string):Contact{
 return {id:id(),campaignId,company,phone,status:'queued',attempts:0,scheduled:null,result:null,lastCallId:null,paused:true}
}
function csvContacts(csv:string):ContactRow[] {
 const clean=csv.replace(/^\ufeff/,'')
 const first=clean.trimStart().split(/\r?\n/,1)[0]
 const delimiter=[';',',','\t'].sort((a,b)=>first.split(b).length-first.split(a).length)[0]
 const lines:number[]=[]
 let rows:string[][]
 try{rows=parse(clean,{delimiter,skip_empty_lines:true,trim:true,to:20002,
  on_record(record,context){lines.push(context.lines);return record}})}
 catch{throw new Problem('Не удалось разобрать CSV. Проверьте разделители и кавычки.')}
 ensure(rows.length>=2&&rows.length<=20001,'В CSV нужна строка заголовков и от 1 до 20 000 контактов')
 const {phones,name}=contactColumns(rows.shift()!.entries())
 ensure(phones.length,'В CSV нет столбца «Телефон» или phone')
 ensure(phones.length<=20,'В таблице больше 20 столбцов с телефонами')
 return rows.map((record,i)=>({
  line:lines[i+1],name:name===undefined?'':record[name],phones:phones.map(i=>record[i].trim()).filter(Boolean)
 }))
}

export function readContacts(source:string|ContactRow[],campaignId:string,existing:string[]) {
 const rows=typeof source==='string'?csvContacts(source):source
 const seen=new Set(existing),contacts:Contact[]=[],invalid=new Set<number>()
 const owners=new Map<string,{name:string,lines:Set<number>,conflict:boolean}>()
 const normalized=rows.map(({name,line,phones})=>{
  const valid:string[]=[]
  const identity=name.trim().toLowerCase().replace(/\s+/gu,' ')
  if(!phones.length)invalid.add(line)
  for(const raw of phones){
   const number=parsePhoneNumberFromString(raw.trim(),{defaultCountry:'RU',extract:false})
   if(!number?.isValid()||number.ext){invalid.add(line);continue}
   const phone=number.number
   valid.push(phone)
   const owner=owners.get(phone)
   if(!owner)owners.set(phone,{name:identity,lines:new Set([line]),conflict:false})
   else{
    owner.lines.add(line)
    if(identity!==owner.name)owner.conflict=true
   }
  }
  return {name,valid}
 })
 // Check the whole file before assigning a number. A shared phone must
 // never be attached to a person simply because they appeared first.
 const conflicts=[...owners.values()].filter(o=>o.conflict).map(o=>[...o.lines])
 let duplicates=0,numbers=0
 for(const {name,valid} of normalized){
  const available:string[]=[]
  for(const phone of valid){
   if(owners.get(phone)!.conflict)continue
   if(seen.has(phone)){duplicates++;continue}
   seen.add(phone)
   available.push(phone)
  }
  if(!available.length)continue
  const person=contact(campaignId,name.trim().slice(0,200),available[0])
  // Extra numbers are reference data, never separate jobs.
  if(available.length>1)person.alternatePhones=available.slice(1)
  numbers+=available.length
  contacts.push(person)
 }
 return {contacts,numbers,duplicates,invalid:[...invalid],conflicts}
}
export function inWindow(config:Config,time:Date){
 const {start,end,timezone}=config.phone
 const clock=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(time)
 return start<end?clock>=start&&clock<end:clock>=start||clock<end
}
export function nextWindow(c:Config,from:Date){
 const date=new Date(from)
 if(inWindow(c,date))return date.toISOString()
 date.setUTCSeconds(0,0)
 const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:c.phone.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
 for(let i=0;i<60*50;i++){
  date.setUTCMinutes(date.getUTCMinutes()+1)
  if(fmt.format(date)===c.phone.start)return date.toISOString()
 }
 throw new Problem('Не найдено ближайшее рабочее окно')
}
export function review(reason:string):Result{return {action:'manager_review',refusal:'active',reason,stageId:null,callbackAt:null,fields:{},items:[]}}
// The manager's stage belongs to the contact. Bind it to a new attempt
// without treating a ring, busy signal or broken connection as a new deal.
export function stageForAttempt(person:Contact,callId:string){
 const manual=person.stageOverride
 return manual&&manual.callId===person.lastCallId?{...manual,callId}:undefined
}
// An unanswered attempt carries no new business facts. Retry authorization
// is independent of the last conversation and of any requested callback.
export function gigaRetry(c:Config,person:Contact,call:Call):Contact['retryJob']{
 if(!call.giga||call.retryOptIn!==true||call.callbackFrom||call.yandexOnly||call.source!=='platform'||
    call.status!=='busy'&&call.status!=='no_answer'||!isCampaignVoice(call.profile)||!call.ended||
    call.error||call.result||call.metrics.sessionInterrupted||call.transcript.length||
    person.id!==call.contactId||person.campaignId!==call.campaignId||person.lastCallId!==call.id||
    person.phone!=='sip:labuser'||person.phone!==call.phone||person.paused||person.planOverride||
    person.callbackJob||person.authorizedVersion!==call.version||!call.version||
    person.attempts<1||person.attempts>=c.phone.attempts||
    person.result&&(person.result.refusal!=='active'||person.result.conversationDeclined))return
 const ended=Date.parse(call.ended)
 if(!Number.isFinite(ended))return
 const scheduled=nextWindow(c,new Date(ended+c.phone.interval*60_000))
 return {callId:call.id,voice:call.profile,route:call.gigaSpeechkit?'giga-speechkit':'giga',scheduled}
}
export function nextContact(c:Config,person:Contact,call:Call):Contact{
 // The contact owns the next step. A missed attempt must not replace the
 // last conversation or relabel its original decision and sources.
 const answered=call.status==='answered' ? call.result : null
 const conversation=call.status==='answered'&&(
   call.transcript.some(l=>l.speaker==='user'&&l.source!=='local'&&l.text.trim())||
   !!answered&&(answered.refusal!=='active'||answered.conversationDeclined))
 const result=conversation?answered??person.result:person.result??answered
 let nextAction:Action=call.status==='busy'||call.status==='no_answer' ? 'retry' : answered?.action??'manager_review'
 const retryJob=gigaRetry(c,person,call)
 let scheduled:string|null=retryJob?.scheduled??null
 if(retryJob)nextAction='retry'
 else if(result && (result.refusal!=='active'||result.conversationDeclined))nextAction='manager_review'
 else if(call.giga||call.yandexOnly){
   // Only planCallback may authorize an appointment. A fully checked
   // conversation can finish without a callback or another review task.
   nextAction=conversation&&answered?.action==='complete'?'complete':'manager_review'
 }
 else if(nextAction==='retry'||nextAction==='schedule_date'||nextAction==='callback_evening'){
   if(person.attempts>=c.phone.attempts)nextAction='manager_review'
   else if(nextAction==='retry')scheduled=nextWindow(c,new Date(Date.now()+c.phone.interval*60_000))
   // Only planCallback may schedule a requested time, without rounding it to a different day.
   else nextAction='manager_review'
 }
 const paused=person.paused||!scheduled||!person.authorizedVersion||person.phone!=='sip:labuser'
 const next={...person,status:call.status,lastCallId:call.id,result,nextAction,scheduled,paused}
 if(conversation){
   delete next.stageOverride
   delete next.stageUpdatedAt
 }else if(person.stageOverride)next.stageOverride=stageForAttempt(person,call.id)
 if(retryJob)next.retryJob=retryJob
 else delete next.retryJob
 if(result&&(result.refusal!=='active'||result.conversationDeclined)){
   delete next.authorizedVersion
   delete next.callbackJob
 }
 return next
}
