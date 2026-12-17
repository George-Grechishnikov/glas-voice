import {conversation} from './nexara.ts'
import {readFileSync} from 'node:fs'
import Fastify from 'fastify'
import serveStatic from '@fastify/static'
import {resolve,join} from 'node:path'
import {unlinkSync,writeFileSync,statSync,createReadStream,existsSync} from 'node:fs'
import {z} from 'zod'
import {initialize,pool,one,all,write,put,version,snapshot,base,runtime} from './store.ts'
import {ensure,ensureVoice,dialRequest,allowCloudAnalysis,Problem,agro,campaign,validate,knowledgeSchema,readContacts,now,id,nextWindow} from './domain.ts'
import {voiceStatus} from './telephony.ts'
import {analysisKey,state,status,stop,startCall,current,tick,audioPath} from './dialer.ts'
import {initTools,searchKB,validateTools} from './tools.ts'
import {checkedResult,mergeLines,unlocated,recover} from './transcript.ts'
import {verifyResult,analyze} from './analysis.ts'
import type {Config} from '../shared.ts'
process.umask(0o077)
const port=Number(process.env.PORT??4343)
const host='127.0.0.1'
const app=Fastify({bodyLimit:9*1024*1024,logger:false})
const unlock=await initialize()
await initTools(pool)
app.addHook('onRequest',async(req,reply)=>{
 const name=req.headers.host
 ensure(name===host+':'+port||name==='localhost:'+port,'Недопустимый адрес',403)
 if(req.headers.origin)ensure(req.headers.origin==='http://'+name,'Запрос с другого сайта запрещён',403)
 if(!['GET','HEAD'].includes(req.method))ensure(req.headers['content-type']?.startsWith('application/json'),'Ожидается JSON',415)
 reply.header('X-Content-Type-Options','nosniff').header('X-Frame-Options','DENY')
 reply.header('Content-Security-Policy',"default-src 'self'; connect-src 'self' wss://streaming.nexara.ru; media-src 'self' blob:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
 if(req.url.startsWith('/api/'))reply.header('cache-control','no-store')
})
app.setErrorHandler((e,req,reply)=>{
 const err=e as Error & {statusCode?:number}
 const statusCode=err.statusCode|| (err instanceof z.ZodError?400:500)
 if(statusCode>=500)console.error('Обработка запроса',req.routeOptions.url,err.name,(err as {code?:string}).code)
 return reply.code(statusCode).send({error:err instanceof Problem?err.message:statusCode===400?'Проверьте входные параметры':statusCode===413?'Файл слишком большой':'Не удалось выполнить операцию. Изменения не подтверждены.'})
})
function safeTools(c:Config){
 try{validateTools(c)}
 catch(e){throw new Problem(e instanceof Error?e.message:'Неверные настройки инструментов')}
}
const ident=z.object({id:z.string().regex(/^[a-zA-Z0-9-]+$/)})
conversation(app)
app.get('/api/state',state)
app.get('/api/phone',()=>status(true))
app.get('/api/campaigns/:id/versions',async req=>{
 const {id}=ident.parse(req.params)
 return (await pool.query('select number,published from versions where campaign=$1 order by number desc',[id])).rows
})
app.get('/api/campaigns/:id/versions/:version',async req=>{
 const {id,version}=ident.extend({version:z.coerce.number().int().positive()}).parse(req.params)
 return snapshot(id,version)
})
app.post('/api/campaigns',async req=>{
 const b=z.object({name:z.string().trim().min(1).max(100),template:z.enum(['agro','empty','copy']),copyFrom:z.string().optional()}).parse(req.body)
 return write(async q=>{
  const c=b.template==='copy'?(await one('campaigns',b.copyFrom??'',q)).draft:
    agro()
  if(b.template==='empty')Object.assign(c,{goal:'',instructions:'',manager:'Голосовой помощник',fields:[],rules:[],stages:[]})
  c.name=b.name
  if(b.template==='copy')c.tools.forEach(t=>t.enabled=false)
  const next=campaign(c,0)
  next.paused=false
  next.config={...next.draft}
  await put('campaigns',next,q)
  return next
 })
})
app.post('/api/campaigns/:id/save',{bodyLimit:16*1024*1024},async req=>{
 const {id}=ident.parse(req.params)
 const b=z.object({config:z.unknown(),updated:z.string(),publish:z.boolean()}).parse(req.body)
 const config=validate(b.config,b.publish)
 if(b.publish)safeTools(config)
 return write(async q=>{
  const c=await one('campaigns',id,q)
  ensure(c.updated===b.updated,'Кампания изменилась в другом окне. Обновите страницу.',409)
  c.draft=config
  c.updated=now()
  c.dirty=!b.publish
  if(b.publish){
    c.config=config;c.version++
    await version(c,q)
    await q.query("update contacts set doc=(doc-'authorizedVersion') || jsonb_build_object('paused',true) where doc->>'campaignId'=$1 and doc ? 'authorizedVersion'",[c.id])
  }
  await put('campaigns',c,q)
  return c
 })
})
app.post('/api/search',{bodyLimit:16*1024*1024},async req=>{
 const b=z.object({config:z.object({knowledge:knowledgeSchema}),query:z.string().max(320)}).parse(req.body)
 try{return {hits:searchKB(b.config as Config,b.query)}}catch(e){throw new Problem(e instanceof Error?e.message:'Проверьте справочник')}
})
app.post('/api/campaigns/:id/import',async req=>{
 const {id}=ident.parse(req.params)
 const {csv,apply}=z.object({csv:z.string().max(5000000),apply:z.boolean()}).parse(req.body)
 return write(async q=>{
  await one('campaigns',id,q)
  const existing=(await q.query("select doc->>'phone' as phone from contacts where doc->>'campaignId'=$1",[id])).rows.map(r=>r.phone)
  const {contacts,duplicates,invalid}=readContacts(csv,id,existing)
  if(apply&&contacts.length){
   await q.query(`insert into contacts(id,doc) select value->>'id',value from jsonb_array_elements($1::jsonb) on conflict do nothing`,[JSON.stringify(contacts)])
  }
  return {count:contacts.length,duplicates,invalid,sample:contacts.slice(0,5)}
 })
})
app.post('/api/campaigns/:id/pause',async req=>{
 const {id}=ident.parse(req.params)
 const b=z.strictObject({paused:z.boolean(),version:z.number().int().nonnegative()}).parse(req.body)
 return write(async q=>{
  const c=await one('campaigns',id,q)
  ensure(c.version===b.version,'Версия кампании изменилась. Обновите страницу и повторите действие.',409)
  // Only gate the scheduler. Do not edit the draft or grant contact permissions.
  if(c.paused!==b.paused){
   if(!b.paused)ensureVoice(c.config,voiceStatus())
   c.paused=b.paused
   await put('campaigns',c,q)
  }
  return c
 })
})
app.post('/api/campaigns/:id/dial',async req=>{
 const {id}=ident.parse(req.params)
 const b=dialRequest(req.body)
 return startCall(id,b.requestId,b.automatic?'auto':'once',b.version,b.speechkit,b.yandexOnly)
})
app.post('/api/contacts/:id/plan',async req=>{
 const {id}=ident.parse(req.params)
 const b=z.object({scheduled:z.iso.datetime().nullable()}).parse(req.body)
 return write(async q=>{
   const c=await one('contacts',id,q)
   ensure(!c.result||c.result.refusal==='active','Контакт находится в базе отказов')
   ensure(!b.scheduled||Date.parse(b.scheduled)>Date.now(),'Укажите время в будущем')
   c.paused=true;delete c.authorizedVersion
   c.nextAction=b.scheduled?'schedule_date':'manager_review'
   c.scheduled=b.scheduled
   await put('contacts',c,q)
   return c
 })
})
app.post('/api/calls/:id/stop',async req=>{stop(ident.parse(req.params).id);return {ok:true}})
app.get('/api/calls/:id/recording',async(req,reply)=>{
 const c=await one('calls',ident.parse(req.params).id)
 ensure(c.recording,'Записи нет',404)
 const file=audioPath(c),size=statSync(file).size
 reply.header('accept-ranges','bytes').type('audio/wav')
 const m=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'')
 if(m){
   const start=Number(m[1]),end=m[2]?Math.min(Number(m[2]),size-1):size-1
   ensure(start<=end&&start<size,'Неверный диапазон',416)
   reply.code(206).header('Content-Range','bytes '+start+'-'+end+'/'+size).header('Content-Length',end-start+1)
   return reply.send(createReadStream(file,{start,end}))
 }
 return reply.header('Content-Length',size).send(createReadStream(file))
})
// Review never dials, runs webhooks, or re-arms scheduled attempts.
const analyzing=new Set<string>()
const common={ms:z.number().int().nonnegative(),listened:z.literal(true)}
const correction=z.union([
 z.strictObject({...common,index:z.number().int().nonnegative(),text:z.string().trim().max(4000),background:z.boolean().default(false)}),
 z.strictObject({...common,speaker:z.enum(['user','assistant']),before:z.string().min(1),text:z.string().trim().min(1).max(4000)})
])
app.post('/api/calls/:id/gap',async req=>{
 const {id}=ident.parse(req.params)
 const b=correction.parse(req.body)
 return write(async q=>{
  const c=await one('calls',id,q)
  ensure(!analyzing.has(id),'Дождитесь завершения разбора',409)
  ensure(c.ended&&c.source==='platform'&&c.recording&&existsSync(audioPath(c))&&c.transcriptState&&c.contactId&&c.result,'Нужен завершённый разговор с аудио')
  const person=await one('contacts',c.contactId,q)
  const latest=person.lastCallId===c.id
  ensure(!current(),'Дождитесь завершения звонка',409)
  await q.query('insert into revisions(call_id,doc) values($1,$2)',[id,{transcript:c.transcript,transcriptState:c.transcriptState,result:c.result,analysis:c.analysis,analysisAt:c.analysisAt}])
  if('before' in b){
    const found=c.transcript.filter(l=>l.speaker===b.speaker&&l.ms===b.ms&&l.text===b.before)
    ensure(found.length===1,'Реплика изменилась. Обновите журнал.',409)
    const line=found[0]
    line.text=b.text
    line.source='reviewed'
    if(c.analysis)c.analysis.mentions=c.analysis.mentions.filter(m=>m.ms!==b.ms||line.speaker!=='user'||line.text.includes(m.quote))
  }else{
    ensure(b.background?!b.text:!!b.text,'Укажите дословный текст или отметьте отсутствие слов')
    const gap=c.transcriptState.gaps[b.index]
    ensure(gap&&!gap.reviewed&&gap.ms===b.ms,'Фрагмент уже проверен или изменился',409)
    if(b.background)gap.background=true
    else c.transcript=mergeLines(c.transcript,[{speaker:gap.speaker,ms:gap.ms,text:b.text,source:'reviewed'}])
    gap.reviewed=true
    c.transcriptState.complete=c.transcriptState.gaps.every(g=>g.reviewed)&&!unlocated(c)
  }
  const config=await snapshot(c.campaignId,c.version)
  const before=c.result
  const checked=verifyResult(config,c,before)
  // Text edits can remove obsolete evidence. They never lift a refusal or
  // create a fresh agreement, release a callback, or change another call.
  if(before.refusal!=='active'&&checked.refusal==='active'){
    checked.refusal=before.refusal
    checked.evidence={...checked.evidence,refusal:before.evidence?.refusal}
    checked.reason='Прежний отказ сохранён. Проверьте исправление вручную.'
  }
  c.result={...checked,action:'manager_review',callbackAt:null,
    reason:checked.refusal!=='active'?checked.reason:c.transcriptState.complete?
      'Текст сверен. Повторно проверьте условия и источники.':'Остались непроверенные фрагменты.'}
  if(latest){
    person.result=c.result
    person.nextAction='manager_review'
    person.paused=true;person.scheduled=null;delete person.authorizedVersion
    await put('contacts',person,q)
  }
  if(c.result.refusal!=='active'){
    await q.query("update contacts set doc=(doc-'authorizedVersion') || jsonb_build_object('paused',true,'scheduled',null,'nextAction','manager_review') where doc->>'phone'=$1",[c.phone])
  }
  await put('calls',c,q)
  return {ok:true}
 })
})

app.post('/api/calls/:id/analyze',async req=>{
 const {id}=ident.parse(req.params)
 const {analysisAt,partial}=z.strictObject({consent:z.literal(true),analysisAt:z.string().nullable(),partial:z.boolean().default(false)}).parse(req.body)
 ensure(!analyzing.has(id),'Разбор уже идёт',409)
 analyzing.add(id)
 try{
  const c=await one('calls',id)
  allowCloudAnalysis(c)
  ensure(c.ended&&c.contactId&&c.source==='platform'&&c.status==='answered'&&c.transcript.some(l=>l.speaker==='user'),'Нет реплик собеседника')
  ensure(c.transcriptState&&c.recording&&existsSync(audioPath(c)),'Для сверки нужна исходная запись')
  const incomplete=!c.transcriptState.complete
  ensure(partial===incomplete,'Статус проверки изменился. Откройте звонок заново.',409)
  if(incomplete)ensure(c.analysis?.status!=='completed'&&!c.result?.items.length&&!c.result?.stageId&&
   !c.result?.callbackAt&&!Object.values(c.result?.fields??{}).some(f=>f.value!=null),
   'Предварительный разбор уже есть. Сначала проверьте запись и пропуски.',409)
  ensure(c.result?.action==='manager_review'&&c.result.refusal==='active'&&!c.edited,'Повторный разбор этой карточки недоступен')
  ensure((c.analysisAt??null)===analysisAt&&(await one('contacts',c.contactId)).lastCallId===id,'Обновите карточку контакта',409)
  const cfg=await snapshot(c.campaignId,c.version)
  const key=analysisKey()
  ensure(key,'Не настроен доступ к разбору',503)
  const before=JSON.stringify(c.transcriptState)
  if(c.transcriptState.secondStatus!=='processed'||c.transcriptState.local!=='processed'){
   await recover(c,audioPath(c),new AbortController().signal)
  }
  const unchanged=async()=>{
   const current=await one('calls',id)
   return current.analysisAt===c.analysisAt&&!current.edited&&JSON.stringify(current.transcriptState)===before&&
     (await one('contacts',c.contactId!)).lastCallId===id
  }
  ensure(await unchanged(),'Запись изменилась во время локальной проверки',409)
  const run:Pick<typeof c,'analysis'>={}
  const attempt=await analyze(cfg,c,key,undefined,r=>{run.analysis=r})
  ensure(run.analysis?.status==='completed',attempt.reason,422)
  const result=checkedResult(c,attempt)
  const hadFacts=c.result.stageId||c.result.items.length||c.result.callbackAt||Object.values(c.result.fields).some(f=>f.value!==null)
  ensure(!hadFacts||result.refusal!=='active'||result.stageId||result.items.length||result.callbackAt||
    Object.values(result.fields).some(f=>f.value!==null),'Новых подтверждённых фактов нет. Прежняя карточка сохранена.',422)
  return await write(async q=>{
   const live=await one('calls',id,q)
   const person=await one('contacts',c.contactId!,q)
   ensure(person.lastCallId===id&&!live.edited&&live.analysisAt===c.analysisAt&&JSON.stringify(live.transcriptState)===before&&
    JSON.stringify(live.transcript)===JSON.stringify(c.transcript),'Во время разбора данные изменились',409)
   await q.query('insert into revisions(call_id,doc) values($1,$2)',[id,{result:live.result,analysis:live.analysis,analysisAt:live.analysisAt,transcriptState:live.transcriptState}])
   live.result=result;live.analysisAt=now();live.analysis=run.analysis;live.transcriptState=c.transcriptState
   person.result=result
   person.nextAction=result.action
   person.paused=true;delete person.authorizedVersion
   person.scheduled=result.refusal==='active'&&['schedule_date','callback_evening'].includes(result.action)
    && result.callbackAt&&Date.parse(result.callbackAt)>Date.now()?nextWindow(cfg,new Date(result.callbackAt)):null
   if(!person.scheduled&&['schedule_date','callback_evening'].includes(result.action))person.nextAction='manager_review'
   await put('calls',live,q);await put('contacts',person,q)
   return {ok:true}
  })
 }finally{analyzing.delete(id)}
})


app.post('/api/calls/:id/correct',async req=>{
 const {id}=ident.parse(req.params)
 const b=z.object({itemId:z.string().nullable(),field:z.string(),fact:z.object({value:z.union([z.string().max(500),z.number(),z.boolean(),z.null()]),quote:z.string().max(1500).optional(),ms:z.number().optional(),confirmedMs:z.number().optional(),toolCallId:z.string().optional()})}).parse(req.body)
 return write(async q=>{
  const c=await one('calls',id,q)
  ensure(c.ended&&c.result&&c.contactId,'Для исправления нужен завершённый разговор')
  const config=await snapshot(c.campaignId,c.version)
  const field=config.fields.find(f=>f.id===b.field && f.scope===(b.itemId?'item':'contact'))
  ensure(field,'Поле отсутствует в версии звонка')
  const person=await one('contacts',c.contactId,q)
  ensure(person.lastCallId===id,'У контакта уже есть более свежий звонок',409)
  const target=b.itemId?c.result.items.find(i=>i.itemId===b.itemId)?.fields:c.result.fields
  ensure(target,'Позиция не найдена')
  await q.query('insert into revisions(call_id,doc) values($1,$2)',[id,c.result])
  target[field.id]=b.fact
  const corrected=checkedResult(c,verifyResult(config,c,c.result))
  const checked=b.itemId?corrected.items.find(i=>i.itemId===b.itemId)?.fields:corrected.fields
  ensure(checked?.[field.id]?.value===b.fact.value,'Нет подтверждения этого значения в указанном источнике. Для чисел нужна устная сверка.')
  // Editing one item cannot remove or change a neighbouring offer.
  ensure(c.result.items.every(it=>{
   if(it.itemId===b.itemId)return true
   const other=corrected.items.find(x=>x.itemId===it.itemId)
   return other&&Object.entries(it.fields).every(([k,f])=>other.fields[k]?.value===f.value)
  }),'Проверка затронула другую позицию. Изменения не сохранены.',409)
  c.result=corrected;c.edited=true
  person.result=corrected
  person.nextAction=corrected.action
  if(!['schedule_date','callback_evening','retry'].includes(corrected.action)||corrected.refusal!=='active')person.scheduled=null
  if(!person.scheduled&&['schedule_date','callback_evening','retry'].includes(corrected.action))person.nextAction='manager_review'
  person.paused=true;delete person.authorizedVersion
  await put('calls',c,q);await put('contacts',person,q)
  return {ok:true}
 })
})
await app.register(serveStatic,{root:resolve(base,'dist'),index:'index.html'})
app.setNotFoundHandler((_,r)=>r.code(404).send({error:'Адрес не найден'}))
await app.listen({host,port})
const timer=setInterval(()=>void tick(),5000)
const pidFile=resolve(runtime,'server.pid')
writeFileSync(pidFile,String(process.pid),{mode:0o600})
console.log('Глас · http://'+host+':'+port)
async function shutdown(){
 clearInterval(timer)
 const call=current()
 if(call)stop(call)
 await app.close()
 for(let n=0;n<60&&current();n++)await new Promise(r=>setTimeout(r,150))
 unlock();await pool.end();unlinkSync(pidFile)
}
for(const s of ['SIGINT','SIGTERM'])process.once(s,()=>void shutdown())
