import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Contact,Result} from '../shared.ts'
import {telegramContactPhone,telegramContactDraft} from '../src/telegram-draft.ts'

const candidate={
  status:'no_answer',phone:'8 (912) 345-67-89',lastCallId:'fixture-call',
  scheduled:null,callbackJob:undefined,result:null,
} satisfies Pick<Contact,'status'|'phone'|'lastCallId'|'scheduled'|'callbackJob'|'result'>
const options={blocked:false,changed:false,stale:false,stage:null}
test('only a current missed call with a supported number offers a Telegram draft',()=>{
  assert.equal(telegramContactPhone(candidate,options),'+79123456789')
  for(const status of ['answered','failed','busy','rejected','ringing','queued'] as const)
    assert.equal(telegramContactPhone({...candidate,status},options),null)
  for(const phone of ['sip:labuser','79123456789000','+79123456789;123','http://localhost','+79123456789 ext 1'])
    assert.equal(telegramContactPhone({...candidate,phone},options),null)
  assert.equal(telegramContactPhone({...candidate,lastCallId:null},options),null)
})
test('stale cards, suppressed contacts and existing plans never open Telegram',()=>{
  for(const x of [{blocked:true},{changed:true},{stale:true},{stage:'nontarget'}])
    assert.equal(telegramContactPhone(candidate,{...options,...x}),null)
  assert.equal(telegramContactPhone({...candidate,scheduled:'2026-12-21T12:00:00Z'},options),null)
  for(const refusal of ['refused_do_not_call','refused_non_target'] as const)
    assert.equal(telegramContactPhone({...candidate,result:{refusal} as Result},options),null)
  assert.equal(telegramContactPhone({...candidate,result:{refusal:'active',conversationDeclined:true} as Result},options),null)
})
test('encodes only the chosen number and message; confirmation is mandatory',()=>{
  assert.equal(telegramContactDraft('+79123456789','Юг & Агро',false),null)
  assert.equal(telegramContactDraft('+79123456789','',true),null)
  assert.equal(telegramContactDraft('+79123456789','Юг\nАгро',true),null)
  const draft=telegramContactDraft('+79123456789','Юг & Агро',true)
  assert.ok(draft)
  const url=new URL(draft.href)
  assert.equal(url.protocol,'tg:')
  assert.equal(url.hostname,'resolve')
  assert.equal(url.searchParams.get('phone'),'79123456789')
  assert.equal(url.searchParams.get('text'),draft.text)
  assert.deepEqual([...url.searchParams.keys()],['phone','text'])
  assert.match(draft.text,/Юг & Агро/)
})
