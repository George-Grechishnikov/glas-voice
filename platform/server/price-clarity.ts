import {maleVoice,type CampaignVoice} from '../shared.ts'
import {norm,numericText,tradeNumbers} from './analysis-language.ts'
import {cropIds,type Spoken} from './conversation-patterns.ts'
import {colloquialRubles} from './offer-amount.ts'
import {currencyCompletion} from './currency-reply.ts'
import {asksInclusion} from '../language/tax.ts'
import {rateUnits} from '../language/evidence.ts'

const request=/(?:цен[ауеы]|стоимость|сколько|почем|сумм|рубл|₽)/u
const perTonne=/(?:за|на) тонну(?!\p{L})|\/т(?!\p{L})/u
const excluded=/достав|довез|привез|перевоз|аванс|предлагал|давали|чужая|расход|ставк|ниже|выше|миним|максим|порог|весь объем|по отдельности|валют|доллар|евро|тенге|юан|кг|кило|[€$]|или (?:без|с) ндс/u
const competingTopic=/сколько тонн|объем|протеин|влажност|клейковин|процент|какой класс|при оплате|(?:и|или) (?:когда|где|во сколько|как|сколько)/u
const heading=/^(?:(?:ну|да|нет|тогда|точнее|вернее|поправка|у нас|получается|цена|за тонну|по)[,.:—\s]+)+/u
const vat=/(?<!\p{L})(?:без ндс|с ндс|ндс (?:не )?(?:включен[оа]?|входит)|(?:не )?включен[оа]? ндс|плюс ндс|ндс сверху)(?!\p{L})/u
const amountWords=/^[\d ,.]+(?: (?:₽|р|руб|рубл(?:ь|я|ей)))?(?: за тонну)?$/u

function ambiguousLot(lines:readonly Spoken[],q:string){
  const offered=new Set(lines.filter(t=>t.speaker==='user'&&
    !/[?]|(?:^|\s)(?:не|нет|кроме|пока|куплю|купим|продали|закончился|закончилась)(?:\s|[,.!]|$)/u.test(norm(t.text)))
    .flatMap(t=>cropIds(t.text)))
  let active=cropIds(q)
  // A brief request to repeat the price can omit the name from the full
  // question. A list is not evidence that the first product is the target.
  for(let i=lines.length-1;i>=0&&!active.length;i--){
    const text=norm(lines[i].text)
    if(/друг(?:ая|ой|ую)|следующ|втор(?:ую|ой|ая) парти/u.test(text))break
    active=cropIds(text)
  }
  return active.length>1||offered.size>1&&!active.length||!!offered.size&&!!active.length&&!offered.has(active[0])
}

// Only parallel, explicitly named rates qualify as separate prices.
// Two partial numbers in one answer do not establish two offers.
function separatePrices(text:string,count:number){
  const clauses=text.split(/[,;]\s+|\s+(?:и|а)\s+/u).filter(p=>tradeNumbers(p).some(n=>n.role==='price'))
  const names=clauses.map(cropIds)
  return clauses.length===count&&names.every(ids=>ids.length===1)&&new Set(names.flat()).size===count
}

type PriceStep={move:'askTax'|'priceHeard',repair?:never,basis?:'lot'|'tonne'}|{repair:string,move?:never,basis?:'unknown'}
const priceMoves=['sum','prices','bundle','correction','listen','continue','confirmed','estimate','unit','tax','askTax','narrow']

// The evidence parser resolves colloquial rubles independently of the
// weight. No conversion between a total and a rate belongs in this turn.
const forLot=/(?:за )?(?:всю партию|весь объем)|за (?:партию|все|объем)(?!\p{L})|целиком/u
const basisQuestion='Это за тонну или за всю партию?'
const basisAgain='А за какой именно объём?'
export function weightBasis(text:string){
  if(/[?]|(?:^| )(?:если|не|или|либо|наверное|может)(?!\p{L})/u.test(text))return
  const lot=forLot.test(text),tonne=perTonne.test(text)
  return lot===tonne?undefined:lot?'lot' as const:'tonne' as const
}
const slang=/(?<!\p{L})(?:лям|мульт|лимон)(?:а|ов|ы)?(?!\p{L})/u
const fullQuestion='Назовите словами, сколько рублей и за какой объём?'
const correctionQuestion='А если без сокращений, сколько это в рублях и за какой вес?'
const amountOnly='Сколько это в рублях, если назвать сумму целиком?'
const accepted=/^(?:да|верно|точно|правильно|все (?:так|верно|правильно)|так и есть|подтверждаю)[.! ]*$/u
const denied=/^(?:нет[,! .]*)+$|^(?:нет,? )?(?:неверно|не так|неправильно)[.! ]*$/u

function knownAmount(prior:readonly Spoken[],t:string,q:string):PriceStep|undefined{
  if(/[?]|(?:перезвон|не звон|не надо|не буду|не хочу|достав|предлагали|доллар|евро|валют)/u.test(t))return
  const current=colloquialRubles(t)
  const recent=prior.slice(-7)
  const at=recent.findLastIndex(l=>l.speaker==='user'&&colloquialRubles(l.text)!=null)
  if(current==null&&at<0)return
  if(current!=null&&!request.test(q)&&!perTonne.test(q)&&!request.test(t)&&at<0)return
  const open=():PriceStep=>{
    const checks=recent.filter(l=>l.speaker==='assistant'&&[basisQuestion,basisAgain].includes(l.text.trim()))
    if(checks.length>=2)return {repair:'Условия пока оставлю на проверку.'}
    return {repair:checks.length?basisAgain:basisQuestion,basis:'unknown'}
  }
  const priorTurns=current==null?recent.slice(at):[]
  const basis=weightBasis(t)
  const taxAnswer=/ндс|налог/u.test(q)&&(/ндс|налог/u.test(t)||accepted.test(t)||denied.test(t))
  if(current==null){
    // Only the immediately discussed price can acquire a unit. A new
    // offer, unrelated question or amount ends this short clarification.
    if(!/рубл|миллион|тысяч|ндс|сумм|цен[ауеы]|за тонну|за какой.+объем/u.test(q)||
      !basis&&!taxAnswer&&!accepted.test(t)&&!denied.test(t))return
    if(priorTurns.slice(1).some(l=>l.speaker==='user'&&(cropIds(l.text).length||
      tradeNumbers(l.text).some(n=>n.role==='price'))))return
    if(cropIds(t).length||tradeNumbers(t).some(n=>n.role==='price'))return
  }
  // Agreement with the amount only, or an answer to a VAT question,
  // cannot confirm a weight inserted by the assistant in a preceding sentence.
  const asked=q.split(/(?<=[.!?])\s+/u).at(-1)??''
  const confirmed=current==null&&accepted.test(t)&&asked.endsWith('?')&&
    !/ндс|налог|или|либо/u.test(asked)&&
    (!tradeNumbers(asked).length||colloquialRubles(asked)===colloquialRubles(priorTurns[0].text))
      ?weightBasis(asked.slice(0,-1)):undefined
  const previous=priorTurns.filter(l=>l.speaker==='user').map(l=>weightBasis(norm(l.text))).findLast(Boolean)
  const unit=basis??confirmed??(taxAnswer?previous:undefined)
  if(!unit)return open()
  const tax=taxAnswer||vat.test(t)||priorTurns.some(l=>l.speaker==='user'&&vat.test(norm(l.text)))
  return {move:tax?'priceHeard':'askTax',basis:unit}
}

function clarifyAmount(prior:readonly Spoken[],t:string,q:string):PriceStep|undefined{
  const recent=prior.slice(-6)
  const at=recent.findLastIndex(l=>l.speaker==='user'&&slang.test(norm(l.text))&&colloquialRubles(l.text)==null)
  const correction=denied.test(t)||/^нет[,. ]/u.test(t)
  const shorthand=slang.test(t)&&colloquialRubles(t)==null
  if(!shorthand&&at<0)return
  if(shorthand&&!request.test(q)&&!perTonne.test(q)&&at<0)return
  if(/[?]|(?:доллар|евро|валют|чужая|порог|предлагали|до свидания|перезвон|не звон|не надо|не хочу|не буду)/u.test(t))return
  const answered=recent.slice(at+1).some(l=>l.speaker==='user'&&!slang.test(norm(l.text))&&
    tradeNumbers(l.text).some(n=>n.currency==='RUB'&&!n.superseded))
  if(!shorthand){
    if(!answered&&[fullQuestion,correctionQuestion,amountOnly].some(ask=>norm(ask)===q)&&
      !/ндс|вс[ею]|парти|достав|примерно|около|если|либо|или/u.test(t)){
      const numbers=tradeNumbers(t)
      const n=numbers[0]
      if(numbers.length===1&&n.currency==='RUB'&&n.value>0&&!n.shorthand){
        if(n.unit==='missing')return {repair:'А за какой объём эта сумма?'}
        if(n.unit==='RUB/t')return {move:'askTax'}
      }
    }
    if(answered||!accepted.test(t)&&!denied.test(t)&&!(/ндс/u.test(t)&&/ндс/u.test(q)))return
    if(!/рубл|миллион|тысяч|ндс|сумм|цен[ауеы]/u.test(q))return
    const numbers=tradeNumbers(q)
    if(accepted.test(t)&&q.endsWith('?')&&numbers.length===1&&numbers[0].unit==='RUB/t'&&
      !numbers[0].shorthand&&!/парти|всего|ндс|или|либо|достав/u.test(q))return {move:'askTax'}
  }
  const checks=recent.filter(l=>l.speaker==='assistant'&&[fullQuestion,correctionQuestion,amountOnly].includes(l.text.trim()))
  if(checks.length>=2)return {repair:'Сумму пока оставлю на проверку.'}
  const candidate=correction?correctionQuestion:perTonne.test(q)&&!shorthand?amountOnly:fullQuestion
  return {repair:checks.at(-1)?.text===candidate?amountOnly:candidate}
}

// The seller may repeat the exact amount after a VAT question. A disputed
// ASR answer is absent from dialogue history, leaving two adjacent prompts.
// Keep the unit only across this short exchange, never across offers.
function repeatsRate(prior:readonly Spoken[],text:string){
  if(!amountWords.test(numericText(text.replace(/[.!]+$/u,''))))return false
  const at=prior.findLastIndex(line=>line.speaker==='user')
  const prompts=prior.slice(at+1)
  if(at<0||!prompts.length||prompts.length>2||!prompts.every(line=>asksInclusion(line.text)))return false
  const original=rateUnits(norm(prior[at].text))
  if(!amountWords.test(numericText(original.replace(/[.!]+$/u,'')))||ambiguousLot(prior,''))return false
  const before=tradeNumbers(original),after=tradeNumbers(text)
  return before.length===1&&after.length===1&&before[0].unit==='RUB/t'&&after[0].unit==='missing'&&
    after[0].currency==='RUB'&&!before[0].shorthand&&!after[0].shorthand&&
    before[0].value>0&&before[0].value===after[0].value
}

// Conversation policy only. The CRM checks its own evidence independently.
// A verbal yes is unnecessary for a seller's explicit, unconverted rate.
export function priceStep(move:string,history:readonly Spoken[],words:string,question:string,voice:CampaignVoice):PriceStep|undefined{
  if(!priceMoves.includes(move))return
  const t=rateUnits(norm(words))
  const end=history.at(-1)
  const includesAnswer=end?.speaker==='user'&&norm(end.text)===norm(words)
  const prior=includesAnswer?history.slice(0,-1):history
  const last=prior.findLast(l=>l.speaker==='assistant')
  const prompt=rateUnits(norm(last?.text??question))
  if(asksInclusion(prompt)&&repeatsRate(prior,t))return {move:'askTax',basis:'tonne'}
  if(includesAnswer&&currencyCompletion(history,history.length-1)&&
      !ambiguousLot(prior,norm(history.at(-4)!.text)))return {move:'askTax',basis:'tonne'}
  const abbreviated=knownAmount(prior,t,prompt)??clarifyAmount(prior,t,prompt)
  if(abbreviated)return abbreviated
  if(!t||/[?;…]|(?<!\p{L})(?:если|около|примерно|вроде|между|от|до|возможно|наверное|либо|или|кажется|не знаю|не помню)(?!\p{L})/u.test(t)||
     excluded.test(t)||/в месяц|в год|за всю|за весь|по памяти|не отдам|не продам|не прода|не хочу|не буду|не готов/u.test(t))return
  // LastSpokenQuestion can be stale after a request ending with a period.
  const q=prompt.split(/(?<=[.!?])\s+/u).at(-1)??''
  // The actual last utterance may be an imperative followed by an aside.
  // Limit scope to its price clause. Never infer a unit from an older question.
  const priceClause=q.split(/[,;]? (?:с учет|учитывая|раз |пока |поскольку )/u)[0]
  const asked=request.test(priceClause)&&perTonne.test(priceClause)&&!excluded.test(q)&&!competingTopic.test(priceClause)&&
    (q.endsWith('?')||/скажите|назовите|уточните|повторите|нужна цена|давайте (?:тогда )?уточним/u.test(q))
  if(!asked&&!perTonne.test(t))return
  const body=t.replace(heading,'').replace(/[.!]+$/u,'').trim()
  const source=body.replace(vat,'').replace(/^[, ]+|[, ]+$/gu,'').replace(heading,'').trim()
  const numbers=tradeNumbers(source).filter(n=>!n.superseded)
  if(!numbers.length){
    // The recognizer can finalize VAT as a second consecutive turn.
    // Keep an unresolved unit open only across that immediate split.
    const previous=prior.at(-1)
    if(asked&&vat.test(t)&&!cropIds(t).length&&previous?.speaker==='user'&&prior.at(-2)?.speaker==='assistant'){
      const quotes=tradeNumbers(previous.text)
      if(quotes.length===1&&quotes[0].unit==='incompatible'){
        const pending=priceStep('sum',prior,previous.text,q,voice)
        if(pending?.repair)return pending
      }
    }
    return
  }
  const raw=numericText(source)
  const repeat=():PriceStep=>{
    const first='Повторите цену за тонну целиком, пожалуйста?'
    const second=(maleVoice(voice)?'Не разобрал':'Не разобрала')+', сколько рублей за тонну?'
    const recent=prior.filter(l=>l.speaker==='assistant').slice(-2)
    if(recent.length===2&&recent.every(l=>[first,second].includes(l.text.trim())))
      return {repair:'Сумму пока оставлю на проверку.'}
    return {repair:/повторите|целиком/u.test(q)?second:first}
  }
  const prev=prior.at(-1)
  const simple=asked&&amountWords.test(raw)
  if(simple&&(numbers.length!==1||prev?.speaker==='user'&&tradeNumbers(prev.text).length||
     /\d[.,]\d/u.test(source)||/\d\s*[, .]\s*\d|[.,]$/u.test(raw)))return repeat()
  const prices=numbers.filter(n=>n.role==='price'||simple&&n.role==='other')
  // An unrecognized unit after a quoted amount must not inherit the
  // buyer's unit. Keep the same bounded repair as for unclear amounts.
  if(asked&&numbers.length===1&&prices.length===1&&prices[0].currency==='RUB'&&
     prices[0].unit==='incompatible'&&/за \p{L}+/u.test(source)&&!ambiguousLot(prior,q))return repeat()
  if(!prices.length||prices.some(n=>n.unit==='incompatible'||n.basis==='kg'||n.shorthand||
    !Number.isSafeInteger(n.value)||n.value<=0||n.value>=1_000_000||n.value<1000&&!n.currency))
    return simple&&!prices[0]?.shorthand?repeat():undefined
  if(prices.length>1&&!separatePrices(t,prices.length))return
  if(!simple&&numbers.some(n=>n.role==='other'))return
  const ids=cropIds(t)
  if(prices.length===1&&(ids.length>1||!ids.length&&ambiguousLot(prior,q)))
    return {repair:'К какой культуре относится эта цена?'}
  if(prices.some(n=>!n.currency)&&!(asked&&/рубл|₽/u.test(q)))return {repair:'А в какой валюте цена?'}
  const tax=vat.test(t)&&(prices.length===1||/везде|обе|обоих|обеих|все|кажд/u.test(t)||
    t.split(/[,;]\s+|\s+(?:и|а)\s+/u).filter(p=>vat.test(p)&&tradeNumbers(p).some(n=>n.role==='price')).length===prices.length)
  return {move:tax?'priceHeard':'askTax'}
}
