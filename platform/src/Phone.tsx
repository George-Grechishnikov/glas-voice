import {useEffect,useMemo,useRef,useState} from 'react'
import {CalendarClock,ChevronLeft,ChevronRight,CircleAlert,Clock3,Globe2,RefreshCw,Search,Server,ShieldCheck,Smartphone,UploadCloud} from 'lucide-react'
import type {Campaign,Config,Contact,PhoneStatus} from '../shared.ts'
import {campaignVoices,voiceName,withVoice,maleVoice,voiceProblem,voiceNotice} from '../shared.ts'
import {api,Dialog,err,phases,pretty,Spin} from './ui.tsx'
import {actionText,nextStep,permitted} from './activity.ts'
import './phone.css'

type Props={target?:'contacts'|'import',campaign:Campaign,config:Config,change:(p:Partial<Config>)=>void,contacts:Contact[],phone:PhoneStatus,refresh:()=>void}
type Part='line'|'hours'|'import'|'contacts'
type Job='check'|'preview'|'apply'|'plan'
type Preview={count:number,duplicates:number,invalid:number[],sample:Contact[]}
const tabs={all:'Все',scheduled:'По плану',paused:'На паузе',refused:'Отказы'}
const refused=(c:Contact)=>Boolean(c.result && c.result.refusal!=='active')
const pageSize=20
const cities:Record<string,string>={
 'Europe/Kaliningrad':'Калининград','Europe/Moscow':'Москва','Europe/Samara':'Самара',
 'Asia/Yekaterinburg':'Екатеринбург','Asia/Omsk':'Омск','Asia/Novosibirsk':'Новосибирск',
 'Asia/Krasnoyarsk':'Красноярск','Asia/Irkutsk':'Иркутск','Asia/Yakutsk':'Якутск',
 'Asia/Vladivostok':'Владивосток','Asia/Magadan':'Магадан','Asia/Kamchatka':'Петропавловск-Камчатский'
}
const zones=Array.from(new Set([...Object.keys(cities),'UTC',...(Intl.supportedValuesOf?.('timeZone')??[])]))

function localTime(zone:string, time:number){
 const parts=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(time)
 const p=Object.fromEntries(parts.map(part=>[part.type,part.value]))
 return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute
}
// Resolve a campaign wall time independently of the browser location. On a
// daylight saving transition, never silently move a time or choose a fold.
function instant(zone:string,value:string){
 const target=Date.parse(value+'Z')
 if(!Number.isFinite(target))throw Error('Выберите дату и время')
 const candidates=new Set<number>()
 for(const offset of [-86400000,0,86400000]){
  const t=target+offset
  const resolved=target+t-Date.parse(localTime(zone,t)+'Z')
  if(localTime(zone,resolved)===value)candidates.add(resolved)
 }
 if(candidates.size!==1)throw Error('В этот час меняется местное время. Выберите другой час.')
 const ms=[...candidates][0]
 if(ms<=Date.now())throw Error('Выберите время в будущем')
 return new Date(ms).toISOString()
}

export default function Phone(props:Props){
 return <PhonePage key={props.campaign.id} {...props}/>
}

function PhonePage({target,campaign,config,change,contacts,phone,refresh}:Props){
 const [expanded,setExpanded]=useState<Partial<Record<Part,boolean>>>({})
 useEffect(()=>{
  if(!target)return
  setExpanded(old=>({...old,[target]:true}))
  const timer=requestAnimationFrame(()=>document.querySelector('.ph-queue')?.scrollIntoView({block:'start'}))
  return ()=>cancelAnimationFrame(timer)
 },[target])
 const [job,setJob]=useState<Job>()
 const busy=!!job
 const [dragging,setDragging]=useState(false)
 const feedback=useRef<HTMLDivElement>(null)
 const [checked,setChecked]=useState<PhoneStatus>()
 const [error,setError]=useState<{job:Job,message:string}>()
 const [note,setNote]=useState('')
 const [query,setQuery]=useState('')
 const [tab,setTab]=useState<keyof typeof tabs>('all')
 const [page,setPage]=useState(0)
 const [plan,setPlan]=useState<Contact>()
 const [at,setAt]=useState('')
 const [upload,setUpload]=useState<{csv:string,name:string,result:Preview}>()
 const [now,setNow]=useState(Date.now)
 const picker=useRef<HTMLInputElement>(null)
 const settings=config.phone
 const patch=(fields:Partial<Config['phone']>)=>change({phone:{...settings,...fields}})
 const live=checked??phone
 const warning=voiceProblem(settings.voice,live)
 const notice=voiceNotice(settings.voice)
 // A successful SIP query can precede a failure of the voice service.
 const pbx=live.online||live.registered||/голосовой сервер/i.test(live.detail)
 const state=!pbx?'АТС недоступна':!live.online?'Голосовой сервер отключён':live.busy?'Линия занята':!live.registered?'Linphone не в сети':'Linphone на связи'
 const guidance=!pbx?'Запустите локальную АТС на Mac.'
  :!live.online?'Перезапустите голосовой сервер на Mac.'
  :live.busy?'Дождитесь окончания разговора.'
  :!live.registered?'Откройте Linphone на iPhone в той же сети Wi-Fi, что и Mac. Затем обновите статус.'
  :!campaign.version?'Для тестового звонка опубликуйте кампанию.':''
 const zone=campaign.version?campaign.config.phone.timezone:settings.timezone
 const clock=localTime(settings.timezone,now).slice(-5)
 const overnight=settings.start>settings.end
 const working=overnight?clock>=settings.start||clock<settings.end:clock>=settings.start&&clock<settings.end
 const numbers=Array.from(new Set([...live.callerIds,settings.callerId]))
 useEffect(()=>setChecked(undefined),[phone])
 useEffect(()=>{if(error)feedback.current?.focus()},[error])
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),15000);return()=>clearInterval(timer)},[])
 const rows=useMemo(()=>contacts.filter(c=>c.campaignId===campaign.id).sort((a,b)=>
   !a.scheduled?Number(!!b.scheduled):!b.scheduled?-1:Date.parse(a.scheduled)-Date.parse(b.scheduled)
 ),[contacts,campaign.id])
 const groups=useMemo(()=>({
  all:rows,scheduled:rows.filter(c=>c.scheduled&&!refused(c)),paused:rows.filter(c=>c.paused&&!refused(c)),refused:rows.filter(refused)
 }),[rows])
 const found=useMemo(()=>{
  const search=query.trim().toLowerCase().replace(/[\s()-]/g,'')
  return groups[tab].filter(c=>!search||[c.company,c.phone].some(s=>s.toLowerCase().replace(/[\s()-]/g,'').includes(search)))
 },[query,groups,tab])
 const pages=Math.max(1,Math.ceil(found.length/pageSize))
 const current=Math.min(pages-1,page)
 function clear(){setError(undefined);setNote('')}
 function reset(){setPage(0);setTab('all');setQuery('')}
 async function run(job:Job,action:()=>Promise<void>){
  if(busy)return
  clear();setJob(job)
  try{await action()}catch(e){
   setError({job,message:e instanceof TypeError?'Нет связи с платформой. Проверьте подключение и повторите попытку.':err(e)})
  }finally{setJob(undefined)}
 }
 function check(){
  void run('check',async()=>{
   const fresh=await api<PhoneStatus>('phone')
   setChecked(fresh)
   refresh()
  })
 }
 function showFile(){
  clear()
  picker.current?.click()
 }
 function read(file?:File){
  void run('preview',async()=>{
   if(!file)throw Error('Перетащите один файл CSV. Несколько файлов можно добавить по очереди.')
   if(!/\.csv$/i.test(file.name))throw Error('Сохраните таблицу в формате CSV с кодировкой UTF-8 и выберите её снова.')
   if(file.size>9*1024*1024)throw Error('Файл слишком большой. Разделите его на части.')
   let csv:string
   try{csv=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())}
   catch{throw Error('Сохраните CSV в кодировке UTF-8 и повторите загрузку.')}
   if(!csv.trim()||csv.includes('\0'))throw Error('Добавьте столбец «Телефон» и хотя бы один контакт в CSV.')
   if(csv.length>5_000_000)throw Error('В файле больше 5 млн символов. Разделите таблицу на несколько файлов CSV.')
   const result=await api<Preview>('campaigns/'+campaign.id+'/import',{csv,apply:false})
   setUpload({csv,name:file.name,result})
  })
 }
 function apply(){
  if(!upload)return
  void run('apply',async()=>{
   const result=await api<Preview>('campaigns/'+campaign.id+'/import',{csv:upload.csv,apply:true})
   setUpload(undefined)
   setExpanded(old=>({...old,import:false,contacts:true}))
   reset()
   setNote('Добавлено контактов — '+result.count+'. Дубликатов — '+result.duplicates+'. Пропущено строк с ошибками — '+result.invalid.length+'.')
   refresh()
  })
 }
 function openPlan(c:Contact){
  clear()
  setAt(c.scheduled?localTime(zone,Date.parse(c.scheduled)):'')
  setPlan(c)
 }
 function savePlan(remove:boolean){
  if(!plan)return
  void run('plan',async()=>{
   const scheduled=remove?null:instant(zone,at)
   await api('contacts/'+plan.id+'/plan',{scheduled})
   setPlan(undefined)
   setNote(scheduled?'Время сохранено. Контакт на паузе.':'План отменён. Контакт на паузе.')
   refresh()
  })
 }
 function sectionToggle(part:Part,title:string,value:string){
  return <button type="button" className="ph-toggle" aria-expanded={!!expanded[part]} aria-controls={'ph-'+part}
   disabled={part==='import'&&job==='preview'} onClick={()=>setExpanded(old=>({...old,[part]:!old[part]}))}>
   <span>{title}</span><small>{value}</small><ChevronRight size={17} aria-hidden="true"/>
  </button>
 }
 const alert=error?<div className="ph-alert" role="alert" ref={feedback} tabIndex={-1}><CircleAlert size={17}/><span>{error.message}</span></div>:null
 return <div className="ph-wrap stack">
  <div className="ph-layout">
   <section className="panel ph-line">
    <div className="ph-between">
     <h3>Подключение</h3>
     <span className="ph-summary ph-signal" data-online={live.online&&live.registered&&!live.busy} role="status">{state}</span>
     <button type="button" className="btn small ph-refresh" aria-label="Обновить статус линии" onClick={check} disabled={busy}>{job==='check'?<Spin/>:<RefreshCw size={15}/>}Обновить</button>
    </div>
    {error?.job==='check'?alert:guidance&&<p className="ph-fine">{guidance}</p>}
    {warning&&<p className="ph-alert" role="status">{warning}</p>}
    {sectionToggle('line','Линия',settings.callerId+' · '+voiceName(settings.voice))}
    <div className="ph-reveal" id="ph-line">
    <div className="ph-network" aria-live="polite" aria-busy={job==='check'}>
     <div className="ph-link">
      <span className="ph-icon"><Server size={18}/></span>
      <span>Локальная АТС</span><span className="ph-signal" data-online={pbx}>{pbx?'На связи':'Недоступна'}</span>
     </div>
     <div className="ph-link">
      <span className="ph-icon"><Smartphone size={19}/></span>
      <span>Linphone<small>sip:{live.extension}</small></span><span className="ph-signal" data-online={live.registered&&!live.busy}>{!pbx?'Нет данных':live.busy?'Занято':live.registered?'На связи':'Не в сети'}</span>
     </div>
    </div>
    <label className="field"><span>Исходящая линия</span>
     <select value={settings.callerId} onChange={e=>patch({callerId:e.target.value})}>
      {numbers.map(n=><option key={n} value={n} disabled={!live.callerIds.includes(n)}>{n}</option>)}
     </select>
    </label>
    <label className="field"><span>Голос менеджера</span>
     <select value={settings.voice??'marin'} aria-describedby={notice?'voice-notice':undefined}
      onChange={e=>{
       const voice=campaignVoices.find(v=>v===e.target.value)
       if(voice)change({phone:withVoice(settings,voice,campaign.draft.phone)})
      }}>
      {campaignVoices.map(v=><option key={v} value={v}>{voiceName(v)} · {maleVoice(v)?'мужской':'женский'}</option>)}
     </select>
    </label>
    {notice&&<p id="voice-notice" className="ph-fine">{notice}</p>}
    </div>
   </section>
   <section className="panel ph-settings">
    {sectionToggle('hours','Расписание',settings.start&&settings.end?settings.start+'–'+settings.end:'Укажите время')}
    <div className="ph-reveal" id="ph-hours">
    <div className="block-head"><div><h3>Расписание</h3></div>
     <span className={'ph-clock'+(working?' ph-open':'')}><Clock3 size={14}/>{clock} · {working?'Рабочее время':'Вне расписания'}</span>
    </div>
    <div className="ph-grid">
     <label className="field"><span>Часовой пояс</span>
      <select value={settings.timezone} onChange={e=>patch({timezone:e.target.value})}>{[...new Set([settings.timezone,...zones])].map(z=><option key={z} value={z}>{cities[z]??z.replaceAll('_',' ')}</option>)}</select>
     </label>
     {(['start','end'] as const).map(k=><label key={k} className="field"><span>{k==='start'?'Начало':'Конец'} окна</span>
      <input type="time" required value={settings[k]} onChange={e=>patch({[k]:e.target.value})}/></label>)}
     <label className="field"><span>Повтор вечером</span><input type="time" required value={settings.evening} onChange={e=>patch({evening:e.target.value})}/></label>
     <label className="field"><span>Попыток всего</span><input type="number" min={1} max={10} required value={settings.attempts||''} onChange={e=>patch({attempts:Number(e.target.value)})}/></label>
     <label className="field"><span>Интервал, мин</span><input type="number" min={1} max={43200} required value={settings.interval||''} onChange={e=>patch({interval:Number(e.target.value)})}/></label>
    </div>
    {(!settings.start||!settings.end||settings.start===settings.end||!settings.evening)?<div className="ph-alert">Укажите разные границы окна и время вечернего повтора.</div>:
     overnight?<p className="ph-fine">Окно завершится на следующие сутки.</p>:null}
    {(!Number.isInteger(settings.attempts)||settings.attempts<1||settings.attempts>10||!Number.isInteger(settings.interval)||settings.interval<1||settings.interval>43200)&&
     <div className="ph-alert">Укажите от 1 до 10 попыток и интервал от 1 до 43 200 минут целым числом.</div>}
    </div>
   </section>
  </div>
  <section className="panel ph-queue">
   <div className="block-head"><div><h3>Очередь контактов <span className="ph-count">{rows.length}</span></h3>
    {rows.length>0&&<p>Часовой пояс кампании · {cities[zone]??zone}</p>}</div>
    <span className="ph-protect"><ShieldCheck size={16}/>Внешние звонки отключены</span>
   </div>
   {sectionToggle('import','Импорт контактов','CSV')}
   <div className="ph-reveal" id="ph-import">
   <input type="file" ref={picker} hidden accept=".csv,text/csv" onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)read(f)}}/>
   {error?.job==='preview'&&alert}
   <button type="button" className="ph-drop" data-dragging={dragging} aria-busy={job==='preview'} aria-disabled={busy} onClick={()=>{if(!busy)showFile()}}
    onDragEnter={e=>{e.preventDefault();if(!busy&&e.dataTransfer.types.includes('Files'))setDragging(true)}}
    onDragOver={e=>{e.preventDefault();e.dataTransfer.dropEffect=busy?'none':'copy'}}
    onDragLeave={()=>setDragging(false)}
    onDrop={e=>{
     e.preventDefault();setDragging(false)
     if(!busy)read(e.dataTransfer.files.length===1?e.dataTransfer.files[0]:undefined)
    }}>
    <span className="ph-upload-icon">{job==='preview'?<Spin/>:<UploadCloud size={24}/>}</span>
    <span className="ph-drop-text">
     <strong>{job==='preview'?'Проверяем контакты…':dragging?'Отпустите файл для проверки':'Перетащите сюда файл CSV'}</strong>
     <span>Нужен столбец «Телефон». UTF-8, до 20 000 контактов.</span>
    </span>
    <span className="ph-choose">{job==='preview'?'Проверка…':'Выбрать файл'}</span>
   </button>
   <p className="ph-fine ph-help">Сначала проверьте список. Импорт не запустит звонки.</p>
   </div>
   {note&&<div className="ph-note" role="status">{note}</div>}
   {rows.length>0&&<>
    {sectionToggle('contacts','Очередь',String(rows.length))}
    <div className="ph-reveal" id="ph-contacts">
    <div className="ph-tools">
     <div className="ph-tabs" role="group" aria-label="Фильтр очереди">{(Object.keys(tabs) as (keyof typeof tabs)[]).map(k=>
      <button key={k} aria-pressed={tab===k} onClick={()=>{setTab(k);setPage(0)}}>{tabs[k]} <span>{groups[k].length}</span></button>)}</div>
     <label className="ph-search"><Search size={16}/><input type="search" value={query} onChange={e=>{setQuery(e.target.value);setPage(0)}} aria-label="Поиск по телефону или компании" placeholder="Телефон или компания"/></label>
    </div>
    <div className="ph-items">
     <div className="ph-entry ph-head"><span>Контакт</span><span>Статус и шаг</span><span>Попыток</span><span>Время контакта</span><span/></div>
     {found.slice(current*pageSize,(current+1)*pageSize).map(c=>{
      const blocked=refused(c)
      const step=nextStep(c)
      const active=!!c.scheduled&&permitted(campaign,c)&&c.phone==='sip:'+phone.extension
      const limit=campaign.config.phone.attempts
      const exhausted=c.attempts>=limit&&step==='manager_review'&&['busy','no_answer'].includes(c.status)
      return <div key={c.id} className="ph-entry">
       <div className="ph-id"><b>{c.company||c.phone}</b>{c.company&&<small>{c.phone}</small>}</div>
       <div className="ph-time"><span className={'ph-state'+(blocked?' ph-blocked':active&&!campaign.paused?' ph-open':'')}>{phases[c.status]}</span>
        {step&&<small>{actionText[step]}</small>}
       </div>
       <span className="ph-tries"><small>Попыток </small>{c.attempts}{!!campaign.version&&' / '+limit}</span>
       <div className="ph-time">{c.scheduled?<time dateTime={c.scheduled}>{pretty(c.scheduled,zone)}</time>:'Не назначено'}
        <small>{blocked?(c.result?.refusal==='refused_non_target'?'Нецелевой · дозвон запрещён':'Не звонить'):
          exhausted?'Лимит попыток исчерпан':campaign.paused?'Кампания на паузе':active?'Автоповтор разрешён':
          c.scheduled||c.status==='queued'?'На паузе':'Без автоповтора'}</small>
       </div>
       <button className="btn small ph-plan" onClick={()=>openPlan(c)} disabled={busy||blocked||['ringing','dialing'].includes(c.status)} title={blocked?'Контакт отказался от звонков':'Настроить время'}><CalendarClock size={15}/>{c.scheduled?'Изменить':'Назначить'}</button>
      </div>
     })}
    </div>
    {!found.length?<div className="ph-blank"><h3>Контакты не найдены</h3><button className="btn small" onClick={reset}>Сбросить фильтры</button></div>:null}
    {pages>1&&<div className="ph-pages"><button className="iconbtn" aria-label="Назад" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft size={17}/></button>{current+1} из {pages}<button className="iconbtn" aria-label="Далее" disabled={current>=pages-1} onClick={()=>setPage(current+1)}><ChevronRight size={17}/></button></div>}
    </div>
   </>}
  </section>
  {plan&&<Dialog title="Время контакта" locked={busy} onClose={()=>{setPlan(undefined);clear()}}>
   <div className="stack ph-dialog"><b>{plan.company||plan.phone}</b>
    <label className="field"><span>Дата и время</span><input type="datetime-local" value={at} min={localTime(zone,Date.now())} onChange={e=>setAt(e.target.value)}/></label>
    <span className="ph-protect"><Globe2 size={16}/>{cities[zone]??zone}</span>
    <p className="ph-fine">Контакт останется на паузе. Автоповтор отключится.</p>
    {alert}<div className="ph-actions">{plan.scheduled&&<button className="btn danger" disabled={busy} onClick={()=>savePlan(true)}>Отменить план</button>}
     <button className="btn primary" disabled={busy||!at} onClick={()=>savePlan(false)}>{busy&&<Spin/>}Сохранить время</button>
    </div></div>
  </Dialog>}
  {upload&&<Dialog title="Проверка CSV" locked={busy} onClose={()=>{setUpload(undefined);clear()}}>
   <div className="stack ph-dialog">
    <b>{upload.name}</b>
    <div className="ph-preview">{[['Новых',upload.result.count],['Дубликатов',upload.result.duplicates],['С ошибками',upload.result.invalid.length]].map(([l,n])=><div key={l}><b>{n}</b>{l}</div>)}</div>
    {!!upload.result.invalid.length&&<div className="ph-alert">Проверьте строки {upload.result.invalid.slice(0,20).join(', ')}{upload.result.invalid.length>20?'…':''}. Они будут пропущены.</div>}
    {upload.result.sample.length?<div><strong>Первые контакты</strong>{upload.result.sample.map(c=><div className="ph-sample" key={c.id}><span>{c.company||'—'}</span><b>{c.phone}</b></div>)}</div>:<div>Нет новых номеров для импорта.</div>}
    <p className="ph-fine">Контакты будут на паузе. Внешние звонки отключены.</p>
    {alert}<div className="ph-actions">
     <button className="btn" disabled={busy} onClick={()=>{setUpload(undefined);clear()}}>Отмена</button>
     <button className="btn primary" disabled={busy||!upload.result.count} onClick={apply}>{busy&&<Spin/>}Добавить в очередь</button>
    </div>
   </div>
  </Dialog>}
 </div>
}
