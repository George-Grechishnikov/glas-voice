import type { Config } from '../shared.ts'
import { afterDeferral, deferredDetail, detail, type Detail } from './deferred-detail.ts'
import { dispatchProgress } from './dispatch-progress.ts'
import {afterPrice,buyerRisk} from './turn-policy.ts'
import {weightBasis} from './price-clarity.ts'
import {colloquialRubles} from './offer-amount.ts'
import {norm,numericText,tradeNumbers} from './analysis-language.ts'
import {cropIds,describe,questionTopic,unavailableMeasurement,type Spoken} from './conversation-patterns.ts'
import {bareRate,currencyCompletion} from './currency-reply.ts'
import {asksInclusion,taxDirection} from '../language/tax.ts'

type Context=ReturnType<typeof describe>
type Plan={move?:string,target?:string,subject?:string,endAfterReply?:boolean,priceRepair?:string,priceBasis?:string,timeQuestion?:string,progressQuestion?:string}
export type TurnSupport={backup?:{text:string,afterMs:number},hesitate?:boolean,direction?:string}
const genitive=new Map<number,string>()
for(const product of ['пшеницы','пшена','ячменя','овса','кукурузы','подсолнечника','гороха','рапса','сои','ржи','нута','гречихи','проса','чечевицы']){
 const id=cropIds(product)[0]
 if(id!==undefined)genitive.set(id,product)
}
const measures=[
 [/влажност/u,'влажность'],[/клейковин/u,'клейковина'],[/протеин/u,'протеин'],[/бел(?:ок|к)/u,'белок'],
 [/масличност/u,'масличность'],[/сорност/u,'сорность']
] as const
// The unit is evidence only when the caller actually heard it.
function priceInRubles(text:string,question:string){
  if(/рубл|₽/u.test(question))return bareRate(text,question)
}
const ordinary=['openingReply','listen','continue','several','from','confirmed','resume','missingCrop']
const sensitive=['rush','none','stop','correct','unknown','broken','condition','addressed','message','self','later','lots','delivery','guess','shortNo']
const seen=(h:readonly Spoken[],q:string)=>h.filter(l=>l.speaker==='assistant').slice(-5).some(l=>norm(l.text).includes(norm(q)))

const gradeAmbiguous=/(?:единичк|двоечк|троечк|четверочк|пятерочк|шестерочк|семерочк|восьмерочк|девяточк|десяточк|двадцатк|тридцатк|сороковк|полтинник|сотк|соточк)/u
const gradeValue=/(?<!\p{L})(?:(?:перв|втор|четверт|пят|шест)(?:ого|ый|ой)|трет(?:ий|ьего)) класс|(?<![\d.,])\d+(?:-?(?:го|й|ый|ой|ий))? *класс|класс(?:а|у)?[ ,—-]+(?:\d+|(?:перв|втор|четверт|пят|шест)(?:ого|ый|ой)|трет(?:ий|ьего))/u
const pickupAnswer=/(?:баз[аеуы]|склад|элеватор|район|станиц|деревн|поселок|(?:^| )(?:с|из|в|под) (?!ндс|учет|цен|тонн)[а-я-]{4,})/u
const pickupQuestion=/откуда|где .{0,14}(?:заб|склад|наход|груз|база)|како\p{L}* (?:район|населен|пункт)|место (?:отгрузки|вывоза)/u
const amountQuestion=/како\p{L}* .{0,16}объем|сколько .{0,14}тонн(?!\p{L})|сколько у вас (?:есть|остал)|сколько (?:есть|готовы продать|остал)/u
const askingPrice=/почем|сколько .{0,19}(?:за тонну|стоит)|(?:ваш[ау] |какую |какая |назовите |какой )цен[ауые]|(?:^|а )цена\?/u
const factualTax=/включ|вход|с ндс|без ндс|с учетом ндс|ндс (?:сверху|есть)|плюс ндс/u
const gradeCode=(s:string)=>Number(s.match(/\d+/u)?.[0])||1+['перв','втор','трет','четверт','пят','шест'].findIndex(x=>s.includes(x))
type Lot={deferred:Set<Detail>,attempted:Set<Detail>,quoted?:boolean,commonTax?:boolean,dispatch:ReturnType<typeof dispatchProgress>,name?:string,mass?:boolean,price?:number,tax?:boolean,taxStale?:boolean,taxQuestions:number,pickup?:boolean,
  grade?:number,measure:Set<string>,unavailable:Set<string>,included?:boolean,unclearGrade?:boolean}
const newLot=(name?:string):Lot=>({name,taxQuestions:0,deferred:new Set(),attempted:new Set(),measure:new Set(),unavailable:new Set(),dispatch:dispatchProgress()})
const indicatorNames=(s:string)=>measures.flatMap(([r,name])=>r.test(s)?[name==='белок'?'протеин':name]:[])

// Use the last played sentence. An earlier question about price or VAT
// can still be in QuestionHistory after a statement of thanks.
export function unclearReply(history:readonly Spoken[],words:string,move:string,ctx:Context){
 const last=history.at(-2)
 if(last?.speaker!=='assistant'||history.at(-1)?.speaker!=='user')return
 const prompt=norm(last.text),text=norm(words)
 if(['unknown','listen','continue','correction'].includes(move)&&/^нет[.! ]*$/u.test(text)&&
    /^(?:благодарю|спасибо)(?: вас| вам)? за (?:информацию|ответ|уточнение|сведения)[.! ]*$/u.test(prompt))
   return {goal:'Человек возразил после благодарности. Спроси, что поправить, без догадок о причине.',
     fallback:'Что именно поправить?',accepts:(s:string)=>/^(?:а )?что (?:именно )?(?:нужно |надо )?(?:поправить|исправить|не так)\?$/u.test(s)}
 if(!['listen','continue','qualityUnit'].includes(move)||ctx.topic!=='quality'||
    !/качеств|анализ/u.test(prompt)||/показател|класс|сорт/u.test(prompt)||
    indicatorNames(prompt).length||indicatorNames(text).length||ctx.ids.length||
    ['unknown','rush','money','mass','tax','later','stop','none','addressed','broken','condition'].some(k=>ctx.flags.has(k)))return
 if(!gradeAmbiguous.test(text)||text.includes('?')||tradeNumbers(text).length)return
 // Ask once for the name. An unknown answer to this question follows
 // the normal quality deferral. No measurement or unit is inferred here.
 return {goal:'Название показателя неразборчиво. Спроси только, какой это показатель качества. Не подсказывай варианты и единицы.',
   fallback:'Это какой показатель качества?',accepts:(s:string)=>/^(?:а )?(?:это какой|какой это|что это за|это что за) показатель качества\?$/u.test(s)}
}

// Separate seller quotes can cover multiple products. Only note that the
// topic was covered. Do not copy one quote, rate or tax flag to other lots.
function markQuotedLots(text:string,lots:Map<number,Lot>){
 if(/предлагали|достав|евро|доллар|если|либо| или /u.test(text))return
 const shared=/(?:везде|на обе|по обеим|на все|по всем).{0,20}ндс/u.test(text)&&taxDirection(text,false)!=null
 for(const part of text.split(/[,;]\s+|\s+(?:а|и)\s+/u)){
   const ids=cropIds(part)
   const lot=ids.length===1?lots.get(ids[0]):undefined
   if(!lot||!/рубл|₽/u.test(part)||tradeNumbers(part).filter(n=>n.role==='price'&&!n.superseded).length!==1)continue
   lot.quoted=true
   lot.commonTax=shared
   lot.deferred.delete('price')
 }
}

// Rebuild topic coverage from the audible prefix, not the model's raw
// history. A buyer question selects a lot but cannot supply its properties.
// No quotes or scalar values from this sketch are written to the CRM.
export function buyerContext(history:readonly Spoken[],words:string,question:string,campaign?:Config){
 const lots=new Map<number,Lot>()
 // Keep the unnamed offer out of the named-lot map. Its answers can guide
 // the next question but must never become evidence for a later product.
 const unnamed=newLot()
 let skipped=false
 let current:Lot|undefined,asked='',sharedPickup=false,previous=''
 let revised=false
 for(const [at,line] of history.entries()){
   revised=skipped=false
   const s=norm(line.text),ids=cropIds(s)
   if(line.speaker==='assistant'){
     asked=s.split(/(?<=[.!?])\s+/u).findLast(part=>part.endsWith('?')||/(?:уточните|подскажите|назовите|скажите|повторите)(?!\p{L})/u.test(part))??''
     const subject=ids.length===1?ids:cropIds(asked)
     if(subject.length===1&&lots.has(subject[0]))current=lots.get(subject[0])
     // A disputed answer stays out of the model's history. Count the
     // questions actually played, even if they now appear back to back.
     if(current?.price && asksInclusion(asked))current.taxQuestions++
     continue
   }
   if(ids.length&&!/[?]|(?:^| )(?:нет|ничего|только куплю|не продаю|продали|закончился|закончилась)(?: |$)/u.test(s)){
     for(const id of ids)if(!lots.has(id))lots.set(id,newLot(genitive.get(id)))
     if(ids.length===1)current=lots.get(ids[0])
     else markQuotedLots(s,lots)
   }
   const topic=questionTopic(asked)
   const lot=current??(!lots.size?unnamed:undefined)
   // A declarative location may end with a separate pickup question.
   const location=s.replace(/,\s*(?:а |сами |вы )*(?:заберете|вывезете|забираете|забрать сможете)\?$/u,'')
     .split(/(?<=[.!?])\s+/u).filter(part=>!part.includes('?')).join(' ')
   if((topic==='place'||pickupQuestion.test(asked))&&pickupAnswer.test(location)&&
      !/рубл|не зна|не скаж|без ндс|пока нет/u.test(location)){
     if(!current&&lots.size>1)sharedPickup=true
     else if(lot)lot.pickup=true
   }
   if(!lot||s.includes('?'))continue
   if(lot.deferred.size&&asked.endsWith('?')&&!/повтор|не слыш|не расслыш|еще раз|связь|\[шум\]/u.test(s)){
     const field=detail(asked)
     if(field)lot.attempted.add(field)
   }
   // A repeated colloquial number still does not identify a measurement.
   // Leave it open after one clarification instead of entering a loop.
   const unresolved=/показател\p{L}* качества/u.test(asked)&&(gradeAmbiguous.test(s)||/^нет[.! ]*$/u.test(s))&&
      !indicatorNames(s).length&&!ids.length&&!tradeNumbers(s).length
   const missing=unresolved?'quality':ids.length<2?deferredDetail(asked,s):undefined
   if(missing){
     skipped=!lot.deferred.has(missing)
     lot.deferred.add(missing)
   }
   if(ids.length<2)lot.dispatch.observe(asked,s)
   const values=tradeNumbers(s).filter(n=>!n.superseded)
   if(values.some(n=>n.unit==='t'&&n.role!=='price'))lot.mass=true
   const prices=values.filter(n=>n.role==='price'&&n.value>0&&n.unit!=='incompatible')
   const rate=currencyCompletion(history,at)??priceInRubles(s,asked)??(prices.length===1&&ids.length<=1&&/рубл|₽|тысяч/u.test(s)&&
      !/достав|перевоз|предлагали|доллар|евро|чужая|(?:^| )(?:если|около|либо|или) /u.test(s)?prices[0].value:undefined)
   if(rate!=null){
     // VAT answered for an earlier offer does not carry over to a new
     // amount. A seller can supply the replacement terms in this same turn.
     revised=lot.price!=null&&lot.price!==rate
     if(revised){lot.tax=false;lot.taxStale=true;lot.taxQuestions=0;lot.included=undefined;lot.attempted.delete('tax');lot.deferred.delete('tax')}
     lot.price=rate
     lot.commonTax=false
     lot.deferred.delete('price')
   }
   const included=taxDirection(s,asksInclusion(asked))
   if(included!=null&&ids.length<2){
     lot.tax=true
     lot.deferred.delete('tax')
     lot.included=included
     lot.taxStale=false
   }else if(!lot.tax&&!lot.commonTax&&lot.taxQuestions>=2&&asksInclusion(asked)){
     // Repeating a rate does not settle VAT. Leave the field open.
     lot.deferred.add('tax')
   }
   if(/класс/u.test(asked)&&gradeAmbiguous.test(s)&&!/процент|%|белок|влажност|протеин/u.test(s))lot.unclearGrade=true
   const grade=gradeValue.exec(s)?.[0]??(/класс/u.test(asked)&&/^(?:первый|второй|третий|четвертый|пятый|шестой|[1-6])[. !]*$/u.test(s)?s:undefined)
   if(grade&&!gradeAmbiguous.test(s)&&!/(?:^| )не |или |примерно|может/u.test(s)){
     lot.grade=gradeCode(grade)
     lot.deferred.delete('grade')
     lot.unclearGrade=false
   }
   const named=indicatorNames(s)
   const fields=named.length?named:topic==='quality'?indicatorNames(asked):[]
   if(fields.length===1){
     const [field]=fields
     if(unavailableMeasurement(s)&&!lot.measure.has(field))lot.unavailable.add(field)
     if(values.length===1&&/%|процент|единиц|грамм|балл/u.test(s)){
       lot.measure.add(field)
       lot.unavailable.delete(field)
     }
   }
   if(lot.mass)lot.deferred.delete('volume')
   if(lot.pickup)lot.deferred.delete('place')
   previous=asked
 }
 const located=sharedPickup||!!current?.pickup
 const dispatch=current?.dispatch.next(campaign)
 // Only a seller's rate or assent to the same amount can make room
 // for logistics. A buyer's summary alone cannot advance the topic.
 function beforeSwitch(move:string,ctx:Context){
   if(!dispatch||!current?.mass||!current.price||!current.tax||current.taxStale||revised||
      ctx.ids.length>1||sensitive.some(k=>ctx.flags.has(k)))return
   const text=norm(words)
   if(/[?]|^(?:нет|подождите|стоп)(?!\p{L})/u.test(text))return
   let source=text
   if(move!=='priceHeard'){
     const last=history.at(-2)
     if(!/^(?:да[, ]+)?(?:да|верно|точно|правильно|все (?:так|верно|правильно))[.! ]*$/u.test(text)||
        last?.speaker!=='assistant'||!/за тонну/iu.test(last.text)||/или|либо|достав|перезвон|когда|повтор/iu.test(last.text))return
     source=last.text
   }
   const prices=tradeNumbers(source).filter(n=>n.role==='price')
   const ids=cropIds(source)
   if(prices.length!==1||prices[0].value!==current.price||prices[0].shorthand||prices[0].superseded||
      ids.length>1||ids.length===1&&lots.get(ids[0])!==current)return
   return dispatch.goal
 }
 const unclear=/класс/u.test(norm(question))&&gradeAmbiguous.test(norm(words))&&!/процент|%|белок|влажност|протеин/u.test(norm(words))
 const pending=[...lots.values()].find(x=>x!==current&&x.name&&!x.mass&&!x.price)
 const active=current??(!lots.size?unnamed:undefined)
 const deferred=active?.deferred.size?afterDeferral({...active,pickup:active.pickup||sharedPickup},skipped,pending?.name):undefined
 const coverage=current?[current.mass&&'объём',current.price&&'цена',current.tax&&'НДС',current.grade&&'класс',...current.measure]:[]
 if(located)coverage.push('место отгрузки')
 const known=coverage.filter(Boolean).join(', ')
 const revisedTax=revised&&current?.taxStale?'А в новую цену НДС входит?':undefined
 const hint=[deferred?.hint,current?.name?'Сейчас о партии '+current.name+'.':'',known?'Уже обсудили '+known+'. Не спрашивай повторно.':'',
   current?.unavailable.size?'Продавец не знает '+[...current.unavailable].join(', ')+'. Оставь эти поля пустыми и перейди к другому вопросу.':'',
   current?.unclearGrade?'Класс не установлен. Не повторяй догадку из прошлых ответов.':'',
   current?.taxStale?'Сумма изменилась. Условия НДС для новой цены неизвестны.':'',
   pending?.name?'Осталась партия '+pending.name+'. У неё свои цена и НДС.':''].filter(Boolean).join(' ')
 const clarify='А это какой показатель по документам?'
 function next(issue?:string){
   if(unclear)return clarify
   if(revisedTax)return revisedTax
   if(deferred)return deferred.fallback
   if(issue==='compound'&&pending?.name&&current?.mass&&current.price)return 'А сколько тонн '+pending.name+' есть на продажу?'
   if(current){
     if(!current.mass)return 'А сколько тонн '+(current.name?current.name+' ':'')+'есть на продажу?'
     if(!current.price)return 'А сколько рублей хотите за тонну с места?'
     if(!current.tax)return 'А НДС в эту сумму входит?'
     if(!located)return 'А откуда нам забирать?'
     if(!current.measure.has('влажность')&&!current.unavailable.has('влажность')&&!/влажност/u.test(previous))return 'А влажность измеряли?'
     if(current.name==='пшеницы'&&!current.measure.has('протеин')&&!current.unavailable.has('протеин'))return 'А что по белку?'
   }
   if(pending?.name)return 'А сколько тонн '+pending.name+' есть на продажу?'
   return lots.size?'Спасибо за информацию.':'Что у вас сейчас на продажу?'
 }
 const risk=(reply:string)=>{
   const s=norm(reply),external=buyerRisk(s)
   if(external)return external
   const ids=cropIds(s)
   const subject=ids.length===1?lots.get(ids[0]):current
   const claimed=gradeValue.exec(s)?.[0]
   if(claimed&&(!subject?.grade||subject.unclearGrade||ids.length>1||gradeCode(claimed)!==subject.grade))return 'unsupportedGrade'
   if(!current||/повтор|еще раз|не расслыш/u.test(norm(words)))return
   if(s.includes('?')&&amountQuestion.test(s)&&/цен[ауые]|почем/u.test(s))return 'compound'
   const terms=taxDirection(s,false)
   if(ids.some(id=>lots.get(id)!==current)){
     // A transition can ask for another lot. It cannot attach the current
     // lot's commercial terms to it, including as a leading question.
     if(terms!=null||/(?:с|без) ндс|ндс (?:нет|есть|сверху)/u.test(s)&&!/или|либо/u.test(s)||
        tradeNumbers(s).some(n=>n.role==='price'||n.unit==='%'&&/ндс/u.test(s)))return 'wrongLot'
     return
   }
   if(terms!=null&&current.included!=null&&terms!==current.included)return 'wrongTax'
   if(current.unavailable.size&&!tradeNumbers(words).length&&/уточните|подскажите|назовите|\?/u.test(s)&&
      (indicatorNames(s).some(name=>current?.unavailable.has(name))||
       /этот показатель|это значение/u.test(s)&&unavailableMeasurement(words)))return 'alreadyKnown'
   if(!current.tax&&current.price&&/рубл|цен[ауые]|тонн/u.test(s)&&factualTax.test(s)&&(!s.includes('?')||/составля|зафиксир/u.test(s)))return 'unprovenTax'
   if(!current.tax&&askingPrice.test(s)&&/с учетом ндс|с ндс|без ндс/u.test(s)&&!/или|вход/u.test(s))return 'taxAssumption'
   if(!s.includes('?'))return
   if(placedAgain(s)||current.mass&&amountQuestion.test(s)||current.price&&askingPrice.test(s))return 'alreadyKnown'
   if(current.tax&&/ндс/u.test(s)&&factualTax.test(s)&&!/друг|отдельн/u.test(s))return 'alreadyKnown'
   if(current.grade&&/како\p{L}* (?:\p{L}+ )?класс|номер класса/u.test(s))return 'alreadyKnown'
   if(indicatorNames(s).some(name=>current?.measure.has(name))&&!/единиц|в чем|это (?:процент|точно)|по памят/u.test(s)){
     // Keep a direct readback of a measurement from this same turn.
     const [reported]=tradeNumbers(words),spoken=tradeNumbers(s)
     if(!reported||spoken.length!==1||spoken[0].value!==reported.value||spoken[0].unit!==reported.unit)return 'alreadyKnown'
   }
 }
 function placedAgain(s:string){
   if(/друг|тот же|там же|точнее|улиц|адрес|уточн/u.test(s))return false
   if(campaign&&current&&s.includes('?')){
     const repeated=current.dispatch.repeats(s)
     if(repeated || repeated===false && /район|точнее|погруз/u.test(s))return repeated
   }
   return located&&pickupQuestion.test(s)
 }
 const repair=current?.mass&&!current.measure.size&&!current.unavailable.size&&/требован|влажност/u.test(previous)?
   'Да, мы закупаем. А что показал анализ'+(current.name?' '+current.name:'')+'?':'Вы правы, покупаем мы. '+next()
 return {located,dispatch,beforeSwitch,hint,risk,next,repair,deferred,skipped,skipTax:!!current?.deferred.has('tax'),hideGuesses:!!current?.unclearGrade,revisedTax,taxStale:!!current?.taxStale}
}

// Use an offer in the supplier's own words. Never turn a question, a
// hypothetical sale or a named but unavailable crop into a new lot.
function offeredCrop(h:readonly Spoken[],ctx:Context){
 if(ctx.trace.has('lots')||ctx.trace.has('mass')||ctx.trace.has('money'))return
 const mentions=h.filter(l=>l.speaker==='user'&&cropIds(l.text).length)
 if(!mentions.length||mentions.some(l=>/[?]|(?:^|\s)(?:не|нет|кроме|если|без|или|пока|куплю|купим|продали|закончился|закончилась)(?:\s|[,.!]|$)/u.test(norm(l.text))))return
 // A repeated list may swap the order. Prefer the seller's original
 // order while restricting the choice to the latest list.
 const last=cropIds(mentions.at(-1)!.text)
 const named=mentions.flatMap(l=>cropIds(l.text)).filter(id=>last.includes(id))
 const id=named.find(id=>ctx.allCrops.has(id))
 return id===undefined?undefined:genitive.get(id)
}

// Rebuild the current lot from the audible prefix. These are navigation
// hints, never evidence for a CRM field. Leave ambiguous lots to the model.
export function purchaseProgress(h:readonly Spoken[],ctx:Context,words:string,question:string,buyer?:ReturnType<typeof buyerContext>){
 const t=norm(words),q=norm(question)
 const choose=ctx.topic==='offer'&&/^(?:а |ну )?что (?:вам |вас )?(?:интересно|интересует|надо|нужно|берете)[?.! ]*$/u.test(t)
 if(!ctx.allCrops.size||ctx.trace.has('lots')||
    !choose&&ctx.flags.has('addressed')||
    ['stop','none','message','later','rush','broken','condition','correct','buyer','delivery','guess'].some(k=>ctx.flags.has(k)))return
 const offered=new Set<number>(),discussed=new Set<number>()
 let active:number|undefined,last='',price=false,tax=false,place=false,volume=false,quality=false,pendingAmount=false
 for(const [at,line] of h.entries()){
   const text=norm(line.text),ids=cropIds(text)
   if(line.speaker==='assistant'){
     if(!text.includes('?'))continue
     last=text.split(/(?<=[.!?])\s+/u).at(-1)??text
     if(ids.length>1)active=undefined
     if(ids.length===1&&offered.has(ids[0])&&ids[0]!==active){
       if(discussed.has(ids[0]))return
       active=ids[0];discussed.add(active)
       price=tax=place=volume=quality=pendingAmount=false
     }
     continue
   }
   if(ids.length){
     if(/[?]|(?:^|\s)(?:не|нет|кроме|если|без|или|пока|куплю|купим|продали|закончился|закончилась)(?:\s|[,.!]|$)/u.test(text))return
     for(const id of ids)offered.add(id)
     if(active!=null&&ids.some(id=>id!==active)){
       // The recognizer can split one enumeration into several utterances.
       // Merely hearing the first name did not start a negotiation about it.
       if(cropIds(last).length||price||volume||tax||quality||place)return
       discussed.delete(active)
       active=undefined
     }
   }
   if(active==null&&offered.size===1){active=ids[0];if(active!=null)discussed.add(active)}
   if(active==null||text.includes('?'))continue
   const topic=questionTopic(last),yes=/^(?:ну,? )?(?:да|верно|точно|правильно)[.!, ]*$/u.test(text)
   if(colloquialRubles(text)!=null){
     price=!!weightBasis(text)
     pendingAmount=!price
   }else if(pendingAmount&&weightBasis(text)&&/тонну|парти|объем|сумм/u.test(last)){
     pendingAmount=false
     price=true
   }else if(currencyCompletion(h,at)||priceInRubles(text,last)||/рубл|₽|тысяч/u.test(text)&&tradeNumbers(text).some(n=>!n.superseded&&n.role==='price'&&n.unit!=='incompatible')){
     pendingAmount=false
     price=true
   }
   if(taxDirection(text,asksInclusion(last))!=null)tax=true
   if(topic==='place'&&/баз[еы]|склад|элеватор|район|станиц|(?:^| )(?:с|из|в) [а-я-]{4,}/u.test(text))place=true
   if(tradeNumbers(text).some(n=>n.unit==='t'&&!n.superseded&&n.role!=='price')||
      yes&&tradeNumbers(last).some(n=>n.unit==='t'&&n.role!=='price'))volume=true
   if(topic==='quality'&&(/класс|протеин|влажност|белок|клейковин|анализ/u.test(text)||
     /%|процент/u.test(text)&&measures.filter(([term])=>term.test(last)).length===1))quality=true
 }
 function ask(goal:string,fallback:string,accept:RegExp,id=active,requireName=false){
   return {goal:goal+' Одно короткое разговорное предложение, без вступления и повторов.',fallback,
     accepts:(reply:string)=>{
       const ids=cropIds(reply)
       return !/позвон|гаранти|приед|купим|привез|заберем точно|обеща|продадим|вы купите|вы заберете|вы забираете|вместе|сразу все|поровну/u.test(reply)&&
         /^[^.!?]{2,85}\?$/u.test(reply)&&reply.split(' ').length<=10&&accept.test(reply)&&
         !/укажите|сообщите|уточним|возможность|осуществ|готовы ли|предостав|пожалуйста|подтверд|гарант|обеща|договор|интересу|учту|[0-9]|(?:^| )и /u.test(reply)&&
         !tradeNumbers(reply).length&&ids.every(x=>x===id)&&(!requireName||id!=null&&ids.includes(id))
     }}
 }
 if(choose&&!ctx.trace.has('mass')&&!ctx.trace.has('money')){
   const first=[...offered].find(id=>!ctx.discussed.has(id))
   const name=first==null?undefined:genitive.get(first)
   if(name)return ask('Продавец предложил выбор. Начни с '+name+' и узнай вес в тоннах. Не спрашивай, заинтересован ли продавец.',
     'А сколько тонн '+name+' у вас есть?',/сколько тонн|объем в тоннах/u,first,true)
 }
 if(active==null)return
 if(ctx.topic==='offer'&&ctx.flags.has('shortYes')&&volume&&!quality&&/интересуе|продаж/u.test(q))
   return ask('Продавец уже предложил товар. Узнай, что известно о качестве.','А что по качеству?',/качеств|протеин|влажност/u)
 if(buyer?.located)place=true
 const askDispatch=buyer?.dispatch
 // Leave an open price, a promised callback or an explicit transition
 // alone. A pickup point does not imply a district or who will load.
 if(askDispatch&&place&&volume&&tax&&price&&!ctx.flags.has('unknown')&&
    (ctx.topic==='place'&&pickupAnswer.test(t)||
     ctx.topic==='volume'&&ctx.flags.has('shortYes')&&/тонн/u.test(q)&&!/цен|рубл|за тонну/u.test(q)))
   return ask(askDispatch.goal,askDispatch.fallback,askDispatch.accepts)
 if(buyer?.taxStale)tax=false
 if(/класс/u.test(q)&&gradeAmbiguous.test(t)&&
    !/класс|протеин|процент|%|белок/u.test(t))
   return ask('Непонятно, какой показатель назвали. Уточни его название без догадок.','А это какой показатель?',/показател|что за|к чему|что значит|что это/u)
 const missing=ctx.topic==='quality'&&/не (?:из|за|про)?мер|не зна|не помн|не провер|анализ\p{L}* (?:пока )?нет/u.test(t)
 if(missing&&!price)return ask('Замера нет. Оставь этот показатель открытым и спроси цену в рублях за тонну с места.','А сколько рублей хотите за тонну с места?',/за тонну|почем|цен[аеу]/u)
 const pending=[...offered].find(id=>!discussed.has(id))
 const name=pending!=null?genitive.get(pending):undefined
 if(ctx.topic==='place'&&place&&volume&&quality&&tax&&!price&&name)
   return ask('Сумму оставь открытой. Узнай объём следующей предложенной культуры.',
     'А сколько тонн '+name+' у вас есть?',/сколько тонн|объем/u,pending,true)
 // A seller may volunteer VAT after two inconclusive questions about a
 // lump sum. Keep the basis open and ask for an independent missing detail.
 if(!place&&pendingAmount&&tax&&ctx.flags.has('tax')&&!ctx.flags.has('money')&&!ctx.flags.has('mass')&&
    !ctx.flags.has('place')&&!ctx.flags.has('locality'))
   return ask('НДС назвали. Базис суммы остался неясным. Не пересчитывай и не повторяй сумму. Спроси, откуда забирать.',
     'А откуда забирать?',/откуда|где|пункт|в каком районе/u)
 if(!price||!tax)return
 if(!place&&(missing||ctx.topic==='tax'&&(ctx.flags.has('tax')||ctx.flags.has('shortYes'))))
   return askDispatch ? ask(askDispatch.goal,askDispatch.fallback,askDispatch.accepts) :
     ask('Цена и НДС понятны. Спроси, откуда забирать.','А откуда забирать?',/откуда|где|пункт|в каком районе/u)
 if(!place)return
 if(!volume&&(missing||ctx.topic==='place'&&!ctx.flags.has('unknown')))
   return ask('Откуда забирать, понятно. Спроси об объёме в тоннах.','Сколько тонн готовы продать?',/сколько тонн|объем в тоннах/u)
 const agreed=ctx.flags.has('shortYes')&&/тонн|погруз/u.test(q)
 const limit=ctx.flags.has('shortNo')&&/больш|увелич|еще объем/u.test(q)
 if(volume&&quality&&name&&(agreed||limit||missing))
   return ask('Перейди к следующей названной культуре. Спроси только, сколько тонн '+name+' есть в продаже. Не проси увеличить предыдущую партию.',
     'А сколько тонн '+name+' у вас есть?',/сколько|объем/u,pending,true)
}

// The examples teach *which information is missing*. Never copy a seller's
// wording, price or address to a different call. Keep uncertain turns open.
export function supportTurn(p:Plan,h:readonly Spoken[],words:string,question:string):TurnSupport{
 if(!p.move||p.endAfterReply||p.move.startsWith('recipient'))return {}
 const c=describe(h,words,question),f=c.flags,t=norm(words),q=norm(question)
 const only=(text:string):TurnSupport=>({backup:{text,afterMs:0}})
 const alternative=(text:string,direction:string,hesitate=false):TurnSupport=>{
  const backup=seen(h,text)?undefined:{text,afterMs:800}
  return {backup,direction,hesitate:!!backup&&hesitate}
 }
 if(p.move==='clarifyDetail'&&p.progressQuestion)return alternative(p.progressQuestion,'Уточни только смысл последней реплики без догадок.')
 if((p.move==='progress'||p.move==='mass')&&p.progressQuestion)return alternative(p.progressQuestion,'Задай один короткий вопрос о недостающем условии.')
 if(p.move==='askTax'&&p.progressQuestion)return alternative(p.progressQuestion,'Узнай, включён ли НДС в новую цену.')
 if(p.move==='time'&&p.timeQuestion)return alternative(p.timeQuestion,'Уточни только недостающую часть просьбы.')
 if(p.move==='time'&&!f.has('stop')&&!f.has('message')&&!f.has('broken')&&
    /(?:пере|по)звоните|наберите/u.test(t)&&!/\d|не |никогда|сам[аи]? |если|завтра|сегодня|недел|час|минут|утр|вечер|обед|понедельник|вторник|среду|четверг|пятниц|суббот|воскресень/u.test(numericText(t)))
   return alternative('В какой день и во сколько вам удобно?','Уточни только время перезвона.')
 if(['rush','broken','stop','none','addressed','later','message'].some(k=>f.has(k)))return {}
 if(p.move==='askTax'&&p.priceBasis)return alternative('А НДС в эту сумму входит?','Уточни только НДС, не пересчитывай сумму.')
 if((p.move==='askTax'||p.move==='priceHeard')&&!p.priceRepair&&!t.includes('?')&&!f.has('unknown')&&
    tradeNumbers(words).some(n=>!n.superseded&&n.role==='price')){
   const next=afterPrice(c,p.move,h)
   if(next.endsWith('?'))return alternative(next,'Продолжи с одного недостающего условия. Не повторяй цену.')
 }
 if(p.priceRepair)return only(p.priceRepair)
 if(sensitive.some(k=>f.has(k))||/\bhttps|\[|\]|(?:^|\s)(?:нет|не|кроме|если|или)(?:\s|[,.!]|$)/u.test(t))return {}
 // Backchannels do not name a crop. Only narrow an already open offer
 // question, never interpret a nod as agreement to terms or a purchase.
 if(p.move==='continue'&&c.topic==='offer'&&!c.allCrops.size&&/^(?:угу|ага|да)[.! ]*$/u.test(t)&&
    /что .*(?:есть|продаете|продажу)/u.test(q))
   return alternative('А какая культура?', 'Товар ещё не назвали. Спроси только про культуру.')
 if(p.move==='mass'&&p.target==='quality'&&c.topic==='volume'&&c.allCrops.size===1&&
    !c.trace.has('quality')&&/^\d+(?:[.,]\d+)? (?:т|тонн[аы]?)[.! ]*$/u.test(numericText(t)))
   return alternative('Что известно по качеству?', 'Объём назвали. Коротко спроси о качестве этой партии.')
 if(p.move==='indicatorMissing')return only('А что это за показатель?')
 const amounts=tradeNumbers(words).filter(n=>!n.superseded)
 if(f.has('quality')&&amounts.length===1&&!f.has('mass')&&!f.has('money')&&!f.has('tax')&&
    ['indicator','listen','qualityUnit','continue','estimate'].includes(p.move)){
  const fields=measures.filter(([r])=>r.test(t))
  const asked=measures.filter(([r])=>r.test(q))
  // A number followed by "и <other indicator>" cannot be assigned
  // to that indicator, especially after an earlier compound question.
  const firstClause=numericText(t).split(/\sи\s/u,1)[0]
  if(asked.length>1&&/процент|%/u.test(t)&&
     (fields.length!==1||!fields[0][0].test(firstClause))){
   return only('Какой именно показатель вы сейчас назвали?')
  }
  if(fields.length===1&&!/процент|%|грамм|единиц|балл|класс|сорт|пункт/u.test(t)&&
      !/процент|%/u.test(q)&&amounts[0].value>0&&amounts[0].value<=100){
    return only(fields[0][1]==='протеин'?'В каких единицах указан протеин?':'А '+fields[0][1]+' в чём измеряли?')
  }
 }
 if(!ordinary.includes(p.move)||f.has('tax')||f.has('number')||f.has('money'))return {}
 const target=p.target??p.subject
 if(target==='offer'&&!c.allCrops.size)return alternative('Что у вас сейчас есть на продажу?','Контакт уже подтвердили. Спроси только про товар.')
 if(!c.allCrops.size)return {}
 if(target==='place'&&!c.trace.has('place')&&!c.trace.has('locality')&&f.has('crop')){
  const plural=c.allCrops.size>1
  return alternative(plural?'А отгружаете всё из одного места?':'А откуда именно забирать?',
    plural?'Продавец уже перечислил культуры. Выясни, одно ли место отгрузки.':'Узнай только место отгрузки.',true)
 }
 if(c.topic==='place'&&!f.has('mass')&&!f.has('quality')&&
   (f.has('locality')||/(?:забрать|забирать|заберете|отгрузим|вывезти) (?:можно )?(?:из|с|в|под) [а-я-]{3,}/u.test(t))){
  const name=offeredCrop(h,c)
  if(name&&(!target||target==='volume'))return alternative('А сколько тонн '+name+' у вас есть?',
   'Место названо. Не повторяй его. Теперь коротко спроси об объёме '+name+' в тоннах.',true)
 }
 if(c.topic==='quality'&&f.has('quality')&&!f.has('mass')&&/высок|хорош|отличн|лучш|первосорт|идеальн|прекрасн/u.test(t)&&
    !/документ|анализ|класс|сорт|категори|фураж|продол|лаборатор/u.test(t)&&
    !measures.some(([r])=>r.test(t))&&!measures.some(([r])=>r.test(q))){
  const lot=h.findLastIndex(l=>cropIds(l.text).length===1)
  if(h.slice(Math.max(0,lot)).some(l=>/влажност/iu.test(l.text)))return {}
  return alternative('По влажности сколько?','Это общая оценка качества. Спроси об одном измеренном показателе, который ещё не называли. Без оценочных слов.',true)
 }
 if(target==='volume'&&!c.trace.has('mass')&&c.allCrops.size===1&&questionTopic(q)!=='volume')
  return alternative('Сколько тонн готовы продать?','Только объём этой партии в тоннах.',true)
 if(target==='quality'&&!c.trace.has('quality')&&c.allCrops.size===1&&c.topic!=='quality')
  return alternative('А какие показатели по качеству знаете?','Не перечисляй показатели. Дай продавцу выбрать, что он помнит.',true)
 return {}
}
