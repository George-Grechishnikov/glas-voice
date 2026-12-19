import {strict as assert} from 'node:assert'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {YandexDialog} from './yandex-dialog.ts'
import {hello,introduction} from './local-profile.ts'
import {opening,protocol} from './intro.ts'

// Offline wire tests only. Speech strings come from the project script.
// Never open a socket, read credentials or create calls / campaign records.
type Transport=ConstructorParameters<typeof YandexDialog>[2]
type Body=Parameters<Transport>[0]
const end={name:'end_call',description:'Заверши разговор',parameters:{type:'object',properties:{}}}
const search={name:'search_kb',description:'Поиск',parameters:{type:'object',properties:{query:{type:'string'}}}}
const headers={'content-type':'text/event-stream; charset=utf-8'}
function sse(delta:unknown,finish_reason:string|null=null){
  return 'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\r\n\r\n'
}
function stream(parts:string){
  const bytes=Buffer.from(': keep-alive\r\n\r\n'+parts+'data: [DONE]\r\n\r\n')
  return new Response(new ReadableStream({
    start(c){
      // Split Cyrillic bytes, event delimiters and fields.
      for(let i=0;i<bytes.length;i+=7)c.enqueue(bytes.subarray(i,i+7))
      c.close()
    }
  }),{headers})
}
function setup(sendRequest:Transport){
  const socket=new YandexDialog(protocol,[end,search],sendRequest)
  const messages:Record<string,any>[]=[]
  socket.on('message',raw=>messages.push(JSON.parse(raw.toString())))
  const send=(request:unknown)=>socket.send(JSON.stringify(request))
  const start=(purpose:string,overrides:object={})=>{
    const metadata={purpose,turn:'1',request:'manual_1'}
    send({type:'response.create',response:{metadata,...overrides}})
    return metadata
  }
  const user=()=>send({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text:hello}]}})
  return {socket,send,start,user,messages}
}

test('Яндекс · границы SSE, текстовые события, удаление ответа и отдельная связка',async()=>{
  const requests:Body[]=[]
  const {socket,start,send,user,messages}=setup(async body=>{
    requests.push(body)
    return stream(sse({role:'assistant',content:introduction})+sse({content:hello.slice(introduction.length)})+sse({},'stop'))
  })
  const tag=start('opening',{instructions:opening})
  await tick()
  assert.deepEqual(messages.map(x=>x.type),['response.created','response.output_text.delta','response.output_text.delta','response.output_text.done','response.done'])
  assert.deepEqual(messages[0].response.metadata,tag)
  assert.equal(messages[1].item_id,messages[4].response.output[0].id)
  assert.equal(messages[3].text,hello)
  assert.equal(requests[0].messages[0].content,opening)
  assert.ok(!requests[0].tools)
  send({type:'conversation.item.delete',item_id:messages[1].item_id})
  send({type:'session.update',session:{type:'realtime',instructions:opening}})
  user()
  start('caller')
  await tick()
  assert.deepEqual(requests[1].messages,[{role:'system',content:opening},{role:'user',content:hello}])
  start('tool_wait',{tool_choice:'none',conversation:'none',input:[],instructions:protocol})
  await tick()
  assert.equal(requests[2].messages.length,2)
  assert.ok(!requests[2].tools)
  start('clarify',{tool_choice:'none',instructions:protocol})
  await tick()
  assert.equal(requests[3].messages.filter(m=>m.role==='assistant').length,0)
  assert.ok(!requests[3].tools)
  start('caller')
  await tick()
  assert.equal(requests[4].messages.filter(m=>m.role==='assistant').length,2)
  assert.throws(()=>send({type:'input_audio_buffer.append'}))
  socket.close()
})

test('Яндекс · подготовка соединения после перебивания не повторяет запрос и не запускает генерацию',async()=>{
  const pending=Promise.withResolvers<Response>()
  let prepares=0,posts=0
  const {socket,start,user,send,messages}=setup(Object.assign(async()=>{posts++;return pending.promise},{prepare(){prepares++}}))
  socket.prepareTurn()
  assert.equal(prepares,1)
  assert.equal(posts,0)
  user()
  start('caller')
  await tick()
  socket.prepareTurn()
  assert.equal(prepares,1)
  send({type:'response.cancel',response_id:messages[0].response.id})
  socket.prepareTurn()
  assert.equal(prepares,2)
  pending.resolve(stream(sse({content:introduction},'stop')))
  await tick()
  socket.close()
  socket.prepareTurn()
  assert.equal(prepares,2)
  assert.equal(posts,1)
})

test('Яндекс · отмена прекращает запрос, поздние события не меняют историю',async()=>{
  const response=Promise.withResolvers<Response>()
  let signal:AbortSignal|undefined
  const requests:Body[]=[]
  const {socket,start,send,user,messages}=setup(async(body,s)=>{
    requests.push(body)
    if(requests.length>1)return stream(sse({content:hello},'stop'))
    signal=s
    return response.promise
  })
  user()
  start('caller')
  await tick()
  send({type:'response.cancel',response_id:messages[0].response.id})
  assert.ok(signal?.aborted)
  response.resolve(stream(sse({content:introduction},'stop')))
  await tick()
  assert.equal(messages.length,2)
  assert.equal(messages[1].response.status,'cancelled')
  start('caller')
  await tick()
  assert.ok(!requests[1].messages.some(x=>x.role==='assistant'))
  assert.equal(messages.at(-1)?.response.status,'completed')
  socket.close()
})

test('Яндекс · ответ готов до конца HTTP, соединение освобождается без отмены и закрывается со звонком',async()=>{
  let releases=0,cancels=0
  const body=new TransformStream<Uint8Array,Uint8Array>()
  const writer=body.writable.getWriter()
  writer.closed.catch(()=>{cancels++})
  const post=Object.assign(async()=>new Response(body.readable,{headers}),{close(){releases++}})
  const {socket,start,user,messages}=setup(post)
  user()
  start('caller')
  await writer.write(Buffer.from(sse({content:hello},'stop')+'data: [DONE]\n\n'))
  await tick()
  assert.equal(messages.at(-1)?.response.status,'completed')
  assert.equal(socket.timing.length,1)
  assert.equal(cancels,0)
  assert.equal(releases,0)
  await writer.close()
  await tick()
  assert.equal(body.readable.locked,false)
  socket.close()
  socket.terminate()
  assert.equal(releases,1)
  assert.equal(cancels,0)
})

test('Яндекс · поиск, история инструмента при перебивании и завершение',async()=>{
  const requests:Body[]=[]
  const args=JSON.stringify({query:hello})
  const {socket,start,send,user,messages}=setup(async body=>{
    requests.push(body)
    if(requests.length===1)return stream(
      sse({tool_calls:[{index:0,id:'search',type:'function',function:{name:search.name,arguments:args.slice(0,5)}}]})+
      sse({tool_calls:[{index:0,function:{arguments:args.slice(5)}}]},'tool_calls'))
    return stream(sse({content:introduction,tool_calls:[{index:0,id:'end',type:'function',function:{name:end.name,arguments:'{}'}}]},'tool_calls'))
  })
  user()
  start('caller')
  await tick()
  assert.equal(messages.at(-1)?.response.output[0].arguments,args)
  user()
  send({type:'conversation.item.create',item:{type:'function_call_output',call_id:'search',output:'{"error":"interrupted"}'}})
  start('tool_followup')
  await tick()
  assert.deepEqual(requests[1].messages.map(m=>m.role),['system','user','assistant','tool','user'])
  const output=messages.at(-1)?.response.output
  assert.equal(output[1].name,end.name)
  send({type:'conversation.item.delete',item_id:output[0].id})
  send({type:'conversation.item.create',item:{type:'function_call_output',call_id:'end',output:'{"ok":true}'}})
  assert.throws(()=>send({type:'conversation.item.create',item:{type:'function_call_output',call_id:'end',output:'{"ok":true}'}}))
  socket.close()
})

test('Яндекс · неизвестная функция, обрыв и HTTP-ошибка не запускают действий или повторов',async()=>{
  for(const sample of [
    ()=>new Response(null,{status:403}),
    ()=>stream(sse({content:introduction})),
    ()=>stream(sse({tool_calls:[{index:0,id:'id',function:{name:'unavailable',arguments:'{}'}}]},'tool_calls')),
    ()=>stream(sse({tool_calls:[{index:0,id:'id',function:{name:end.name,arguments:'{'}}]},'tool_calls'))
  ]){
    let attempts=0
    const {socket,start,user,messages}=setup(async()=>{attempts++;return sample()})
    user()
    start('caller')
    await tick()
    assert.equal(attempts,1)
    assert.equal(messages.at(-1)?.error?.code,'yandex_dialog_failed')
    assert.ok(!messages.some(x=>x.type==='response.done'))
    socket.close()
  }
})

test('Яндекс · локальное представление только на старте и без запроса к модели',async()=>{
  for(const callerFirst of [true,false]){
    let posts=0
    const api=new YandexDialog(protocol,[],async()=>{
      ++posts
      return stream(sse({content:hello},'stop'))
    },introduction)
    const received:Record<string,any>[]=[]
    api.on('message',raw=>received.push(JSON.parse(raw.toString())))
    if(callerFirst)api.send(JSON.stringify({type:'conversation.item.create',item:{
      type:'message',role:'user',content:[{type:'input_text',text:hello}]
    }}))
    api.send(JSON.stringify({type:'response.create',response:{metadata:{
      purpose:callerFirst?'caller':'opening',request:'manual_1',turn:callerFirst?'1':'0'
    }}}))
    await tick()
    assert.equal(posts,callerFirst?1:0)
    assert.equal(received.at(-1)?.response.output[0].content[0].text,callerFirst?hello:introduction)
    if(!callerFirst){
      const id=received.at(-1)?.response.output[0].id
      api.send(JSON.stringify({type:'conversation.item.delete',item_id:id}))
    }
    api.close()
  }
})

test('Агроцентр · завершение по прямому запрету без запросов к YandexGPT',async()=>{
  let posts=0
  const api=new YandexDialog(protocol,[end],async()=>{++posts;throw Error('unexpected_request')},introduction)
  const received:Record<string,any>[]=[]
  api.on('message',raw=>received.push(JSON.parse(raw.toString())))
  api.send(JSON.stringify({type:'response.create',response:{metadata:{purpose:'opt_out',request:'manual_1',turn:'1'}}}))
  await tick()
  assert.equal(posts,0)
  assert.equal(received.at(-1)?.response.output[0].content[0].text,'Понял вас. Больше беспокоить не будем. До свидания!')
  api.close()
})

test('Яндекс · локально досказывает только окончание вступления по просьбе повторить',async t=>{
  const notice='Я из отдела закупок «Агроцентр». Разговор записывается. С вами можно по зерну поговорить?'
  let posts=0
  const api=new YandexDialog(protocol,[end],async()=>{++posts;throw Error('unexpected_request')},introduction+' '+notice)
  t.after(()=>api.close())
  const received:Record<string,any>[]=[]
  api.on('message',raw=>received.push(JSON.parse(raw.toString())))
  const caller=(text:string)=>api.send(JSON.stringify({type:'conversation.item.create',item:{
    type:'message',role:'user',content:[{type:'input_text',text}]
  }}))
  const resume=(resumeNotice:string)=>api.send(JSON.stringify({type:'response.create',response:{
    metadata:{purpose:'caller'},tool_choice:'none',resumeNotice
  }}))
  caller('Пожалуйста, повторите последнюю фразу.')
  assert.throws(()=>resume(introduction))
  resume(notice)
  await tick()
  assert.equal(received.at(-1)?.response.output[0].content[0].text,notice)
  caller('Не звоните')
  assert.throws(()=>resume(notice))
  assert.equal(posts,0)
})
