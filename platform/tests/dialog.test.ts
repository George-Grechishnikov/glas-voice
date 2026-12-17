import {test} from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import {conversation} from '../server/nexara.ts'

test('Диалог и озвучка используют разные ключи и фиксированные API', async t=>{
 const app=Fastify()
 conversation(app)
 t.after(async()=>{await app.close()})
 const key='test-only-not-a-token'
 const voice='exampleVoice'
 const messages=[{role:'user',content:'Сто тонн'}]
 const calls:{url:string,init:RequestInit}[]=[]
 t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
  calls.push({url,init})
  if(url.includes('elevenlabs'))return new Response('audio')
  return Response.json({choices:[{message:{content:'Какая цена за тонну?'}}]})
 })
 const reply=await app.inject({method:'POST',url:'/api/dialog',payload:{messages,task:'Закупка',key}})
 assert.equal(reply.json().text,'Какая цена за тонну?')
 assert.equal(calls[0].url,'https://api.openai.com/v1/chat/completions')
 assert.equal(JSON.parse(String(calls[0].init.body)).model,'gpt-5.4')
 assert.equal(String(calls[0].init.body).includes(key),false)
 const audio=await app.inject({method:'POST',url:'/api/eleven',payload:{key:'another-test-token',voice,text:reply.json().text}})
 assert.equal(audio.body,'audio')
 assert.equal(new URL(calls[1].url).hostname,'api.elevenlabs.io')
 assert.equal(JSON.stringify(calls[1]).includes(key),false)
 assert.equal(calls[1].init.redirect,'error')
 const bad=await app.inject({method:'POST',url:'/api/eleven',payload:{key,voice:'../invalid',text:'тест'}})
 assert.ok(bad.statusCode>=400)
 assert.equal(calls.length,2)
})
