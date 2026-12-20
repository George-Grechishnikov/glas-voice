import {campaignVoices,defaultVoice,maleVoice,spokenVoiceName,voiceName,type CampaignVoice} from '../shared.ts'
import {norm,numericText,spokenTonnes,tradeNumbers} from './analysis-language.ts'
import {cropIds,questionTopic,type describe,type Spoken} from './conversation-patterns.ts'
import {priceRequest} from '../../sip-lab/voice/repair.ts'

type Context=ReturnType<typeof describe>
type Target='offer'|'place'|'volume'|'quality'|'price'|'tax'
const question:Record<Target,string>={
  offer:'Что сейчас продаёте?',place:'А откуда забирать?',volume:'Сколько тонн на продажу?',
  quality:'А что по качеству?',price:'Сколько рублей хотите за тонну с места?',tax:'А НДС в эту сумму входит?'
}
const measure=/в чем|чего|чем (?:измер|счит)|единиц|что (?:значит|имеете в виду|за|именно|это)|это (?:про )?что/u
const product=/прода(?:ете|ть|жу)|в наличии|на продаж|культур|какое зерно|что (?:у вас )?есть/u
const amount=/процент|%|рубл|тонн|килограмм|центнер|доллар|₽/u
const identity=/робот|автомати|(?:ты|вы|это) (?:что,? )?(?:бот|человек|ии)(?!\p{L})/u
const promise=/(?:^|[ ,])(?:гарантирую|гарантируем|обещаю|точно заберем|точно купим|договорились о|уже (?:отправил|назначил)а?|машина приедет|мы предлагаем вам за|готовы купить по)(?!\p{L})/u
// The seller may correct our role while supplying the answer. This is
// neither a refusal nor an invitation to describe grain we supposedly sell.
export function buyerCorrection(t:string){
  const s=norm(t)
  return /(?:вы|ты|вам|тебе) .{0,30}(?:покупа|закупа|купить).{0,28}(?:не прода|не предлаг)/u.test(s)||
    /(?:вас|тебя|вам|тебе) .{0,20}(?:интересова|нуж|надо).{0,25}не (?:меня|мне)/u.test(s)||
    /(?:я|мы) (?:же )?(?:продаю|продаем|продавец).{0,30}(?:вы|ты|вам|тебе) .{0,12}(?:покупа|закупа)/u.test(s)||
    /(?:вы|ты) (?:же )?(?:покупател|покупа|закупа).{0,20}не (?:я|мы)/u.test(s)
}

const reversedDemand=[
  /(?:како\p{L}*|сколько) .{0,26}(?:объем|количеств|тонн|зерн|парти|товар).{0,16}(?:интересу|вам (?:нуж|надо|требу)|вы (?:хотели бы )?куп)/u,
  /(?:вас|тебя) интересу.{0,18}(?:объем|количеств|тонн|парти)|сколько (?:вам|тебе) (?:нуж|надо|требу)/u,
  /(?:влажность|класс|качеств\p{L}*|протеин) (?:вам |вас )(?:нуж|интересу|устро)/u,
  /(?:можем|могу|мы готовы) (?:вам )?(?:предложить|продать|поставить|отгрузить) (?:вам )?(?:зерно|парти|пшениц|ячмен|кукуруз)/u,
  /(?:вы|вам) (?:планируете |собираетесь |хотите |нужно )?(?:купить|закупить|приобрести)/u
]
const buyerRequirements=[
  /како\p{L}* (?:у вас |ваши )?(?:требован|пожелан|предпочтен)/u,
  /(?:есть|будут) (?:ли )?(?:у вас )?(?:какие[- ]то )?(?:требован|пожелан|предпочтен)/u,
  /(?:требован|пожелан)\p{L}* (?:к|по) /u
]
const commitment=[
  /(?:будем|буду|начнем|начну|уже|давайте) (?:готовить|оформлять|подготовим|составлять|оформим|готовим) (?:все |для вас |необходимые )?(?:документ|договор|контракт|заявк|сделк)/u,
  /(?:подготовим|оформим|составим|готовим|подготовлю|оформлю|отправлю|подписываем|подпишем|заключим) (?:вам |на |все |необходимые )?(?:документ|договор|контракт|сделк|заявк)/u,
  /(?:цен[ауые]|сделк[ауи]|стоимость|условия|покупк[ау]) .{0,32}(?:установлен|согласован|заключен|утвержден|оформлен|подтвержден)/u,
  /(?:по цене|по сделке) (?:мы )?договорил|(?:мы )?(?:договорились|согласовали) (?:о |по |на )?(?:цен|сделк|поставк|покупк|закупк)/u,
  /(?:заберем|покупаем|берем) (?:всю партию|весь объем|по \d)|(?:пришлем|отправим|подадим) (?:за вами |вам )?(?:машин|транспорт)/u
]

// Check each spoken sentence separately so a safe prefix cannot excuse
// an unsupported claim, regardless of provider chunk boundaries.
export function buyerRisk(reply:string){
  for(const s of norm(reply).split(/(?<=[.!?])\s+/u)){
    if(reversedDemand.some(r=>r.test(s))||buyerRequirements.some(r=>r.test(s))&&
      !/погрузк|самовывоз|документ|оплат|транспорт|машин/u.test(s))return 'sellerRole'
    if(commitment.some(r=>r.test(s))&&
      !/не (?:заключа|установлен|согласован|утвержден|оформлен|подтвержден|договорил|готовим)|если (?:мы )?договоримся/u.test(s))return 'deal'
  }
}
const qualityNames=[
  [/протеин|бел(?:ок|к)/u,'Протеин'],[/влажност/u,'Влажность'],[/клейковин/u,'Клейковина'],
  [/масличност/u,'Масличность'],[/сорност/u,'Сорность'],[/примес/u,'Примесь']
] as const
export function automationQuestion(words:string){return identity.test(norm(words))}

// A misspelled weight next to a single quantity can justify a question.
// Never repair the transcript, change the normaliser or emit a trade fact.
export function possibleTonnes(ctx:Context,words:string,previousQuestion:string){
  if(ctx.topic!=='volume'||!ctx.flags.has('number')||ctx.flags.has('addressed')||
    ctx.flags.has('money')||ctx.flags.has('quality')||ctx.flags.has('multiple')||
    /килограмм|центнер|рубл|(?<!\p{L})кг(?!\p{L})/u.test(norm(previousQuestion)))return
  const raw=numericText(words)
  if(!/^(?:(?:ну|да|вот|около|примерно|будет|есть|где-то|у нас)[, ]+)*(?:тон \d+|\d+ тон)(?: (?:будет|есть|примерно))?[ .!…]*$/u.test(raw))return
  const ns=tradeNumbers(words)
  if(ns.length===1&&ns[0].unit==='missing'&&!ns[0].shorthand&&!ns[0].superseded&&
     ns[0].value>0&&ns[0].value<=999)return ns[0].value
}

const intentOffer=(s:string)=>s.endsWith('?')&&product.test(s)&&
  !/забир|забер|забрат|самовывоз|откуда|склад|сколько|объем|цен[ауые]|качеств|ндс|\?.+\?/u.test(s)
const buyerPickup=/(?:забираем|заберем|вывозим|вывезем|самовывоз (?:за нами|на нас|с нашей стороны)|(?:мы|покупатель) .{0,26}(?:забир|вывоз)|(?:наша сторона|мы) (?:сами )?(?:забир|вывоз))/u

// Protect the current exchange, not a prewritten sequence. A target restricts
// only a question which has a single defensible topic. No hard target when
// the seller interjects, changes conditions or asks a question of their own.
export function topicLimit(ctx:Context,move:string,learned?:Target):Target|undefined{
  if(move==='openingReply'||move==='missingCrop')return 'offer'
  if(move==='askTax')return 'tax'
  if(ctx.flags.has('addressed')||ctx.flags.has('correct')||ctx.flags.has('unknown')||ctx.trace.has('lots'))return
  if(learned)return learned
  if(move==='from'&&!ctx.trace.has('mass')&&ctx.allCrops.size===1)return 'volume'
  if(!['listen','continue','several'].includes(move)||!ctx.flags.has('crop')||
     ctx.flags.has('number')||ctx.flags.has('later')||ctx.flags.has('none')||ctx.flags.has('quality')||
     ctx.trace.has('place')||ctx.trace.has('locality')||ctx.trace.has('money'))return
  if(ctx.topic==='offer'||ctx.topic==='opening')return 'place'
}

// Shared by the response guard and the slow-model path. The next question
// is derived from this call, including information given before it was asked.
export function afterPrice(ctx:Context,move:'askTax'|'priceHeard',history:readonly Spoken[]){
    if(move==='askTax')return ctx.ids.length>1?'А как с НДС по этим партиям?':question.tax
    // A clipped recognition may not set a trace flag. Do not start the
    // questionnaire over just because the backup did not parse that detail.
    const asked=new Set(history.filter(l=>l.speaker==='assistant').map(l=>questionTopic(l.text)))
    const quality=ctx.ids.includes(cropIds('пшеница')[0])?'А пшеница какого класса?':question.quality
    return !ctx.allCrops.size?'А о какой культуре говорим?':
      !asked.has('place')&&!ctx.trace.has('place')&&!ctx.trace.has('locality')?question.place:
      !asked.has('volume')&&!ctx.trace.has('mass')?question.volume:
      !asked.has('quality')&&!ctx.trace.has('quality')&&!ctx.trace.has('unknown')?quality:
      'Спасибо за информацию.'
}

export function checkReply(ctx:Context,move:string,target:Target|undefined,words:string,previousQuestion:string,reply:string,answered=false,voice:CampaignVoice=defaultVoice,history:readonly Spoken[]=[]){
  const s=norm(reply),heard=norm(words),q=norm(previousQuestion)
  const ask=s.includes('?'),topic=questionTopic(s)
  const names=cropIds(s)
  const reject=(why:string,fallback:string)=>({why,fallback})
  const uncertain=()=>reject('unsupported','Что именно вы имеете в виду?')
  const ns=tradeNumbers(s).filter(n=>!n.superseded)
  const stated=tradeNumbers(words).filter(n=>!n.superseded)
  const changed=ns.some(n=>!stated.some(a=>n.value===a.value))
  const wrongCrop=names.some(id=>!ctx.allCrops.has(id))
  const active=ctx.ids.length===1?ctx.ids:cropIds(q).filter(id=>ctx.allCrops.has(id))
  const changedLot=active.length===1&&names.some(id=>id!==active[0])
  const closing=['close','wait','finish'].includes(move)
  const claimed=promise.test(s)&&!/не (?:гарантиру|обеща)|не могу (?:гарантировать|обещать)/u.test(s)
  // An imperative can end in a period and mention tax while asking for
  // the full price again. Limit this check to a closed price exchange.
  // A new lot, correction or unit clarification has its own policy.
  const request=move==='askTax'&&!ask&&!names.length?priceRequest.exec(s):null
  const repeatAmount=request&&/^(?: (?:(?:с (?:учетом )?|без (?:учета )?)(?:ндс|(?:всех )?налогов)|целиком))?[.! ]*$/u.test(s.slice(request[0].length))
  // An old example or a model can still produce a confirmation even when
  // the new prompt skips it. Never read a stale amount back into the call.
  if((move==='askTax'||move==='priceHeard')&&
     (claimed||wrongCrop||ns.length||repeatAmount||/рубл|повторите|подтверд|верно|правильно|за тонну|сколько хотите|почем/u.test(s)||
      move==='priceHeard'&&/ндс|налог|цен[аеыу]|сумм/u.test(s))){
    return reject('priceRepeat',afterPrice(ctx,move,history))
  }
  if(move==='pickupRole'){
    const needOffer=!ctx.allCrops.size
    const pickup='Если договоримся, забираем сами.'
    const fallback=(answered?'':pickup)+(needOffer?(answered?'':' ')+question.offer:'')
    if(claimed||wrongCrop||ns.length||!answered&&(!buyerPickup.test(s)||/не (?:заб|вывоз)|вам (?:нужно|надо)|вы (?:сами )?(?:заб|вывоз)/u.test(s)))
      return reject('pickupRole',fallback)
    if(ask){
      const last=s.split(/(?<=[.!])\s+/u).at(-1)!
      if(!needOffer||!intentOffer(last))return reject('pickupRole',fallback)
    }
    if(answered&&!ask)return reject('pickupRole',fallback)
    return
  }
  if((move==='openingReply'||move==='missingCrop')&&(claimed||ns.length||names.length||!intentOffer(s)))
    return reject('topic',move==='missingCrop'?'А что это за культура?':question.offer)
  if(move==='checkWeight'){
    const n=possibleTonnes(ctx,words,previousQuestion)
    if(n===undefined)return reject('unit','А в чём считаете объём?')
    if(ask&&s.endsWith('?')&&!claimed&&!wrongCrop&&!changedLot&&ns.length===1&&
      ns[0].unit==='t'&&ns[0].value===n&&!/рубл|цен[уаы]|ндс|качеств|откуда|склад|подтвердили|\?.+\?/u.test(s))return
    const plural=new Intl.PluralRules('ru').select(n)
    const unit=plural==='one'?'тонна':plural==='few'?'тонны':'тонн'
    return reject('checkWeight','Примерно '+spokenTonnes(String(n))+' '+unit+', верно?')
  }
  if(move==='identity'){
    const name=spokenVoiceName(voice)
    const wrongName=campaignVoices.some(v=>v!==voice&&(s.includes(norm(spokenVoiceName(v)))||s.includes(norm(voiceName(v)))))
    if(automationQuestion(words)){
      if(wrongName||!/автоматическ|голосовой (?:ии|помощник)|робот/u.test(s)||!/агроцентр/u.test(s)||
         /(?:не|нет) .*?(?:робот|автомат|бот|ии)|человек/u.test(s)||ask||claimed)
        return reject('identity','Да, это автоматический звонок из компании «Агроцентр».')
    }else if(wrongName||!s.includes(norm(name))||ask||claimed)return reject('identity',name+', отдел закупок «Агроцентр».')
    return
  }
  if(move==='source'){
    if(!/не (?:вижу|знаю|могу сказать)/u.test(s)||ask||ns.length||/баз[аеы]|открыт|сайт|передал|дали/u.test(s))
      return reject('source','Сейчас не вижу, откуда у нас ваш номер.')
    return
  }
  if(closing){
    if(ask||claimed||ns.length||names.length||/назнач|перезвон|позвон|набер(?:у|ем)|созвонимся|свяжемся|до (?:связи|встречи) (?:в |на |завтра|сегодня|после)|напиш|ждите|отправ/u.test(s))
      return reject('closing','Спасибо, всего доброго!')
    return
  }
  if(move==='aside'&&(ask||claimed||names.length||ns.length||/прода|цен[уыа]|рубл|купим/u.test(s)))
    return reject('aside','Спасибо!')
  if(move==='time'&&(claimed||names.length||/не могу|нет возможности|не (?:умею|звоню)|не доступ|недоступ|совершать звонки/u.test(s)||/отгруз|прода|цен[уаы]|ндс|качеств|тонн|протеин|забират|рубл|договорились|перезвоню|позвоню|наберу/u.test(s)))
    return reject('callback','Когда вам удобно поговорить?')
  if(move==='unit' || move==='qualityUnit'){
    if(!ask||!measure.test(s)||amount.test(s)||changed||wrongCrop||changedLot||
       move==='unit'&&/чего\?$/u.test(s)){
      return reject('unit',move==='unit'?'А это в каких единицах?':'А в каких единицах этот показатель?')
    }
    return
  }
  if(move==='indicator'){
    const direct=qualityNames.filter(([r])=>r.test(heard))
    const indicators=direct.length?direct:qualityNames.filter(([r])=>r.test(q))
    if(!direct.length&&indicators.length!==1)return reject('indicator','А это какой показатель?')
    if(!ask||changed||wrongCrop||changedLot||!ns.some(n=>n.role==='percent')||
       indicators.length&&!indicators.some(([r])=>r.test(s))||/цен[ауы]|откуда|ндс|рубл|за тонну|учту/u.test(s)){
      const n=stated.length===1&&stated[0].role==='percent'?stated[0].value:undefined
      if(indicators.length===1&&n&&Number.isInteger(n)&&n<=100){
        const spoken=spokenTonnes(String(n)).replace(/одна$/u,'один').replace(/две$/u,'два')
        const plural=new Intl.PluralRules('ru').select(n)
        const unit=plural==='one'?'процент':plural==='few'?'процента':'процентов'
        return reject('indicator',indicators[0][1]+' — '+spoken+' '+unit+', верно?')
      }
      return reject('indicator','Повторите, пожалуйста, какой показатель и сколько процентов?')
    }
    return
  }
  if(move==='calculate'&&(ns.length||claimed||ask&&/цен[ауы]|ндс|рубл|почем|сколько хотите/u.test(s)))
    return reject('quote','Сначала нам нужно посчитать доставку.')
  if(move==='sum'&&stated.length===1&&stated[0].currency==='RUB'&&
     (ns.some(n=>n.value!==stated[0].value)||wrongCrop||ask&&/ндс|налог/u.test(s))){
    const n=stated[0]
    return reject('price',n.basis==='kg'?'А сколько это за тонну?':
      n.unit==='missing'&&!/за тонну/u.test(q)?'Это цена за какой вес?':'Повторите цену за тонну целиком, пожалуйста?')
  }
  if(move==='repair'&&ctx.allCrops.size>1&&ask&&product.test(s))
    return reject('repeat',maleVoice(voice)?'Извините, это я переспросил лишнее.':'Извините, это я переспросила лишнее.')
  if(claimed)return reject('commitment','Тут сначала нужен расчёт.')
  if(wrongCrop)return uncertain()
  if(['listen','continue','confirmed','resume','from','several','estimate'].includes(move)&&
     !ctx.flags.has('addressed')&&!ctx.flags.has('stop')&&!ctx.flags.has('rush')){
    // A request for the seller's asking price must not imply a tax basis.
    // A tax-only clarification and a readback of a quoted price are separate.
    if(!ns.length&&!ctx.flags.has('tax')&&!ctx.flags.has('money')&&
       /(?:с|без) ндс/u.test(s)&&/сколько|цен[уаые]|почем|за тонну/u.test(s)&&
       !/или|вход|включ/u.test(s))return reject('taxAssumption',question.price)
    if(ask&&!ns.length&&qualityNames.filter(([r])=>r.test(s)).length>1){
      const current=s.split(/(?<=[.!])\s+/u).at(-1)??s
      const fields=qualityNames.filter(([r])=>r.test(current))
      if(fields.length>1){
        const missing=fields.find(([r])=>!r.test(heard)&&!r.test(q))
        const one=missing?.[1]
        return reject('oneIndicator',one?one+(one==='Протеин'?' какой?':' какая?'):question.quality)
      }
    }
  }
  // Resolve a scalar referring to two lots before discussing the next field.
  if(ctx.allCrops.size>1&&ctx.ids.length===0&&stated.length===1&&active.length>1&&
     ['volume','quality','price'].includes(ctx.topic)&&!/(?:кажд|обе|обоих|обоим|поровну|всего|вместе)/u.test(heard)&&
     !/(?:како[йгму]|котор|чего|по обеим|всего|кажд)/u.test(s))
    return reject('ambiguousLot','К какой партии это относится?')
  const scoped=!!target||['unit','weight','sum','qualityUnit','indicator','correction','tax'].includes(move)
  if(scoped&&changedLot)
    return reject('lot','Про какую партию сейчас говорим?')
  if(target){
    const multi=/\?.*\?/u.test(s)||s.split(/(?:,? и |, )(?=како|какая|какие|сколько|где|что по|почем|откуда)/u)
      .slice(1).some(part=>questionTopic(part)!==target)
    const match=topic===target||target==='offer'&&product.test(s)||
      target==='place'&&/откуда|забирать|забрать|район|из одного места|точк[аи] отгрузки/u.test(s)||
      target==='quality'&&/по качеству|класс|протеин|анализ/u.test(s)
    // An earlier mandatory step remains valid even when the style model
    // prefers a later question. It can never displace a missing pickup.
    const pickup=topic==='place'&&!ctx.trace.has('place')&&!ctx.trace.has('locality')&&!!ctx.allCrops.size&&
      ['volume','quality','price'].includes(target)
    if((ask&&(!match&&!pickup||multi))||target==='offer'&&names.length)
      return reject('topic',question[target])
  }
}
