// Optional offline preparation. Only fixed prompts from local-profile.ts can be saved.
import {createHash,randomUUID} from 'node:crypto'
import {lstatSync,writeFileSync,renameSync,rmSync} from 'node:fs'
import {parseArgs} from 'node:util'
import {clarificationQuestions,fixedPhrasesFor,helloFor,introductionFor,voiceLabels} from './local-profile.ts'
import {cachePathFor,cacheVersion,omniConfigured,OmniVoice,readPhraseBank,trimLead} from './omni.ts'
import {hasSound} from './pcma.ts'

function promptOnset(data:Buffer){
  const clip=trimLead(data)
  for(let i=0;i<Math.min(clip.length,1600);i+=80)if(hasSound(clip.subarray(i,i+80)))return true
  return false
}

const {values:{voice:profile}}=parseArgs({options:{voice:{type:'string',default:'omni'}}})
if(profile!=='omni'&&profile!=='eva')throw Error('Выберите --voice omni или --voice eva.')
const label=voiceLabels[profile]
if(!omniConfigured(profile))throw Error('Не найден локальный профиль «'+label+'» или среда VoiceStudio.')
const fixedPhrases=fixedPhrasesFor(profile)
const hello=helloFor(profile),introduction=introductionFor(profile)
const cachePath=cachePathFor(profile)
const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex')
const clips:Record<string,{audio:string,sha256:string}>={}
const stage=cachePath+'.'+randomUUID()
const previous=lstatSync(cachePath,{throwIfNoEntry:false})
if(previous&&(!previous.isFile()||previous.nlink!==1||previous.uid!==process.getuid?.()||previous.mode&0o077))
  throw Error('Проверьте права на локальный банк фраз.')
const initial=cacheVersion('mlx',profile)
const voice=new OmniVoice(()=>{},'original',profile)
try{
  await voice.prepare(false)
  const version=cacheVersion(voice.engine,profile)
  const existing=readPhraseBank(voice.engine,cachePath,profile)
  // Only retry the optional clarification clips. Never cut into a syllable,
  // replace a previously verified greeting or generate extra takes in a call.
  for(const text of clarificationQuestions){
    const clip=existing.get(text)
    if(clip&&!promptOnset(clip))existing.delete(text)
  }
  let generated=0
  for(const text of fixedPhrases){
    // Reuse only verified original bytes, without reapplying trim or tempo.
    let data=existing.get(text)
    if(!data){
      // Eva uses the 24-step audition preset. Preserve Глас's original pacing.
      const steps=profile==='eva'||text===introduction?24:16
      data=text===hello?voice.greeting:await voice.render(text,()=>true,steps)
      if(clarificationQuestions.includes(text)){
        for(const n of [24,8]){
          if(promptOnset(data))break
          data=await voice.render(text,()=>true,n)
        }
        if(!promptOnset(data))throw Error('Длинная тишина в начале уточнения. Банк не изменён.')
      }
      generated++
      console.log(label+' · '+voice.engine+' · '+generated+'/'+(fixedPhrases.length-existing.size)+' · '+(data.length/8000).toFixed(2)+' с')
    }
    clips[hash(text)]={audio:data.toString('base64'),sha256:hash(data)}
  }
  if(generated){
    writeFileSync(stage,JSON.stringify({version,clips}),{mode:0o600,flag:'wx',flush:true})
    const checked=readPhraseBank(voice.engine,stage,profile)
    if(checked.size!==fixedPhrases.length||[...existing].some(([text,data])=>!checked.get(text)?.equals(data)))
      throw Error('Банк фраз не прошёл проверку. Предыдущий файл сохранён.')
    if(initial!==cacheVersion('mlx',profile))throw Error('Профиль изменился во время подготовки')
    const current=lstatSync(cachePath,{throwIfNoEntry:false})
    if(previous?.ino!==current?.ino||previous?.ctimeMs!==current?.ctimeMs)
      throw Error('Локальный банк уже изменён другим процессом.')
    renameSync(stage,cachePath)
  }
  console.log(label+' · сохранено прежних озвучек '+existing.size+' · добавлено '+generated)
}finally{
  voice.close()
  rmSync(stage,{force:true})
}
