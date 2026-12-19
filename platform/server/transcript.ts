import {recognitionConflicts} from '../shared.ts'
import {execFile} from 'node:child_process'
import {constants,existsSync} from 'node:fs'
import {open} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {homedir} from 'node:os'
import {inputHoles} from '../../sip-lab/voice/recording-holes.ts'
import type {Call,Gap,Line,ListeningSegment,Result,TranscriptState} from '../shared.ts'
import {compareReadings} from './analysis-language.ts'

const base=resolve(import.meta.dirname,'..')
const model=join(base,'.runtime/whisper-turbo')
function interpreter(){
 return [process.env.GLAS_ASR_PYTHON,join(base,'.runtime/asr/bin/python'),
  join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python')]
  .find((f):f is string=>!!f&&f.startsWith('/')&&existsSync(f))
}

export function asGap(raw:unknown):Gap|undefined{
 if(!raw||typeof raw!=='object')return
 const {speaker,ms,endMs,reason}=raw as Gap
 if((speaker!=='assistant'&&speaker!=='user')||!Number.isFinite(ms)||!Number.isFinite(endMs)||typeof reason!=='string'||!reason.trim())return
 const start=Math.round(ms),end=Math.round(endMs)
 if(start<0||end<=start||end>181000)return
 return {speaker,ms:start,endMs:end,reason}
}

// Final results can arrive after the WebSocket has closed. Never throw away
// events already captured when an adapter returns an incomplete final array.
export function mergeLines(before:Line[],final:Line[]){
 const seen=new Map<string,Line>()
 for(const l of [...final,...before]){
  if(!Number.isFinite(l.ms)||l.ms<0||typeof l.text!=='string'||!l.text.trim()||l.source==='local')continue
  const key=JSON.stringify([l.ms,l.speaker,l.text])
  if(!seen.has(key)||l.source==='reviewed')seen.set(key,l)
 }
 return Array.from(seen.values()).sort((a,b)=>a.ms-b.ms)
}

export function unlocated(c:Call){
 const m=c.metrics
 return Boolean(m.transcriptTransportLost||m.transcriptDetectorFailed||m.transcriptMissingTimestamps||
   m.recordingClipped||m.recording===false||m.sessionInterrupted||c.transcriptState?.unplaced?.length||
   (m.transcriptTailMs!==undefined&&!c.transcript.some(l=>l.speaker==='user'&&l.ms===m.transcriptTailMs&&l.source==='reviewed'))||
   (m.transcriptGaps!==undefined&&(!Array.isArray(m.transcriptGaps)||m.transcriptGaps.some(entry=>!asGap(entry))))||
   (Array.isArray(m.transcriptUnplaced)&&m.transcriptUnplaced.length))
}

export function markGaps(call:Call){
 const raw=Array.isArray(call.metrics.transcriptGaps)?call.metrics.transcriptGaps:[]
 const previous=call.transcriptState
 const gaps=new Map<string,Gap>()
 const key=(g:Gap)=>[g.speaker,g.ms,g.endMs].join('/')
 // Keep prior local provenance and human reviews on a duplicate event.
 // Never accept a "reviewed" flag from the telephony adapter.
 for(const g of previous?.gaps??[])if(asGap(g))gaps.set(key(g),g)
 for(const entry of raw){
  const g=asGap(entry)
  if(g&&!gaps.has(key(g)))gaps.set(key(g),g)
 }
 const rows=Array.from(gaps.values()).sort((a,b)=>a.ms-b.ms)
 const complete=rows.length?previous?.complete===true&&rows.every(g=>g.reviewed):call.metrics.transcriptComplete===true
 call.transcriptState={...previous,complete:complete&&!unlocated(call),
   unplaced:Array.isArray(call.metrics.transcriptUnplaced)?call.metrics.transcriptUnplaced.filter(x=>typeof x==='string'):previous?.unplaced??[],
   gaps:rows}
}

function localPass(python:string,script:'recover.py'|'second-pass.py',path:string,signal:AbortSignal,payload=''){
  return new Promise<string>((ok,fail)=>{
   const child=execFile(python,['-I',join(base,'scripts',script),path,model],{
     signal,timeout:45000,maxBuffer:500000,encoding:'utf8',
     env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',HOME:homedir(),HF_HUB_OFFLINE:'1',
       TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',LC_ALL:'en_US.UTF-8'}
   },(err,stdout)=>err?fail(err):ok(stdout))
   child.stdin?.on('error',()=>{})
   child.stdin?.end(payload)
  })
}

type RecoveryCall=Pick<Call,'transcriptState'|'recording'>&Partial<Pick<Call,'metrics'|'transcript'|'durationMs'>>
type Interval=Pick<Gap,'ms'|'endMs'>
const overlaps=(a:Interval,b:Interval)=>a.ms<b.endMs&&b.ms<a.endMs

// Pass only the PBX media clock. Live words, operator corrections and
// proposals from an earlier run must never be hints to the next decoder.
export function callerTimeline(call:RecoveryCall){
 const spans=call.metrics?.transcriptSpans
 const turns:Pick<Gap,'speaker'|'ms'|'endMs'>[]=[]
 if(!Array.isArray(spans))return turns
 for(const span of spans){
   if(span?.speaker!=='user')continue
   const {ms,endMs}=span
   if(!Number.isSafeInteger(ms)||!Number.isSafeInteger(endMs)||ms<(turns.at(-1)?.endMs??0)||
      endMs<=ms||endMs>Math.min(call.durationMs||181000,181000))continue
   turns.push({speaker:'user',ms,endMs})
 }
 return turns
}

// Earlier captures stored only the final VAD pause. Backfill the warning
// only if the corresponding caller line reaches the *exact* end of the WAV.
function markRecordedTail(call:RecoveryCall){
 const s=call.transcriptState,m=call.metrics
 if(!s||!m||m.transcriptTailMs!==undefined||!Array.isArray(m.transcriptSpans)||
    m.transcriptMissingTimestamps||m.recordingClipped||!call.durationMs)return
 const pauses=m.speechkitEndpointMs??m.gigaamEndpointMs
 const tail=m.transcriptSpans.at(-1)
 if(!Array.isArray(pauses)||pauses.at(-1)!==0||tail?.speaker!=='user'||tail.endMs!==call.durationMs||
    !Number.isInteger(tail.ms)||tail.ms<0||tail.ms>=tail.endMs)return
 const line=call.transcript?.find(l=>l.speaker==='user'&&l.ms===tail.ms)
 if(!line||line.source==='local')return
 m.transcriptTailMs=tail.ms
 if(line.source!=='reviewed')s.complete=false
}

// An independent pass on the unfiltered microphone can locate a missed
// word, including one at hangup. Only use actual turn end times from the
// media clock. Older calls have just start times, which cannot prove that
// an interval was not spoken as part of the preceding turn.
function uncovered(call:RecoveryCall,gaps:Gap[],rows:ListeningSegment[]){
 const spans=call.metrics?.transcriptSpans
 if(!rows.length||!Array.isArray(spans)||!call.transcript||
    call.metrics?.transcriptMissingTimestamps||call.transcriptState?.unplaced?.length)return []
 const live=spans.filter(span=>span?.speaker==='user')
 if(live.some(r=>!Number.isInteger(r.ms)||!Number.isInteger(r.endMs)||r.ms<0||r.endMs<=r.ms)||
    call.transcript.some(l=>l.speaker==='user'&&!l.source&&!live.some(r=>r.ms===l.ms)))return []
 const coverage:Interval[]=[...live,...gaps.filter(g=>g.speaker==='user')].sort((a,b)=>a.ms-b.ms)
 const found:Gap[]=[]
 for(const row of rows){
  // Whole clauses outside the VAD trace are new candidates. For a clause
  // crossing a turn boundary, inspect only its unaccounted audio, leaving
  // room for word-alignment drift. Never split the text by character count.
  const mark=(ms:number,endMs:number)=>{
   const whole=ms===row.ms&&endMs===row.endMs
   if(!whole&&endMs-ms<500)return
   const gap:Gap={ms,endMs,speaker:'user',reason:'audio_uncommitted'}
   if(whole){gap.proposal=row.text;gap.proposalSource='context'}
   found.push(gap)
  }
  // secondPass contains ordered, disjoint rows from the same clock.
  let cursor=row.ms
  for(const r of coverage){
   if(r.ms>=row.endMs)break
   if(r.endMs<=cursor)continue
   if(r.ms>cursor)mark(cursor,r.ms)
   cursor=Math.max(cursor,r.endMs)
  }
  if(cursor<row.endMs)mark(cursor,row.endMs)
 }
 return found
}

// Only the extra edge of an overlapping phrase needs this test. Whisper's
// word alignment can run 0.5–1 s into a pause. Require the same four
// 20 ms frames at -47 dBFS as the offline decoder, on the caller channel.
// Never suppress a whole phrase or a PBX event based on signal level.
function quietEdge(g:Gap,wav:Buffer){
 if(g.proposal||g.ms<0||44+g.endMs*32>wav.length)return false
 let activeSamples=0
 for(let ms=g.ms;ms<g.endMs;ms+=20){
   let power=0
   const count=Math.min(160,(g.endMs-ms)*8)
   for(let p=44+ms*32,i=0;i<count;i++,p+=4){
     const sample=wav.readInt16LE(p)
     // G.711 silence decodes to ±8. A literal zero marks absent media,
     // so there is no evidence for removing a review flag there.
     if(!sample)return false
     power+=sample**2
   }
   if(power>=count*32768**2*10**(-47/10))activeSamples+=count
   if(activeSamples>=4*160)return false
 }
 return true
}

export function flagUncovered(call:RecoveryCall,wav?:Buffer){
 const s=call.transcriptState
 if(!s?.secondPass?.length)return
 for(const g of uncovered(call,s.gaps,s.secondPass)){
   if(wav&&quietEdge(g,wav))continue
   s.gaps.push(g)
   s.complete=false
 }
 s.gaps.sort((a,b)=>a.ms-b.ms)
}

// Called only after the replacement pass has succeeded. Reproduce the old
// coverage calculation with the original PBX intervals. Retire only exact,
// unreviewed, textless edge matches whose audio also fails the frame test.
export function refreshSecondPass(call:RecoveryCall,rows:ListeningSegment[],audio:Buffer){
 const s=call.transcriptState,m=call.metrics
 if(!s)return
 // The recorder writes fixed 44-byte PCM16 stereo headers. For any other
 // layout, keep the conservative timestamp-only check and all old flags.
 const wav=audio.length>=44&&audio.toString('ascii',0,4)==='RIFF'&&audio.toString('ascii',8,16)==='WAVEfmt '&&
   audio.readUInt32LE(16)===16&&audio.readUInt16LE(20)===1&&audio.readUInt16LE(22)===2&&
   audio.readUInt32LE(24)===8000&&audio.readUInt16LE(34)===16&&audio.toString('ascii',36,40)==='data'&&
   audio.readUInt32LE(40)+44===audio.length&&(!call.durationMs||Math.ceil((audio.length-44)/32)===call.durationMs)
   ?audio:undefined
 const raw=m?.transcriptGaps
 if(wav&&m){
   m.recordingInputHoles??=inputHoles(wav.subarray(44))
   markRecordedTail(call)
 }
 if(wav&&s.secondStatus==='processed'&&s.secondPass?.length&&Array.isArray(raw)&&
    raw.every(g=>asGap(g))&&!m?.sessionInterrupted&&!m?.transcriptTransportLost&&!m?.recordingClipped){
   const same=(g:Gap,h:Gap)=>g.speaker===h.speaker&&g.ms===h.ms&&g.endMs===h.endMs
   const previous=uncovered(call,raw,s.secondPass).filter(g=>quietEdge(g,wav))
   s.gaps=s.gaps.filter(g=>g.reviewed||g.background||g.proposal||g.proposalSource||g.reason!=='audio_uncommitted'||
     raw.some(h=>same(g,h))||!previous.some(h=>same(g,h))||
     call.transcript?.some(l=>l.speaker==='user'&&l.source==='reviewed'&&l.ms>=g.ms&&l.ms<g.endMs))
 }
 s.secondPass=rows
 s.secondStatus='processed'
 flagUncovered(call,wav)
}

function contextReading(g:Gap,rows:ListeningSegment[]){
 // Never clip or join text around a missing negation, a unit or a number.
 // A local clause straddling a gap may still be inspected in secondPass.
 if(g.speaker!=='user')return
 const matches=rows.filter(row=>overlaps(g,row))
 if(matches.length!==1)return
 const [r]=matches
 if(r.ms<g.ms||r.endMs>g.endMs||r.ms-g.ms>400||g.endMs-r.endMs>500||
    (r.endMs-r.ms)*2<g.endMs-g.ms)return
 return r.text
}

function applyDrafts(state:TranscriptState,rows:unknown,acoustic:unknown){
 if(!Array.isArray(rows)||!Array.isArray(acoustic))throw Error('wrong_gaps')
 const hints=new Map<number,Gap['acoustic']>()
 for(const row of acoustic){
   if(!row||!Number.isSafeInteger(row.index)||state.gaps[row.index]?.speaker!=='user'||hints.has(row.index)||
     !['quiet','possible_echo'].includes(row.hint))throw Error('wrong_acoustic_hint')
   hints.set(row.index,row.hint)
 }
 const drafts=new Map<number,string>()
 for(const row of rows){
   if(!row||!Number.isSafeInteger(row.index)||!state.gaps[row.index]||drafts.has(row.index)||
      typeof row.text!=='string'||!row.text.trim()||row.text.length>4000)throw Error('wrong_proposal')
   drafts.set(row.index,row.text.trim())
 }
 for(const [i,g] of state.gaps.entries()){
   if(g.reviewed)continue
   delete g.proposal
   delete g.proposalSource
   delete g.acoustic
   const text=drafts.get(i)
   const context=state.secondStatus==='processed'?contextReading(g,state.secondPass??[]):undefined
   // Hints only help select what to listen to first. Never set reviewed,
   // background or complete. Do not down-rank a possible word or overlap.
   const hint=hints.get(i)
   if(hint&&!text&&!state.secondPass?.some(r=>overlaps(r,g))&&
      ['audio_uncommitted','empty_transcript'].includes(g.reason))g.acoustic=hint
   // Don't prefill one interpretation if another pass on the same
   // interval yielded different words. The context stays available.
   if(text&&context&&text.toLowerCase()!==context.toLowerCase())continue
   if(text||context){
     g.proposal=text??context
     g.proposalSource=text?'segment':'context'
   }
 }
}

export async function recover(call:RecoveryCall,path:string,signal:AbortSignal){
 const state=call.transcriptState
 if(!state||!call.recording)return
 const python=interpreter()
 if(!python||!existsSync(join(model,'weights.safetensors'))){state.local=state.secondStatus='unavailable';return}
 state.local='pending'
 // Alternative readings never become turns, tool input or proof of consent.
 try{
   const rows:unknown=JSON.parse(await localPass(python,'second-pass.py',path,signal,
     JSON.stringify(callerTimeline(call))))
   if(!Array.isArray(rows)||rows.some((r,i)=>!r||!Number.isInteger(r.ms)||r.ms<0||!Number.isInteger(r.endMs)||
     r.endMs<=r.ms||r.endMs>Math.min(call.durationMs||181000,181000)||typeof r.text!=='string'||!r.text.trim()||
     r.text.length>4000||i>0&&r.ms<rows[i-1].endMs))throw Error('wrong_segments')
   const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
   try{
     const stat=await file.stat()
     if(!stat.isFile()||stat.size>44+181*32000)throw Error('wrong_recording')
     const audio=await file.readFile({signal})
     try{refreshSecondPass(call,rows,audio)}finally{audio.fill(0)}
   }finally{await file.close()}
 }catch{state.secondStatus='failed'}
 if(signal.aborted){state.local='failed';return}
 if(!state.gaps.some(g=>!g.reviewed)){state.local='processed';return}
 try{
   const intervals=state.gaps.map(({speaker,ms,endMs,reviewed})=>({speaker,ms,endMs,reviewed}))
   const result=JSON.parse(await localPass(python,'recover.py',path,signal,JSON.stringify(intervals)))
   applyDrafts(state,result.rows,result.acoustic)
   state.local=result.finished===true?'processed':'failed'
 }catch{state.local='failed'}
}

export function checkedResult(call:Call,result:Result):Result{
 // ASR proposals never enter the evidence text before a human has listened.
 if(result.refusal!=='active')return result
 const partial=!call.transcriptState?.complete||call.transcriptState.gaps.some(g=>!g.reviewed)||unlocated(call)
 const differs=compareReadings(call).length>0||recognitionConflicts(call).length>0
 if(!call.recording||partial||differs){
   const reason=!call.recording?'Нет аудиозаписи для сверки.':partial?'В тексте остались непроверенные фрагменты.':'Распознавание условий расходится. Сверьте с записью.'
   return {...result,action:'manager_review',reason:[reason,result.reason].join(' ').trim()}
 }
 return result
}
