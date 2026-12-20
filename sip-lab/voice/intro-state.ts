import {priceRequest} from './repair.ts'

// Confirmed facts live for one phone call. A generated, cached or queued
// utterance is not evidence that the caller heard it.
type Topic='greeting'|'name'|'role'|'recording'|'availability'|'business'
const greeting=/^(?:здравствуйте|здравствуй|добрый (?:день|вечер)|доброе утро|приветствую вас|привет)(?!\p{L})/iu
const name=/^(?:(?:меня (?:снова )?зовут|мо[её] имя|я|это|говорит|с вами(?: говорит| на связи)?|на связи)\s*[-–—,:]?\s*)[«"“]?(?:Глас|Ева)[»"”]?(?!\p{L})/iu
const role=/^(?:(?:да|здравствуйте)[, ]+)?(?:я|это)\s*[-—–]?\s*(?:(?:автоматический|голосовой|виртуальный|цифровой)\s+)*(?:(?:ии|робот)[- ]?(?:оператор|ассистент|помощник)?|бот|автоматический звонок|голосовой (?:ассистент|помощник)|автоматизированный звонок|из отдела закупок)(?!\p{L})/iu
const recording=/^(?:(?:предупреждаю|напомню|обратите внимание|сообщаю|уведомляю)(?: вас)?[, ]+(?:что )?)?(?:(?:наш |этот |телефонный )?(?:разговор|звонок|беседа) (?:может (?:быть )?)?(?:записывается|записываться|записан[а]?)|(?:вед[её]тся|ид[её]т) запись(?: разговора| звонка)?|запись (?:разговора )?(?:может вестись|вед[её]тся)|предупреждаю о записи)(?!\p{L})/iu
export const recipientQuestion='С кем у вас можно обсудить продажу зерна?'
export const businessQuestion='Подскажите, вы занимаетесь продажей зерна?'
export const declineReply='До свидания!'
export const companyQuestion=/^Подскажите, это «([\p{L} -]{2,60})»\?$/u
const availability=/^(?:с вами можно по зерну поговорить|(?:(?:вам|сейчас|скажите|подскажите)[, ]+){0,2}удобно(?: ли)?(?:(?: вам| сейчас| немного| пару минут)){0,2} (?:говорить|поговорить|разговаривать))\s*\?$/iu
const openingQuestion=(s:string)=>availability.test(s)||s===businessQuestion||s===recipientQuestion||companyQuestion.test(s)
const thanks=/^(?:спасибо(?: за (?:уточнение|ответ|понимание))?|поняла?(?: вас)?|хорошо|отлично|да)[.!]$/iu
const sentences=(text:string)=>text.trim().split(/(?<=[.!?…])\s+/u)
const trimPrefix=(s:string)=>s.replace(/^[\s.,!?…:;—–-]+/u,'').replace(/^\p{Ll}/u,c=>c.toUpperCase())
const repeatName=/(?:как (?:же )?(?:вас|тебя) (?:ещ[её] раз )?зовут|как (?:вы|ты) представил(?:ись|ся|ась)|(?:скажите|назовите|повторите|напомните|повтори|назови|напомни) (?:пожалуйста )?(?:ещ[её] раз )?(?:(?:ваше|тво[её]|сво[её]) )?имя|(?:ваше|тво[её]) имя|представьтесь)/iu
const repeatRole=/(?:кто (?:вы|ты|это|звонит)|(?:вы|ты|это) (?:что )?(?:бот|робот|человек|ии)(?!\p{L})|(?:откуда|из какой (?:компании|организации)) (?:вы |ты )?звон|что за компания|представьтесь)/iu
const repeatNotice=/(?:записываете|(?:звонок|разговор) (?:вы )?запис|вед[её]тся (?:ли )?запись|ид[её]т (?:ли )?запись|про запись)/iu

export function lastSpokenQuestion(text:string){
  // Spoken requests may end in a period. Keep the audible price prompt
  // so a missed number cannot revive an earlier question about tax.
  return sentences(text).findLast(s=>priceRequest.test(s)||
    s.endsWith('?')&&!/на ч[её]м я остановил/iu.test(s))?.slice(-300)??''
}

// "Да" alone might be an answer to a question.
export function pickupGreeting(text:string){
  const words=text.toLowerCase().replaceAll('ё','е').replace(/[,!.…]+/gu,' ').trim().split(/\s+/u)
  return words.length<=6&&words.some(w=>w!=='да')&&words.every(w=>/^(?:алл?о|да|привет|здравствуйте|здравствуй|слушаю)$/u.test(w))
}

// An explicit request to repeat is safe only as a complete utterance.
// A joined ASR final may also contain a refusal or a question about a deal.
export function repeatOpening(text:string){
  const words=text.toLowerCase().replaceAll('ё','е').replace(/[,!.?…]+/gu,' ').replace(/\s+/gu,' ').trim()
  return /^(?:пожалуйста )?(?:(?:что |чего )?еще раз|повтори(?:те)?(?: еще раз| последнюю фразу)?|(?:я )?не (?:расслышал|услышал)а?|что (?:вы сказали|ты сказала?))(?: пожалуйста)?$/u.test(words)
}

function noticeParts(notice:string){
  const parts=sentences(notice)
  if(parts.length===3&&role.test(parts[0])&&recording.test(parts[1])&&openingQuestion(parts[2]))return parts
}

// Only a PBX-confirmed question counts. A missing transcript in Realtime
// can simply be late, so give it different treatment from an empty final.
const questionKey=(text:string)=>text.toLowerCase().replace(/ё/gu,'е')
  .replace(/^(?:(?:подскажите|скажите|пожалуйста|а)\s*[,]?\s+)/u,'').replace(/\s+/gu,' ').trim()
export class QuestionHistory {
  private last=''
  private heard=''
  private repairs=new Set<string>()
  get lastHeard(){return this.heard}
  get repairCount(){return this.repairs.size}
  private times=0
  removed=0
  confirm(phrase:string,repair=false){
    const q=lastSpokenQuestion(phrase)
    if(repair){
      // A hearing problem does not change the subject of the exchange.
      // Only remember complete phrases that the PBX actually played.
      this.repairs.add(questionKey(q||phrase))
      return
    }
    if(!q)return
    this.heard=q
    const key=questionKey(q)
    this.times=key===this.last?this.times+1:1
    this.last=key
  }
  filter(text:string,caller:string,emptyFinal:boolean){
    if(!text||!this.last&&!this.repairs.size||!emptyFinal&&this.times<2)return text
    if(/повтор(?:и|ите)|переспрос(?:и|ите)|ещ[ёе] раз|не (?:услышал|расслышал|понял)|что (?:вы |ты )?(?:спросил|сказал)/iu.test(caller))return text
    // Keep an answer, warning or new facts even if a repeated question
    // is attached. Never substitute any value for missing caller speech.
    const parts=sentences(text)
    const kept=parts.filter(s=>{
      const key=questionKey(s)
      return !(emptyFinal&&this.repairs.has(key))&&(!s.endsWith('?')||key!==this.last)
    })
    if(kept.length===parts.length)return text
    this.removed+=parts.length-kept.length
    return kept.join(' ')||null
  }
}

// Split an introduction from its payload, including two disclosures joined
// by a comma. Keep address, amount, unit, negotiation and callback text intact.
function clauses(text:string){
  return sentences(text).flatMap(s=>{
    if(!role.test(s)&&!greeting.test(s)&&!name.test(s)&&!recording.test(s))return [s]
    return s.split(/[,;]\s+(?=(?:меня зовут|(?:я|это) (?:робот|голосовой|автоматический|ии)|(?:наш |этот )?(?:разговор|звонок|беседа) записывается|(?:предупреждаю|напомню|вед[ёе]тся запись|ид[ёе]т запись|запись разговора)|(?:вам )?удобно|скажите|подскажите|уточните|давайте|вы|что у вас|како[йяе]|сколько)(?!\p{L}))/iu)
  })
}
function classify(s:string):Topic|undefined{
  if(greeting.test(s))return 'greeting'
  if(name.test(s))return 'name'
  if(recording.test(s))return 'recording'
  if(s===businessQuestion)return 'business'
  if(openingQuestion(s))return 'availability'
  if(role.test(s)&&!s.includes('?')&&!/[0-9]|(?:цен[ауые]|тонн|рубл|процент|самовывоз|перезвон|беспокоит|не звон|соглас|предлаг|продад|на склад)/iu.test(s))return 'role'
}

export class IntroState {
  private heard=new Set<Topic>()
  private used=new Set<Topic>()
  private turn=-1
  private suppressed=0
  get hasName(){return this.heard.has('name')}
  get disclosed(){return this.heard.has('role')&&this.heard.has('recording')}
  get started(){return this.heard.size>0}
  get removed(){return this.suppressed}
  confirm(text:string){
    for(const s of clauses(text)){
      const topic=classify(s)
      if(topic)this.heard.add(topic)
      if(greeting.test(s)&&name.test(trimPrefix(s.replace(greeting,''))))this.heard.add('name')
    }
  }
  // Only for a greeting, bare repeat request or empty turn. Never replay the name.
  remainingNotice(notice?:string){
    if(!notice||!this.hasName||this.heard.has('availability')||this.heard.has('business'))return
    const parts=noticeParts(notice)
    if(!parts)return
    if(this.heard.has('recording'))return availability.test(parts[2])?undefined:parts[2]
    return parts.slice(this.heard.has('role')?1:0).join(' ')
  }
  // The caller can interrupt the continuation as well. If the model goes
  // straight to a deal question, insert only missing disclosure clauses,
  // and a name only on a verified flow where the customer spoke first.
  // Queued audio isn't heard yet.
  beforeTradeQuestion(phrase:string,caller:string,notice:string,earlyIntroduction?:string){
    if((!this.hasName&&!earlyIntroduction)||this.disclosed||!phrase.includes('?')||
      !companyQuestion.test(phrase)&&!/культур|зерн|хозяйств|продаж|прода[её]|товар|парти|склад|отгруз|забир|тонн|цен[ауые]|протеин|влажност|клейковин|ндс|класс|качеств|объ[её]м|район/iu.test(phrase)||
      /занят|неудобно|перезвон|не звон|не беспоко|не надо|не хочу|не интересно|не прода|до свидания|отстан|хватит|стоп|(?:^|\s)нет[.!?,… ]*$/iu.test(caller))return []
    const parts=noticeParts(notice)
    if(!parts)return []
    const missing:string[]=[]
    if(earlyIntroduction&&!this.hasName&&!this.used.has('name')){
      this.used.add('name')
      missing.push(earlyIntroduction)
    }
    for(const [index,topic] of (['role','recording'] as const).entries()){
      if(this.heard.has(topic)||this.used.has(topic))continue
      this.used.add(topic)
      missing.push(parts[index])
    }
    return missing
  }
  reminder(scripted=false){
    if(!this.started)return ''
    return [
      'Это продолжение текущего разговора. Начало уже прозвучало. Сразу отреагируй на слова собеседника. Не здоровайся заново.',
      this.hasName?'Имя уже названо. Повторяй его только в ответ на прямой вопрос об имени.':'',
      this.heard.has('role')?'Собеседник уже слышал, кто звонит. Повтори роль только по запросу.':scripted?'Кратко назови отдел и компанию, если разговор продолжается.':'Ещё не слышно, что ты робот. Кратко обозначь роль, если разговор продолжается.',
      this.heard.has('recording')?'О записи уже предупредили. Повторяй только по запросу.':
        'Вступление прервалось до предупреждения о записи. Если человек продолжает разговор, предупреди о записи до первого вопроса анкеты.',
      this.heard.has('business')?'Вопрос о продаже зерна прозвучал. Не повторяй его.':
        this.heard.has('availability')?'Уже спрашивали, удобно ли говорить. Не спрашивай снова.':''
    ].filter(Boolean).join(' ')
  }
  filter(raw:string,caller:string,turn:number):string|null{
    if(turn!==this.turn){
      this.turn=turn
      this.used.clear()
    }
    const request=caller.toLowerCase().replace(/[^а-яё ]+/gu,' ').replace(/\s+/gu,' ').trim()
    const out:string[]=[]
    let removed=false
    for(const clause of clauses(raw)){
      let s=clause.trim()
      for(let n=0;s&&n<3;n++){
        const topic=classify(s)
        if(!topic)break
        const direct=topic==='name'?repeatName.test(request):topic==='role'?repeatRole.test(request):
          topic==='recording'?repeatNotice.test(request):false
        const repeated=this.heard.has(topic)||this.used.has(topic)
        if(!repeated||direct&&!this.used.has(topic)){
          this.used.add(topic)
          break
        }
        removed=true
        this.suppressed++
        if(topic==='greeting'||topic==='name'||topic==='recording')
          s=trimPrefix(s.replace(topic==='greeting'?greeting:topic==='name'?name:recording,''))
        else s=''
      }
      if(s)out.push(s)
    }
    if(!removed)return raw
    const saved=out.filter(s=>!thanks.test(s)).map(s=>s.replace(/^\p{Ll}/u,c=>c.toUpperCase()))
      .map(s=>/[.!?…]$/u.test(s)?s:s+'.').join(' ')
    return saved||null
  }
}
