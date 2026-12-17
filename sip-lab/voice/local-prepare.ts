// Optional offline preparation. Only fixed prompts from local-profile.ts can be saved.
import {createHash,randomUUID} from 'node:crypto'
import {writeFileSync,renameSync,rmSync} from 'node:fs'
import {fixedPhrases,hello,introduction} from './local-profile.ts'
import {cachePath,cacheVersion,omniConfigured,OmniVoice} from './omni.ts'

if(!omniConfigured())throw Error('Не найден локальный профиль «Локальный голос» или среда VoiceStudio.')
const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex')
const clips:Record<string,{audio:string,sha256:string}>={}
const stage=cachePath+'.'+randomUUID()
const voice=new OmniVoice(()=>{})
const initial=cacheVersion('mlx')
try{
  await voice.prepare(false)
  const version=cacheVersion(voice.engine)
  for(const [index,text] of fixedPhrases.entries()){
    // The short standalone name is more distinct at 24 steps. This work
    // runs only while building the bank, never on a caller's critical path.
    const data=text===hello?voice.greeting:await voice.render(text,()=>true,text===introduction?24:16)
    clips[hash(text)]={audio:data.toString('base64'),sha256:hash(data)}
    console.log('Локальный голос · '+voice.engine+' · '+(index+1)+'/'+fixedPhrases.length+' · '+(data.length/8000).toFixed(2)+' с')
  }
  if(initial!==cacheVersion('mlx'))throw Error('Профиль изменился во время подготовки')
  writeFileSync(stage,JSON.stringify({version,clips}),{mode:0o600,flag:'wx'})
  renameSync(stage,cachePath)
}finally{
  voice.close()
  rmSync(stage,{force:true})
}
