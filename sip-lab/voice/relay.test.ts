import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import {EventEmitter} from 'node:events'
import type { WebSocket } from 'ws'
import {platformRelay} from './relay.ts'

function request(tag?:string,secret?:string){
  const headers:Record<string,string>={'sec-websocket-protocol':secret?'platform':'media'}
  if(secret){
    headers.authorization='Bearer '+secret
    headers['x-call-tag']=tag!
  }
  return {headers,url:secret||!tag?'/media':'/media?calltag='+tag} as IncomingMessage
}
test('Переход между кампанией и стендом не принимает старую метку АТС',()=>{
  const secret=randomBytes(32).toString('hex')
  const relay=platformRelay(secret)
  const tag=randomBytes(16).toString('hex')
  const platform=request(tag,secret)
  const controller=Object.assign(new EventEmitter(),{protocol:'platform',send:()=>{}})
  assert.equal(relay.available(platform,true),true)
  assert.equal(relay.accept(controller as unknown as WebSocket,platform),true)
  assert.equal(relay.available(request(tag),false),true)
  assert.throws(()=>relay.reserveDirect(6000),/busy/)
  controller.emit('close')
  const id=relay.reserveDirect(6000)
  assert.equal(relay.available(platform,true),false)
  assert.equal(relay.available(request(tag),true),false)
  assert.equal(relay.available(request(),true),false)
  assert.equal(relay.available(request(id),false),false)
  assert.equal(relay.available(request(id),true),true)
  assert.equal(relay.accept({protocol:'media'} as WebSocket,request(id)),false)
  assert.equal(relay.available(request(id),true),false)
  assert.equal(relay.available(platform,true),true)
  assert.notEqual(relay.reserveDirect(6000),id)
  assert.equal(relay.available(request(id),true),false)
  relay.releaseDirect()
  assert.equal(relay.directPending(),false)
})
