import type {Line} from '../shared.ts'
import {norm} from './analysis-language.ts'

// Keep separate sentences: a question about the caller's identity must not
// swallow an instruction that follows it. Never take a quoted script as one.
const reported=/(?:^| )(?:если|почему|зачем|когда вы|как сказать|что значит|например|цитирую|допустим|представим|слова|фраза|фразу|не (?:говорил|просил|сказал|требовал|хотел|нужно говорить|надо говорить)[аи]?|(?:он|она|они|вы|ты|мне|нам|меня|нас) (?:же |уже )?(?:сказал|говорил|просил|говорит|просят|попросил)\p{L}*)(?: |$)/u
const selfRequest=/(?:^| )(?:я|мы) (?:же |уже |вам )*(?:просил[аи]?|прошу|просим|говорил[аи]?|сказал[аи]?)\s*[:,—-]?\s*$/u
function statements(text:string){
  const raw=norm(text)
  return raw.replace(/«[^»]*»|"[^"]*"|„[^“]*“|“[^”]*”|‘[^’]*’/gu,
      (quote,at)=>selfRequest.test(raw.slice(0,at))?quote.slice(1,-1):' ')
    .split(/(?<=[.!?;])/u)
    .filter(part=>!part.includes('?')||/(?:можете|можно|не могли бы) /u.test(part))
    .map(part=>part.replace(/[^\p{L}\p{N}]+/gu,' ').replace(/(?<!\p{L})пожалуйста(?!\p{L})/gu,'').replace(/ +/gu,' ').trim()
      .replace(/ (?:до свидания|до встречи|до связи|всего доброго|всего хорошего|спасибо)(?: тогда| вам)?$/u,''))
    .filter(s=>s&&!reported.test(s))
}

// Removal concerns the caller or their number, not a crop, an offer, or
// permission to send a message through a particular channel.
const remove=/(?:^| )(?<!не )(?:удалите|уберите|исключите|вычеркните|снимите|(?:прошу|просим|можете) (?:удалить|убрать|исключить))(?: (?:меня|нас|(?:мой |наш |этот )?(?:номер|телефон)))? из (?:вашей |вашего |своего |своей )?(?:списка обзвона|обзвона|базы|списка(?:$| (?:номеров|контактов|звонков)))(?: |$)/u
const eraseNumber=/(?:^| )(?<!не )(?:удалите|уберите|исключите|вычеркните|(?:прошу|просим|можете) (?:удалить|убрать|вычеркнуть)) (?:мой |наш |этот )?(?:номер|телефон)(?: телефона)?$/u
const withdraw=/(?:^| )(?<!не )(?:(?:отзываю|отзываем) (?:свое )?согласие на (?:телефонные )?(?:звонки|обзвон)|(?:добавьте|внесите|занесите) (?:меня|нас|(?:мой |наш |этот )?номер) в (?:стоп ?лист|черный список))(?: |$)/u
const ban=/(?:^| )не (?:надо |нужно |стоит |вздумайте )?(?:мне |нам |меня |нас |сюда |больше |никогда |вообще )*(?:(?:звони|перезвони)(?:те|ть)?|беспокоить|(?:перезванива|набира|названива|беспоко)й(?:те)?|набирать|перезванивать|названивать|связываться|связывайтесь|связывайся)(?: |$)/u
const noMoreCalls=/(?:^| )(?:(?:больше )?никаких (?:ваших )?звонков|(?:прошу|просим|давайте) (?:дальше )?без (?:телефонных )?звонков|(?:прекратите|перестаньте|хватит) (?:меня |нас )?беспокоить|не (?:хочу|желаю) (?:больше )?(?:получать )?от вас звонков)($| )/u
const otherRecipient=/(?:звоните|звонить|перезванивайте|набирайте|беспокойте|беспокоить) (?:ему|ей|им|его|ее|их|директор[уа]|бухгалтер[уа]|агроном[уа]|менеджер[уа])(?: |$)/u
const stopCalls=/(?:^| )(?<!не )(?:(?:прекратите|перестаньте|хватит|запрещаю) (?:мне |нам |сюда )?(?:звонить|названивать|звонки|перезванивать)|не (?:хочу|желаю) (?:больше )?(?:(?:ваших )?звонков|получать (?:ваши )?звонки|чтобы вы (?:мне |нам )?(?:больше )?звонили)|(?:звонить|перезванивать|беспокоить|набирать) (?:мне |нам |сюда |больше |никогда )*не (?:надо|нужно|стоит))(?: |$)/u
const limited=/(?:^| )(?:сегодня|вечер\p{L}*|утр\p{L}*|днем|ночью|ночам|завтра|послезавтра|сейчас|пока|позже|потом|выходн\p{L}*|будням|понедельник|вторник|среду|четверг|пятниц\p{L}*|суббот\p{L}*|воскресен\p{L}*|недел\p{L}*|после|до (?!свидания|встречи|связи)[\p{L}\d]+|раньше|позднее|вместо|в (?:\d+|это время)|лучше (?:в|на)|так (?:часто|рано|поздно))(?: |$)/u
const callback=/(?:^| )(?<!не )(?<!опять )(?<!снова )(?:(?:пере|по)?звони(?:те)?|набер(?:и|ите)|созвонимся|(?:я |мы )?сам(?:а|и)? (?:перезвоню|позвоню|наберу|наберем|позвоним|перезвоним)|(?:можете|можно|давайте|не могли бы) (?:вы )?(?:мне |нам )?(?:(?:пере|по)?звонить|набрать|созвониться))(?: |$)/u

// A direct dismissal ends this conversation only. Mere swearing, a
// farewell, lack of grain or unwillingness to quote a price is insufficient.
const dismiss=/(?:^| )(?<!не )(?:(?:отстань(?:те)?|отвяжи(?:сь|тесь)|отвали(?:те)?|от[ъь]?еб(?:ись|итесь))(?: от (?:меня|нас))?|оставь(?:те)? (?:меня|нас) в покое|(?:положи(?:те)?|клади(?:те)?) трубку)(?: уже)?$/u
const finish=/(?:^| )(?<!не )(?:(?:закончим|завершим|прекратим|закончите|завершите|прекратите|заканчивайте|завершайте|(?:прошу|просил[аи]?|хочу) (?:закончить|завершить|прекратить)) (?:этот |наш )?(?:разговор|звонок|беседу|общение)|давай(?:те)? (?:на этом )?(?:закончим|завершим|заканчивать|попрощаемся)$|на этом закончим$)(?: |$)/u
const unwilling=/(?:^| )не (?:хочу|желаю|буду|собираюсь) (?:больше )?(?:с (?:вами|тобой) )?(?:(?:говорить|разговаривать|общаться)(?: с (?:вами|тобой))?|продолжать (?:этот |наш )?(?:разговор|беседу|общение))(?: дальше| больше)?$/u
// Only an unqualified rejection. A refusal of a price, crop or channel
// should leave the rest of the negotiation open.
const notInterested=/^(?:(?:ну|нет|спасибо|извините|уже|мне|меня|нас|нам|это|ваше предложение|ваши предложения|больше) )*(?:не ?интересно|не интересуе(?:т|ют)|разговор окончен|общаться не хочу|разговаривать не хочу)$/u
const resume=/(?:^| )(?<!не )(?:(?:давай(?:те)?|можем|можно|готов[аы]?) (?:все таки |дальше )?(?:пообщаться|пообщаемся|общаться|поговорим|поговорить|говорить|продолжим|продолжить)(?: разговор)?|не (?:кладите трубку|(?:заканчивайте|завершайте|прерывайте) (?:разговор|звонок))|(?:я )?(?:пошутил|передумал)[аи]?$)(?: |$)/u

function decision(text:string){
  let action:'stop'|'resume'|undefined
  for(const s of statements(text)){
    if(/(?:^| )не (?:удаляйте|убирайте|исключайте)(?: |$)/u.test(s))continue
    if(remove.test(s)||eraseNumber.test(s)||withdraw.test(s))return 'ban'
    // Exclude the negative imperative itself when looking for a new
    // callback request. A time restriction alone only ends this call.
    if(ban.test(s)||stopCalls.test(s)||noMoreCalls.test(s)){
      if(otherRecipient.test(s))continue
      const again=callback.test(s.replace(ban,' ').replace(stopCalls,' '))
      if(/(?:^| )никогда(?: |$)/u.test(s))return 'ban'
      if(!limited.test(s)&&(!again||/(?:^| )больше(?: |$)/u.test(s)))return 'ban'
      action=again?'resume':'stop'
    }else if(callback.test(s)||resume.test(s))action='resume'
    else if(dismiss.test(s)||finish.test(s)||unwilling.test(s)||notInterested.test(s))action='stop'
  }
  return action
}

export function isDoNotCall(text:string):boolean{
  return decision(text)==='ban'
}

export function endConversation(text:string):boolean{
  return decision(text)==='stop'
}

// SpeechKit may finalize the negation before the verb, or a time qualifier
// separately. Keep the two original timestamps and never join across voices.
type Refusal={kind:'ban'|'stop',line:Line,continuation?:Line}
const fragment=/(?:^| )(?:не|не (?:надо|нужно|хочу)|(?:уберите|удалите|исключите|вычеркните)(?: (?:меня|нас|мой номер))?(?: из)?|(?:оставьте|отстаньте|отстань|от[ъь]?ебись) от|(?:хватит|перестаньте|прекратите)(?: мне| нам)?)$/u
const timeOnly=/^(?:сейчас|сегодня|завтра|послезавтра|вечером|утром|днем|ночью|по (?:вечерам|утрам|выходным|будням)|(?:на )?этой неделе|(?:до|после) (?:обеда|вечера|утра|работы|\d+(?::\d+)?))$/u
export function callRefusal(lines:readonly Line[]):Refusal|undefined{
  let proof:Refusal|undefined
  for(let i=0;i<lines.length;i++){
    const line=lines[i]
    if(line.speaker!=='user'||line.source==='local')continue
    let action=decision(line.text)
    const next=lines[i+1]
    let continuation:Line|undefined
    if(next?.speaker==='user'&&next.source!=='local'&&next.ms>=line.ms&&next.ms-line.ms<=4000){
      const a=norm(line.text).replace(/[,.:…]+$/u,'')
      const b=norm(next.text)
      if(fragment.test(a)||timeOnly.test(a)||action==='ban'&&timeOnly.test(b.replace(/[.!]+$/u,''))){
        const joined=decision(a+' '+b)
        if(joined&&joined!==action){
          action=joined
          continuation=next
          i++
        }
      }
    }
    if(action==='ban')return {kind:action,line,continuation}
    if(action==='stop')proof={kind:action,line,continuation}
    if(action==='resume')proof=undefined
  }
  return proof
}

export function conversationRefusal(lines:readonly Line[]):Line|undefined{
  const refusal=callRefusal(lines)
  return refusal?.kind==='stop'?refusal.line:undefined
}
