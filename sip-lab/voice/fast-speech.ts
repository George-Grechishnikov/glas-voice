import {explanations,feedDifference} from '../../platform/server/grain-faq.ts'
import {createHash} from 'node:crypto'
import {readFile,mkdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {elevenModel,elevenSettings,type ElevenConfig} from './eleven.ts'
import {pcma} from './pcma.ts'

// Only fixed, impersonal phrases are eligible for the disk cache.
export const standard=[
 'Да, закупаем. Какой объём предлагаете?',
 'Какой объём предлагаете?',
 'Какая цена за тонну?',
 'Цена с НДС или без?',
 'Откуда отгрузка?',
 'Когда можно отгрузить?',
 'Какую культуру предлагаете?',
 'Спасибо, до свидания!',
 'Поняла, больше не звоню. До свидания!',
 'На сегодня подтверждённой цены у меня нет.',
 'Спасибо, условия записала.',
 'Я голосовая помощница по закупке зерна.',
 'Исправила объём.',
 'Записала ваши условия.',
 'Не расслышала последнюю фразу.',
 'Поняла, это другая партия.',
 'Не буду отвлекать. До свидания!',
 'Вашу цену записала. Повышение обещать не могу.',
 'Какую цену за тонну вы предлагаете?',
 'Исправила цену.',
 feedDifference,...explanations.map(row=>row.answer)
]
function file(config:ElevenConfig,text:string){
 const hash=createHash('sha256').update(JSON.stringify([config.voiceId,elevenSettings,elevenModel,text])).digest('hex')
 return join(import.meta.dirname,'../.runtime/fast-voice',hash+'.alaw')
}
export async function* audio(config:ElevenConfig,text:string,signal:AbortSignal){
 signal.throwIfAborted()
 const cacheable=standard.includes(text)
 if(cacheable){
  const data=await readFile(file(config,text)).catch(()=>null)
  if(data?.length){yield data;return}
 }
 const res=await fetch('https://api.elevenlabs.io/v1/text-to-speech/'+config.voiceId+'/stream?output_format=alaw_8000',{
  method:'POST',redirect:'error',headers:{'xi-api-key':config.key,'Content-Type':'application/json'},
  body:JSON.stringify({text,model_id:elevenModel,voice_settings:elevenSettings,language_code:'ru'}),
  signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])
 })
 if(!res.ok||!res.body)throw Error('ElevenLabs HTTP '+res.status)
 const chunks:Buffer[]=[]
 let audible=false,size=0
 for await(const bytes of res.body){
  let chunk=Buffer.from(bytes)
  size+=chunk.length
  if(size>240000)throw Error('voice_limit')
  if(!audible){
   const start=chunk.findIndex(v=>Math.abs(pcma[v])>240)
   if(start<0)continue
   chunk=chunk.subarray(Math.max(0,start-120))
   audible=true
  }
  if(cacheable)chunks.push(chunk)
  yield chunk
 }
 if(!audible)throw Error('voice_empty')
 if(cacheable){
  await mkdir(join(import.meta.dirname,'../.runtime/fast-voice'),{recursive:true,mode:0o700})
  await writeFile(file(config,text),Buffer.concat(chunks),{mode:0o600,flag:'wx'}).catch(()=>{})
 }
}
