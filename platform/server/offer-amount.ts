import type {Call,OfferAmount} from '../shared.ts'
import {norm,numericText,tradeNumbers} from './analysis-language.ts'
import {cropIds} from './conversation-patterns.ts'

const millions=/(?<!\p{L})(?:лям(?:а|ов|ы)?|лимон(?:а|ов|ы)?|мульт(?:а|ов|ы)?|миллион(?:а|ов)?|млн)(?!\p{L})/gu
const risk=/приблиз|около |примерно|если |вроде |не знаю|не помню|(?:^| )(?:не|от|до|или|либо|минус|больше|меньше) |евро|доллар|тенге|валют|тысячных|процент|%|[$€]|предлагали|раньше|чужая|(?:^| )было /u
// Parse the *spoken amount* separately from the price-per-tonne field.
// Only a three-digit thousands group is a useful abbreviated remainder.
// Smaller remainders and conflicting amounts need clarification.
export function colloquialRubles(text:string):number|undefined{
  const s=norm(text)
  const markers=[...s.matchAll(millions)]
  if(markers.length!==1||risk.test(s)||/\d[.,]\d|половин|целых|десятых|сотых/u.test(s))return
  const token=markers[0],prefix=s.slice(0,token.index),tail=s.slice(token.index!+token[0].length)
  const heads=tradeNumbers(prefix)
  if(heads.length>1||heads.some(n=>n.unit!=='missing'||n.role==='percent'||n.currency))return
  const count=heads[0]?.value??1
  if(!Number.isInteger(count)||count<=0||count>=1000)return
  const digits=numericText(tail).split(' ').filter(x=>/^-?\d/u.test(x)).map(Number)
  if(digits.length>1||digits.some(n=>!Number.isInteger(n)||n<0))return
  const part=digits[0]??0
  if(part>=1e6)return
  if(/(?<!\p{L})тыс(?:яч[аиуе]?)?(?!\p{L})/u.test(tail)){
    if(part<1000||part%1000!==0)return
    return count*1e6+part
  }
  if(part===0&&!digits.length)return count*1e6
  if(part<100||part>999)return
  // A formal literal with a currency and no "тысяч" is ambiguous.
  if(/^миллион|^млн/u.test(token[0])&&/рубл|₽/u.test(tail))return
  return count*1e6+part*1000
}

const party=/за (?:всю |весь |все )?(?:партию|объем|разом)|за все(?!\p{L})|общая сумма|целиком/u
const tonne=/за (?:одну )?тонну|на тонну|\/т(?!\p{L})/u
const accept=/^(?:да|ага|подтверждаю|верно|точно|правильно|все (?:так|верно|правильно)|так и есть|именно|совершенно верно)[,.! ]*$/u
function basis(text:string):OfferAmount['basis']{
  const s=norm(text)
  if(risk.test(s)||/не за |ндс|килограмм|доставк|центнер|за кг/u.test(s)||party.test(s)===tonne.test(s))return 'unclear'
  return party.test(s)?'lot':'tonne'
}
function matches(text:string,value:number){
  const n=tradeNumbers(text)
  return colloquialRubles(text)===value||n.length===1&&n[0].value===value&&n[0].currency==='RUB'&&!n[0].shorthand
}

// "Yes" can confirm the amount without ever confirming its denominator.
// A subsequent question about VAT cannot supply the missing denominator.
export function readOfferAmount(call:Pick<Call,'transcript'>,at:number):OfferAmount|undefined{
  const lines=call.transcript,l=lines[at]
  if(!l||l.speaker!=='user'||l.source==='local'||l.text.includes('?'))return
  const rubles=colloquialRubles(l.text)
  if(!rubles)return
  const result:OfferAmount={rubles,basis:basis(l.text),ms:l.ms,quote:l.text}
  const related:NonNullable<OfferAmount['related']>=[]
  for(let i=at+1;i<Math.min(lines.length,at+5);i++){
    const line=lines[i],s=norm(line.text)
    if(line.source==='local'||cropIds(s).length||/перезвон|ндс|налог|протеин|влажност|отгруз|телефон|позвон/u.test(s))break
    if(line.speaker==='assistant'){
      if(!/сумм|рубл|лям|миллион|тонну|парти|объем|тысяч|цен[уа]|₽/u.test(s))break
      if(tradeNumbers(s).length&&!matches(s,rubles))break
      if(matches(s,rubles))result.readbackMs=line.ms
      related.push({ms:line.ms,quote:line.text})
      continue
    }
    const asked=lines[i-1]
    if(asked.speaker!=='assistant'||s.includes('?'))break
    if(accept.test(s)&&asked.ms===result.readbackMs&&asked.text.includes('?')&&!/или |либо /iu.test(asked.text)){
      result.confirmedMs=line.ms
      const agreed=basis(asked.text)
      if(result.basis==='unclear')result.basis=agreed
      else if(agreed!=='unclear'&&agreed!==result.basis)result.basis='unclear'
    }else if(basis(s)!=='unclear'&&!tradeNumbers(s).length&&/тонну|парти|объем|вес|сумм|целиком/iu.test(asked.text)){
      result.basis=basis(s)
    }else if(/^(?:нет|неверно|не так|ошиб|неправильн)/u.test(s))return
    else break
    related.push({ms:line.ms,quote:line.text})
    break
  }
  if(related.length)result.related=related
  return result
}
