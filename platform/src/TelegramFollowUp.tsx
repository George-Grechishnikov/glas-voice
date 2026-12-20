import {useState} from 'react'
import {telegramContactDraft} from './telegram-draft.ts'

export function TelegramFollowUp({phone}:{phone:string}){
  const [company,setCompany]=useState('')
  const [confirmed,setConfirmed]=useState(false)
  const draft=telegramContactDraft(phone,company,confirmed)
  return <details className="qp-request">
    <summary>Написать в Telegram после недозвона</summary>
    <label className="field"><span>Как представить отправителя</span>
      <input maxLength={80} value={company} placeholder="Название вашей компании"
        onChange={e=>{setCompany(e.target.value);setConfirmed(false)}}/>
    </label>
    <label className="check"><input type="checkbox" checked={confirmed}
        onChange={e=>setConfirmed(e.target.checked)}/>
      Проверил номер и согласие на связь в Telegram
    </label>
    {draft?<><p className="qp-fine">{draft.text}</p>
      <a className="qp-tg-open" href={draft.href} referrerPolicy="no-referrer">Открыть черновик в Telegram</a>
    </>:null}
    <small>Telegram откроется под активным аккаунтом. Сверьте профиль перед отправкой. Если номер скрыт настройками, чат может не открыться. Из CRM ничего не отправляется.</small>
  </details>
}
