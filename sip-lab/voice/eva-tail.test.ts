import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {softenRoomTone} from './tempo.ts'
import {pcma} from './pcma.ts'
import {safeRepair} from './repair.ts'

const recording=process.env.GLAS_TEST_EVA_WAV
test('Eva · проверка тихих окончаний на дорожке АТС без потери отсчётов',{skip:!recording},()=>{
 const wav=readFileSync(recording!)
 assert.equal(wav.readUInt32LE(24),8000)
 assert.equal(wav.readUInt16LE(22),2)
 const bytes=new Map([...pcma].map((x,i)=>[x,i]))
 let count=0,fades=0
 const packet:number[]=[]
 const rms=(audio:Buffer)=>audio.reduce((s,n)=>s+pcma[n]**2,0)/audio.length
 for(let i=46;i<wav.length;i+=4){
  const sample=wav.readInt16LE(i)
  if(sample){
   const byte=bytes.get(sample)
   assert.notEqual(byte,undefined)
   packet.push(byte!)
  }else if(packet.length){
   const source=Buffer.from(packet),after=softenRoomTone(source)
   assert.equal(after.length,source.length)
   assert.deepEqual(after.subarray(0,-360),source.subarray(0,-360))
   assert.deepEqual(source,Buffer.from(packet))
   if(!after.equals(source)){
    assert.ok(rms(after.subarray(-40))<rms(source.subarray(-40)))
    fades++
   }
   count++
   packet.length=0
  }
 }
 assert.ok(count&&fades)
})
test('Уточнение места отгрузки после пустого распознавания сохраняет роли',()=>{
 const asked='Откуда отгружаете партию?'
 const inverted='Откуда вам удобнее забрать?'
 assert.notEqual(safeRepair(inverted,asked),inverted)
 assert.equal(safeRepair(asked,asked),asked)
})
