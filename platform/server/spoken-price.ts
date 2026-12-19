import {norm,numericText,spokenTonnes,tradeNumbers} from './analysis-language.ts'
import {cropMentions} from './conversation-patterns.ts'

// Require the weight to be explicit in the last question. The only
// hypothetical here is buyer pickup, never a conditional quantity or bid.
const perTonne=/^(?:поняла?\. )?(?:а )?(?:если мы сами (?:заберем|вывезем)(?: со склада| всю партию)?, )?(?:сколько(?: хотите| просите| будет| рублей)?|какая цена) за тонну(?: хотите| просите)?(?: с места| со склада)?\?$/u
const readback=/^(?:(\p{L}+)(, | — ))?([\p{L}\d ]+) (?:рубл(?:ь|я|ей)|руб|₽)(?: за тонну)?((?:,? (?:с места|со склада))?(?:, (?:верно|правильно))?\?)$/iu

function form(n:number,one:string,few:string,many:string){
  if(n%100>=11&&n%100<=14)return many
  return n%10===1?one:n%10>=2&&n%10<=4?few:many
}

// «Тысяча» takes the same feminine numerals as «тонна». Only the
// remainder before «рубль» needs masculine agreement.
export function spokenRubles(amount:number){
  const thousands=Math.floor(amount/1000),rest=amount%1000
  const parts:string[]=[]
  if(thousands)parts.push(spokenTonnes(String(thousands)),form(thousands,'тысяча','тысячи','тысяч'))
  if(rest)parts.push(spokenTonnes(String(rest)).replace(/одна$/u,'один').replace(/две$/u,'два'))
  parts.push(form(amount,'рубль','рубля','рублей'))
  return parts.join(' ')
}

// Only help the model ask for confirmation. A shorthand answer alone
// never establishes a confirmed commercial fact.
export function priceCheck(words:string,question:string):{amount:number,guard:(phrase:string)=>string}|undefined{
  if(!perTonne.test(norm(question)))return
  const source=norm(words).replace(/^тогда /u,'').replace(/\.$/u,'')
  if(!/^[а-я\d ₽]+$/u.test(source))return
  const numbers=tradeNumbers(source)
  if(numbers.length!==1)return
  const [{value:amount,currency}]=numbers
  if(!Number.isInteger(amount)||amount<=0||amount>=1_000_000)return
  const raw=numericText(source)
  if(!/^[1-9]\d*(?: (?:рубл(?:ь|я|ей)|руб|₽))?(?: за тонну)?$/u.test(raw))return
  if(currency!=='RUB'&&amount<1000)return
  const spoken=spokenRubles(amount)+' за тонну'
  if(/\d/u.test(spoken))return
  return {amount,guard(phrase){
    // A model can omit the pause after a product. Restore it only on a
    // successfully parsed one-price readback, never inside a number.
    const first=phrase.split(' ',1)[0]
    const input=/^\p{L}+$/u.test(first)&&cropMentions(first).length&&
      !phrase.startsWith(first+' — ')?first+','+phrase.slice(first.length):phrase
    const match=readback.exec(input)
    if(!match)return phrase
    const [,crop,separator,sum,tail]=match
    if(crop&&!cropMentions(crop).length)return phrase
    const prices=tradeNumbers(phrase)
    if(prices.length!==1||prices[0].currency!=='RUB'||prices[0].value<=0||
       numericText(sum)!==String(prices[0].value))return phrase
    const edited=(crop?crop+separator+spoken:spoken.replace(/^\p{Ll}/u,c=>c.toUpperCase()))+tail
    const after=tradeNumbers(edited)
    return after.length===1&&after[0].value===amount&&after[0].unit==='RUB/t'&&!after[0].shorthand?edited:phrase
  }}
}
