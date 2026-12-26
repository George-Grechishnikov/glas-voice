import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Braces, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, FileText, Link2, Loader2, Plus, Search, Trash2, Undo2, Upload, Webhook } from 'lucide-react'
import type { Config, Knowledge, RestTool } from '../shared.ts'
import './resources.css'
import { newRequestId } from './request-id.ts'
import {
  activeProperties, asObject, bytes, dependsOn, formats, formatSize, jsonIssue, maxSourceBytes as limit, maxSources,
  metadata, normalizeResource, parameters, patchTool, privateAddressData, readersFor, removeTool, sameKnowledge,
  csvIssue, filterSources, markdownIssue, measureSources, toolIssues, webhookFields, webhookParameters
} from './resource-model.ts'

type Props={config:Config, change:(patch:Partial<Config>)=>void}
type Hit={source:string,text:string}
const id=(prefix:string)=>prefix+'_'+newRequestId()
const bad=(message:string):never=>{throw new Error(message)}
const describe=(e:unknown)=>e instanceof Error?e.message:'Не удалось обработать запрос'
async function loadDoc(file:File):Promise<Knowledge> {
  const format=file.name.split('.').pop()?.toLowerCase()
  if (format!=='csv' && format!=='md' && format!=='json') return bad('Выберите CSV, JSON или Markdown с расширением .md')
  if (!file.name.trim() || file.name.length>240) bad('Имя источника должно содержать от 1 до 240 символов')
  if (file.size>limit) bad('Файл превышает лимит 6 МБ')
  let content:string
  try {content=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())}
  catch {return bad('Не удалось прочитать файл. Сохраните его в кодировке UTF-8.')}
  if (!content.trim() || content.includes('\0')) bad('Нужен непустой текстовый файл')
  if (format==='json') {
    const issue = jsonIssue(content)
    if (issue) bad(issue)
  }
  if (format==='md') {
    const issue = markdownIssue(content)
    if (issue) bad(issue)
  }
  if (format==='csv') {
    const {parse}=await import('csv-parse/browser/esm/sync')
    const first=content.split(/\r?\n/,1)[0].replace(/"(?:[^"]|"")*"/g,'')
    const delimiter=[',',';','\t'].sort((a,b)=>first.split(b).length-first.split(a).length)[0]
    let rows:string[][]
    try {rows=parse(content,{delimiter,trim:true,skip_empty_lines:true,max_record_size:65536,to:30002})}
    catch {return bad('Проверьте колонки, разделители и кавычки файла '+file.name)}
    const issue = csvIssue(rows)
    if (issue) bad(issue)
  }
  return {id:id('kb'),format,name:file.name,content}
}

function Alert({message}:{message:string}) {
  return message ? <div className="res-alert" role="alert"><CircleAlert size={16}/>{message}</div> : null
}

function SourcePreview({ doc }: { doc: Knowledge }) {
  const [page, setPage] = useState(1)
  const chunk = 3200
  const last = Math.max(1, Math.ceil(doc.content.length / chunk))
  const current = Math.min(last, page)
  return <>
    <pre className="res-preview" key={current}>{doc.content.slice((current-1)*chunk, current*chunk)}</pre>
    <div className="res-pager">
      <small className="muted">Для замены загрузите файл с тем же именем.</small>
      {last > 1 && <div className="row">
        <button type="button" className="iconbtn" aria-label="Предыдущий фрагмент" disabled={current===1} onClick={()=>setPage(current-1)}><ChevronLeft size={16}/></button>
        <input aria-label="Номер фрагмента" type="number" min={1} max={last} key={current}
          defaultValue={current} onBlur={e=>{
            const target = Math.max(1, Math.min(last, Math.floor(Number(e.target.value) || 1)))
            e.target.value = String(target)
            setPage(target)
          }}
          onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}/>
        <small>из {last}</small>
        <button type="button" className="iconbtn" aria-label="Следующий фрагмент" disabled={current===last} onClick={()=>setPage(current+1)}><ChevronRight size={16}/></button>
      </div>}
    </div>
  </>
}

function KnowledgePanel({config,change}:Props) {
  const documents=config.knowledge
  const picker=useRef<HTMLInputElement>(null)
  const [query,setQuery]=useState('')
  const [name,filterName]=useState('')
  const [format,filterFormat]=useState('')
  const [order,sort]=useState('')
  const [undo,setUndo]=useState<{ before:Knowledge[], after:Knowledge[], label:string }>()
  const [searchError,setSearchError]=useState('')
  const measured=useMemo(()=>measureSources(documents),[documents])
  const {rows,total}=useMemo(()=>filterSources(measured,name,format,order),[measured,name,format,order])
  const resetFilters=()=>{filterName('');filterFormat('');sort('')}
  function apply(next:Knowledge[],label:string) {
    if (!editor.current) return
    setUndo({before:documents,after:next,label})
    editor.current({knowledge:next})
  }
  const [hits,setHits]=useState<Hit[]|null>(null)
  const [uploading,setUploading]=useState(false)
  const [searching,setSearching]=useState(false)
  const [over,setOver]=useState(false)
  const [error,setError]=useState('')
  const [unchanged,setUnchanged]=useState(0)
  const [open,setOpen]=useState('')
  const pending=useRef<AbortController|null>(null)
  // A poll returns fresh arrays even when none of the documents changed.
  // Keep the search, but retire outstanding work on a real revision or unmount.
  const source=useRef(documents)
  const editor=useRef<typeof change|null>(change)
  useLayoutEffect(()=>{
    editor.current=change
    const previous=source.current
    if(!sameKnowledge(previous,documents)){
      setSearchError('')
      setUnchanged(0)
      setUndo(current=>current && sameKnowledge(current.after,documents) ? current : undefined)
      source.current=documents
      pending.current?.abort()
      setHits(null)
      setSearching(false)
    }
  },[documents,change])
  useLayoutEffect(()=>()=>{editor.current=null;pending.current?.abort()},[])
  async function add(files:File[]) {
    if (!files.length || uploading) return
    const baseline=source.current
    setUploading(true)
    setError('')
    setUnchanged(0)
    let filename=''
    try {
      const updated=documents.slice()
      let added=0, replaced=0, skipped=0
      let size=total
      let last=''
      for (const file of files) {
        filename=file.name
        const index=updated.findIndex(d=>d.name===file.name)
        const doc=await loadDoc(file)
        if (!editor.current) return
        if (source.current!==baseline) return bad('Справочники изменились. Проверьте список и выберите файлы заново.')
        if (index!==-1) {
          if (updated[index].content===doc.content) { skipped++; continue }
          if (!window.confirm('Заменить содержимое «'+file.name+'» в черновике кампании «'+config.name+'»?')) continue
        }
        size+=bytes(doc.content)-(index>=0?bytes(updated[index].content):0)
        if (index===-1) { updated.push(doc); added++ }
        else { updated[index]={...doc,id:updated[index].id}; replaced++ }
        last=updated[index===-1?updated.length-1:index].id
        if (updated.length>maxSources || size>limit) bad('В кампании доступно до 64 источников общим объёмом до 6 МБ')
      }
      if (last && editor.current) {
        apply(updated,[added && 'Добавлено '+added, replaced && 'Заменено '+replaced,
          skipped && 'Без изменений '+skipped].filter(Boolean).join(' · '))
        resetFilters()
        setOpen(last)
      } else setUnchanged(skipped)
    } catch (e) {setError('Файлы из этой загрузки не добавлены. «'+filename+'» — '+describe(e))}
    finally {setUploading(false)}
  }
  async function search() {
    if (!query.trim() || searching) return
    pending.current?.abort()
    const task=new AbortController()
    pending.current=task
    setSearchError('')
    setHits(null)
    setSearching(true)
    try {
      const res=await fetch('/api/search',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({config:{knowledge:documents},query:query.trim()}),signal:task.signal})
      const data=await res.json() as {hits?:Hit[],error?:string}
      if (!res.ok || !Array.isArray(data.hits)) bad(data.error || 'Поиск недоступен. Проверьте формат источников.')
      if (!task.signal.aborted) setHits(data.hits ?? [])
    } catch(e) {if(!task.signal.aborted) setSearchError(describe(e))}
    finally {if(!task.signal.aborted) setSearching(false)}
  }
  return <section className={'stack res-panel'+(over?' res-drag':'')}
    onDragOver={e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();setOver(true)}}}
    onDragLeave={e=>{if(!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))setOver(false)}}
    onDrop={e=>{e.preventDefault();setOver(false);if(!uploading)void add(Array.from(e.dataTransfer.files))}}>
    <div className="block-head res-head">
      <div><h3>Справочники</h3><p>После публикации агент сможет искать ответы в файлах этой кампании.</p></div>
      <input ref={picker} type="file" accept=".csv,.json,.md" hidden multiple onChange={e=>{
        const files=Array.from(e.target.files || [])
        e.target.value=''
        void add(files)
      }}/>
      <button type="button" className="btn primary" disabled={uploading} onClick={()=>picker.current?.click()}><Upload size={15}/>{uploading?'Чтение…':'Загрузить'}</button>
    </div>
    <div className="res-capacity">
      <span>Источники · {documents.length} / {maxSources}</span>
      <progress max={limit} value={total} aria-label="Объём справочников"/>
      <span>{formatSize(total)} / 6 МБ</span>
    </div>
    <Alert message={error}/>
    {unchanged>0 && <small role="status" className="muted">Файлы уже в базе · {unchanged}. Замена не нужна.</small>}
    {undo && sameKnowledge(undo.after,documents) && <div className="res-undo" role="status">
      <span>{undo.label}</span>
      <button type="button" className="draft-link" disabled={uploading} onClick={()=>{
        change({knowledge:undo.before})
        setUndo(undefined)
        resetFilters()
        setOpen('')
        setError('')
      }}><Undo2 size={14}/>Отменить</button>
    </div>}
    {!documents.length ? <button className="empty drop-doc" onClick={()=>picker.current?.click()} disabled={uploading}>
      <span className="paper-icon"><FileText size={29}/></span><b>{over?'Отпустите файлы':'Добавить каталог или прайс-лист'}</b>
      <span>Выберите или перетащите CSV, JSON или Markdown в UTF-8.</span></button> : <>
      <details className="res-search">
        <summary><Search size={16}/>Поиск по содержимому<ChevronDown size={15}/></summary>
        <p className="muted">До пяти фрагментов из всех файлов черновика. Фильтры списка на поиск не влияют.</p>
        <div className="row res-find">
          <input type="search" aria-label="Запрос по справочникам" placeholder="Что найти?" maxLength={320} value={query} onChange={e=>{
            pending.current?.abort()
            setSearching(false)
            setQuery(e.target.value)
            setSearchError('')
            setHits(null)
          }} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void search()}}}/>
          <button type="button" className="btn" disabled={searching || !query.trim()} onClick={()=>void search()}>{searching?<Loader2 size={15}/>:<Search size={15}/>}Найти</button>
        </div>
        <Alert message={searchError}/>
        <div aria-live="polite">
          {hits?.length===0 && <p className="muted">Совпадений нет. Уточните запрос.</p>}
          {hits?.map((hit,i)=>{
            const doc=documents.find(d=>hit.source.startsWith(d.name+' · '))
            return <div className="res-hit" key={i}>
              {doc?<button type="button" className="draft-link" title="Открыть файл" onClick={()=>{
                resetFilters()
                setOpen(doc.id)
                requestAnimationFrame(()=>document.getElementById('source-'+doc.id)?.focus())
              }}><FileText size={15}/>{hit.source}</button>:<strong>{hit.source}</strong>}
              <p>{hit.text}</p>
            </div>
          })}
        </div>
      </details>
      <div className="res-filters">
        <input type="search" value={name} onChange={e=>filterName(e.target.value)} aria-label="Фильтр по имени файла" placeholder="Найти файл по названию"/>
        <select value={format} onChange={e=>filterFormat(e.target.value)} aria-label="Формат источника">
          <option value="">Все форматы</option>
          {Object.entries(formats).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select>
        <select value={order} onChange={e=>sort(e.target.value)} aria-label="Порядок источников">
          <option value="">По загрузке</option><option value="name">По имени</option><option value="size">По размеру</option>
        </select>
      </div>
      {(name||format) && <div className="spread"><p className="muted" role="status">{rows.length?'Показано '+rows.length+' из '+documents.length:'Источники не найдены'}</p>
        <button className="draft-link" onClick={resetFilters}>Сбросить</button></div>}
      <div className="res-doc-list">
        {rows.map(({doc,size})=><div key={doc.id} className="res-doc">
          <div className="row">
            <button type="button" className="res-toggle" id={'source-'+doc.id} aria-expanded={open===doc.id} onClick={()=>setOpen(open===doc.id?'':doc.id)}>
              <FileText size={17}/><span title={doc.name}>{doc.name}</span><ChevronDown size={16}/>
            </button>
            <span className="res-file-info">{formats[doc.format]} · {formatSize(size)}</span>
            <button type="button" className="iconbtn remove" title="Удалить источник" aria-label={'Удалить источник '+doc.name} disabled={uploading} onClick={()=>{
              if (window.confirm('Удалить «'+doc.name+'» из черновика?')) {
                apply(documents.filter(d=>d.id!==doc.id),'Удалён источник «'+doc.name+'»')
                setError('')
                if(open===doc.id)setOpen('')
              }
            }}><Trash2 size={16}/></button>
          </div>
          {open===doc.id && <SourcePreview doc={doc}/>}
        </div>)}
      </div>
      <small className="muted">Для замены перетащите CSV, JSON или Markdown в UTF-8 с тем же именем.</small>
    </>}
  </section>
}

const types={string:'Текст',number:'Число',integer:'Целое',boolean:'Да / нет'}
const emptyParams=()=>({type:'object',properties:{},required:[] as string[],additionalProperties:false})
const option=(value:unknown)=>typeof value==='string'?value:''

function ParameterEditor({tool,update}:{tool:RestTool,update:(value:Partial<RestTool>)=>void}) {
  const base=tool.parameters
  const props=activeProperties(base)
  const required=new Set(Array.isArray(base.required)?base.required as string[]:[])
  const entries=Object.entries(props)
  const fields=entries.filter(([key])=>key!=='idempotency_key')
  const [message,setMessage]=useState('')
  const publish=(rows:[string,unknown][])=>{
    update({parameters:parameters(base,rows,[...required])})
    setMessage('')
  }
  const replace=(oldKey:string,newKey:string,value:unknown)=>{
    if (oldKey!==newKey && (Object.hasOwn(props,newKey)||newKey==='idempotency_key')) {
      setMessage('Такое имя параметра уже используется.')
      return
    }
    if (required.delete(oldKey)) required.add(newKey)
    publish(entries.map(([k,v])=>k===oldKey?[newKey,value]:[k,v]))
  }
  const remove=(key:string)=>{
    required.delete(key)
    publish(entries.filter(([k])=>k!==key))
  }
  const after=tool.trigger==='after'
  const inBody=Object.hasOwn(props,'idempotency_key')
  const selected=after?webhookFields(base):[]
  const setFields=(keys:string[])=>update({parameters:webhookParameters(base,keys)})
  return <div className="res-params">
    {after ? <>
      <strong>Поля для отправки · {selected.length} из {Object.keys(metadata).length}</strong>
      <p className="muted">Аудио, номер телефона и расшифровка остаются в кампании. Выберите хотя бы одно поле.</p>
      <div className="row res-presets">
        <button type="button" className="draft-link" onClick={()=>setFields(['id','status'])}>Только ID звонка и исход</button>
        <button type="button" className="draft-link" onClick={()=>setFields(Object.keys(metadata))}>Все поля</button>
      </div>
      <div className="res-meta">
        {Object.entries(metadata).map(([k,label])=><label key={k} className="res-check">
          <input type="checkbox" checked={selected.includes(k)} disabled={selected.length===1&&selected.includes(k)}
            onChange={e=>setFields(e.target.checked?[...selected,k]:selected.filter(key=>key!==k))}/>{label}
        </label>)}
      </div>
      {selected.includes('result')&&<small className="muted">В результат входят этап, следующее действие, отказ, срок перезвона, поля CRM и позиции. Контактные данные фильтруются.</small>}
    </>:<>
      <div className="block-head res-head">
        <strong>{tool.method==='GET'?'Параметры запроса':'Поля запроса JSON'}</strong>
        <button type="button" className="btn small" disabled={Object.hasOwn(props,'')||entries.length>=64} onClick={()=>publish([...entries,['',{type:'string'}]])}><Plus size={14}/>Параметр</button>
      </div>
      <Alert message={message}/>
      {!fields.length&&<p className="muted">Параметров нет. Добавьте поля, которые робот должен уточнить перед запросом.</p>}
      {fields.map(([key,value],i)=>{
        const field=typeof value==='string'?(Object.hasOwn(types,value)?{type:value}:{type:'string',description:value}):asObject(value)
        const type=option(field.type)
        return <div className="res-param" key={i}>
          <div className="res-paramrow">
            <label className="field"><span>Имя поля API</span><input value={key} maxLength={80} onChange={e=>replace(key,e.target.value,field)}/></label>
            <label className="field"><span>Тип</span><select value={type} onChange={e=>{
              if ((!Object.hasOwn(types,type) || Object.keys(field).some(k=>!['type','description'].includes(k))) && !window.confirm('Смена типа удалит вложенные параметры или ограничения поля. Продолжить?')) return
              replace(key,key,{type:e.target.value,description:option(field.description)})
            }}>
              {!Object.hasOwn(types,type)&&<option value={type}>{type}</option>}
              {Object.entries(types).map(([t,label])=><option key={t} value={t}>{label}</option>)}
            </select></label>
            <button type="button" className="iconbtn" title="Удалить поле" aria-label={'Удалить поле '+key} onClick={()=>{if(window.confirm('Удалить параметр «'+key+'»?')) remove(key)}}><Trash2 size={15}/></button>
          </div>
          <div className="row res-help">
            <input aria-label="Значение поля для робота" placeholder="Что уточнить у собеседника" value={option(field.description)} maxLength={500} onChange={e=>replace(key,key,{...field,description:e.target.value})}/>
            <label className="res-check"><input type="checkbox" checked={required.has(key)} onChange={e=>{
              if(e.target.checked) required.add(key)
              else required.delete(key)
              publish(entries)
            }}/>Обязательно</label>
          </div>
        </div>
      })}
    </>}
    {tool.method!=='GET'&&<label className="res-check"><input type="checkbox" checked={inBody} disabled={!inBody&&entries.length>=64} onChange={e=>{
      if (e.target.checked) publish([...entries,['idempotency_key',{type:'string'}]])
      else remove('idempotency_key')
    }}/>Дублировать ключ операции в теле запроса</label>}
  </div>
}

type ToolStart='read'|'write'|'after'
function newTool(start:ToolStart):RestTool {
  return {
    id:id('rest'),trigger:start==='after'?'after':'live',name:'',description:'',method:start==='read'?'GET':'POST',url:'',
    parameters:start==='after'?webhookParameters(emptyParams(),['id','status']):emptyParams(),secretName:'',secretHeader:'Authorization',
    confirmationPath:'id',refreshTool:'',enabled:false
  }
}

function ToolPanel({config,change}:Props) {
  const {tools}=config
  const [selected,select]=useState<string>('')
  const [notice,setNotice]=useState('')
  const [query,search]=useState('')
  const [filter,setFilter]=useState('')
  const [undo,setUndo]=useState<{before:RestTool[],after:string,label:string,id:string}>()
  useLayoutEffect(()=>{
    if (undo && undo.after!==JSON.stringify(tools)) setUndo(undefined)
  },[tools,undo])
  const apply=(next:RestTool[],label:string,id:string)=>{
    setUndo({before:tools,after:JSON.stringify(next),label,id})
    change({tools:next})
  }
  const open=(key:string)=>{select(key); setNotice('')}
  const rows=tools.map(tool=>({tool,issues:toolIssues(tool,tools)}))
  const incomplete=rows.filter(row=>row.issues.length).length
  const visible=rows.filter(({tool,issues})=>{
    if (tool.id===selected) return true
    if (filter==='invalid' && !issues.length || filter==='off' && tool.enabled || filter==='on' && !tool.enabled) return false
    if (filter==='after' && tool.trigger!=='after' || filter==='live' && tool.trigger==='after') return false
    return normalizeResource([tool.name,tool.description,tool.method,tool.url].join(' ')).includes(normalizeResource(query))
  })
  const reset=()=>{search('');setFilter('')}
  const add=(start:ToolStart='read')=>{
    if(tools.length>=64)return
    reset()
    const tool=newTool(start)
    change({tools:[tool,...tools]})
    open(tool.id)
    requestAnimationFrame(()=>document.getElementById('tool-'+tool.id)?.focus())
  }
  return <section className="stack res-panel">
    <div className="block-head res-head">
      <div><h3>Внешние действия</h3><p>После публикации в этой кампании работают только включённые действия.</p></div>
      <button type="button" className="btn primary" disabled={tools.length>=64} onClick={()=>add()}><Plus size={16}/>Инструмент</button>
    </div>
    {undo && undo.after===JSON.stringify(tools) && <div className="res-undo" role="status">
      <span>{undo.label}</span>
      <button type="button" className="draft-link" onClick={()=>{
        change({tools:undo.before})
        reset()
        open(undo.id)
        setUndo(undefined)
      }}><Undo2 size={14}/>Отменить</button>
    </div>}
    {!tools.length&&<div className="res-start">
      <button type="button" onClick={()=>add('read')}><Search size={18}/><b>Получить данные</b><span>Агент запросит информацию у сервиса во время разговора.</span><small>GET</small></button>
      <button type="button" onClick={()=>add('write')}><Braces size={18}/><b>Записать данные</b><span>Агент отправит параметры после согласования с собеседником.</span><small>POST · PUT · PATCH</small></button>
      <button type="button" onClick={()=>add('after')}><Webhook size={18}/><b>Передать итог</b><span>После звонка сервис получит выбранные поля из CRM.</span><small>Webhook</small></button>
    </div>}
    {!!tools.length && <>
      <div className="res-capacity">
        <span>Включены · {tools.filter(t=>t.enabled).length} из {tools.length}</span>
        {(incomplete>0||filter==='invalid')&&<button type="button" className="draft-link" aria-pressed={filter==='invalid'}
          onClick={()=>{open('');search('');setFilter(filter==='invalid'?'':'invalid')}}>
          {filter==='invalid'?'Показать все':'Настроить · '+incomplete}
        </button>}
      </div>
      <div className="res-filters">
        <input type="search" aria-label="Найти инструмент" placeholder="Имя, описание, метод или адрес" value={query}
          onChange={e=>{open('');search(e.target.value)}}/>
        <select aria-label="Фильтр инструментов" value={filter} onChange={e=>{open('');setFilter(e.target.value)}}>
          <option value="">Все инструменты</option><option value="on">Включены</option><option value="off">Выключены</option>
          <option value="invalid">С ошибками</option><option value="live">Во время звонка</option><option value="after">После звонка</option>
        </select>
      </div>
      {(filter||query)&&<div className="spread">
        <p className="muted" role="status">{visible.length?'Показано '+visible.length+' из '+tools.length:'Совпадений нет'}</p>
        <button type="button" className="draft-link" onClick={reset}>Сбросить</button>
      </div>}
    </>}
    {visible.map(({tool,issues})=>{
      const after=tool.trigger==='after'
      const current=selected===tool.id
      const readers=readersFor(tool,tools)
      const linked=tools.filter(t=>dependsOn(t,tool))
      const activeLinks=linked.filter(t=>t.enabled)
      const update=(patch:Partial<RestTool>,label?:string)=>{
        const next=patchTool(tools,tool,patch)
        if(label) apply(next,label,tool.id)
        else change({tools:next})
      }
      const changeMode=(next:string)=>{
        const isAfter=next==='after'
        const warnings=[]
        if(after!==isAfter && Object.keys(activeProperties(tool.parameters)).length) warnings.push('Смена режима сбросит список параметров.')
        if (tool.refreshTool && (after!==isAfter || next==='GET')) warnings.push('Связь с GET-инструментом будет удалена.')
        if (activeLinks.length && tool.method==='GET') warnings.push('Связанные действия будут выключены · '+activeLinks.length+'.')
        if (warnings.length && !window.confirm(warnings.join(' ')+' Продолжить?')) return
        const patch:Partial<RestTool>={
          trigger:isAfter?'after':'live',
          method:isAfter?'POST':next as RestTool['method'],
          enabled:false
        }
        if(after!==isAfter) {
          patch.parameters=isAfter?webhookParameters(emptyParams(),['id','status']):emptyParams()
          patch.refreshTool=''
        } else if (next==='GET') {
          const fields=Object.entries(activeProperties(tool.parameters)).filter(([k])=>k!=='idempotency_key')
          const required=Array.isArray(tool.parameters.required)?tool.parameters.required.filter(k=>k!=='idempotency_key'):[]
          patch.parameters=parameters(tool.parameters,fields,required)
          patch.refreshTool=''
        }
        update(patch,'Режим изменён. Действие выключено.')
      }
      const missingBasics=!tool.url.trim()||!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(tool.name)
      return <div key={tool.id} className="subcard res-tool">
        <div className="row">
          <button type="button" className="res-toggle" id={'tool-'+tool.id} onClick={()=>open(current?'':tool.id)} aria-expanded={current}>
            {after?<Webhook size={16}/>:<Link2 size={16}/>}
            <span>{tool.name || 'Новый инструмент'}</span><ChevronDown size={16}/>
          </button>
          <span className="tag">{after?'Webhook':tool.method}</span>
          <span className={'res-state '+(issues.length&&tool.enabled?'res-invalid':tool.enabled?'res-active':'')}>
            {issues.length ? tool.enabled?'Ошибок · '+issues.length:'Черновик' : tool.enabled?'Включён':'Выключен'}
          </span>
        </div>
        {current&&<div className="stack res-detail">
          {!!linked.length&&<div className="res-note">Используют при конфликте · {linked.map(t=>t.name||'Без имени').join(', ')}
            {!!activeLinks.length&&<div>Отключение, смена адреса или авторизации выключит и связанные действия. Включить их снова можно отдельно.</div>}
          </div>}
          <div className="form-grid">
            <label className="field"><span>Когда и как обращаться</span>
              <select value={after?'after':tool.method} onChange={e=>changeMode(e.target.value)}>
                <option value="GET">В звонке · GET · чтение</option>
                <option value="POST">В звонке · POST · запись</option>
                <option value="PUT">В звонке · PUT · замена</option>
                <option value="PATCH">В звонке · PATCH · изменение</option>
                <option value="after">После звонка · POST · webhook</option>
              </select>
            </label>
            <label className="field"><span>Имя инструмента</span>
              <input value={tool.name} placeholder="Уникальное имя латиницей" maxLength={64} autoComplete="off" onChange={e=>update({name:e.target.value})}/>
            </label>
          </div>
          <label className="field"><span>Адрес HTTPS без ключей доступа</span>
            <input type="url" autoComplete="off" spellCheck={false} value={tool.url} maxLength={2048} onChange={e=>{
              const url=e.target.value.trim()
              if (privateAddressData(url)) {
                setNotice('Уберите данные доступа из адреса. Для авторизации используйте имя секрета ниже.')
                return
              }
              setNotice('')
              if (url!==tool.url) update({url,secretName:'',enabled:false})
            }}/>
            <small className="muted">Только публичный адрес. При его изменении заново выберите секрет и включите действие.</small>
          </label>
          <Alert message={notice}/>
          {!after&&<label className="field"><span>Когда робот должен использовать этот инструмент</span>
            <textarea rows={2} maxLength={800} value={tool.description} onChange={e=>update({description:e.target.value})}/>
          </label>}
          <ParameterEditor tool={tool} update={update}/>
          {tool.method!=='GET'&&<>
            <div className="form-grid">
              <label className="field"><span>Путь к ID результата</span>
                <input spellCheck={false} value={tool.confirmationPath} maxLength={400} placeholder="id" onChange={e=>update({confirmationPath:e.target.value.trim()})}/>
                <small className="muted">По умолчанию id. Поддерживаются путь через точку и JSON Pointer.</small>
              </label>
              {!after&&<label className="field"><span>Обновить варианты при конфликте 409</span>
                <select value={tool.refreshTool} onChange={e=>update({refreshTool:e.target.value})}>
                  <option value="">Выбрать GET-инструмент</option>
                  {readers.map(t=><option key={t.id} value={tool.refreshTool===t.name?t.name:t.id}>{t.name}</option>)}
                  {tool.refreshTool&&!readers.some(t=>t.name===tool.refreshTool||t.id===tool.refreshTool)&&<option value={tool.refreshTool}>Недоступен · смените выбор</option>}
                </select>
                <small className="muted">Без выбора GET после конфликта запись блокируется. Запрос получает совпадающие по имени параметры.</small>
              </label>}
            </div>
            <div className="res-note">Ключ операции уходит в заголовке Idempotency-Key. Без подтверждённого ID робот не объявит об успехе.</div>
          </>}
          <details className="res-advanced">
            <summary><Braces size={15}/>Авторизация{tool.secretName?' · '+tool.secretName:' · без ключа'}</summary>
            <div className="form-grid">
              <label className="field"><span>Имя серверного секрета</span>
                <input maxLength={64} autoComplete="off" spellCheck={false} value={tool.secretName}
                  onChange={e=>{
                    const next=e.target.value
                    if (!next||/^[A-Z][A-Z0-9_]*$/.test(next)) {
                      update({secretName:next,enabled:false})
                      setNotice('')
                    } else setNotice('Укажите только имя секрета из заглавных латинских букв, цифр и подчёркиваний. Сам ключ сюда вводить нельзя.')
                  }}/>
              </label>
              <label className="field"><span>Заголовок</span>
                <input autoComplete="off" spellCheck={false} value={tool.secretHeader} maxLength={62} disabled={!tool.secretName}
                  onChange={e=>{if(/^[A-Za-z0-9-]*$/.test(e.target.value))update({secretHeader:e.target.value,enabled:false})}}/>
              </label>
            </div>
            <p className="muted">Введите только имя, заданное администратором сервера для адреса сервиса. Для Authorization по умолчанию используется Bearer.</p>
          </details>
          {!!issues.length && <div className={'res-issues'+(tool.enabled?'':' res-incomplete')} role="status">
            <strong>Что осталось настроить</strong>
            <ul>{issues.map(issue=><li key={issue}>{issue}</li>)}</ul>
          </div>}
          <div className="row res-actions">
            <label className="res-check"><input type="checkbox" checked={tool.enabled}
              disabled={!tool.enabled&&!!issues.length}
              onChange={e=>update({enabled:e.target.checked},!e.target.checked&&activeLinks.length?'Отключены инструмент и связанные действия · '+activeLinks.length:undefined)}/>Включить действие</label>
            <button type="button" className="btn small danger" onClick={()=>{
              const warning=linked.length ? ' Связанные действия будут отключены, их ссылки на этот инструмент удалены ('+linked.length+').' : ''
              if (!window.confirm('Удалить инструмент «'+(tool.name||'без имени')+'» из черновика?'+warning)) return
              apply(removeTool(tools,tool),'Удалён инструмент «'+(tool.name||'без имени')+'»',tool.id)
              open('')
            }}><Trash2 size={14}/>Удалить</button>
          </div>
          <small className="muted">{missingBasics?'Для публикации кампании укажите имя и адрес даже у выключенного действия или удалите его.':tool.enabled?'Доступность сервиса здесь не проверяется. Привязку секрета проверяет сервер при публикации.':'Выключенное действие не будет использоваться при звонках.'}</small>
        </div>}
      </div>
    })}
  </section>
}

export default function Resources({config,change,mode}:Props & {mode:'knowledge'|'tools'}) {
  return mode==='knowledge'?<KnowledgePanel config={config} change={change}/>:<ToolPanel config={config} change={change}/>
}
