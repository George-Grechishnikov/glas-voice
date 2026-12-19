// node scripts/compare-recognizers.ts [--offline]
// Reads one local replay. No outbound ASR, LLM, playback or dialing.
import assert from 'node:assert/strict'
import {readFileSync,renameSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
import {norm,numericText,tradeNumbers} from '../server/analysis-language.ts'
import {cropMentions} from '../server/conversation-patterns.ts'
import type {Call,ListeningSegment,State} from '../shared.ts'

const runtime=resolve(import.meta.dirname,'../.runtime')
const replayPath=resolve(runtime,'../../sip-lab/.runtime/gigaam-replay.json')
const historyPath=resolve(runtime,'recognizers-input.json')
const reportPath=resolve(runtime,'recognizers-comparison.md')
type Turn=ListeningSegment & {finalMs:number}
type Original=Turn & {source:'Whisper'|'SpeechKit',reviewed:boolean}
type Trial={id:string,started:string,durationMs:number,timeout:boolean,cloudFinals:number,cloudEmpty:number,
  managerReview:boolean,confirmed:number,turns:Original[],second:ListeningSegment[]}
type Hypothesis=Turn & {verdict:'allow'|'background'|'uncertain'}
type Replay={model:string,mode:string,futureContextMs:number,concurrency:number,
  calls:{id:string,durationMs:number,turns:Hypothesis[]}[]}

function save(path:string,text:string){
  const tmp=path+'.'+randomUUID()
  writeFileSync(tmp,text,{flag:'wx',mode:0o600})
  renameSync(tmp,path)
}

// Each end-of-utterance has exactly one initial span or an empty_transcript
// gap. Later audio_uncommitted flags are not ASR turns. Refuse an ambiguous
// mapping instead of linking a timed-out turn to the next cloud final.
export function extract(c:Call):Trial{
  const m=c.metrics
  const vector=(key:string)=>{
    const v=m[key]
    assert(Array.isArray(v)&&v.every(n=>Number.isSafeInteger(n)&&n>=0),'Нет метрики '+key)
    return v as number[]
  }
  const cloud=vector('speechkitFinalMs'),endpoints=vector('speechkitEndpointMs')
  const local=m.localSttTurns?vector('localSttTurns'):[]
  const delays=local.length?vector('localSttEndToFinalMs'):[]
  const {transcriptSpans,transcriptGaps}=m
  assert(Array.isArray(transcriptSpans)&&Array.isArray(transcriptGaps)&&!m.transcriptMissingTimestamps)
  const spans=[...transcriptSpans,...transcriptGaps.filter(g=>g.reason==='empty_transcript')]
    .filter(s=>s.speaker==='user').sort((a,b)=>a.ms-b.ms)
  const lines=c.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
  assert(spans.length===endpoints.length&&local.length===delays.length&&new Set(local).size===local.length)
  const turns=spans.map(({ms,endMs,reason},i):Original=>{
    const j=local.indexOf(i+1)
    const finalMs=j<0?cloud[i]:delays[j]
    const found=lines.filter(l=>l.ms===ms)
    const reviewed=found[0]?.source==='reviewed'||!!c.transcriptState?.gaps.some(g=>g.speaker==='user'&&g.ms===ms&&g.reviewed)
    assert(Number.isFinite(finalMs)&&endMs>ms&&(!i||ms>spans[i-1].ms))
    assert(found.length<=1&&(reviewed||!!found.length===!reason),'Неоднозначная привязка реплики')
    return {ms,endMs,text:found[0]?.text.trim()??'',reviewed,finalMs,source:j<0?'SpeechKit':'Whisper'}
  })
  assert(turns.filter(t=>t.source==='Whisper').length===local.length)
  assert(turns.filter(t=>t.source==='SpeechKit').length===cloud.length-Number(m.speechkitEmpty))
  if(!turns.some(t=>t.reviewed)&&!m.speakerRejected&&!m.speakerUncertain)
    assert(turns.filter(t=>t.source==='Whisper'&&!t.text).length===Number(m.localSttEmpty??0))
  const fields=c.result?[c.result.fields,...c.result.items.map(item=>item.fields)]:[]
  return {id:c.id,started:c.started,durationMs:c.durationMs,turns,cloudFinals:cloud.length,cloudEmpty:Number(m.speechkitEmpty),
    managerReview:c.result?.action==='manager_review',
    confirmed:fields.flatMap(f=>Object.values(f)).filter(f=>f.confirmedMs!=null).length,
    timeout:m.speechkitIssue==='stt_final_timeout',second:c.transcriptState?.secondPass??[]}
}

async function history(){
  const response=await fetch('http://127.0.0.1:4343/api/state',{method:'GET',redirect:'error',signal:AbortSignal.timeout(5000)})
  assert(response.ok,'Локальный журнал недоступен')
  const {calls}=await response.json() as State
  return calls.filter(c=>c.source==='platform'&&c.yandexOnly&&c.status==='answered'&&c.ended&&c.recording&&
      /^Yandex SpeechKit /i.test(String(c.metrics.inputTranscription))&&/^yandexgpt/i.test(String(c.metrics.dialogModel)))
    .sort((a,b)=>Date.parse(b.started)-Date.parse(a.started)).slice(0,3).map(extract)
}

// Replay uses the same detector, so require exact media-clock boundaries.
// Only the supplemental Whisper pass has its own independent segmentation.
export function pair<T extends ListeningSegment,U extends ListeningSegment>(left:T[],right:U[],supplemental=false){
  const overlaps=(a:T,b:U)=>supplemental
    ? 2*(Math.min(a.endMs,b.endMs)-Math.max(a.ms,b.ms))>=Math.max(a.endMs-a.ms,b.endMs-b.ms)
    : a.ms===b.ms&&a.endMs===b.endMs
  const pairs=left.map(a=>{
    const matches=right.filter(b=>overlaps(a,b))
    const b=matches.length===1&&left.filter(t=>overlaps(t,matches[0])).length===1?matches[0]:undefined
    return {a,b}
  })
  return {pairs,extra:right.filter(t=>!pairs.some(p=>p.b===t))}
}

// Lexical cues only. Keep money without a denominator separate. Never
// infer a tonne from "тон", "он" or the assistant's previous question.
export function terms(text:string){
  const t=norm(text),nums=tradeNumbers(t)
  const crops=cropMentions(t)
  const flax=t.match(/(?<!\p{L})(?:лен|льна|льном|льну)(?!\p{L})/u)
  if(flax)crops.push({id:-1,start:flax.index!,word:flax[0]})
  const place=Array.from(t.matchAll(/(?<!\p{L})(?:микрорайон|город|район|станица|село|деревня|поселок|хутор) +([а-я-]+)/gu),m=>m[1])
  const protein=/(?<!\p{L})(?:протеин[ауе]?|белок|белка)(?!\p{L})/u.test(t)
  const tax=t.match(/(?<!\p{L})(?:(?:с|без) )?ндс(?!\p{L})/gu)??[]
  return {
    'Культуры':crops.sort((a,b)=>a.start-b.start).map(c=>c.word),
    'Объём, т':nums.filter(n=>n.unit==='t').map(n=>n.value),
    'Цена, ₽/т или ₽/кг':nums.filter(n=>n.unit==='RUB/t'||n.unit==='RUB/kg').map(n=>n.value+' '+n.unit),
    'Рубли без единицы массы':nums.filter(n=>n.currency==='RUB'&&!n.basis).map(n=>n.value),
    'НДС':tax,
    'Проценты при упоминании белка':protein?nums.filter(n=>n.unit==='%').map(n=>n.value):[],
    'Место после указания типа':place,
    'Числа без единицы':nums.filter(n=>n.role==='other').map(n=>n.value),
  }
}

const clean=(s:string)=>numericText(s).replace(/[^\p{L}\p{N}%₽.,-]/gu,' ').replace(/(?<!\d)[.,]|[.,](?!\d)|-(?!\d)/gu,' ').replace(/\s+/gu,' ').trim()
const cell=(s='')=>s.replace(/[\r\n]/gu,' ').replace(/[\\|\[\]<>\x60*_]/gu,'\\$&')||'—'
const range=(t:ListeningSegment)=>[t.ms,t.endMs].map(n=>(n/1000).toFixed(3)).join('–')
const time=(c:Trial)=>new Date(c.started).toLocaleTimeString('ru-RU',{timeZone:'Europe/Moscow'})
const audio=(c:Trial)=>'audio/'+c.id+'.wav'
function stats(ms:number[]){
  ms.sort((a,b)=>a-b)
  const at=(p:number)=>ms[Math.ceil(ms.length*p)-1]
  return ms.length?ms.length+' | '+at(.5)+' | '+at(.9):'0 | — | —'
}

export function compare(trials:Trial[],replay:Replay){
  assert(trials.length===3&&new Set(trials.map(t=>t.id)).size===3,'Требуются три звонка')
  const calls=trials.map(c=>{
    const found=replay.calls.filter(r=>r.id===c.id)
    assert(found.length===1,'Нет однозначного повтора для одного из трёх звонков')
    const r=found[0]
    assert(/^[a-f0-9-]{36}$/i.test(c.id)&&Math.abs(c.durationMs-r.durationMs)<100,'Проверьте длительность WAV')
    assert(r.turns.length&&r.turns.every(t=>typeof t.text==='string'&&t.ms>=0&&t.endMs>t.ms&&
      ['allow','background','uncertain'].includes(t.verdict)&&Number.isFinite(t.finalMs)&&t.finalMs>=0))
    // See sip-lab/voice/transcript.ts. End the displayed interval at the
    // next pre-roll if it overlaps. This does not alter recognition latency.
    const accepted=r.turns.map((t,i)=>({...t,text:t.verdict==='allow'?t.text.trim():'',
      endMs:Math.min(t.endMs,r.turns[i+1]?.ms??Infinity)}))
    const rejected=r.turns.filter(t=>t.verdict!=='allow'&&t.text.trim())
    return {...c,replay:accepted,rejected,...pair(c.turns,accepted)}
  })
  const pairs=calls.flatMap(c=>c.pairs).filter(p=>!p.a.reviewed)
  const matched=pairs.filter(p=>p.b)
  const both=matched.filter(p=>p.a.text&&p.b?.text)
  const same=both.filter(p=>clean(p.a.text)===clean(p.b!.text)).length
  const live=calls.flatMap(c=>c.turns),gig=calls.flatMap(c=>c.replay)
  const count=(arr:Turn[])=>arr.filter(t=>t.text).length
  const cloud=live.filter(t=>!t.reviewed&&t.source==='SpeechKit')
  const local=live.filter(t=>!t.reviewed&&t.source==='Whisper')
  const summary={calls:calls.length,timeout:calls.filter(c=>c.timeout).length,reviewed:live.filter(t=>t.reviewed).length,
    cloudFinals:calls.reduce((sum,c)=>sum+c.cloudFinals,0),cloudEmpty:calls.reduce((sum,c)=>sum+c.cloudEmpty,0),
    filtered:calls.flatMap(c=>c.rejected).length,
    history:live.length,cloudText:count(cloud),localText:count(local),replay:gig.length,replayText:count(gig),
    matched:matched.length,both:both.length,same,onlyHistory:matched.filter(p=>p.a.text&&!p.b?.text).length,
    onlyReplay:matched.filter(p=>!p.a.text&&p.b?.text).length}
  const lines=[
    '# Сравнение распознавания речи собеседника',
    '',
    'Три последних завершённых звонка с ответом и записью по маршруту SpeechKit → YandexGPT. Повтор левого канала WAV с моделью '+cell(replay.model)+', режим '+cell(replay.mode)+', контекст справа '+replay.futureContextMs+' мс. Параллельных потоков при повторе — '+replay.concurrency+'.',
    '',
    'Из непустых реплик в журнале SpeechKit дал '+summary.cloudText+', резервный Whisper дал '+summary.localText+'. Из '+summary.cloudFinals+' финальных ответов SpeechKit пустых или отклонённых за неопределённость — '+summary.cloudEmpty+'. В '+summary.timeout+' из 3 звонков зафиксирован тайм-аут SpeechKit. Интервалов с ручной проверкой среди исходных сегментов — '+summary.reviewed+'.',
    '',
    'На проверку менеджеру направлено '+calls.filter(c=>c.managerReview).length+' из 3 разговоров. Полей с отметкой подтверждения в диалоге (confirmedMs) — '+calls.reduce((sum,c)=>sum+c.confirmed,0)+'.',
    '',
    '| Источник | Всего окон | С текстом |',
    '|---|---:|---:|',
    '| Журнал | '+live.length+' | '+count(live)+' |',
    '| GigaAM | '+gig.length+' | '+count(gig)+' |',
    '',
    'Сопоставлено '+summary.matched+' пар. В '+summary.both+' парах обе системы дали текст. В '+summary.onlyHistory+' парах текст есть только в журнале, в '+summary.onlyReplay+' — только у GigaAM. После нормализации регистра, ё, пунктуации и числительных совпало '+summary.same+' из '+summary.both+' непустых пар. Без независимой разметки нельзя оценить долю ошибок в словах (WER).',
    '',
    '## Где сверить условия по записи',
    '',
    'В таблице приведены пары, в которых хотя бы одна версия содержит число, культуру, название места или НДС и набор выделенных признаков различается. Время звонка указано по Москве, интервал — в секундах от начала WAV. Второй проход Whisper по исходному звуку также остаётся гипотезой.',
    '',
    '| Звонок · секунды | Журнал | GigaAM | Второй проход Whisper |',
    '|---|---|---|---|'
  ]
  for(const c of calls){
    const second=pair(c.turns,c.second,true).pairs
    for(const [i,{a,b}] of c.pairs.entries()){
      if(!b||a.reviewed)continue
      const alt=second[i].b
      const versions=new Set((alt?[a,b,alt]:[a,b]).map(t=>JSON.stringify(terms(t.text))))
      if(versions.size>1)lines.push('| ['+time(c)+' · '+range(a)+']('+audio(c)+') | '+cell(a.text)+' | '+cell(b.text)+' | '+cell(alt?.text)+' |')
    }
  }
  lines.push('',
    '## Коммерческие условия',
    '',
    'Подсчёт по сопоставленным окнам, включая пустые. В последнем столбце совпадение всех выделенных значений в одном и том же порядке. Используются словарь культур и разбор чисел платформы. Для места берётся одно слово за типом населённого пункта или района. Пропущенная единица не восстанавливается из вопроса. Извлечение не учитывает все отрицания и исправления.',
    '',
    '| Признак | Журнал | GigaAM | Совпало |',
    '|---|---:|---:|---:|'
  )
  const values=matched.map(p=>({a:terms(p.a.text),b:terms(p.b!.text)}))
  for(const key of Object.keys(terms('')) as (keyof ReturnType<typeof terms>)[]){
    const n=values.filter(x=>x.a[key].length).length,g=values.filter(x=>x.b[key].length).length
    const equal=values.filter(x=>x.a[key].length&&JSON.stringify(x.a[key])===JSON.stringify(x.b[key])).length
    lines.push('| '+key+' | '+n+' | '+g+' | '+equal+' |')
  }
  if(replay.mode==='realtime'){
    lines.push('','## Задержка до результата распознавания','',
      'Миллисекунды от детектора конца реплики до финала. Для журнала взяты speechkitFinalMs или localSttEndToFinalMs с учётом ожидания резерва. Для повтора взяты finalMs. Сравнение описательное, нагрузки на Mac и сеть различались. Время паузы до детектора, ответ модели и озвучка сюда не входят. Квантили по ближайшему рангу.','',
      '| Парная выборка | Окон | P50 | P90 |','|---|---:|---:|---:|')
    for(const [name,rows] of [['Все',matched],['Оба с текстом',both]] as const){
      lines.push('| '+name+' · журнал | '+stats(rows.map(p=>p.a.finalMs))+' |',
        '| '+name+' · GigaAM | '+stats(rows.map(p=>p.b!.finalMs))+' |')
    }
  }
  lines.push('','## Как сопоставлены реплики','',
    'Источник определён по номерам localSttTurns с привязкой к transcriptSpans и пустым интервалам transcriptGaps. Проверить расчёт можно по [выжимке журнала](recognizers-input.json) и [результатам повтора](../../sip-lab/.runtime/gigaam-replay.json).',
    '',
    'Для пары требуются одинаковые начало и конец в миллисекундах. Пересекающиеся интервалы обрезаются по началу следующего, как в [журнале](../../sip-lab/voice/transcript.ts). Записи без пары и с ручной правкой исключены из парных метрик. Только для справочного второго прохода Whisper допустимо однозначное пересечение хотя бы половины каждого интервала.',
    '',
    'Пустое окно может содержать шум. Непустых гипотез GigaAM, исключённых фильтром голоса, — '+summary.filtered+'. На результаты влияют фильтрация звука и потери пакетов. В повторе нет активного диалога.'
  )
  for(const c of calls){
    lines.push('','## '+new Date(c.started).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' МСК','',
      '[Стереозапись]('+audio(c)+') · '+(c.durationMs/1000).toFixed(3)+' с.'+(c.timeout?' Был тайм-аут SpeechKit.':''),'',
      '| Секунды в журнале | Источник | Текст в журнале | Секунды повтора | GigaAM | Финал, мс · журнал / повтор |','|---|---|---|---|---|---:|')
    for(const {a,b} of c.pairs){
      lines.push('| '+range(a)+' | '+(a.reviewed?'Проверено вручную':a.source)+' | '+cell(a.text)+' | '+(b?range(b):'нет пары')+' | '+cell(b?.text)+' | '+a.finalMs+' / '+(b?.finalMs??'—')+' |')
    }
    for(const b of c.extra)lines.push('| нет пары | — | — | '+range(b)+' | '+cell(b.text)+' | — / '+b.finalMs+' |')
    if(c.rejected.length){
      lines.push('','Гипотезы GigaAM, исключённые фильтром голоса.','')
      for(const t of c.rejected)lines.push('- '+range(t)+' с · '+t.verdict+' · '+cell(t.text))
    }
    if(c.second.length){
      lines.push('','Повторный анализ исходного канала Whisper (также без проверки на слух).','')
      for(const t of c.second)lines.push('- '+range(t)+' с · '+cell(t.text))
    }
  }
  return {summary,report:lines.join('\n')+'\n'}
}

if(import.meta.main){
  const offline=process.argv.includes('--offline')
  const replay:Replay=JSON.parse(readFileSync(replayPath,'utf8'))
  const trials:Trial[]=offline?JSON.parse(readFileSync(historyPath,'utf8')):await history()
  const {summary,report}=compare(trials,replay)
  if(!offline)save(historyPath,JSON.stringify(trials))
  save(reportPath,report)
  console.log(summary)
}
