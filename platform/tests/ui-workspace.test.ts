import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {agro,campaign} from '../server/domain.ts'
import type {Config} from '../shared.ts'
import {snapshotReader,appliesTo,latestCampaign,updateDraft} from '../src/workspace-state.ts'

test('Опрос интерфейса не вытесняет медленный запрос при каждом тике',async()=>{
  const read=Promise.withResolvers<void>()
  let count=0,applied=0
  const queue=snapshotReader(()=>{count++;return read.promise},()=>applied++,error=>{throw error})
  const pending=queue.refresh()
  queue.poll()
  queue.poll()
  assert.equal(count,1)
  read.resolve()
  await pending
  assert.equal(applied,1)
})

test('После записи поздний ответ старого запроса не заменяет свежие данные',async()=>{
  const pending:ReturnType<typeof Promise.withResolvers<void>>[]=[]
  const signals:AbortSignal[]=[]
  let applied=0
  const queue=snapshotReader(signal=>{
    const token=Promise.withResolvers<void>()
    pending.push(token)
    signals.push(signal)
    return token.promise
  },()=>applied++,error=>{throw error})
  const before=queue.refresh(),after=queue.refresh()
  assert.equal(signals[0].aborted,true)
  pending[1].resolve()
  await after
  assert.equal(applied,1)
  pending[0].resolve()
  await before
  assert.equal(applied,1)
  const closed=queue.refresh()
  queue.cancel()
  pending[2].reject(signals[2].reason)
  await closed
  assert.equal(applied,1)
})

test('Одинаковая версия в другой кампании не переносит согласие на набор',()=>{
  const original=campaign(agro())
  const copy=campaign(structuredClone(original.config))
  assert.equal(copy.version,original.version)
  assert.ok(appliesTo(original,original))
  assert.ok(!appliesTo(original,copy))
  assert.ok(!appliesTo(undefined,original))
  // A successful POST is the only source until the next GET completes.
  assert.equal(latestCampaign(undefined,copy,copy.id),copy)
  assert.equal(latestCampaign(original,copy,original.id),original)
})

test('Возврат к исходному сценарию во время сохранения остаётся правкой',()=>{
  const base=agro()
  const file=new URL('../server/procurement.json',import.meta.url)
  const other:Config=JSON.parse(readFileSync(file,'utf8'))
  const submitted=updateDraft(null,{instructions:other.instructions},base,false)
  assert.ok(submitted)
  assert.equal(updateDraft(submitted,{instructions:base.instructions},base,false),null)
  const after=updateDraft(submitted,{instructions:base.instructions},base,true)
  assert.deepEqual(after,base)
  assert.notEqual(after,submitted)
})
