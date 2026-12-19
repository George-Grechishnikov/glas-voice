import {explain} from './grain-faq.ts'
import {callerTerms} from './terms.ts'

export type Price={crop:string,place:string,rubles:number,vat:'с НДС'|'без НДС',from:string,until:string}
export type Lot={crop:string,volume:string,price:string,vat:string,place:string,date:string,quality:string}
const questions={
 crop:'Какую культуру предлагаете?',volume:'Какой объём предлагаете?',price:'Какая цена за тонну?',
 vat:'Цена с НДС или без?',place:'Откуда отгрузка?',date:'Когда можно отгрузить?'
}
type Field=keyof typeof questions
const fields=Object.keys(questions) as Field[]
const crops:Record<string,string>={пшениц:'пшеница',ячмен:'ячмень',кукуруз:'кукуруза',подсолнеч:'подсолнечник','ов[её]с':'овёс',соя:'соя',сою:'соя',рожь:'рожь'}
function blank():Lot{return {crop:'',volume:'',price:'',vat:'',place:'',date:'',quality:''}}
function normalized(s:string){return s.toLowerCase().replace(/ё/g,'е').replace(/[^а-яa-z0-9]+/g,' ').trim()}
function fieldOf(s:string):Field|undefined{
 if(/объ[её]м|сколько тонн|количеств/.test(s))return 'volume'
 if(/ндс|налог/.test(s))return 'vat'
 if(/цен|стоимост|поч[её]м|сколько.*тонн/.test(s))return 'price'
 if(/откуда|город|место|регион|где/.test(s))return 'place'
 if(/дат|когда|срок/.test(s))return 'date'
 if(/культур|что прода/.test(s))return 'crop'
}
export function quote(prices:Price[],lot:Lot,today=new Date().toISOString().slice(0,10)){
 const valid=prices.filter(p=>p&&typeof p.crop==='string'&&typeof p.place==='string'&&
  lot.crop&&lot.place&&normalized(p.crop)===normalized(lot.crop)&&normalized(p.place)===normalized(lot.place)&&
  Number.isSafeInteger(p.rubles)&&p.rubles>0&&['с НДС','без НДС'].includes(p.vat)&&(!lot.vat||lot.vat===p.vat)&&
  [p.from,p.until].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d)&&
  p.from<=today&&today<=p.until)
 if(valid.length!==1)return 'На сегодня подтверждённой цены у меня нет.'
 return 'По прайсу '+valid[0].rubles+' рублей за тонну '+valid[0].vat+'.'
}
export class GrainMemory{
 lots=[blank()]
 index=0
 asked=new Set<string>()
 last:Field|undefined
 ended=false
 pendingVAT=''
 summary(){
  const l=this.lot
  const known=[l.volume&&l.volume+' тонн',l.price&&l.price+' рублей за тонну',l.vat].filter(Boolean)
  return known.length?'Записала '+known.join(', ')+'.':'Пока нет подтверждённых условий.'
 }
 get lot(){return this.lots[this.index]}
 mark(reply:string){
  if(!reply.includes('?'))return
  const f=fieldOf(reply.toLowerCase())
  if(f){this.asked.add(this.index+':'+f);this.last=f}
 }
 blocked(field:Field){return !!this.lot[field]||this.asked.has(this.index+':'+field)}
 next(){
  const f=fields.find(f=>!this.blocked(f))
  return f?questions[f]:'Спасибо, условия записала.'
 }
 accept(raw:string,prices:Price[]=[]){
  const carried=this.pendingVAT
  this.pendingVAT=''
  const s=(carried&&/^\s*ндс/iu.test(raw)?carried+' '+raw:raw).toLowerCase().replace(/отброск(?=[аиу])/g,'отгрузк').replace(/цен[аы] тоже(?=[.!?, ]|$)/g,'цена та же')
  if(this.ended)return ''
  if(/не звоните|не интересно|неинтересно|отказываюсь|больше не звони|не прода[юеё]/.test(s)){
   this.ended=true;return 'Поняла, больше не звоню. До свидания!'
  }
  if(/до свидания|всего доброго|завершите разговор/.test(s)){this.ended=true;return 'Спасибо, до свидания!'}
  const explanation=explain(s.replace(/^(?:без |с )?ндс[.,]?\s+/,''))
  if(explanation){
   if(carried&&s.startsWith(carried+' ндс'))this.lot.vat=carried==='без'?'без НДС':'с НДС'
   return explanation
  }
  const crop=Object.entries(crops).find(([k])=>new RegExp('(?:^|[^а-яё])'+k).test(s))?.[1]
  const terms=callerTerms([{role:'user',content:s}])
  const explicit=/ещ[её] одна партия|другая партия|новая партия|вторая партия/.test(s)
  const nth=/(перв|втор|трет)[а-яё]* парти/.exec(s)
  const which=nth?['перв','втор','трет'].indexOf(nth[1]):-1
  if(which>=0&&this.lots[which])this.index=which
  else if((explicit||crop&&this.lot.crop&&crop!==this.lot.crop&&terms.volume&&!/поправ|ошиб/.test(s))&&Object.values(this.lot).some(Boolean)){
   this.index=this.lots.push(blank())-1;this.last=undefined
  }else if(crop&&/записал|напомн|по какой/.test(s)){
   const i=this.lots.findIndex(x=>x.crop===crop)
   if(i>=0)this.index=i
  }
  const l=this.lot,old={...l}
  if(crop&&(!l.crop||l.crop===crop||terms.volume||explicit||/поправ|ошиб/.test(s)))l.crop=crop
  if(terms.volume)l.volume=terms.volume
  if(terms.price)l.price=terms.price
  const bare=/^\s*(\d+(?:[.,]\d+)?)\s*[.!]?\s*$/.exec(s)
  if(bare&&this.last&&['volume','price'].includes(this.last)&&!l[this.last])l[this.last]=bare[1]
  if(/(?:^|\s)(без|с)[.!]?$/u.test(s)&&terms.price)this.pendingVAT=s.match(/(без|с)[.!]?$/u)![1]
  if(/без\s*ндс|ндс нет/.test(s))l.vat='без НДС'
  else if(/с\s+ндс|ндс включ/.test(s))l.vat='с НДС'
  const place=/(?:из |отгрузка (?:в |с )?|город )([а-яё-]{3,})(?=[.,!?\s]|$)/.exec(s)?.[1]
  if(place&&!/^(когда|завтра|сегодня|будет|через|после|возможна|позже|склада|какого|где|зерна)$/.test(place))
   l.place=place.replace(/^(краснодар|воронеж|ростов|омск|ставропол[ья]|тамбов)а$/,'$1')
  const date=/(?:сегодня|завтра|послезавтра|в (?:понедельник|среду|пятницу|четверг|субботу|вторник|воскресенье)|через \d+ (?:дн[яей]+|недел[ьюи])|\d{1,2} (?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря))/.exec(s)
  if(date)l.date=date[0]
  const quality=/(?:класс\s*\d|\d[- ]*(?:го |й )?класс[а]?|(?:протеин|влажность)\s*\d+(?:[.,]\d+)?%?)/.exec(s)
  if(quality)l.quality=quality[0]
  if(/ваш[аиу] цен|по какой цене (?:бер|закуп)|сколько (?:дадите|платите)|ваша ставка|поч[её]м (бер|закуп)|какая (?:у вас )?цена/.test(s))return quote(prices,l)
  if(/слишком д[её]шево|мало да[её]те|не устраивает цена|цена низкая|дороже/.test(s)){
   return l.price?'Вашу цену записала. Повышение обещать не могу.':this.blocked('price')?'Повышение обещать не могу.':'Какую цену за тонну вы предлагаете?'
  }
  if(/неудобно говорить|нет времени|занят сейчас|сейчас занят/.test(s)){
   this.ended=true;return 'Не буду отвлекать. До свидания!'
  }
  if(/кто вы|вы робот|вы человек|с кем говорю/.test(s))return 'Я голосовая помощница по закупке зерна.'
  if(/записал|напомн|какой объ[её]м|сколько тонн|повторите условия|какую цену/.test(s)){
   return this.summary()
  }
  if((/закупаете|покупаете|бер[её]те/.test(s))&&crop&&!this.blocked('volume'))return 'Да, закупаем. Какой объём предлагаете?'
  if(this.pendingVAT&&!l.place&&!this.blocked('place'))return questions.place
  if(old.volume&&old.volume!==l.volume)return 'Исправила объём.'
  if(old.price&&old.price!==l.price)return 'Исправила цену.'
  if(explicit||Object.keys(l).some(k=>l[k as keyof Lot]!==old[k as keyof Lot])&&!s.includes('?')||/цен[аы] та же/.test(s))return this.next()
  if(/^(?:да|нет|угу|хорошо|не знаю|понятно|здравствуйте|алло)[\s.!?,]*$/.test(s))return this.next()
  return null
 }
 safeModel(text:string){
  const s=text.toLowerCase(),f=fieldOf(s)
  if(/\d|тысяч|рубл|миллион|договорились|гарантир|обещаю/.test(s))return this.next()
  if(s.includes('?')&&(!f||this.blocked(f)))return this.next()
  return text
 }
}
