import test,{type TestContext} from 'node:test'
import {strict as assert} from 'node:assert'
import {spawn} from 'node:child_process'
import {setImmediate as tick} from 'node:timers/promises'
import {SpeechKit} from './speechkit.ts'
import {SttRescue} from './stt-rescue.ts'
import {archive} from './speechkit-bench.ts'
import {pcma} from './pcma.ts'
import {PhoneInput} from './input.ts'

// No SIP, cloud, or external credentials. Exercise transport failures
// over locally recorded audio and the real SpeechKit probe.
const real=archive()
// Archive replay runs much faster than a phone. Drain the test pipe before
// it trips the production overrun guard instead of the intended EOU timeout.
async function drainSink(worker:ReturnType<typeof spawn>){
  const pipe=worker.stdin
  if(!pipe||pipe.destroyed||pipe.writableLength<8192)return
  await new Promise<void>((resolve,reject)=>pipe.write('',err=>err?reject(err):resolve()))
}
test('Резерв · подтверждённое не повторяется, в работе сохраняется начало следующей фразы',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  const seen:Buffer[]=[]
  const results:string[]=[]
  const rescue=new SttRescue({async prepare(){},async transcribe(pcm){seen.push(Buffer.from(pcm));return ''},close(){}})
  t.after(()=>rescue.close())
  await rescue.prepare()
  const pieces=real.finals.slice(0,3).map(f=>real.audio.subarray(f.words[0].ms*8,f.endMs*8))
  let samples=0
  for(const [i,part] of pieces.entries()){
    rescue.append(part)
    const id='stt_'+(i+1)
    rescue.start(id,samples/8)
    if(i===2)assert.equal(rescue.activate(id=>results.push(id)),true)
    samples+=part.length
    rescue.stop(id,samples/8)
    if(!i)rescue.accept(id)
    rescue.consumed()
  }
  await tick()
  assert.deepEqual(results,['stt_2','stt_3'])
  assert.equal(rescue.activate(()=>assert.fail()),false)
  for(const [i,data] of seen.entries()){
    const raw=pieces[i+1]
    assert.equal(raw.length*2,data.length)
    assert.ok(raw.every((v,n)=>pcma[v]===data.readInt16LE(n*2)))
  }
})

test('Зависание распознавания · тот же канал продолжает принимать речь после таймаута',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  // An isolated stdin sink with the worker ready signal. Deliberately
  // withhold all EOU acknowledgments. No calls to Yandex or invented text.
  const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
  const first=Promise.withResolvers<void>()
  let attempts=0
  const stt=new SpeechKit({async prepare(){},async transcribe(pcm){
    assert.ok(pcm.length>0)
    attempts++
    return ''
  },close(){}},()=>sink)
  t.after(()=>stt.close())
  await stt.prepare()
  const mic=new PhoneInput()
  const starts:string[]=[],stops:string[]=[],finals:string[]=[]
  let errors=0
  stt.listen({
    start:id=>starts.push(id),stop:id=>stops.push(id),
    final:(id,text)=>{finals.push(id);assert.equal(text,'');first.resolve()},
    error(){errors++;first.reject(Error('SIP would be disconnected'))}
  })
  let offset=0
  for(const turn of [1,2]){
    while(offset<real.audio.length&&stops.length<turn){
      stt.push(mic.push(real.audio.subarray(offset,offset+160),!!real.playing[offset/160]))
      offset+=160
      if(sink.stdin.writableLength>=8192)await drainSink(sink)
      if(offset%3200===0)await tick()
    }
    assert.equal(stops.length,turn)
    if(turn===1)await first.promise
    await tick()
    assert.equal(attempts,turn)
    assert.equal(errors,0)
    assert.deepEqual(finals,stops)
  }
  mic.finish()
  assert.equal(stt.metrics().speechkitIssue,'stt_final_timeout')
  assert.equal(stt.metrics().localSttDelayedPreviews,1)
  assert.ok(Number(stt.metrics().localSttReused)>=1)
  assert.deepEqual(stt.metrics().localSttTurns,[1,2])
  const endToFinal=stt.metrics().localSttEndToFinalMs
  assert.ok(Array.isArray(endToFinal)&&endToFinal.length===2&&endToFinal[0]>=650)
  assert.deepEqual(starts,stops)
})

test('SpeechKit · резерв считает только запоздавший финал, побеждает ровно один результат',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  const text=real.finals[0].text.trim()
  for(const mode of ['fast','late','early','emptyLate','timeout','close']){
    const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
    const pending=Promise.withResolvers<string>()
    const finals:string[]=[]
    let attempts=0,stopped=false
    const stt=new SpeechKit({async prepare(){},transcribe(){attempts++;return pending.promise},close(){}},()=>sink)
    t.after(()=>stt.close())
    await stt.prepare()
    stt.listen({
      start(){},stop(){stopped=true},error(){assert.fail()},
      final(_id,v){finals.push(v)}
    })
    const mic=new PhoneInput()
    for(let i=0;i<real.audio.length&&!stopped;i+=160){
      stt.push(mic.push(real.audio.subarray(i,i+160),!!real.playing[i/160]))
      if(sink.stdin.writableLength>=8192)await drainSink(sink)
      if(i%3200===0)await tick()
    }
    mic.finish()
    assert.ok(stopped)
    const cloud=()=>sink.stdout.emit('data',Buffer.from(JSON.stringify({eou:1,text})+'\n'))
    t.mock.timers.tick(399)
    assert.equal(attempts,0)
    if(mode==='fast')cloud()
    t.mock.timers.tick(1)
    assert.equal(attempts,mode==='fast'?0:1)
    if(mode==='close')stt.close()
    if(mode==='early'||mode==='emptyLate')pending.resolve('')
    t.mock.timers.tick(299)
    await tick()
    assert.equal(stt.metrics().speechkitIssue,undefined)
    assert.deepEqual(finals,mode==='fast'?[text]:[])
    t.mock.timers.tick(1)
    await tick()
    if(mode==='early'||mode==='emptyLate')assert.deepEqual(finals,[])
    if(mode==='late'||mode==='emptyLate')cloud()
    if(mode==='timeout'){
      t.mock.timers.tick(300)
      assert.equal(stt.metrics().speechkitIssue,'stt_final_timeout')
      cloud() // The retired stream cannot publish.
      assert.deepEqual(finals,[])
    }
    pending.resolve('')
    await tick()
    t.mock.timers.tick(4500)
    await tick()
    const local=mode==='timeout'||mode==='early'
    assert.deepEqual(finals,mode==='close'?[]:local?['']:[text])
    assert.equal(attempts,mode==='fast'?0:1)
    assert.deepEqual(stt.metrics().localSttTurns,local?[1]:undefined)
    stt.close()
  }
})

test('SpeechKit · опоздавший ответ не дублирует локальную реплику и сохраняет следующий ход',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  const [first,second,third]=real.finals.map(f=>f.text.trim())
  for(const mode of ['lateAck','unsafe','empty','crossed','stalled','close']){
    const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
    const finals:[string,string][]=[]
    const evidence:[string,string][]=[]
    const saved=[first,second]
    const stt=new SpeechKit({async prepare(){},async transcribe(){return saved.shift()??''},close(){}},()=>sink)
    t.after(()=>stt.close())
    await stt.prepare()
    const mic=new PhoneInput()
    let turns=0,offset=0
    const cuts:number[]=[]
    stt.listen({
      start(){},stop(_id,end){turns++;cuts.push(end)},final(id,text){finals.push([id,text])},error(){assert.fail()},
      lateEvidence(id,text){evidence.push([id,text])}
    })
    const next=async()=>{
      const before=turns
      while(offset<real.audio.length&&turns===before){
        stt.push(mic.push(real.audio.subarray(offset,offset+160),!!real.playing[offset/160]))
        offset+=160
        if(sink.stdin.writableLength>=8192)await drainSink(sink)
      }
      assert.equal(turns,before+1)
    }
    const ack=(eou:number,text:string,uncertain=false)=>sink.stdout.emit('data',Buffer.from(JSON.stringify({eou,text,uncertain})+'\n'))
    await next()
    t.mock.timers.tick(400)
    await tick()
    t.mock.timers.tick(300)
    if(mode==='close')stt.close()
    await tick()
    if(mode==='crossed'||mode==='stalled'){
      const gap:number=real.finals[1].words[0].ms-real.finals[0].endMs
      assert.ok(gap>6000)
      t.mock.timers.tick(gap)
      await tick()
      assert.equal(stt.metrics().speechkitIssue,undefined)
      assert.deepEqual(finals,[['stt_1',first]])
    }
    if(mode==='lateAck'||mode==='unsafe'||mode==='empty'){
      assert.deepEqual(finals,[['stt_1',first]])
      await next()
      ack(1,mode==='empty'?'':first,mode==='unsafe')
      ack(2,second)
      await tick()
      assert.deepEqual(finals,[['stt_1',first],['stt_2',second]])
      assert.deepEqual(stt.metrics().speechkitLateAcks,[1])
    }
    if(mode==='crossed'){
      await next()
      // The next acknowledged cursor crossed our first local cut.
      // Reuse the two actual timestamps and only the recorded answers.
      sink.stdout.emit('data',Buffer.from(JSON.stringify({
        eou:1,text:'',uncertain:true,cursorOverrunMs:cuts[1]-cuts[0]
      })+'\n'))
      ack(2,'',true)
      await tick()
      await next()
      ack(3,third)
      await tick()
      assert.deepEqual(finals,[['stt_1',first],['stt_2',second],['stt_3',third]])
      assert.deepEqual(stt.metrics().speechkitCursorOverrunTurns,[1])
      assert.deepEqual(stt.metrics().speechkitLateAcks,[])
    }
    if(mode==='stalled'){
      await next()
      t.mock.timers.tick(400)
      await tick()
      t.mock.timers.tick(300)
      await tick()
      assert.deepEqual(finals,[['stt_1',first],['stt_2',second]])
    }
    t.mock.timers.tick(4500)
    await tick()
    assert.deepEqual(evidence,mode==='lateAck'?[['stt_1',first]]:[])
    assert.equal(stt.metrics().speechkitIssue,mode==='stalled'?'stt_final_timeout':undefined)
    if(mode==='close')assert.deepEqual(finals,[])
    else {
      assert.deepEqual(stt.metrics().speechkitLateTurns,mode==='stalled'?[1,2]:[1])
      const repaired=mode==='crossed'||mode==='stalled'?[1,2]:[1]
      assert.deepEqual(stt.metrics().localSttRepairedTurns,repaired)
      assert.deepEqual(stt.metrics().localSttTurns,repaired)
    }
    mic.finish()
    stt.close()
  }
})

test('SpeechKit и GigaAM · два запоздалых подтверждения не отключают облако и не повторяют ответ',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
  const texts=real.finals.slice(0,3).map(f=>f.text.trim())
  const seen:string[]=[],late:string[]=[],cuts:string[]=[]
  const mic=new PhoneInput()
  let pos=0,turn=0
  const stt=new SpeechKit({
    predecodeDuringPause:true,async prepare(){},async transcribe(){return texts[turn]},close(){}
  },()=>sink)
  t.after(()=>{mic.finish();stt.close()})
  await stt.prepare()
  stt.listen({
    start(){},stop(id){cuts.push(id)},error(){assert.fail('Поток остановлен')},
    final(id,text){assert.equal(text,texts[seen.length]);seen.push(id)},
    lateEvidence(id,text){assert.equal(text,texts[late.length]);late.push(id)}
  })
  async function next(){
    turn=cuts.length
    while(pos<real!.audio.length&&cuts.length===turn){
      stt.push(mic.push(real!.audio.subarray(pos,pos+160),!!real!.playing[pos/160]))
      pos+=160
      await drainSink(sink)
    }
    assert.equal(cuts.length,turn+1)
  }
  const ack=(n:number)=>sink.stdout.emit('data',Buffer.from(JSON.stringify({eou:n,text:texts[n-1]})+'\n'))
  for(let n=1;n<=2;n++){
    await next()
    t.mock.timers.tick(239)
    await tick()
    assert.equal(seen.length,n-1)
    t.mock.timers.tick(1)
    await tick()
    assert.deepEqual(seen,cuts)
  }
  assert.equal(stt.metrics().speechkitIssue,undefined)
  ack(1)
  ack(2)
  t.mock.timers.tick(4500)
  await next()
  ack(3)
  await tick()
  assert.deepEqual(seen,cuts)
  assert.deepEqual(late,cuts.slice(0,2))
  assert.deepEqual(stt.metrics().localSttTurns,[1,2])
  assert.deepEqual(stt.metrics().speechkitLateAcks,[1,2])
  assert.equal(stt.metrics().speechkitIssue,undefined)
})

// Hold an actual preview open across the fallback deadline. The worker
// only reads the audio stream. Tests inject archived ACKs where indicated.
async function blockedPreview(t:TestContext,source:NonNullable<typeof real>){
  const [first,second]=source.finals.map(f=>f.text.trim())
  // Keep the output side open briefly after finish(), as the RPC can
  // acknowledge its last EOU after stdin closes. No network or credentials.
  const sink=spawn(process.execPath,['-e',`
    process.stdin.once('end',()=>setTimeout(()=>{},6000))
    process.stdin.resume()
    console.log(JSON.stringify({ready:true}))
  `],{stdio:['pipe','pipe','ignore']})
  const work=Promise.withResolvers<string>()
  const finals:[string,string][]=[]
  const decoded:Buffer[]=[],audio:Buffer[]=[]
  const mic=new PhoneInput()
  let alive=true,errors=0,pos=0,cuts=0,start=0,end=0
  const stt=new SpeechKit({
    predecodeDuringPause:true,get alive(){return alive},async prepare(){},
    async transcribe(pcm){
      decoded.push(Buffer.from(pcm))
      return decoded.length===1?work.promise:second
    },close(){alive=false}
  },()=>sink)
  t.after(()=>{work.resolve('');stt.close();mic.finish()})
  await stt.prepare()
  stt.listen({
    start(_id,ms){start=ms*8},stop(_id,ms){end=ms*8;cuts++},
    error(){errors++},final(id,text){finals.push([id,text])}
  })
  const next=async()=>{
    const before=cuts
    while(pos<source.audio.length&&before===cuts){
      const data=mic.push(source.audio.subarray(pos,pos+160),!!source.playing[pos/160])
      audio.push(data)
      stt.push(data)
      pos+=160
      await drainSink(sink)
    }
    assert.equal(cuts,before+1)
    t.mock.timers.tick(120)
    await tick()
    return Buffer.concat(audio).subarray(start,end)
  }
  const emit=(event:object)=>sink.stdout.emit('data',Buffer.from(JSON.stringify(event)+'\n'))
  await next()
  assert.equal(decoded.length,1)
  return {first,second,stt,next,decoded,finals,get errors(){return errors},
    ack:(eou:number,text:string)=>emit({eou,text}),
    release:()=>work.resolve(first),
    releaseEmpty:()=>work.resolve(''),
    loseLocal:()=>{alive=false;work.resolve('')},
    loseCloud:()=>emit({error:'stt_transport'})}
}

test('SpeechKit · пустой быстрый резерв не отключает облако и не подменяет следующую реплику',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  for(const mode of ['live','beforeDeadline','drain','drainTimeout']){
    const f=await blockedPreview(t,real)
    f.releaseEmpty()
    t.mock.timers.tick(120) // 240 ms since the end of the actual turn
    await tick()
    const closing=mode==='drain'||mode==='drainTimeout'
    if(closing)f.stt.finish()
    t.mock.timers.tick(759)
    assert.deepEqual(f.finals,[])
    if(mode==='beforeDeadline')f.ack(1,f.first)
    t.mock.timers.tick(1)
    await tick()
    assert.equal(f.stt.metrics().speechkitIssue,undefined)
    if(closing){
      t.mock.timers.tick(3499)
      assert.deepEqual(f.finals,[])
      if(mode==='drain')f.ack(1,f.first)
      t.mock.timers.tick(1)
      await tick()
      assert.equal(f.stt.metrics().speechkitIssue,mode==='drain' ? undefined : 'stt_final_timeout')
      assert.deepEqual(f.finals,[['stt_1',mode==='drain'?f.first:'']])
    }else{
      const expected=['stt_1',mode==='live'?'':f.first]
      assert.deepEqual(f.finals,[expected])
      if(mode==='live')f.ack(1,f.first)
      await f.next()
      f.ack(2,f.second)
      await tick()
      assert.deepEqual(f.finals,[expected,['stt_2',f.second]])
      assert.equal(f.stt.metrics().speechkitIssue,undefined)
      assert.deepEqual(f.stt.metrics().speechkitLateAcks,mode==='live'?[1]:undefined)
    }
    assert.equal(f.errors,0)
    f.stt.close()
  }
})

test('SpeechKit · после выхода GigaAM облако получает полные 4500 мс с конца реплики',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  for(const mode of ['dead','stalled','bothLost','expired']){
    const f=await blockedPreview(t,real)
    t.mock.timers.tick(120)
    if(mode==='bothLost')f.loseCloud()
    if(mode==='stalled')t.mock.timers.tick(760)
    f.loseLocal()
    await tick()
    if(mode==='bothLost'){
      assert.equal(f.errors,1)
      assert.equal(f.stt.metrics().speechkitIssue,'stt_local_unavailable')
      assert.deepEqual(f.finals,[])
      continue
    }
    if(mode!=='stalled')t.mock.timers.tick(760)
    t.mock.timers.tick(3499)
    assert.equal(f.errors,0)
    if(mode==='expired'){
      t.mock.timers.tick(1)
      assert.equal(f.errors,1)
      assert.equal(f.stt.metrics().speechkitIssue,'stt_final_timeout')
      continue
    }
    f.ack(1,f.first)
    await f.next()
    f.ack(2,'')
    await tick()
    t.mock.timers.tick(4500)
    assert.deepEqual(f.finals,[['stt_1',f.first],['stt_2','']])
    assert.equal(f.decoded.length,1)
    assert.equal(f.errors,0)
    assert.equal(f.stt.metrics().speechkitIssue,undefined)
    f.stt.close()
  }
})

test('SpeechKit · освободившийся резерв берёт только ещё ожидающую реплику',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  for(const mode of ['retry','cloud','close']){
    const f=await blockedPreview(t,real)
    // The first ACK arrived while its preview was still busy. The second
    // span must never use the first span's text or PCM.
    f.ack(1,f.first)
    const actual=await f.next()
    t.mock.timers.tick(120)
    t.mock.timers.tick(60)
    assert.equal(f.decoded.length,1)
    if(mode==='cloud')f.ack(2,f.second)
    if(mode==='close')f.stt.close()
    f.release()
    await tick()
    if(mode==='retry'){
      assert.equal(f.decoded.length,2)
      assert.equal(f.decoded[1].length,actual.length*2)
      assert.ok(actual.every((v,n)=>pcma[v]===f.decoded[1].readInt16LE(2*n)))
      assert.deepEqual(f.stt.metrics().localSttTurns,[2])
      f.ack(2,f.second)
    }else assert.equal(f.decoded.length,1)
    t.mock.timers.tick(4500)
    assert.deepEqual(f.finals,mode==='close'?[['stt_1',f.first]]:[['stt_1',f.first],['stt_2',f.second]])
    assert.equal(f.stt.metrics().speechkitIssue,undefined)
    assert.equal(f.errors,0)
    f.stt.close()
  }
})

test('Недоступный поток до набора · не подменяем SpeechKit локальным распознаванием',async t=>{
  const offline=()=>spawn(process.execPath,['-e','process.exit(1)'],{stdio:['pipe','pipe','ignore']})
  for(const ready of [true,false]){
    const stt=new SpeechKit({async prepare(){if(!ready)throw Error('unavailable')},async transcribe(){return ''},close(){}},offline)
    t.after(()=>stt.close())
    await assert.rejects(stt.prepare(),/speechkit_unavailable/)
    assert.equal(stt.metrics().localSttTurns,undefined)
  }
})

test('Пустой или обрезанный финал · локальная проверка не выключает SpeechKit и не меняет порядок',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  t.mock.timers.enable({apis:['setTimeout']})
  const [first,second]=real.finals.map(f=>f.text.trim())
  for(const mode of ['empty','uncertain','timeout','close','disconnect']){
    const sink=spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
    const wait=Promise.withResolvers<string>()
    const finals:[string,string][]=[]
    const decoded:Buffer[]=[]
    const stt=new SpeechKit({async prepare(){},transcribe(pcm){decoded.push(Buffer.from(pcm));return wait.promise},close(){}},()=>sink)
    t.after(()=>stt.close())
    await stt.prepare()
    const mic=new PhoneInput()
    const audio:Buffer[]=[]
    let start=0,end=0,n=0
    stt.listen({
      start(id,offset){if(id==='stt_1')start=offset*8},
      stop(id,offset){if(id==='stt_1')end=offset*8;n++},
      final(id,text){finals.push([id,text])},
      error(){assert.fail()}
    })
    for(let i=0;i<real.audio.length&&n<2;i+=160){
      const piece=mic.push(real.audio.subarray(i,i+160),!!real.playing[i/160])
      audio.push(piece)
      stt.push(piece)
      if(sink.stdin.writableLength>=8192)await drainSink(sink)
    }
    mic.finish()
    assert.equal(n,2)
    const emit=(eou:number,text:string,uncertain=false)=>sink.stdout.emit('data',Buffer.from(JSON.stringify({eou,text,uncertain})+'\n'))
    emit(1,mode==='uncertain'?second:'',mode==='uncertain')
    emit(2,second)
    await tick()
    assert.deepEqual(finals,[])
    assert.equal(decoded.length,1)
    const capture=Buffer.concat(audio).subarray(start,end)
    assert.equal(decoded[0].length,capture.length*2)
    assert.ok(capture.every((v,n)=>pcma[v]===decoded[0].readInt16LE(2*n)))
    if(mode==='close')stt.close()
    if(mode==='timeout')t.mock.timers.tick(1001)
    if(mode==='disconnect')sink.stdout.emit('data',Buffer.from(JSON.stringify({error:'stt_transport'})+'\n'))
    wait.resolve(first)
    await tick()
    assert.deepEqual(finals,mode==='close'?[]:[['stt_1',mode==='timeout'?'':first],['stt_2',second]])
    assert.equal(stt.metrics().speechkitIssue,mode==='disconnect'?'stt_transport':undefined)
    assert.equal(stt.metrics().speechkitEmpty,1)
    assert.deepEqual(stt.metrics().localSttRepairedTurns,mode==='close'||mode==='timeout'?undefined:[1])
    assert.equal(stt.metrics().localSttRepairTimeouts,mode==='timeout'?1:undefined)
    stt.close()
  }
})

test('SpeechKit · звонок не ждёт прогрева резервного распознавателя',{timeout:5000},async t=>{
  const sink=()=>spawn(process.execPath,['-e','process.stdin.resume(); console.log(JSON.stringify({ready:true}))'],{stdio:['pipe','pipe','ignore']})
  const warming=Promise.withResolvers<void>()
  let closed=false
  const stt=new SpeechKit({prepare:()=>warming.promise,async transcribe(){return assert.fail()},close(){closed=true;warming.resolve()}},sink)
  t.after(()=>stt.close())
  await stt.prepare()
  assert.equal(typeof stt.metrics().speechkitReadyMs,'number')
  stt.listen({start(){},stop(){},final(){},error(){assert.fail()}})
  assert.ok(closed)
  assert.equal(stt.metrics().localSttTurns,undefined)
})

test('SpeechKit · готовность резерва не обрывает подключение дольше трёх секунд',{timeout:9000},async t=>{
  const slow=()=>spawn(process.execPath,['-e','process.stdin.resume(); setTimeout(()=>console.log(JSON.stringify({ready:true})),3100)'],{stdio:['pipe','pipe','ignore']})
  const stt=new SpeechKit({async prepare(){},async transcribe(){return assert.fail()},close(){}},slow)
  t.after(()=>stt.close())
  await stt.prepare()
  assert.ok(Number(stt.metrics().speechkitReadyMs)>=3000)
  assert.equal(stt.metrics().speechkitIssue,undefined)
  assert.equal(stt.metrics().localSttTurns,undefined)
})

test('Ранний расчёт · дожидаемся всей паузы и исключаем повторное использование при продолжении речи',async t=>{
  if(!real)return t.skip('Нет локальной записи')
  const mic=new PhoneInput()
  const buffers:Buffer[]=[]
  for(let i=0;i<real.audio.length;i+=160)
    buffers.push(mic.push(real.audio.subarray(i,i+160),!!real.playing[i/160]))
  buffers.push(mic.finish())
  const filtered=Buffer.concat(buffers)
  const gate=filtered.findIndex((v,i)=>v!==0xd5&&filtered.subarray(i+1,i+2081).length===2080&&filtered.subarray(i+1,i+2081).every(b=>b===0xd5))
  assert.ok(gate>=0)
  const edge=gate+161
  const actual=filtered.subarray(Math.max(0,edge-8000))
  const offset=Math.min(edge,8000)
  const later=actual.findIndex((v,i)=>i>offset+1920&&v!==0xd5)
  assert.ok(later>offset)
  for(const end of [offset+1920,later+1]){
    let calls=0,delivered=0,verified=false
    const rescue=new SttRescue({async prepare(){},async transcribe(pcm){
      calls++
      if(pcm.length===end*2)verified=actual.subarray(0,end).every((v,i)=>pcm.readInt16LE(i*2)===pcma[v])
      return ''
    },close(){}})
    t.after(()=>rescue.close())
    await rescue.prepare()
    rescue.start('stt_1',0)
    rescue.append(actual.subarray(0,offset))
    rescue.preview('stt_1',offset,offset+1920)
    await tick()
    assert.equal(calls,0,'Whisper не должен дублировать работу SpeechKit')
    rescue.activate(()=>{delivered++})
    rescue.preview('stt_1',offset,offset+1920)
    await tick()
    assert.equal(delivered,0)
    rescue.append(actual.subarray(offset,end))
    rescue.stop('stt_1',end/8)
    await tick()
    assert.equal(calls,end===later+1?2:1)
    assert.ok(verified)
    assert.equal(delivered,1)
  }
})
