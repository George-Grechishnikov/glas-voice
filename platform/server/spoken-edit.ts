import {norm,numericText,tradeNumbers} from './analysis-language.ts'

// Restrict deletion to an incidental percentage between one named crop
// and an explicit pickup point. A second lot or extra condition won't fit.
const readback=new RegExp([
  '^(?:пожалуйста, )?подтвердите(?:, пожалуйста)?[:,] ',
  String.raw`(за тонну [\p{L}-]+) `,
  String.raw`с (?:протеином|влажностью|клейковиной|масличностью) \d+(?:[.,]\d+)?\s*(?:%|процент(?:а|ов)?) `,
  String.raw`((?:с вашего склада|со склада|с места)(?: в [\p{L}-]+(?:, (?:микрорайон|район|улица) [\p{L}-]+)?)?),? `,
  String.raw`(вы (?:хотите|просите)) (.+)\?$`
].join(''),'iu')

// Edit only a complete question, after the commercial checks. Never
// generate a new turn, choose a product or take a value from the prompt.
export function spokenEdit(phrase:string,latestUser:string,lastHeardQuestion:string):string{
  if(!latestUser.trim()||!phrase.endsWith('?')||/[?!…;]/u.test(phrase.slice(0,-1)))return phrase

  const direct=phrase
    .replace(/^(какой объ[её]м [\p{L}-]+) доступен для ((?:само)?вывоз)а\?$/iu,'$1 на $2?')
    .replace(/^есть ли (?:у вас )?(?:какие(?:-то|-нибудь)? )?(?:особые )?показатели качества( [\p{L}-]+)?, которые (стоит|нужно|важно) учесть\?$/iu,'Что $2 учесть по качеству$1?')
  if(direct!==phrase)return direct

  // A readback of a single sum can contain an unrelated quality figure.
  // Keep the buyer/seller direction, the exact product and warehouse
  // (including the address) and attach the weight to the price. Leave
  // multiple lots, conditional pricing, taxes and corrections intact.
  const question=norm(lastHeardQuestion)
  if(!/сумм|цен[ауыое]|рубл|за тонну|почем/u.test(question)||
     /ндс|протеин|влажност|клейковин|масличност|партии|доставк|(?:^|\s)(?:или|либо) /u.test(question))return phrase
  const m=readback.exec(phrase)
  if(!m)return phrase
  const [,lot,place,verb,amount]=m
  const source=numericText(latestUser).replace(/ \.$/u,'')
  if(!/^[1-9]\d*(?:\.\d+)? (?:рубль|рубля|рублей|₽)$/u.test(source)||numericText(amount)!==source)return phrase
  if(tradeNumbers(latestUser)[0]?.shorthand)return phrase
  const before=tradeNumbers(phrase)
  if(before.length!==2||before[0].role!=='percent'||before[1].role!=='price'||before[1].shorthand)return phrase
  const edited=(verb+' '+amount+' '+lot+' '+place+'?').replace(/^\p{Ll}/u,c=>c.toUpperCase())
  const after=tradeNumbers(edited)
  return after.length===1&&after[0].unit==='RUB/t'&&after[0].value===before[1].value?edited:phrase
}
