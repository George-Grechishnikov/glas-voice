import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import test from 'node:test'
import {Stereo} from '../../sip-lab/voice/stereo.ts'
import {Transcript} from '../../sip-lab/voice/transcript.ts'
import {PhoneInput} from '../../sip-lab/voice/input.ts'
import {pcma} from '../../sip-lab/voice/pcma.ts'
import {campaignProfile} from '../../sip-lab/voice/profiles.ts'
import {agro} from '../server/domain.ts'
import {recover} from '../server/transcript.ts'
import type {TranscriptState} from '../shared.ts'

const path=resolve(import.meta.dirname,'../.runtime/fixtures/source.mp3')
test('Профиль микрофона и перебиваний для PCMA',()=>{
  const {audio}=campaignProfile('omni',agro().instructions).session
  assert.ok('noise_reduction' in audio.input&&audio.input.noise_reduction?.type==='near_field')
  const vad=audio.input.turn_detection
  assert.ok('interrupt_response' in vad&&vad.interrupt_response&&vad.create_response)
  assert.ok(vad.threshold>0.5&&vad.threshold<1)
})

test('Фильтр PCMA сохраняет временную шкалу и исходное аудио при разной разбивке на пакеты',t=>{
  if(!existsSync(path)||spawnSync('ffmpeg',['-version']).status!==0)return t.skip('Требуются FFmpeg и аудио встречи')
  const audio=execFileSync('ffmpeg',['-v','error','-i',path,'-t','27','-ar','8000','-ac','1','-f','alaw','pipe:1'])
  const original=Buffer.from(audio)
  function replay(size:number){
    const filter=new PhoneInput()
    const chunks:Buffer[]=[]
    for(let i=0;i<audio.length;i+=size)chunks.push(filter.push(audio.subarray(i,i+size),false))
    chunks.push(filter.finish())
    assert.equal(filter.finish().length,0)
    const filtered=Buffer.concat(chunks)
    assert.equal(filtered.length,original.length)
    assert.ok(audio.equals(original))
    assert.equal(filter.stats().inputFilter,'webrtc')
    assert.ok(filter.stats().inputOnsets>0)
    assert.ok(filtered.every((byte,i)=>byte===0xd5||
      Math.sign(pcma[byte])===Math.sign(pcma[original[i]])&&Math.abs(pcma[byte])<=Math.abs(pcma[original[i]])))
    return filtered
  }
  const baseline=replay(160)
  for(const size of [83,643,4096])assert.ok(baseline.equals(replay(size)))
})

test('Речь с записи встречи без текста · сохранение WAV, поиск пропусков и локальная сверка',async t=>{
  if(!existsSync(path)||spawnSync('ffmpeg',['-version']).status!==0)return t.skip('Требуются FFmpeg и исходное аудио встречи')
  const dir=mkdtempSync(join(tmpdir(),'glas-audio-'))
  const stereo=new Stereo()
  try{
    const audio=execFileSync('ffmpeg',['-v','error','-i',path,'-t','27','-ar','8000','-ac','1','-f','alaw','pipe:1'])
    const file=join(dir,'speech.wav')
    const transcript=new Transcript(stereo,()=>assert.fail('Без ASR готовых строк быть не должно'))
    for(let i=0;i<audio.length;i+=160){
      const frame=audio.subarray(i,i+160)
      const ms=(i+frame.length)/8
      stereo.append(0,frame,ms)
      if(ms===2000){
        assert.ok(await stereo.checkpoint(file,ms))
        assert.equal(readFileSync(file).readUInt32LE(40),ms*8*4)
      }
    }
    assert.ok(await stereo.finishFile(file,audio.length/8))
    const wav=readFileSync(file)
    assert.equal(wav.readUInt32LE(40),audio.length*4)
    assert.equal(wav.readUInt16LE(22),2)
    assert.equal(wav.readUInt32LE(24),8000)
    const raw=execFileSync('ffmpeg',['-v','error','-f','alaw','-ar','8000','-ac','1','-i','pipe:0','-f','s16le','pipe:1'],{input:audio})
    for(let i=0;i<audio.length;i++){
      assert.equal(wav.readInt16LE(44+4*i),raw.readInt16LE(2*i))
      assert.equal(wav.readInt16LE(46+4*i),0)
    }
    const metrics=transcript.finish(false)
    assert.equal(metrics.transcriptDetectorFailed,false)
    assert.equal(metrics.transcriptComplete,false)
    const state:TranscriptState={gaps:metrics.transcriptGaps,complete:metrics.transcriptComplete}
    assert.ok(state.gaps.length>0&&state.gaps.every(g=>g.speaker==='user'&&g.ms<g.endMs&&g.endMs<=audio.length/8))
    await recover({transcriptState:state,recording:true},file,new AbortController().signal)
    assert.ok(!state.complete&&!state.gaps.some(g=>g.reviewed))
    assert.equal(transcript.lines.length,0)
    if(state.local==='unavailable')return t.diagnostic('Для проверки предложений установите локальную модель')
    assert.equal(state.local,'processed')
    const n=state.gaps.filter(g=>g.proposal).length
    assert.ok(n>0)
    t.diagnostic('Найдено интервалов речи — '+state.gaps.length+', черновиков — '+n+', подтверждено автоматически — 0.')
  }finally{stereo.clear();rmSync(dir,{recursive:true,force:true})}
})
