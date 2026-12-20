// GigaChat v1, text only. The dialogue owns SSE framing, cancellation,
// tool allow-list checks and history. No API contact from status or setup.
// https://developers.sber.ru/docs/ru/gigachat/api/reference/rest/gigachat-api
// https://developers.sber.ru/docs/ru/gigachat/guides/functions/generating-arguments-for-custom-functions
import {randomUUID,X509Certificate} from 'node:crypto'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,type Stats} from 'node:fs'
import type {IncomingMessage} from 'node:http'
import https from 'node:https'
import {DialogAgent,connections,trackConnection,type ConnectionTiming} from './dialog-agent.ts'
import {isAbsolute,join} from 'node:path'
import {Readable} from 'node:stream'
import {rootCertificates} from 'node:tls'
import type {Completion,Fields,Message,Transport} from './yandex-dialog.ts'

// A release may use a shared, owner-only credentials directory. Keep
// rejecting symlinks for both the actual directory and the secret file.
const configuredDir=process.env.GLAS_GIGACHAT_DIR
if(configuredDir&&!isAbsolute(configuredDir))throw Error('gigachat_directory')
const runtime=configuredDir||join(import.meta.dirname,'../.runtime')
const file=join(runtime,'gigachat.json')
const scope='GIGACHAT_API_PERS'
const oauth='https://ngw.devices.sberbank.ru:9443/api/v2/oauth'
const chat='https://api.giga.chat/v1/chat/completions'
export const gigaChatModel='GigaChat-2-Pro'

function check(test:unknown):asserts test{
  if(!test)throw Error('gigachat_protocol')
}
function object(v:unknown):v is Fields{return !!v&&typeof v==='object'&&!Array.isArray(v)}

// Allow only transport codes that Node can report before headers or while
// consuming the body. OAuth, TLS validation and cancellation are distinct.
const networkCodes=new Set(['ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','EPIPE',
  'ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','ENETDOWN','ERR_STREAM_PREMATURE_CLOSE'])
export function isNetworkFailure(error:unknown):error is {code:string}{
  return object(error)&&error.name!=='AbortError'&&typeof error.code==='string'&&networkCodes.has(error.code)
}

function privateFile(s:Stats){
  return s.isFile()&&s.nlink===1&&s.uid===process.getuid?.()&&(s.mode&0o777)===0o600&&s.size>40&&s.size<4096
}

export function gigaChatConfigured():boolean{
  try{
    const dir=lstatSync(runtime)
    return dir.isDirectory()&&dir.uid===process.getuid?.()&&!(dir.mode&0o077)&&privateFile(lstatSync(file))
  }catch{return false}
}

function credentials():string{
  check(gigaChatConfigured())
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    check(privateFile(fstatSync(fd)))
    const data=JSON.parse(readFileSync(fd,'utf8'))
    const key=data.credentials
    check(data.scope===scope&&typeof key==='string'&&/^[A-Za-z0-9+/]{32,2048}={0,2}$/.test(key))
    const decoded=Buffer.from(key,'base64')
    check(decoded.toString('base64')===key&&/^[^:\s]+:[^\s]+$/.test(decoded.toString()))
    return key
  }finally{closeSync(fd)}
}

function agentForCall(){
  // https://developers.sber.ru/docs/ru/gigachat/certificates
  // https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
  // Only these two HTTPS origins use this additional public trust anchor.
  const root=new X509Certificate(readFileSync(join(import.meta.dirname,'gigachat-root.pem')))
  check(root.fingerprint256==='D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31')
  return new DialogAgent(new URL(chat).hostname,[...rootCertificates,root.toString()])
}

// Exercise the actual parser and the pinned certificate before deployment.
// No token exchange or remote request is performed.
export function validLocalGigaChatSetup():boolean{
  try{
    credentials()
    agentForCall().destroy()
    return true
  }catch{return false}
}

// No redirects or replay of an interrupted request. Never expose a raw
// request, OAuth response or failure body to the UI or the session log.
function send(agent:DialogAgent,url:typeof oauth|typeof chat,signal:AbortSignal,headers:Record<string,string>,data:string){
  const start=performance.now()
  return new Promise<{incoming:IncomingMessage,timing:ConnectionTiming}>((resolve,reject)=>{
    signal.throwIfAborted()
    const req=https.request(url,{agent,signal,method:'POST',rejectUnauthorized:true,headers:{
      'user-agent':'sip-lab','accept-encoding':'identity','content-length':Buffer.byteLength(data),...headers
    }},incoming=>resolve({incoming,timing}))
    const timing=trackConnection(req,start)
    req.once('error',reject)
    req.end(data)
  })
}

async function authorize(agent:DialogAgent,signal:AbortSignal){
  signal.throwIfAborted()
  const {incoming}=await send(agent,oauth,AbortSignal.any([signal,AbortSignal.timeout(8000)]),{
    authorization:'Basic '+credentials(),RqUID:randomUUID(),
    accept:'application/json','content-type':'application/x-www-form-urlencoded'
  },'scope='+scope)
  if(incoming.statusCode!==200||!/^application\/json(?:;|$)/i.test(incoming.headers['content-type']??'')){
    incoming.destroy()
    throw Error('gigachat_oauth')
  }
  let body=''
  for await(const part of incoming){
    body+=part.toString()
    check(body.length<=16_384)
  }
  const {access_token,expires_at}=JSON.parse(body)
  check(typeof access_token==='string'&&/^[a-zA-Z0-9._~+/-]{1,8192}={0,2}$/.test(access_token))
  check(Number.isSafeInteger(expires_at))
  // The schema specifies milliseconds. Some Sber examples use seconds.
  const expires=expires_at<1e12?expires_at*1000:expires_at
  check(expires>Date.now()+30_000)
  return {token:access_token,expires}
}

type FunctionState={id?:string,functions_state_id?:string}

function identifier(value:unknown){
  if(value==null)return
  check(typeof value==='string'&&/^[\w.:-]{1,128}$/.test(value))
  return value
}

// GigaChat 2 streams one complete function_call in the final choice.
// Keep the provider's optional state for the next turn, never for speech.
function normalize(chunk:Fields,states:Map<string,FunctionState>){
  check(Array.isArray(chunk.choices))
  const choice=chunk.choices[0]
  if(choice===undefined)return chunk // usage-only event
  check(object(choice))
  const delta=choice.delta??{}
  check(object(delta)&&delta.tool_calls==null&&choice.finish_reason!=='tool_calls')
  const {function_call:fn,functions_state_id,...rest}=delta
  if(fn==null){
    check(choice.finish_reason!=='function_call')
    return chunk
  }
  check(choice.finish_reason==='function_call'&&object(fn)&&typeof fn.name==='string')
  const args=typeof fn.arguments==='string'?JSON.parse(fn.arguments):fn.arguments
  check(object(args))
  const state={id:identifier(fn.id),functions_state_id:identifier(functions_state_id)}
  const callId=state.id??state.functions_state_id??randomUUID()
  check(!states.has(callId))
  states.set(callId,state)
  const call={index:0,id:callId,type:'function',function:{name:fn.name,arguments:JSON.stringify(args)}}
  return {...chunk,choices:[{...choice,delta:{...rest,tool_calls:[call]},finish_reason:'tool_calls'}]}
}

function history(messages:Message[],states:Map<string,FunctionState>){
  return messages.map(({role,content,tool_calls,tool_call_id},i)=>{
    if(role==='tool'){
      const call=messages[i-1]?.tool_calls?.[0]
      check(call&&tool_call_id===call.id&&typeof content==='string')
      return {role:'function',name:call.function.name,content}
    }
    if(!tool_calls)return {role,content}
    const call=tool_calls[0],result=messages[i+1]
    check(role==='assistant'&&tool_calls.length===1&&result?.role==='tool'&&result.tool_call_id===call.id)
    const state=states.get(call.id)
    check(state)
    return {role,content:content??'',functions_state_id:state.functions_state_id,
      function_call:{id:state.id,name:call.function.name,arguments:JSON.parse(call.function.arguments)}}
  })
}

function payload(input:Completion,states:Map<string,FunctionState>){
  const functions=input.tools?.map(t=>t.function)
  return JSON.stringify({model:gigaChatModel,stream:true,update_interval:0,max_tokens:240,
    temperature:input.temperature??0.2,messages:history(input.messages,states),
    ...(functions?.length?{functions,function_call:'auto'}:{function_call:'none'})})
}

export async function gigaTransport(signal?:AbortSignal):Promise<Transport>{
  const closed=new AbortController()
  const lifetime=signal?AbortSignal.any([signal,closed.signal]):closed.signal
  const states=new Map<string,FunctionState>()
  const session=randomUUID()
  let agent:DialogAgent|undefined
  let auth:Awaited<ReturnType<typeof authorize>>|undefined
  function close(){
    closed.abort()
    agent?.destroy()
    states.clear()
    auth=undefined
  }
  try{
    agent=agentForCall()
    auth=await authorize(agent,lifetime)
    lifetime.throwIfAborted()
  }catch{close();throw Error('gigachat_unavailable')}
  const post:Transport=async(input,turn)=>{
    try{
      const current=AbortSignal.any([lifetime,turn])
      current.throwIfAborted()
      check(agent&&auth)
      if(auth.expires<=Date.now()+30_000)auth=await authorize(agent,current)
      const {incoming,timing}=await send(agent,chat,current,{
        authorization:'Bearer '+auth.token,'X-Session-ID':session,
        accept:'text/event-stream','content-type':'application/json'
      },payload(input,states))
      const status=incoming.statusCode??0
      const type=incoming.headers['content-type']??''
      const ok=status===200&&/^text\/event-stream(?:;|$)/i.test(type)
      if(!ok)incoming.destroy()
      const stream=ok?Readable.toWeb(incoming) as ReadableStream<Uint8Array>:null
      const response=new Response(stream,{status,headers:{'content-type':type}})
      connections.set(response,timing)
      return response
    }catch(error){
      const failure=Error('gigachat_request_failed')
      if(!lifetime.aborted&&!turn.aborted&&isNetworkFailure(error))Object.assign(failure,{code:error.code})
      throw failure
    }
  }
  post.prepare=()=>{if(!lifetime.aborted)agent?.prepare()}
  post.normalize=chunk=>normalize(chunk,states)
  post.close=close
  return post
}
