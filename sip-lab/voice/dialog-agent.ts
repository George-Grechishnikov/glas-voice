import type {ClientRequest} from 'node:http'
import {Agent,type RequestOptions} from 'node:https'
import tls,{TLSSocket} from 'node:tls'

export type ConnectionTiming={reusedSocket:boolean,tlsReadyMs?:number}
export const connections=new WeakMap<Response,ConnectionTiming>()

export function trackConnection(req:ClientRequest,start:number){
  const timing:ConnectionTiming={reusedSocket:false}
  req.once('socket',socket=>{
    timing.reusedSocket=req.reusedSocket
    if(req.reusedSocket)return
    if(socket instanceof TLSSocket&&socket.authorized)timing.tlsReadyMs=0
    else socket.once('secureConnect',()=>{timing.tlsReadyMs=Math.round(performance.now()-start)})
  })
  return timing
}

// An interrupted POST can take its keep-alive socket down with it. While
// the caller speaks, establish at most one new TLS connection. No HTTP,
// request body or API credentials are sent until the normal POST below.
export class DialogAgent extends Agent{
  private spare?:TLSSocket
  private expiry?:NodeJS.Timeout
  private disposed=false
  private proxied:boolean
  private readonly originHost:string
  private readonly ca?:string[]
  constructor(originHost:string,ca?:string[]){
    const proxied=process.env.NODE_USE_ENV_PROXY==='1'||process.execArgv.includes('--use-env-proxy')
    super({ca,rejectUnauthorized:true,keepAlive:true,maxSockets:1,maxFreeSockets:1,timeout:25_000,
      proxyEnv:proxied?process.env:undefined})
    this.proxied=proxied
    this.originHost=originHost
    this.ca=ca
  }
  private hasIdleChatSocket(){
    // The OAuth host uses the same agent. Its pooled connection cannot
    // service the chat host, even if it is still idle and healthy.
    return Object.entries(this.freeSockets).some(([key,pool])=>
      key.startsWith(this.originHost+':443:')&&pool?.some(s=>!s.destroyed&&s.writable&&!s.readableEnded))
  }
  prepare(){
    if(this.disposed||this.proxied||this.spare||this.hasIdleChatSocket())return
    try{
      const socket=tls.connect({ca:this.ca,host:this.originHost,port:443,servername:this.originHost,rejectUnauthorized:true})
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
    if(this.spare&&options.host===this.originHost&&Number(options.port)===443&&
       (!options.servername||options.servername===this.originHost)){
      const socket=this.release()
      if(socket&&socket.authorized&&!socket.destroyed&&socket.writable&&!socket.readableEnded)return socket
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
