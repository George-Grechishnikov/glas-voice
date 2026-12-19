import type {Call,Config} from '../shared.ts'
import type {Extraction} from './analysis.ts'
import {norm} from './analysis-language.ts'
import {callbackRequest} from './callback.ts'
import {cropMentions} from './conversation-patterns.ts'
import {eveningRequest} from './follow-up.ts'
import {classifyRecipient} from './recipient.ts'

type Stage=Extraction['stage']
const words=(s:string)=>norm(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim()
const stockTopic=/(?:на продаж[уе]|в наличии|в продаже|остатк|из культур|прода[ею]те|продали|выставляете|придерживаете|по зерну)/u
const product=/(?:^| )(?:зерн[оау]|зерновые|масличные|товар[а]?|урожай|урожая|партия|партию|продукци[яию]|остатк[иов]+)(?: |$)/u
const farm=/(?:^| )(?:да (?:это )?хозяйство|мы (?:хозяйство|фермеры)|у нас (?:свое )?хозяйство|мы (?:сами )?(?:выращиваем|производим))(?: |$)/u
const hedged=/(?:^| )(?:если|вдруг|например|может быть|говорят|говорил[аи]?|сказали|не уверен[а]?|наверное|у них|у него|у нее)(?: |$)/u
const sold=/(?:^| )(?<!не )(?:все (?:уже )?(?:рас)?прода(?:л[аи]?|но)|(?:рас)?продал[аи]? (?:уже )?все|(?:весь товар|весь урожай|все остатки) (?:уже )?(?:рас)?прод\p{L}*|(?:продавать нечего|нечего продавать))(?: |$)/u
const none=/(?:^| )(?:ничего (?:уже |сейчас |пока |больше )?(?:нет|не осталось|не прода[ею]м?|не продается)|нет (?:больше )?(?:ничего|зерна|товара|остатков)|(?:товара|зерна|остатков|в продаже|на продажу) (?:сейчас |пока |больше )?нет|(?:сейчас|пока) не прода[ею]м?)(?: |$)/u
const held=/(?:^| )(?<!не )(?:придерж(?:у|им|иваю|иваем)|пока держим|ждем (?:нового )?урожая|еще (?:идет уборка|убираем)|уборка (?:еще )?идет|(?:продадим|продам|продавать|выставим|выставлю) (?:только )?(?:позже|потом|не сейчас)|(?:пока|еще) рано продавать)(?: |$)/u
const harvest=/(?:^| )(?:после уборки|к уборке|после (?:сбора )?(?:нового )?урожая|после обмолота|после жатвы)(?: |$)/u
const notReady=/(?:^| )(?:продажа|продавать|продам|продадим|выставим|выставлю|будем продавать|будет|появится) (?:только )?(?:в (?:январ|феврал|март|апрел|мае|июн|июл|август|сентябр|октябр|ноябр|декабр)|в следующем|весной|летом|осенью|зимой|через (?:\d+ )?(?:месяц|недел)|позже|потом)/u
const active=/(?:^| )(?<!не )(?:продаю|продаем|в продаже есть|есть на продажу|сейчас есть|можем продать|готов[ыа]? продать|предлагаем|предлагаю|(?:хочу|хотим|хотел[аи]? бы|бы хотел[аи]?) (?:продать|продавать))(?: |$)/u
const busy=/(?:(?:^(?:сейчас )?|(?:^| )(?:я|мы|директор|руководитель) (?:сейчас )?)занят[аы]?|(?:^| )(?:нет времени (?:говорить|разговаривать)|не могу (?:сейчас )?(?:говорить|разговаривать)|неудобно (?:сейчас )?(?:говорить|разговаривать)))(?: |$)/u
const inStock=/(?:^| )(?<!не )(?:(?:есть|осталось|осталась) (?:зерно|товар|партия|остатки)|(?:зерно|товар|партия|остатки) (?:сейчас |пока )?(?:есть|в наличии|в продаже))(?: |$)/u
const callbackWords=/(?:^| )(?:(?:пере|по)?звоните|набери(?:те)?|созвонимся|(?:можно|можете) (?:мне |нам )?(?:пере|по)?звонить)(?: |$)/u
const restricted=/(?:^| )(?:кроме|остал[аи]сь|осталось|остался|не все|не продано|не продали)(?: |$)/u

// Use the seller's statement, not an offer suggested by the agent. A crop
// that is sold out or only expected at harvest is not an available lot.
export function stockStatus(text:string,aboutStock=false):'empty'|'later'|undefined{
  const s=words(text)
  if(text.includes('?')||hedged.test(s))return
  const named=product.test(s)||!!cropMentions(s).length
  if(!restricted.test(s)&&sold.test(s))return 'empty'
  if(held.test(s))return 'later'
  if(!named&&!aboutStock&&!/(?:^| )(?:продам|продадим|продавать|выставим|выставлю|продажа)(?: |$)/u.test(s))return
  if(!/(?:^| )не (?:будет|появится|продам|продадим|выставим)(?: |$)/u.test(s)&&
      (notReady.test(s)||harvest.test(s)&&!/(?:забрать|цена|отгруз|вывоз|достав)/u.test(s)))return 'later'
  if(!restricted.test(s)&&(none.test(s)||named&&/(?:^| )(?<!не )(?:распродан[аоы]?|распродал[аи]?|закончился|закончилась|закончилось)(?: |$)/u.test(s)))return 'empty'
}

// The real callback time is resolved independently. Never derive it from
// a season, the expected date of sale or a pickup arrangement.
export function offerStage(cfg:Config,call:Call,current:Stage):Stage{
  if(call.status!=='answered'||!cfg.fields.some(f=>f.id==='culture'&&f.scope==='item'))return current
  const proof=(id:string,line:number)=>cfg.stages.some(st=>st.id===id)?
    {id,source:{line,quote:call.transcript[line].text.trim()}}:null
  // Keep the offer in its column if a different lot is due later or the
  // seller asks us to call back. The contact owns the next call.
  if(current)return current
  let stock:Stage=null,unavailable:Stage=null,question='',seller=false
  const request=callbackRequest(cfg,{...call,result:null})
  for(const [line,turn] of call.transcript.entries()){
    if(turn.source==='local'){question='';continue}
    if(turn.speaker==='assistant'){question=words(turn.text);continue}
    const aboutStock=stockTopic.test(question)
    question=''
    if(!turn.text.trim()||/(?:\+?\d[ \t().-]*){10,15}/u.test(turn.text))continue
    for(const sentence of turn.text.split(/(?<=[.!?;])\s+/u)){
      const s=words(sentence)
      if(sentence.includes('?')||hedged.test(s))continue
      seller||=farm.test(s)||classifyRecipient(sentence)==='seller'
      const status=stockStatus(sentence,aboutStock||seller)
      if(status){
        if(status==='later'||stock?.id!=='later')stock=proof(status,line)
      }else if((active.test(s)&&(product.test(s)||cropMentions(s).length)||inStock.test(s))&&!none.test(s)&&
        !/(?:^| )(?:нет|не продаем|не продаю|не (?:хочу|хотим|будем|буду|могу)|не (?:сейчас|готов[аы]?))(?: |$)/u.test(s)){
        return proof('offer',line)
      }
      if(busy.test(s)||callbackWords.test(s)&&/(?:^| )вечер(?:а|ом)?(?: |$)/u.test(s))
        unavailable=proof('evening',line)
    }
  }
  if(stock)return stock
  if(request.kind==='cancel')return null
  if(request.kind==='timed'){
    if(!eveningRequest(cfg,request.proof))return null
    const source=[...(request.proof.related??[]),request.proof]
    const time=source.findLast(p=>/вечер|\d{1,2}:\d{2}/iu.test(p.quote??''))??request.proof
    const at=call.transcript.findIndex(l=>l.speaker==='user'&&l.source!=='local'&&l.ms===time.ms&&l.text===time.quote)
    return at<0?null:proof('evening',at)
  }
  return unavailable
}
