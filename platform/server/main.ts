import {conversation} from './nexara.ts'
import {readFileSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {withCallback,clearPlan} from './follow-up.ts'
import {byteRange,isolatedWave} from './recording.ts'
import Fastify from 'fastify'
import serveStatic from '@fastify/static'
import {resolve,join} from 'node:path'
import {unlinkSync,writeFileSync,statSync,createReadStream,existsSync} from 'node:fs'
import {z} from 'zod'
import {blockedNumber,pauseNumber,initialize,pool,one,all,write,put,version,snapshot,base,runtime} from './store.ts'
import {ensure,inWindow,ensureGiga,ensureVoice,dialRequest,allowCloudAnalysis,Problem,agro,campaign,validate,knowledgeSchema,readContacts,now,id} from './domain.ts'
import {voiceStatus} from './telephony.ts'
import {analysisKey,state,status,stop,startCall,current,tick,audioPath} from './dialer.ts'
import {initTools,searchKB,validateTools} from './tools.ts'
import {checkedResult,mergeLines,unlocated,recover} from './transcript.ts'
import {verifyResult,analyze} from './analysis.ts'
import {preserveRefusal,saveReanalysis,syncReviewedContact} from './reanalysis.ts'
import {applyContactPlan,planInput} from './contact-stage.ts'
import {repeatLocalReview,reviewAfterCall} from './local-review.ts'
import {analyzeYandex} from './yandex-analysis.ts'
import {styleAvailable} from './live-conversation.ts'
import {changeSchema,eligible,forgetChangedTranscript,readBook,review,reviewTurns,saveBook} from './training.ts'
import {defaultVoice,isCampaignVoice,type Config} from '../shared.ts'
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
 const b=z.object({name:z.string().trim().min(1).max(100),template:z.enum(['agro','procurement','empty','copy']),copyFrom:z.string().optional()}).parse(req.body)
 return write(async q=>{
  const c=b.template==='copy'?(await one('campaigns',b.copyFrom??'',q)).draft:
    b.template==='procurement'?validate(JSON.parse(readFileSync(join(import.meta.dirname,'procurement.json'),'utf8'))):agro()
  if(b.template==='empty')Object.assign(c,{goal:'',instructions:'',manager:'Голосовой помощник',fields:[],rules:[],stages:[]})
  if(!isCampaignVoice(c.phone.voice))c.phone.voice=defaultVoice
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
const contactUpload=z.union([
 z.strictObject({csv:z.string().max(5000000),apply:z.boolean()}),
 z.strictObject({rows:z.array(z.strictObject({
  line:z.number().int().min(1).max(1048576),name:z.string().max(200),phones:z.array(z.string().max(256)).max(20)
 })).min(1).max(20000),apply:z.boolean()})
])
app.post('/api/campaigns/:id/import',async req=>{
 const {id}=ident.parse(req.params)
 const body=contactUpload.parse(req.body)
 return write(async q=>{
  await one('campaigns',id,q)
  const existing=(await q.query("select doc->>'phone' as phone, doc->'alternatePhones' as others from contacts where doc->>'campaignId'=$1",[id]))
   .rows.flatMap(r=>[r.phone,...(r.others??[])])
  const {contacts,...summary}=readContacts('csv' in body?body.csv:body.rows,id,existing)
  if(body.apply&&contacts.length){
   await q.query(`insert into contacts(id,doc) select value->>'id',value from jsonb_array_elements($1::jsonb) on conflict do nothing`,[JSON.stringify(contacts)])
  }
  return {count:contacts.length,...summary,sample:contacts.slice(0,5)}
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
 return startCall(id,b.requestId,b.automatic?'auto':'once',b.version,b.speechkit,b.yandexOnly,!!b.yandexAnalysisConsent,b.gigaVoice,!!b.callbackConsent,!!b.retryConsent)
})
app.post('/api/contacts/:id/plan',async req=>{
 const {id}=ident.parse(req.params)
 const b=planInput.parse(req.body)
 return write(async q=>{
   const c=await one('contacts',id,q)
   const campaign=await one('campaigns',c.campaignId,q)
   const editing=b.stageId!==undefined||b.previousStageAt!==undefined||b.previousStageId!==undefined
   if(editing&&c.lastCallId)ensure(!analyzing.has(c.lastCallId)&&current()!==c.lastCallId,
     'Дождитесь окончания обработки звонка.',409)
   if(b.stageId==='nontarget')ensure(!current(),'Дождитесь окончания звонка.',409)
   const last=editing&&c.lastCallId?await one('calls',c.lastCallId,q):undefined
   if(last)ensure(last.ended,'Дождитесь окончания звонка.',409)
   const job=applyContactPlan(c,b,campaign,last,await blockedNumber(c.phone,q))
   if(b.scheduled){
     if(b.authorizeCallback){
       ensure(job&&job.callId===c.lastCallId&&job.callId===b.callId&&b.previous!==undefined&&c.phone==='sip:labuser'&&
         job.voice&&(job.route==='giga'||job.route==='giga-speechkit'),'Нужен запрос на перезвон с внутренней линии GigaChat.',409)
       const source=last??await one('calls',job.callId,q)
       ensure(source.ended&&source.giga&&source.profile===job.voice&&source.version===b.version&&campaign.version===b.version&&
         source.result?.refusal==='active'&&!source.result.conversationDeclined&&source.contactId===c.id&&source.campaignId===campaign.id&&
         !!source.gigaSpeechkit===(job.route==='giga-speechkit'),'Версия или маршрут разговора изменились.',409)
       ensure(!campaign.paused&&c.attempts<campaign.config.phone.attempts,'Кампания на паузе или достигнут лимит попыток.',409)
       ensure(inWindow(campaign.config,new Date(b.scheduled)),'Выберите время в рабочем окне кампании.')
       ensureGiga(voiceStatus(),'due',job.route==='giga-speechkit',true)
       ensureVoice({...campaign.config,phone:{...campaign.config.phone,voice:job.voice}},voiceStatus())
       c.callbackJob={...job,hold:undefined}
       c.authorizedVersion=campaign.version
       c.paused=false
     }
   }
   await put('contacts',c,q)
   if(b.stageId==='nontarget')await pauseNumber(c.phone,q)
   return c
 })
})
app.post('/api/calls/:id/stop',async req=>{stop(ident.parse(req.params).id);return {ok:true}})
app.route({method:['GET','POST'],url:'/api/calls/:id/training',bodyLimit:1024,handler:async req=>{
 const {id}=ident.parse(req.params)
 const change=req.method==='POST'?changeSchema.parse(req.body):undefined
 return write(async q=>{
  const c=await one('calls',id,q)
  const available=eligible(c)&&existsSync(audioPath(c))&&styleAvailable(await snapshot(c.campaignId,c.version))
  if(!available){
   ensure(!change,'Для этого звонка обучение недоступно.',409)
   return {available:false,turns:[],reason:'Доступно для записанных звонков по стандартному сценарию «Агроцентр» со SpeechKit или GigaAM.'}
  }
  if(change)ensure(!current(),'Дождитесь окончания звонка.',409)
  const book=await readBook(c,q)
  const result=review(book,c,change)
  if(change)await saveBook(c,q,book)
  const related=await q.query(`select doc from calls where doc->>'campaignId'=$1 and doc->>'version'=$2
    and doc->>'profile'=$4 and doc->>'recording'='true' and id<>$3 order by created desc limit 30`,
    [c.campaignId,String(c.version),id,c.profile])
  const others=related.rows.flatMap(({doc})=>{
   if(!eligible(doc)||!existsSync(audioPath(doc)))return []
   const turns=reviewTurns(doc)
   return turns.length?[{id:doc.id,started:doc.started,ms:turns[0].ms,count:turns.length}]:[]
  })
  return {...result,others}
 })
}})
app.get('/api/calls/:id/recording',async(req,reply)=>{
 const c=await one('calls',ident.parse(req.params).id)
 const file=audioPath(c)
 const {channel}=z.object({channel:z.enum(['user','assistant']).optional()}).parse(req.query)
 ensure(c.recording&&existsSync(file),'Записи нет',404)
 const diskSize=statSync(file).size
 ensure(!channel||diskSize<=181*32000+44,'Дорожка слишком велика для разделения.',422)
 const mono=channel?isolatedWave(await readFile(file),channel):undefined
 const size=mono?.length??diskSize
 reply.header('Accept-Ranges','bytes').type('audio/wav')
 if(req.headers.range!==undefined){
   const range=byteRange(size,req.headers.range)
   if(!range)return reply.code(416).header('Content-Range','bytes */'+size).send()
   const {start,end}=range
   reply.code(206).header('Content-Range','bytes '+start+'-'+end+'/'+size).header('Content-Length',end-start+1)
   return reply.send(mono?mono.subarray(start,end+1):createReadStream(file,range))
 }
 return reply.header('Content-Length',size).send(mono??createReadStream(file))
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
  await forgetChangedTranscript(c,q)
  if('before' in b){
    const found=c.transcript.filter(l=>l.speaker===b.speaker&&l.ms===b.ms&&l.text===b.before)
    ensure(found.length===1,'Реплика изменилась. Обновите журнал.',409)
    const line=found[0]
    line.text=b.text
    line.source='reviewed'
    if(b.speaker==='user'&&c.metrics.transcriptTailMs===b.ms)
      c.transcriptState.complete=c.transcriptState.gaps.every(g=>g.reviewed)&&!unlocated(c)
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
  // A corrected transcript invalidates local draft associations, including
  // cross-turn price links. Rebuild them inside this same transaction.
  const refreshed=c.giga&&!c.edited&&before.refusal==='active'&&c.analysis?.model==='local-evidence-v1'?
    reviewAfterCall(config,c):undefined
  if(refreshed){
    c.analysis=refreshed.analysis
    c.analysisAt=now()
  }
  const checked=preserveRefusal(before,refreshed?.result??verifyResult(config,c,before))
  c.result=withCallback(config,c,{...checked,action:'manager_review',callbackAt:null,
    reason:checked.refusal!=='active'||checked.conversationDeclined?checked.reason:c.transcriptState.complete?
      'Текст сверен. Повторно проверьте условия и источники.':'Остались непроверенные фрагменты.'})
  if(latest&&person.planOverride!==id)clearPlan(person)
  await put('calls',c,q)
  await syncReviewedContact(config,person,c,q)
  return {ok:true}
 })
})

// Read-only replay. This executes the same local extraction as hangup,
// without a decoder, revision, campaign update, queue or API provider.
app.get('/api/calls/:id/preview',async req=>{
 const {id}=ident.parse(req.params)
 const call=await one('calls',id)
 ensure(call.ended&&call.giga&&call.source==='platform'&&call.status==='answered'&&
   call.result?.refusal==='active'&&call.transcript.length,'Для проверки нужен завершённый разговор.',409)
 const cfg=await snapshot(call.campaignId,call.version)
 const draft=reviewAfterCall(cfg,call)
 ensure(draft.analysis.status==='completed','Локальный разбор не завершился.',422)
 return {...draft,analysisAt:call.analysisAt??null}
})

app.post('/api/calls/:id/local-review',async req=>{
 const {id}=ident.parse(req.params)
 const {analysisAt}=z.strictObject({analysisAt:z.string().nullable()}).parse(req.body)
 ensure(!analyzing.size&&!current(),'Дождитесь окончания обработки текущего разговора.',409)
 analyzing.add(id)
 try{
   const call=await one('calls',id)
   return await repeatLocalReview(call,analysisAt,audioPath(call),()=>!!current())
 }finally{analyzing.delete(id)}
})

app.post('/api/calls/:id/analyze',async req=>{
 const {id}=ident.parse(req.params)
 const {analysisAt,partial,provider}=z.strictObject({consent:z.literal(true),analysisAt:z.string().nullable(),
   partial:z.boolean().default(false),provider:z.enum(['openai','yandex']).default('openai')}).parse(req.body)
 ensure(!analyzing.has(id),'Разбор уже идёт',409)
 analyzing.add(id)
 try{
  const c=await one('calls',id)
  allowCloudAnalysis(c,provider)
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
  const key=c.yandexOnly?'':analysisKey()
  ensure(c.yandexOnly||key,'Не настроен доступ к разбору',503)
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
  const attempt=c.yandexOnly?await analyzeYandex(cfg,c,undefined,r=>{run.analysis=r})
    :await analyze(cfg,c,key,undefined,r=>{run.analysis=r})
  ensure(run.analysis?.status==='completed',attempt.reason,422)
  return await saveReanalysis(cfg,c,before,attempt,run.analysis)
 }finally{analyzing.delete(id)}
})


app.post('/api/calls/:id/correct',async req=>{
 const {id}=ident.parse(req.params)
 const b=z.object({itemId:z.string().nullable(),field:z.string(),fact:z.object({value:z.union([z.string().max(500),z.number(),z.boolean(),z.null()]),quote:z.string().max(1500).optional(),ms:z.number().optional(),confirmedMs:z.number().optional(),toolCallId:z.string().optional()})}).parse(req.body)
 return write(async q=>{
  const c=await one('calls',id,q)
  ensure(!analyzing.has(id),'Дождитесь завершения разбора.',409)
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
  const corrected=withCallback(config,c,checkedResult(c,preserveRefusal(c.result,verifyResult(config,c,c.result))))
  const checked=b.itemId?corrected.items.find(i=>i.itemId===b.itemId)?.fields:corrected.fields
  ensure(checked?.[field.id]?.value===b.fact.value,
    ['price','delivered_price'].includes(field.id)?'Сверьте партию, сумму и единицу веса с репликой продавца.':'Нет подтверждения этого значения в указанном источнике. Для чисел нужна устная сверка.')
  // Editing one item cannot remove or change a neighbouring offer.
  ensure(c.result.items.every(it=>{
   if(it.itemId===b.itemId)return true
   const other=corrected.items.find(x=>x.itemId===it.itemId)
   return other&&Object.entries(it.fields).every(([k,f])=>other.fields[k]?.value===f.value)
  }),'Проверка затронула другую позицию. Изменения не сохранены.',409)
  c.result=corrected;c.edited=true
  if(person.planOverride!==id){
    person.nextAction=corrected.action
    if(!['schedule_date','callback_evening','retry'].includes(corrected.action)||corrected.refusal!=='active')person.scheduled=null
    if(!person.scheduled&&['schedule_date','callback_evening','retry'].includes(corrected.action))person.nextAction='manager_review'
    person.paused=true;delete person.authorizedVersion
  }
  await put('calls',c,q)
  await syncReviewedContact(config,person,c,q)
  return {ok:true}
 })
})
await app.register(serveStatic,{root:resolve(base,'dist'),index:'index.html'})
app.setNotFoundHandler((_,r)=>r.code(404).send({error:'Адрес не найден'}))
await app.listen({host,port})
const timer=setInterval(()=>void tick(),1000)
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
