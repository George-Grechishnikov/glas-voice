import {execFile} from 'node:child_process'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'

const base=resolve(import.meta.dirname,'..')
const model=join(base,'.runtime/whisper-turbo')
type Interval={ms:number,endMs:number}

/** Re-decode caller audio only. No transcript, context or labels leave this process. */
export async function relisten(path:string,spans:Interval[],signal:AbortSignal):Promise<(Interval&{text:string})[]>{
 signal.throwIfAborted()
 if(!Array.isArray(spans)||spans.length>8)throw new RangeError('Некорректное число фрагментов')
 if(!spans.length)return []
 const intervals=spans.map(({ms,endMs})=>{
  if(!Number.isSafeInteger(ms)||!Number.isSafeInteger(endMs)||ms<0||ms>=endMs||endMs>181000)
   throw new RangeError('Некорректный интервал записи')
  return {ms,endMs}
 })
 const python=[process.env.GLAS_ASR_PYTHON,join(base,'.runtime/asr/bin/python'),
  join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python')]
  .find((f):f is string=>!!f&&f.startsWith('/')&&existsSync(f))
 if(!python)throw new Error('Нет локального окружения распознавания')
 const output=await new Promise<string>((ok,fail)=>{
  const child=execFile(python,['-I','-B',join(base,'scripts/relisten.py'),path,model],{
   signal,timeout:18000,killSignal:'SIGKILL',maxBuffer:128000,encoding:'utf8',
   env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',HOME:homedir(),HF_HUB_OFFLINE:'1',
    TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',LC_ALL:'en_US.UTF-8'}
  },(error,stdout)=>error?fail(error):ok(stdout))
  child.stdin?.on('error',()=>{})
  child.stdin?.end(JSON.stringify(intervals))
 })
 signal.throwIfAborted()
 const texts:unknown=JSON.parse(output)
 if(!Array.isArray(texts)||texts.length!==intervals.length||texts.some(t=>typeof t!=='string'))
  throw new Error('Неполный ответ локального распознавания')
 return intervals.map((span,i)=>({...span,text:texts[i]}))
}
