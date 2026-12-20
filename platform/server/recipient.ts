import type {Line} from '../shared.ts'
import {norm} from './analysis-language.ts'
import {cropIds} from './conversation-patterns.ts'
import {businessQuestion} from '../../sip-lab/voice/intro-state.ts'

export type Recipient='wrong'|'redirect'|'seller'|'unavailable'|'unclear'

const words=(s:string)=>norm(s).replace(/[^\p{L}\p{N}]+/gu,' ').trim()
const grain=/(?:^| )(?:зерн(?:о|а|ом|у|овые|овыми|ых)|масличн(?:ыми|ые|ых)|сельским хозяйством|сельхозпродукц\p{L}*|агробизнесом)(?: |$)/u
const hasCrop=(s:string)=>cropIds(s).length>0
const corrected=/(?:^| )(?:не ошиблись|не перепутали|правильно (?:попали|позвонили|набрали)|(?:попали|позвонили|набрали) правильно|номер (?:тот|правильный|верный)|я (?:оговорился|оговорилась|пошутил[а]?|ошибся|ошиблась)|поправлюсь|я не так понял[а]?|шучу|это шутка|пошутил[а]?|вы туда (?:попали|позвонили))(?: |$)/u
const uncertain=/(?:^| )(?:может|возможно|наверно|наверное|кажется|похоже|вроде|если|думаю|ли|сказали|говорят|говорил|спросил|например|допустим|не уверен[а]?)(?: |$)/u
const temporary=/(?:^| )(?:пока|сейчас|сегодня|временно|в этом (?:году|сезоне)|на данный момент|до уборки|после уборки|на данный сезон|в прошлом году|раньше)(?: |$)/u

// Avoid confusing a wrong lot, order or delivery address with a wrong phone.
const wrongNumber=/^(?:(?:нет|ну|да|извините|простите|девушка|слушайте|это|вы|здравствуйте) )*(?:(?:ошиблись|перепутали) (?:с )?(?:номером|телефоном)|(?:номер|телефон) (?:вы )?(?:перепутали|неверный|неправильный|не тот)|(?:не тот|неверный|неправильный|чужой) номер|набрали (?:не тот|неправильный) номер|(?:попали|звоните|позвонили|обратились) (?:не туда|не по адресу)|не туда (?:вы )?(?:попали|звоните|позвонили|набрали|дозвонились)|не по адресу (?:вы )?(?:попали|звоните|позвонили|обратились))(?: |$)/u
const anotherNumber=/(?:^| )(?:номер|номером) (?:парти|поля|склад|машин|контракт|заказ|договор|рейс|дом|счет|квартир|заявк|накладн)/u
const privateLine=/(?:^| )(?<!не )(?:частный|личный|домашний) (?:номер|телефон)(?: |$)/u
const noFarm=/(?:^| )(?:(?:хозяйства|фермы) (?:здесь|тут|по этому номеру) нет|(?:здесь|тут|по этому номеру) нет (?:хозяйства|фермы))(?: |$)/u

// Require a declaration of this company's activity, not a landmark,
// a delivery location or the occupation of one employee.
const businessName=[
 /^(?:автомойка|автомойку|автосервис|автосалон|автомастерская|станция техобслуживания|шиномонтаж)$/u,
 /^(?:парикмахерская|салон красоты|стоматологи[яю]|(?:стоматологическая |ветеринарная )?клиника|аптека|поликлиника|больница)$/u,
 /^(?:детский сад|школа|служба такси|такси|кафе|пиццерия|ресторан|гостиница|банк|агентство недвижимости)$/u,
 /^магазин (?:одежды|обуви|мебели|автозапчастей|запчастей|цветов)$/u,
 /^(?:строительная|транспортная|юридическая) (?:компания|фирма)$/u
]
function business(part:string){
 const name=part.replace(/^(?:(?:нет|да|здравствуйте|это|у нас|мы|здесь|тут|вообще|вы попали в|вы позвонили в) )+/u,'')
 return businessName.some(type=>type.test(name))
}
const trade=/^(?:мы |у нас )(?:вообще |только )?(?:(?:занимаемся|торгуем) (?:только )?(?:ремонтом|строительством|перевозками|автомобилями|запчастями|мебелью|одеждой|недвижимостью|продажей (?:машин|автомобилей|мебели|одежды|запчастей))|продаем (?:только )?(?:машины|автомобили|запчасти|автозапчасти|мебель|одежду|цветы)|(?:ремонтируем|чиним) (?:машины|автомобили|телефоны))(?: |$)/u
const exclusive=/^(?:мы )?(?:(?:занимаемся только|только занимаемся) (?:овощами|фруктами|цветами|животноводством)|(?:только (?:выращиваем|продаем)|(?:выращиваем|продаем) только) (?:овощи|фрукты|цветы))$/u
const differentBusiness=/^(?:(?:нет|ну|вообще) )*(?:(?:у нас|это) (?:вообще |совсем )?другой (?:бизнес|профиль|вид деятельности)|мы (?:вообще |совсем )?(?:занимаемся (?:совсем )?другим(?: бизнесом)?|из другой сферы))$/u
// A caller may echo the subject, deny it, then identify the business.
// Demand an explicit activity after the denial. A workshop on a farm
// or a standalone mention of a landmark is not sufficient.
const echoedSubject=/^(?:(?:алл?о|здравствуйте|слушаю|да|ну) )*(?:зерно|зерновые|по зерну|продажа зерна) нет /u
const repairBusiness=/^(?:у нас |мы |это )(?:ремонтная )?(?:мастерская|автосервис) (?:мы )?(?:технику|спецтехнику|машины|автомобили|оборудование) (?:ремонтируем|чиним)$/u
const employee=/(?:^| )(?:не (?:ко мне|мой (?:вопрос|отдел|участок)|в моей компетенции|тот сотрудник)|(?:этим |за продажи )?(?:занимается|отвечает) (?:не я|директор|руководитель|менеджер|другой|отдел|коллега)|я (?:только |просто )?(?:секретарь|охранник|сторож|водитель|бухгалтер|диспетчер|не отвечаю|не занимаюсь|не (?:директор|руководитель|по зерну))|это (?:проходная|бухгалтерия|приемная|охрана)|(?:передам|дам|передаю) (?:сейчас )?трубку|переключу|соединю)(?: |$)/u
const referral=/(?:^| )(?:(?:обратитесь|позвоните|вам) (?:к |в |нашему |к нашему )?(?:директор\p{L}*|отдел продаж|руководител\p{L}*|менеджер\p{L}*)|я (?:этим|зерном|продажами) не занимаюсь|за продажи (?:я )?не отвечаю|это не моя компетенция)(?: |$)/u
const noStock=/(?:^| )(?:(?<!не )все (?:уже )?(?:продал[аи]?|продано|распродал[аи]?|распродано)|ничего (?:уже )?нет|нечего (?:продавать|продать)|зерна (?:сейчас |пока )?нет|нет (?:зерна|товара|остатков)|ничего не осталось|нет в наличии)(?: |$)/u
const busy=/(?:^| )(?:(?<!не )занят[аы]?|неудобно|не могу (?:сейчас )?(?:говорить|разговаривать)|(?:пере|по)звоните|наберите позже|нет времени)(?: |$)/u

const sellerRole=/^(?:да |ну |мы |я |конечно |только )*(?:занимаемся|занимаюсь|продаем|продаю|выращиваем|выращиваю|отвечаю за продажи|отвечаю за продажу зерна)$/u
function offers(part:string){
 if(!(hasCrop(part)||grain.test(part))||/(?:^| )(?:нет|не|никогда|покупаем|закупаем|купить)(?: |$)/u.test(part))return false
 return /(?:^| )(?:есть|имеется|продаю|продаем|продам|продадим|выращиваем|выращиваю|торгуем|торгую|предлагаю|предлагаем|занимаемся|занимаюсь|на продажу|в наличии|тонн[аы]?)(?: |$)/u.test(part)
}

// A negation must apply to the grain business itself. It may instead
// concern production, delivery, a price, a single crop or a particular lot.
const activity='(?:(?:продажей|реализацией|торговлей) (?:зерна|зерном|зерновых)|зерном|зерновыми|сельским хозяйством|сельхозпродукцией|агробизнесом)'
const denial=new RegExp('^(?:мы |у нас )?(?:вообще |совсем |никогда )?(?:'+activity+' (?:мы )?(?:вообще |совсем |никогда )?не (?:занимаемся|торгуем|занимались)|не (?:занимаемся|торгуем|занимались) '+activity+')$','u')
const neverSold=/^(?:(?:мы|я|зерно) ){0,2}(?:вообще |никогда )не (?:продавал[аи]?|продаем|продаю)(?: зерно)?$/u
const onlyBuy=/^(?:мы )?(?:зерно )?(?:мы )?только (?:закупаем|покупаем)(?: зерно)?$/u
const unrelated=/(?:^| )(?:не выращиваем и не продаем|не продаем и не выращиваем|никакого отношения (?:к зерну |к сельскому хозяйству )?не имеем|не имеем (?:никакого )?отношения к зерну)(?: |$)/u

export function classifyRecipient(text:string):Recipient{
 const s=words(text)
 if(!s)return 'unclear'
 if(employee.test(s)||referral.test(s))return 'redirect'
 if(busy.test(s))return 'unavailable'
 const parts=norm(text).split(/(?<=[.!?;])\s+|[,;]+| (?:но|зато|а) /u)
  .filter(p=>!p.includes('?')).map(words).filter(Boolean)
 if(parts.some(p=>offers(p)&&!noStock.test(p)))return 'seller'
 if(noStock.test(s)||temporary.test(s)&&/не прода|не занима|нет|будет/u.test(s))return 'unavailable'
 if(uncertain.test(s)||corrected.test(s)||!parts.length)return 'unclear'
 const statements=text.includes('?')?norm(text).split(/(?<=[.!?;])\s+/u)
  .filter(p=>!p.includes('?')).flatMap(p=>p.split(/[,;]+/u)).map(words):parts
 if(!anotherNumber.test(s)&&statements.some(p=>wrongNumber.test(p)))return 'wrong'
 if(!text.includes('?')&&privateLine.test(s)&&noFarm.test(s))return 'wrong'
 if(temporary.test(s)||hasCrop(s))return 'unclear'
 const activityAfterDenial=s.replace(echoedSubject,'')
 if(activityAfterDenial!==s&&!text.trimEnd().endsWith('?')&&
   (repairBusiness.test(activityAfterDenial)||business(activityAfterDenial)))return 'wrong'
 // ASR may omit all sentence boundaries. Accept a closing denial after
 // an organisational preface, but never infer it from hearsay or a question.
 const negative=statements.some(part=>denial.test(part.replace(/^(?:(?:нет|да|ну|вообще|здравствуйте) )+/u,''))||
   /^(?:(?:да|нет|ну|это|у нас|мы|только|хозяйство|фермеры|овощи|фрукты|цветы) )+(?:зерном|зерновыми|агробизнесом|сельским хозяйством) (?:мы )?(?:вообще )?не занимаемся$/u.test(part)||grain.test(part)&&
   (neverSold.test(part)||onlyBuy.test(part)||unrelated.test(part)))
 if(negative)return 'wrong'
 // A business can explicitly deny having a farm and name its line of
 // work in one breath. A different role at a farm does not qualify.
 const notFarm=/^(?:(?:нет|ну|здесь|тут) )*(?:у нас нет (?:своего )?(?:хозяйства|фермы)|мы не (?:хозяйство|фермеры)|это не (?:хозяйство|ферма))(?: |$)/u
 const otherTrade=/(?:^| )мы (?:вообще |только )?(?:занимаемся|торгуем|производим|продаем) (?!не |тоже |еще |и )\p{L}{3,}(?: |$)/u
 if(!grain.test(s)&&!text.includes('?')&&!/сельхоз|урожай|аграр|продукци|растениевод|продажами|земледел|перепродаж|посредничеств|экспорт|оптом|закупк|фермерств/u.test(s)
   &&notFarm.test(s)&&otherTrade.test(s))return 'wrong'
 if(!grain.test(s)&&statements.some(p=>business(p)||trade.test(p)||exclusive.test(p)||differentBusiness.test(p)))return 'wrong'
 // A general introduction is not evidence of grain sales. Even a role
 // confirmation is subordinate to an explicit denial in the same reply.
 if(parts.some(p=>sellerRole.test(p)))return 'seller'
 return 'unclear'
}

// A caller who disclaims personal responsibility for sales may still be
// able to transfer a live call. That statement alone does not contradict
// a previous explicit denial about the business. Keep real referrals,
// employee identities, offers and corrections as reasons to reopen it.
const personalDenial=/(?:^| )я (?:(?:этим|зерном|продажами) не занимаюсь|не занимаюсь(?: этим| зерном| продажами| (?:продажей|реализацией|торговлей) (?:урожая|зерна|зерном|зерновых))?|не отвечаю за продажи)$/u
function redirectEvidence(s:string){
 const rest=s.replace(personalDenial,'').trim()
 return rest===s||employee.test(rest)||referral.test(rest)||hasCrop(rest)||grain.test(rest)||sellerRole.test(rest)
}

// Look only at the supplier's own words. A later correction invalidates
// the diagnosis, even when a model points to an earlier, exact quotation.
export function wrongRecipient(lines:readonly Line[]){
 let proof:Line|undefined
 let question=''
 for(const line of lines){
  if(line.source==='local')continue
  const s=words(line.text)
  if(line.speaker==='assistant'){question=s;continue}
  const kind=classifyRecipient(line.text)
  // Resolve "этим" only directly after an organisation-wide question.
  const generalDenial=!line.text.includes('?')&&/^(?:нет )?мы (?:вообще )?(?:этим )?(?:вообще )?не занимаемся$/u.test(s)
  const directBusinessQuestion=question.endsWith(words(businessQuestion))
  if(kind==='wrong'||generalDenial&&grain.test(question)&&!hasCrop(question)&&
    (directBusinessQuestion||/(?:хозяйств|предприяти|компани|организаци)/u.test(question)&&
    /(?:продажей зерна|прода(?:ют|ете|ет) зерно|занима\p{L}* (?:зерном|зерновыми))$/u.test(question))){
   proof=line
  }else if(kind==='seller'||kind==='redirect'&&(line.text.includes('?')||redirectEvidence(s))||
    corrected.test(s)||/^(?:ой |нет )?(?:на самом деле|поправка|я не так|все таки|вы все правильно)/u.test(s)){
   proof=undefined
  }
  question=''
 }
 return proof
}
