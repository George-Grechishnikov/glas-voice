import type {Campaign,Config} from '../shared.ts'

// Background ticks share an in-flight read. After a write the caller needs
// a newer snapshot, and an older reply must never roll that write back.
export function snapshotReader<T>(
  load:(signal:AbortSignal)=>Promise<T>,
  apply:(data:T)=>void,
  report:(error:unknown)=>void
){
  let pending:AbortController|undefined
  function cancel(){
    pending?.abort()
    pending=undefined
  }
  async function refresh(){
    cancel()
    const task=new AbortController()
    pending=task
    try{
      const data=await load(task.signal)
      if(pending===task)apply(data)
    }catch(error){
      if(pending===task)report(error)
    }finally{
      if(pending===task)pending=undefined
    }
  }
  return {refresh,cancel,poll:()=>{if(!pending)void refresh()}}
}

export function latestCampaign(current:Campaign|undefined,saved:Campaign|null,id:string){
  if(saved?.id===id&&(!current||saved.updated>current.updated))return saved
  return current
}

type Approval=Pick<Campaign,'id'|'version'>
export function appliesTo(approval:Approval|undefined,campaign:Campaign){
  return approval?.id===campaign.id&&approval.version===campaign.version
}

// Reverting a field while saving is itself an edit relative to the submitted
// version. Keep it until the server confirms the exact submitted object.
export function updateDraft(current:Config|null,patch:Partial<Config>,draft:Config,saving:boolean){
  const next={...(current??draft),...patch}
  if(saving)return next
  const unchanged=(Object.keys(next) as (keyof Config)[]).every(key=>
    next[key]===draft[key]||JSON.stringify(next[key])===JSON.stringify(draft[key]))
  return unchanged?null:next
}
