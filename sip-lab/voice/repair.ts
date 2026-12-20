import type {LocalVoice} from './local-profile.ts'

// An imperative price request can mention tax as a condition without
// asking the seller for the tax rate.
export const priceRequest=/^(?:тогда )?(?:уточните|подскажите|назовите|повторите|скажите)[, ]+(?:пожалуйста[, ]+)?(?:вашу |окончательную |полную |общую |итоговую ){0,2}(?:цену|сумму|стоимость)(?!\p{L})/iu

// A failed ASR result carries no new evidence. Pass a subject, never a
// candidate value, earlier supplier text or the wording of the question.
const subjects:[RegExp,string][]=[
  [/удобно|время.{0,12}говор/u,'может ли человек сейчас говорить'],
  [/перезвон|связаться|позвон/u,'когда связаться'],
  [/како(?:й|го|е|му) (?:зерн|культур)|из (?:двух|партий|них)|к какой/u,'к какой партии'],
  [priceRequest,'какую сумму назвали'],
  [/ндс|налог/u,'как учтён налог'],
  [/цен|почем|рубл|стоит|сколько.{0,25}(?:за тонну|предлагал|давали|заплат)/u,'какую сумму назвали'],
  [/протеин|белок/u,'показатель белка'],
  [/клейковин/u,'клейковина'],
  [/влажност/u,'влажность'],
  [/класс/u,'класс зерна'],
  [/объем|количеств|тонн|сколько.{0,20}(?:зерн|прода|остал)/u,'сколько зерна'],
  [/откуда|где|самовывоз|склад|точк|район|забират|отгруз/u,'откуда забирать'],
  [/продаж|продаете|наличи|культур|что есть/u,'что продают']
]

function hearingSubject(question:string){
  const q=question.toLowerCase().replaceAll('ё','е')
  return subjects.find(([pattern])=>pattern.test(q))?.[1]
}

// Both hypotheses remain in the CRM. Neither candidate number belongs
// in this question. Only inherit a unit explicitly asked about.
export function numberRepair(question:string,text:string){
  const topic=hearingSubject(question)
  if(/\b\d{1,2}:\d{2}\b|перезвон|позвоните/iu.test(text)||topic==='когда связаться')
    return 'Во сколько перезвонить?'
  // A disputed percentage in a tax reply is not a new asking price.
  // Ask about inclusion first. Never speak or infer the disputed rate.
  if(topic==='как учтён налог'&&!/рубл|₽|тонн/iu.test(text))
    return /ндс/iu.test(question)?'А НДС в цену входит?':'Как учтён налог?'
  if(/рубл|цен[ауые]|стоимост/iu.test(text)||topic==='какую сумму назвали')
    return /за тонну/iu.test(question)?'Повторите цену за тонну целиком, пожалуйста?':'Повторите сумму целиком, пожалуйста?'
  if(/процент|клейковин|протеин|влажност|белок/iu.test(text))return 'Повторите показатель, пожалуйста?'
  if(/тонн|объ[её]м/iu.test(text)||topic==='сколько зерна')return 'Повторите объём, пожалуйста?'
  return 'Повторите число, пожалуйста?'
}

// If an identical repair was vetoed, prefer a short echo of the unresolved
// subject over a repeated speech or an unexplained ten seconds of silence.
export function repairEcho(question:string){
  const topic=hearingSubject(question)
  if(topic&&!/может ли|что продают|сумму назвали/u.test(topic))
    return topic.replace(/^\p{Ll}/u,c=>c.toUpperCase())+'?'
}

// Never turn a missed answer about pickup into an instruction for a
// supplier to collect the buyer's goods. Keep the question on location.
export function safeRepair(phrase:string,question:string){
  const reply=phrase.toLowerCase().replaceAll('ё','е')
  if(hearingSubject(question)==='откуда забирать'&&
    /(?:вам|вы).{0,32}(?:забра|забират|забер|вывез|вывози)|(?:забер|вывез|забира)(?:ете|те)|забирать будете/u.test(reply))
    return 'Где отгружаете?'
  return phrase
}

export function hearingPrompt(question:string,previousRepairs:number,voice:LocalVoice='omni'){
  const subject=hearingSubject(question)
  return [
    'Рабочий звонок. Ответ плохо слышен. По-русски, на «вы», '+(voice==='eva'?'женский':'мужской')+' род. Одна короткая разговорная реплика до шести слов.',
    subject==='откуда забирать'?'Мы покупатели и сами забираем. Собеседник продаёт и отгружает со своего склада. Спроси только о месте отгрузки. Не предлагай ему самому забирать товар.':'',
    subject?'Тема ответа — '+subject+'. Переспроси только эту деталь, упомяни тему. Остальное повторять не нужно.':
      'Коротко дай понять, что ответ плохо слышен, и дай человеку слово.',
    previousRepairs?'Уже пришлось переспросить. Измени оборот, можно неполным предложением. Не вини собеседника.':'',
    'Без канцелярита, вступления, обсуждения самой фразы и просьбы переформулировать. Не придумывай ответ, число или название. Не переходи к новой теме и не подтверждай условия.'
  ].filter(Boolean).join(' ')
}
