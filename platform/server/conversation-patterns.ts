import {norm,numericText} from './analysis-language.ts'
import { cropIds } from '../language/crops.ts'
export { cropIds, cropMentions } from '../language/crops.ts'

// No values, names or reply text in the model. The same extractor runs on
// the supplied examples and on confirmed dialogue turns at call time.
export type Spoken={speaker:'assistant'|'user',text:string}
export type Shape='ask'|'check'|'respond'
export type Example={features:string[],shape:Shape,words:number,topic:string,linked:boolean}
export type Classifier={labels:string[],weights:Record<string,number[]>}
export type Profile={
  version:2,median:number,p90:number,replies:number,dialogs:number,
  form:Classifier,subject:Classifier,style:Record<string,{length:number,linked:boolean}>
}

// A list with an unrecognised member is a reason to ask, not a reason to
// autocorrect the audio. A lone new crop, grade, address or quantity is
// not treated as an ASR failure merely for being outside the vocabulary.
export function unclearOffer(text:string){
  const words=norm(text)
  if(!cropIds(words).length)return false
  for(const sentence of words.split(/[.!?;]+/u)){
    const parts=sentence.replace(/^(?:(?:да|ну|вот|сейчас|на продаж[еу]|продаю|продаем|у нас|в наличии|есть)[, ]+)+/u,'')
      .split(/\s*,\s*|\s+и\s+/u).map(p=>p.trim().replace(/^и /u,'')).filter(Boolean)
    if(parts.length<2||!parts.some(p=>cropIds(p).length))continue
    // Restrict this check to a plain list of product words.
    const names=parts.filter(p=>/^[а-я-]{3,25}$/u.test(p)&&!/^\d/u.test(numericText(p))&&
      !/^(?:зерно|зерновые|масличные|это|еще|все|тоже|также|нет|только|больше|есть|сейчас|немного|пока|наверное|пожалуй|осталось|продали|партия|четверка|пятерка|фураж|влажность|протеин|клейковина|здравствуйте|конечно|кстати|например|дальше|тонн[аы]?|ладно|давайте)$/u.test(p))
    if(names.some(p=>cropIds(p).length)&&names.some(p=>!cropIds(p).length)&&
      (names.length>=3||/прода[жюе]|есть |в наличии/u.test(sentence)))return true
  }
  return false
}
// A supplier can explicitly say that a reading is unavailable. This is
// evidence of a failed clarification, never a zero or a measured value.
const missingMeasurement = /(?:^|[^\p{L}])(?:не (?:знаю|помню|могу сказать|подскажу|измерял[аи]?|мерил[аи]?|проверял[аи]?|замерял[аи]?|в курсе|ебу)|неизвестн[оа]?|нет (?:данных|анализов)|без понятия|понятия не имею|хз)(?!\p{L})/u
export function unavailableMeasurement(text: string) {
  return missingMeasurement.test(norm(text)) && !text.includes('?') && !/\d/u.test(numericText(text))
}

export function questionTopic(question:string){
  const q=norm(question)
  if(/мессендж|телеграм|продублир|на этот же номер/u.test(q))return 'message'
  if(/здравствуйте|добрый день|удобно.*говор|правильно позвонил|с вами можно по зерну/u.test(q))return 'opening'
  if(/перезвон|когда.*наб(?:р|ер)|позвон|в котор(?:ом|ый) час|во сколько.*удобн/u.test(q))return 'time'
  if(/верно|правильно|подтверд|так\?|ниже не рассматрива/u.test(q))return 'check'
  if(/процент|качеств|протеин|влажност|клейковин|примес|масличност/u.test(q)&&!/рубл|за тонну|цен[аеыоу]/u.test(q))return 'quality'
  if(/ндс|налог/u.test(q))return 'tax'
  if(/цен[аеуоы]|за тонну|почем|сумм|рубл|сколько (?:хотите|просите|за)/u.test(q))return 'price'
  if(/объем|сколько|тонн/u.test(q))return 'volume'
  if(/откуда|где|пункт|район|склад|забир|забрат|адрес|самовывоз|из одного места|точк[аи] отгрузки/u.test(q))return 'place'
  if(/анализ|класс/u.test(q))return 'quality'
  if(/прода|культур|наличи|выращива|что еще|что там было|кроме|первые две|до (?:нее|этого)|повторите.*(?:перв|остальн)/u.test(q))return 'offer'
  return 'other'
}

// A question about WHO collects the goods is not a pickup address. A
// separate statement about the location can still be counted in this turn.
function asksPickupRole(t:string){
  if(!/забир|забрат|забер|вывоз|вывез|самовывоз/u.test(t))return false
  if(/когда|сколько|почем|откуда|почему|зачем|точно|гарант|цен[аеыу]|рубл|ндс|како[ейя]|в какой|где /u.test(t))return false
  if(/(?<!\p{L})кто(?!\p{L})/u.test(t))return true
  return /[?]|что ли|разве|долж(?:ен|на|ны) ли/u.test(t)&&
    /(?<!\p{L})(?:я|мы|вы|мне|нам|вам|сам[иа]?|чей|чья|заберете|забираете|вывозите|вывезете|самовывоз)(?!\p{L})/u.test(t)
}

export function signals(words:string,question:string){
  const t=norm(words), topic=questionTopic(question)
  const flags=new Set<string>()
  const has=(key:string,re:RegExp)=>{if(re.test(t))flags.add(key)}
  const ids=cropIds(t)
  if(ids.length)flags.add('crop')
  if(ids.length>1)flags.add('multiple')
  if(/\d/u.test(numericText(t)))flags.add('number')
  has('lots',/разн\p{L}* парти|партии|партия|четверк.*пятерк|пятерк.*четверк/u)
  has('mass',/(?<!за )(?<!на )(?<!\/)тонн|объем|(?:^|\s)(?<!за )кг(?!\p{L})/u)
  has('quality',/анализ|замер|мерили|качеств|класс|четверк|пятерк|протеин|белок|клейковин|влажност|масличност|сорност|примес/u)
  has('guess',/по памяти|примерно|кажется|где-то|около|вроде|наверно|порядка/u)
  has('unknown',/не знаю|не скажу|не помню|не мерил|не счит|нет под рукой|под рукой нет|цифр\p{L}* (?:нет|не)|не открыт|потом найду|не дам/u)
  if(topic==='quality'&&unavailableMeasurement(t))flags.add('unknown')
  const statements=words.split(/(?<=[.!?])\s+/u)
  const locations=statements.filter(s=>!asksPickupRole(norm(s)))
  const pickupRole=locations.length!==statements.length
  const placeText=pickupRole?locations.join(' '):words
  if(/склад|отгруз|забират|забирай|самовывоз|станиц|элеватор|район|город|(?:^|\s)(?:из|в|под) [а-я-]+(?:ск[ои][йм]|ке|ове|ске|ине|ской|ая|ово|ска|пе|ках)(?!\p{L})/u.test(norm(placeText)))flags.add('place')
  if(/(?:^|\s)(?:из|в|под|возле) [А-ЯЁ][а-яё-]{3,}/u.test(placeText))flags.add('locality')
  has('money',/тысяч|рубл|(?<!\p{L})цен[аеу]|₽|предлагали|готов отдать/u)
  has('tax',/ндс|налог/u)
  has('delivery',/с доставк|довез|привез/u)
  has('buyer',/вы и (?:скаж|назов|предл)|предлагайте|вашу цену/u)
  has('condition',/ниже|все сразу|если забер|частями|от .{1,32} до |готов отдать|пока не решил/u)
  has('correct',/не меняйте|стоп|поправ|точнее|вернее|перепут|ошиб|не так|(?:…|\d|тонн|десят|сот)\s*[,]?\s*нет[, ]/u)
  has('rush',/занят|неудобно|времени|быстрее|на погрузк|на весах/u)
  has('later',/позвон|перезвон|набер|позже|завтра|через месяц|после обеда|после уборки|убираем/u)
  has('self',/сам[аи]? (?:(?:потом|лучше|позже|вам|тогда) ){0,2}(?:напиш|позвон|перезвон|набер)/u)
  has('broken',/\[(?:шум|связь прерывается)\]|не разобрать|связь (?:прерывается|плохая)|плохо слышно|\p{L}…$/u)
  has('message',/телеграм|мессендж|напиш|пишите|письменно|продублир/u)
  has('stop',/не звон|не перезван|из обзвона|не беспок/u)
  has('none',/все прод|не прода|ничего (?:уже )?нет|придерж|не занима|частный номер/u)
  has('addressed',/робот|кто (?:это|вы|ты)|откуда .{0,14}номер|точно возьм|гарант|\?/u)
  has('shortYes',/^(?:да[, ]+)?(?:да|ладно|давайте|верно|именно|договорились|хорошо|можно|давайте так|так лучше)[!. ,…]*$/u)
  has('shortNo',/^(?:нет|не надо|не нужно|не пишите|нет, спасибо)[!. ,…]*$/u)
  // Count repeated affirmations only once in the opening. Do not edit the
  // transcript or extend this interpretation to commercial confirmations.
  const compact=topic==='opening'?t.replace(/^(?:да[, .-]+)+да(?=[, .!-]|$)/u,'да'):t
  if(topic==='opening'&&/^(?:(?:да|ну|конечно|хорошо|ладно|давайте)[, .-]+)*(?:да|поговорим|говорите|можем поговорить|можно поговорить|слушаю|можно|давайте|удобно)[!. ,…]*$/u.test(compact))flags.add('shortYes')
  if(compact.split(' ').length<=3)flags.add('short')
  if(flags.has('number')&&['volume','price','quality','time'].includes(topic))flags.add('numberAfter_'+topic)
  return {topic,flags,ids,pickupRole}
}
export function describe(history:readonly Spoken[],words:string,question:string){
  const trace=new Set<string>(),allCrops=new Set<number>(),discussed=new Set<number>()
  let lastQ='',lastReply='',broken=0
  for(const turn of history){
    if(turn.speaker==='assistant'){
      lastReply=turn.text
      if(turn.text.includes('?'))lastQ=turn.text
      for(const id of cropIds(turn.text))if(allCrops.has(id))discussed.add(id)
      continue
    }
    const s=signals(turn.text,lastQ)
    broken=s.flags.has('broken')?broken+1:0
    for(const id of s.ids)allCrops.add(id)
    for(const k of ['place','locality','tax','mass','money','quality','lots','message','unknown'])if(s.flags.has(k))trace.add(k)
  }
  const now=signals(words,question)
  if(now.flags.has('shortYes')&&/перезвоним|наберем|переда\p{L}* (?:на расчет|менеджеру)|свяжемся/u.test(norm(lastReply))&&!lastReply.includes('?'))trace.add('closing')
  for(const id of now.ids)allCrops.add(id)
  if(allCrops.size>1)trace.add('multiple')
  const features=['q:'+now.topic,...[...now.flags].map(x=>'s:'+x),...[...trace].map(x=>'h:'+x)]
  return {...now,trace,features,allCrops,discussed,broken}
}

// Inputs are categorical observations from the caller and the heard prefix.
// Inference uses only learned coefficients. No training rows or response text.
function decide(model:Classifier,features:string[]){
  if(!features.length)return
  const scores=model.weights.bias.slice()
  let known=0
  for(const key of features){
    const row=model.weights[key]
    if(row){
      known++
      for(let j=0;j<scores.length;j++)scores[j]+=row[j]
    }
  }
  if(known<2||known<features.length/2)return
  const best=Math.max(...scores)
  const p=1/scores.reduce((n,x)=>n+Math.exp(x-best),0)
  return {label:model.labels[scores.indexOf(best)],p}
}
export function predict(profile:Profile,features:string[]){
  const guess=decide(profile.form,features)
  if(!guess||guess.p<.7)return
  const shape=guess.label as Shape
  return {shape,...profile.style[shape]}
}

const subjects=['offer','place','volume','quality','price','tax'] as const
export function predictSubject(profile:Profile,features:string[]){
  const guess=decide(profile.subject,features)
  if(!guess||guess.p<.65)return
  // Other actions, especially messages or a goodbye, are never triggered
  // by a prediction. Consent and closing have separate deterministic rules.
  const topic=subjects.find(x=>x===guess.label)
  if(topic)return {topic,...profile.style['ask/'+topic]}
}
