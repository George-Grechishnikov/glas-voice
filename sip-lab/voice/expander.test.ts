import assert from 'node:assert/strict'
import test from 'node:test'
import {PhoneInput} from './input.ts'
import {pcma} from './pcma.ts'
import {archive,localCapture} from './speechkit-bench.ts'
import {SpeechFrames} from './speechkit.ts'

// Local, caller-side PCM only. No generated noise, ASR requests or audio
// exports. Compare against the same gate with just expansion disabled.
type Track={audio:Buffer,playing:Uint8Array}
function replay({audio,playing}:Track,gate:PhoneInput){
  const parts:Buffer[]=[],events:string[]=[],sizes:number[]=[]
  let at=0
  const frames=new SpeechFrames(()=>{},{
    start(id,offset,onset){events.push([id,at,offset,onset].join('/'))},
    confirmed(id){events.push([id,at].join('/'))},
    stop(id,offset,last){events.push([id,at,offset,last].join('/'))}
  })
  for(let i=0;i<audio.length;i+=160){
    const chunk=audio.subarray(i,i+160)
    at=i+chunk.length
    const out=gate.push(chunk,!!playing[i/160])
    sizes.push(out.length)
    parts.push(out)
    frames.push(out)
  }
  const tail=gate.finish()
  parts.push(tail)
  frames.push(tail)
  frames.finish()
  return {output:Buffer.concat(parts),events,sizes,stats:gate.stats()}
}
const power=(b:Buffer)=>b.reduce((n,x)=>n+pcma[x]**2,0)/b.length/32768**2

test('Тихий фон · длина, кадры речи, цифровая тишина и время событий не меняются',t=>{
  let tracks=0,before=0,after=0,processedMs=0
  for(const ms of [97448,96785,156348,88866,6881,76126,72146,62318,18752,98885]){
    const track=localCapture(ms)
    if(!track)continue
    tracks++
    const original=Buffer.from(track.audio)
    const baseline=replay(track,new PhoneInput({expandQuiet:false}))
    const filtered=replay(track,new PhoneInput())
    assert.ok(original.equals(track.audio),'Изменена входная запись')
    assert.equal(filtered.output.length,original.length)
    assert.deepEqual(filtered.sizes,baseline.sizes)
    assert.deepEqual(filtered.events,baseline.events)
    assert.equal(baseline.stats.inputExpandedMs,0)
    processedMs+=filtered.stats.inputExpandedMs
    for(let i=0;i<original.length;i+=160){
      const a=baseline.output.subarray(i,i+160),b=filtered.output.subarray(i,i+160)
      if(power(a)>=10**(-43/10))assert.ok(a.equals(b),'Изменён кадр выше порога речи')
      assert.ok(b.every((x,j)=>a[j]===0xd5?x===0xd5:Math.abs(pcma[x])<=Math.abs(pcma[a[j]])))
      const input=power(original.subarray(i,i+160))
      if(input>=10**(-65/10)&&input<10**(-48/10)){
        before+=power(a)*a.length
        after+=power(b)*b.length
      }
    }
  }
  if(!tracks)return t.skip('Нет локальных записей')
  assert.ok(processedMs>0&&after<before)
  t.diagnostic('Записей '+tracks+', обработано '+processedMs+' мс, дополнительное снижение энергии тихих кадров '+
    (10*Math.log10(before/after)).toFixed(2)+' дБ')
})

test('Тихий фон · сохранение участков с метками слов на реальной записи',t=>{
  const track=archive()
  if(!track)return t.skip('Нет локальной записи с метками')
  const {output}=replay(track,new PhoneInput())
  let tested=0,worst=0
  for(const {ms,endMs} of track.finals.flatMap(f=>f.words)){
    if(endMs<=ms)continue
    const input=power(track.audio.subarray(ms*8,endMs*8))
    if(input<10**(-48/10))continue
    tested++
    worst=Math.max(worst,10*Math.log10(input/power(output.subarray(ms*8,endMs*8))))
  }
  assert.ok(tested>0&&worst<=6)
  t.diagnostic('Участков '+tested+', наибольшее снижение энергии '+worst.toFixed(2)+' дБ')
})
