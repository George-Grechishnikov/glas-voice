import {gapPrice} from './gap-price.ts'
import {sharedWeight} from './shared-weight.ts'
import {listWeight} from './weight-list.ts'
import {bindFields} from './schema-binding.ts'
import {collectCustomFields} from './custom-fields.ts'
import {recognitionConflicts} from '../shared.ts'
import type {Call,Config,Fact,Mention,Result} from '../shared.ts'
import {cropStem,sellerAnchors,taxReply,verifiedOfferAmount,verifiedFact,verifyExtraction,type Extraction} from './analysis.ts'
import {appointment,compareReadings,norm,quoteSource,tradeNumbers} from './analysis-language.ts'
import {answerPrompt,commonTax,uncertainScale,appliesToQuote,asksBuyer,loadingRequest,possibleQuantity,procurement,requestsBuyerLoading,tonneAnswer} from './commercial.ts'
import {cropMentions,questionTopic,unclearOffer,unavailableMeasurement} from './conversation-patterns.ts'
import {offerStage,stockStatus} from './offer-stage.ts'
import {labelledPickup,samePlace} from './offer-place.ts'
import {failedQualityChecks} from './offer-clarifications.ts'
import {currencyReply,repeatsRate} from './offer-restatement.ts'
import {explicitlyNoTax,taxClause,shortTaxAnswer} from '../language/tax.ts'
import {taxRecap} from './seller-tax.ts'
import {recoverSplitRate} from './split-rate.ts'
import {rateUnits} from '../language/evidence.ts'

type Lot=Extraction['items'][number]
type Source=Extraction['review'][number]['source']
type Name={id:number,word:string}
type Part={quote:string,names:Name[],hint?:number}
const amount=(text:string)=>tradeNumbers(text).filter(n=>!n.superseded)
const group=/(?:^|[^\p{L}])(?:обе|оба|обоих|обеих|всех|вместе|суммарно|всего|кажд\p{L}*|одинаков\p{L}*)(?!\p{L})/iu
const separate=/(?:друг\p{L}*|втор\p{L}*|следующ\p{L}*|еще одн\p{L}*) парти/u
const mass=/(?<!за )(?<!на )(?<!\/)тонн?(?:а|ы|у|ой)?(?!\p{L})|объем|килограмм|(?<!\p{L})кг(?!\p{L})/u
const price=/(?<!\p{L})(?:цен[аеыу]|за тонну|почем)(?!\p{L})|рубл|₽|стоимост|сколько (?:хотите|просите)/u
const tax=/(?<!\p{L})ндс(?!\p{L})|налог/u
const quality:Record<string,RegExp>={protein:/протеин|бел(?:ок|к)/u,moisture:/влажност/u,gluten:/клейковин/u,wheat_class:/класс|четверк|пятерк/u}
const qualityTerms=(text:string)=>Object.keys(quality).filter(key=>quality[key].test(text))
const phone=/(?:\+?\d[ \t().-]*){10,15}/u
const boundary=/(?:[,;]\s+|\s+(?:и|а)\s+)(?:(?:и|а)\s+)?/iu
const callback=/(?<!\p{L})(?:перезвоните|позвоните|наберите|свяжитесь)(?!\p{L})/u
const clock=/(?:^|[^\d])(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/u
const revised=/(?:^|[ ,])(?:подождите|погодите|исправляю|поправка|точнее|вернее|давайте (?:будет|лучше))(?!\p{L})/u
const looseGrade=/(?:высш|лучш|преми|двадцатк|десятк|десяточк|двое?чк|троечк|единичк|по документам|не знаю|не помню)/u
const doubtful=/[?]|(?:^|\s)(?:не|нет|если|был[аио]?|купим|покупаем|закупаем|кроме|продал[аи]?|продан[аоы]?|законч\p{L}*|возможно|наверное|потом|будет|например)(?!\p{L})/u

// Explain an unresolved amount with actual on-air turns, including
// corrections. An acknowledgement answers the preceding question only.
// A later change of basis by the buyer never converts a total to a rate.
function linkPriceDiscussion(config:Config,call:Call,mentions:Mention[],result:Result){
  const lines=call.transcript
  const proposed=result.items.map(i=>cropStem(String(i.fields.culture?.value??'')))
  const anchors=sellerAnchors(lines,proposed)
  const whole=/за (?:всю |весь |все )?(?:партию|объем|разом)|за все(?!\p{L})|общая сумма/u
  const perTon=/за (?:одну )?тонну|на тонну|\/т(?!\p{L})/u
  for(const [index,m] of mentions.entries()){
    if(!m.itemId||m.status==='replaced'||!['price','delivered_price'].includes(m.field))continue
    const item=result.items.find(it=>it.itemId===m.itemId)
    if(!item||item.fields[m.field]?.value!=null)continue
    const at=lines.findIndex(l=>l.speaker==='user'&&l.ms===m.ms&&l.text.includes(m.quote))
    if(at<0)continue
    const own=names(String(item.fields.culture?.value))[0]?.id
    const older=mentions.slice(0,index).findLast(p=>p.field===m.field&&p.itemId===m.itemId)
    const previous=older?.status==='replaced'?lines.findIndex(l=>l.speaker==='user'&&l.ms===older.ms):-1
    const from=previous>=0&&at-previous<=3?previous:at
    const start=lines[from-1]?.speaker==='assistant'?from-1:from
    const related:NonNullable<Mention['related']>=[]
    let heardRate=false,heardTotal=false,sellerTotal=false
    for(let i=start;i<Math.min(lines.length,at+5);i++){
      const l=lines[i],s=norm(l.text)
      if(l.source==='local'||phone.test(s)||names(s).some(n=>n.id!==own)||callback.test(s))break
      if(i>at&&l.speaker==='user'){
        if(/ндс|налог|влажност|протеин|отгруз|склад/u.test(s))break
        if(whole.test(s)&&!perTon.test(s)&&!/\?|(?:^| )не |или |может|если/u.test(s))sellerTotal=true
        else if(!(i===at+2&&lines[i-1].speaker==='assistant'&&
          /^(?:да|верно|все верно|правильно|точно|так и есть)[.! ]*$/u.test(s)))break
      }
      if(i>at&&l.speaker==='assistant'&&!/миллион|лям|рубл|тысяч|\d|сумм|цен[ау]|тонну|объем/u.test(s))break
      heardRate ||= perTon.test(s)
      heardTotal ||= whole.test(s)
      if(i!==at)related.push({ms:l.ms,quote:l.text})
      if(sellerTotal||i>at&&tax.test(s))break
    }
    const short=uncertainScale(m.quote)
    if(!short&&!heardTotal)continue
    m.status='unclear'
    if(related.length)m.related=related
    const anchor=cropStem(String(item.fields.culture?.value??''))
    const spoken=short&&m.field==='price'&&!item.fields.buyer_quote_request?.value&&proposed.filter(v=>v===anchor).length===1?
      verifiedOfferAmount(call,m.ms,anchor,anchors):undefined
    if(spoken){
      item.amount=m.amount=spoken
      if(spoken.basis==='tonne'){
        const def=config.fields.find(f=>f.id==='price'&&f.scope==='item')
        const price=def&&verifiedFact(config,call,def,{value:spoken.rubles,quote:spoken.quote,ms:spoken.ms},anchor,anchors)
        if(price){item.fields.price=price;m.status='stated';continue}
      }
    }
    m.reason=spoken?.basis==='lot'||sellerTotal||whole.test(norm(m.quote))&&!perTon.test(norm(m.quote))&&!/[?]|или /iu.test(m.quote)?
      'Продавец назвал сумму за партию. Ставка за тонну не согласована.':
      spoken?heardTotal&&heardRate?'Глас спросил за тонну, затем сам назвал всю партию. Уточнить, к какому объёму относится сумма.':
        'Уточнить, за тонну или за всю партию.':
      'Уточнить сумму в рублях и за какой объём.'
  }
}

// Keep literal spelling and word boundaries even when the recognizer uses
// irregular whitespace or changes case. The crop ID is only a lexical key.
function names(text:string):Name[]{
  return [...text.matchAll(/\p{L}+/gu)].flatMap(([word])=>
    cropMentions(word).map(({id})=>({id,word})))
}

// A speaker may restart the sentence and name the same crop twice.
// Retain the whole quote only for a single clear offer. Distinct lots,
// competing quantities and a statement about buying are not an offer.
function repeatedOffer(text:string,crops:Name[]){
  if(crops.length<2||new Set(crops.map(c=>c.id)).size!==1)return false
  const s=norm(text)
  if(doubtful.test(s)||group.test(s)||separate.test(s)||/(?:парти|сорт|класс|либо| или )/u.test(s)||
     amount(text).some(n=>n.role!=='percent'))return false
  const sale=s.matchAll(/(?<!\p{L})(?:продаю|продаем|продам|продать|продается|на продажу|в наличии)(?!\p{L})/gu)
  return [...sale].some(m=>names(s.slice(m.index)).length>0&&!/куп|приобрест/u.test(s.slice(m.index)))
}

// The raw list has a single tax clause. Expand its receipt only after
// verification has tied that exact clause to each lot's price and recap.
function bindSharedTax(result:Result,mentions:Mention[]){
  for(let i=mentions.length-1;i>=0;i--){
    const m=mentions[i]
    if(m.field!=='vat'||m.itemId!=null||m.source!=='stream'||m.status!=='unclear')continue
    const shared=commonTax(m.quote)
    if(!shared)continue
    const rows=result.items.filter(({fields:{price,vat}})=>price?.ms===m.ms&&price.value!=null&&
      vat?.ms===m.ms&&vat.value===shared&&vat.quote===shared&&vat.readbackMs!=null)
    if(rows.length<2)continue
    mentions.splice(i,1,...rows.map(({itemId})=>({...m,itemId,quote:shared,status:'stated' as const})))
  }
}

// Keep short answers with the exact question, its price and its lot.
// Neither the word "yes" nor a leading question is a tax declaration.
function reviewTerms(call:Call,result:Result,mentions:Mention[]){
  bindSharedTax(result,mentions)
  for(const item of result.items){
    const own=mentions.filter(m=>m.itemId===item.itemId)
    const price=item.fields.price
    for(const m of own){
      const index=call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===m.ms)
      const prev=call.transcript[index-1]
      const prompt=prev?.speaker==='user'&&!prev.source&&!amount(prev.text).length&&
        !tax.test(norm(prev.text))&&m.field==='vat'&&m.ms-prev.ms<5000?call.transcript[index-2]:prev
      const question=prompt?.speaker==='assistant'&&prompt.source!=='local'?answerPrompt(prompt.text):''
      if(m.status!=='replaced'&&['protein','moisture','gluten'].includes(m.field)&&item.fields[m.field]?.value==null&&
         quality[m.field].test(norm(m.quote))&&amount(m.quote).length===1&&amount(m.quote)[0].unit==='missing'){
        m.status='unclear'
        m.reason='Продавец назвал показатель без подтверждённой единицы измерения'
        if(question&&quality[m.field].test(norm(question)))m.related=[{ms:prompt.ms,quote:question}]
      }
      if(m.field==='quality'&&m.status==='unclear'&&questionTopic(question)==='quality'&&
        amount(m.quote).some(n=>n.unit==='%')&&!qualityTerms(norm(m.quote)).some(key=>key!=='wheat_class')){
        m.related=[{ms:prompt.ms,quote:question}]
        m.reason='Уточнить, к какому показателю относится процент'
      }
      if(m.field==='wheat_class'&&!item.fields.wheat_class?.value&&/класс/iu.test(question)){
        m.related=[{ms:prompt.ms,quote:question}]
        m.reason='Нужен номер класса по документам'
        m.status='unclear'
      }
      const latest=item.fields[m.field]
      if(latest?.audio?.supersedesMs===m.ms&&latest.ms!=null&&latest.quote){
        m.status='replaced'
        m.related=[{ms:latest.ms,quote:latest.quote}]
        m.reason='Продавец повторил условие позднее. Повтор сверили по записи.'
        continue
      }
      if(m.field==='price'&&price?.ms!=null&&price.ms>m.ms&&price.quote&&
        (revised.test(norm(price.quote))||price.related?.some(q=>q.ms===m.ms)))m.status='replaced'
      if(m.field!=='vat'||!question||!tax.test(norm(question)))continue
      if(!tax.test(norm(m.quote))&&m.ms!==item.fields.vat?.ms){
        const sale=own.findLast(q=>q.field==='price'&&q.ms<=m.ms)
        const percent=amount(m.quote).some(n=>n.unit==='%')
        if(!sale&&!percent)continue
        m.related=[{ms:prompt.ms,quote:question}]
        if(sale&&sale.ms<m.ms)m.related.unshift({ms:sale.ms,quote:sale.quote})
        m.status='unclear'
        m.reason=percent?'Уточнить ставку и входит ли НДС в цену':
          sale?.ms===m.ms?'НДС прозвучал только в вопросе':'Проверить ответ на вопрос о НДС'
        if(price?.ms!=null&&price.ms>m.ms&&sale?.status==='replaced'){
          m.status='replaced'
          m.reason='Ответ относился к прежней цене'
          if(price.quote)m.related.push({ms:price.ms,quote:price.quote})
        }
      }
    }
  }
}

// A second recognizer cannot introduce a crop or prove an amount. For a
// parallel list of weights it may disambiguate a clipped word in the stream,
// if both lists agree on their quantities, order and all intact names.
function fragments(call:Call,line:number,known:Map<number,Lot>):Part[]{
  const turn=call.transcript[line]
  const parts:Part[]=turn.text.split(boundary)
    .map(quote=>({quote:quote.trim(),names:names(quote)})).filter(p=>p.quote)
  const weights=parts.filter(p=>mass.test(norm(p.quote))&&amount(p.quote).length===1)
  if(turn.source||weights.length<2||weights.every(p=>p.names.length))return parts
  const nearby=call.transcriptState?.secondPass?.filter(s=>Math.abs(s.ms-turn.ms)<=1000&&s.endMs>turn.ms)
  if(nearby?.length!==1)return parts
  const source=nearby[0]
  if(call.transcriptState?.gaps.some(g=>g.reviewed&&g.ms<=source.ms&&g.endMs>=source.endMs))return parts
  const alternate=source.text.split(boundary)
  if(alternate.length!==weights.length)return parts
  const hints=alternate.map((text,i)=>{
    const hits=names(text),nums=amount(text),part=weights[i]
    if(hits.length!==1||nums.length!==1||nums[0].unit!=='t'||nums[0].value!==amount(part.quote)[0].value)return
    const [{id,word}]=hits
    if(part.names.length)return part.names.length===1&&part.names[0].id===id?id:undefined
    const prefix=norm(word).slice(0,3)
    const matching=[...known.values()].filter(l=>norm(String(l.fields[0].value)).startsWith(prefix))
    if(matching.length===1&&matching[0]===known.get(id)&&
       norm(part.quote).split(/\s+/u).some(w=>w.startsWith(prefix)))return id
  })
  if(hints.every(id=>id!==undefined)&&new Set(hints).size===weights.length)
    weights.forEach((p,i)=>{if(!p.names.length)p.hint=hints[i]})
  return parts
}

// A name heard just once in a list may conflict with a similar name in
// subsequent itemized terms. Never copy facts from one name to the other.
function disputed(call:Call){
  const count=new Map<number,number>()
  const groups=call.transcript.flatMap(({speaker,text,source})=>{
    if(speaker!=='user'||source==='local')return []
    const crops=names(text)
    for(const c of crops)count.set(c.id,(count.get(c.id)??0)+1)
    return crops.length>1?[{crops,terms:amount(text).length>0}]:[]
  })
  const held=new Set<number>()
  for(const [index,list] of groups.entries()){
    if(list.terms)continue
    for(const {id,word} of list.crops){
      if(count.get(id)!==1)continue
      const changed=groups.slice(index+1).some(g=>g.terms&&
        g.crops.some(c=>list.crops.some(x=>x.id===c.id))&&
        g.crops.some(c=>!list.crops.some(x=>x.id===c.id)&&norm(c.word).slice(0,3)===norm(word).slice(0,3)))
      if(changed)held.add(id)
    }
  }
  return held
}

// The same verifier handles local and cloud proposals. A directly stated
// price needs a source, lot and units, not an echo from the assistant.
export function localOfferDraft(config:Config,call:Call,options?:{resolveCallback:boolean}):{result:Result,mentions:Mention[]}{
  const binding=bindFields(config)
  if(binding){
    const checked=localOfferDraft(binding.config,call,options)
    return {result:binding.output(checked.result),mentions:binding.mentions(checked.mentions)}
  }
  const raw:Extraction={items:[],fields:[],review:[],stage:null,refusal:null,callback:null,ambiguous:false,failedClarifications:[]}
  if(!config.fields.some(f=>f.id==='culture'))return finishDraft(config,call,raw,options)
  const fields=new Map(config.fields.map(f=>[f.id,f]))
  const priceFields=config.fields.filter(f=>['other_bid','negotiation_floor','bid_gap','delivered_price'].includes(f.id))
  const differences=compareReadings(call)
  const conflicts=new Set(recognitionConflicts(call).map(c=>c.ms))
  const detailed=procurement(config)
  const known=new Map<number,Lot>()
  const held=disputed(call)
  let current:Lot|undefined
  let question=''
  const add=(field:string,source:Source,lot?:Lot,value:Fact['value']=null,unclear=false,matchedList=false)=>{
    const f=fields.get(field)
    if(!f||!source.quote||phone.test(source.quote)||!quoteSource([call.transcript[source.line]],source))return
    const row=f.scope==='item'?lot:undefined
    if(f.scope==='contact'&&field!=='callback_words')return
    const itemId=row?.itemId??null
    if(row&&/^(?:нет[, ]|нет\.|поправ|исправ|точнее|вернее|ошиб|перепут)/u.test(norm(source.quote))&&amount(source.quote).length===1){
      const previous=raw.review.findLast(r=>r.itemId===itemId&&r.field===field&&r.source.line<source.line)
      if(previous&&field!=='culture')previous.status='replaced'
    }
    raw.review.push({field,itemId,source,status:unclear||!row&&f.scope==='item'?'unclear':'stated'})
    if(f.scope==='item'&&!row||field==='callback_words')return
    const target=row?.fields??raw.fields
    if(field==='culture'&&target.length)return
    // With a single seller-named crop the generic verifier has just one
    // anchor. An immediate readback naming a different, unoffered product
    // must not confirm a short answer merely because the numbers match.
    const next=call.transcript[source.line+1]
    const rate=field==='price'||field==='delivered_price'
    const declaredTax=field==='vat'&&tax.test(norm(source.quote))&&detailed
    if(!rate&&!declaredTax&&field!=='culture'&&row&&next?.speaker==='assistant'&&names(next.text).some(c=>known.get(c.id)!==row)&&
       !(field==='volume'&&names(next.text).length>1&&(names(source.quote).length===1||matchedList)))
      value=null
    if(detailed&&row&&field==='price'&&!unclear&&typeof value==='number'&&
       source.quote===call.transcript[source.line].text.trim()&&repeatsRate(call,target,source.line,value))return
    // A repeat may be punctuated as two tokens. It cannot establish a
    // price. Preserve the earlier, fully spelled out source only when all
    // the digits agree. Keep the repeat in the review history either way.
    if(rate&&unclear&&/^\d{1,3},\s+\d{3}[.!]?$/u.test(source.quote)){
      const prior=target.findLast(f=>f.field===field)
      if(prior?.source&&prior.source.line===source.line-2&&
        prior.value===Number(source.quote.replace(/\D/gu,''))&&
        amount(prior.source.quote).some(n=>n.currency==='RUB'&&!n.shorthand&&n.value===prior.value))return
    }
    target.push({field,source,value:unclear?null:value,confirmedLine:null,toolCallId:null})
  }
  const terms=(source:Source,lot:Lot|undefined,uncertain=false)=>{
    const {quote}=source
    const s=norm(quote),nums=amount(s),q=norm(answerPrompt(question))
    // A currency clarification supplies a unit, never a new amount.
    // The verifier links both replies and rechecks the recording.
    if(detailed&&currencyReply(call,source.line))return
    const record=(field:string,value:Fact['value']=null,unclear=false)=>{
      const conflict=conflicts.has(call.transcript[source.line].ms)&&nums.length>0||differences.some(d=>d.ms===call.transcript[source.line].ms&&
        (d.field===field||d.field==='price'&&field==='delivered_price'||d.field==='quality'&&Object.hasOwn(quality,field)))
      const cutShort=(field==='price'||field==='delivered_price')&&call.transcript[source.line].source!=='reviewed'&&
        call.metrics.transcriptTailMs===call.transcript[source.line].ms
      add(field,source,lot,value,uncertain||unclear||conflict||cutShort||s.includes('?'))
    }
    const quantity=detailed&&possibleQuantity(s,q)
    const bare=quantity||nums.length>0&&nums.every(n=>n.role==='other')
    const topic=questionTopic(q)
    // A reference to the existing price in a VAT answer is not a new
    // offer. In particular a tax percentage must never replace a rate.
    const taxOnly=tax.test(s)&&nums.every(n=>n.role==='percent')&&!/исправ|поправ|неверн|ошиб|вместо/u.test(s)
    const shorthand=uncertainScale(s)&&(price.test(q)||price.test(s)||/лям|миллион|млн|лимон/u.test(s))
    const money=!taxOnly&&!quantity&&(shorthand||price.test(s)||nums.some(n=>n.role==='price'))
    // An answer about the basis of the price does not replace a weight.
    const basisOnly=!nums.length&&/^(?:это )?за (?:весь |всю )?(?:объем|партию)[.! ]*$/u.test(s)
    const weight=!basisOnly&&(nums.some(n=>n.role==='volume')||mass.test(rateUnits(s))&&!money)
    const kind=priceFields.find(f=>appliesToQuote(f,s,q))?.id??'price'
    const terms=qualityTerms(s)
    const qTerms=qualityTerms(q)
    const buyer=asksBuyer(s)
    // Keep an unlabelled percentage as a review clip only. A grade is
    // not a percentage, and a tax rate alone cannot establish inclusion.
    // Never submit a null correction that would erase an earlier fact.
    const prev=call.transcript[source.line-1]
    if(detailed&&lot&&prev?.speaker==='assistant'&&prev.source!=='local'&&
       quote===call.transcript[source.line].text.trim()&&nums.length===1&&nums[0].unit==='%'&&
       !money&&!weight&&!tax.test(s)&&!buyer&&terms.every(key=>key==='wheat_class')){
      const field=tax.test(q)&&!qTerms.length&&kind==='price'&&!terms.length?'vat':
        topic==='quality'&&!tax.test(q)&&terms.includes('wheat_class')?'quality':undefined
      if(field&&fields.get(field)?.scope==='item')
        raw.review.push({field,itemId:lot.itemId,source,status:'unclear'})
    }
    if(buyer)record('buyer_quote_request',quote)
    if(weight&&!tonneAnswer(s)||bare&&!money&&!terms.length&&!price.test(q)&&topic==='volume'){
      const volume=nums.filter(n=>n.role==='volume'||bare)
      record('volume',volume[0]?.value,volume.length!==1||volume[0].unit==='incompatible'||
        bare&&/машин|мешк|вагон|фур[аыу]|штук|ящик|рейс|гектар/u.test(s))
    }
    if(!buyer&&(money||bare&&!weight&&!terms.length&&price.test(q)||
       nums.length&&['other_bid','negotiation_floor','bid_gap'].includes(kind))){
      const prices=nums.filter(n=>n.role==='price'||n.role==='other')
      if(kind==='price'||kind==='delivered_price'){
        const n=prices[0]
        const next=call.transcript[source.line+1]
        // A short answer can only be expanded to the exact full rate in
        // the adjacent readback. The verifier still requires customer assent.
        const readback=next?.speaker==='assistant'&&next.source!=='local'?amount(next.text).filter(x=>x.unit==='RUB/t'):[]
        const full=detailed&&n&&readback.length===1&&readback[0].value===n.value*1000&&
          (n.unit==='RUB/kg'||n.value<100&&!n.currency&&!n.basis)
        record(kind,full?readback[0].value:n?.value,shorthand||prices.length!==1||n.unit==='incompatible')
      }else record(kind,quote)
    }
    if(detailed&&lot&&!tax.test(s)&&tax.test(q)&&kind==='price'&&
       (money&&price.test(q)||(shortTaxAnswer(s)!=null||/^(?:верно|точно)[.! ]*$/u.test(s))&&
        !/или|либо|какой|сколько/u.test(q)&&lot.fields.some(f=>f.field==='price'))){
      const answer=taxReply(call,source.line)
      if(answer)record('vat',answer)
      else if(fields.has('vat')&&quoteSource([call.transcript[source.line]],source))
        raw.review.push({field:'vat',itemId:lot.itemId,source,status:'unclear'})
    }
    if(tax.test(s)){
      const mode=taxClause(quote)
      const key=kind==='delivered_price'?'delivered_vat':kind==='negotiation_floor'?'floor_vat':'vat'
      // Preserve a separately stated tax percentage only if it is the
      // sole number and the whole clause expressly describes the tax.
      const withRate=mode&&nums.length===1&&nums[0].role==='percent'&&
        /^(?:(?:нет|да)[, ]+)?ндс (?:не )?(?:включен|входит)[,. ]+ндс (?:еще |сверху |плюс )?\d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?)[.! ]*$/u.test(s)
      const own=lot&&cropStem(String(lot.fields[0]?.value??''))
      const recap=detailed&&own&&key==='vat'&&!mode&&nums.length===2&&quote===call.transcript[source.line].text.trim()?
        taxRecap(call,source.line,own,sellerAnchors(call.transcript,[own])):undefined
      const value=recap?.value??(explicitlyNoTax(s)?'без НДС':withRate?quote.replace(/^(?:нет|да)[, ]+/iu,'').replace(/[.! ]+$/u,''):mode)
      record(key,value,!value||kind==='other_bid'||kind==='bid_gap')
    }
    if(!money&&!weight&&!tax.test(s)&&!terms.length&&qTerms.length===1&&
       (nums.length||qTerms[0]==='wheat_class'&&looseGrade.test(s)))terms.push(qTerms[0])
    for(const id of terms){
      if(id==='wheat_class'){
        if(!/класс/u.test(s)||nums.some(n=>n.role==='percent')||looseGrade.test(s)&&!nums.length){
          record(id,null,true)
        }else record(id,quote,terms.length!==1)
      }else{
        // A single named percentage in a reply to a compound question
        // needs a specific readback and assent when the name comes last.
        const late=qTerms.length>1&&!quality[id].test(s.split(/[\d%]|процент/u)[0])
        const next=call.transcript[source.line+1]
        const clarification=nums[0]?.unit==='%'&&quality[id].test(s)&&next?.speaker==='assistant'&&
          next.text.includes('?')&&quality[id].test(norm(next.text))&&qualityTerms(norm(next.text)).length===1
        record(id,nums[0]?.value,nums.length!==1||terms.length!==1||late&&!clarification)
      }
    }
    if(detailed&&lot&&prev?.speaker==='assistant'&&!prev.source&&!terms.length&&!money&&!weight&&
       topic==='quality'&&qTerms.length===1&&unavailableMeasurement(s)&&fields.get(qTerms[0])?.scope==='item'&&
       quote===call.transcript[source.line].text.trim()&&!lot.fields.some(f=>f.field===qTerms[0]&&f.value!=null)){
      raw.review.push({field:qTerms[0],itemId:lot.itemId,source,status:'unclear'})
    }else if(!terms.length&&(/качеств|анализ|сорност|масличност|примес|натур[аыуе]/u.test(s)||
       !money&&!weight&&topic==='quality'&&(nums.length||/не знаю|не помню|не мерил/u.test(s))))record('quality',null,true)
    const place=detailed&&lot&&!uncertain&&!conflicts.has(call.transcript[source.line].ms)&&
      quote===call.transcript[source.line].text.trim()?labelledPickup(call,source.line):undefined
    const locationField=(id:'district'|'pickup_point')=>{
      const prior=lot?.fields.findLast(f=>f.field===id)?.value
      if(!samePlace(id,prior,s))record(id,null,true)
    }
    if(place?.district)record('district',place.district)
    else if(/район/u.test(s))locationField('district')
    // Preserve the inflected place and warehouse as spoken. No geocoding
    // or conversion into a district, and no inferred address from the bot.
    const location=quote.replace(/^(?:(?:[Дд]а|[Нн]у|[Вв]от)[, ]+)+/u,'')
    const multiword=/^(?:[Сс]о?|[Ии]з|[Вв]|[Пп]од) [А-ЯЁ][а-яё-]{2,}(?:,? [А-ЯЁ][а-яё-]{2,}){1,3}(?: (?:обхода|обход|трассы|шоссе|района|улицы|округа|края|области|склада|базы|районе|базе))?[.! ]*$/u.test(location)
    if(place?.pickup_point)record('pickup_point',place.pickup_point)
    else if(detailed&&topic==='place'&&/^(?:их|обе партии|все партии) (?:можно )?(?:забрать|забирать|загрузить|вывезти) (?:с|со|в|из|на|под) \p{L}/u.test(norm(location))){
      // Preserve a shared pickup answer for review without silently assigning
      // the location to the last active lot or overwriting its own address.
      add('pickup_point',source,undefined,null,true)
    }else if(detailed&&topic==='place'&&/откуда|забир|отгруз|самовывоз/u.test(q)&&multiword&&!names(location).length){
      record('pickup_point',location)
    }else if(detailed&&topic==='place'&&/откуда|забир|отгруз|самовывоз/u.test(q)&&
      /^(?:[Нн]у,? )?(?:[Сс]о?|[Ии]з|[Вв]|[Пп]од) [А-ЯЁ][а-яё-]{2,}(?:,? (?:с|со|из|на) (?:(?:моей|нашей|моего|нашего|собственной|собственного) )?(?:базы|склада|элеватора|базе|складе|элеваторе))?[.!]?$/u.test(quote)){
      record('pickup_point',quote)
    }else if(/станиц|город|деревн|село |хутор|поселок|элеватор|склад/u.test(s)||
       !place?.district&&!money&&!weight&&topic==='place'&&/^(?:с|со|в|под|из|от|у) /u.test(norm(location)))locationField('pickup_point')
    if(detailed&&requestsBuyerLoading(question,quote,call.transcript[source.line+1]?.text??''))
      record('shipping',loadingRequest)
    else if(/отгруз|самовывоз|забирай|с доставк|со склада|с места/u.test(s))record('shipping',null,true)
  }

  if(call.status==='answered'&&fields.get('culture')?.scope==='item'){
    call.transcript.forEach((turn,line)=>{
      const text=turn.text.trim(),s=norm(text)
      if(!text||turn.source==='local'||phone.test(text)){current=undefined;question='';return}
      const crops=names(text)
      if(turn.speaker==='assistant'){
        question=text
        if(crops.length)current=crops.every(c=>c.id===crops[0].id)?known.get(crops[0].id):undefined
        else if(separate.test(s)||group.test(s))current=undefined
        return
      }
      const source={line,quote:text}
      const request=callback.test(s)&&!/(?:^|\s)не (?:надо |нужно )?(?:(?:пере|по)звон|набер|свяж)/u.test(s)
      const correction=raw.callback&&line-raw.callback.line<=2&&clock.test(s)&&
        /когда|во сколько|время|удобно|перезвон|набр|позвон/u.test(norm(question))
      if(request||correction){
        if(clock.test(s)){
          for(const prior of raw.review)if(prior.field==='callback_words')prior.status='replaced'
        }
        raw.callback=source
        add('callback_words',source,undefined,null,true)
        if(!crops.length&&!mass.test(s)&&!price.test(s)&&!tax.test(s))return
      }
      const parts=fragments(call,line,known)
      const list=parts.filter(p=>p.names.length||p.hint!==undefined)
      const uncertain=unclearOffer(text)
      if(uncertain)add('culture',source)
      const restart=repeatedOffer(text,crops)
      for(const {id,word} of restart?crops.slice(0,1):crops){
        const part=parts.find(p=>p.names.some(x=>x.id===id))
        const context=crops.length===1?text:part?.quote??text
        const sentence=context.split(/(?<=[.!?])\s+/u).find(sentence=>sentence.includes(word))??context
        const suspect=held.has(id)||doubtful.test(norm(sentence))||!!stockStatus(sentence)
        const proof={line,quote:restart?text:word}
        if(suspect){add('culture',proof);continue}
        let lot=known.get(id)
        if(!lot||separate.test(s)&&crops.length===1&&lot.fields[0].source?.line!==line){
          lot={itemId:JSON.stringify([turn.ms,cropStem(word)]),fields:[]}
          add('culture',proof,lot,word)
          if(!lot.fields.length)continue
          raw.items.push(lot)
          known.set(id,lot)
          if(!raw.stage&&config.stages.some(st=>st.id==='offer'))raw.stage={id:'offer',source}
        }else add('culture',proof,lot,word)
      }
      if(!restart&&(list.length>1||crops.length>1)||uncertain){
        current=undefined
        const partition=list.length>=2&&list.every(p=>p.names.length<=1&&amount(p.quote).length>0)&&
          new Set(list.map(p=>p.names[0]?.id??p.hint)).size===list.length
        if(partition){
          for(const p of parts){
            const id=p.names[0]?.id??p.hint
            // A clipped crop in a list is only a candidate. The verifier
            // still requires both weights, the recorded list and its recap.
            if(p.hint!==undefined){
              const value=amount(p.quote)[0]?.value
              const lot=known.get(p.hint)
              const own=lot&&cropStem(String(lot.fields[0]?.value))
              const proof=own&&listWeight(call,{value,quote:p.quote,ms:turn.ms},own,sellerAnchors(call.transcript,[]))
              if(proof)add('volume',{line,quote:p.quote},lot,value,false,true)
              else terms({line,quote:p.quote},lot,true)
            }else terms({line,quote:p.quote},id===undefined?undefined:known.get(id),group.test(p.quote))
          }
          // A single trailing VAT clause can refer to every individually
          // priced crop. The verifier checks the entire spoken recap, and
          // rejects a row if its own rate is missing or later replaced.
          const common=commonTax(text)
          if(common&&fields.has('vat')&&list.every(p=>p.names.length===1)&&
             parts.at(-1)?.quote.includes(common)&&!conflicts.has(turn.ms)){
            for(const p of list){
              const lot=known.get(p.names[0].id)
              if(lot?.fields.some(f=>f.field==='price'&&f.source?.line===line&&f.value!=null))
                lot.fields.push({field:'vat',source:{line,quote:common},value:common,confirmedLine:null,toolCallId:null})
            }
          }
        }else terms(source,undefined,true)
      }else{
        if(crops.length)current=known.get(crops[0].id)
        else if(separate.test(s)||group.test(s)&&known.size>1)current=undefined
        terms(source,current)
      }
    })
  }
  if(detailed&&fields.get('volume')?.scope==='item'&&raw.items.length===2&&
     raw.items.every(row=>!row.fields.some(f=>f.field==='volume'&&f.value!=null))){
    const anchors=raw.items.map(row=>cropStem(String(row.fields[0].value)))
    const each=sharedWeight(call,anchors)
    if(each?.quote&&each.ms!=null){
      const line=call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===each.ms)
      if(line>=0)for(const row of raw.items)add('volume',{line,quote:each.quote},row,each.value)
    }
  }
  if(detailed)raw.failedClarifications=failedQualityChecks(call,raw,quality)
  raw.stage=offerStage(config,call,raw.stage)
  return finishDraft(config,call,raw,options)
}

// Fill only an empty review card after the original result has been
// decided. A missed answer cannot amend a price, callback or deal status.
function fillMissedPrice(config:Config,call:Call,result:Result,mentions:Mention[]){
  const field=config.fields.find(f=>f.id==='price'&&f.scope==='item'&&f.type==='number')
  if(!field||call.status!=='answered'||!call.recording||result.action!=='manager_review'||
     result.stageId!=='offer'||result.refusal!=='active'||result.conversationDeclined||result.callbackAt||
     mentions.some(m=>m.field==='price'||m.field==='delivered_price'))return
  const proposed=result.items.map(row=>cropStem(String(row.fields.culture?.value??'')))
  if(new Set(proposed).size!==proposed.length||proposed.includes(''))return
  const anchors=sellerAnchors(call.transcript,proposed)
  for(const [index,row] of result.items.entries()){
    if(row.amount||row.fields.price?.value!=null||row.fields.vat?.value!=null||
       row.fields.buyer_quote_request?.value||row.fields.delivered_price?.value!=null)continue
    const own=proposed[index]
    const candidate=gapPrice(call,own,anchors)
    const price=candidate&&verifiedFact(config,call,field,candidate,own,anchors)
    if(price){
      row.fields.price=price
      result.reason='Цена восстановлена по записи. Сверьте пропущенную реплику. '+result.reason
      return
    }
  }
}

// Both paths share the same proof checks, appointment policy and rule engine.
function finishDraft(config:Config,call:Call,raw:Extraction,options?:{resolveCallback:boolean}){
  const detailed=procurement(config)
  const custom:Mention[]=[]
  const checked=verifyExtraction(config,call,raw,result=>collectCustomFields(config,call,result,custom))
  if(custom.length)checked.mentions.push(...custom)
  checked.mentions.sort((a,b)=>a.ms-b.ms)
  if(detailed){
    reviewTerms(call,checked.result,checked.mentions)
    linkPriceDiscussion(config,call,checked.mentions,checked.result)
    fillMissedPrice(config,call,checked.result,checked.mentions)
    if(config.fields.some(f=>f.id==='price'&&f.scope==='item'&&f.type==='number'))
      recoverSplitRate(call,checked.result,checked.mentions)
  }
  if(checked.result.refusal==='active'){
    const result=checked.result
    // The local draft cannot authorize dialing. Final scheduling is
    // resolved against the recording's clock and the entire transcript.
    if(call.status!=='answered')result.action='manager_review'
    if(result.callbackAt&&!(call.giga&&options?.resolveCallback)){
      const time=appointment(result.evidence?.callback?.quote??'',call.started,config.phone)
      if(!time?.explicitDay||!time.explicitTime){
        result.callbackAt=null
        if(result.action!=='manager_review')result.reason='Согласуйте дату и время перезвона.'
        result.action='manager_review'
        if(result.evidence)delete result.evidence.callback
      }
    }
  }
  return checked
}
