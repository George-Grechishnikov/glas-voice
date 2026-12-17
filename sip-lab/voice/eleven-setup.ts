import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { elevenConfig, validateElevenConfig } from './eleven.ts'

const dir=join(import.meta.dirname,'../.runtime')

function save(replace:boolean) {
  const [key,voiceId,tail,...extra]=readFileSync(0,'utf8').split('\n')
  if(!key||!voiceId||tail!==''||extra.length) throw Error()
  const values=validateElevenConfig({key,voiceId})
  if(!lstatSync(dir,{throwIfNoEntry:false}))mkdirSync(dir,{mode:0o700})
  const stat=lstatSync(dir)
  if(!stat.isDirectory()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0) throw Error()
  const items=[
    {name:'elevenlabs.key',value:values.key},
    {name:'elevenlabs.voice',value:values.voiceId}
  ]
  const temp=mkdtempSync(join(dir,'.eleven-'))
  const published:string[]=[]
  const backups:string[]=[]
  try {
    // Validate both destinations and stage both writes before changing either file.
    for(const {name,value} of items) {
      const path=join(dir,name)
      const existing=lstatSync(path,{throwIfNoEntry:false})
      if(existing){
        if(!replace||!existing.isFile()||existing.uid!==stat.uid||existing.nlink!==1)throw Error()
        linkSync(path,join(temp,name+'.old'))
        backups.push(name)
      }
      writeFileSync(join(temp,name),value+'\n',{flag:'wx',mode:0o600})
    }
    for(const {name} of items) {
      const dest=join(dir,name)
      if(backups.includes(name))renameSync(join(temp,name),dest)
      else linkSync(join(temp,name),dest)
      published.push(name)
    }
  }catch{
    for(const name of published) {
      if(backups.includes(name))renameSync(join(temp,name+'.old'),join(dir,name))
      else unlinkSync(join(dir,name))
    }
    throw Error()
  }finally{rmSync(temp,{recursive:true,force:true})}
}

if(import.meta.main) {
  const mode=process.argv[2]
  try{
    if(process.argv.length!==3)throw Error()
    if(mode==='ready'){
      elevenConfig()
    }else{
      if(mode!=='save'&&mode!=='replace')throw Error()
      save(mode==='replace')
      console.log('Ключ и Voice ID сохранены локально. Права файлов 0600. Запросов к API не было.')
      if(Object.hasOwn(process.env,'ELEVENLABS_API_KEY')||Object.hasOwn(process.env,'ELEVENLABS_VOICE_ID'))
        console.log('Переменные окружения ElevenLabs имеют приоритет над сохранёнными файлами.')
    }
  }catch{
    console.error(mode==='ready'
      ? 'Нет доступной пары API-ключа и Voice ID. Сначала выполните пункт 1.'
      : 'Не удалось сохранить настройки. Проверьте формат значений и права на папку .runtime.')
    process.exitCode=1
  }
}
