import test from 'node:test'
import assert from 'node:assert/strict'
import {gigaChat} from '../server/gigachat.ts'

test('GigaChat получает историю поправок и переиспользует токен только своего ключа',async()=>{
 const history=[{role:'user',content:'200 тонн'},{role:'user',content:'Поправка, 120 тонн'}]
 let logins=0
 const signal=AbortSignal.timeout(5000)
 const post=async(auth:boolean,key:string,body:string)=>{
  if(auth){
   assert.equal(body,'scope=GIGACHAT_API_PERS')
   logins++
   return Response.json({access_token:'test'+logins,expires_at:Date.now()+300000})
  }
  assert.equal(key,'test'+logins)
  assert.deepEqual(JSON.parse(body).messages,history)
  assert.equal(JSON.parse(body).model,'GigaChat-2')
  return Response.json({choices:[]})
 }
 for(const key of ['first','first','second'])await gigaChat(key,history,signal,post)
 assert.equal(logins,2)
})
