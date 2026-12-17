import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {parse} from 'csv-parse/sync'
import {parsePhoneNumberFromString} from 'libphonenumber-js/max'
import type {Action,Config,Contact,Call,Field,Stage,Result,Campaign} from '../shared.ts'
import {campaignVoices,voiceProblem,type VoiceStatus} from '../shared.ts'
export const id=()=>randomUUID()
export const now=()=>new Date().toISOString()
export class Problem extends Error {
  statusCode:number
  constructor(message:string,status=400){super(message);this.statusCode=status}
}
export function ensure(ok:unknown,msg:string,code=400):asserts ok {if(!ok)throw new Problem(msg,code)}
export function ensureVoice(config:Config,status:VoiceStatus){
 const message=voiceProblem(config.phone.voice,status)
 ensure(!message,message,409)
}
export function dialRequest(body:unknown){
 const b=z.strictObject({
  requestId:z.uuid(),version:z.number().int().positive(),consent:z.unknown().optional(),automatic:z.boolean(),
  speechkit:z.boolean().default(false),speechkitConsent:z.uuid().optional(),
  yandexOnly:z.boolean().default(false),yandexConsent:z.uuid().optional()
 }).parse(body)
 ensure(b.consent===true,b.automatic
  ?'Подтвердите согласие на звонок с повторами, запись разговора и оплату голосового сервиса.'
  :'Подтвердите согласие на один звонок, запись разговора и оплату голосового сервиса.')
 // Tie the separate acknowledgement to the existing one-use request ID.
 ensure(b.speechkit?!b.automatic&&b.speechkitConsent===b.requestId:b.speechkitConsent===undefined,
  'Для SpeechKit подтвердите передачу данных и расходы на один тестовый звонок без повторов.')
 ensure(b.yandexOnly?b.speechkit&&b.yandexConsent===b.requestId:b.yandexConsent===undefined,
  'Отдельно подтвердите использование YandexGPT и SpeechKit для этого звонка.')
 return b
}
export function ensureSpeechkit(config:Config,status:VoiceStatus,kind:'once'|'auto'|'due',yandexOnly=false){
 ensure(kind==='once'&&config.phone.voice==='omni','SpeechKit доступен только для одного тестового звонка с Гласом.',409)
 ensure(status.speechkitConfigured,'Проверьте настройку SpeechKit на Mac.',409)
 if(yandexOnly)ensure(status.yandexDialogConfigured,'Проверьте настройку YandexGPT на Mac.',409)
}
export function allowCloudAnalysis(call:Pick<Call,'yandexOnly'>){
 ensure(!call.yandexOnly,'Для этого звонка доступна только локальная проверка. Облачный переразбор отключён.',409)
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
  fields:z.array(z.object({
   id:key,label:text(200),type:z.enum(['text','number','date','datetime','boolean','enum']),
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
   adapter:z.literal('sip-lab'),voice:z.enum(campaignVoices).optional(),callerId:z.string().trim().min(1).max(200),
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
 for(const list of [c.fields,c.stages,c.tools,c.rules,c.knowledge])ensure(new Set(list.map(x=>x.id)).size===list.length,'Повторяется идентификатор')
 for(const f of [...c.fields,...c.stages])ensure(!Object.hasOwn(Object.prototype,f.id),'Зарезервированный идентификатор')
 try{Intl.DateTimeFormat('ru',{timeZone:c.phone.timezone})}catch{throw new Problem('Неизвестный часовой пояс')}
 ensure(c.phone.callerId==='robot','Доступен только подтверждённый Caller ID стенда')
 if(publish) {
  ensure(c.phone.start!==c.phone.end,'Начало и конец рабочего окна должны различаться')
  ensure(c.fields.length&&c.stages.length,'Добавьте поля и этапы воронки')
  for(const f of c.fields)if(f.type==='enum') {
   ensure(f.options?.length,'Перечислите варианты для поля «'+f.label+'»')
   ensure(new Set(f.options).size===f.options.length,'Повторяются варианты для поля «'+f.label+'»')
  }
  for(const r of c.rules){
   ensure(c.fields.some(f=>f.id===r.field)&&(!r.stageId||c.stages.some(s=>s.id===r.stageId)),'Проверьте связи правил с полями и этапами')
   if(!['empty','filled'].includes(r.op))ensure(r.value.trim(),'Укажите значение условия правила')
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
  tools:[],knowledge:[],phone:{adapter:'sip-lab',callerId:'robot',timezone:'Europe/Moscow',start:'09:00',end:'20:00',attempts:3,interval:60,evening:'18:30'}
 }
}
export function campaign(config:Config,version=1):Campaign{
 const time=now()
 return {id:id(),version,created:time,updated:time,config,draft:config,dirty:!version}
}
export function contact(campaignId:string,company:string,phone:string):Contact{
 return {id:id(),campaignId,company,phone,status:'queued',attempts:0,scheduled:null,result:null,lastCallId:null,paused:true}
}
export function readContacts(csv:string,campaignId:string,existing:string[]) {
 const clean=csv.replace(/^\ufeff/,'').trim()
 const first=clean.split(/\r?\n/,1)[0]
 const delimiter=[';',',','\t'].sort((a,b)=>first.split(b).length-first.split(a).length)[0]
 let rows:string[][]
 try{rows=parse(clean,{delimiter,skip_empty_lines:true,trim:true,to_line:20002})}
 catch{throw new Problem('Не удалось разобрать CSV. Проверьте разделители и кавычки.')}
 ensure(rows.length>=2&&rows.length<=20001,'В CSV нужна строка заголовков и от 1 до 20 000 контактов')
 const head=rows.shift()!.map(s=>s.toLowerCase().trim())
 const p=head.findIndex(s=>['номер','телефон','phone','номер телефона','mobile','телефонный номер'].includes(s))
 const company=head.findIndex(s=>['имя','предприятие','организация','название','компания','company','name'].includes(s))
 ensure(p>=0,'В CSV нет столбца «Телефон» или phone')
 const seen=new Set(existing), contacts:Contact[]=[], invalid:number[]=[]
 let duplicates=0
 rows.forEach((row,i)=>{
  const raw=row[p]?.trim()||''
  const number=parsePhoneNumberFromString(raw,{defaultCountry:'RU',extract:false})
  if(!number?.isValid() || number.ext) {invalid.push(i+2);return}
  if(seen.has(number.number)){duplicates++;return}
  seen.add(number.number)
  contacts.push(contact(campaignId,row[company]?.trim().slice(0,200)||'',number.number))
 })
 return {contacts,duplicates,invalid}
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
export function nextContact(c:Config,person:Contact,call:Call):Contact{
 // The contact owns the next step. A missed attempt must not replace the
 // last conversation or relabel its original decision and sources.
 const answered=call.status==='answered' ? call.result : null
 const result=answered??person.result
 let nextAction:Action=call.status==='busy'||call.status==='no_answer' ? 'retry' : answered?.action??'manager_review'
 let scheduled:string|null=null
 if(call.yandexOnly||result && result.refusal!=='active')nextAction='manager_review'
 else if(nextAction==='retry'||nextAction==='schedule_date'||nextAction==='callback_evening'){
   if(person.attempts>=c.phone.attempts)nextAction='manager_review'
   else if(nextAction==='retry')scheduled=nextWindow(c,new Date(Date.now()+c.phone.interval*60_000))
   else if(answered?.callbackAt && Date.parse(answered.callbackAt)>Date.now())scheduled=nextWindow(c,new Date(answered.callbackAt))
   else nextAction='manager_review'
 }
 const paused=person.paused||!scheduled||!person.authorizedVersion||person.phone!=='sip:labuser'
 return {...person,status:call.status,lastCallId:call.id,result,nextAction,scheduled,paused}
}
