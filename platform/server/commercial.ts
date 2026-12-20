import {fieldRole} from '../field-roles.ts'
import { defaultVoice, maleVoice, type CampaignVoice, type Config, type Field, type Fact } from '../shared.ts'
import { norm, numericText, spokenTonnes, tradeNumbers, type TradeNumber } from './analysis-language.ts'

// This policy only applies to the expanded procurement schema. It validates
// a proposed value, never sets one from a price list or a model utterance.
export function procurement(c:Config){
  const keys=new Set(c.fields.filter(f=>f.scope==='item').map(fieldRole))
  return ['culture','price','delivered_price','buyer_quote_request'].every(k=>keys.has(k))
}

// Only split a complete readback at the explicit boundary between the
// lot and its price. No derived amount or new unit. The transcript gets
// both parts in the same turn, subject to individual playback receipts.
export function readbackParts(text:string):string[]{
  if(text.length<90||!text.endsWith('?'))return [text]
  const match=/^(?:пожалуйста,\s*)?подтвердите(?:, пожалуйста)?[:,]\s+(?:у вас (?:есть )?(?:в продаже )?)?([^?!;]+),\s+(цена\s+[^?!;]+)\?$/iu.exec(text)
  if(!match)return [text]
  const [,lot,price]=match
  if(!/тонн(?:ы|а)?\s/iu.test(lot)||!/(?:руб|₽)/iu.test(price)||
     /(?:^|\s)(?:не|или|либо|если|вместо|кроме|но)(?:\s|$)|(?:цена|стоимость)\s/iu.test(lot)||
     /(?:верно|правильно|подтверждаете|или |либо |если |какая |сколько )/iu.test(price))return [text]
  const upper=(s:string)=>s.replace(/^\p{Ll}/u,c=>c.toUpperCase())
  const spoken=lot.replace(/^([1-9]\d{0,2})(?= тонн(?:ы|а)? )/iu,spokenTonnes)
  if(numericText(lot)!==numericText(spoken))return [text]
  return [upper(spoken)+'.',upper(price)+', верно?']
}

// In the local Yandex route messages cannot be sent. Detect an outbound
// offer or a request for a handle, never the mere mention of a channel.
const messenger=/(?:telegram|телеграм|whatsapp|ватсап|вотсап|месс?енджер)/iu
export function unavailableMessenger(text:string,latestUser=''){
  const s=norm(text)
  if(/не (?:могу|можем|смогу|сможем|буду|будем|получится|умею|надо|нужно|отправ|пиш|напиш|дублир|продублир)|нет возможности|недоступ|больше беспокоить|до свидания/u.test(s))return
  const asksWhere=/(?:куда|на какой номер) (?:вам |мне |нам )?(?:написать|продублировать|отправить сообщение)/u.test(s)
  const explicit=messenger.test(s)
  if(!asksWhere&&!explicit&&!messenger.test(latestUser))return
  const contact=/(?:как вас (?:там )?найти|на (?:этот|тот)(?: же)? номер\s*\?|(?:какой|ваш) (?:номер|ник|аккаунт|логин)[^.!?]*\?)/u
  const request=/(?:сообщите|укажите|подскажите|назовите|продиктуйте)/u
  // A pickup address can be the next topic after declining a message.
  const handle=request.test(s)&&(/номер|контакт|(?<!\p{L})ник(?!\p{L})|аккаунт|логин/u.test(s)||explicit&&s.includes('адрес'))
  const outbound=/(?:продублир(?:ую|уем|овать)|отправ(?:лю|им|ить|лено)|(?:при|вы)шл(?:ю|ем)|напиш(?:у|ем)|написать|скин(?:у|ем|уть))(?!\p{L})/u
  if(asksWhere||contact.test(s)||handle||outbound.test(s))
    return 'Я не могу отправлять сообщения в мессенджеры.'
}

// Only a single, explicit, shared mode at the end of the price list.
// A percentage or a trailing VAT mention alone has no scope.
export function commonTax(text:string){
  if(text.match(/ндс/giu)?.length!==1||/[?]|(?:^|\s)(?:если|кроме|либо|или|вроде|возможно|наверное|может|не знаю|не уверен)(?=\s|,)/iu.test(text))return
  return text.match(/(?:^|[\s,])((?:везде|в обоих случаях|по обеим позициям|у обоих|все цены|обе цены) (?:с ндс|без ндс|(?:не )?включ[её]н[ао]? ндс|ндс (?:не )?(?:включ[её]н[ао]?|входит)))[.! ]*$/iu)?.[1]
}

const taxIds=['vat','delivered_vat','floor_vat']
const quality:Record<string,RegExp>={protein:/протеин|бел(?:ок|к)/u,moisture:/влажност/u,gluten:/клейковин/u}
const ids=new Set(['price','delivered_price','volume',...taxIds,...Object.keys(quality),
  'negotiation_floor','other_bid','bid_gap','buyer_quote_request','wheat_class'])
export const commercialField=(id:string)=>ids.has(id)
export function asksBuyer(text:string){
  const s=norm(text)
  if(/не (?:надо|нужно|называйте|назовите|предлагайте|предложите)|не хочу/u.test(s))return false
  // An imperative can precede the emphasis on the buyer. A short quote
  // must still make sense without relying on a trailing seller denial.
  if(/(?<!\p{L})(?:предлагайте|предложите|называйте|назовите) (?:цену )?сами(?!\p{L})/u.test(s))return true
  return /(?:сначала|сами|первыми|сперва|я же говорю).{0,55}(?:назовите|называйте|предложите|предлагайте|ваш[ау] цен|свою цен)|(?:назовите|назови|называйте|предложите).{0,20}(?:вашу|свою) цен|(?:жду|хочу услышать|дайте).{0,16}ваш[еу] (?:цен|предложен)/u.test(s)
}
type Side='place'|'delivery'|'floor'|'bid'|'gap'|'mixed'
function basis(text:string):Side|undefined{
  const s=norm(text)
  if(/не хватил|еще бы|добавил|не доста[её]т/u.test(s))return 'gap'
  if(/предлагали|давали|другой покупател|другие покупател|уже предложили/u.test(s))return 'bid'
  if(/порог|ниже |начиная с|имело бы смысл|интересно|обсуждать|разговаривать не буду/u.test(s))return 'floor'
  const delivered=/с доставк|включая доставк|довез|привез|доставим|доставля/u.test(s)
  const pickup=/самовывоз|с места|со склада|сами (?:все |ее |его )?(?:забер|вывез)|без доставк/u.test(s)
  return delivered ? pickup?'mixed':'delivery' : pickup?'place':undefined
}
const expectedSide=(id:string):Side|undefined=>{
  if(id==='price'||id==='vat')return 'place'
  if(id==='delivered_price'||id==='delivered_vat')return 'delivery'
  if(id==='negotiation_floor'||id==='floor_vat')return 'floor'
  if(id==='other_bid')return 'bid'
  if(id==='bid_gap')return 'gap'
}
const active=(s:string)=>tradeNumbers(s).filter(n=>!n.superseded)
const risky=(s:string)=>/примерно|приблизительно|около |порядка |не более|не менее|с половиной|целых|десятых|сотых|с лишним|от .+ до |\d\s*[-–—]\s*\d|\d+\s+(?:или|либо)\s+\d+|не знаю|не помню|может быть|не уверен|вроде|минус |(?:^| )не \d/u.test(numericText(s))
const priceQuestion=(s:string)=>/цен[аеыу]|стоимост|руб|₽|почем|сколько (?:будет|хотите|просите)|за тонну/u.test(norm(s))
// «По» is often a price marker. Immediately after a weight question it
// can introduce the quantity instead. This is only a candidate, and still
// needs the seller's unit and an accepted, matching readback in tonnes.
export function possibleQuantity(source:string,question:string){
  if(!/объем|сколько тонн|масса|вес/u.test(norm(question))||priceQuestion(question)||priceQuestion(source))return false
  const numbers=active(source)
  const n=numbers[0]
  return numbers.length===1&&n.role==='price'&&n.unit==='missing'&&!n.basis&&!n.currency&&!n.shorthand&&
    /(?:^| )по \d/u.test(numericText(source))
}
export const tonneAnswer=(text:string)=>/^(?:в )?тонн?(?:а|ы|ах)?[.! ]*$/u.test(norm(text))

// Keep the seller's request distinct from an agreement by the buyer.
// The verifier additionally requires an uninterrupted readback and assent.
export const loadingRequest='Продавец просит покупателя выполнить погрузку'
export function requestsBuyerLoading(asked:string,source:string,readback:string){
  const q=norm(asked).split(/(?<=[.!?])\s+/u).at(-1)??''
  const r=norm(readback)
  if([q,r].some(s=>!s.endsWith('?')||/(?:^| )(?:или|либо|не|если)(?!\p{L})/u.test(s)))return false
  const loading=/погрузк|погрузить|загрузить|грузить/u
  return loading.test(q)&&/(?:вы |ваш|готовы|сможете|можете)/u.test(q)&&
    /^(?:(?:нет|не|ну|я)[, ]+)?(?:вы )?сами (?:сделайте|грузите|погрузите|загрузите)[.!]*$/u.test(norm(source))&&
    loading.test(r)&&/(?:^| )мы (?:сами |своими силами )/u.test(r)
}
function singlePrice(text:string,allowBare=false){
  const nums=active(text)
  const prices=nums.filter(n=>n.role==='price')
  return prices.length===1 ? prices[0] : allowBare&&nums.length===1&&nums[0].role==='other'?nums[0]:undefined
}
function equivalent(n:TradeNumber, value:number){
  if(n.unit==='incompatible'||n.value<=0||value<=0)return false
  if(n.basis==='kg'||n.unit==='RUB/kg')return Math.abs(n.value*1000-value)<1e-7
  if(n.value===value)return true
  // A short answer can only be expanded when the supplier accepts a full
  // readback with currency and weight. Never scale an explicit currency.
  return n.unit==='missing'&&n.value<100&&!n.currency&&!n.basis&&Math.abs(n.value*1000-value)<1e-7
}

// A manager may recap the previous answer and immediately ask about the
// next field. Only that last question supplies the context of a short reply.
export function answerPrompt(text:string){
  const last=text.trim().split(/(?<=[.!?;])\s+/u).at(-1)??''
  if(!last.endsWith('?'))return text.trim()
  return last.split(/,\s+(?=(?:а |тогда )?(?:сколько |каков|какая |какой |какие |откуда |где |поч[её]м |по какой ))/iu).at(-1)!
}
export function uncertainScale(text:string){
  // In casual speech an omitted "тысяч" is not a literal remainder.
  // Never infer that scale from the buyer's later, unconfirmed paraphrase.
  const s=norm(text)
  return /(?<!\p{L})(?:лям(?:а|ов)?|лимон(?:а|ов)?|мульт(?:а|ов)?|косар(?:ь|я|ей)|штук)(?!\p{L})/u.test(s)||
    /(?:миллион(?:а|ов)?|млн\.?)\s+(?:\d{1,3}(?!\d)|сто|двести|триста|четыреста|пятьсот|шестьсот|семьсот|восемьсот|девятьсот)(?!\s*(?:тыс|руб|₽))/u.test(s)
}

function qualityName(text:string){
  const hits=Object.entries(quality).filter(([,term])=>term.test(norm(text)))
  return hits.length>1?'mixed':hits[0]?.[0]
}
function citedNumber(src:string,quote:string,num:TradeNumber){
  return active(quote).some(n=>n.value===num.value) && numericText(src).split(' ').includes(String(num.value))
}

// A supplier's explicit rate is a CRM observation. No affirmative reply
// is necessary. A question may supply the unit and delivery terms only.
// In particular never take the amount itself from a buyer's readback.
export function statedRate(id:string,value:number,source:string,quote:string,question:string,currency?:'RUB'){
  if(!['price','delivered_price'].includes(id)||value<=0||uncertainScale(source)||risky(source)||asksBuyer(source))return false
  const s=norm(source),q=norm(question)
  // A tax exclusion is not a negation of the offered amount.
  const terms=s.replace(/(?:ндс не (?:включен[оа]?|входит)|не включен[оа]? ндс)(?!\p{L})/gu,'')
  if(/[?]|за (?:всю|все|партию|машину|рейс)|итого|суммарно|(?:в|за) (?:месяц|год|неделю|день)|(?:^|\s)(?:не|вроде|может|если|было|раньше|вчера|продал[аи]?|будет от)(?!\p{L})/u.test(terms))return false
  const side=basis(s)??basis(q)??'place'
  if(side!==expectedSide(id))return false
  const details=priceQuestion(q)&&!/(?:за (?:партию|всю|машину|рейс|кило)|за кг|центнер|доллар|евро|тенге|\$|€|\bUSD\b)/iu.test(q)
  const n=singlePrice(source,details)
  if(!n||n.value!==value||n.shorthand||n.unit==='incompatible'||n.basis==='kg'||!citedNumber(source,quote,n))return false
  if(n.role!=='other'&&active(source).some(m=>m.role==='other'))return false
  if(n.unit==='RUB/t')return true
  if(!details)return false
  const perTonne=n.basis==='t'||/(?:за|на) (?:одну )?тонну|\/\s*т(?!\p{L})/u.test(q)
  const rubles=n.currency==='RUB'||currency==='RUB'&&!n.currency||/рубл|руб\.?\s|₽/u.test(q)
  return perTonne&&rubles&&(value>=1000||n.currency==='RUB')
}

export type Exchange={id:string,value:Fact['value'],source:string,quote:string,asked:string,
  readback:string,nearby:string[],direct:boolean,unitAnswer?:string,previousBid?:string,previousQuestion?:string}
// Returns a source category only when the exchange verifies one specific
// condition. The caller separately verifies the speaker, lot, timing and yes.
export function exchange(x:Exchange):'direct'|'spread'|undefined{
  const {id,value,source,quote,asked,readback,nearby}=x
  if(!commercialField(id)||risky(readback)||asksBuyer(source))return
  const side=expectedSide(id)
  const from=basis(source)??basis(asked)??nearby.map(basis).find(Boolean)
  const to=basis(readback)
  if(side&&to&&to!==side)return
  if(id==='price'||id==='delivered_price'){
    if(typeof value!=='number'||uncertainScale(source)||uncertainScale(readback)||risky(source)||source.includes('?'))return
    const check=singlePrice(readback)
    if(!check||check.value!==value||check.shorthand)return
    const n=singlePrice(source,priceQuestion(asked))
    if(!n||!citedNumber(source,quote,n))return
    // A competing bid is only usable together with the supplier's own
    // explicit increment and an immediately accepted offer for this lot.
    if(id==='price'&&from==='gap'&&x.direct&&x.previousBid&&x.previousQuestion){
      const bid=singlePrice(x.previousBid)
      if(!bid||risky(x.previousBid)||basis(x.previousBid)!=='bid'||basis(asked)!=='gap'||
        !/с места|самовывоз/u.test(norm(x.previousQuestion))||to!=='place'||
        !/готов|отда(?:ть|дите)|продад/u.test(norm(readback))||n.unit!=='RUB/kg'||
        bid.basis!=='kg'||bid.unit==='incompatible'||n.value<=0||bid.value<=0||
        Math.abs((bid.value+n.value)*1000-value)>1e-7||check.basis!=='t'||
        !['missing','RUB/t'].includes(check.unit))return
      return 'spread'
    }
    if((from??to)!==side||!equivalent(n,value)||check.unit!=='RUB/t')return
    if(!to&&!x.direct)return
    if((n.value!==value||n.shorthand)&&!x.direct)return
    return 'direct'
  }
  if(id==='volume'){
    if(typeof value!=='number'||value<=0||risky(source)||source.includes('?'))return
    const numbers=active(source)
    const bare=numbers.length===1&&numbers[0].role==='other'&&/сколько тонн|объем|вес|масса/u.test(norm(asked))
    const quantity=possibleQuantity(source,asked)&&!!x.unitAnswer&&tonneAnswer(x.unitAnswer)
    const scoped=numbers.filter(n=>n.role==='volume'||bare||quantity)
    const check=active(readback).filter(n=>n.role==='volume')
    if(scoped.length!==1||!citedNumber(source,quote,scoped[0])||scoped[0].unit==='incompatible'||
       scoped[0].value!==value||check.length!==1||check[0].unit!=='t'||check[0].value!==value)return
    return 'direct'
  }
  if(Object.hasOwn(quality,id)){
    if(typeof value!=='number'||value<0||value>100||risky(source)||source.includes('?'))return
    const numbers=active(source)
    const check=active(readback).filter(n=>n.role==='percent')
    if((qualityName(source)??qualityName(asked))!==id||qualityName(readback)!==id||
      numbers.length!==1||!['percent','other'].includes(numbers[0].role)||
      numbers[0].value!==value||check.length!==1||check[0].value!==value||
      !citedNumber(source,quote,numbers[0])||/ндс/u.test(norm(source+' '+readback)))return
    // A bare quality figure requires the unit to be spoken by the supplier.
    if(numbers[0].unit!=='%'&&!x.unitAnswer)return
    return 'direct'
  }
  if(id==='wheat_class'){
    if(!/класс/u.test(norm(source+' '+asked))||!/класс/u.test(norm(readback)))return
    return 'direct'
  }
  if(side&&((from??to)!==side||!to&&!x.direct))return
  if(taxIds.includes(id)&&(!/ндс/u.test(norm(readback))||/или|либо/u.test(norm(readback))))return
  return 'direct'
}

// A matching spoken recap corroborates a supplier's *explicit* statement.
// Never infer a missing digit/unit, or treat a reply to the NEXT question
// as agreement with the recap. The full commercial verifier still owns
// negotiated figures, corrections and conversions.
export function repeatedStatement(id:string,value:number,source:string,quote:string,asked:string,recap:string){
  if(id!=='volume'&&!Object.hasOwn(quality,id))return false
  if(id==='volume'){
    // A supplier may correct the buyer's role before stating the stock.
    // Ignore the preamble only if it contains no figure or qualification.
    const tail=source.split(/(?<=[.!])\s+/u).at(-1)!
    const before=source.slice(0,source.length-tail.length)
    if(before&&!active(before).length&&/^(?:у (?:меня|нас) есть|в наличии) /iu.test(tail)&&
       !/если|вместо|раньше|не знаю|не помню|чуж|продан|например/iu.test(before)&&quote.includes(tail)){
      source=tail
      quote=tail
    }
    // A separate grade or a fully dimensioned unit price in the recap
    // is not another weight. Neither is evidence for its own CRM field.
    recap=recap.replace(/(?<![\p{L}\d.,])[1-6](?:-?(?:го|й))? класса?(?!\p{L})/giu,' ')
      .replace(/ по \d+(?:[.,]\d+)? (?:рубл(?:ей|я|ь)|₽) за тонну(?!\p{L})/giu,' ')
  }
  if(!Number.isFinite(value)||source.includes('?')||risky(source)||risky(recap)||asksBuyer(source)||
    /(?<!\p{L})(?:не|нет|только если|вместо|либо|или|если|больше|меньше|цена|за тонну|пример|по памяти|неверно)(?!\p{L})|ндс|рубл|стоит|₽/u.test(norm(source+' '+recap)))return false
  const numbers=active(source),echo=active(recap)
  const unit=id==='volume'?'t':'%'
  if(numbers.length!==1||echo.length!==1||numbers[0].unit!==unit||echo[0].unit!==unit||
     numbers[0].value!==value||echo[0].value!==value||!citedNumber(source,quote,numbers[0])||
     value<0||id!=='volume'&&value>100)return false
  if(id==='volume')return value>0&&!/продали|было|купили|предложили|машин|по \d|суммарно|всего на|на кажд/u.test(norm(source+' '+recap))
  const label=qualityName(source)
  return (label??qualityName(answerPrompt(asked)))===id&&qualityName(recap)===id
}

// Scope a later correction to its own term. Ambiguous changes stay on review.
export function sameCondition(f:Field,source:string,question:string){
  if(Object.hasOwn(quality,f.id))return (qualityName(source)??qualityName(answerPrompt(question)))===f.id
  if(f.id==='wheat_class')return /класс/u.test(norm(source+' '+question))
  const side=expectedSide(f.id)
  if(!side)return true
  const actual=basis(source)??basis(question)
  return !actual||actual==='mixed'||actual===side
}
export function appliesToQuote(f:Field,text:string,question:string){
  if(f.id==='buyer_quote_request')return asksBuyer(text)
  if(f.id==='wheat_class')return /класс/u.test(norm(text+' '+question))
  const side=expectedSide(f.id)
  return !side|| (basis(text)??basis(question))===side
}

// Guard an already generated procurement reply. There is no playlist or
// turn counter selecting questions. This only handles errors that can be
// identified before sending the sentence to the local synthesizer.
export function supplierSpeech(phrase:string, userText:string,voice:CampaignVoice=defaultVoice){
  const clean=phrase
    .replace(/^(?:(?:хорошо|отлично|поняла?|спасибо)(?:, (?:спасибо|поняла?|извините))?[.!]\s+){2,}/iu,'')
    // Keep the model's actual question, including every condition. Only
    // unwrap an indirect request when the remainder can stand on its own.
    .replace(/^(?:пожалуйста,\s*)?(?:сообщите|уточните|подскажите|скажите)(?:,\s*пожалуйста)?,\s*((?:что|како[ейя]|какую|сколько|где|когда|откуда|в каком|по какой)\s+[^?!]+?)[.?]$/iu,'$1?')
    .replace(/^(?:скажите|подскажите), пожалуйста,\s+/iu,'')
    .replace(/^давайте (?:тогда )?уточним (?:следующий )?(?:параметр|момент)[:.,]\s+/iu,'')
    .replace(/^\p{Ll}/u,c=>c.toUpperCase())
  const recent=norm(userText)
  const s=norm(clean)
  // Refusals, recording and actual tool status have priority over questions.
  if(/не (?:звон|беспок|набира)|перезвон|занят|робот|кто вы|номер откуда|откуда .{0,15}номер/u.test(recent)
     ||/запис[ьи]|автоматическ|до свидания|беспокоить не будем|секунду, уточню/u.test(s))return phrase
  if(/что у вас .{0,26}(?:продаже|продажу).{0,70}какую культуру/u.test(s)&&s.endsWith('?'))
    return clean.replace(/,?\s+(?:и\s+)?(?:если можно,?\s+)?какую культуру[^?]*\?$/iu,'?').replace(/на продаже/iu,'на продажу')
  if(/район или точка самовывоза/u.test(s)&&s.includes('?'))return 'В каком районе забирать?'
  if(asksBuyer(recent)&&/цен|ндс|почем|сколько .{0,14}хотите/u.test(s)&&s.includes('?'))
    return maleVoice(voice)?'Понял вас. Передам условия на расчёт.':'Поняла вас. Передам условия на расчёт.'
  // The buyer collects the goods. Correct the pronoun only in a direct
  // seller-price question for pickup, without changing any price or unit.
  if(/^если вы (?:сами )?забер[её]те\s/iu.test(clean)&&/сколько хотите за тонну с места\?$/iu.test(clean))
    return clean.replace(/^если вы (?:сами )?забер[её]те/iu,'Если мы сами заберём')
  if(/(?:продукт|товар|культур[аыу]|зерно).{0,38}вас интересует|что вы (?:хотите купить|закупаете)/u.test(s)&&s.includes('?'))
    return 'С какой партии начнём?'
  if(!recent)return clean||phrase
  if(/пол[ -]?(?:перв|втор|трет|четверт|пят|шест|седьм|восьм|девят|десят|одиннадцат|двенадцат)/u.test(recent)&&
      /время|час|минут|ноль.ноль|\d+:\d+|по москве/u.test(s)&&/\d/u.test(numericText(s)))
    return 'Уточните, пожалуйста, во сколько, в часах и минутах?'
  // Only block a proposed proper name when dictating an address back.
  // Never reuse a previous assistant guess as evidence for a new place.
  const places=clean.matchAll(/(?:[Гг]ород(?:е|а)?|[Сс]ел[оеа]|[Дд]еревн[яеи]|[Сс]таниц[аеы]|[Уу]лиц[аеы]|(?<!\p{L})[Сс]о?|(?<!\p{L})[Ии]з)\s+([А-ЯЁ][а-яё-]{3,})/gu)
  if(/самовывоз|забират|забер|отгруз|улиц|деревн|станиц|город[еа ]/u.test(s)&&
     [...places].some(m=>!recent.includes(norm(m[1]).replace(/[аыиеуя]$/u,''))))
    return 'Как точно называется место отгрузки?'
  return clean||phrase
}
