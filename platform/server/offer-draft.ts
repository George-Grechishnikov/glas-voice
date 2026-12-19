import {recognitionConflicts} from '../shared.ts'
import type {Call,Config,Fact,Mention,Result} from '../shared.ts'
import {cropStem,sellerAnchors,taxReply,verifiedOfferAmount,verifiedFact,verifyExtraction,type Extraction} from './analysis.ts'
import {appointment,compareReadings,norm,quoteSource,tradeNumbers} from './analysis-language.ts'
import {answerPrompt,commonTax,uncertainScale,appliesToQuote,asksBuyer,loadingRequest,possibleQuantity,procurement,requestsBuyerLoading,tonneAnswer} from './commercial.ts'
import {cropMentions,questionTopic,unclearOffer} from './conversation-patterns.ts'
import {offerStage,stockStatus} from './offer-stage.ts'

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
  const raw:Extraction={items:[],fields:[],review:[],stage:null,refusal:null,callback:null,ambiguous:false,failedClarifications:[]}
  const fields=new Map(config.fields.map(f=>[f.id,f]))
  const priceFields=config.fields.filter(f=>['other_bid','negotiation_floor','bid_gap','delivered_price'].includes(f.id))
  const differences=compareReadings(call)
  const conflicts=new Set(recognitionConflicts(call).map(c=>c.ms))
  const detailed=procurement(config)
  const known=new Map<number,Lot>()
  const held=disputed(call)
  let current:Lot|undefined
  let question=''
  const add=(field:string,source:Source,lot?:Lot,value:Fact['value']=null,unclear=false)=>{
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
    if(!rate&&field!=='culture'&&row&&next?.speaker==='assistant'&&names(next.text).some(c=>known.get(c.id)!==row)&&
       !(field==='volume'&&names(source.quote).length===1&&names(next.text).length>1))
      value=null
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
    const weight=!basisOnly&&(nums.some(n=>n.role==='volume')||mass.test(s)&&!money)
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
       (money&&price.test(q)||/^(?:да|нет|входит|включен|верно|точно|не входит)[.! ]*$/u.test(s)&&
        !/или|либо|какой|сколько/u.test(q)&&lot.fields.some(f=>f.field==='price'))){
      const answer=taxReply(call,source.line)
      if(answer)record('vat',answer)
      else if(fields.has('vat')&&quoteSource([call.transcript[source.line]],source))
        raw.review.push({field:'vat',itemId:lot.itemId,source,status:'unclear'})
    }
    if(tax.test(s)){
      const mode=quote.match(/(?<!\p{L})(?:(?:без|с) (?:уч[её]том )?ндс|без уч[её]та ндс|ндс (?:\d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?) )?(?:не )?(?:включ[её]н[оа]?|входит)|плюс ндс|ндс сверху)(?!\p{L})/iu)?.[0]
      const key=kind==='delivered_price'?'delivered_vat':kind==='negotiation_floor'?'floor_vat':'vat'
      // Preserve a separately stated tax percentage only if it is the
      // sole number and the whole clause expressly describes the tax.
      const withRate=mode&&nums.length===1&&nums[0].role==='percent'&&
        /^(?:(?:нет|да)[, ]+)?ндс (?:не )?(?:включен|входит)[,. ]+ндс (?:еще |сверху |плюс )?\d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?)[.! ]*$/u.test(s)
      record(key,withRate?quote.replace(/^(?:нет|да)[, ]+/iu,'').replace(/[.! ]+$/u,''):mode,!mode||kind==='other_bid'||kind==='bid_gap')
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
    if(!terms.length&&(/качеств|анализ|сорност|масличност|примес|натур[аыуе]/u.test(s)||
       !money&&!weight&&topic==='quality'&&(nums.length||/не знаю|не помню|не мерил/u.test(s))))record('quality',null,true)
    if(/район/u.test(s))record('district',null,true)
    // Preserve the inflected place and warehouse as spoken. No geocoding
    // or conversion into a district, and no inferred address from the bot.
    const location=quote.replace(/^(?:(?:[Дд]а|[Нн]у|[Вв]от)[, ]+)+/u,'')
    const multiword=/^(?:[Сс]о?|[Ии]з|[Вв]|[Пп]од) [А-ЯЁ][а-яё-]{2,}(?:,? [А-ЯЁ][а-яё-]{2,}){1,3}(?: (?:обхода|обход|трассы|шоссе|района|улицы|округа|края|области|склада|базы|районе|базе))?[.! ]*$/u.test(location)
    if(detailed&&topic==='place'&&/^(?:их|обе партии|все партии) (?:можно )?(?:забрать|забирать|загрузить|вывезти) (?:с|со|в|из|на|под) \p{L}/u.test(norm(location))){
      // Preserve a shared pickup answer for review without silently assigning
      // the location to the last active lot or overwriting its own address.
      add('pickup_point',source,undefined,null,true)
    }else if(detailed&&topic==='place'&&/откуда|забир|отгруз|самовывоз/u.test(q)&&multiword&&!names(location).length){
      record('pickup_point',location)
    }else if(detailed&&topic==='place'&&/откуда|забир|отгруз|самовывоз/u.test(q)&&
      /^(?:[Нн]у,? )?(?:[Сс]о?|[Ии]з|[Вв]|[Пп]од) [А-ЯЁ][а-яё-]{2,}(?:,? (?:с|со|из|на) (?:(?:моей|нашей|моего|нашего|собственной|собственного) )?(?:базы|склада|элеватора|базе|складе|элеваторе))?[.!]?$/u.test(quote)){
      record('pickup_point',quote)
    }else if(/станиц|город|деревн|село |хутор|поселок|элеватор|склад/u.test(s)||
       !money&&!weight&&topic==='place'&&/^(?:с|со|в|под|из|от|у) /u.test(norm(location)))record('pickup_point',null,true)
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
      for(const {id,word} of crops){
        const part=parts.find(p=>p.names.some(x=>x.id===id))
        const context=crops.length===1?text:part?.quote??text
        const sentence=context.split(/(?<=[.!?])\s+/u).find(sentence=>sentence.includes(word))??context
        const suspect=held.has(id)||doubtful.test(norm(sentence))||!!stockStatus(sentence)
        const proof={line,quote:word}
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
      if(list.length>1||crops.length>1||uncertain){
        current=undefined
        const partition=list.length>=2&&list.every(p=>p.names.length<=1&&amount(p.quote).length>0)&&
          new Set(list.map(p=>p.names[0]?.id??p.hint)).size===list.length
        if(partition){
          for(const p of parts){
            const id=p.names[0]?.id??p.hint
            terms({line,quote:p.quote},id===undefined?undefined:known.get(id),p.hint!==undefined||group.test(p.quote))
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
  raw.stage=offerStage(config,call,raw.stage)
  const checked=verifyExtraction(config,call,raw)
  if(detailed){
    reviewTerms(call,checked.result,checked.mentions)
    linkPriceDiscussion(config,call,checked.mentions,checked.result)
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
