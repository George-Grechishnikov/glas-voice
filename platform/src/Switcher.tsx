import {useEffect,useRef,useState} from 'react'
import {AudioLines,Check,CornerDownLeft,Search,Plus,ChevronRight,AlignLeft,Layers3,GitFork,Database,Workflow,Phone,FileClock,Columns3} from 'lucide-react'
import type {Campaign} from '../shared.ts'
import type {Section} from './Builder.tsx'
import {Dialog} from './ui.tsx'

export const targets=[
 ['script','Сценарий разговора',AlignLeft],['fields','Поля CRM',Layers3],['rules','Этапы и правила',GitFork],
 ['knowledge','База знаний',Database],['tools','Инструменты',Workflow],
 ['phone','Телефония и очередь',Phone],['results','CRM и отказы',Columns3],['history','Журнал звонков',FileClock]
] as const
export type Jump=Section|'phone'|'results'|'history'
type Props={campaigns:Campaign[],id:string,choose:(key:string)=>void,create:()=>void,jump:(target:Jump)=>void,close:()=>void}
const norm=(s:string)=>s.toLocaleLowerCase('ru').replaceAll('ё','е')
export function Switcher({campaigns,id,choose,create,jump,close}:Props){
 const [text,setText]=useState('')
 const [index,focus]=useState(0)
 const input=useRef<HTMLInputElement>(null)
 const menu=useRef<HTMLDivElement>(null)
 const query=norm(text.trim())
 const rows=[
  ...campaigns.map(c=>{
    const visible=c.version?c.config:c.draft
    const draft=c.version&&c.dirty&&c.draft.name!==visible.name?'Черновик · '+c.draft.name:''
    const description=[visible.manager,c.version?'Версия '+c.version:'Черновик',draft].filter(Boolean).join(' · ')
    return {name:visible.name||'Без названия',description,active:c.id===id,key:c.id,icon:AudioLines,run:()=>choose(c.id)}
  }),
  {name:'Новая кампания',description:'',active:false,key:'create',icon:Plus,run:create},
  ...targets.map(([key,name,icon])=>({name,description:'',active:false,key,icon,run:()=>jump(key)}))
 ].filter(x=>norm(x.name+' '+x.description).includes(query))
 useEffect(()=>{input.current?.focus()},[])
 const selected=Math.min(index,rows.length-1)
 function shift(next:number){
   if(!rows.length)return
   const dest=(next+rows.length)%rows.length
   focus(dest);menu.current?.querySelectorAll('button')[dest]?.scrollIntoView({block:'nearest'})
 }
 return <Dialog title="Быстрый переход" onClose={close}>
  <div className="command-box">
   <label className="command-search"><Search size={19}/><input ref={input} value={text} placeholder="Найти кампанию или раздел" aria-label="Найти кампанию или раздел"
    onChange={e=>{setText(e.target.value);focus(0);menu.current?.scrollTo(0,0)}} onKeyDown={e=>{
     if(e.nativeEvent.isComposing)return
     if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();shift(selected+(e.key==='ArrowDown'?1:-1))}
     if(e.key==='Enter'&&selected>=0){e.preventDefault();rows[selected].run()}
    }}/><kbd>esc</kbd></label>
   <div ref={menu} className="commands">
    {rows.length===0&&<div className="nothing">Ничего не найдено</div>}
    {rows.map(({key,name,description,active,icon:Icon,run},i)=><div key={key}>
     {(!query&&i===0)&&<small>Кампании</small>}
     {!query&&key==='script'&&<small>Разделы</small>}
     <button className={selected===i?'highlight':''} onPointerMove={()=>focus(i)} onClick={run} onFocus={()=>focus(i)}>
      <Icon size={17}/><span>{name}{description&&<small>{description}</small>}</span>
      {active?<Check size={16}/>:selected===i?<CornerDownLeft size={15}/>:<ChevronRight size={14}/>}
     </button>
    </div>)}
   </div>
  </div>
 </Dialog>
}
