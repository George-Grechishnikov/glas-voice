import test from 'node:test'
import {strict as assert} from 'node:assert'
import {spawn} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {setImmediate as tick} from 'node:timers/promises'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {WebSocket} from 'ws'
import {campaignInstructions,conduct,type Options} from './campaign.ts'
import {TextDialog} from './yandex-dialog.ts'
import {GigaAM,gigaamConfigured} from './gigaam.ts'
import {GigaAMStandby} from './gigaam-standby.ts'
import {SttRescue} from './stt-rescue.ts'
import {SpeechFrames,type SpeechEvents} from './speechkit.ts'
import {Stereo} from './stereo.ts'
import {Transcript} from './transcript.ts'
import {PhoneInput} from './input.ts'
import {localCapture} from './speechkit-bench.ts'

function sink(){
  return spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],
    {stdio:['pipe','pipe','ignore']})
}

// Only transport and boundary assertions use a stub. A separate test below
// exercises both actual decoders on a private caller recording.
test('GigaAM · 120 мс до начала, пауза, затем короткий хвост при закрытии',async t=>{
  const child=sink()
  const stt=new GigaAM(()=>child)
  t.after(()=>stt.close())
  const packets:object[]=[]
  const write=child.stdin.write.bind(child.stdin)
  child.stdin.write=((value:string)=>{
    packets.push(JSON.parse(value))
    return write(value)
  }) as typeof child.stdin.write
  const stats:number[][]=[]
  const texts:string[]=[]
  let frames=0,confirmed=0
  await stt.prepare()
  assert.equal(stt.alive,true)
  stt.listen({
    start:(_id,ms,onset)=>stats.push([ms,onset]),
    frame:()=>frames++,confirmed:()=>confirmed++,
    stop:(_id,ms,last)=>stats.at(-1)!.push(ms,last),
    final:(id,text)=>texts.push(id+text),error:()=>assert.fail()
  })
  // 220 ms of silence puts the first onset halfway through a 40 ms packet.
  const source=Buffer.concat([Buffer.alloc(220*8,0xd5),Buffer.alloc(200*8,0xaa),
    Buffer.alloc(800*8,0xd5),Buffer.alloc(13*8,0xaa)])
  for(let i=0;i<source.length;i+=137)stt.push(source.subarray(i,i+137))
  stt.finish()
  const spans:number[]=[]
  let count=0
  for(const p of packets){
    if('audio' in p)count+=Buffer.byteLength(p.audio as string,'base64')/16
    if('eou' in p){spans.push(count);count=0}
  }
  assert.deepEqual(spans,[800,133])
  assert.deepEqual(stats,[[100,220,900,420],[1100,1220,1233,1233]])
  assert.equal(frames,35)
  assert.equal(confirmed,1)
  assert.deepEqual(packets.at(-1),{finish:true})
  for(const eou of [1,2])child.stdout.emit('data',Buffer.from(JSON.stringify({eou,text:'',raw:''})+'\n'))
  assert.deepEqual(texts,['stt_1','stt_2'])
  assert.deepEqual(stt.metrics().gigaamEndpointMs,[480,0])
  assert.equal(stt.metrics().gigaamEmpty,2)
})

test('GigaAM · пропущенный номер, повторный финал и ошибка после закрытия не переходят в следующую реплику',async t=>{
  for(const id of [1,2]){
    const child=sink()
    const stt=new GigaAM(()=>child)
    t.after(()=>stt.close())
    let errors=0,finals=0
    await stt.prepare()
    stt.listen({start(){},stop(){},final:()=>finals++,error:()=>errors++})
    stt.push(Buffer.concat([Buffer.alloc(160,0xaa),Buffer.alloc(480*8,0xd5)]))
    const result=Buffer.from(JSON.stringify({eou:id,text:'',raw:''})+'\n')
    for(let i=0;i<3;i++)child.stdout.emit('data',result)
    assert.equal(finals,id===1?1:0)
    assert.equal(errors,1)
    assert.equal(stt.alive,false)
    assert.equal(stt.metrics().gigaamIssue,'gigaam_protocol')
  }
})

test('GigaAM · новое слово через 20 мс после границы без пустого пакета и повтора предшествующей реплики',async t=>{
  const child=sink()
  const stt=new GigaAM(()=>child)
  t.after(()=>stt.close())
  await stt.prepare()
  const spans:number[]=[]
  let samples=0
  child.stdin.write=((value:string)=>{
    const m=JSON.parse(value)
    if('audio' in m){
      assert.ok(m.audio.length>0)
      samples+=Buffer.byteLength(m.audio,'base64')/2
    }else if('eou' in m){
      spans.push(samples)
      samples=0
    }
    return true
  }) as typeof child.stdin.write
  stt.listen({start(){},stop(){},final(){},error:()=>assert.fail()})
  const word=Buffer.alloc(200*8,0xaa)
  stt.push(Buffer.concat([word,Buffer.alloc(500*8,0xd5),word]))
  stt.finish()
  assert.deepEqual(spans,[680*8,220*8])
})

test('GigaAM · ошибка до набора и потеря процесса до начала медиа',async t=>{
  const unavailable=new GigaAM(()=>spawn(process.execPath,['-e','process.exit(1)'],{stdio:['pipe','pipe','ignore']}))
  t.after(()=>unavailable.close())
  await assert.rejects(unavailable.prepare(),/gigaam_unavailable/)
  assert.equal(unavailable.alive,false)
  const child=sink()
  const stt=new GigaAM(()=>child)
  t.after(()=>stt.close())
  await stt.prepare()
  const lost=Promise.withResolvers<void>()
  stt.onUnavailable(lost.resolve)
  child.kill()
  await lost.promise
  assert.equal(stt.alive,false)
})

test('GigaAM · зависший финал закрывает канал, запоздалый результат не публикуется',async t=>{
  const child=sink()
  const stt=new GigaAM(()=>child)
  t.after(()=>stt.close())
  await stt.prepare()
  t.mock.timers.enable({apis:['setTimeout']})
  let errors=0,finals=0
  stt.listen({start(){},stop(){},final:()=>finals++,error:()=>errors++})
  stt.push(Buffer.concat([Buffer.alloc(160,0xaa),Buffer.alloc(480*8,0xd5)]))
  t.mock.timers.tick(2499)
  assert.equal(errors,0)
  t.mock.timers.tick(1)
  child.stdout.emit('data',Buffer.from(JSON.stringify({eou:1,text:'',raw:''})+'\n'))
  assert.equal(errors,1)
  assert.equal(finals,0)
  assert.equal(stt.metrics().gigaamIssue,'gigaam_final_timeout')
})

// Get an independent live-stream reading of the exact archived span.
// The full-context standby may have resolved a previous disagreement;
// exercise the conflict path using the actual short-context decoder.
async function shortContext(clip:Buffer){
  const live=new GigaAM()
  const output=Promise.withResolvers<{text:string,raw?:string}>()
  try{
    await live.prepare()
    live.listen({start(){},stop(){},final(_id,text,raw){output.resolve({text,raw})},
      error(){output.reject(Error('offline_replay_failed'))}})
    for(let i=0;i<clip.length;i+=160){live.push(clip.subarray(i,i+160));await tick()}
    live.finish()
    return await output.promise
  }finally{live.close()}
}

test('GigaAM · резерв на двух звонках различает варианты сумм и обычную запись времени',async t=>{
  if(!gigaamConfigured())return t.skip('Нет локальной модели')
  const standby=new GigaAMStandby()
  t.after(()=>standby.close())
  for(const duration of [108175,175313]){
    const fixture=localCapture(duration)
    if(!fixture)return t.skip('Нет локальной записи')
    const {audio,clock,playing}=fixture
    // Replay the actual received packets, keeping the holes in the WAV
    // clock. The two real recordings share the worker, never the VAD.
    const recording=new Stereo(),mic=new PhoneInput()
    const captions=new Transcript(recording,()=>{})
    const observed=new Map<string,{text:string,raw?:string}>()
    const rescue=new SttRescue({prepare:()=>standby.prepare(),transcribe:pcm=>standby.transcribe(pcm),close(){}})
    t.after(()=>{rescue.close();audio.fill(0)})
    await rescue.prepare()
    assert.ok(rescue.activate((id,text,raw)=>{
      observed.set(id,{text,raw})
      captions.user(id,text,false,raw)
    }))
    const turns:string[]=[]
    const offsets=new Map<string,[number,number]>()
    const frames=new SpeechFrames(()=>{},{
      start(id,offset){turns.push(id);offsets.set(id,[offset,offset]);captions.start(id,offset);rescue.start(id,offset)},
      stop(id,offset,last){offsets.get(id)![1]=offset;captions.stop(id,offset,offset-last<100);rescue.stop(id,offset)}
    })
    const parts:Buffer[]=[]
    const feed=(buffer:Buffer)=>{parts.push(buffer);rescue.append(buffer);frames.push(buffer);rescue.consumed()}
    for(let i=0;i<audio.length;i+=160){
      const piece=audio.subarray(i,i+160)
      recording.append(0,piece,clock[i]+piece.length/8)
      feed(mic.push(piece,!!playing[i/160]))
    }
    feed(mic.finish())
    frames.finish()
    await rescue.drain()
    const metrics=captions.finish(false)
    assert.equal(turns.length,duration===108175?18:26)
    assert.equal(captions.lines.length,turns.length)
    assert.equal(metrics.transcriptMissingTimestamps,0)
    if(duration===108175){
      assert.equal(captions.lines.filter(l=>/\b\d{1,2}:\d{2}\b/.test(l.text)).length,2)
      assert.equal(metrics.sttConflicts,undefined)
      const quantity=captions.lines.find(l=>l.ms===41382)?.text
      assert.ok(quantity&&/ячмен/iu.test(quantity)&&/пшениц/iu.test(quantity))
      assert.ok(!captions.lines.some(l=>/[a-z]{3,}/i.test(l.text)))
    }else{
      const conflicts=metrics.sttConflicts??[]
      assert.ok(conflicts.some(v=>v.ms===51784))
      assert.ok(!conflicts.some(v=>v.ms===146573))
      const priceId=turns[captions.lines.findIndex(l=>l.ms===146573)]
      const [priceStart,priceEnd]=offsets.get(priceId)!
      const compact=await shortContext(Buffer.concat(parts).subarray(priceStart*8,priceEnd*8))
      assert.match(observed.get(priceId)!.text,/10 538/)
      assert.ok(compact.raw&&compact.text&&compact.text!==observed.get(priceId)!.text)
      for(const {ms,endMs,raw,normalized} of conflicts){
        assert.ok(raw&&normalized&&raw!==normalized)
        assert.ok(captions.lines.some(l=>l.speaker==='user'&&l.ms===ms&&l.text===normalized))
        assert.ok(metrics.transcriptSpans.some(s=>s.speaker==='user'&&s.ms===ms&&s.endMs===endMs))
      }
      assert.equal(metrics.transcriptTailMs,173613)
      await t.test('Позднее свидетельство остаётся в CRM и не меняет слова или историю собеседника',()=>{
        // The archive predates late-ACK retention. Exercise the audit path
        // with two real readings of each identical span, varying only the
        // order of delivery. The transport test uses archived cloud finals.
        for(const ms of [51784,146573,165093]){
          const id=turns[captions.lines.findIndex(l=>l.ms===ms)]
          const {text,raw}=id===priceId?compact:observed.get(id)!
          assert.ok(raw&&text)
          const [start,end]=offsets.get(id)!
          const endMs=metrics.transcriptSpans.find(s=>s.ms===ms)!.endMs
          for(const [local,late] of [[text,raw],[raw,text]]){
            for(const mode of ['after','before','withheld','empty','unplaced']){
              const published:string[]=[]
              const view=new Transcript(recording,l=>published.push(l.text))
              view.start(id,start)
              if(mode!=='unplaced')view.stop(id,end)
              view.lateEvidence('unknown',late)
              if(mode==='before'||mode==='withheld')view.lateEvidence(id,late)
              if(mode==='withheld')view.withhold(id,'background')
              else view.user(id,mode==='empty'?'':local,false)
              const before=view.dialogueLines().map(l=>({...l}))
              view.lateEvidence(id,late)
              view.lateEvidence(id,late)
              const audit=view.finish(false)
              assert.deepEqual(view.dialogueLines(),before)
              assert.deepEqual(published,mode==='withheld'||mode==='empty'?[]:[local])
              // One side omitted a number, both disagree, then the
              // equivalent spoken and digit forms of the same price.
              const differs=ms!==165093&&(mode==='after'||mode==='before')
              assert.equal(audit.speechkitLateConflicts,differs?1:undefined)
              assert.deepEqual(audit.sttConflicts,differs?
                [{ms,endMs,raw:late,normalized:local,source:'speechkit_late'}]:undefined)
            }
          }
        }
      })
      await t.test('Одно уточнение числа, без подсказки цены и без спорной реплики в дальнейшей истории',async child=>{
        const [first,following]=captions.lines.filter(l=>l.ms>=146573)
        const disputed={ms:first.ms,endMs:metrics.transcriptSpans.find(s=>s.ms===first.ms)!.endMs,
          raw:compact.raw!,normalized:compact.text}
        const reply=observed.get(turns[captions.lines.indexOf(following)])!
        const stop=metrics.transcriptSpans.find(s=>s.ms===following.ms)!.endMs
        const begin=clock.indexOf(first.ms)
        assert.ok(begin>=0)
        const segment=audio.subarray(begin,clock.findIndex(v=>v>=stop))
        const dir=mkdtempSync(join(tmpdir(),'gigaam-dispute-'))
        const abort=new AbortController()
        const requests:string[]=[],spoken:string[]=[],history:string[]=[]
        const api=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send:(m:string)=>requests.push(m),close(){this.readyState=3},terminate(){this.close()}})
        const pbx=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(){},close(){this.readyState=3},terminate(){this.close()}})
        let input!:SpeechEvents
        const task=conduct({
          id:'',callerId:'',giga:true,speechkit:true,voice:'omni',instructions:'',tools:[],
          signal:abort.signal,recordingPath:join(dir,'call.wav'),onEvent(){},onTool:async()=>assert.fail(),
          turnFocus(latest,_question,_prior,lines){
            history.push(...lines.map(l=>l.text))
            return {instructions:latest}
          }
        },pbx as unknown as WebSocket,api as unknown as WebSocket,
        ()=>({write:text=>spoken.push(text),finish(){},cancel(){}}),
        {listen:events=>{input=events},push(){},finish(){},close(){},metrics(){return {}}})
        child.after(async()=>{
          abort.abort()
          api.emit('close')
          await task
          rmSync(dir,{recursive:true,force:true})
        })
        pbx.emit('message',segment,true)
        input.start('stt_1',0,0)
        input.confirmed?.('stt_1')
        input.stop('stt_1',disputed.endMs-first.ms,disputed.endMs-first.ms)
        input.final('stt_1',disputed.normalized,disputed.raw)
        input.final('stt_1',disputed.normalized,disputed.raw)
        input.lateEvidence?.('stt_1',disputed.raw)
        await tick()
        assert.equal(spoken.length,1)
        assert.match(spoken[0],/сумм/iu)
        assert.doesNotMatch(spoken[0],/\d/u)
        assert.equal(requests.length,0)
        const offset=following.ms-first.ms
        input.start('stt_2',offset,offset)
        input.confirmed?.('stt_2')
        input.stop('stt_2',segment.length/8,segment.length/8)
        input.final('stt_2',reply.text,reply.raw)
        await tick()
        assert.deepEqual(history,[following.text])
        assert.equal(spoken.length,1)
        assert.ok(requests.some(m=>m.includes(following.text)))
        assert.ok(!requests.some(m=>m.includes(disputed.normalized)||m.includes(disputed.raw)))
        abort.abort()
        api.emit('close')
        const {metrics:audited}=await task
        assert.equal(audited.speechkitLateConflicts,1)
        assert.ok(Array.isArray(audited.sttConflicts)&&audited.sttConflicts.length===2)
        assert.deepEqual(audited.sttConflicts.map(v=>v.source),[undefined,'speechkit_late'])
      })
    }
    rescue.close()
  }
})

test('GigaAM · настоящий поток с телефонной записи, обе головы, ни одного облачного запроса',async t=>{
  const fixture=localCapture(60924)
  if(!fixture||!gigaamConfigured())return t.skip('Нет локальной модели или записи')
  const {audio,playing}=fixture
  const stt=new GigaAM()
  const mic=new PhoneInput()
  t.after(()=>{stt.close();audio.fill(0)})
  await stt.prepare()
  const done=Promise.withResolvers<void>()
  let count=0,raw='',text=''
  stt.listen({
    start(){},stop:()=>count++,
    hypothesis:(_id,value)=>{raw+=value},
    final:(_id,value)=>{text+=value;if(--count===0)done.resolve()},
    error:()=>done.reject(Error('gigaam_worker'))
  })
  for(let i=0;i<audio.length&&!count;i+=160)
    stt.push(mic.push(audio.subarray(i,i+160),!!playing[i/160]))
  stt.push(mic.finish())
  stt.finish()
  assert.ok(count>0)
  await done.promise
  assert.ok(/[а-яё]/iu.test(text)&&/[а-яё]/iu.test(raw))
  assert.equal(stt.metrics().gigaamIssue,undefined)
})

test('GigaAM · обрыв диалога сохраняет последние слова, отмена и потеря процесса не ждут финала',async t=>{
  const fixture=localCapture(31447)
  if(!fixture||!gigaamConfigured())return t.skip('Нет локальной модели или записи')
  // The caller speaks up to hangup, with no trailing endpoint pause.
  const clip=fixture.audio.subarray(fixture.clock.findIndex(ms=>ms>=29600))
  const dir=mkdtempSync(join(tmpdir(),'gigaam-tail-'))
  t.after(()=>{fixture.audio.fill(0);rmSync(dir,{recursive:true,force:true})})
  for(const mode of ['api_closed','aborted','gigaam_error','loss_after_hangup']){
    const abort=new AbortController()
    const opts:Options={id:'',callerId:'',giga:true,voice:'omni',instructions:'',tools:[],
      signal:abort.signal,recordingPath:join(dir,mode+'.wav'),onEvent(){},onTool:async()=>assert.fail()}
    let requests=0
    const api=new TextDialog(campaignInstructions(opts,'omni'),[],async()=>{requests++;throw Error('offline')})
    const pbx=Object.assign(new EventEmitter(),{readyState:1,bufferedAmount:0,send(){},close(){}})
    const child=mode==='api_closed'?undefined:sink()
    const stt=child?new GigaAM(()=>child):new GigaAM()
    t.after(()=>stt.close())
    await stt.prepare()
    const result=conduct(opts,pbx as unknown as WebSocket,api.asSocket(),()=>assert.fail(),stt)
    for(let i=0;i<clip.length;i+=160)pbx.emit('message',clip.subarray(i,i+160),true)
    const at=performance.now()
    if(mode==='api_closed')api.close()
    else if(mode==='aborted')abort.abort()
    else{
      if(mode==='loss_after_hangup')pbx.emit('close',1000)
      child!.kill()
    }
    const {metrics,transcript}=await result
    assert.equal(requests,0)
    assert.equal(metrics.reason,mode==='loss_after_hangup'?'phone_closed':mode)
    assert.equal(stt.alive,false)
    if(mode==='api_closed'){
      assert.equal(transcript.length,1)
      assert.ok(transcript[0].speaker==='user'&&/[а-яё]/iu.test(transcript[0].text))
      assert.deepEqual(metrics.transcriptGaps,[])
    }else{
      assert.ok(performance.now()-at<3000,'unexpected five-second drain')
      assert.equal(transcript.length,0)
      assert.ok(Array.isArray(metrics.transcriptGaps)&&metrics.transcriptGaps.length)
    }
  }
})
