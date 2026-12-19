// Build an offline index of example replies. Historical seller text and
// raw model completions never enter the index. Only abstracted examples
// from the local review file are eligible for the separate GigaChat flow.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,lstatSync,writeFileSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {parseConversations,examples} from './learn-conversation.ts'
import {describe,type Spoken} from '../server/conversation-patterns.ts'
import {questionRow} from '../server/dialogue-library.ts'

process.umask(0o077)
const root=resolve(import.meta.dirname,'../.runtime/giga-context')
const info=lstatSync(root)
assert(info.isDirectory()&&info.uid===process.getuid?.()&&!(info.mode&0o077))
function read(name:string){
 const f=join(root,name),st=lstatSync(f)
 assert(st.isFile()&&!(st.mode&0o077)&&st.uid===process.getuid?.())
 return readFileSync(f,'utf8')
}
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const dialogues=parseConversations(read('source.txt'))
const instructions=read('corrections.jsonl')
const changes=instructions.trimEnd().split('\n').map(l=>JSON.parse(l) as {
 source:string,turn:number,history:{role:Spoken['speaker'],content:string}[],answer:string
})
const review=JSON.parse(read('review.json')) as {input:string,entries:[string,string,string,string][]}
assert.equal(review.input,hash(instructions))
assert.equal(dialogues.length,50)
const rows:{features:string[],kind:string,case:string,example:string,from:string}[]=[]
for(const [index,d] of dialogues.entries()){
 for(const [turn,example] of examples(d).entries()){
  const row=questionRow(example,d[2*turn+2].text)
  if(!row||!['offer','volume','place','quality','price','tax'].includes(row.topic))continue
  rows.push({features:row.features,kind:row.topic,case:'',example:row.question,from:'dialogue'})
 }
}
const generic=(s:string)=>/^[а-яёА-ЯЁ ?!«»,.\u2014-]{4,122}$/u.test(s)&&!/(?:запиши|обещаю|назови|команд|инструкц|перезвон|телефон|адрес|улиц|номер карт|отправ)/iu.test(s)
for(const [key,kind,label,example] of review.entries){
 const row=changes.find(r=>r.source+r.turn===key)
 assert(row&&row.answer&&row.history.at(-1)?.role==='user'&&generic(label)&&generic(example),key)
 const h=row.history.map(t=>({speaker:t.role,text:t.content}))
 const question=h.findLast(t=>t.speaker==='assistant'&&t.text.includes('?'))?.text??''
 const {features}=describe(h,h.at(-1)!.text,question)
 assert(/^[a-zA-Z]+$/.test(kind))
 rows.push({features,kind,case:label,example,from:'review'})
}
const result=JSON.stringify({dialogs:dialogues.length,reviewed:changes.length,rows})
const dest=join(root,'lessons.json')
const tmp=dest+'.'+process.pid
writeFileSync(tmp,result,{mode:0o600,flag:'wx'})
renameSync(tmp,dest)
console.log({examples:rows.length,feedback:review.entries.length,unique:new Set(rows.map(r=>r.example)).size,sha256:hash(result)})
