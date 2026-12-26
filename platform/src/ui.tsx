import {useEffect,useRef,type ReactNode} from 'react'
import {X,LoaderCircle} from 'lucide-react'
import type {CallStatus,PhoneStatus} from '../shared.ts'
import {newRequestId} from './request-id.ts'
export const api=async<T=any>(path:string,body?:unknown,signal?:AbortSignal):Promise<T>=>{
 const res=await fetch('/api/'+path,body===undefined?{cache:'no-store',signal}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
 const val=await res.json()
 if(!res.ok)throw Object.assign(Error(val.error||'Не удалось выполнить операцию'),{status:res.status})
 return val
}
export const err=(e:unknown)=>e instanceof Error?e.message:'Ошибка подключения'
export const uid=(prefix='v')=>prefix+'_'+newRequestId().slice(0,8)
export const phases:Record<CallStatus,string>={answered:'Ответили',busy:'Занято',queued:'В очереди',ringing:'Идёт вызов',failed:'Ошибка',no_answer:'Нет ответа',rejected:'Вызов отклонён',dialing:'Набор'}
export function pretty(d:string,zone?:string){return new Date(d).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',timeZone:zone})}
export function zoiperSetup(phone: PhoneStatus) {
 if(phone.vpnLocalOnly)return 'WireGuard пока доступен только внутри сервера. Для Zoiper нужен маршрут UDP до сервера.'
 return phone.vpnHost
   ? 'Включите WireGuard на iPhone. В Zoiper откройте учётную запись '+phone.extension+'@'+phone.vpnHost+' с транспортом TCP на порту 5060.'
   : 'Если профиль стенда включён в Linphone, отключите его без удаления. Откройте Zoiper на iPhone в той же сети Wi-Fi, что и Mac.'
}
export function sipClient(p:PhoneStatus){
 return p.registered&&(p.client==='Zoiper'||p.client==='Linphone')?p.client:'SIP-телефон'
}
export function lineStatus(p:PhoneStatus){
 if(p.transport==='t2')return p.busy?'Т2 · линия занята':p.online&&p.registered?'Т2 на связи':'Т2 недоступна'
 if(!p.online)return p.registered||/голосовой сервер/i.test(p.detail)?'Голосовой сервер отключён':'АТС недоступна'
 if(p.busy)return 'Линия занята'
 if(p.vpnLocalOnly&&!p.registered)return 'Только на сервере'
 return p.registered?sipClient(p)+' на связи':'SIP-телефон не в сети'
}
export function Dialog({title,children,onClose,wide=false,locked=false}:{title:string,children:ReactNode,onClose:()=>void,wide?:boolean,locked?:boolean}){
 const ref=useRef<HTMLDialogElement>(null)
 useEffect(()=>{const node=ref.current!;node.showModal();return()=>node.close()},[])
 return <dialog ref={ref} className={'modal'+(wide?' wide':'')} aria-label={title} onCancel={e=>{e.preventDefault();if(!locked)onClose()}} onClick={e=>{if(e.target===e.currentTarget&&!locked)onClose()}}>
 <div className="dialog-body"><div className="block-head"><h2>{title}</h2><button className="iconbtn" title="Закрыть" aria-label="Закрыть" disabled={locked} onClick={onClose}><X size={20}/></button></div>{children}</div></dialog>
}
export function Spin(){return <LoaderCircle size={17} className="spin"/>}
