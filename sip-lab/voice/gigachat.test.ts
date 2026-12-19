import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {chmodSync,copyFileSync,linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import https from 'node:https'
import {Socket} from 'node:net'
import tls from 'node:tls'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import test,{type TestContext} from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {TextDialog} from './yandex-dialog.ts'
import {protocol} from './intro.ts'
import {hello,introduction} from './local-profile.ts'

// Isolate both the filesystem and HTTPS. Never read a live config or open
// a socket. Only the project's own script is used as dialogue text.
async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'gigachat-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const voice=join(root,'voice'),runtime=join(root,'.runtime')
  mkdirSync(voice)
  mkdirSync(runtime,{mode:0o700})
  for(const name of ['gigachat.ts','gigachat-root.pem','dialog-agent.ts'])copyFileSync(join(import.meta.dirname,name),join(voice,name))
  const file=join(runtime,'gigachat.json')
  const credentials=Buffer.from(randomUUID()+':'+randomUUID()).toString('base64')
  const config={credentials,scope:'GIGACHAT_API_PERS'}
  writeFileSync(file,JSON.stringify(config),{mode:0o600})
  const replies:{status:number,type:string,body:string}[]=[]
  type Options={headers:Record<string,string>,rejectUnauthorized:boolean}
  const sent:{url:string,options:Options,data:string}[]=[]
  t.mock.method(https,'request',(url:string,options:Options,reply:(stream:Readable)=>void)=>{
    return Object.assign(new EventEmitter(),{end(data:string){
      sent.push({url,options,data})
      const {status,type,body}=replies.shift()!
      const bytes=Buffer.from(body)
      const fragments=[]
      for(let pos=0;pos<bytes.length;pos+=7)fragments.push(bytes.subarray(pos,pos+7))
      const stream=Readable.from(fragments,{objectMode:false})
      reply(Object.assign(stream,{statusCode:status,headers:{'content-type':type}}))
    }})
  })
  const api:typeof import('./gigachat.ts')=await import(join(voice,'gigachat.ts'))
  function oauth(){
    const access_token=randomUUID()
    replies.push({status:200,type:'application/json;charset=utf-8',
      body:JSON.stringify({access_token,expires_at:Date.now()+1_800_000})})
    return access_token
  }
  function sse(...choices:object[]){
    const data=choices.map(choice=>'data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\r\n\r\n').join('')
    replies.push({status:200,type:'text/event-stream; charset=utf-8',body:data+'data: [DONE]\r\n\r\n'})
  }
  return {api,file,runtime,config,replies,sent,oauth,sse}
}

test('GigaChat · проверка прав без чтения ключа, отказ при ссылке и повреждённом JSON',async t=>{
  const {api,file,runtime,config,sent}=await fixture(t)
  assert.ok(api.gigaChatConfigured())
  chmodSync(file,0o644)
  assert.equal(api.gigaChatConfigured(),false)
  chmodSync(file,0o600)
  const copy=join(runtime,'copy')
  linkSync(file,copy)
  assert.equal(api.gigaChatConfigured(),false)
  unlinkSync(file)
  symlinkSync(copy,file)
  assert.equal(api.gigaChatConfigured(),false)
  await assert.rejects(api.gigaTransport(),{message:'gigachat_unavailable'})
  unlinkSync(file)
  writeFileSync(file,config.credentials,{mode:0o600})
  assert.ok(api.gigaChatConfigured())
  await assert.rejects(api.gigaTransport(),{message:'gigachat_unavailable'})
  assert.equal(sent.length,0)
})

test('GigaChat · подготовка TLS во время речи не отправляет запрос и закрывается вместе со звонком',async t=>{
  const {api,sent,oauth}=await fixture(t)
  const sockets:tls.TLSSocket[]=[]
  const options:tls.ConnectionOptions[]=[]
  t.mock.method(tls,'connect',(opts:tls.ConnectionOptions)=>{
    options.push(opts)
    const socket=new tls.TLSSocket(new Socket())
    sockets.push(socket)
    return socket
  })
  oauth()
  const post=await api.gigaTransport()
  t.after(()=>post.close?.())
  assert.equal(sockets.length,0)
  post.prepare!()
  post.prepare!()
  assert.equal(sent.length,1)
  if(process.env.NODE_USE_ENV_PROXY==='1'||process.execArgv.includes('--use-env-proxy')){
    assert.equal(sockets.length,0)
    return
  }
  assert.equal(sockets.length,1)
  assert.equal(options[0].host,'api.giga.chat')
  assert.equal(options[0].servername,options[0].host)
  assert.equal(options[0].port,443)
  assert.equal(options[0].rejectUnauthorized,true)
  assert.ok(Array.isArray(options[0].ca)&&options[0].ca.length)
  sockets[0].emit('error',Error('ECONNRESET'))
  assert.ok(sockets[0].destroyed)
  post.prepare!()
  assert.equal(sockets.length,2)
  post.close!()
  assert.ok(sockets[1].destroyed)
  post.prepare!()
  assert.equal(sockets.length,2)
  assert.equal(sent.length,1)
})

test('GigaChat · OAuth, короткие фрагменты SSE, end_call и парный ответ в истории',async t=>{
  const {api,config,sent,oauth,sse}=await fixture(t)
  const token=oauth()
  const transport=await api.gigaTransport()
  const [auth]=sent
  assert.equal(auth.url,'https://ngw.devices.sberbank.ru:9443/api/v2/oauth')
  assert.equal(auth.options.rejectUnauthorized,true)
  assert.equal(auth.data,'scope=GIGACHAT_API_PERS')
  assert.match(String(auth.options.headers?.RqUID),/^[\da-f-]{14}4[\da-f-]{21}$/)
  assert.equal(auth.options.headers?.authorization,'Basic '+config.credentials)
  const end={name:'end_call',description:'Заверши разговор',parameters:{type:'object',properties:{}}}
  const dialog=new TextDialog(protocol,[end],transport)
  t.after(()=>dialog.close())
  const events:Record<string,any>[]=[]
  dialog.on('message',raw=>events.push(JSON.parse(raw.toString())))
  const start=(purpose:string)=>dialog.send(JSON.stringify({type:'response.create',response:{metadata:{purpose}}}))
  sse({delta:{role:'assistant',content:introduction}},{delta:{content:hello.slice(introduction.length)}},
    {delta:{content:''},finish_reason:'stop'})
  start('opening')
  await tick()
  const request=sent[1]
  assert.equal(request.url,'https://api.giga.chat/v1/chat/completions')
  assert.equal(request.options.rejectUnauthorized,true)
  assert.equal(request.options.headers?.authorization,'Bearer '+token)
  const first=JSON.parse(request.data)
  assert.equal(first.model,'GigaChat-2-Pro')
  assert.equal(first.stream,true)
  assert.equal(first.function_call,'none')
  assert.equal(first.functions,undefined)
  assert.equal(events.at(-1)?.response.output[0].content[0].text,hello)
  const state=randomUUID(),id=randomUUID()
  sse({delta:{content:'',function_call:{id,name:end.name,arguments:{}},functions_state_id:state},finish_reason:'function_call'})
  start('caller')
  await tick()
  const second=JSON.parse(sent[2].data)
  assert.deepEqual(second.functions,[end])
  assert.equal(second.function_call,'auto')
  assert.equal(second.tools,undefined)
  assert.deepEqual(events.at(-1)?.response.output,[{type:'function_call',name:end.name,arguments:'{}',call_id:id,status:'completed'}])
  dialog.send(JSON.stringify({type:'conversation.item.create',item:{type:'function_call_output',call_id:id,output:'{"ok":true}'}}))
  sse({delta:{content:hello},finish_reason:'stop'})
  start('caller')
  await tick()
  assert.equal(sent.length,4)
  assert.equal(sent[3].options.headers?.['X-Session-ID'],request.options.headers?.['X-Session-ID'])
  assert.deepEqual(JSON.parse(sent[3].data).messages.slice(-2),[
    {role:'assistant',content:'',functions_state_id:state,function_call:{id,name:end.name,arguments:{}}},
    {role:'function',name:end.name,content:'{"ok":true}'}
  ])
})

test('GigaChat · ошибки авторизации, отмена и ответы без потока не раскрывают данные',async t=>{
  const {api,config,replies,sent,oauth}=await fixture(t)
  replies.push({status:401,type:'application/json',body:config.credentials})
  await assert.rejects(api.gigaTransport(),{message:'gigachat_unavailable'})
  await assert.rejects(api.gigaTransport(AbortSignal.abort()),{message:'gigachat_unavailable'})
  assert.equal(sent.length,1)
  oauth()
  const post=await api.gigaTransport()
  const body={messages:[]}
  const signal=new AbortController().signal
  await assert.rejects(post(body,AbortSignal.abort()))
  assert.equal(sent.length,2)
  replies.push({status:302,type:'text/html',body:config.credentials})
  const response=await post(body,signal)
  assert.equal(response.status,302)
  assert.equal(response.body,null)
  post.close!()
  await assert.rejects(post(body,signal))
  assert.equal(sent.length,3)
})

test('GigaChat · до заголовков передаёт только код сетевой ошибки без исходных данных',async t=>{
  const {api,config,oauth}=await fixture(t)
  oauth()
  const post=await api.gigaTransport()
  t.after(()=>post.close!())
  for(const code of ['ECONNRESET','CERT_HAS_EXPIRED','ABORT_ERR']){
    const request=new EventEmitter()
    const transport=t.mock.method(https,'request',()=>Object.assign(request,{end(){
      request.emit('error',Object.assign(Error(config.credentials),{code}))
    }}))
    await assert.rejects(post({messages:[]},new AbortController().signal),error=>{
      assert.ok(error instanceof Error)
      assert.equal(error.message,'gigachat_request_failed')
      assert.equal(error.cause,undefined)
      assert.equal((error as NodeJS.ErrnoException).code,code==='ECONNRESET'?code:undefined)
      return true
    })
    transport.mock.restore()
  }
})

test('GigaChat · обновление токена до истечения срока без повтора генерации',async t=>{
  const {api,sent,oauth,sse}=await fixture(t)
  oauth()
  const post=await api.gigaTransport()
  t.after(()=>post.close!())
  const now=Date.now()
  t.mock.method(Date,'now',()=>now+1_790_000)
  const next=oauth()
  sse({delta:{content:hello},finish_reason:'stop'})
  const response=await post({messages:[{role:'system',content:protocol}]},new AbortController().signal)
  await response.body?.cancel()
  assert.equal(sent.length,3)
  assert.equal(sent[1].url,sent[0].url)
  assert.notEqual(sent[1].options.headers.RqUID,sent[0].options.headers.RqUID)
  assert.equal(sent[2].options.headers.authorization,'Bearer '+next)
})

test('GigaChat · не принимать неполные и смешанные команды',async t=>{
  const {api,oauth}=await fixture(t)
  oauth()
  const post=await api.gigaTransport()
  t.after(()=>post.close!())
  for(const choice of [
    {finish_reason:'function_call',delta:{}},
    {finish_reason:'stop',delta:{function_call:{name:'end_call',arguments:{}}}},
    {finish_reason:'function_call',delta:{function_call:{name:'end_call',arguments:[]}}},
    {finish_reason:'tool_calls',delta:{tool_calls:[]}}
  ])assert.throws(()=>post.normalize!({choices:[choice]}))
})
