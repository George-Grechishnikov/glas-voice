import type { Config, Field, Fact } from '../shared.ts'
import { norm, numericText, tradeNumbers, type TradeNumber } from './analysis-language.ts'

// This policy only applies to the expanded procurement schema. It validates
// a proposed value, never sets one from a price list or a model utterance.
export function procurement(c:Config){
  const keys=new Set(c.fields.filter(f=>f.scope==='item').map(f=>f.id))
  return ['culture','price','delivered_price','buyer_quote_request'].every(k=>keys.has(k))
}

const taxIds=['vat','delivered_vat','floor_vat']
const quality:Record<string,RegExp>={protein:/протеин|бел(?:ок|к)/u,moisture:/влажност/u,gluten:/клейковин/u}
const ids=new Set(['price','delivered_price','volume',...taxIds,...Object.keys(quality),
  'negotiation_floor','other_bid','bid_gap','buyer_quote_request','wheat_class'])
export const commercialField=(id:string)=>ids.has(id)
export function asksBuyer(text:string){
  const s=norm(text)
  return !/не (?:надо|нужно|называйте|предлагайте)|не хочу/u.test(s) &&
    /(?:сначала|сами|первыми|сперва|я же говорю).{0,55}(?:назов|называ|предлож|предлага|ваш[ау] цен|свою цен)|(?:назовите|назови|называйте|предложите).{0,20}(?:вашу|свою) цен|(?:жду|хочу услышать|дайте).{0,16}ваш[еу] (?:цен|предложен)/u.test(s)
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

function qualityName(text:string){
  const hits=Object.entries(quality).filter(([,term])=>term.test(norm(text)))
  return hits.length>1?'mixed':hits[0]?.[0]
}
function citedNumber(src:string,quote:string,num:TradeNumber){
  return active(quote).some(n=>n.value===num.value) && numericText(src).split(' ').includes(String(num.value))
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
    if(typeof value!=='number'||risky(source)||source.includes('?'))return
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
    const scoped=numbers.filter(n=>n.role==='volume'||bare)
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

// Scope a later correction to its own term. Ambiguous changes stay on review.
export function sameCondition(f:Field,source:string,question:string){
  if(Object.hasOwn(quality,f.id))return (qualityName(source)??qualityName(question))===f.id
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
export function supplierSpeech(phrase:string, userText:string){
  const clean=phrase
    .replace(/^(?:(?:хорошо|отлично|понял|спасибо)(?:, (?:спасибо|понял|извините))?[.!]\s+)+/iu,'')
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
    return 'Понял вас. Передам условия на расчёт.'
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
