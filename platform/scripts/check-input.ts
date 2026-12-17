// Offline replay of the most recent local call. No DB, API, audio files written or text logged.
import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs'
import {resolve} from 'node:path'
import {PhoneInput} from '../../sip-lab/voice/input.ts'
import {Stereo} from '../../sip-lab/voice/stereo.ts'

const dir=resolve(import.meta.dirname,'../.runtime/audio')
const latest=existsSync(dir) && readdirSync(dir,{withFileTypes:true})
  .filter(f=>f.isFile() && f.name.endsWith('.wav'))
  .map(f=>resolve(dir,f.name)).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0]
if(!latest){
  console.log('Проверка пропущена. Нет локальных записей звонков.')
  process.exit(0)
}
const wav=readFileSync(latest)
assert.ok(wav.toString('ascii',0,4)==='RIFF' && wav.toString('ascii',8,16)==='WAVEfmt ' &&
  wav.readUInt16LE(20)===1 && wav.readUInt16LE(22)===2 && wav.readUInt32LE(24)===8000 &&
  wav.readUInt16LE(34)===16 && wav.toString('ascii',36,40)==='data' &&
  wav.readUInt32LE(40)===wav.length-44,'Нужен завершённый стереофайл стенда, 8 кГц PCM16')

// Invert G.711 A-law exactly. An all-zero PCM sample in Stereo represents a
// missing packet. Even a received A-law silence sample decodes to ±8.
const pcm=Int16Array.from({length:256},(_,byte)=>{
  const a=byte^0x55,seg=(a>>4)&7,m=(a&15)<<4
  return (a&128?1:-1)*(seg?(m+264)<<(seg-1):m+8)
})
const alaw=new Map(Array.from(pcm,(sample,byte)=>[sample,byte] as const))
const filter=new PhoneInput(),reference=new Stereo()
const output:Buffer[]=[],frames:{offset:number,size:number,playing:boolean,power:number,ms:number}[]=[]
const bytes=Buffer.alloc(160)
let inputSize=0,outputSize=0,maxLag=0,size=0,playing=false,power=0,ms=0
function push(){
  if(!size)return
  const chunk=Buffer.from(bytes.subarray(0,size))
  frames.push({offset:inputSize,size,playing,power,ms})
  inputSize+=size
  reference.append(0,chunk,inputSize/8)
  const part=filter.push(chunk,playing)
  output.push(part)
  outputSize+=part.length
  assert.ok(outputSize<=inputSize,'Фильтр добавил отсчёты')
  maxLag=Math.max(maxLag,inputSize-outputSize)
  size=power=0
  playing=false
}
for(let i=44;i<wav.length;i+=4){
  const left=wav.readInt16LE(i)
  if(!left){push();continue}
  const byte=alaw.get(left)
  assert.ok(byte!=null,'Вход не соответствует декодированному PCMA')
  if(!size)ms=(i-44)/32
  bytes[size++]=byte
  power+=left*left
  playing ||= wav.readInt16LE(i+2)!==0
  if(size===160)push()
}
push()
const result=Buffer.concat([...output,filter.finish()])
assert.ok(maxLag<160*7,'В буфере осталось больше 6 кадров и одного неполного')
assert.ok(inputSize>0,'Нет входящих пакетов')
assert.equal(result.length,inputSize,'Нарушена длительность входящего потока после сброса буфера')
const spans=reference.unaccounted([])
reference.clear()
const powerDb=(p:number)=>10*Math.log10(p/32768**2)
const retained=10**(-6/10)
const measurements=frames.map(({offset,size,playing,power,ms})=>{
  let after=0
  for(let i=offset;i<offset+size;i++)after+=pcm[result[i]]**2
  const voice=spans.some(s=>offset+size/2>=s.ms*8 && offset+size/2<s.endMs*8)
  return {size,playing,voice,power,after,level:powerDb(power/size),ms}
})
console.log('Длительность PCMA до / после, мс',inputSize/8,result.length/8,'· максимум в буфере, мс',maxLag/8)
function report(label:string,subset:typeof measurements){
  if(!subset.length){console.log(label,'· нет наблюдений');return}
  let before=0,after=0,samples=0,preserved=0
  for(const f of subset){
    before+=f.power;after+=f.after;samples+=f.size
    if(f.after>=f.power*retained)preserved+=f.size
  }
  const db=(p:number)=>powerDb(p/samples).toFixed(1)
  console.log(label,'· мс',samples/8,'· dBFS',db(before),'→',db(after),
    '· доля времени с потерей ≤ 6 дБ',Math.round(1000*preserved/samples)/10+'%')
}
// These acoustic categories do not establish the speaker's identity or ASR accuracy.
const speech=measurements.filter(f=>f.voice&&f.level>=-30)
const quiet=measurements.filter(f=>!f.voice&&f.level<-48)
report('Речевая активность ≥ −30 dBFS',speech)
report('Из неё при воспроизведении АТС',speech.filter(f=>f.playing))
report('Активность VAD от −48 до −30 dBFS',measurements.filter(f=>f.voice&&f.level>=-48&&f.level< -30))
report('Тихий фон без активности VAD < −48 dBFS',quiet)
report('Из него при воспроизведении АТС',quiet.filter(f=>f.playing))
const runs:(typeof measurements)[]=[]
for(const f of measurements){
  if(!f.playing)continue
  const last=runs.at(-1)?.at(-1)
  if(!last||f.ms>last.ms+last.size/8+20)runs.push([])
  runs.at(-1)!.push(f)
}
for(const run of runs){
  const last=run.at(-1)!
  report('Вход при речи робота '+(run[0].ms/1000).toFixed(2)+'–'+((last.ms+last.size/8)/1000).toFixed(2)+' с',run)
}
console.log(filter.stats())
if(speech.length)assert.ok(speech.some(f=>f.after>=f.power*retained),'Потеряны все громкие участки речи')
assert.ok(quiet.every(f=>powerDb(f.after/f.size)<-30),'Вместо тихого фона возник громкий сигнал')
