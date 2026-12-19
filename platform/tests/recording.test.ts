import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {byteRange,isolatedWave} from '../server/recording.ts'
import type {State} from '../shared.ts'

const dir=join(import.meta.dirname,'../.runtime/audio')
const files=existsSync(dir)?readdirSync(dir,{withFileTypes:true})
  .filter(f=>f.isFile()&&f.name.endsWith('.wav'))
  .map(f=>({name:f.name,size:statSync(join(dir,f.name)).size}))
  .filter(f=>f.size>44).sort((a,b)=>b.size-a.size):[]

test('WAV · разделение сохраняет каждый отсчёт и длительность обоих каналов',t=>{
  if(!files.length)return t.skip('Нет записей звонков на этом устройстве')
  const original=readFileSync(join(dir,files[0].name))
  const source=Buffer.from(original)
  const user=isolatedWave(source,'user'),assistant=isolatedWave(source,'assistant')
  const frames=(original.length-44)/4
  for(const mono of [user,assistant]){
    assert.equal(mono.length,44+frames*2)
    assert.equal(mono.readUInt32LE(4),mono.length-8)
    assert.equal(mono.readUInt16LE(22),1)
    assert.equal(mono.readUInt32LE(24),8000)
    assert.equal(mono.readUInt32LE(28),16000)
    assert.equal(mono.readUInt16LE(32),2)
    assert.equal(mono.readUInt16LE(34),16)
    assert.equal(mono.readUInt32LE(40),frames*2)
  }
  for(let i=0;i<frames;i++){
    if(user.readInt16LE(44+2*i)!==original.readInt16LE(44+4*i)||
      assistant.readInt16LE(44+2*i)!==original.readInt16LE(46+4*i))
      assert.fail('Несовпадение на отсчёте '+i)
  }
  assert.throws(()=>isolatedWave(user,'assistant'),{statusCode:422})
  assert.throws(()=>isolatedWave(source.subarray(0,-4),'user'),{statusCode:422})
  assert.ok(source.equals(original))
})

test('Range · проверка заголовка, открытый интервал и последние байты',()=>{
  const size=44 // PCM header
  assert.deepEqual(byteRange(size,'bytes=0-1'),{start:0,end:1})
  assert.deepEqual(byteRange(size,'bytes=40-'),{start:40,end:43})
  assert.deepEqual(byteRange(size,'bytes=-4'),{start:40,end:43})
  assert.deepEqual(byteRange(size,'bytes=43-44'),{start:43,end:43})
  for(const invalid of ['bytes=-','bytes=-0','bytes=44-','bytes=9-6','bytes=0-1,8-9','items=0-1'])
    assert.equal(byteRange(size,invalid),undefined)
})

// Read the same archived file through the player endpoint. Do not copy
// identifiers, transcripts or audio into fixtures or diagnostic output.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Журнал · три дорожки отдают свои байты для 206 и размер для 416',async t=>{
  if(!files.length)return t.skip('Нет записей звонков на этом устройстве')
  const get=(path:string,range?:string)=>fetch('http://127.0.0.1:4343/api/'+path,{
    redirect:'error',signal:AbortSignal.timeout(6000),headers:range?{Range:range}:{}})
  const response=await get('state')
  assert.ok(response.ok)
  const {calls}:State=await response.json()
  const call=calls.find(c=>c.ended&&c.recording&&files.some(f=>f.name===c.id+'.wav'))
  if(!call)return t.skip('В журнале нет завершённого звонка с записью')
  const source=readFileSync(join(dir,call.id+'.wav'))
  for(const channel of [null,'user','assistant'] as const){
    const path='calls/'+encodeURIComponent(call.id)+'/recording'+(channel?'?channel='+channel:'')
    const track=channel?isolatedWave(source,channel):source
    const size=track.length
    const full=await get(path)
    assert.equal(full.status,200)
    assert.ok(Buffer.from(await full.arrayBuffer()).equals(track))
    for(const [range,start,end] of [['bytes=0-1',0,1],['bytes=-44',size-44,size-1]] as const){
      const part=await get(path,range)
      assert.equal(part.status,206)
      assert.equal(part.headers.get('accept-ranges'),'bytes')
      assert.equal(part.headers.get('content-range'),`bytes ${start}-${end}/${size}`)
      assert.equal(part.headers.get('content-length'),String(end-start+1))
      assert.ok(Buffer.from(await part.arrayBuffer()).equals(track.subarray(start,end+1)))
    }
    const absent=await get(path,'bytes='+size+'-')
    assert.equal(absent.status,416)
    assert.equal(absent.headers.get('content-range'),'bytes */'+size)
    assert.equal((await absent.arrayBuffer()).byteLength,0)
  }
  assert.ok(source.equals(readFileSync(join(dir,call.id+'.wav'))))
})
