import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import test from 'node:test'
import {Stereo} from '../../sip-lab/voice/stereo.ts'
import {pcma} from '../../sip-lab/voice/pcma.ts'
import {Transcript,partKey,type Line} from '../../sip-lab/voice/transcript.ts'
import {asGap,callerTimeline,checkedResult,flagUncovered,markGaps,mergeLines,recover,refreshSecondPass,unlocated} from '../server/transcript.ts'
import type {State,TranscriptState} from '../shared.ts'

// Replay the original meeting's media and subtitle boundaries through
// the transport. Channel selection conveys no business role or agreement.
const files=resolve(import.meta.dirname,'../..')
const media=resolve(files,'platform/.runtime/fixtures/source.mp3')
const subs=resolve(files,'platform/.runtime/fixtures/source.srt')
const missing=![media,subs].every(file=>existsSync(file))||spawnSync('ffmpeg',['-version']).status!==0
const opts={skip:missing?'Нужны исходные субтитры, запись встречи и FFmpeg':false}
function fixture(){
  const ms=(time:string)=>time.split(/[:,]/u).map(Number)
    .reduce((n,t,i)=>n*(i===3?1000:60)+t,0)
  const [a,b]=readFileSync(subs,'utf8').trim().split(/\r?\n\s*\r?\n/u).slice(0,2).map(block=>{
    const [id,stamp,...lines]=block.split(/\r?\n/u)
    const [start,end]=stamp.split(' --> ').map(ms)
    return {id,ms:start,endMs:end,text:lines.join(' ').trim()}
  })
  const audio=execFileSync('ffmpeg',['-v','error','-i',media,'-t',String(b.endMs/1000),
    '-ar','8000','-ac','1','-f','alaw','pipe:1'])
  assert.equal(audio.length,b.endMs*8)
  assert.equal(a.endMs,b.ms)
  const track=new Stereo()
  const events:Line[]=[]
  const captions=new Transcript(track,line=>events.push(line))
  return {a,b,audio,track,events,captions}
}

test('Конец звонка · поздний звук, ручная фиксация с новым ID и повтор финального события',opts,()=>{
  const {a,b,audio,track,events,captions}=fixture()
  try{
    captions.start(a.id,a.ms)
    captions.stop(a.id,a.endMs)
    captions.user(a.id,a.text,false)
    assert.ok(captions.pending)
    track.append(0,audio,b.endMs)
    captions.start(b.id,b.ms)
    captions.commit(b.id+'-final',b.id)
    captions.user(b.id,b.text,false)
    captions.user(b.id+'-final',b.text,false)
    const result=captions.finish(false)
    assert.equal(result.transcriptComplete,true)
    assert.equal(result.transcriptErrors,0)
    assert.deepEqual(result.transcriptSpans.map(r=>[r.ms,r.endMs]),[[a.ms,a.endMs],[b.ms,b.endMs]])
    // Even when the input includes the actual subtitles, a second
    // decoder receives only the captured intervals, without text.
    const spans=result.transcriptSpans.map((r,i)=>({...r,...[a,b][i]}))
    const timeline=callerTimeline({recording:true,metrics:{transcriptSpans:spans}})
    assert.deepEqual(timeline,[a,b].map(({ms,endMs})=>({speaker:'user',ms,endMs})))
    assert.deepEqual(captions.lines.map(r=>r.text),[a.text,b.text])
    assert.equal(events.length,2)
    assert.deepEqual(mergeLines(events,captions.lines),captions.lines)
  }finally{track.clear()}
})

test('Прерывание · сохраняется только подтверждённая часть, хвост остаётся на проверке',opts,()=>{
  const {a,b,audio,track,captions,events}=fixture()
  try{
    const key=partKey(a.id,0)
    captions.enqueue(key,b.id)
    captions.assistant(key,[a.text,b.text].join(' '))
    const first=track.append(1,audio.subarray(0,a.endMs*8),a.endMs)
    captions.confirm(key,first,track.outputEndMs)
    captions.playedPhrase(key,a.text,a.endMs)
    captions.playedPhrase(key,a.text,a.endMs)
    captions.playedPhrase(key,b.text,b.endMs)
    const end=b.ms+160/8
    const tail=track.append(1,audio.subarray(b.ms*8,end*8),end)
    captions.confirm(key,tail,track.outputEndMs)
    captions.cut(key)
    captions.response({id:b.id,status:'cancelled'})
    const result=captions.finish(false)
    assert.equal(result.transcriptComplete,false)
    assert.deepEqual(result.transcriptGaps,[{speaker:'assistant',ms:b.ms,endMs:end,reason:'interrupted'}])
    assert.deepEqual(result.transcriptSpans,[{speaker:'assistant',ms:first,endMs:a.endMs}])
    assert.deepEqual(callerTimeline({recording:true,metrics:result}),[])
    assert.deepEqual(captions.lines.map(l=>l.text),[a.text])
    assert.deepEqual(events,captions.lines)
  }finally{track.clear()}
})

test('Полная озвучка · подтверждённые предложения не дублируют целую реплику',opts,()=>{
  const {a,b,audio,track,captions}=fixture()
  try{
    const key=partKey(a.id,0)
    const text=[a.text,b.text].join(' ')
    captions.enqueue(key,b.id)
    captions.assistant(key,text)
    captions.response({id:b.id,status:'completed'})
    for(const cue of [a,b]){
      const start=track.append(1,audio.subarray(cue.ms*8,cue.endMs*8),cue.endMs)
      captions.confirm(key,start,track.outputEndMs)
      captions.playedPhrase(key,cue.text,cue.endMs)
    }
    captions.played(key)
    const result=captions.finish(false)
    assert.ok(result.transcriptComplete)
    assert.deepEqual(captions.lines.map(l=>l.text),[text])
    assert.equal(result.transcriptSpans.length,1)
  }finally{track.clear()}
})

test('Пропавший конец реплики не закрывает оставшееся аудио от проверки',opts,()=>{
  const {a,b,audio,track,captions}=fixture()
  try{
    track.append(0,audio,b.endMs)
    captions.start(a.id,a.ms)
    captions.user(a.id,a.text,false)
    const coverage=captions.finish(false)
    assert.equal(coverage.transcriptComplete,false)
    assert.equal(coverage.transcriptMissingTimestamps,1)
    assert.ok(coverage.transcriptGaps.some(row=>row.ms>=a.endMs||row.endMs>a.endMs))
    assert.ok(coverage.transcriptGaps.every(g=>asGap(g)?.reason==='missing_timestamp'))
  }finally{track.clear()}
})

test('Локальная дорожка обнаруживает непокрытую речь, не создавая подтверждённый текст',opts,()=>{
  const {a,b,track}=fixture()
  try{
    const state:TranscriptState={gaps:[],complete:true,secondPass:[a,b]}
    const transcript:Line[]=[{speaker:'user',text:a.text,ms:a.ms}]
    const call={transcriptState:state,recording:true,transcript,metrics:{
      transcriptSpans:[{speaker:'user',ms:a.ms,endMs:a.endMs}]
    }}
    flagUncovered(call)
    flagUncovered(call)
    assert.deepEqual(state.gaps.map(g=>[g.ms,g.endMs,g.proposal,g.proposalSource]),[[b.ms,b.endMs,b.text,'context']])
    assert.ok(!state.complete&&!state.gaps[0].reviewed)
    assert.deepEqual(mergeLines(transcript,[{speaker:'user',ms:b.ms,text:b.text,source:'local'}]),transcript)
    const reviewed={...transcript[0],source:'reviewed' as const}
    assert.deepEqual(mergeLines([reviewed],transcript),[reviewed])
    // Same words grouped across a known turn boundary. Only the uncovered
    // tail should need inspection and the clause must not be copied there.
    const joined:TranscriptState={gaps:[],complete:true,
      secondPass:[{ms:a.ms,endMs:b.endMs,text:[a.text,b.text].join(' ')}]}
    flagUncovered({...call,transcriptState:joined})
    assert.deepEqual(joined.gaps.map(g=>[g.ms,g.endMs,g.proposal]),[[b.ms,b.endMs,undefined]])
    assert.ok(!joined.complete)
  }finally{track.clear()}
})

// Reuse existing timestamps, decisions and both original channels. No
// speech text or identifiers are copied to the repository or test output.
if(process.env.GLAS_TEST_COVERAGE==='1')test('Архив звонков · границы, фон, прерывания и повторная локальная сверка',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const encoded=new Map([...pcma].map((x,i)=>[x,i]))
  let retained=0,retired=0,tails=0,uncertain=0,holes=0
  for(const original of state.calls){
    if(!original.ended||!original.recording||original.source!=='platform'||
       !original.transcriptState?.secondPass||!Array.isArray(original.metrics.transcriptGaps)||
       !Array.isArray(original.metrics.transcriptSpans))continue
    const c=structuredClone(original)
    const s=c.transcriptState!,m=c.metrics
    assert.match(c.id,/^[a-f\d-]{36}$/iu)
    const wav=readFileSync(resolve(files,'platform/.runtime/audio',c.id+'.wav'))
    const track=new Stereo()
    try{
      const before=s.gaps
      refreshSecondPass(c,s.secondPass!,wav)
      const once=JSON.stringify(s)
      refreshSecondPass(c,s.secondPass!,wav)
      assert.ok(JSON.stringify(s)===once)
      assert.ok(JSON.stringify(c.transcript)===JSON.stringify(original.transcript))
      assert.ok(Array.isArray(m.recordingInputHoles))
      for(const {ms,endMs} of m.recordingInputHoles){
        assert.ok(ms>0&&endMs-ms>40&&endMs<c.durationMs)
        assert.ok(wav.readInt16LE(44+ms*32-4)&&wav.readInt16LE(44+endMs*32))
        for(let p=44+ms*32;p<44+endMs*32;p+=4)assert.equal(wav.readInt16LE(p),0)
        holes++
      }
      for(const row of original.metrics.transcriptGaps){
        const g=asGap(row)!
        assert.ok(s.gaps.some(r=>r.speaker===g.speaker&&r.ms===g.ms&&r.endMs===g.endMs))
        retained++
      }
      for(const g of before.filter(row=>!s.gaps.includes(row))){
        assert.ok(!g.reviewed&&!g.background&&!g.proposal&&g.reason==='audio_uncommitted'&&g.speaker==='user')
        assert.ok(s.secondPass!.some(r=>r.ms<=g.ms&&r.endMs>=g.endMs&&r.endMs-r.ms>g.endMs-g.ms))
        retired++
      }
      // Replay a captured span only when every sample came from G.711.
      // A packet hole cannot be turned into a real silence packet.
      const replay=(ms:number,endMs:number)=>{
        track.clear()
        const data=Buffer.alloc((endMs-ms)*8)
        try{
          for(let i=0;i<data.length;i++){
            const code=encoded.get(wav.readInt16LE(44+ms*32+i*4))
            if(code===undefined)return
            data[i]=code
          }
          assert.equal(track.append(0,data,endMs),ms)
          const captions=new Transcript(track,()=>{})
          assert.equal(captions.start(c.id,0),ms)
          return captions
        }finally{data.fill(0)}
      }
      const line=c.transcript.find(l=>l.speaker==='user'&&l.ms===m.transcriptTailMs&&!l.source)
      if(line){
        const captions=replay(line.ms,c.durationMs)
        if(!captions)continue
        captions.stop(c.id,c.durationMs-line.ms,true)
        captions.user(c.id,line.text,false)
        const result=captions.finish(false)
        assert.equal(result.transcriptTailMs,line.ms)
        assert.ok(!result.transcriptComplete&&!s.complete&&unlocated(c))
        assert.ok(captions.lines.length===1&&captions.lines[0].text===line.text)
        assert.ok(!result.transcriptGaps.some(g=>g.ms>=line.ms))
        tails++
      }
      const held=s.gaps.filter(g=>g.reason==='empty_transcript'&&g.speaker==='user')
      if(!held.length||m.speakerRejected!==0||m.speakerUncertain!==held.length)continue
      const g=held[0],captions=replay(g.ms,g.endMs)
      if(!captions)continue
      captions.stop(c.id,g.endMs-g.ms)
      captions.withhold(c.id,'uncertain')
      const result=captions.finish(false)
      assert.equal(result.transcriptGaps.find(r=>r.ms===g.ms)?.reason,'speaker_uncertain')
      assert.ok(!captions.lines.length&&!result.transcriptComplete)
      uncertain++
    }finally{track.clear();wav.fill(0)}
  }
  assert.ok(retained>0&&tails>0&&holes>0)
  t.diagnostic('Сохранено событий АТС — '+retained+', снято меток на границах — '+retired+
    ', обрывов на речи — '+tails+', проверок сомнительного голоса — '+uncertain)
})

// Optional read-only check on existing local recordings. No calls, no API
// keys or mutations of stored conversations. Keep speech out of test output.
if(process.env.GLAS_TEST_TRANSCRIPT==='1')test('Записанные разговоры · повторное распознавание в памяти без подмены цитат',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const recorded=state.calls.filter(c=>c.source==='platform'&&c.ended&&c.recording&&c.transcriptState)
  assert.ok(recorded.length)
  const limit=Number(process.env.GLAS_TEST_TRANSCRIPT_LIMIT??recorded.length)
  assert.ok(Number.isSafeInteger(limit)&&limit>0)
  let extensions=0
  for(const original of recorded.slice(0,limit)){
    const c=structuredClone(original)
    assert.match(c.id,/^[a-f\d-]{36}$/iu)
    markGaps(c)
    const first=structuredClone(c.transcriptState)
    markGaps(c)
    assert.deepEqual(c.transcriptState,first)
    await recover(c,resolve(files,'platform/.runtime/audio',c.id+'.wav'),new AbortController().signal)
    assert.deepEqual(c.transcript,original.transcript)
    const s=c.transcriptState!
    if(s.local==='unavailable')return t.skip('Локальная модель недоступна')
    assert.equal(s.secondStatus,'processed')
    assert.equal(s.local,'processed')
    assert.ok(s.secondPass?.every((r,i,rows)=>r.ms>=0&&r.endMs>r.ms&&r.endMs<=c.durationMs&&
      (!i||rows[i-1].endMs<=r.ms)))
    const timeline=callerTimeline(c)
    const covered=(state?:TranscriptState)=>timeline.reduce((ms,turn)=>ms+(state?.secondPass??[])
      .reduce((n,r)=>n+Math.max(0,Math.min(r.endMs,turn.endMs)-Math.max(r.ms,turn.ms)),0),0)
    assert.deepEqual(timeline,callerTimeline(original))
    assert.ok(covered(s)<=timeline.reduce((ms,r)=>ms+r.endMs-r.ms,0))
    // Replay a pre-fix archive without using a call ID, expected wording,
    // or a hand-selected timestamp. An extension must retain the original
    // clause on one edge and must not add another row over the same turn.
    if(process.env.GLAS_TEST_PARTIAL==='1')for(const turn of timeline){
      const inside=(state?:TranscriptState)=>(state?.secondPass??[])
        .filter(r=>r.ms<turn.endMs&&r.endMs>turn.ms)
      const old=inside(first),updated=inside(s)
      if(old.length!==1||old[0].ms<turn.ms||old[0].endMs>turn.endMs||
         Math.max(old[0].ms-turn.ms,turn.endMs-old[0].endMs)<1000)continue
      const prior=old[0]
      if(!updated.some(r=>r.endMs-r.ms>=prior.endMs-prior.ms+500))continue
      assert.equal(updated.length,1)
      const next=updated[0]
      assert.ok(next.ms>=turn.ms&&next.endMs<=turn.endMs)
      const literal=(text:string)=>text.toLowerCase().replace(/\s+/gu,' ').replace(/^[ .!?,:;…]+|[ .!?,:;…]+$/gu,'')
      const fragment=literal(prior.text),full=literal(next.text)
      assert.ok(fragment&&(full.startsWith(fragment+' ')||full.endsWith(' '+fragment)))
      assert.equal(full.split(fragment).length,2)
      extensions++
    }
    const refreshed=JSON.stringify(s)
    const audio=readFileSync(resolve(files,'platform/.runtime/audio',c.id+'.wav'))
    try{refreshSecondPass(c,s.secondPass!,audio)}finally{audio.fill(0)}
    assert.ok(JSON.stringify(s)===refreshed)
    assert.ok(s.gaps.filter(g=>!g.reviewed&&g.proposal).every(g=>g.proposalSource&&!/субтитр/iu.test(g.proposal!)))
    assert.ok(isSameRawEvidence(c,original))
    for(const g of s.gaps.filter(g=>!g.reviewed&&g.acoustic)){
      assert.equal(g.speaker,'user')
      assert.ok(!g.background&&!g.proposal)
      assert.ok(!s.secondPass?.some(r=>r.ms<g.endMs&&g.ms<r.endMs))
      assert.ok(['empty_transcript','audio_uncommitted'].includes(g.reason))
      assert.ok(g.acoustic==='quiet'||g.acoustic==='possible_echo')
    }
    if(s.gaps.some(g=>!g.reviewed)){
      assert.equal(s.complete,false)
      if(c.result?.refusal==='active')assert.equal(checkedResult(c,c.result).action,'manager_review')
    }
    t.diagnostic('Покрытие интервалов собеседника до и после в мс — '+covered(first)+' / '+covered(s)+
      ', реплик в потоке '+c.transcript.length+', фрагментов второй расшифровки '+s.secondPass?.length+
      ', возможное эхо '+s.gaps.filter(g=>g.acoustic==='possible_echo').length+
      ', тихий звук '+s.gaps.filter(g=>g.acoustic==='quiet').length+
      ', черновиков на месте пропусков '+s.gaps.filter(g=>!g.reviewed&&g.proposal).length)
  }
  if(process.env.GLAS_TEST_PARTIAL==='1'){
    assert.ok(extensions>0,'Нужен архив с частично распознанной репликой до обновления')
    t.diagnostic('Расширено ранее частичных фрагментов — '+extensions)
  }
})

// Keep names, quotes and audio out of failure messages.
function isSameRawEvidence(c:State['calls'][number],original:State['calls'][number]){
  const raw=original.metrics.transcriptGaps
  const gaps=c.transcriptState?.gaps
  const retained=(row:unknown)=>{
    const g=asGap(row)
    return !!g&&gaps?.some(r=>r.ms===g.ms&&r.endMs===g.endMs&&r.speaker===g.speaker&&r.reason===g.reason)
  }
  return (!Array.isArray(raw)||raw.every(retained))&&
    JSON.stringify(c.metrics.transcriptGaps)===JSON.stringify(raw)&&
    JSON.stringify(c.transcript)===JSON.stringify(original.transcript)&&
    JSON.stringify(c.result)===JSON.stringify(original.result)&&
    original.transcriptState?.gaps.filter(g=>g.reviewed).every(g=>gaps?.some(h=>JSON.stringify(g)===JSON.stringify(h)))
}
