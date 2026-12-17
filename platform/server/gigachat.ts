import {request} from 'node:https'
import {X509Certificate,randomUUID,createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'

const root='D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31'
let cached:{id:string,token:string,expires:number}|undefined
type Msg={role:string,content:string}
export async function gigaPost(auth:boolean,secret:string,body:string,signal:AbortSignal){
 const cert=new X509Certificate(await readFile(join(import.meta.dirname,'../.runtime/giga-root.pem')))
 if(cert.fingerprint256!==root)throw Error('giga_ca')
 const url=auth?'https://ngw.devices.sberbank.ru:9443/api/v2/oauth':'https://api.giga.chat/v1/chat/completions'
 const headers={Authorization:(auth?'Basic ':'Bearer ')+secret,Accept:'application/json',
  'Content-Type':auth?'application/x-www-form-urlencoded':'application/json',...(auth?{RqUID:randomUUID()}:{})}
 return new Promise<Response>((resolve,reject)=>{
  const req=request(url,{method:'POST',signal,ca:cert.toString(),headers},res=>{
   const chunks:Buffer[]=[]
   let bytes=0
   res.on('data',chunk=>{
    bytes+=chunk.length
    if(bytes>1_000_000)return res.destroy(Error('limit'))
    chunks.push(chunk)
   })
   res.on('error',reject)
   res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode})))
  })
  req.on('error',reject)
  req.end(body)
 })
}
export async function gigaChat(key:string,messages:Msg[],signal:AbortSignal,post=gigaPost){
 const id=createHash('sha256').update(key).digest('hex')
 if(!cached||cached.id!==id||cached.expires<Date.now()+60000){
  const auth=await post(true,key,'scope=GIGACHAT_API_PERS',signal)
  if(!auth.ok)return auth
  const result=await auth.json()
  if(typeof result.access_token!=='string'||!result.access_token)throw Error('giga_token')
  cached={id,token:result.access_token,expires:Number(result.expires_at)||0}
 }
 const response=await post(false,cached.token,JSON.stringify({model:'GigaChat-2',stream:false,max_tokens:160,messages}),signal)
 if(response.status===401)cached=undefined
 return response
}
