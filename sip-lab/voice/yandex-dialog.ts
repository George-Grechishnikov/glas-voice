// Text-only transport. SpeechKit, TTS, side effects and PSTN/SIP stay outside.
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-basic
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-function
import {EventEmitter} from 'node:events'
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,type Stats} from 'node:fs'
import {join} from 'node:path'
import {WebSocket} from 'ws'

type Fields=Record<string,unknown>
type Tool={name:string,description:string,parameters:Fields}
type Call={id:string,type:'function',function:{name:string,arguments:string}}
type Message={role:'user'|'assistant'|'system'|'tool',content:string|null,tool_calls?:Call[],tool_call_id?:string}
type Completion={messages:Message[],tools?:{type:'function',function:Tool}[],tool_choice?:'auto'}
type Transport=(body:Completion,signal:AbortSignal)=>Promise<Response>
type Job={id:string,controller:AbortController}
const runtime=join(import.meta.dirname,'../.runtime')
const file=join(runtime,'yandex-llm.json')
const endpoint='https://ai.api.cloud.yandex.net/v1/chat/completions'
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

function transport():Transport{
  check(yandexDialogConfigured())
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    check(privateFile(fstatSync(fd)))
    const {folder,key}=JSON.parse(readFileSync(fd,'utf8'))
    check(typeof folder==='string'&&/^[a-z0-9-]{8,64}$/.test(folder))
    check(typeof key==='string'&&/^[A-Za-z0-9._-]{20,512}$/.test(key)&&!key.startsWith('sk-'))
    const model='gpt://'+folder+'/'+yandexDialogModel
    return (input,signal)=>fetch(endpoint,{
      method:'POST',redirect:'error',signal,
      headers:{'content-type':'application/json',accept:'text/event-stream',
        authorization:'Api-Key '+key,'x-data-logging-enabled':'false'},
      body:JSON.stringify({model,stream:true,max_tokens:240,temperature:0.2,...input})
    })
  }finally{closeSync(fd)}
}

export function yandexDialog(instructions:string,tools:Tool[]):WebSocket{
  try{return new YandexDialog(instructions,tools,transport()).asSocket()}
  catch{throw Error('yandex_dialog_unavailable')}
}

// Parse the actual SSE boundary, independent of HTTP chunk and UTF-8 boundaries.
// Unexpected non-streaming responses and unbounded events fail closed.
async function* chunks(response:Response){
  if(!response.ok||!response.body||!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??'')){
    await response.body?.cancel()
    throw Error('yandex_dialog_response')
  }
  const decoder=new TextDecoder('utf-8',{fatal:true})
  const reader=response.body.getReader()
  let text='',total=0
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
        if(data==='[DONE]')return
        const msg=JSON.parse(data)
        check(object(msg)&&!msg.error&&Array.isArray(msg.choices)&&msg.choices.length<=1)
        yield msg
      }
      check(text.length<=65536)
      if(done)return
    }
  }finally{
    void reader.cancel().catch(()=>{})
    reader.releaseLock()
  }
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
export class YandexDialog extends EventEmitter{
  readyState:number=WebSocket.OPEN
  readonly bufferedAmount=0
  private instructions:string
  private tools:Tool[]
  private post:Transport
  private serial=0
  private current?:Job
  private history:{item?:string,message:Message}[]=[]
  private pending=new Map<string,Message>()
  private seen=new Set<string>()

  constructor(instructions:string,tools:Tool[],post:Transport){
    super()
    check(typeof instructions==='string'&&instructions.trim()&&tools.length<=66)
    this.instructions=instructions
    this.tools=tools.map(({name,description,parameters})=>({name,description,parameters}))
    this.post=post
  }

  asSocket(){return this as unknown as WebSocket}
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
    const messages:Message[]=[{role:'system',content:instructions}]
    if(!separate)messages.push(...this.history.map(row=>row.message))
    // First turn and an isolated wait prompt have no caller message. Give
    // the model a control instruction, which is not stored as caller speech.
    const purpose=opts.metadata.purpose
    if(messages.length===1||purpose==='clarify')
      messages.push({role:'user',content:'Выполни текущую инструкцию. Верни только короткую реплику для озвучивания.'})
    const useTools=!!this.tools.length&&opts.tool_choice!=='none'&&purpose!=='opening'
    const body:Completion={messages}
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
      if(this.current===job)void this.run(job,body,separate)
    })
  }

  private async run(job:Job,body:Completion,separate:boolean){
    const id=job.id,item='msg_'+id
    const envelope={item_id:item,response_id:id,output_index:0,content_index:0}
    const calls=new Map<number,Call>()
    const timer=setTimeout(()=>job.controller.abort(),8000)
    let text='',finish='',usage:Fields|undefined
    try{
      const response=await this.post(body,job.controller.signal)
      for await(const chunk of chunks(response)){
        if(this.current!==job)return
        if(object(chunk.usage)&&Number.isSafeInteger(chunk.usage.total_tokens))
          usage={total_tokens:chunk.usage.total_tokens}
        const choice=(chunk.choices as unknown[])[0]
        if(choice===undefined)continue
        check(!finish&&object(choice)&&(!choice.index||choice.index===0))
        const delta=choice.delta??{}
        check(object(delta)&&!delta.function_call&&!delta.refusal&&(!delta.role||delta.role==='assistant'))
        if(delta.tool_calls!=null&&(!Array.isArray(delta.tool_calls)||delta.tool_calls.length)){
          check(body.tools)
          collectTools(calls,delta.tool_calls)
        }
        if(delta.content!=null){
          check(typeof delta.content==='string'&&text.length+delta.content.length<=1500)
          text+=delta.content
          if(delta.content)this.reply({type:'response.output_text.delta',...envelope,delta:delta.content})
        }
        if(choice.finish_reason!=null){
          check(choice.finish_reason==='stop'||choice.finish_reason==='tool_calls')
          finish=choice.finish_reason
        }
      }
      if(this.current!==job)return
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
      this.reply({type:'response.done',response:{id,status:'completed',output,usage}})
    }catch{
      if(this.current===job){
        this.current=undefined
        job.controller.abort()
        this.reply({type:'error',error:{code:'yandex_dialog_failed'}})
      }
    }finally{clearTimeout(timer)}
  }

  close(){
    if(this.readyState!==WebSocket.OPEN)return
    this.readyState=WebSocket.CLOSED
    this.current?.controller.abort()
    this.current=undefined
    this.history=[]
    this.instructions=''
    this.seen.clear()
    this.pending.clear()
    queueMicrotask(()=>this.emit('close',1000))
  }
  terminate(){this.close()}
}
