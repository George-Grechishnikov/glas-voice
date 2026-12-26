import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, X } from 'lucide-react'
import type { Call, Fact } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { numberValue } from './crm-filters.ts'
import { isPrice } from './position-data.ts'
import { fmt, timestamp } from './position-export.ts'
import { positionLabel, type Edit } from './Positions.tsx'

export function FactEditor({edit,live,close,success,refresh,openCall}:{
  edit:Edit,live:Call|undefined,close:()=>void,success:()=>void,refresh:()=>void,openCall:(id:string,ms?:number)=>void
}){
  const {call,field,itemId,fact}=edit
  const fields=itemId?call.result?.items.find(i=>i.itemId===itemId)?.fields:call.result?.fields
  const previousFact=fields?.[field.id]??null
  const stale=useMemo(()=>!live||live.analysisAt!==call.analysisAt||
    JSON.stringify(live.result)!==JSON.stringify(call.result)||
    JSON.stringify(live.transcript)!==JSON.stringify(call.transcript),[live,call])
  const index=itemId&&call.result?call.result.items.findIndex(item=>item.itemId===itemId):-1
  const lines=call.transcript.map((l,i)=>({...l,i})).filter(l=>l.speaker==='user'&&l.source!=='local'&&l.text.trim())
  const critical=['price','volume','vat','floor_vat','delivered_price','delivered_vat','wheat_class','protein','moisture','gluten'].includes(fieldRole(field)??'')
  const tools=call.tools.filter(t=>!critical && t.ok && t.status>=200 && t.status<300)
  const initial=lines.find(l=>l.ms===fact.ms && l.text.includes(fact.quote ?? ''))
  const originalProof=initial?'line:'+initial.i:fact.toolCallId?'tool:'+fact.toolCallId:''
  const [proof,setProof]=useState(originalProof)
  const [quote,setQuote]=useState(fact.quote ?? '')
  const [confirmation,setConfirmation]=useState(fact.confirmedMs?.toString() ?? '')
  const [value,setValue]=useState(String(fact.value ?? ''))
  const [clear,setClear]=useState(false)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const d=dialog.current!
    d.showModal()
    return ()=>d.close()
  },[])
  const line=lines.find(l=>proof==='line:'+l.i)
  const tool=tools.find(t=>proof==='tool:'+t.id)
  const price=isPrice(field)
  const showConfirm=(critical || field.type==='number') && !!line && !clear && !price
  function dismiss() {
    const changed=clear || value!==String(fact.value??'') || proof!==originalProof ||
      quote!==(fact.quote??'') || confirmation!==(fact.confirmedMs?.toString()??'')
    if (busy || (changed && !window.confirm('Закрыть без сохранения исправлений?'))) return false
    close()
    return true
  }
  function selectProof(id:string){
    setProof(id); setConfirmation('')
    setQuote(lines.find(l=>id==='line:'+l.i)?.text ?? '')
  }
  async function submit(){
    if(stale||busy)return
    setError('')
    let parsed:Fact['value']=value.trim()
    if(clear) parsed=null
    else if (!parsed) return setError('Введите значение или выберите очистку.')
    else if(field.type==='number') {
      parsed=numberValue(parsed)
      if(!Number.isFinite(parsed)) return setError('Укажите число.')
    } else if(field.type==='boolean') parsed=parsed==='true'
    else if(field.type==='datetime' && (!Number.isFinite(Date.parse(parsed)) || !/(?:Z|[+-]\d\d:\d\d)$/iu.test(parsed)))
      return setError('Укажите время в формате ISO 8601 с часовым поясом.')
    const updated:Fact={value:parsed}
    if (!clear) {
      if(line) {
        if(!quote.trim() || !line.text.includes(quote.trim())) return setError('Оставьте точную цитату выбранной реплики.')
        updated.ms=line.ms
        updated.quote=quote.trim()
        if(showConfirm && !confirmation) return setError('Выберите ответ после устной сверки.')
        if(showConfirm||price&&confirmation&&quote.trim()===fact.quote&&parsed===fact.value)
          updated.confirmedMs=Number(confirmation)
      } else if(tool) updated.toolCallId=tool.id
      else return setError('Выберите источник этого значения.')
    }
    setBusy(true)
    try{
      const response=await fetch('/api/calls/'+encodeURIComponent(call.id)+'/correct',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemId,field:field.id,fact:updated,previousFact,analysisAt:call.analysisAt??null})})
      const body=await response.json()
      if(response.status===409){
        refresh()
        throw Error(body.error||'Данные изменились. Проверьте позицию перед повторным сохранением.')
      }
      if(!response.ok || !body.ok) throw Error(body.error || 'Проверьте значение и источник.')
      success()
    } catch (e) {setError(e instanceof Error ? e.message : 'Не удалось сохранить исправление.'); setBusy(false)}
  }
  return <dialog className="fn-edit" ref={dialog} aria-labelledby="fn-title" onCancel={e=>{e.preventDefault(); dismiss()}}>
    <form className="stack" onSubmit={e=>{e.preventDefault();void submit()}}>
      <div className="block-head"><div><h3 id="fn-title">{field.label}</h3>
        <p>{call.company || call.phone}{index>=0&&call.result?' · '+positionLabel(call.result.items[index],index,call.schema?.fields):''}</p></div>
        <button type="button" className="iconbtn" aria-label="Закрыть" disabled={busy} onClick={dismiss}><X size={18}/></button>
      </div>
      <label className="field"><span>Значение</span>
      {field.type==='boolean'||field.type==='enum' ?
        <select value={value} onChange={e=>setValue(e.target.value)} disabled={clear||busy} required>
          <option value="">Выберите</option>
          {(field.type==='boolean'?[true,false]:field.options ?? []).map(v=><option key={String(v)} value={String(v)}>{fmt(v)}</option>)}
        </select> :
        <input type={field.type==='date'?'date':'text'} inputMode={field.type==='number'?'decimal':'text'}
          value={value} disabled={clear||busy} onChange={e=>setValue(e.target.value)} required/>}
      </label>
      {field.type==='datetime' && <small className="muted">Дата и время в ISO 8601 с часовым поясом.</small>}
      {fact.value!=null && <label className="fn-clear"><input type="checkbox" disabled={busy} checked={clear} onChange={e=>setClear(e.target.checked)}/>Очистить поле</label>}
      {!clear && <>
        <label className="field"><span>Источник</span>
          <select value={proof} disabled={busy} onChange={e=>selectProof(e.target.value)} required>
            <option value="">{tools.length?'Выберите реплику или ответ API':'Выберите реплику собеседника'}</option>
            {lines.map(l=><option key={l.i} value={'line:'+l.i}>{timestamp(l.ms)} · {l.text}</option>)}
            {tools.map(t=><option key={t.id} value={'tool:'+t.id}>API · {t.name} · {t.id}</option>)}
          </select>
        </label>
        {line && <label className="field"><span>Дословная цитата собеседника</span>
          <textarea value={quote} disabled={busy} onChange={e=>setQuote(e.target.value)} rows={3} required/></label>}
        {price && <small className="muted">Укажите слова продавца с ценой этой партии. Единица веса может быть в вопросе менеджера.</small>}
        {showConfirm && <label className="field"><span>Подтверждение после сверки</span>
          <select value={confirmation} disabled={busy} onChange={e=>setConfirmation(e.target.value)} required>
            <option value="">Выберите следующую реплику</option>
            {lines.filter(l=>l.i>line.i && call.transcript[l.i-1]?.speaker==='assistant').map(l=>
              <option key={l.i} value={l.ms}>{timestamp(l.ms)} · {l.text}</option>)}
          </select>
        </label>}
      </>}
      {stale?<div role="alert" className="fn-err">Данные разговора изменились. Скопируйте нужные правки и откройте позицию заново.</div>:
        error&&<div role="alert" className="fn-err">{error}</div>}
      <div className="fn-commands">
        <button type="button" className="btn small" disabled={busy} onClick={()=>{if(dismiss()) openCall(call.id,line?.ms)}}>К звонку <ArrowUpRight size={14}/></button>
        <button className="btn primary" disabled={busy||stale}>{busy?'Сохраняю…':'Сохранить'}</button>
      </div>
    </form>
  </dialog>
}
