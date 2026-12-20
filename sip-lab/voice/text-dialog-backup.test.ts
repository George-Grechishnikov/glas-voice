import assert from 'node:assert/strict'
import test,{type TestContext} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {existsSync,readFileSync} from 'node:fs'
import {TextDialog,type Completion,type Tool,type Transport} from './yandex-dialog.ts'
import {protocol} from './intro.ts'
import {fixedPhrases} from './local-profile.ts'

// Protocol tests use the existing speech bank, plus an optional private
// replay of the actual call. No API connection or recording is created.
const script=(prefix:string)=>fixedPhrases.find(line=>line.startsWith(prefix))!
const question=script('А откуда именно')
const reply=script('Сколько тонн готовы')
const input=script('Что у вас сейчас')
const finish={name:'end_call',description:'Заверши разговор',parameters:{type:'object',properties:{}}}
const headers={'content-type':'text/event-stream'}
const chunk=(content:string,done=false)=>Buffer.from('data: '+JSON.stringify({
  choices:[{index:0,delta:{content},finish_reason:done?'stop':null}]
})+'\n\n'+(done?'data: [DONE]\n\n':''))

function harness(t:TestContext,respond:Transport,tools:Tool[]=[finish]){
  t.mock.timers.enable({apis:['setTimeout']})
  const requests:Completion[]=[],signals:AbortSignal[]=[]
  const post:Transport=(body,signal)=>{
    requests.push(body);signals.push(signal)
    return respond(body,signal)
  }
  post.prepare=respond.prepare
  const dialog=new TextDialog(protocol,tools,post)
  t.after(()=>dialog.close())
  const events:Record<string,any>[]=[]
  dialog.on('message',data=>events.push(JSON.parse(data.toString())))
  const send=(e:object)=>dialog.send(JSON.stringify(e))
  const user=(text=input)=>send({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text}]}})
  const metadata={purpose:'caller',turn:'1',request:'manual_1'}
  const start=(afterMs?:number,other:object={})=>send({type:'response.create',response:{
    metadata,tool_choice:'none',...(afterMs!==undefined?{backup:{text:question,afterMs}}:{}),...other
  }})
  const checkBackup=()=>{
    assert.deepEqual(events.map(e=>e.type),['response.created','response.done'])
    assert.deepEqual(events[0].response.metadata,metadata)
    const r=events[1].response
    assert.equal(r.backup,true)
    assert.equal(r.id,events[0].response.id)
    assert.equal(r.status,'completed')
    assert.equal(r.output[0].content[0].text,question)
  }
  return {events,send,user,start,requests,signals,dialog,checkBackup}
}

for(const stage of ['headers','stream'])test('Зависание транспорта не блокирует следующий ход · '+stage,async t=>{
  const late=Promise.withResolvers<Response>()
  let cancelled=false,requests=0
  const stalled=new Response(new ReadableStream<Uint8Array>({cancel(){cancelled=true}}),{headers})
  const b=harness(t,async()=>{
    if(++requests>1)return new Response(chunk(reply,true),{headers})
    return stage==='headers'?late.promise:stalled
  })
  b.user()
  b.start()
  await tick()
  t.mock.timers.tick(7999)
  assert.equal(b.events.length,1)
  t.mock.timers.tick(1)
  await tick()
  assert.ok(b.signals[0].aborted)
  assert.equal(b.dialog.timing[0].issue,'timeout')
  assert.deepEqual(b.events.map(e=>e.type),['response.created','error'])
  b.user()
  b.start()
  if(stage==='headers')late.resolve(stalled)
  await tick()
  assert.equal(cancelled,true)
  assert.equal(stalled.body?.locked,false)
  assert.equal(b.events.filter(e=>e.type==='error').length,1)
  assert.equal(b.events.at(-1)?.response.output[0].content[0].text,reply)
})

test('Исправление при завершении текста оставляет в истории только озвученную реплику',async t=>{
  const b=harness(t,async()=>new Response(chunk(reply,true),{headers}))
  b.dialog.on('message',raw=>{
    const e=JSON.parse(raw.toString())
    if(e.type!=='response.output_text.done'||b.requests.length!==1)return
    b.send({type:'conversation.item.delete',item_id:e.item_id})
    b.send({type:'conversation.item.create',item:{type:'message',role:'assistant',content:[{type:'output_text',text:question}]}})
  })
  b.user()
  b.start()
  await tick()
  b.user()
  b.start()
  await tick()
  assert.deepEqual(b.requests[1].messages.filter(x=>x.role==='assistant'),[{role:'assistant',content:question}])
})

test('Локальный ответ не создаёт HTTP-запрос и удаляется из истории при прерывании',async t=>{
  const b=harness(t,async()=>new Response(chunk(reply,true),{headers}),[])
  b.user()
  b.start(0)
  await tick()
  b.checkBackup()
  assert.equal(b.requests.length,0)
  assert.deepEqual(b.dialog.timing,[])
  b.send({type:'conversation.item.delete',item_id:b.events[1].response.output[0].id})
  b.user()
  b.start()
  await tick()
  assert.ok(!b.requests[0].messages.some(x=>x.role==='assistant'))
})

test('До первого текста выбран один локальный ответ, поздний HTTP не затрагивает новый ход',async t=>{
  const late=Promise.withResolvers<Response>()
  const b=harness(t,async()=>b.requests.length===1?late.promise:new Response(chunk(reply,true),{headers}))
  b.user()
  b.start(800)
  await tick()
  assert.deepEqual(b.requests[0],{messages:[{role:'system',content:protocol},{role:'user',content:input}],temperature:0.6})
  t.mock.timers.tick(799)
  assert.equal(b.events.length,1)
  t.mock.timers.tick(1)
  b.checkBackup()
  assert.ok(b.signals[0].aborted)
  assert.equal(b.dialog.timing[0].issue,'local_fallback')
  assert.equal(b.dialog.timing[0].firstTextMs,undefined)
  const sample={...b.dialog.timing[0]}
  b.user()
  b.start(900)
  late.resolve(new Response(chunk(reply,true),{headers}))
  await tick()
  t.mock.timers.tick(8000)
  assert.deepEqual(b.dialog.timing[0],sample)
  assert.deepEqual(b.requests[1].messages.filter(x=>x.role==='assistant'),[{role:'assistant',content:question}])
  assert.equal(b.requests.length,2)
  assert.equal(b.events.filter(e=>e.type==='response.done').length,2)
  assert.equal(b.events.filter(e=>e.type==='response.output_text.delta').length,1)
  assert.equal(b.events.at(-1)?.response.backup,undefined)
  assert.ok(!b.signals[1].aborted)
})

for(const mode of ['idle','closed','busy'])test('Подготовка TLS после резерва без повторного запроса · '+mode,async t=>{
  let prepares=0
  const post:Transport=(_body,signal)=>new Promise((_resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })
  post.prepare=()=>{prepares++}
  const b=harness(t,post)
  b.dialog.on('message',raw=>{
    const e=JSON.parse(raw.toString())
    if(e.type!=='response.done'||!e.response.backup)return
    assert.ok(b.signals[0].aborted)
    if(mode==='closed')b.dialog.close()
    if(mode==='busy'){b.user();b.start()}
  })
  b.user()
  b.start(800)
  await tick()
  t.mock.timers.tick(799)
  assert.equal(prepares,0)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(prepares,mode==='idle'?1:0)
  assert.equal(b.requests.length,mode==='busy'?2:1)
  assert.equal(b.events.filter(e=>e.type==='response.done').length,1)
  assert.ok(!b.events.some(e=>e.type==='error'))
})

test('Заголовки без текста не отменяют резерв, поздний SSE не звучит',async t=>{
  const body=new TransformStream<Uint8Array,Uint8Array>()
  const writer=body.writable.getWriter()
  const b=harness(t,async()=>new Response(body.readable,{headers}))
  b.user()
  b.start(300)
  await tick()
  assert.equal(b.dialog.timing[0].http,200)
  t.mock.timers.tick(300)
  b.checkBackup()
  await tick()
  await assert.rejects(writer.write(chunk(reply,true)),{name:'AbortError'})
  await tick()
  b.checkBackup()
  assert.equal(b.dialog.timing[0].issue,'local_fallback')
  assert.equal(b.dialog.timing[0].firstTextMs,undefined)
})

const reset=()=>Object.assign(Error('socket hang up'),{code:'ECONNRESET'})
for(const end of ['timeout','stop','disconnect'])test('Первый пробел не отключает резерв · '+end,async t=>{
  const body=new TransformStream<Uint8Array,Uint8Array>()
  const writer=body.writable.getWriter()
  const b=harness(t,async()=>new Response(body.readable,{headers}))
  b.user()
  b.start(500)
  await writer.write(chunk(' \n'))
  await tick()
  assert.equal(b.events.length,1)
  if(end==='timeout'){
    t.mock.timers.tick(500)
    b.checkBackup()
    await tick()
    await assert.rejects(writer.write(chunk(reply,true)),{name:'AbortError'})
  }else if(end==='stop')await writer.write(chunk(' ',true))
  else await writer.abort(reset())
  await tick()
  b.checkBackup()
  t.mock.timers.tick(9000)
  b.checkBackup()
  assert.equal(b.requests.length,1)
  assert.equal(b.dialog.timing[0].firstTextMs,undefined)
  assert.equal(b.dialog.timing[0].issue,'local_fallback')
})

test('Отдельные пробелы между словами сохраняются, начальный пропускается',async t=>{
  const i=reply.indexOf(' ')
  assert.ok(i>0)
  const b=harness(t,async()=>new Response(Buffer.concat([
    chunk(' '),chunk(reply.slice(0,i)),chunk(' '),chunk(reply.slice(i+1),true)
  ]),{headers}))
  b.user()
  b.start(500)
  await tick()
  t.mock.timers.tick(9000)
  assert.equal(b.events.map(e=>e.delta).join(''),reply)
  assert.equal(b.events.at(-1)?.response.output[0].content[0].text,reply)
  assert.equal(b.events.at(-1)?.response.backup,undefined)
})

test('Сетевой сбой до заголовков сразу выбирает резерв без нового запроса',async t=>{
  const b=harness(t,async()=>{throw reset()})
  b.user()
  b.start(900)
  await tick()
  b.checkBackup()
  assert.ok(b.signals[0].aborted)
  t.mock.timers.tick(9000)
  b.checkBackup()
  assert.equal(b.requests.length,1)
})

test('Недоступность шлюза использует только переданный резерв',async t=>{
  const statuses=[502,503,504,503]
  const b=harness(t,async()=>new Response(null,{status:statuses.shift()}))
  for(const status of [502,503,504]){
    b.user()
    b.start(500)
    await tick()
    b.checkBackup()
    assert.equal(b.dialog.timing.at(-1)?.http,status)
    b.events.length=0
  }
  b.user()
  b.start()
  await tick()
  t.mock.timers.tick(9000)
  assert.deepEqual(b.events.map(e=>e.type),['response.created','error'])
  assert.equal(b.requests.length,4)
})

test('Перебивание выигрывает гонку с ошибкой соединения',async t=>{
  const pending=Promise.withResolvers<Response>()
  const b=harness(t,()=>pending.promise)
  b.user()
  b.start(300)
  await tick()
  pending.reject(reset())
  b.send({type:'response.cancel',response_id:b.events[0].response.id})
  await tick()
  t.mock.timers.tick(9000)
  assert.deepEqual(b.events.map(e=>e.type),['response.created','response.done'])
  assert.equal(b.events[1].response.status,'cancelled')
  assert.equal(b.dialog.timing[0].issue,'cancelled')
})

test('Сетевой сбой после начала ответа уже не меняет реплику',async t=>{
  const body=new TransformStream<Uint8Array,Uint8Array>()
  const writer=body.writable.getWriter()
  const b=harness(t,async()=>new Response(body.readable,{headers}))
  b.user()
  b.start(500)
  await writer.write(chunk(reply))
  await tick()
  await writer.abort(reset())
  await tick()
  t.mock.timers.tick(9000)
  assert.deepEqual(b.events.map(e=>e.type),['response.created','response.output_text.delta','error'])
  assert.equal(b.dialog.timing[0].issue,'stream')
})

test('Резерв не подменяет отказ, права, прерывание, ошибку TLS или действие',async t=>{
  const sse=(delta:object,finish_reason:string)=>new Response(
    'data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\ndata: [DONE]\n\n',{headers})
  const failures:Transport[]=[
    async()=>new Response(null,{status:401}),
    async()=>new Response(new ReadableStream({cancel:()=>new Promise(()=>{})}),{status:403}),
    async()=>{throw Error('gigachat_request_failed')},
    async()=>{throw new DOMException('','AbortError')},
    async()=>{throw Object.assign(Error(),{code:'CERT_HAS_EXPIRED'})},
    async()=>sse({refusal:true},'stop'),
    async()=>sse({content:' '},'content_filter'),
    async()=>sse({tool_calls:[{index:0,function:{name:finish.name,arguments:'{}'}}]},'tool_calls'),
    async()=>sse({function_call:{name:finish.name,arguments:{}}},'function_call')
  ]
  const b=harness(t,async(body,signal)=>failures.shift()!(body,signal))
  while(failures.length){
    const n=b.events.length
    b.user()
    b.start(500)
    await tick()
    t.mock.timers.tick(9000)
    assert.deepEqual(b.events.slice(n).map(e=>e.type),['response.created','error'])
  }
})

test('Первый фрагмент модели закрывает резерв до завершения длинного потока',async t=>{
  const body=new TransformStream<Uint8Array,Uint8Array>()
  const writer=body.writable.getWriter()
  const b=harness(t,async()=>new Response(body.readable,{headers}))
  b.user()
  b.start(500)
  await writer.write(chunk(reply.slice(0,1)))
  await tick()
  t.mock.timers.tick(1000)
  assert.equal(b.events.at(-1)?.type,'response.output_text.delta')
  assert.ok(!b.signals[0].aborted)
  await writer.write(chunk(reply.slice(1),true))
  await writer.close()
  await tick()
  assert.equal(b.events.filter(e=>e.type==='response.done').length,1)
  assert.equal(b.events.at(-1)?.response.output[0].content[0].text,reply)
  assert.equal(b.events.at(-1)?.response.backup,undefined)
  assert.equal(b.dialog.timing[0].issue,undefined)
})

for(const action of ['cancel','close'])test('Остановка до таймаута не выдаёт запоздалый вопрос · '+action,async t=>{
  const b=harness(t,(_body,signal)=>new Promise((_resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  }))
  b.user()
  b.start(600)
  await tick()
  if(action==='cancel')b.send({type:'response.cancel',response_id:b.events[0].response.id})
  else b.dialog.close()
  t.mock.timers.tick(9000)
  await tick()
  assert.ok(b.signals[0].aborted)
  assert.ok(!b.events.some(e=>e.response?.backup||e.type==='error'))
  assert.equal(b.dialog.timing[0].issue,'cancelled')
  assert.equal(b.events.at(-1)?.response.status,action==='cancel'?'cancelled':undefined)
})

test('Резерв доступен только на ходе собеседника без действий',t=>{
  const b=harness(t,async()=>assert.fail())
  assert.throws(()=>b.start(0))
  b.user()
  for(const ms of [-1,1,299,301.5,901])assert.throws(()=>b.start(ms))
  for(const extra of [{tool_choice:'auto'},{tool_choice:undefined},{conversation:'none'},
    {metadata:{purpose:'clarify'}},{metadata:{purpose:'opening'}},{backup:{text:'',afterMs:0}}]){
    assert.throws(()=>b.start(500,extra))
  }
  assert.equal(b.requests.length,0)
})

test('Даже при выключенных действиях сессия с внешним инструментом не получает резерв',t=>{
  const b=harness(t,async()=>assert.fail(),[{...finish,name:'search_kb'}])
  b.user()
  assert.throws(()=>b.start(300))
})

const replay=new URL('../../platform/.runtime/giga-context/primaryVoice-replay.json',import.meta.url)
test('Глас · локальная проверка отмены запроса на сохранённом ходе', {skip:!existsSync(replay)},async t=>{
  const lines=JSON.parse(readFileSync(replay,'utf8')) as {speaker:string,text:string}[]
  const index=lines.findIndex((l,i)=>l.speaker==='user'&&lines[i+1]?.speaker==='assistant')
  assert.ok(index>=0)
  const b=harness(t,(_body,signal)=>new Promise((_resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  }))
  b.user(lines[index].text)
  b.start(undefined,{backup:{text:lines[index+1].text,afterMs:850}})
  await tick()
  t.mock.timers.tick(850)
  await tick()
  assert.ok(b.signals[0].aborted)
  assert.equal(b.events.at(-1)?.response.backup,true)
  assert.ok(b.events.at(-1)?.response.output[0].content[0].text===lines[index+1].text)
  assert.equal(b.events.length,2)
})
