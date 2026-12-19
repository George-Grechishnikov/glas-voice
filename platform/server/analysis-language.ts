/// <reference lib="esnext.temporal" />
import type { Config, Fact, Call, ListeningSegment } from '../shared.ts'

export const norm = (text: string) => text.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim()

// Exact transcript spans only. A shorter number, a word suffix or part of a
// decimal must never be treated as an independently spoken fact.
export function quoteSource<T extends {text:string,ms:number}>(lines:readonly T[],fact:Pick<Fact,'quote'|'ms'>) {
  const quote=fact.quote?.trim()
  if (!quote) return
  let match:T|undefined
  for (const line of lines) {
    if (fact.ms!=null && line.ms!==fact.ms) continue
    for (let at=line.text.indexOf(quote);at!==-1;at=line.text.indexOf(quote,at+1)) {
      const end=at+quote.length
      if (/[\p{L}\p{N}]/u.test(line.text[at-1]??'') && /^[\p{L}\p{N}]/u.test(quote) ||
          /[\p{L}\p{N}]/u.test(line.text[end]??'') && /[\p{L}\p{N}]$/u.test(quote)) continue
      if (/^\d/u.test(quote) && /\d[.,:]$/u.test(line.text.slice(Math.max(0,at-2),at)) ||
          /\d$/u.test(quote) && /^[.,:]\d/u.test(line.text.slice(end,end+2))) continue
      if (/^\d{3}(?!\d)/u.test(quote) && /\d\s$/u.test(line.text.slice(Math.max(0,at-2),at)) ||
          /\d$/u.test(quote) && /^\s\d{3}(?!\d)/u.test(line.text.slice(end,end+5))) continue
      if (match) return
      match=line
    }
  }
  return match && {line:match,quote}
}

const values = new Map<string, number>()
for (const [words, step] of [
  ['ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать', 1],
  ['_ _ двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто', 10],
  ['_ сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот', 100],
  ['нуля одного двух трех четырех пяти шести семи восьми девяти десяти одиннадцати двенадцати тринадцати четырнадцати пятнадцати шестнадцати семнадцати восемнадцати девятнадцати', 1],
  ['_ _ двадцати тридцати сорока пятидесяти шестидесяти семидесяти восьмидесяти девяноста', 10],
  ['_ ста двухсот трехсот четырехсот пятисот шестисот семисот восьмисот девятисот', 100],
] as const) words.split(' ').forEach((word, i) => { if (word !== '_') values.set(word, i * step) })
for (const word of ['одна', 'одну', 'одно', 'одной']) values.set(word, 1)
values.set('две', 2)
// Nominative whole tonnes only. Reuse the parser's canonical spellings
// and verify they parse back to the exact input before speaking them.
const canonical=new Map<number,string>()
for(const [word,n] of values)if(!canonical.has(n))canonical.set(n,word)
export function spokenTonnes(digits:string){
  if(!/^[1-9]\d{0,2}$/u.test(digits))return digits
  const n=Number(digits),tail=n%100,unit=tail%10
  const parts=[n-tail,tail<20?tail:tail-unit,tail<20?0:unit]
  const words=parts.filter(Boolean).map(p=>p===1?'одна':p===2?'две':canonical.get(p)).join(' ')
  return numericText(words)===digits?words:digits
}
for (const word of ['полторы', 'полтора', 'полутора']) values.set(word, 1.5)

const halfUnits = new Map([
  ['полрубля','рубля'],['полтонны','тонны'],['полкило','кило'],['полпроцента','процента']
])
const decimalPart = (token:string) => /^\d{1,2}$/u.test(token) ? Number(token) : values.get(token)
function fraction(tokens:string[],index:number) {
  if(tokens[index]==='с' && tokens[index+1]==='половиной')return {value:0.5,end:index+1}
  if(!/^цел(?:ых|ая|ую|ой)$/u.test(tokens[index]))return
  let at=index+1
  let part=decimalPart(tokens[at++])
  if(part===undefined || !Number.isInteger(part) || part<0)return
  const ones=decimalPart(tokens[at])
  if(part>=20 && part%10===0 && ones!=null && Number.isInteger(ones) && ones>0 && ones<10){
    part+=ones
    at++
  }
  const scale=/^десят(?:ых|ая|ую)$/u.test(tokens[at])?10:/^сот(?:ых|ая|ую)$/u.test(tokens[at])?100:0
  if(part<scale)return {value:part/scale,end:at}
}

// Keep decimal fractions as a single number and leave their units separate.
// Shorthand like «четырнадцать шестьсот» is a candidate for a readback only.
function numericTokens(text: string) {
  const raw = norm(text).match(/[-−]?(?:\d{1,3}(?: \d{3})+(?!\d)|\d+)(?:[.,]\d+)?|\p{L}+|[^\s]/gu) ?? []
  const tokens=raw.flatMap(t=>halfUnits.has(t)?['0.5',halfUnits.get(t)!]:[t])
  const out: string[] = []
  const shortened = new Set<number>()
  let group = 0, sum = 0, next = Infinity, scale = Infinity, open = false, explicit = false
  let shorthand=false
  function flush() {
    if(shorthand)shortened.add(out.length)
    if (open) out.push(String(group + sum))
    group = sum = 0
    next = scale = Infinity
    open = explicit = shorthand = false
  }
  for (let i=0;i<tokens.length;i++) {
    const token=tokens[i]
    if(explicit && Number.isInteger(group)){
      const frac=fraction(tokens,i)
      if(frac){
        group+=group<0?-frac.value:frac.value
        next=0
        i=frac.end
        continue
      }
    }
    const factor = /^(тыс|тысяч[аиуе]?)$/u.test(token) ? 1000 : /^(млн|миллион(а|ов)?)$/u.test(token) ? 1e6 : 0
    const literal = /^[-−]?\d/u.test(token)
    const v = literal ? Number(token.replaceAll(' ', '').replace(',', '.').replace('−', '-')) : values.get(token)
    if (factor) {
      if (factor >= scale) flush()
      sum += (explicit ? group : 1) * factor
      scale = factor
      next = factor
      group = 0
      explicit = false
      open = true
      if((token==='тыс'||token==='млн') && tokens[i+1]==='.' && tokens[i+2])i++
    } else if (v !== undefined) {
      // Spoken tens followed by hundreds cannot be a standard additive
      // numeral. Never promote «по пятнадцать» to thousands on its own.
      if(!literal && !sum && Number.isInteger(group) && group>=10 && group<100 && v>=100 && v<1000){
        sum=group*1000
        scale=next=1000
        group=0
        shorthand=true
      }
      if (v >= next || (literal && group !== 0)) flush()
      group += v
      explicit = true
      next = literal ? 0 : v >= 100 ? 100 : v >= 20 ? 10 : 0
      open = true
    } else {
      flush()
      out.push(token)
    }
  }
  flush()
  return {words:out,shortened}
}
export function numericText(text:string):string {return numericTokens(text).words.join(' ')}

// Lexical hints, never confirmed facts. Units must be adjacent to their own
// number. A rate is not a VAT inclusion flag, and a price denominator is
// not the amount of grain. An unrecognised currency is deliberately unsafe.
type Measure = 'price' | 'volume' | 'percent' | 'other'
export type TradeNumber = {
  // value is always in the *spoken* unit, not a normalized price per tonne.
  value:number, role:Measure, unit:'RUB/t'|'RUB/kg'|'t'|'%'|'missing'|'incompatible', superseded:boolean,
  currency?:'RUB', basis?:'t'|'kg', shorthand?:'thousands'
}
const rouble=/^(?:₽|р|руб|рубл(?:ь|я|ей|ях|ями|ю|и))$/u
const currency=/^(?:\$|€|₸|доллар\p{L}*|евро|лей|лея|леев|тенге|грив\p{L}*|юан\p{L}*|usd|eur|mdl|ron)$/u
const tonne=/^(?:т|тонн(?:[аыуе]|ами|ах)?)$/u
const kilo=/^(?:кг|кило|килограмм(?:[аыуе]|ов|ами|ах)?)$/u
const otherMass=/^(?:центнер\p{L}*|ц|грамм\p{L}*|пуд\p{L}*)$/u
const per=/^(?:за|на|\/)$/u
const percent=/^(?:%|процент(?:[аыуе]|ов|ами|ах)?)$/u
const revision=/(?:^| )(?:нет|вернее|точнее|забыл\p{L}*|ошиб\p{L}*|исправ\p{L}*|поправ\p{L}*|перепутал\p{L}*|вместо|на самом деле|не так)(?= |$)/u
const isMass=(s:string)=>tonne.test(s)||kilo.test(s)||otherMass.test(s)
const money=(s:string)=>rouble.test(s)||currency.test(s)

export function tradeNumbers(text:string):TradeNumber[] {
  const {words,shortened}=numericTokens(text)
  const out:TradeNumber[]=[]
  let last=-1, usedThrough=-1
  for(let i=0;i<words.length;i++){
    if(!/^-?\d/u.test(words[i]))continue
    const value=Number(words[i])
    if(!Number.isFinite(value))continue
    let role:Measure='other',unit:TradeNumber['unit']='missing'
    const first=words[i+1]??''
    const before=words[i-1]??''
    // Keep an unrecognised currency in front of a price denominator unsafe.
    // Otherwise an unsupported unit could be legitimised by a later readback.
    const unknownCurrency=!money(first)&&!isMass(first)&&!percent.test(first)&&/^\p{L}+$/u.test(first)
      &&per.test(words[i+2])&&isMass(words[i+3])
    const delimiter=money(first)||unknownCurrency?i+2+Number(words[i+2]==='.'||words[i+2]===','):i+1
    const suffix=per.test(words[delimiter])?words[delimiter+1]??'':''
    // A unit already used by the preceding number cannot be used twice.
    const prefix=i-1>usedThrough && per.test(words[i-2]) && isMass(before)?before:''
    const rate=suffix||prefix
    const basis=tonne.test(rate)?'t':kilo.test(rate)?'kg':undefined
    const precedingUnit=i-1>usedThrough && !prefix ? before : ''
    const cash=money(first)?first:money(precedingUnit)?precedingUnit:''
    const mass=isMass(first)?first:isMass(precedingUnit)?precedingUnit:''
    if(percent.test(first)||percent.test(precedingUnit)){
      role='percent';unit='%'
    }else if(cash||isMass(rate)){
      role='price'
      if(unknownCurrency||currency.test(cash)||rate&&!basis||mass||prefix&&suffix)unit='incompatible'
      else if(rouble.test(cash)&&basis)unit=basis==='t'?'RUB/t':'RUB/kg'
    }else if(mass){
      role='volume';unit=tonne.test(mass)?'t':'incompatible'
    }else if(/^(?:объем|вес|масса)$/u.test(before))role='volume'
    else if(shortened.has(i)||/^(?:цена|цене|цены|цену|стоимость|по)$/u.test(before)
      ||first==='с'&&/^(?:места|доставкой)$/u.test(words[i+2]))role='price'

    // Amend only the immediately preceding matching number. Never erase
    // another lot's price or silently inherit a currency from a correction.
    const prior=out.at(-1)
    if(prior){
      const between=words.slice(last+1,i).join(' ')
      if(revision.test(between)||words[last-1]==='не'&&/(?:^| )а(?= |$)/u.test(between)){
        if(role==='other'&&prior.role!=='other'&&/^(?:[.,!?— ]|а |нет|вернее|точнее)+$/u.test(between))role=prior.role
        if(role!=='other'&&prior.role===role)prior.superseded=true
      }
    }
    last=i
    usedThrough=suffix&&isMass(suffix)?delimiter+1:i+Number(isMass(first)||money(first)||percent.test(first))
    const n:TradeNumber={value,role,unit,superseded:false}
    if(role==='price'){
      if(basis)n.basis=basis
      if(rouble.test(cash))n.currency='RUB'
    }
    if(shortened.has(i))n.shorthand='thousands'
    out.push(n)
  }
  return out
}

type ReadingDifference={label:string,field:'quality'|'price'|'volume',ms:number,live:string,local:ListeningSegment}
const qualityTerm=/(?:протеин|влажност|клейковин|сорност|масличност|белок|белка|натур[аыуе](?!\p{L}))/u

// Local ASR often drops the pause before the next «за <товар> <сумма>».
// Only disregard a punctuation artefact if the same next item occurs in
// both transcripts, in the same list of rouble amounts. Never infer units.
function missingPriceBoundary(text:string,live:string,n:TradeNumber,x:TradeNumber){
  if(n.unit!=='incompatible'||x.unit!=='missing'||n.basis||x.basis||
     n.currency!=='RUB'||x.currency!=='RUB'||n.value!==x.value)return false
  const rates=(s:string)=>tradeNumbers(s).filter(a=>a.role==='price'&&!a.superseded)
  const a=rates(text),b=rates(live)
  if(a.length<2||a.length!==b.length||!a.every((v,i)=>v.value===b[i].value&&v.currency==='RUB'&&b[i].currency==='RUB'))return false
  const boundary=/(\d+) (?:рублей|рубля|рубль|руб|₽) за (\p{L}+) (\d+) (?:рублей|рубля|рубль|руб|₽)/gu
  for(const [,value,word,next] of numericText(text).matchAll(boundary)){
    if(Number(value)===x.value&&numericText(live).includes('за '+word+' '+next+' '))return true
  }
  return false
}

// Two recognizers split a long utterance at different points. Only match
// nearby caller speech with a numeric anchor. Never merge drafts into proof.
export function compareReadings(call:Pick<Call,'transcript'|'transcriptState'|'analysis'|'metrics'>):ReadingDifference[]{
  const second=[...call.transcriptState?.secondPass??[],...call.transcriptState?.focusedPass??[]].filter(s=>s.text)
  if(!second?.length)return []
  const reviewed=call.transcriptState?.gaps.filter(g=>g.speaker==='user'&&g.reviewed)??[]
  const ends=new Map<number,number>()
  const spans=call.metrics.transcriptSpans
  if(Array.isArray(spans))for(const span of spans){
    if(span?.speaker==='user'&&Number.isFinite(span.ms)&&Number.isFinite(span.endMs)&&span.endMs>span.ms)
      ends.set(span.ms,Math.max(ends.get(span.ms)??0,span.endMs))
  }
  const live=call.transcript.filter(l=>l.speaker==='user'&&!l.source)
    .map(l=>({...l,end:ends.get(l.ms),numbers:tradeNumbers(l.text),term:norm(l.text).match(qualityTerm)?.[0]}))
  const differences:ReadingDifference[]=[]
  const last=new Map<string,number>()
  for(const local of second){
    // A reviewed gap, including one explicitly marked as background, must
    // not reintroduce a machine draft as evidence against an adjacent turn.
    if(reviewed.some(g=>g.ms<=local.ms&&g.endMs>=local.endMs))continue
    const distance=(l:typeof live[number])=>l.end==null?Math.abs(l.ms-local.ms):
      Math.max(0,l.ms-local.endMs,local.ms-l.end)
    const focused=call.transcriptState?.focusedPass?.includes(local)
    const nearby=live.filter(l=>focused?l.ms===local.ms:l.end==null?l.ms<=local.endMs+500&&l.ms>=local.ms-7500:distance(l)<=350)
      .sort((a,b)=>distance(a)-distance(b)||Math.abs(a.ms-local.ms)-Math.abs(b.ms-local.ms))
    const term=norm(local.text).match(qualityTerm)?.[0]
    const secondary=tradeNumbers(local.text)
    // A bare amount is meaningful only in a price exchange and only when
    // both engines cover the same utterance. Do not compare dates or lot counts.
    const single=(ns:TradeNumber[])=>ns.length===1&&ns[0].role==='other'&&
      !ns[0].superseded&&Number.isInteger(ns[0].value)&&ns[0].value>=1000
    if(!term&&single(secondary)){
      const aligned=nearby.filter(l=>l.end!=null&&l.ms<local.endMs&&l.end>local.ms)
      const l=aligned[0]
      if(aligned.length===1&&single(l.numbers)&&!l.term&&secondary[0].value!==l.numbers[0].value){
        const prev=call.transcript.findLast(x=>x.ms<l.ms&&x.source!=='local')
        if(prev?.speaker==='assistant'&&/за тонну|рубл|цена|сумма/u.test(norm(prev.text)))
          differences.push({label:'Цена',field:'price',ms:l.ms,live:l.text,local})
      }
    }
    for(const n of secondary){
      const quality=term&&(n.role==='other'||n.role==='percent')
      if(!quality&&n.role!=='price'&&n.role!=='volume')continue
      const sameRole=(x:TradeNumber)=>quality?x.role==='other'||x.role==='percent':x.role===n.role
      const candidates=nearby.flatMap(l=>l.numbers.filter(sameRole).map(x=>({l,x})))
      const match=candidates.find(({l,x})=>n.value===x.value&&(!quality||l.term===term))
        ??candidates.find(({x})=>n.value===x.value)
        ??(candidates.length===1&&distance(candidates[0].l)<1500?candidates[0]:undefined)
      if(!match)continue
      const {l,x}=match
      const label=quality?(term!==l.term||n.value!==x.value?'Показатель качества':'')
        :n.value!==x.value?(n.role==='price'?'Цена':'Объём')
        :n.unit!==x.unit||n.basis!==x.basis||n.currency!==x.currency?(n.role==='price'?'Валюта и единица цены':'Единица объёма'):''
      if(!label||n.role==='price'&&missingPriceBoundary(local.text,l.text,n,x))continue
      const key=[label,term,n.value,l.ms].join('/')
      if(local.ms-(last.get(key)??-Infinity)<2500)continue
      last.set(key,local.ms)
      const excerpt=call.analysis?.mentions.find(m=>m.ms===l.ms&&m.field===n.role&&l.text.includes(m.quote)
        &&tradeNumbers(m.quote).some(v=>v.role===x.role&&v.value===x.value))
      differences.push({label,field:quality?'quality':n.role==='price'?'price':'volume',ms:l.ms,live:excerpt?.quote??l.text,local})
    }
  }
  return differences
}

const months = ['январ','феврал','март','апрел','ма','июн','июл','август','сентябр','октябр','ноябр','декабр']
const weekdays = ['понедельник','вторник','сред','четверг','пятниц','суббот','воскресень']
const daySuffixes = '(?:а|у|е|ы)?'
const word = (s: string) => new RegExp('(?:^| )' + s + '(?= |$)', 'u')
const clock = (s: string) => Temporal.PlainTime.from(s)

export type Appointment = { utc: string, date: string, explicitDay: boolean, explicitTime: boolean, evening: boolean, monthOnly: boolean }

// Relative requests are anchored to the call, never to the worker's local clock.
// A month-only request schedules the first opening of that month, not an asserted sale date.
export function appointment(text: string, started: string, phone: Config['phone'], allowHistoricalField=false): Appointment | null {
  try {
    const anchor = Temporal.Instant.from(started).toZonedDateTimeISO(phone.timezone)
    const today = anchor.toPlainDate()
    const original = norm(text)
    if (/(?:не раньше|не позже|не вечером|может быть|примерно|приблизительно|около |между |через некоторое| или | либо |плюс.минус)/u.test(original)) return null
    if ((original.match(/\d{1,2}:\d{2}/gu) ?? []).length > 1 || /\d\s*[-–—]\s*\d/u.test(original.replace(/\d{4}-\d{2}-\d{2}/gu,''))) return null
    const dateDigits = original.match(/(?:^|\D)(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?(?!\d)/u)
    const iso = original.match(/(?:^|\D)(\d{4}-\d{2}-\d{2})(?!\d)/u)
    const clean = numericText(original.replace(dateDigits?.[0] ?? '', ' ').replace(iso?.[0] ?? '', ' '))
    const evening = /вечер/u.test(clean)
    const dayOfWeek = weekdays.findIndex(day => word(day + daySuffixes).test(clean)) + 1
    const month = months.findIndex((m, i) => word(m + (i === 4 ? '(?:й|я|е)' : '(?:ь|я|а|е)?')).test(clean)) + 1
    const intervals=[...clean.matchAll(/(?:^| )через (?:(\d+) )?(день|дня|дней|недел[июья]|месяц(?:а|ев)?)(?= |$)/gu)]
    if(intervals.length>1)return null
    const after=intervals[0]
    if(after && ((!after[1]&&!/^(?:день|неделю|месяц)$/u.test(after[2])) ||
        /(?:половин|четверт|с лишним| и \d+ |через \d+ (?:минут|час))/u.test(clean)))return null
    const relative = ['сегодня', 'завтра', 'послезавтра'].findIndex(d => word(d).test(clean))
    let date = today
    let day = false, monthOnly = false
    if ([dateDigits,iso,month,after,dayOfWeek,relative >= 0].filter(Boolean).length > 1) return null
    if (iso) {
      date = Temporal.PlainDate.from(iso[1])
      day = true
    } else if (dateDigits || month) {
      const explicit = month ? clean.match(new RegExp('(?:^| )(\\d{1,2}) ' + months[month-1], 'u')) : null
      const d = Number(dateDigits?.[1] ?? explicit?.[1] ?? 1)
      const year = dateDigits?.[3] ?? clean.match(/(?:^| )(20\d\d)(?: |$)/u)?.[1]
      const m = Number(dateDigits?.[2] ?? month)
      if (!dateDigits && !explicit && /начале|конце|середине|числ|\p{L}ого |\p{L}его /u.test(clean)) return null
      day = !!(dateDigits || explicit)
      monthOnly = !day
      if (monthOnly && m === today.month && (!year || Number(year) === today.year)) return null
      date = Temporal.PlainDate.from({year: Number(year || today.year), month:m, day:d}, {overflow:'reject'})
      if (!year && Temporal.PlainDate.compare(date,today) < 0) date = date.add({years:1}, {overflow:'reject'})
    } else if (after) {
      const count=Number(after[1]??1)
      if(!Number.isSafeInteger(count)||count<=0)return null
      day = true
      // Use a calendar month in the campaign's timezone, not 30 × 24 hours.
      // With no spoken hour, the opening time remains a scheduling default
      // and the caller receives explicitTime=false.
      date = after[2].startsWith('месяц') ? date.add({months:count}) :
        date.add({days:count * (after[2].startsWith('недел') ? 7 : 1)})
    } else if (dayOfWeek) {
      day = true
      date = date.add({ days: (dayOfWeek - today.dayOfWeek + 7) % 7 || 7 })
    } else if (relative >= 0) {
      date = date.add({days: relative})
      day = true
    }
    const interval = clean.match(/через (\d+) (минут[уы]?|час(?:а|ов)?)(?= |$)/u)
    if (interval && !day && !monthOnly && !evening) {
      const n = Number(interval[1])
      if (n < 1 || n > 1440) return null
      const target = anchor.add({minutes: interval[2].startsWith('час') ? 60*n : n})
      return {utc:target.toInstant().toString({smallestUnit:'millisecond'}), date:target.toPlainDate().toString(),
        explicitDay:true, explicitTime:true, evening:false, monthOnly:false}
    }
    const digits = original.match(/(?:^|\D)(\d{1,2}):(\d{2})(?!\d)/u)
    const withoutDay = month ? clean.replace(new RegExp('(?:^| )\\\\d{1,2} '+months[month-1]+'[^ ]*','u'),' ') : clean
    const spoken = withoutDay.match(/(?:^| )(?:в|во|к|на|вечером в) (\d{1,2})(?: час(?:а|ов)?)?(?: (\d{1,2})(?!\d))?(?= |$)/u)
    const match = digits ?? spoken
    if (!match && !day && !monthOnly && !evening) return null
    if (!match && (/(утр|днем|обед|полдень|ноч|после |до |половин|четверт)/u.test(clean) || /\d/u.test(clean) && !month && !after)) return null
    if (match && /после |до |половин|без четверт|без \d/u.test(clean)) return null
    let time = clock(evening ? phone.evening : phone.start)
    if (match) {
      let hour = Number(match[1])
      if (hour < 12 && evening) hour += 12
      if (hour < 12 && /(?<!\p{L})(?:дня|днем|пополудни)(?!\p{L})/u.test(clean)) hour += 12
      time = Temporal.PlainTime.from({hour, minute:Number(match[2] ?? 0)}, {overflow:'reject'})
    }
    const target = date.toPlainDateTime(time).toZonedDateTime(phone.timezone, {disambiguation:'reject'})
    // Generic date fields can contain a date of a past event. Never infer a
    // past year, and never permit this exception for an actual callback.
    const explicitYear=!!(iso || dateDigits?.[3] || month && /(?:^| )20\d\d(?: |$)/u.test(clean))
    if (Temporal.ZonedDateTime.compare(target, anchor) <= 0 && !(allowHistoricalField && (explicitYear || relative===0))) return null
    return {utc:target.toInstant().toString({smallestUnit:'millisecond'}), date:date.toString(),
      explicitDay:day, explicitTime:!!match, evening, monthOnly}
  } catch { return null }
}
