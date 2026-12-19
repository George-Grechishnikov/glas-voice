import {readFileSync,existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'
import type {Call} from '../shared.ts'
export const LAB=resolve(import.meta.dirname,'../../sip-lab')
export function history(campaignId:string):Call[]{
 const list:Call[]=[]
 function add(started:string,ended:string,durationMs:number,profile:string,metrics:Record<string,unknown>){
   const key=createHash('sha256').update(started).digest('hex').slice(0,20)
   list.push({id:'lab-'+key,campaignId,version:0,contactId:null,company:'',phone:'sip:labuser',
     started,ended,durationMs,status:'answered',profile,source:'sip-lab',recording:false,
     result:null,transcript:[],tools:[],metrics})
 }
 const log=resolve(LAB,'.runtime/voice.log')
 if(!existsSync(log))return list
 let profile='',started='',latenciesMs:number[]=[],flushMs:number[]=[],played=0
 for(const raw of readFileSync(log,'utf8').split('\n')){
  if(!raw.startsWith('{'))continue
  let e
  try{e=JSON.parse(raw)}catch{continue}
  if(e.event==='realtime_ready')profile=e.profile
  if(e.event==='realtime_start'){started=e.time;latenciesMs=[];flushMs=[];played=0}
  if(!started)continue
  if(e.event==='audio_out' && played++>0 && Number.isFinite(e.since_stop_ms))latenciesMs.push(e.since_stop_ms)
  if(e.event==='barge_in'&&e.played_ms>0)flushMs.push(e.queue_ms)
  if(e.event==='realtime_end' && ['omni','eva','original','marin','cedar','elevenlabs'].includes(profile)){
   if(!list.some(c=>c.started===started))add(started,e.time,e.ms,profile==='original'?'marin':profile,
    {source:'voice.log',latenciesMs,flushMs,interruptions:flushMs.length,discarded:e.interruptions-flushMs.length,replies:e.replies,turns:e.turns,reason:e.reason})
   started='';profile=''
  }
 }
 return list
}
