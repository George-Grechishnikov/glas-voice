import type {FastifyInstance} from 'fastify'
import {z} from 'zod'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

export function conversation(app:FastifyInstance){
 app.post('/api/dialog',async(req,res)=>{
  const {messages,task,key}=z.object({
   key:z.string().regex(/^[A-Za-z0-9_.-]{16,512}$/),
   messages:z.array(z.object({role:z.enum(['user','assistant']),content:z.string().min(1).max(2000)})).min(1).max(24),
   task:z.string().max(2000)
  }).parse(req.body)
  const controller=new AbortController()
  res.raw.on('close',()=>controller.abort())
  try{
   const response=await fetch('https://api.openai.com/v1/chat/completions',{
    method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},redirect:'error',
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]),
    body:JSON.stringify({model:'gpt-5.4',reasoning_effort:'none',max_completion_tokens:240,store:false,
     messages:[{role:'system',content:task+'\nГовори по-русски от женского лица. Ответь собеседнику в одном-двух коротких предложениях без разметки. Учитывай последние исправления. Не придумывай цены, факты и договорённости. Задавай максимум один вопрос. Если число неясно, уточни его.'},...messages]})
   })
   if(!response.ok)throw Error()
   const result=await response.json()
   const text=z.string().trim().min(1).max(2000).parse(result.choices[0].message.content)
   return {text}
  }catch{return res.code(503).send({error:'Нет ответа OpenAI. Проверьте ключ, баланс и доступ к GPT-5.4.'})}
 })
 app.post('/api/eleven',async(req,res)=>{
  const {key,voice,text}=z.object({
   key:z.string().regex(/^[A-Za-z0-9_.-]{16,512}$/),
   voice:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
   text:z.string().min(1).max(2000)
  }).parse(req.body)
  const controller=new AbortController()
  res.raw.on('close',()=>controller.abort())
  try{
   const response=await fetch('https://api.elevenlabs.io/v1/text-to-speech/'+voice+'/stream?output_format=mp3_44100_128',{
    method:'POST',headers:{'xi-api-key':key,'Content-Type':'application/json'},redirect:'error',
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),
    body:JSON.stringify({text,model_id:'eleven_flash_v2_5',language_code:'ru'})
   })
   if(!response.ok||!response.body)throw Error()
   return res.type('audio/mpeg').send(response.body)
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
