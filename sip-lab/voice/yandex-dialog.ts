// Text-only transport. SpeechKit, TTS, side effects and PSTN/SIP stay outside.
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-basic
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-function
import {EventEmitter} from 'node:events'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,type Stats} from 'node:fs'
import {Agent,request,type RequestOptions} from 'node:https'
import {connect,TLSSocket} from 'node:tls'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {WebSocket} from 'ws'
import {isNetworkFailure} from './gigachat.ts'
import {introductionFor,optOutFor,type LocalVoice} from './local-profile.ts'
import {pickupGreeting,repeatOpening} from './intro-state.ts'

export type Fields=Record<string,unknown>
export type Tool={name:string,description:string,parameters:Fields}
type Call={id:string,type:'function',function:{name:string,arguments:string}}
export type Message={role:'user'|'assistant'|'system'|'tool',content:string|null,tool_calls?:Call[],tool_call_id?:string}
export type Completion={messages:Message[],temperature?:number,tools?:{type:'function',function:Tool}[],tool_choice?:'auto'}
export type Transport=((body:Completion,signal:AbortSignal)=>Promise<Response>)&{close?:()=>void,prepare?:()=>void,normalize?:(chunk:Fields)=>Fields}
type ConnectionTiming={reusedSocket:boolean,tlsReadyMs?:number}
const connections=new WeakMap<Response,ConnectionTiming>()
type Job={id:string,controller:AbortController}
type Backup={text:string,afterMs:number}
const runtime=join(import.meta.dirname,'../.runtime')
const file=join(runtime,'yandex-llm.json')
const endpoint='https://ai.api.cloud.yandex.net/v1/chat/completions'
const llmHost=new URL(endpoint).hostname
export const yandexDialogModel='yandexgpt-5.1'

function check(test:unknown):asserts test{
  if(!test)throw Error('yandex_dialog_protocol')
}
function object(v:unknown):v is Fields{return !!v&&typeof v==='object'&&!Array.isArray(v)}
function privateFile(f:Stats,dir=false){
  return f.uid===process.getuid?.()&&!(f.mode&0o077)&&
    (dir?f.isDirectory():f.isFile()&&f.nlink===1&&f.size>40&&f.size<4096)
}

// A dashboard poll never reads a secret or makes an authenticated request.
export function yandexDialogConfigured(){
  try{return privateFile(lstatSync(runtime),true)&&privateFile(lstatSync(file))}
  catch{return false}
}

// An interrupted POST can take its keep-alive socket down with it. While
// the caller speaks, establish at most one new TLS connection. No HTTP,
// request body or API credentials are sent until the normal POST below.
export class YandexAgent extends Agent{
  private spare?:TLSSocket
  private expiry?:NodeJS.Timeout
  private disposed=false
  private proxied:boolean
  constructor(){
    const proxied=process.env.NODE_USE_ENV_PROXY==='1'||process.execArgv.includes('--use-env-proxy')
    super({keepAlive:true,maxSockets:1,maxFreeSockets:1,timeout:25_000,
      proxyEnv:proxied?process.env:undefined})
    this.proxied=proxied
  }
  prepare(){
    if(this.disposed||this.proxied||this.spare||Object.values(this.freeSockets).some(pool=>pool?.some(s=>!s.destroyed)))return
    try{
      const socket=connect({host:llmHost,port:443,servername:llmHost,rejectUnauthorized:true})
      this.spare=socket
      this.expiry=setTimeout(()=>{if(this.spare===socket)this.release()?.destroy()},8000)
      this.expiry.unref()
      socket.once('error',()=>{if(this.spare===socket)this.release()?.destroy()})
      socket.once('close',()=>{if(this.spare===socket)this.release()})
    }catch{ /* The standard agent will still handle the actual request. */ }
  }
  private release(){
    const socket=this.spare
    this.spare=undefined
    clearTimeout(this.expiry)
    return socket
  }
  override createConnection(options:RequestOptions,callback?:Parameters<Agent['createConnection']>[1]){
    if(this.spare&&options.host===llmHost&&Number(options.port)===443&&
       (!options.servername||options.servername===llmHost)){
      const socket=this.release()
      if(socket&&!socket.destroyed&&socket.writable&&!socket.readableEnded)return socket
      socket?.destroy()
    }
    return super.createConnection(options,callback)
  }
  override destroy(){
    this.disposed=true
    this.release()?.destroy()
    super.destroy()
  }
}

function credentials(){
  check(yandexDialogConfigured())
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    check(privateFile(fstatSync(fd)))
    const {folder,key}=JSON.parse(readFileSync(fd,'utf8'))
    check(typeof folder==='string'&&/^[a-z0-9-]{8,64}$/.test(folder))
    check(typeof key==='string'&&/^[A-Za-z0-9._-]{20,512}$/.test(key)&&!key.startsWith('sk-'))
    const model='gpt://'+folder+'/'+yandexDialogModel
    return {folder,model,key}
  }finally{closeSync(fd)}
}

// Separate non-streaming request after hang-up. Never share credentials
// with the UI or use a caller-provided endpoint, model, tools or headers.
export function postYandexAnalysis(system:string,input:string,schema:object,signal:AbortSignal){
  const {folder,model,key}=credentials()
  const body=JSON.stringify({model,stream:false,temperature:0,max_tokens:3200,
    messages:[{role:'system',content:system},{role:'user',content:input}],
    response_format:{type:'json_schema',json_schema:{name:'post_call',schema}}})
  if(Buffer.byteLength(body)>60_000)throw Error('yandex_analysis_input_limit')
  return fetch(endpoint,{method:'POST',redirect:'error',signal,body,headers:{
    authorization:'Api-Key '+key,'OpenAI-Project':folder,'content-type':'application/json',
    'x-data-logging-enabled':'false'
  }})
}

function transport():Transport{
    const {model,key}=credentials()
    // Voice turns commonly exceed the default fetch pool's idle window.
    // One TLS pool per call. Honour shorter server keep-alive hints, never
    // retry a POST, follow a redirect or issue an extra warm-up request.
    const agent=new YandexAgent()
    const post:Transport=(input,signal)=>new Promise<Response>((resolve,reject)=>{
      const start=performance.now()
      const data=JSON.stringify({model,stream:true,max_tokens:240,temperature:0.2,...input})
      let tlsReadyMs:number|undefined
      const req=request(endpoint,{agent,method:'POST',signal,headers:{
        'content-type':'application/json','content-length':Buffer.byteLength(data),
        accept:'text/event-stream','accept-encoding':'identity',
        authorization:'Api-Key '+key,'x-data-logging-enabled':'false'
      }},incoming=>{
        try{
          const status=incoming.statusCode??0
          const type=incoming.headers['content-type']??''
          const ok=status===200&&/^text\/event-stream(?:;|$)/i.test(type)
          if(!ok)incoming.destroy()
          // IncomingMessage is binary. Node and DOM differ in BYOB typings.
          const stream=ok?Readable.toWeb(incoming) as ReadableStream<Uint8Array>:null
          const response=new Response(stream,{status,headers:{'content-type':type}})
          connections.set(response,{reusedSocket:req.reusedSocket,...(tlsReadyMs!=null?{tlsReadyMs}:{})})
          resolve(response)
        }catch(error){incoming.destroy();reject(error)}
      })
      req.once('error',reject)
      req.once('socket',socket=>{
        if(req.reusedSocket)return
        if(socket instanceof TLSSocket&&socket.authorized)tlsReadyMs=0
        else socket.once('secureConnect',()=>{tlsReadyMs=Math.round(performance.now()-start)})
      })
      req.end(data)
    })
    post.prepare=()=>agent.prepare()
    post.close=()=>agent.destroy()
    return post
}

export function yandexDialog(instructions:string,tools:Tool[],openingNotice?:string,voice:LocalVoice='omni'):WebSocket{
  try{return new TextDialog(instructions,tools,transport(),openingNotice,voice).asSocket()}
  catch{throw Error('yandex_dialog_unavailable')}
}

// Parse the actual SSE boundary, independent of HTTP chunk and UTF-8 boundaries.
// Unexpected non-streaming responses and unbounded events fail closed.
async function* chunks(response:Response){
  if(!response.ok||!response.body||!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??'')){
    // A slow cancellation must not leave the local deadline racing a
    // known rejection (e.g. HTTP 403).
    void response.body?.cancel().catch(()=>{})
    throw Error('yandex_dialog_response')
  }
  const decoder=new TextDecoder('utf-8',{fatal:true})
  const reader=response.body.getReader()
  let text='',total=0,ended=false
  try{
    while(true){
      const {value,done}=await reader.read()
      total+=value?.length??0
      check(total<=1_048_576)
      text+=decoder.decode(value,{stream:!done})
      if(done)text+='\n\n'
      let boundary:RegExpExecArray|null
      while((boundary=/\r?\n\r?\n/.exec(text))){
        const lines=text.slice(0,boundary.index).split(/\r?\n/)
        text=text.slice(boundary.index+boundary[0].length)
        const data=lines.filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n').trim()
        if(!data)continue
        if(data==='[DONE]'){
          ended=true
          return
        }
        const msg=JSON.parse(data)
        check(object(msg)&&!msg.error&&Array.isArray(msg.choices)&&msg.choices.length<=1)
        yield msg
      }
      check(text.length<=65536)
      if(done)return
    }
  }finally{
    if(ended)void drain(reader)
    else{
      void reader.cancel().catch(()=>{})
      reader.releaseLock()
    }
  }
}

// [DONE] may precede the terminating HTTP chunk. Immediate cancellation
// there can destroy a reusable connection. Hand off the result immediately
// and give that chunk a bounded chance to arrive in the background.
async function drain(reader:ReadableStreamDefaultReader<Uint8Array>){
  const timer=setTimeout(()=>{void reader.cancel().catch(()=>{})},250)
  try{
    const {done}=await reader.read()
    if(!done)void reader.cancel().catch(()=>{})
  }catch{ /* The caller can interrupt while the response is draining. */ }
  finally{clearTimeout(timer);reader.releaseLock()}
}

function collectTools(calls:Map<number,Call>,updates:unknown){
  check(Array.isArray(updates))
  for(const entry of updates){
    check(object(entry)&&(!entry.type||entry.type==='function'))
    const index=entry.index
    check(typeof index==='number'&&Number.isInteger(index)&&index>=0&&index<8)
    const call:Call=calls.get(index)??{id:'',type:'function',function:{name:'',arguments:''}}
    if(entry.id!=null){
      check(typeof entry.id==='string'&&/^[\w.:-]{1,256}$/u.test(entry.id)&&(!call.id||entry.id===call.id))
      call.id=entry.id
    }
    const fn=entry.function
    if(fn!=null){
      check(object(fn))
      if(fn.name!=null){
        check(typeof fn.name==='string')
        call.function.name+=fn.name
      }
      if(fn.arguments!=null){
        check(typeof fn.arguments==='string')
        call.function.arguments+=fn.arguments
      }
    }
    check(call.function.name.length<=64&&call.function.arguments.length<=8192)
    calls.set(index,call)
  }
}

// Local wire protocol for conduct(). No socket to any other AI service.
// The injectable transport keeps offline framing tests independent of credentials.
export class TextDialog extends EventEmitter{
  readyState:number=WebSocket.OPEN
  readonly bufferedAmount=0
  // Only monotonic timings and codes. Never copy a prompt, key or response body to metrics.
  readonly timing:({id:string,tools:boolean,http?:number,headersMs?:number,firstTextMs?:number,doneMs?:number,issue?:string}&Partial<ConnectionTiming>)[]=[]
  private instructions:string
  private tools:Tool[]
  private post:Transport
  private serial=0
  private current?:Job
  private history:{item?:string,message:Message}[]=[]
  private pending=new Map<string,Message>()
  private seen=new Set<string>()

  private openingNotice?:string
  private voice:LocalVoice
  constructor(instructions:string,tools:Tool[],post:Transport,openingNotice?:string,voice:LocalVoice='omni'){
    super()
    this.voice=voice
    this.openingNotice=openingNotice
    check(typeof instructions==='string'&&instructions.trim()&&tools.length<=66)
    this.instructions=instructions
    this.tools=tools.map(({name,description,parameters})=>({name,description,parameters}))
    this.post=post
  }

  asSocket(){return this as unknown as WebSocket}
  prepareTurn(){
    if(this.readyState===WebSocket.OPEN&&!this.current)this.post.prepare?.()
  }
  private reply(event:Fields){
    if(this.readyState===WebSocket.OPEN)this.emit('message',Buffer.from(JSON.stringify(event)),false)
  }

  send(raw:string){
    check(this.readyState===WebSocket.OPEN&&typeof raw==='string'&&raw.length<=256_000)
    const e=JSON.parse(raw)
    check(object(e))
    switch(e.type){
      case 'session.update': {
        check(object(e.session)&&e.session.type==='realtime'&&typeof e.session.instructions==='string'&&
          Object.keys(e.session).every(k=>k==='type'||k==='instructions'))
        this.instructions=e.session.instructions
        return
      }
      case 'conversation.item.create':return this.append(e.item)
      case 'conversation.item.delete':
        check(typeof e.item_id==='string')
        this.history=this.history.filter(row=>{
          if(row.item!==e.item_id)return true
          // A combined turn can carry both speech and an executed tool.
          // Only speech was interrupted. Preserve the tool/result pairing.
          if(!row.message.tool_calls?.length)return false
          row.message.content=null
          return true
        })
        return
      case 'response.create':return this.start(e.response)
      case 'response.cancel': {
        const job=this.current
        if(!job||job.id!==e.response_id)return
        this.current=undefined
        job.controller.abort()
        queueMicrotask(()=>this.reply({type:'response.done',response:{id:job.id,status:'cancelled',output:[]}}))
        return
      }
      default:throw Error('yandex_dialog_unsupported')
    }
  }

  private append(item:unknown){
    check(object(item))
    if(item.type==='function_call_output'){
      const id=item.call_id
      check(typeof id==='string'&&typeof item.output==='string'&&this.pending.has(id))
      // Results can arrive after a newer caller message. Pair them with the
      // originating assistant tool request, never with the newer turn.
      const place=this.history.findIndex(row=>row.message===this.pending.get(id))
      check(place>=0)
      let after=place+1
      while(this.history[after]?.message.role==='tool')after++
      this.history.splice(after,0,{message:{role:'tool',tool_call_id:id,content:item.output}})
      this.pending.delete(id)
      return
    }
    const role=item.role
    check(item.type==='message'&&(role==='assistant'||role==='user')&&Array.isArray(item.content)&&item.content.length===1)
    const part=item.content[0]
    check(object(part)&&part.type===(role==='user'?'input_text':'output_text')&&typeof part.text==='string'&&part.text.trim())
    this.history.push({message:{role,content:part.text}})
  }

  private start(opts:unknown){
    check(object(opts)&&object(opts.metadata)&&!this.current)
    const separate=opts.conversation==='none'
    check((opts.conversation===undefined||separate)&&(!separate||opts.tool_choice==='none'))
    check(opts.input===undefined||separate&&Array.isArray(opts.input)&&opts.input.length===0)
    check(opts.tool_choice===undefined||opts.tool_choice==='none')
    const instructions=opts.instructions??this.instructions
    check(typeof instructions==='string'&&instructions.trim()&&(separate||!this.pending.size))
    const purpose=opts.metadata.purpose
    // A turn-specific instruction must not become a transcript entry, a
    // supplier statement, or a persistent instruction for subsequent turns.
    const guidance=opts.turnGuidance
    check(guidance===undefined||purpose==='caller'&&!separate&&typeof guidance==='string'&&guidance.length<=700)
    const messages:Message[]=[{role:'system',content:guidance?instructions+'\nБлижайшая реплика. '+guidance:instructions}]
    const resume=opts.resumeNotice
    const last=this.history.at(-1)?.message
    const caller=purpose==='caller'&&last?.role==='user'?last.content??'':''
    const greeting=pickupGreeting(caller)
    // This is a local playback option, never part of metadata or Completion.
    // Some sessions always declare the hangup tool. It too must be disabled
    // for this turn. Never race a tool, a notice or a separate conversation.
    let backup:Backup|undefined
    if(opts.backup!==undefined){
      const option=opts.backup
      check(caller&&!separate&&resume===undefined&&opts.tool_choice==='none'&&
        this.tools.every(t=>t.name==='end_call')&&object(option)&&Object.keys(option).length===2)
      const {text,afterMs}=option
      check(typeof text==='string'&&text.trim()&&text.length<=250&&
        typeof afterMs==='number'&&Number.isInteger(afterMs)&&(afterMs===0||afterMs>=300&&afterMs<=900))
      backup={text,afterMs}
    }
    check(resume===undefined||(purpose==='clarify'||greeting||repeatOpening(caller))&&!separate&&opts.tool_choice==='none'&&
      typeof resume==='string'&&!!resume&&this.openingNotice?.endsWith(' '+resume))
    // When no words were recognized, there is no new evidence for a new
    // business question. Isolate that request but retain the real history.
    const brief=opts.brief
    check(opts.briefOnly===undefined||opts.briefOnly===true&&brief!==undefined&&opts.tool_choice==='none')
    if(brief!==undefined){
      // This projection lasts one request. It cannot change the persistent
      // history, override disclosure or hide any business tool results.
      check(typeof brief==='string'&&brief.length>0&&brief.length<=12000&&!separate&&
        purpose==='caller'&&!resume&&!guidance&&this.tools.every(t=>t.name==='end_call')&&
        last?.role==='user'&&typeof last.content==='string'&&!!last.content)
      // Suppress damaged ASR tokens for a single clarification. The original
      // transcript remains in history, including on cancellation.
      messages.push({role:'user',content:opts.briefOnly?brief:brief+'\nСейчас собеседник сказал '+JSON.stringify(last.content)})
    }else if(!separate&&purpose!=='clarify')messages.push(...this.history.map(row=>row.message))
    // First turn and an isolated wait prompt have no caller message. Give
    // the model a control instruction, which is not stored as caller speech.
    if(messages.length===1||purpose==='clarify')
      messages.push({role:'user',content:'Выполни текущую инструкцию. Верни только короткую реплику для озвучивания.'})
    const useTools=!!this.tools.length&&opts.tool_choice!=='none'&&purpose!=='opening'
    const body:Completion={messages}
    // Let the model phrase conversational replies freely. Keep the low
    // setting for sessions with business tools, as well as tool results.
    // Identity, opt-out and after-call extraction are independent paths.
    if(!separate&&this.tools.every(t=>t.name==='end_call')){
      if(purpose==='caller')body.temperature=guidance?0.48:0.6
      if(purpose==='clarify'&&!resume)body.temperature=0.55
    }
    if(useTools){
      body.tools=this.tools.map(fn=>({type:'function',function:fn}))
      body.tool_choice='auto'
    }
    check(JSON.stringify(body).length<=120_000)
    const job={id:'ya_'+(++this.serial),controller:new AbortController()}
    this.current=job
    const metadata=opts.metadata
    queueMicrotask(()=>{
      if(this.current!==job)return
      this.reply({type:'response.created',response:{id:job.id,metadata}})
      if(this.current!==job)return
      // Only a silent pickup or a bare greeting gets the local opening.
      // Any substantive words, including a refusal, replace that opening.
      // The scripted final acknowledgement is selected by the local
      // refusal detector, never by model output or an empty transcript.
      const bareGreeting=greeting&&this.history.length===1&&this.openingNotice?.startsWith(introductionFor(this.voice)+' ')
      const notice=purpose==='opt_out'?optOutFor(this.voice):typeof resume==='string'?resume:
        this.serial===1&&!separate&&(purpose==='opening'&&!this.history.length||bareGreeting)?this.openingNotice:undefined
      if(notice)return this.local(job,notice)
      if(backup?.afterMs===0)return this.local(job,backup.text,true)
      void this.run(job,body,separate,backup)
    })
  }

  private local(job:Job,text:string,backup=false){
    if(this.current!==job)return
    const id=job.id,item='msg_'+id
    this.history.push({item,message:{role:'assistant',content:text}})
    this.current=undefined
    this.reply({type:'response.done',response:{id,status:'completed',...(backup?{backup:true}:{}),output:[
      {type:'message',role:'assistant',id:item,status:'completed',content:[{type:'output_text',text}]}
    ]}})
  }

  private async run(job:Job,body:Completion,separate:boolean,backup?:Backup){
    const id=job.id,item='msg_'+id
    const envelope={item_id:item,response_id:id,output_index:0,content_index:0}
    const calls=new Map<number,Call>()
    const timer=setTimeout(()=>job.controller.abort(),8000)
    const start=performance.now()
    const deltaMs=()=>Math.round(performance.now()-start)
    const sample:typeof this.timing[number]={id,tools:!!body.tools}
    this.timing.push(sample)
    let text='',received=0,finish='',usage:Fields|undefined
    // Timeout, empty completion and a network failure share one winner.
    // Once TTS has seen text, switching could splice two utterances.
    const useBackup=()=>{
      if(!backup||this.current!==job||job.controller.signal.aborted||text||
        body.tools||calls.size||finish==='tool_calls')return false
      sample.issue='local_fallback'
      sample.doneMs=deltaMs()
      job.controller.abort()
      this.local(job,backup.text,true)
      return true
    }
    const deadline=backup?setTimeout(useBackup,backup.afterMs):undefined
    const clear=()=>{clearTimeout(timer);clearTimeout(deadline)}
    job.controller.signal.addEventListener('abort',clear,{once:true})
    try{
      const response=await this.post(body,job.controller.signal)
      if(this.current!==job){
        void response.body?.cancel().catch(()=>{})
        return
      }
      sample.http=response.status
      sample.headersMs=deltaMs()
      Object.assign(sample,connections.get(response))
      for await(const raw of chunks(response)){
        if(this.current!==job)return
        const chunk=this.post.normalize?.(raw)??raw
        if(object(chunk.usage)&&Number.isSafeInteger(chunk.usage.total_tokens))
          usage={total_tokens:chunk.usage.total_tokens}
        const choice=(chunk.choices as unknown[])[0]
        if(choice===undefined)continue
        check(!finish&&object(choice)&&!choice.refusal&&(!choice.index||choice.index===0))
        const delta=choice.delta??{}
        check(object(delta)&&!delta.function_call&&!delta.refusal&&(!delta.role||delta.role==='assistant'))
        if(choice.finish_reason!=null){
          check(choice.finish_reason==='stop'||choice.finish_reason==='tool_calls'&&body.tools)
          finish=choice.finish_reason
        }
        if(delta.tool_calls!=null&&(!Array.isArray(delta.tool_calls)||delta.tool_calls.length)){
          check(body.tools)
          collectTools(calls,delta.tool_calls)
        }
        if(delta.content!=null){
          check(typeof delta.content==='string'&&received+delta.content.length<=1500)
          received+=delta.content.length
          // Ignore only leading whitespace events. Spaces between words
          // must reach the synthesizer even if streamed on their own.
          if(delta.content&&(text||delta.content.trim())){
            clearTimeout(deadline)
            text+=delta.content
            sample.firstTextMs??=deltaMs()
            this.reply({type:'response.output_text.delta',...envelope,delta:delta.content})
          }
        }
      }
      if(this.current!==job)return
      if((finish==='stop'||received)&&!text&&useBackup())return
      check(finish&&!job.controller.signal.aborted&&(text.trim()||calls.size))
      check(finish==='tool_calls'?calls.size:!calls.size)
      const list=Array.from(calls).sort(([a],[b])=>a-b).map(([index,call],i)=>{
        check(index===i&&call.id&&!this.seen.has(call.id))
        check(this.tools.some(t=>t.name===call.function.name))
        const args=JSON.parse(call.function.arguments)
        check(object(args)&&(call.function.name!=='end_call'||!Object.keys(args).length))
        this.seen.add(call.id)
        return call
      })
      const output:Fields[]=[]
      if(text.trim()){
        output.push({type:'message',role:'assistant',id:item,status:'completed',content:[{type:'output_text',text}]})
        this.reply({type:'response.output_text.done',...envelope,text})
        if(this.current!==job)return
      }
      if(!separate){
        const message:Message={role:'assistant',content:text.trim()?text:null}
        if(list.length)message.tool_calls=list
        this.history.push({item,message})
        for(const call of list){
          this.pending.set(call.id,message)
          output.push({type:'function_call',name:call.function.name,arguments:call.function.arguments,
            call_id:call.id,status:'completed'})
        }
      }
      this.current=undefined
      sample.doneMs=deltaMs()
      this.reply({type:'response.done',response:{id,status:'completed',output,usage}})
    }catch(error){
      if(this.current===job){
        const unavailable=sample.http===502||sample.http===503||sample.http===504
        if((unavailable||isNetworkFailure(error))&&useBackup())return
        sample.issue=job.controller.signal.aborted?'timeout':!sample.http?'network':sample.http!==200?'http':'stream'
        this.current=undefined
        job.controller.abort()
        this.reply({type:'error',error:{code:'yandex_dialog_failed'}})
      }
    }finally{
      if(sample.doneMs===undefined)sample.issue??='cancelled'
      job.controller.signal.removeEventListener('abort',clear)
      clear()
    }
  }

  close(){
    if(this.readyState!==WebSocket.OPEN)return
    this.readyState=WebSocket.CLOSED
    this.current?.controller.abort()
    this.post.close?.()
    this.current=undefined
    this.history=[]
    this.instructions=''
    this.openingNotice=undefined
    this.seen.clear()
    this.pending.clear()
    queueMicrotask(()=>this.emit('close',1000))
  }
  terminate(){this.close()}
}

// Compatibility for the Yandex test harness and historical imports.
export {TextDialog as YandexDialog}
