import {Fragment,useState} from 'react'
import {ArrowUpRight,ChevronDown,Headphones,Pencil} from 'lucide-react'
import type {ReactNode} from 'react'
import type {Call,Field,Item,Fact} from '../shared.ts'
import type {ProjectedCard as Card} from './position-export.ts'
import {fieldRole} from '../field-roles.ts'
import {cell,indicators,isPrice,itemAmount,positionTitle,type Indicator} from './position-data.ts'
import {columnKey,itemFact,positionNumber} from './position-fields.ts'
import './positions.css'

export type Edit={call:Call,itemId:string|null,field:Field,fact:Fact}
type Options={openCall:(id:string,ms?:number)=>void,edit:(v:Edit)=>void}
type ListProps=Options&{
  fields:Field[],visible:Field[],cards:Card[],caption:(c:Card)=>string,details:(c:Card)=>ReactNode
}
const stamp=(ms:number)=>[Math.floor(ms/60000),Math.floor((ms%60000)/1000)].map(n=>String(n).padStart(2,'0')).join(':')

export function positionLabel(item:Item,index:number,fields?:Field[]){
  const name=positionTitle(item,fields)
  return 'Позиция '+(index+1)+(name?' · '+name:'')
}

export function IndicatorList({card,item,rows,openCall,edit}:{card:Card,item:Item|null,rows:Indicator[]}&Options){
  const {call,contact}=card
  const canEdit=call&&contact?.lastCallId===call.id
  const [unfolded,toggle]=useState<string>()
  const open=(ms:number)=>call&&openCall(call.id,ms)
  if(!rows.length)return null
  return <table className="pos-audit" aria-label="Проверка показателей">
    <colgroup><col/><col/><col/><col/></colgroup>
    <thead><tr><th>Показатель</th><th>Значение</th><th>Статус</th><th>Источник</th></tr></thead>
    <tbody>{rows.map(row=>{
      const {id,field,kind,text,ms,clips,note}=row
      const expanded=unfolded===id
      const value=<span className={'pos-value pos-'+kind}>{text}</span>
      return <Fragment key={id}>
        <tr className={'pos-indicator pos-'+kind+(expanded?' pos-selected':'')}>
          <th scope="row">{row.label}{kind==='check'&&<small>Черновик</small>}</th>
          <td className="pos-reading">
            {clips.length?<button type="button" className="pos-trace" aria-expanded={expanded}
              aria-label={(expanded?'Скрыть':'Показать')+' цитаты · '+row.label+' · '+text}
              onClick={()=>toggle(expanded?undefined:id)}>{value}<ChevronDown size={14}/></button>:value}
          </td>
          <td className="pos-status"><span className={row.basis==='unclear'?'pos-unclear':undefined}>{note}</span></td>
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

// Lead with the terms already heard. A long list of optional fields should
// never push the price and the source of a statement off the first screen.
export function PositionDetails(props:Parameters<typeof IndicatorList>[0]){
  const {rows}=props
  const known=rows.filter(r=>r.kind!=='empty'||r.clips.length)
  const missing=rows.filter(r=>r.kind==='empty'&&!r.clips.length)
  const primary=[...known,...missing.filter(r=>r.field?.required)]
  const extra=missing.filter(r=>!r.field?.required)
  const compact=primary.length>0&&extra.length>3
  return <>
    {props.item && props.card.result?.acceptance?.terms.includes(props.item.itemId) &&
      <p className="pos-accepted">Объём, цена и НДС приняты автоматически</p>}
    <IndicatorList {...props} rows={compact?primary:[...primary,...extra]}/>
    {compact&&<details className="pos-why"><summary>Остальные поля · {extra.length}</summary>
      <IndicatorList {...props} rows={extra}/>
    </details>}
  </>
}

function Preview({row,extra}:{row?:Indicator,extra?:Indicator}){
  if(!row)return <span className="pos-value pos-empty">—</span>
  return <div className="pos-peek">
    {row.basis&&<small className="pos-stated pos-amount-label">{row.label}</small>}
    <span className={'pos-value pos-'+row.kind} title={row.text}>{row.text}</span>
    {row.basis&&<small className={row.basis==='unclear'?undefined:'pos-stated'}>{row.note}</small>}
    {row.kind==='check'&&<small title={row.note}>Сверить</small>}
    {extra&&<small title={extra.note}>{extra.text.startsWith(extra.label)?extra.text:extra.label+' · '+extra.text}</small>}
  </div>
}

// Show one concrete quality reading when the general comment is empty.
// A reading already visible in another column must not appear twice.
function qualityPreview(rows:Indicator[],visible:Set<string>){
  return rows.find(row=>{
    if(!row.field||row.kind==='empty'||visible.has(columnKey(row.field)))return false
    return ['protein','moisture','gluten','wheat_class'].includes(fieldRole(row.field)??'')
  })
}

export function defaultColumns(fields:Field[]){
  const primary=['item_anchor','culture','volume','price','vat','quality','shipping'].flatMap(id=>fields.filter(f=>fieldRole(f)===id))
  return [...primary,...fields.filter(f=>!primary.includes(f))].slice(0,6).map(columnKey)
}

export function Positions({fields,visible,cards,caption,details,openCall,edit}:ListProps){
  const [opened,setOpen]=useState<string>()
  const withAmounts=cards.some(c=>c.result?.items.some(it=>itemAmount(c.call,it,c.call?.schema?.fields??fields)))
  const visibleKeys=new Set(visible.map(columnKey))
  const labels:Record<string,string>={price:withAmounts?'Цена и сумма':'Цена',volume:'Объём',vat:'НДС',quality:'Качество',shipping:'Отгрузка'}
  return <div className="pos-wrap">
    <table className={'pos-table'+(visible.length===6?' pos-wide':visible.length<4?' pos-narrow':'')} aria-label="Позиции из разговоров">
      <colgroup><col className="pos-contact-col"/>{visible.map(f=><col key={columnKey(f)} className={'pos-col-'+(fieldRole(f)??'custom')}/>)}<col className="pos-expand-col"/></colgroup>
      <thead><tr><th>Контакт</th>
        {visible.map(f=><th key={columnKey(f)} title={f.label}>{fieldRole(f)===f.id?labels[f.id]??f.label:f.label}</th>)}
        <th aria-label="Все показатели"/></tr></thead>
      <tbody>{cards.map(card=>{
        const {result:r,call}=card
        const batch=r?.items.length?r.items:[null]
        return batch.map((item,index)=>{
          const schema=call?.schema?.fields??fields
          const rows=indicators(card.originalResult??r,call,item,schema)
          const byColumn=new Map<string,Indicator>()
          for(const row of rows)if(row.field)byColumn.set(columnKey(row.field),row)
          const key=card.key+'-'+(item?.itemId??'contact')
          const expanded=opened===key
          const termsSaved=item&&r?.acceptance?.terms.includes(item.itemId)
          const displayName=card.company||card.phone||'Без названия'
          const ordinal=card.originalResult&&item ? positionNumber(card.originalResult,item)??0 : batch.length>1 ? index+1 : 0
          const tag=ordinal ? ' · № '+ordinal : ''
          const toggle=()=>setOpen(expanded?undefined:key)
          return <Fragment key={key}>
            <tr className={'pos-overview'+(expanded?' pos-selected':'')}>
              <th scope="row" className="pos-contact">
                <button type="button" onClick={toggle} aria-expanded={expanded} title={displayName+tag}>
                  <span className="pos-contact-name">
                    <b>{displayName}</b>
                    {ordinal>0&&<span className="pos-index">№ {ordinal}</span>}
                  </span>
                  <small>{r?.action==='manager_review'&&termsSaved?'Карточка на проверке':caption(card)}</small>
                </button>
              </th>
              {visible.map(f=>{
                const row=byColumn.get(columnKey(f))
                const role=fieldRole(f)
                const extra=role==='quality'&&row?rows.find(v=>!v.field&&v.id.startsWith('local-')):undefined
                const amount=role==='price'&&row&&row.kind!=='saved'?rows.find(v=>v.basis):undefined
                const reading=role==='quality'&&row?.kind==='empty'?qualityPreview(rows,visibleKeys):undefined
                const shown=amount??reading??row
                const calculation=role==='price'&&!amount&&row&&row.kind!=='saved'&&itemFact(item,schema,'buyer_quote_request')?.value
                const jump=call&&shown?.kind!=='empty'&&(isPrice(f)||role==='vat')?shown?.ms:undefined
                const optional=role==='quality'||role==='shipping'
                const style=optional?'is-'+role+(!extra&&(!shown||shown.kind==='empty')?' is-empty':''):jump!=null?'pos-rate':''
                return <td key={columnKey(f)} className={style}>
                  <button type="button" className="pos-preview" aria-expanded={expanded} onClick={toggle}>
                    <span className="pos-name">{amount?.label??(role===f.id?labels[role]:undefined)??row?.label??f.label}</span>
                    {shown&&shown!==row&&!amount&&shown.field&&fieldRole(shown.field)!=='wheat_class'&&<small>{shown.label}</small>}
                    {calculation?<span className="pos-value">На расчёт</span>:<Preview row={shown} extra={extra}/>}
                  </button>
                  {jump!=null&&call&&<button type="button" className="pos-audio"
                    aria-label={'К записи · '+shown?.label+' · '+stamp(jump)} onClick={()=>openCall(call.id,jump)}>
                    <Headphones size={14}/>{stamp(jump)}
                  </button>}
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
                <PositionDetails card={card} item={item} rows={rows} edit={edit} openCall={openCall}/>
              </section>
            </td></tr>}
          </Fragment>
        })
      })}</tbody>
    </table>
  </div>
}
