import {predict,predictSubject,type Classifier,type Profile} from './conversation-patterns.ts'

// Updates are anchored to the shipped weights. There is no transcript,
// monetary value, free-form instruction or generated response in a sample.
export type Signal={move:string,features:string[]}
export type Sample=Signal&{group:string,label:string}
export type Adapter={form:Classifier,subject:Classifier,contexts:Signal[]}

export const formFor=(label:string)=>label==='respond'||label==='check'?label:'ask'
function refine(base:Classifier,samples:Sample[],target:(x:Sample)=>string):Classifier{
 const {labels}=base
 const weights=structuredClone(base.weights)
 const keys=[...new Set(samples.flatMap(s=>s.features))]
 for(const k of keys)weights[k]??=labels.map(()=>0)
 const rows=samples.map(s=>({keys:s.features,y:labels.indexOf(target(s))}))
 if(rows.some(r=>r.y<0))throw Error('Unknown action')
 // Full-batch softmax, frozen intercept, quadratic penalty on the change.
 const scale=1/Math.max(1,...rows.map(r=>r.keys.length))
 const rate=scale*1.6/rows.length
 const grad=Object.fromEntries(keys.map(k=>[k,labels.map(()=>0)]))
 for(let i=0;i<70;i++){
  for(const k of keys)for(let j=0;j<labels.length;j++)grad[k][j]=.18*(weights[k][j]-(base.weights[k]?.[j]??0))
  for(const row of rows){
   const scores=weights.bias.slice()
   for(const k of row.keys)for(let j=0;j<labels.length;j++)scores[j]+=weights[k][j]
   const max=Math.max(...scores)
   let sum=0
   for(let j=0;j<labels.length;j++)sum+=scores[j]=Math.exp(scores[j]-max)
   for(const k of row.keys)for(let j=0;j<labels.length;j++)grad[k][j]+=scores[j]/sum-Number(j===row.y)
  }
  for(const k of keys)for(let j=0;j<labels.length;j++)weights[k][j]-=rate*grad[k][j]
 }
 return {labels,weights}
}

export function adapt(base:Profile,rows:Sample[]):Adapter{
 if(!rows.length)throw Error('No approved samples')
 return {form:refine(base.form,rows,r=>formFor(r.label)),
  subject:refine(base.subject,rows.filter(r=>r.label!=='ask'),r=>r.label),
  contexts:rows.map(({features,move})=>({features,move}))}
}

// Restrict changed coefficients to similar, open-ended turns. The previous
// question and action must match. Never force a model into protected turns.
export function adaptedFor(base:Profile,adapter:Adapter){
 const model={...base,form:adapter.form,subject:adapter.subject}
 return (features:string[],move:string)=>{
  if(!['continue','listen','resume','confirmed'].includes(move)||features.length<2)return
  const set=new Set(features)
  for(const c of adapter.contexts){
   if(c.move!==move||features[0]!==c.features[0])continue
   const shared=c.features.filter(f=>set.has(f)).length
   if(shared>=2&&shared/(set.size+c.features.length-shared)>=.55)return model
  }
 }
}

// No turns of a validation call are seen when fitting its fold. Evaluate
// the two actual signals, including abstentions. This does not score speech.
export function validateAdapter(base:Profile,rows:Sample[]){
 const groups=[...new Set(rows.map(r=>r.group))].sort()
 const folds=Math.min(groups.length,5)
 if(folds<2)throw Error('Need independent calls')
 const split=new Map(groups.map((g,i)=>[g,i%folds]))
 let before=0,after=0,items=0,matched=0
 function score(model:Profile,row:Sample){
  const form=predict(model,row.features)?.shape
  if(form!==formFor(row.label))return 0
  return Number(form!=='ask'||row.label==='ask'||predictSubject(model,row.features)?.topic===row.label)
 }
 for(let i=0;i<folds;i++){
  const train=rows.filter(r=>split.get(r.group)!==i)
  const choose=adaptedFor(base,adapt(base,train))
  for(const r of rows)if(split.get(r.group)===i){
   const selected=choose(r.features,r.move)
   if(selected)matched++
   before+=score(base,r)
   after+=score(selected??base,r)
   items++
  }
 }
 return {before,after,items,matched,folds}
}
