import { overlaps } from './turn-audio.ts'
import { taxSignal } from './tax.ts'
import type { Fact, Call, ListeningSegment, Result } from '../shared.ts'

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

// In a price denominator the word «одну» specifies the unit, not a second
// quantity. Preserve the original wording everywhere we quote the caller.
export const rateUnits = (s:string) => s.replace(/(?<!\p{L})за\s+(?:одну|1)\s+(?=(?:тонну|т)(?!\p{L}))/giu, 'за ')

export function tradeNumbers(text:string):TradeNumber[] {
  const {words,shortened}=numericTokens(rateUnits(text))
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

export type ReadingDifference={label:string,field:'quality'|'price'|'volume'|'vat',ms:number,live:string,local:ListeningSegment}
const qualityTerm=/(?:протеин|влажност|клейковин|сорност|масличност|белок|белка|натур[аыуе](?!\p{L}))/u

const qualityKey = (text: string) => {
  const name = norm(text).match(qualityTerm)?.[0]
  return name === 'белок' || name === 'белка' ? 'протеин' : name
}

// Two representations of the very same phrase. Never reconcile a late
// correction, an abbreviated scale, a changed unit or a lost negation.
export function sameReading(a: string, b: string) {
  const normalize = (s: string) => numericText(s).replace(/[.! ]+$/u, '').trim()
  const numbers = tradeNumbers(a)
  return numbers.length > 0 && !numbers.some(n => n.shorthand || n.superseded || n.unit === 'incompatible') &&
    normalize(a) === normalize(b) && JSON.stringify(numbers) === JSON.stringify(tradeNumbers(b))
}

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
  const extra=call.transcriptState?.gigaPass?.filter(g=>call.transcript.some(l=>
    l.speaker==='user'&&!l.source&&l.ms===g.ms))??[]
  const second=[...call.transcriptState?.secondPass??[],...call.transcriptState?.focusedPass??[],...extra].filter(s=>s.text)
  if(!second?.length)return []
  const reviewed=call.transcriptState?.gaps.filter(g=>g.speaker==='user'&&g.reviewed)??[]
  const ends=new Map<number,number>()
  const spans=call.metrics.transcriptSpans
  if(Array.isArray(spans))for(const span of spans){
    if(span?.speaker==='user'&&Number.isFinite(span.ms)&&Number.isFinite(span.endMs)&&span.endMs>span.ms)
      ends.set(span.ms,Math.max(ends.get(span.ms)??0,span.endMs))
  }
  const live=call.transcript.filter(l=>l.speaker==='user'&&!l.source)
    .map(l=>({...l,end:ends.get(l.ms),numbers:tradeNumbers(l.text),term:qualityKey(l.text)}))
  const differences:ReadingDifference[]=[]
  const last=new Map<string,number>()
  for(const local of second){
    // A reviewed gap, including one explicitly marked as background, must
    // not reintroduce a machine draft as evidence against an adjacent turn.
    if(reviewed.some(g=>g.ms<=local.ms&&g.endMs>=local.endMs))continue
    const distance=(l:typeof live[number])=>l.end==null?Math.abs(l.ms-local.ms):
      Math.max(0,l.ms-local.endMs,local.ms-l.end)
    const focused=call.transcriptState?.focusedPass?.includes(local)||extra.some(g=>g===local)
    // An utterance ending before a seller starts cannot veto that seller's
    // next number. On legacy recordings a start time is only a lower bound.
    const nearby=live.filter(l=>focused?l.ms===local.ms:
      l.end==null?l.ms<local.endMs&&l.ms>=local.ms-7500:overlaps({ms:l.ms,endMs:l.end},local))
      .sort((a,b)=>distance(a)-distance(b)||Math.abs(a.ms-local.ms)-Math.abs(b.ms-local.ms))
    if(nearby.length===1&&nearby[0].end!=null){
      const l=nearby[0]
      const prev=call.transcript.findLast(x=>x.ms<l.ms&&x.source!=='local')
      const asked=prev?.speaker==='assistant'&&/ндс/iu.test(prev.text)
      const initial=taxSignal(l.text,asked), replay=taxSignal(local.text,asked)
      if(initial!=null&&replay!=null&&initial!==replay&&!differences.some(d=>d.field==='vat'&&d.ms===l.ms))
        differences.push({label:'Включение НДС',field:'vat',ms:l.ms,live:l.text,local})
    }
    const term=qualityKey(local.text)
    const secondary=tradeNumbers(local.text)
    // A clipped unit can signal a conflicting quantity. It must not be
    // sufficient to establish tonnes or to change the recorded amount.
    if(focused&&nearby.length===1&&secondary.length===1&&secondary[0].role==='other'&&
       /(?:^|\s)тон(?!\p{L})/u.test(norm(local.text))){
      const l=nearby[0]
      if(l.numbers.length===1&&l.numbers[0].unit==='t'&&l.numbers[0].value!==secondary[0].value)
        differences.push({label:'Объём',field:'volume',ms:l.ms,live:l.text,local})
    }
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
          if(!differences.some(d=>d.field==='price'&&d.ms===l.ms&&sameReading(d.local.text,local.text)))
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
  return differences.filter((d,i)=>!differences.slice(0,i).some(other=>
    d.ms===other.ms&&d.label===other.label&&sameReading(d.local.text,other.local.text)))
}

// Keep the earlier discrepancy visible. Only a later, separately quoted
// seller answer can supersede it. Never reuse this as call permission.
export function reconciliation(call: Pick<Call, 'transcript'|'transcriptState'|'analysis'|'metrics'>, result?: Result | null) {
  const resolved: (ReadingDifference & { replacement: Fact })[] = []
  const pending: ReadingDifference[] = []
  for (const diff of compareReadings(call)) {
    const matches = result?.items.flatMap(item => Object.values(item.fields)).filter(f => {
      if (!f.audio || f.audio.supersedesMs !== diff.ms || f.ms == null || f.ms <= diff.ms ||
          !f.quote || f.value == null || f.audio.ms !== f.ms) return false
      if (diff.field === 'price' ? typeof f.value !== 'number' : diff.field !== 'vat' || typeof f.value !== 'string') return false
      const state = call.transcriptState
      const rows = f.audio.method === 'giga' ? state?.gigaPass : f.audio.method === 'context' ? state?.secondPass : state?.focusedPass
      return rows?.some(r => r.ms === f.ms && r.endMs === f.audio?.endMs && r.text.trim()) &&
        call.transcript.some(l => l.speaker === 'user' && l.ms === f.ms && !l.source && l.text.includes(f.quote!))
    })
    if (matches?.length === 1) resolved.push({ ...diff, replacement: matches[0] })
    else pending.push(diff)
  }
  return { pending, resolved }
}
