import {useState} from 'react'
import {CalendarClock, CircleAlert} from 'lucide-react'
import {voiceName,type Campaign,type Contact,type PhoneStatus} from '../shared.ts'
import {api,Dialog,err,pretty,Spin} from './ui.tsx'
import {stageId} from './activity.ts'
import {instant,localTime,queueState,workingAt} from './queue.ts'
import {TelegramFollowUp} from './TelegramFollowUp.tsx'
import {telegramContactPhone} from './telegram-draft.ts'
import './queue.css'

type Props={
  initial:Contact, live?:Contact, campaign:Campaign, phone:PhoneStatus, blocked:boolean,
  onClose:()=>void, onSaved:(message:string,updated:Contact)=>void,
  // Moving a card and explicitly authorising a call are separate operations.
  requestedAt?:string
  move?:{to:string|null}
}
const revision=(p:Contact)=>p.stageUpdatedAt??p.stageOverride?.updatedAt??null
export function ContactPlan({initial:p,live,campaign,phone,blocked,onClose,onSaved,move,requestedAt}:Props){
  const [version]=useState(campaign.version)
  const {timezone:zone,start,end,attempts}=campaign.config.phone
  const old=stageId(p)
  const [stage,setStage]=useState<string|null>(move?move.to:old)
  const [savedAt]=useState(()=>{
    const time=p.scheduled?Date.parse(p.scheduled):NaN
    return Number.isFinite(time)?localTime(zone,time):''
  })
  // A recovered request is a suggestion. Only an explicit save creates a plan.
  const [at,setAt]=useState(()=>{
    if(p.scheduled||!requestedAt||blocked||move)return savedAt
    const requested=Date.parse(requestedAt)
    return requested>Date.now()?localTime(zone,requested):''
  })
  const [arm,setArm]=useState(false)
  const [review,setReview]=useState(false)
  const [confirm,setConfirm]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const changed=!!move&&stage!==old
  const stamp=at?Date.parse(at+'Z'):NaN
  const later=changed&&(stage==='later'||stage==='evening')
  const noTime=later&&(!at||at<=localTime(zone,Date.now()))
  const stop=changed&&stage==='nontarget'
  const wrongOffer=changed&&stage==='offer'&&(!p.result?.items.length||p.status!=='answered')
  const outside=!!at&&Number.isFinite(stamp)&&!workingAt('UTC',start,end,stamp)
  const stale=!live||live.lastCallId!==p.lastCallId||live.scheduled!==p.scheduled||revision(live)!==revision(p)||
    stageId(live)!==old||live.paused!==p.paused||live.authorizedVersion!==p.authorizedVersion||
    version!==campaign.version||['dialing','ringing'].includes(live.status)
  const telegramPhone=live?telegramContactPhone(live,{blocked,stale,changed,stage:old}):null
  const job=p.callbackJob
  const request=job&&job.callId===p.lastCallId?job:
    requestedAt&&p.lastCallId?{callId:p.lastCallId,requestedAt}:undefined
  const canArm=phone.transport!=='t2'&&!changed&&!p.result?.conversationDeclined&&!!job&&job.callId===p.lastCallId&&
    ['giga','giga-speechkit'].includes(job.route)&&p.phone==='sip:labuser'&&p.phone==='sip:'+phone.extension&&
    p.attempts<attempts&&!campaign.paused&&!blocked&&!stale
  const invalid=busy||stale||blocked||wrongOffer||(stop&&!confirm)||(noTime&&!review)||
    (arm&&(!canArm||outside))||(!changed&&(!at||at===savedAt&&!arm&&p.paused))||
    (changed&&!stop&&!noTime&&!at&&!!p.scheduled)
  const state=queueState(campaign,p,blocked,phone)
  const issue=blocked?'Номер в стоп-листе. Изменения недоступны.':stale?'Карточка изменилась. Откройте её заново.':
    wrongOffer?'Нужна подтверждённая позиция из последнего разговора. Проверьте запись.':
    error
  async function save(remove=false){
    if(busy||blocked||stale||!remove&&invalid)return
    setBusy(true);setError('')
    try{
      const data={previous:p.scheduled,callId:p.lastCallId,version,previousStageId:old,previousStageAt:revision(p)}
      const updated=await api<Contact>('contacts/'+p.id+'/plan',{
        ...data,
        ...(remove?{scheduled:null}:changed?{
          stageId:stage,
          ...(stop?{confirmNonTarget:true}:noTime?{reviewWithoutTime:true}:
             at&&at!==savedAt?{scheduled:instant(zone,at)}:{})
        }:{scheduled:!arm&&at===savedAt?p.scheduled:instant(zone,at),authorizeCallback:arm})
      })
      const message=remove?'План отменён':stop?'Нецелевой контакт. Набор остановлен':
        arm?'Один перезвон разрешён':updated.scheduled?'План сохранён на паузе':noTime?'Этап изменён. Время нужно уточнить':'Этап изменён'
      if(typeof BroadcastChannel==='function'){
        const channel=new BroadcastChannel('glas-queue')
        channel.postMessage('refresh')
        channel.close()
      }
      onSaved(message,updated)
    }catch(e){setError(err(e));setBusy(false)}
  }
  return <Dialog title={move?'Изменить этап':'Время контакта'} onClose={onClose} locked={busy}>
    <form className="qp-form" onSubmit={e=>{e.preventDefault();void save()}}>
      <div className="qp-identity"><strong>{p.company||p.phone}</strong>
       <small>{p.company&&p.phone+' · '}Попыток {p.attempts} из {attempts}</small>
      </div>
      {move&&<label className="field"><span>Этап воронки</span>
        <select value={stage??''} disabled={busy} onChange={e=>{
          setStage(e.target.value||null);setConfirm(false);setReview(false);setArm(false);setError('')
        }}>
          {campaign.config.stages.map(k=><option key={k.id} value={k.id}>{k.label}</option>)}
          <option value="">Без этапа · на проверку</option>
        </select>
      </label>}
      {stop?<label className="check"><input type="checkbox" checked={confirm} disabled={busy} onChange={e=>setConfirm(e.target.checked)}/>
        Проверил разговор. Контакт не занимается производством или продажей сельхозпродукции. Отменить все планы и запретить звонки на этот номер во всех кампаниях.
      </label>:<>
        {request&&<section className="qp-request">
          <b>Просьба на {pretty(request.requestedAt,zone)}</b>
          {p.result?.evidence?.callback?.quote&&<div>{[...p.result.evidence.callback.related??[],p.result.evidence.callback].map((q,i)=>
            <a key={i} href={'#history/'+request.callId+'/'+q.ms} onClick={onClose}>«{q.quote}» ↗ </a>)}</div>}
          <span>{requestedAt ? Date.parse(requestedAt)<=Date.now() ?
            'Это время уже прошло. Выберите новый срок.' : 'В очереди нет записи. Проверьте предложенное время.' :
            state.label+(state.reason?' · '+state.reason:'')}</span>
        </section>}
        <label className="field"><span>{move?'Следующий звонок':'Дата и время'}{move&&!later&&!p.scheduled?' · необязательно':''}</span>
          <input type="datetime-local" value={at} disabled={busy} onChange={e=>{
            setAt(e.target.value);setReview(false);setArm(false);setError('')
          }}/>
        </label>
        <small className="qp-hours"><CalendarClock size={15}/>{zone} · {start}–{end}</small>
        {p.scheduled&&!savedAt&&!at&&<p className="qp-warn" role="alert">
          В плане некорректная дата. Укажите новое время или отмените план{move?' в «Время контакта»':''}.
        </p>}
        {outside&&<p className="qp-warn">Время вне рабочего окна. Автодозвон недоступен.</p>}
        {noTime?<label className="check"><input type="checkbox" checked={review} disabled={busy} onChange={e=>setReview(e.target.checked)}/>
          Время не согласовано. Снять прежний план и передать контакт на проверку без звонка.</label>:
         changed&&savedAt&&!at?<p className="qp-warn">Для отмены плана откройте «Время контакта».</p>:
         canArm&&at&&!outside&&<label className="check"><input type="checkbox" checked={arm} disabled={busy} onChange={e=>setArm(e.target.checked)}/>
           Разрешаю один перезвон в согласованное время голосом «{voiceName(job.voice)}». Подтверждаю согласие участников на запись, передачу текста и сценария в GigaChat{job.route==='giga-speechkit'?' и речи в SpeechKit':''} и расходы.
         </label>}
        {!noTime&&<p className="qp-fine">{arm?'Набор только в выбранную минуту.':
          p.retryJob?'Сохранение отменит автоматический повтор. Новое время останется на паузе.':
          changed&&p.scheduled?'При смене этапа план встанет на паузу.':
          changed&&!at?'Результат разговора останется в журнале. Звонок не назначится.':
          'Время сохранится на паузе. Автоматического набора не будет.'}</p>}
      </>}
      {telegramPhone&&!move&&!busy&&<TelegramFollowUp key={p.lastCallId??p.id} phone={telegramPhone}/>}
      {issue&&<p className="qp-warn" role="alert"><CircleAlert size={16}/>{issue}</p>}
      <div className="qp-actions">
        {p.scheduled&&!move&&<button type="button" className="btn danger" disabled={busy||stale||blocked} onClick={()=>void save(true)}>Отменить план</button>}
        <button type="submit" className={'btn '+(stop?'danger':'primary')} disabled={invalid}>{busy&&<Spin/>}
          {stop?'Запретить звонки':changed?'Сохранить этап':arm?'Назначить перезвон':at===savedAt&&!!at&&!p.paused?'Поставить на паузу':'Сохранить время'}
        </button>
      </div>
    </form>
  </Dialog>
}
