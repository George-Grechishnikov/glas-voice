import {GrainMemory} from './grain.ts'
import {loadPrices} from './prices.ts'
import {callerTerms,checkedReply} from './terms.ts'
import {gigaChat} from './gigachat.ts'
import type {FastifyInstance} from 'fastify'
import {z} from 'zod'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

export function conversation(app:FastifyInstance){
 app.post('/api/dialog',async(req,res)=>{
  const {messages,task,key,provider,grain}=z.object({
   grain:z.boolean().default(false),
   provider:z.enum(['openai','giga']).default('openai'),
   key:z.string().max(1024).default(''),
   messages:z.array(z.object({role:z.enum(['user','assistant']),content:z.string().min(1).max(2000)})).min(1).max(24),
   task:z.string().max(2000)
  }).parse(req.body)
  const controller=new AbortController()
  res.raw.on('close',()=>controller.abort())
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])
  const giga=provider==='giga'
  const name=giga?'GigaChat':'OpenAI'
  if(!(giga?/^[a-zA-Z0-9+/=_-]{16,1024}$/:/^[a-zA-Z0-9_.-]{16,512}$/).test(key))
   return res.code(400).send({error:'Проверьте ключ '+name})
  try{
   const memory=new GrainMemory()
   if(grain){
    const prices=loadPrices()
    let answer:string|null=null
    for(const message of messages){
     if(message.role==='user')answer=memory.accept(message.content,prices)
     else memory.mark(message.content)
    }
    if(answer!==null)return {text:answer||'Разговор завершён.',ended:memory.ended}
   }
   const {price,volume}=grain?memory.lot:callerTerms(messages)
   const facts=[volume&&('Объём '+volume+' тонн'),price&&('Цена '+price+' рублей за тонну')].filter(Boolean).join('. ')
   const instructions=task+'\nПоследние явно названные числа собеседника: '+facts+'. Никаких расчётов НДС, скидок и округлений. При поправке объёма сохраняй цену. Не называй сумму, если её не спросили. Цены и объёмы пиши цифрами с единицами. За раз спрашивай только одно недостающее поле. Не больше 14 слов.'+'\nОтвечай на русском от женского лица, до двух коротких предложений без разметки. Не додумывай данные. Помни исправления. Не обещай сделку. Задавай только один вопрос. На прямой вопрос сначала дай ответ. При отказе попрощайся.'
   const history=[{role:'system',content:instructions},...messages]
   const response=giga?await gigaChat(key,history,signal):await fetch('https://api.openai.com/v1/chat/completions',{
    method:'POST',signal,redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({model:'gpt-5.4',reasoning_effort:'none',max_completion_tokens:240,store:false,messages:history})})
   if(!response.ok){
    const code=(await response.json().catch(()=>null))?.error?.code
    const reason=code==='insufficient_quota'?'нет доступной квоты':'HTTP '+response.status
    return res.code(502).send({error:name+' · '+reason})
   }
   const result=await response.json()
   const text=z.string().trim().min(1).max(2000).parse(result.choices[0].message.content)
   return {text:grain?memory.safeModel(text):checkedReply(messages,text)}
  }catch{return res.code(503).send({error:name+' недоступен. Проверьте соединение и сертификат.'})}
 })
 app.post('/api/eleven',async(req,res)=>{
  const {key,voice,text,pcm}=z.object({
   pcm:z.boolean().default(false),
   key:z.string().regex(/^[A-Za-z0-9_.-]{16,512}$/),
   voice:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
   text:z.string().min(1).max(2000)
  }).parse(req.body)
  const controller=new AbortController()
  res.raw.on('close',()=>controller.abort())
  try{
   const response=await fetch('https://api.elevenlabs.io/v1/text-to-speech/'+voice+'/stream?output_format='+(pcm?'pcm_16000':'mp3_44100_128'),{
    method:'POST',headers:{'xi-api-key':key,'Content-Type':'application/json'},redirect:'error',
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),
    body:JSON.stringify({text,model_id:'eleven_flash_v2_5',language_code:'ru'})
   })
   if(!response.ok||!response.body)throw Error()
   return res.type(pcm?'application/octet-stream':'audio/mpeg').send(response.body)
  }catch{return res.code(503).send({error:'Проверьте ключ ElevenLabs, Voice ID и баланс.'})}
 })
 app.post('/api/milena',async(req,res)=>{
  const {text}=z.object({text:z.string().min(1).max(2000)}).parse(req.body)
  const dir=await mkdtemp(join(tmpdir(),'glas-'))
  try{
   const file=join(dir,'voice.wav')
   await promisify(execFile)('/usr/bin/say',['-v','Milena','-r','185','--file-format=WAVE','--data-format=LEI16@22050','-o',file,'--',text],{timeout:15000})
   return res.type('audio/wav').send(await readFile(file))
  }finally{await rm(dir,{recursive:true,force:true})}
 })
}
