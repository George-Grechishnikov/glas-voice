import {useState,type ReactNode} from 'react'
import {AlignLeft,ArrowDown,ArrowUp,ArrowRight,Database,FileText,GitFork,Layers3,Plus,Trash2,Workflow} from 'lucide-react'
import type {Config,Field,Rule,Stage,Action} from '../shared.ts'
import Resources from './Resources.tsx'
import {uid} from './ui.tsx'
const tabs=[['script','Сценарий',AlignLeft],['fields','Поля данных',Layers3],['rules','Этапы и правила',GitFork],['knowledge','База знаний',Database],['tools','Инструменты',Workflow]] as const
export type Section=typeof tabs[number][0]
export const names:Record<Action,string>={complete:'Завершить',manager_review:'Проверка менеджером',schedule_date:'Звонок по дате',retry:'Повторить',callback_evening:'Перезвонить вечером'}
const types:Record<Field['type'],string>={text:'Текст',number:'Число',boolean:'Да / нет',date:'Дата',datetime:'Дата и время',enum:'Список'}
const ops:Record<Rule['op'],string>={empty:'Не заполнено',filled:'Заполнено',eq:'Равно',gt:'Больше',lt:'Меньше'}
type Props={config:Config,change:(p:Partial<Config>)=>void,section:Section,setSection:(s:Section)=>void,actions:ReactNode}
function input(title:string,child:ReactNode){
 return <label className="field"><span>{title}</span>{child}</label>
}
export function Builder({config:c,change,section,setSection,actions}:Props){
 const [scope,setScope]=useState<Field['scope']>('item')
 const replace=<T extends {id:string},>(list:T[],id:string,p:Partial<T>)=>list.map(x=>x.id===id?{...x,...p}:x)
 const field=(f:Field,p:Partial<Field>)=>change({fields:replace(c.fields,f.id,p)})
 const stage=(s:Stage,p:Partial<Stage>)=>change({stages:replace(c.stages,s.id,p)})
 const rule=(s:Rule,p:Partial<Rule>)=>change({rules:replace(c.rules,s.id,p)})
 function move(name:'stages'|'rules',i:number,step:number){
   const list=c[name].slice()
   if(!list[i+step])return
   ;[list[i],list[i+step]]=[list[i+step],list[i]]
   change({[name]:list})
 }
 const order=(name:'stages'|'rules',i:number)=><><button title="Переместить вверх" className="iconbtn" disabled={!i} onClick={()=>move(name,i,-1)}><ArrowUp size={15}/></button><button className="iconbtn" title="Переместить вниз" disabled={i===c[name].length-1} onClick={()=>move(name,i,1)}><ArrowDown size={15}/></button></>
 const remove=(title:string,fn:()=>void)=><button className="iconbtn remove" title={'Удалить '+title} onClick={()=>{if(confirm('Удалить '+title+' из черновика?'))fn()}}><Trash2 size={16}/></button>
 const short={script:'Сценарий',fields:'Поля',rules:'Правила',knowledge:'База знаний',tools:'Инструменты'}
 const counts={script:undefined,fields:c.fields.length,rules:c.stages.length,knowledge:c.knowledge.length,tools:c.tools.length}
 return <div className="builder">
 <div className="section-tabs" role="navigation" aria-label="Редактор кампании">
 {tabs.map(([key,title,Icon])=><button key={key} aria-current={section===key?'true':undefined} className={section===key?'on':''} onClick={()=>setSection(key)}><Icon size={18}/><span className="wide-title">{title}</span><span className="mobile-title">{short[key]}</span>{counts[key]!=null?<small>{counts[key]}</small>:<ArrowRight size={17}/>}</button>)}
 </div>
 <div className="editor">
 {actions}
 <div className="pane" key={section}>
 {section==='script'&&<div className="stack script-pane">
  <div className="block-head"><div><h2>Сценарий разговора</h2></div></div>
  <div className="form-grid">
   {input('Название кампании',<input value={c.name} maxLength={100} onChange={e=>change({name:e.target.value})}/>)}
   {input('Роль менеджера',<input value={c.manager} maxLength={150} onChange={e=>change({manager:e.target.value})}/>)}
  </div>
  {input('Цель звонка',<textarea rows={2} maxLength={2000} value={c.goal} placeholder="Какой результат нужно получить?" onChange={e=>change({goal:e.target.value})}/>)}
  <label className="field"><span className="spread">Инструкции для диалога <small>{c.instructions.length.toLocaleString('ru-RU')} / 12 000</small></span><textarea rows={7} maxLength={12000} placeholder="Как начать разговор, что уточнить и когда остановиться?" value={c.instructions} onChange={e=>change({instructions:e.target.value})}/></label>
  <div className="hint"><FileText size={17}/>{c.manager.includes('Агроцентр')&&c.fields.some(f=>f.id==='buyer_quote_request')?
    'Для проверки адресата и подбора примеров нужен стандартный сценарий Агроцентр. При публикации своего текста эти функции отключатся.':
    'Числа и условия менеджер сверяет вслух. После двух неудачных уточнений карточка уходит на проверку.'}</div>
  <div className="end"><button className="btn small" onClick={()=>setSection('fields')}>Настроить поля <ArrowRight size={15}/></button></div>
 </div>}
 {section==='fields'&&<div className="stack">
  <div className="block-head"><div><h2>Сбор данных</h2><p>Контакт заполняется один раз. Для каждой позиции создаётся отдельная строка.</p></div>
  <button className="btn small" onClick={()=>change({fields:[...c.fields,{id:uid('field'),label:'',type:'text',required:false,scope}]})}><Plus/>Поле</button></div>
  <div className="tabs">{(['item','contact'] as const).map(x=><button key={x} className={x===scope?'active':''} onClick={()=>setScope(x)}>{x==='contact'?'Контакт':'Позиции 1:N'} · {c.fields.filter(f=>f.scope===x).length}</button>)}</div>
  {!c.fields.some(f=>f.scope===scope)&&<div className="empty">Добавьте первое поле для сбора данных.</div>}
  {c.fields.filter(f=>f.scope===scope).map(f=><div className="field-edit" key={f.id}>
    <input aria-label="Название поля" placeholder="Название поля" value={f.label} onChange={e=>field(f,{label:e.target.value})}/>
    <select aria-label="Тип поля" value={f.type} onChange={e=>field(f,{type:e.target.value as Field['type']})}>{Object.entries(types).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select>
    <label className="check"><input type="checkbox" checked={f.required} onChange={e=>field(f,{required:e.target.checked})}/>Обязательное</label>
    {remove('поле',()=>change({fields:c.fields.filter(x=>x.id!==f.id),rules:c.rules.filter(r=>r.field!==f.id)}))}
    {f.type==='enum'&&<input className="full" aria-label="Варианты списка" placeholder="Варианты через запятую" value={f.options?.join(',')||''} onChange={e=>field(f,{options:e.target.value.split(',')})}/>}
  </div>)}
  <div className="hint"><Layers3 size={17}/>Каждую позицию можно исправлять независимо. Значения без источника останутся пустыми.</div>
 </div>}
 {section==='rules'&&<div className="stack">
 <div className="block-head"><div><h2>Этапы воронки</h2><p>Опишите, как определить итог разговора.</p></div><button className="btn small" onClick={()=>change({stages:[...c.stages,{id:uid('stage'),label:'',description:''}]})}><Plus/>Этап</button></div>
 {c.stages.map((s,i)=><div className="stage-edit subcard" key={s.id}><div className="row"><b className="stepnum">{i+1}</b><input aria-label="Название этапа" value={s.label} placeholder="Название этапа" onChange={e=>stage(s,{label:e.target.value})}/><div className="row compact">{order('stages',i)}{remove('этап',()=>change({stages:c.stages.filter(x=>x.id!==s.id),rules:c.rules.filter(r=>r.stageId!==s.id)}))}</div></div><input aria-label="Описание этапа" value={s.description} placeholder="Когда использовать этот этап" onChange={e=>stage(s,{description:e.target.value})}/></div>)}
 <div className="block-head"><div><h2>Правила переходов</h2><p>Действует первое совпадение. Отказ всегда останавливает дозвон.</p></div>
 <button className="btn small" disabled={!c.fields.length||!c.stages.length} onClick={()=>change({rules:[...c.rules,{id:uid(),field:c.fields[0].id,op:'empty',value:'',stageId:c.stages[0].id,action:'manager_review'}]})}><Plus/>Правило</button></div>
 {c.rules.map((r,i)=><div className="subcard stack" key={r.id}>
  <div className="spread"><strong>Правило {i+1}</strong><div className="row compact">{order('rules',i)}{remove('правило',()=>change({rules:c.rules.filter(x=>x.id!==r.id)}))}</div></div>
  <div className="form-grid">
  {input('Если поле',<select value={r.field} onChange={e=>rule(r,{field:e.target.value})}>{c.fields.map(f=><option key={f.id} value={f.id}>{f.label}</option>)}</select>)}
  {input('Условие',<select value={r.op} onChange={e=>rule(r,{op:e.target.value as Rule['op']})}>{Object.entries(ops).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select>)}
  {!['empty','filled'].includes(r.op)&&input('Значение',<input value={r.value} onChange={e=>rule(r,{value:e.target.value})}/>)}</div>
  <div className="form-grid">
  {input('Перевести на этап',<select value={r.stageId} onChange={e=>rule(r,{stageId:e.target.value})}>{c.stages.map(f=><option key={f.id} value={f.id}>{f.label}</option>)}</select>)}
  {input('Действие',<select value={r.action} onChange={e=>rule(r,{action:e.target.value as Action})}>{Object.entries(names).map(([v,n])=><option key={v} value={v}>{n}</option>)}</select>)}
  </div></div>)}
 </div>}
 {(section==='tools'||section==='knowledge')&&<Resources config={c} change={change} mode={section}/>}
 </div></div></div>
}
