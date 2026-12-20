import {useState} from 'react'
import {Headphones,Undo2} from 'lucide-react'
import {voiceName,type CampaignVoice} from '../shared.ts'
import {api,err,Spin} from './ui.tsx'

type Wording={context:string,answer:string}
type Turn={index:number,ms:number,user:string,assistant:string,label?:string,allowed:string[],example?:Wording}
type TrainingState={available:false,reason?:string}|{
 available:true,revision:string,choices:{id:string,title:string}[],turns:Turn[],
 count:number,calls:number,canTrain:boolean,canUndo:boolean,version:number,activeCount:number,reason?:string
 score?:{before:number,after:number,items:number,matched:number}
 examples:number,others:{id:string,started:string,count:number,ms:number}[]
}
type Change={action:'label',index:number,label:string|null}|{action:'train'|'undo'}
 |{action:'wording',index:number,example:(Wording&{reviewed:true})|null}
type Props={callId:string,voice:CampaignVoice,seek:(ms:number)=>void,stamp:(ms:number)=>string,go:(id:string,ms:number)=>void,openTraining:boolean}

export function Training({callId,voice,seek,stamp,go,openTraining}:Props){
 const [data,setData]=useState<TrainingState>()
 const [index,select]=useState<number>()
 const [label,choose]=useState('')
 const [draft,edit]=useState<Wording>()
 const [reviewed,confirm]=useState(false)
 const [busy,working]=useState(false)
 const [error,warn]=useState('')
 const [note,notify]=useState('')
 const turn=data?.available?data.turns.find(t=>t.index===index):undefined
 const changed=!!draft||!!turn&&label!==(turn.label??'')
 function pick(t?:Turn){
  select(t?.index);choose(t?.label??'');notify('');edit(undefined);confirm(false)
 }
 async function update(change?:Change){
  if(busy||change&&!data?.available)return
  working(true);warn('');notify('')
  try{
   const next=await api<TrainingState>('calls/'+callId+'/training',change&&data?.available?{...change,revision:data.revision}:undefined)
   setData(next)
   if(!next.available){pick();return}
   pick(next.turns.find(t=>t.index===index)??next.turns.find(t=>!t.label)??next.turns[0])
   if(change)notify(change.action==='wording'?(change.example?'Пример сохранён в CRM отдельно от модели.':'Пример удалён из набора.'):
    change.action==='label'?(change.label?'Разметка сохранена.':'Разметка снята.'):
    change.action==='undo'?'Возвращена предыдущая версия.':'Модель выбора следующего шага обновлена локально.')
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <details className="jr-alternate" open={openTraining||undefined} onToggle={e=>{if(e.currentTarget.open&&!changed)void update()}}>
  <summary>Обучение · {voiceName(voice)}</summary>
  <div className="stack" aria-busy={busy}>
   {busy&&<span role="status"><Spin/> Обновляем…</span>}
   {error&&<div role="alert" className="jr-line"><p className="jr-problem">{error}</p>
    <button type="button" className="btn small" disabled={busy} onClick={()=>update()}>Загрузить заново</button></div>}
   {data&&!data.available&&<p className="jr-explain">{data.reason||'Для этого разговора обучение недоступно.'}</p>}
   {data?.available&&<>
    <p className="jr-explain">Сверьте слова с записью и выберите следующий шаг. Локальная модель учится на ваших оценках. Реплики во время звонка формулирует выбранная модель диалога.</p>
    {!!data.others.length&&<label className="field"><span>Другие звонки для разметки</span>
     <select disabled={busy||changed} value="" onChange={e=>{
      const selected=data.others.find(v=>v.id===e.target.value)
      if(selected)go(selected.id,selected.ms)
     }}>
      <option value="" disabled>Перейти к разговору…</option>
      {data.others.map(v=><option key={v.id} value={v.id}>{new Date(v.started).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'})} · фрагментов — {v.count}</option>)}
     </select>
    </label>}
    {turn&&<>
     <label className="field"><span>Момент разговора</span>
      <select value={turn.index} disabled={busy||changed} onChange={e=>pick(data.turns.find(t=>t.index===Number(e.target.value)))}>
       {data.turns.map(t=><option key={t.index} value={t.index}>{t.label?'✓ ':''}{stamp(t.ms)} · {t.user.slice(0,55)}{t.user.length>55?'…':''}</option>)}
      </select>
     </label>
     <button type="button" className="jr-utterance" onClick={()=>seek(turn.ms)} title="Прослушать этот фрагмент">
      <span className="jr-offset"><Headphones size={15}/><br/>{stamp(turn.ms)}</span>
      <span><b>Собеседник</b>{turn.user}<br/><br/><b>{voiceName(voice)}</b>{turn.assistant}</span>
     </button>
     {!draft&&<><label className="field"><span>Какой шаг здесь уместен?</span>
      <select value={label} disabled={busy} onChange={e=>{choose(e.target.value);notify('')}}>
       <option value="" disabled>Выберите действие</option>
       {data.choices.filter(c=>turn.allowed.includes(c.id)).map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
      </select>
     </label>
     {turn.label&&data.version>0&&<p className="jr-explain">Снятие или замена оценки вернёт базовую модель до следующего обучения.</p>}
     <div className="jr-line">
      <button type="button" className="btn small primary" disabled={busy||!changed||!label}
       onClick={()=>update({action:'label',index:turn.index,label})}>Сохранить выбор</button>
      {changed?<button type="button" className="btn small" disabled={busy} onClick={()=>pick(turn)}>Отмена</button>:
       turn.label&&<button type="button" className="btn small" disabled={busy}
       onClick={()=>update({action:'label',index:turn.index,label:null})}>Снять разметку</button>}
     </div>
     <button className="btn small" type="button" disabled={busy||changed} onClick={()=>{
      edit(turn.example??{context:'',answer:''});notify('');warn('')
     }}>{turn.example?'Открыть свой вариант':'Как лучше сказать?'} · Примеров — {data.examples}</button></>}
     {draft&&<div className="stack">
      <p className="jr-explain">Сохраните пример для будущего обучения речи. Он останется в CRM отдельно от оценок. В действующие звонки текст не попадёт.</p>
      <label className="field">Ситуация и слова собеседника без личных данных
       <textarea value={draft.context} rows={3} maxLength={480} disabled={busy} onChange={e=>{edit({...draft,context:e.target.value});confirm(false)}}/></label>
      <label className="field">Как бы вы ответили на месте ИИ-менеджера?
       <textarea value={draft.answer} rows={3} maxLength={480} disabled={busy} onChange={e=>{edit({...draft,answer:e.target.value});confirm(false)}}/></label>
      <label className="check"><input type="checkbox" checked={reviewed} disabled={busy} onChange={e=>confirm(e.target.checked)}/>Сверил с записью, убрал имена, контакты, адреса и данные хозяйства. Можно использовать для локального обучения.</label>
      <div className="jr-verify">
       <button className="btn small primary" type="button" disabled={busy||!reviewed||draft.answer.trim().length<2||draft.context.trim().length<2}
        onClick={()=>update({action:'wording',index:turn.index,example:{...draft,reviewed:true}})}>Сохранить пример</button>
       <button className="btn small" type="button" disabled={busy} onClick={()=>{pick(turn);warn('')}}>Отмена</button>
       {turn.example&&<button className="btn small" type="button" disabled={busy} onClick={()=>update({action:'wording',index:turn.index,example:null})}>Удалить пример</button>}
      </div>
     </div>}
    </>}
    <div className="jr-readings">
     <h4>Локальная модель · {data.version?'версия '+data.version:'базовая версия'}</h4>
     <p className="jr-explain">Размечено реплик — {data.count} · Звонков — {data.calls} · В текущей модели — {data.activeCount}</p>
     {data.reason&&<p className="jr-explain">{data.reason}</p>}
     {data.score&&<p className="jr-explain">Совпадения с оценками на отложенных звонках — {data.score.after} из {data.score.items}, базовая модель — {data.score.before}. Похожих ситуаций для проверки — {data.score.matched}. Качество самой речи оценивается отдельно.</p>}
     <div className="jr-verify">
      <button type="button" className="btn small" disabled={busy||changed||!data.canTrain} onClick={()=>update({action:'train'})}>Обучить локально</button>
      {data.canUndo&&<button type="button" className="btn small" disabled={busy||changed} onClick={()=>update({action:'undo'})}><Undo2 size={14}/>Вернуть предыдущую версию</button>}
     </div>
    </div>
   </>}
   {note&&<p className="jr-explain" role="status">{note}</p>}
  </div>
 </details>
}
