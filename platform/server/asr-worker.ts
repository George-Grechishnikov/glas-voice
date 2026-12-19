import {execFile} from 'node:child_process'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'

const base=resolve(import.meta.dirname,'..')
const queueSeconds=45
const budgets={'relisten.py':18,'second-pass.py':45,'recover.py':45}
const stats={pending:0,completed:0,failed:0,aborted:0,lastWaitMs:0,maxWaitMs:0}

export function interpreter(){
 if(!existsSync(join(base,'.runtime/whisper-turbo/weights.safetensors')))return
 return [process.env.GLAS_ASR_PYTHON,join(base,'.runtime/asr/bin/python'),
  join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python')]
  .find((f):f is string=>!!f&&f.startsWith('/')&&existsSync(f))
}

export function asrStatus(){return {...stats,configured:!!interpreter()}}

export async function localPass(python:string,script:keyof typeof budgets,path:string,signal:AbortSignal,payload:string){
 signal.throwIfAborted()
 const seconds=budgets[script]
 stats.pending++
 try{
  const output=await new Promise<string>((ok,fail)=>{
   const child=execFile(python,['-I','-B',join(base,'scripts/asr-worker.py'),script,path,
     String(queueSeconds),String(seconds)],{
     signal,timeout:(queueSeconds+seconds+2)*1000,killSignal:'SIGKILL',
     maxBuffer:script==='relisten.py'?128000:500000,encoding:'utf8',
     env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',HOME:homedir(),HF_HUB_OFFLINE:'1',
       TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',LC_ALL:'en_US.UTF-8'}
   },(err,stdout)=>err?fail(err):ok(stdout))
   child.stdin?.on('error',()=>{})
   child.stdin?.end(payload)
  })
  signal.throwIfAborted()
  const line=output.indexOf('\n')
  if(line<1||!/^\d{1,6}$/.test(output.slice(0,line)))throw Error('wrong_worker_output')
  stats.lastWaitMs=Number(output.slice(0,line))
  stats.maxWaitMs=Math.max(stats.maxWaitMs,stats.lastWaitMs)
  stats.completed++
  return output.slice(line+1)
 }catch(error){
  if(signal.aborted)stats.aborted++
  else stats.failed++
  throw error
 }finally{stats.pending--}
}
