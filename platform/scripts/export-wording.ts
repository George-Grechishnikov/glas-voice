import {mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pool,runtime} from '../server/store.ts'
import type {Wording} from '../server/training.ts'

// Stable partition by hashed call id, even when more calls are reviewed.
// Write user-edited pairs only. No raw transcripts or model prompts.
export function partition(group:string){
 if(!/^[a-f0-9]{64}$/.test(group))throw Error('Повреждён идентификатор группы')
 const value=parseInt(group.slice(0,8),16)/2**32
 return value<.7?'train':value<.85?'valid':'test'
}
const normalize=(s:string)=>s.toLowerCase().replaceAll('ё','е').replace(/[^\p{L}\p{N}]+/gu,' ').trim()
export function splitExamples(examples:Wording[]){
 const parts:{train:string[],valid:string[],test:string[]}={train:[],valid:[],test:[]}
 const seen=new Map<string,string>()
 let duplicates=0
 for(const x of examples){
  if(x.reviewed!==true)throw Error('Попался непроверенный пример')
  const key=normalize(x.context),answer=normalize(x.answer)
  if(!key||!answer)throw Error('Найдена пустая реплика')
  if(seen.has(key)){
   if(seen.get(key)!==answer)throw Error('Разные ответы на один контекст. Сверьте примеры в журнале.')
   duplicates++
   continue
  }
  seen.set(key,answer)
  const messages=[{role:'user',content:x.context},{role:'assistant',content:x.answer}]
  parts[partition(x.group)].push(JSON.stringify({messages}))
 }
 return {parts,duplicates}
}

if(import.meta.main){
 process.umask(0o077)
 try{
  const args=process.argv.slice(2)
  const {rows}=await pool.query("select campaign,version,doc->'wordings' as examples from local_training where jsonb_array_length(coalesce(doc->'wordings','[]'::jsonb))>0")
  const sources=rows.filter(r=>!args.includes('--write')||r.campaign===args[0]&&String(r.version)===args[1])
  if(!sources.length)console.log('Нет проверенных вариантов ответа для выгрузки.')
  for(const s of sources){
   const {parts,duplicates}=splitExamples(s.examples)
   console.log({campaign:s.campaign,version:s.version,duplicates,train:parts.train.length,valid:parts.valid.length,test:parts.test.length})
   if(args.includes('--write')){
    if(Object.values(parts).some(lines=>!lines.length))throw Error('Для независимой проверки заполните все три группы разными звонками.')
    const path=mkdtempSync(join(runtime,'wording-'))
    for(const [name,lines] of Object.entries(parts))writeFileSync(join(path,name+'.jsonl'),lines.join('\n')+'\n',{flag:'wx',mode:0o600})
    console.log(path)
   }
  }
 }finally{await pool.end()}
}
