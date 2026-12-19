import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {describe,questionTopic,predict,predictSubject,type Classifier,type Example,type Profile,type Spoken} from '../server/conversation-patterns.ts'

export function numberedConversations(data:string){
  const text=data.replaceAll('\r','')
  const headers=[...text.matchAll(/^(\d+)\.[ \t]+[^\n]+$/gmu)]
  assert.ok(headers.length,'Нет диалогов')
  return headers.map((header,i)=>{
    const block=text.slice(header.index+header[0].length,headers[i+1]?.index)
    const id=Number(header[1])
    assert.ok(Number.isSafeInteger(id)&&id>0)
    if(i)assert.equal(id,Number(headers[i-1][1])+1,'Нарушена нумерация диалогов')
    const lines:Spoken[]=[]
    for(const line of block.split('\n')){
      const m=/^(Агроцентр|Собеседник): (.+)$/u.exec(line)
      if(!m)continue
      const speaker=m[1]==='Агроцентр'?'assistant':'user'
      assert.equal(speaker,lines.length%2?'user':'assistant')
      lines.push({speaker,text:m[2].trim()})
    }
    assert.ok(lines.length>=3&&lines.length%2===1)
    return {id,lines}
  })
}
export function parseConversations(data:string){
  return numberedConversations(data).map(d=>d.lines)
}
export function examples(lines:Spoken[]){
  const rows:Example[]=[]
  for(let i=1;i<lines.length;i+=2){
    // Strict prefix. The reply is used only to label this training row.
    const {features}=describe(lines.slice(0,i+1),lines[i].text,lines.slice(0,i).findLast(l=>l.speaker==='assistant'&&l.text.includes('?'))?.text??'')
    const target=lines[i+1].text,topic=questionTopic(target)
    const words=target.split(/\s+/u).filter(w=>/[\p{L}\p{N}]/u.test(w)).length
    const check=topic==='check'||/тысяч.*(?:так|за тонну).*\?$/iu.test(target)
    const shape=!target.includes('?')?'respond':check?'check':'ask'
    const linked=/^(?:а|тогда|и|значит|то есть)\s/iu.test(target)
    rows.push({features,shape,words,topic,linked})
  }
  return rows
}
// Multinomial logistic regression. Full-batch cross entropy with L2
// regularization. Fit the vocabulary using only the training fold.
function train(rows:Example[],target:(e:Example)=>string):Classifier{
  const labels=[...new Set(rows.map(target))].sort()
  const keys=['bias',...new Set(rows.flatMap(e=>e.features).sort())]
  const width=labels.length
  const data=rows.map(e=>({indices:[0,...e.features.map(k=>keys.indexOf(k)*width)],y:labels.indexOf(target(e))}))
  const w=new Float64Array(keys.length*width),grad=new Float64Array(w.length),scores=new Float64Array(width)
  for(let epoch=0;epoch<240;epoch++){
    grad.fill(0)
    for(const {indices,y} of data){
      scores.fill(0)
      for(const i of indices)for(let j=0;j<width;j++)scores[j]+=w[i+j]
      let top=-Infinity,total=0
      for(let j=0;j<width;j++)top=Math.max(top,scores[j])
      for(let j=0;j<width;j++)total+=scores[j]=Math.exp(scores[j]-top)
      for(let j=0;j<width;j++)scores[j]=scores[j]/total-Number(y===j)
      for(const i of indices)for(let j=0;j<width;j++)grad[i+j]+=scores[j]
    }
    for(let i=0;i<w.length;i++)w[i]-=.65*(grad[i]+(i<width?0:w[i]*.5))/rows.length
  }
  return {labels,weights:Object.fromEntries(keys.map((k,i)=>[k,
    Array.from(w.slice(i*width,(i+1)*width),v=>Number(v.toFixed(7))||0)]))}
}

export function fit(dialogs:Example[][]):Profile{
  const rows=dialogs.flat(),n=rows.length
  assert.ok(n>0)
  const sorted=rows.map(x=>x.words).sort((a,b)=>a-b)
  const style:Profile['style']={}
  for(const key of new Set(rows.flatMap(r=>[r.shape,r.shape+'/'+r.topic]))){
    const group=rows.filter(r=>r.shape===key||r.shape+'/'+r.topic===key).sort((a,b)=>a.words-b.words)
    style[key]={length:group[Math.floor(group.length/2)].words,
      linked:group.length>=3&&group.filter(r=>r.linked).length>group.length/2}
  }
  return {version:2,dialogs:dialogs.length,replies:n,median:sorted[Math.ceil(n/2)-1],p90:sorted[Math.ceil(n*.9)-1],
    form:train(rows,r=>r.shape),subject:train(rows,r=>r.shape==='ask'?r.topic:r.shape),style}
}

if(import.meta.main){
  const file=process.env.GLAS_DIALOGUES
  assert.ok(file,'Укажите GLAS_DIALOGUES')
  const rows=parseConversations(readFileSync(file,'utf8')).map(examples)
  const profile=fit(rows)
  let applied=0,matched=0,topics=0,agreed=0
  for(const [i,group] of rows.entries()){
    const train=fit(rows.filter((_,index)=>index!==i))
    for(const row of group){
      const p=predict(train,row.features)
      if(p){applied++;if(p.shape===row.shape)matched++}
      const next=predictSubject(train,row.features)
      if(next){topics++;if(row.shape==='ask'&&row.topic===next.topic)agreed++}
    }
  }
  console.log({dialogs:rows.length,replies:profile.replies,median:profile.median,p90:profile.p90,
    heldOut:{applied,matched,abstained:profile.replies-applied},nextSubject:{topics,agreed}})
  if(process.argv.includes('--write')){
    const artifact=JSON.stringify(profile)
    assert.ok(!/[а-яё]/iu.test(artifact))
    writeFileSync(new URL('../server/procurement-style.json',import.meta.url),artifact+'\n')
  }
}
