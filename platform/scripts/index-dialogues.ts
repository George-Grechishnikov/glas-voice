import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {examples,parseConversations} from './learn-conversation.ts'
import {situationsFile} from '../server/situations.ts'
import {baseProfile} from '../server/live-conversation.ts'
import {libraryFile,questionRow} from '../server/dialogue-library.ts'

const path=process.env.GLAS_DIALOGUES
assert.ok(path,'Укажите GLAS_DIALOGUES')
const dialogs=parseConversations(readFileSync(path,'utf8'))
const rows=dialogs.flatMap(lines=>examples(lines).flatMap((data,i)=>{
  const row=questionRow(data,lines[2*i+2].text)
  return row?[row]:[]
}))
assert.ok(rows.length)
console.log({dialogs:dialogs.length,contexts:rows.length,questions:new Set(rows.map(r=>r.question)).size,
  topics:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.topic)).map(([k,v])=>[k,v!.length]))})
if(process.argv.includes('--write')){
  const tmp=new URL(libraryFile.href+'.'+process.pid+'.tmp')
  mkdirSync(new URL('.',libraryFile),{recursive:true,mode:0o700})
  writeFileSync(tmp,JSON.stringify(rows)+'\n',{mode:0o600,flag:'wx'})
  renameSync(tmp,libraryFile)
}

if(process.argv.includes('--situations')){
  const groups=dialogs.map(examples)
  assert.equal(groups.length,baseProfile.dialogs)
  assert.equal(groups.flat().length,baseProfile.replies)
  const serialized=JSON.stringify(groups)
  assert.ok(!/[а-яё]/iu.test(serialized))
  const tmp=new URL(situationsFile.href+'.'+process.pid+'.tmp')
  mkdirSync(new URL('.',situationsFile),{recursive:true,mode:0o700})
  writeFileSync(tmp,serialized+'\n',{mode:0o600,flag:'wx'})
  renameSync(tmp,situationsFile)
}
