import type {Campaign,Contact,PhoneStatus} from '../shared.ts'
import {permitted} from './activity.ts'

export function localTime(zone:string, time:number){
 const parts=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(time)
 const p=Object.fromEntries(parts.map(part=>[part.type,part.value]))
 return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute
}
// Resolve a campaign wall time independently of the browser location. On a
// daylight saving transition, never silently move a time or choose a fold.
export function instant(zone:string,value:string){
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

export function workingAt(zone:string,start:string,end:string,at:number){
 const value=localTime(zone,at).slice(-5)
 return start>=end?value>=start||value<end:value>=start&&value<end
}

type PlanState={label:string,reason?:string,mode:'blocked'|'waiting'|'dialing'|'paused'|'idle'}
// Labels distinguish a caller's request, a paused date and an armed attempt.
// Eligibility at the instant of dial is checked again by the server.
export function queueState(c:Campaign,p:Contact,blocked:boolean,sip:PhoneStatus,now=Date.now()):PlanState {
 const {start,end,timezone,attempts}=c.config.phone
 if(blocked||p.result&&p.result.refusal!=='active')return {mode:'blocked',label:'Набор запрещён',
   reason:p.result?.refusal==='refused_non_target'?'Нецелевой контакт':'Стоп-лист'}
 if(['dialing','ringing'].includes(p.status))return {mode:'dialing',label:'Идёт вызов'}
 const paused=(reason:string):PlanState=>({label:'На паузе',reason,mode:'paused'})
 if(p.result?.conversationDeclined)return paused('Собеседник завершил разговор')
 if(p.attempts>=attempts&&(p.scheduled||p.status==='busy'||p.status==='no_answer'))return paused('Лимит попыток исчерпан')
 if(!p.scheduled)return p.status==='queued'?paused('Ожидает запуска'):{mode:'idle',label:'Без автоповтора'}
 const time=Date.parse(p.scheduled)
 if(!Number.isFinite(time))return paused('Проверьте время')
 if((p.callbackJob||p.paused)&&time+60_000<=now)return paused('Время прошло')
 if(p.callbackJob?.hold)return paused(p.callbackJob.hold)
 if(p.retryJob&&(p.retryJob.scheduled!==p.scheduled||p.retryJob.callId!==p.lastCallId)||
    p.callbackJob&&p.callbackJob.callId!==p.lastCallId)return paused('Нужно обновить план')
 if(!workingAt(timezone,start,end,time))return paused('Вне рабочего окна')
 if(sip.transport==='t2')return paused('Автодозвон через Т2 отключён')
 if(p.phone!=='sip:labuser')return paused('Внешний набор отключён')
 if(p.authorizedVersion&&p.authorizedVersion!==c.version)return paused('Версия кампании изменилась')
 if(c.paused)return paused('Кампания на паузе')
 if(!permitted(c,p))return paused(p.planOverride?'Время задано вручную':'Нет разрешения на набор')
 const reason=!sip.online?'АТС недоступна':!sip.registered?'SIP-телефон не в сети':sip.busy?'Линия занята':undefined
 return {label:'В очереди',mode:'waiting',reason}
}
