import {spokenUnits} from './quantities.ts'
// Extract explicit quantities from the caller only. Never derive prices from VAT.
type Message={role:string,content:string}
function units(raw:string){
 return spokenUnits(raw.toLowerCase()).replace(/(\d)[\s\u00a0]+(?=\d{3}(?!\d))/gu,'$1')
  .replace(/(\d+(?:[.,]\d+)?)\s*тыс(?:яч[аиу]?|\.)?(?![а-я])/gu,(_,n)=>String(Number(n.replace(',','.'))*1000))
}
export function callerTerms(history:Message[]){
 let volume='',price=''
 for(const {role,content} of history){
  if(role!=='user')continue
  const text=units(content)
  for(const m of text.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(тонн[а-я]*|т(?![а-я])|руб[а-я]*|₽)/gu)){
   if(m[2].startsWith('т'))volume=m[1]
   else price=m[1]
  }
 }
 return {volume,price}
}
export function checkedReply(history:Message[],reply:string){
 const {volume,price}=callerTerms(history)
 const spoken=callerTerms([{role:'user',content:reply}])
 const value=(s:string)=>Number(s.replace(',','.'))
 if(spoken.price&&(!price||value(price)!==value(spoken.price)))return 'Уточните, пожалуйста, цену за тонну.'
 if(spoken.volume&&(!volume||value(volume)!==value(spoken.volume)))return 'Уточните, пожалуйста, объём в тоннах.'
 return reply
}
