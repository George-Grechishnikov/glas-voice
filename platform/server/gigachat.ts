import {Readable} from 'node:stream'
import {Agent,request} from 'node:https'
import {X509Certificate,randomUUID,createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'

const root='D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31'
const agent=new Agent({keepAlive:true,timeout:30000})
let cached:{id:string,token:string,expires:number}|undefined
type Msg={role:string,content:string}
export async function gigaPost(auth:boolean,secret:string,body:string,signal:AbortSignal){
 const cert=new X509Certificate(await readFile(join(import.meta.dirname,'../.runtime/giga-root.pem')))
 if(cert.fingerprint256!==root)throw Error('giga_ca')
 const url=auth?'https://ngw.devices.sberbank.ru:9443/api/v2/oauth':'https://api.giga.chat/v1/chat/completions'
 const headers={Authorization:(auth?'Basic ':'Bearer ')+secret,Accept:'application/json',
  'Content-Type':auth?'application/x-www-form-urlencoded':'application/json',...(auth?{RqUID:randomUUID()}:{})}
 return new Promise<Response>((resolve,reject)=>{
  const req=request(url,{method:'POST',agent,signal,ca:cert.toString(),headers},res=>{
   resolve(new Response(Readable.toWeb(res) as ReadableStream,{status:res.statusCode}))
  })
  req.on('error',reject)
  req.end(body)
 })
}
export async function authorize(key:string,signal:AbortSignal,post=gigaPost){
 const id=createHash('sha256').update(key).digest('hex')
 if(!cached||cached.id!==id||cached.expires<Date.now()+60000){
  const auth=await post(true,key,'scope=GIGACHAT_API_PERS',signal)
  if(!auth.ok)return auth
  const result=await auth.json()
  if(typeof result.access_token!=='string'||!result.access_token)throw Error('giga_token')
  cached={id,token:result.access_token,expires:Number(result.expires_at)||0}
 }
 return cached.token
}
export async function gigaChat(key:string,messages:Msg[],signal:AbortSignal,post=gigaPost,stream=false){
 const token=await authorize(key,signal,post)
 if(typeof token!=='string')return token
 const response=await post(false,token,JSON.stringify({model:'GigaChat-2',stream,max_tokens:stream?80:160,messages}),signal)
 if(response.status===401)cached=undefined
 return response
}

export async function* sentences(response:Response){
 if(!response.ok||!response.body)throw Error('GigaChat HTTP '+response.status)
 let input='',pending=''
 const decoder=new TextDecoder()
 for await(const chunk of response.body){
  input+=decoder.decode(chunk,{stream:true})
  if(input.length>128000)throw Error('GigaChat protocol')
  let end
  while((end=input.indexOf('\n'))>=0){
   const line=input.slice(0,end).trim()
   input=input.slice(end+1)
   if(!line.startsWith('data:'))continue
   const data=line.slice(5).trim()
   if(data==='[DONE]'){if(pending.trim())yield pending.trim();return}
   const choice=JSON.parse(data).choices?.[0]
   pending+=choice?.delta?.content??''
   const boundary=/[!?]|\.(?=\s|$)/.exec(pending)
   if(boundary){
    yield pending.slice(0,boundary.index+1).trim()
    pending=pending.slice(boundary.index+1)
   }
  }
 }
 if(pending.trim())yield pending.trim()
}

// Resolve DNS and negotiate TLS during speech. No prompt, credential or audio is sent.
export async function warmGiga(signal:AbortSignal){
 const cert=new X509Certificate(await readFile(join(import.meta.dirname,'../.runtime/giga-root.pem')))
 if(cert.fingerprint256!==root)return
 await new Promise<void>(resolve=>{
  const req=request('https://api.giga.chat/v1/models',{method:'GET',signal,ca:cert.toString(),agent},res=>{
   res.resume()
   res.once('end',resolve)
   res.once('error',()=>resolve())
  })
  req.on('error',()=>resolve())
  req.end()
 })
}
