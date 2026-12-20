import {businessQuestion,companyQuestion,recipientQuestion,lastSpokenQuestion,declineReply} from '../../sip-lab/voice/intro-state.ts'
import {isDoNotCall,endConversation} from './refusal-language.ts'
import {norm,numericText} from './analysis-language.ts'
import {classifyRecipient} from './recipient.ts'
import {cropMentions,questionTopic} from './conversation-patterns.ts'
import {automationQuestion} from './turn-policy.ts'
import type {CampaignVoice} from '../shared.ts'

const sellerQuestion='У вас в хозяйстве выращивают или продают зерно?'
const employeeQuestion='С вами можно обсудить продажу урожая?'
const transferQuestion='Можете соединить с тем, кто отвечает за продажу зерна?'
const contactQuestion='К кому тогда обратиться по продаже зерна?'
const stockQuestion='Всё уже продали или ваше хозяйство не занимается продажей зерна?'
const yes=/^(?:(?:да|точно|конечно|верно|правильно|можно|ага|угу|все верно|так и есть|это мы)[,!.… ]*)+$/u
// Only a reply to the question about the employee's role can use a
// willingness to discuss the sale as confirmation. Never strip a qualifier.
function acceptsDiscussion(t:string){
  if(yes.test(t))return true
  const clean=t.replace(/[,!.… ]+/gu,' ').trim()
    .replace(/^(?:(?:да|ну|конечно|хорошо|ладно|ага|угу) )+/u,'')
  return /^(?:(?:давай(?:те)?|можем|можно|готов[аы]?) )?(?:обсудим|обсудить|поговорим|поговорить|говорите|обсуждайте)(?: это| продажу(?: зерна| урожая)?| по зерну)?$|^давай(?:те)?$/u.test(clean)
}
const no=/^(?:ну |да )?(?:нет|ничего нет|нет ничего)[.!… ]*$/u
const purpose=/ч(?:то|е) (?:вы |вам )?(?:хотели|хотите|надо|нужно|закупаете)|зачем|для чего|по какому (?:делу|вопросу|поводу)/u
type Move='recipientCheck'|'recipientClarify'|'recipientRedirect'|'recipientWrong'|'recipientUnknown'|'decline'
function local(move:Move,localReply:string,endAfterReply=false,handoff=false){
  return {move,localReply,endAfterReply,handoff,allowEnd:false,instructions:'',target:undefined,shape:undefined,
    subject:undefined,brief:undefined,briefOnly:false,blocked:undefined,styleHint:false,
    guard:(_text:string)=>localReply}
}
export type RecipientPlan=ReturnType<typeof local>
export const declinePlan=(words:string)=>endConversation(words)?local('decline',declineReply,true):undefined
const unresolved=()=>local('recipientUnknown','Спасибо за ваше время. Всего доброго!',true)

// An explicit first-person reply resolves "who?" only after a question
// about the responsible person. Keep every qualification or negation so
// a mixed reply cannot pass merely because it contains a pronoun.
function personalContact(t:string,q:string){
  if(q!==businessQuestion&&q!==recipientQuestion&&q!==employeeQuestion&&q!==contactQuestion)return false
  const reply=t.replace(/[,!.… ]+/gu,' ').trim()
    .replace(/^(?:(?:алл?о|здравствуйте|здравствуй|приветствую|добрый (?:день|вечер)|доброе утро|да|ну|конечно|пожалуйста) )+/u,'')
  if(/^(?:это я|я сама?|я этим занимаюсь|я отвечаю за продажи)$/u.test(reply))return true
  // Russian allows the addressee both before and after the verb.
  const withMe=/(?:^| )со мно(?:й|ю)(?: |$)/u
  if(!withMe.test(reply))return false
  const rest=reply.replace(withMe,' ').trim().replace(/^(?:(?:вы )?можете|можно|давай(?:те)?)(?: |$)/u,'')
    .replace(/(?:^| )что (?:там|у вас|интересует|надо|хотели)\??$/u,'')
  return !rest||/^(?:поговорить|поговорим|говорить|говорите|обсудить|обсудим|обсуждать|обсуждайте)(?: это| продажу (?:зерна|урожая))?$/u.test(rest)
}

function statedOffer(t:string,crops:ReturnType<typeof cropMentions>){
  if(/покупа|закупа|берем|купить|ищем|нужна|интересует|не (?:прода|выращива)|вы (?:берете|ищете|хотите)/u.test(t))return false
  // A named lot with its weight can be volunteered before the first
  // commercial question. Never infer the seller's role from a weight alone.
  const first=crops[0]?.start??t.search(/(?<!\p{L})(?:лен|льна|льном|зерно|зерна|зерновых|масличных)(?!\p{L})/u)
  if(first<0)return false
  const prefix=t.slice(0,first).replace(/^(?:(?:да|ну|слушаю|это я|это мы|здравствуйте)[,.!… ]+)+/u,'')
  const weight=/^(?:у нас )?(?:тонн[аы]? \d+|\d+ тонн[аы]?)$/u.test(numericText(prefix))
  // An exclusion of OTHER crops is not a denial of this lot.
  const part=t.slice(first).split(/[.!…]/u)[0].replace(/\sдругих (?:культур|партий|сортов) нет(?=[,; ]|$)/gu,'')
  if(!crops.length&&!weight)return false
  if(!weight&&!/^(?:[,.!… ]|у нас |и |да|еще |только |од(?:ин|на|но) |есть |продавать можем |можем продать )*$/u.test(prefix)||
     /[?]|нет|не будет|может|не осталось/u.test(part))return false
  return weight||/^(?:[,.!… ]|у нас |и |да|все|еще |только |есть )*$/u.test(crops.reduce((rest,c)=>rest.replace(c.word,''),t))||
    /тонн|цен[ауые]|рубл|район|склад|отгруз|протеин|влажност|ндс|класс|парти|будет/u.test(t)||
    /продавать можем|можем продать/u.test(prefix)
}

// An unavailable contact is not proof of an unrelated business. Stop this
// conversation without excluding the number from future campaigns.
function unavailableContact(t:string){
  if(t.includes('?'))return false
  const s=t.replace(/[^\p{L}]+/gu,' ').trim()
  if(/^(?:(?:понятно|хорошо|извините|ну|мне|нам|сейчас) )*не до (?:этого|разговоров|звонков)$/u.test(s))return true
  const absent=/(?:^| )(?:он|она|сотрудник|сотрудница) (?:здесь |тут |у нас |сейчас |уже |больше )*не (?:работает|у телефона|на месте)(?: |$)/u.test(s)
  return absent&&/(?:^| )не (?:подскажу|знаю|скажу|могу помочь)(?: |$)/u.test(s)||
    /(?:^| )(?:раньше|прежде) .{0,55}номер .{0,70}(?:сейчас|теперь) (?:здесь |уже )?(?:другая (?:компания|организация|фирма)|другое (?:хозяйство|предприятие))$/u.test(s)
}

// Owned by one live call. The actual last *heard* question determines what
// a yes means. A reply still in the synthesis queue establishes nothing.
export class RecipientCheck {
  private seller=false
  private clarifications=0
  private redirects=0
  private waiting=false
  private companyConfirmed=false
  private sellsGrain=false
  get verified(){return this.seller}

  private transfer(){
    this.waiting=true
    this.clarifications=0
    return local('recipientRedirect','Спасибо, подожду.',false,true)
  }
  clarify(question:string,words:string,mode:boolean|'company'){
    const q=lastSpokenQuestion(question)
    if(++this.clarifications>2)return unresolved()
    const reason=purpose.test(norm(words))?'Мы закупаем зерновые и масличные. ':''
    if(!q&&!this.companyConfirmed&&!this.redirects)
      return local('recipientCheck',reason+(mode==='company'?recipientQuestion:businessQuestion))
    if(this.sellsGrain)return local('recipientRedirect',q===employeeQuestion?contactQuestion:employeeQuestion)
    const ask=q===sellerQuestion||q===recipientQuestion&&yes.test(norm(words))||
      !q&&mode==='company'&&this.companyConfirmed?employeeQuestion:sellerQuestion
    return local('recipientClarify',reason+ask)
  }

  next(words:string,question:string,voice:CampaignVoice,mode:boolean|'company'):RecipientPlan|'openingReply'|undefined{
    const t=norm(words),q=lastSpokenQuestion(question)
    if(!t||isDoNotCall(t))return
    const decline=declinePlan(words)
    if(decline)return decline
    const kind=classifyRecipient(words)
    const company=companyQuestion.test(q)||mode==='company'&&q==='Подскажите, это «[название скрыто]»?'
    const denial=/^(?:нет[, ]+)?(?:мы )?(?:вообще )?(?:этим )?(?:вообще )?не занимаемся[.! ]*$/u.test(t)
    if(kind==='wrong'||denial&&(q===businessQuestion||q===sellerQuestion||q===stockQuestion)){
      const sorry=voice==='eva'?'Извините, ошиблась номером.':'Извините, ошибся номером.'
      return local('recipientWrong',sorry+' Всего доброго!',true)
    }
    // A denial of the organisation name does not license prospecting
    // for a different business on the same number. A bare no also isn't
    // proof for permanently excluding a contact.
    if(company&&/^(?:(?:нет|ну|извините)[, .]+)*(?:нет|это не мы|не мы|это (?:другая компания|другое хозяйство)|(?:это )?не «?\[название скрыто\]»?)[.!… ]*$/u.test(t))
      return local('recipientUnknown','Извините за беспокойство. Всего доброго!',true)
    if(/до свидания|всего доброго|всего хорошего|не хочу (?:говорить|обсуждать)|мне неинтересно|мне не интересно/u.test(t))
      return unresolved()
    if(kind==='redirect'||/^(?:(?:это |вам )?(?:к |с )(?:директор|руководител|менеджер|агроном|начальник|коллег)|с вами говорит (?:бухгалтерия|приемная|охрана))|я на проходной/u.test(t)){
      this.seller=false
      if(++this.redirects>2||t.includes('[номер скрыт]'))return unresolved()
      if(/(?<!не )(?:соединю|переключу|переда[мю] (?:сейчас )?трубку|дам трубку)/u.test(t))return this.transfer()
      if(q===contactQuestion)return unresolved()
      return local('recipientRedirect',q===transferQuestion||this.redirects>1?contactQuestion:transferQuestion)
    }
    if(/(?:пере|по)звони|набер(?:и|ите)|перезван|свяжит|(?<!не )занят|неудобно|нет времени|машина на весах|не могу (?:сейчас )?говорить/u.test(t)||
       questionTopic(q)==='time'||automationQuestion(t)||/откуда .{0,24}номер|где .{0,18}номер|кто дал номер|кто (?:ты|вы|звонит|это)|как (?:вас|тебя) зовут/u.test(t))return
    if(kind==='unavailable'&&/все (?:уже )?(?:рас)?прода(?:л|но)|ничего не осталось/u.test(t))return unresolved()
    // Ordinary stock updates in an ongoing negotiation belong to the
    // commercial plan. They do not reopen business verification.
    if(this.seller)return
    const crops=cropMentions(words),explicit=statedOffer(t,crops)
    if(kind==='unclear'&&!crops.length&&!explicit&&unavailableContact(t))return unresolved()
    if(kind==='unavailable'&&!explicit){
      if(q===stockQuestion||++this.clarifications>2)return unresolved()
      return local('recipientClarify',stockQuestion)
    }
    const companyOnly=!crops.length&&/^(?:да[, .]+)?(?:это |мы )?(?:хозяйство|производители|фермеры|занимаемся)[.! ]*$/u.test(t)
    const offered=kind==='seller'&&!companyOnly||explicit
    const personal=personalContact(t,q)
    const ready=!this.waiting&&q===employeeQuestion&&acceptsDiscussion(t)
    if(offered||personal||ready){
      this.seller=true
      this.waiting=false
      // An actual offer needs the normal next step, never a repeated inventory question.
      if(personal||!crops.length&&!/[?0-9]|тонн|цен[ауые]|рубл|район|склад|отгруз|протеин|влажност|ндс/u.test(t))
        return 'openingReply'
      return
    }
    if(this.waiting){
      this.waiting=false
      return local('recipientCheck',employeeQuestion)
    }
    if(q===transferQuestion&&yes.test(t))return this.transfer()
    if(company&&(yes.test(t)||/^(?:да[, ]+)?(?:это )?(?:(?:ооо|кфх|ао) )?«?\[название скрыто\]»?[.! ]*$/u.test(t)||
      /^(?:все )?правильно (?:попали|позвонили|набрали)[.! ]*$/u.test(t))){
      this.companyConfirmed=true
      return local('recipientCheck',businessQuestion)
    }
    if((q===businessQuestion||q===sellerQuestion)&&(yes.test(t)||companyOnly&&/занимаемся/u.test(t))){
      this.sellsGrain=true
      this.clarifications=0
      return local('recipientCheck',employeeQuestion)
    }
    if(q===businessQuestion&&no.test(t))return local('recipientUnknown','Спасибо, до свидания!',true)
    if(q===stockQuestion||q===contactQuestion)return unresolved()
    if(q===transferQuestion)return no.test(t)?local('recipientRedirect',contactQuestion):unresolved()
    if(no.test(t)&&!company){
      if(q===sellerQuestion||++this.clarifications>2)return unresolved()
      return q===employeeQuestion?local('recipientRedirect',transferQuestion):local('recipientClarify',stockQuestion)
    }
    return this.clarify(q,words,mode)
  }
}
