import {Fragment,useState} from 'react'
import {ArrowUpRight,ChevronDown,Headphones,Pencil} from 'lucide-react'
import type {ReactNode} from 'react'
import type {Call,Field,Item,Fact} from '../shared.ts'
import type {Card} from './activity.ts'
import {cell,indicators,type Indicator} from './position-data.ts'
import './positions.css'

export type Edit={call:Call,itemId:string|null,field:Field,fact:Fact}
type Options={openCall:(id:string,ms?:number)=>void,edit:(v:Edit)=>void}
type ListProps=Options&{
  fields:Field[],cards:Card[],caption:(c:Card)=>string,details:(c:Card)=>ReactNode
}
const stamp=(ms:number)=>[Math.floor(ms/60000),Math.floor((ms%60000)/1000)].map(n=>String(n).padStart(2,'0')).join(':')

export function IndicatorList({card,item,rows,openCall,edit}:{card:Card,item:Item|null,rows:Indicator[]}&Options){
  const {call,contact}=card
  const canEdit=call&&(!contact||contact.lastCallId===call.id)
  const [unfolded,toggle]=useState<string>()
  const open=(ms:number)=>call&&openCall(call.id,ms)
  if(!rows.length)return null
  return <table className="pos-audit" aria-label="Проверка показателей">
    <colgroup><col/><col/><col/><col/></colgroup>
    <thead><tr><th>Показатель</th><th>Значение</th><th>Проверка</th><th>Источник</th></tr></thead>
    <tbody>{rows.map(row=>{
      const {id,field,kind,text,ms,clips,note}=row
      const expanded=unfolded===id
      const value=<span className={'pos-value pos-'+kind}>{text}</span>
      return <Fragment key={id}>
        <tr className={'pos-indicator pos-'+kind+(expanded?' pos-selected':'')}>
          <th scope="row">{row.label}{!field&&<small>Черновик</small>}</th>
          <td className="pos-reading">
            {clips.length?<button type="button" className="pos-trace" aria-expanded={expanded}
              aria-label={(expanded?'Скрыть':'Показать')+' цитаты · '+row.label+' · '+text}
              onClick={()=>toggle(expanded?undefined:id)}>{value}<ChevronDown size={14}/></button>:value}
          </td>
          <td className="pos-status"><span>{note}</span></td>
          <td className="pos-source"><div>
            {ms!=null&&call&&<button type="button" className="pos-audio" onClick={()=>open(ms)}
             aria-label={'К записи · '+row.label+' · '+stamp(ms)}><Headphones size={14}/>{stamp(ms)}</button>}
            {canEdit&&field&&<button type="button" className="fn-pencil" title={'Изменить '+row.label} aria-label={'Изменить '+row.label}
              onClick={()=>edit({call,itemId:field.scope==='item'?item!.itemId:null,field,fact:cell(card.result,item,field)})}><Pencil size={14}/></button>}
          </div></td>
        </tr>
        {expanded&&<tr className="pos-source-row"><td colSpan={4}>
          <div className="pos-history">{clips.map((clip,i)=><div key={i}>
           <button type="button" className="pos-audio" onClick={()=>open(clip.ms)}><Headphones size={14}/>{stamp(clip.ms)}</button>
           <span>{clip.label}</span><p>«{clip.text}»</p>
          </div>)}</div>
        </td></tr>}
      </Fragment>
    })}</tbody>
  </table>
}

function Preview({row,extra}:{row?:Indicator,extra?:Indicator}){
  if(!row)return <span className="pos-value pos-empty">—</span>
  return <div className="pos-peek">
    <span className={'pos-value pos-'+row.kind} title={row.text}>{row.text}</span>
    {row.kind==='check'&&<small>{row.note==='Подтвердить объём'?'Подтвердить':row.note}</small>}
    {extra&&<small>{extra.label} {extra.text} · черновик</small>}
  </div>
}

export function Positions({fields,cards,caption,details,openCall,edit}:ListProps){
  const [opened,setOpen]=useState<string>()
  const primary=['culture','volume','price','vat','quality'].flatMap(id=>fields.filter(f=>f.id===id))
  const visible=[...primary,...fields.filter(f=>!primary.includes(f))].slice(0,5)
  return <div className="pos-wrap">
    <table className="pos-table" aria-label="Позиции из разговоров">
      <colgroup><col className="pos-contact-col"/>{visible.map(f=><col key={f.id} className={'pos-col-'+f.id}/>)}<col className="pos-expand-col"/></colgroup>
      <thead><tr><th>Контакт</th>
        {visible.map(f=><th key={f.id}>{f.id==='price'?(fields.some(f=>f.id==='delivered_price')?'С места':'Цена'):f.id==='volume'?'Объём':f.id==='vat'?'НДС':f.id==='quality'?'Качество':f.label}</th>)}
        <th aria-label="Все показатели"/></tr></thead>
      <tbody>{cards.map(card=>{
        const {result:r,call}=card
        const batch=r?.items.length?r.items:[null]
        return batch.map((item,index)=>{
          const rows=indicators(r,call,item,call?.schema?.fields??fields)
          const key=card.key+'-'+(item?.itemId??'contact')
          const expanded=opened===key
          const displayName=card.company||card.phone||'Без названия'
          const tag=batch.length>1?' · № '+(index+1):''
          const toggle=()=>setOpen(expanded?undefined:key)
          return <Fragment key={key}>
            <tr className={'pos-overview'+(expanded?' pos-selected':'')}>
              <th scope="row" className="pos-contact">
                <button type="button" onClick={toggle} aria-expanded={expanded} title={displayName+tag}>
                  <b>{displayName}{tag}</b><small>{caption(card)}</small>
                </button>
              </th>
              {visible.map(f=>{
                const row=rows.find(v=>v.field?.id===f.id)
                const extra=f.id==='quality'?rows.find(v=>!v.field):undefined
                const shown=f.id==='quality'&&row?.kind==='empty'?
                  rows.find(v=>['protein','moisture','gluten','wheat_class'].includes(v.id)&&v.kind!=='empty'):row
                return <td key={f.id} className={f.id==='quality'?'is-quality':''}>
                  <button type="button" className="pos-preview" aria-expanded={expanded} onClick={toggle}>
                    <span className="pos-name">{row?.label??f.label}</span>
                    {shown&&shown!==row&&<small>{shown.label}</small>}
                    {f.id==='price'&&item?.fields.buyer_quote_request?.value?<span className="pos-value">На расчёт</span>:<Preview row={shown} extra={extra}/>}
                  </button>
                </td>
              })}
              <td className="pos-expand"><button type="button" aria-expanded={expanded}
                aria-label={(expanded?'Свернуть':'Все показатели')+' · '+displayName+tag}
                onClick={toggle}><ChevronDown size={17}/></button></td>
            </tr>
            {expanded&&<tr className="pos-expanded"><td colSpan={visible.length+2}>
              <section className="pos-drill">
                <div className="pos-more">{details(card)}
                  {call&&<button className="fn-link" onClick={()=>openCall(call.id)}>К разговору <ArrowUpRight size={14}/></button>}
                </div>
                <IndicatorList card={card} item={item} rows={rows} edit={edit} openCall={openCall}/>
              </section>
            </td></tr>}
          </Fragment>
        })
      })}</tbody>
    </table>
  </div>
}
