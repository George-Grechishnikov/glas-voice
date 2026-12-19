import {writeFileSync,renameSync,rmSync} from 'node:fs'
import {OmniVoice,cacheVersion} from './omni.ts'
import {pauseFile,sounds,loadPauses,hash} from './hesitations.ts'

process.umask(0o077)
const temp=new URL(pauseFile.href+'.'+process.pid)
const version=cacheVersion('mlx','omni')
const voice=OmniVoice.forCall(()=>{},'omni')
try{
 await voice.prepare()
 if(voice.engine!=='mlx')throw Error('MLX required')
 const clips=[]
 for(const {text,steps} of sounds){
  const audio=await voice.render(text,()=>true,steps)
  clips.push({text,audio:audio.toString('base64'),sha256:hash(audio)})
 }
 writeFileSync(temp,JSON.stringify({version,clips}),{mode:0o600,flag:'wx'})
 const checked=loadPauses(temp)
 if(checked.length!==sounds.length)throw Error('Pause samples unavailable or too long')
 renameSync(temp,pauseFile)
 console.log('Глас · длина междометий в мс',checked.map(c=>c.audio.length/8))
}finally{voice.close();rmSync(temp,{force:true})}
