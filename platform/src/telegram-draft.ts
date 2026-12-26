import {parsePhoneNumberFromString} from 'libphonenumber-js/max'
import type {Contact} from '../shared.ts'

type DraftContact = Pick<Contact,'status'|'phone'|'lastCallId'|'scheduled'|'callbackJob'|'result'>
type DraftOptions = {blocked:boolean,changed:boolean,stale:boolean,stage:string|null}

export function telegramContactPhone(contact:DraftContact,options:DraftOptions):string|null {
  if(options.blocked||options.changed||options.stale||options.stage==='nontarget'||
    contact.status!=='no_answer'||!contact.lastCallId||contact.scheduled||contact.callbackJob||
    contact.result?.conversationDeclined||contact.result&&contact.result.refusal!=='active')return null
  const raw=contact.phone.trim()
  if(raw.length>40||!/^\+?[0-9 ()-]+$/.test(raw))return null
  try{
    const phone=parsePhoneNumberFromString(raw,{defaultCountry:'RU',extract:false})
    return phone?.isValid()&&!phone.ext&&/^\+[1-9]\d{7,14}$/.test(phone.number)?phone.number:null
  }catch{return null}
}

export function telegramContactDraft(phone:string,company:string,confirmed:boolean) {
  const sender=company.trim()
  if(!confirmed||!/^\+[1-9]\d{7,14}$/.test(phone)||!sender||sender.length>80||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sender))return null
  const text=`Здравствуйте! Это отдел закупок «${sender}». Не дозвонились до вас. Если вы продаёте зерно, подскажите, когда удобно коротко созвониться? Если неактуально, так и напишите.`
  // Local client handoff, not a request from CRM to a remote host.
  // Telegram itself resolves the number, subject to the recipient's privacy settings.
  return {text,href:`tg://resolve?phone=${encodeURIComponent(phone.slice(1))}&text=${encodeURIComponent(text)}`}
}
