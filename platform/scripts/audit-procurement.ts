// Read-only cross-check. Do not send examples to the dialer, the database or a model.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { type State, voiceName } from '../shared.ts'
import { validate } from '../server/domain.ts'
import { appointment, tradeNumbers } from '../server/analysis-language.ts'
import { isDoNotCall } from '../server/analysis.ts'

const example = validate(JSON.parse(readFileSync(join(import.meta.dirname,'../server/procurement.json'),'utf8')))
const res = await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
if (!res.ok) throw Error('Локальный журнал недоступен. Проверьте запуск Гласа.')
const {campaigns,calls} = await res.json() as State
const same = (v:boolean) => v ? 'совпадает' : 'отличается'
console.log('Агроцентр · файл прошёл проверку формата. Полей', example.fields.length)
console.log('Сравнение с файлом по содержанию и ID. Другая формулировка требует ручной сверки.')
console.table(campaigns.map(({version,config:c,dirty},i)=>({
  кампания:i+1, версия:version, голос:voiceName(c.phone.voice), полей:c.fields.length,
  текст:same(c.instructions.trim()===example.instructions.trim()), роль:same(c.manager===example.manager),
  схема:same(isDeepStrictEqual(c.fields,example.fields)), этапы:same(isDeepStrictEqual(c.stages,example.stages)),
  правила:same(isDeepStrictEqual(c.rules,example.rules)), естьЧерновик:dirty
})))
const history = calls.filter(c=>c.source==='platform'&&c.ended&&c.status==='answered')
  .sort((a,b)=>Date.parse(b.started)-Date.parse(a.started))
console.log('Завершённые разговоры из кампаний. Цены считаются по сохранённым полям с цитатой и отметкой сверки.')
console.table(history.map(c=>{
  const items = c.result?.items ?? []
  const index = campaigns.findIndex(x=>x.id===c.campaignId)
  return {
    кампания:index<0?'архив':index+1,версия:c.version,началоUTC:c.started, запись:c.recording,
    реплик:c.transcript.length, полныйТекст:c.transcriptState?.complete??'неизвестно',
    отметок:c.transcriptState?.gaps.length??'—',разбор:c.analysis?.status??'—',позиций:items.length,
    упоминанийЦены:c.analysis?.mentions.filter(m=>m.field==='price').length??'—',
    ценСМеста:items.filter(i=>{const p=i.fields.price; return p?.value!=null&&p.quote&&p.confirmedMs!=null}).length,
    действие:c.result?.action??'—',вызововAPI:c.tools.length
  }
}))
// These excerpts are from the supplied purchasing script, pages 1–3.
// A number detected in isolation is not a verified fact or a deal.
console.log('Отдельные фразы из PDF. Результат разбора слов до проверки подтверждения.')
for(const phrase of ['Тонн четыреста.','Ну, по пятнадцать.','Пятнадцать тысяч рублей за тонну, верно?',
  'Двенадцать с половиной.','Вчера по четырнадцать с половиной за кило давали.',
  'Ещё бы полрубля за кило, и я бы отдал.','Ниже четырнадцати восьмисот даже разговаривать не буду.',
  'Тогда четырнадцать шестьсот.']) console.log(phrase, JSON.stringify(tradeNumbers(phrase)))
for(const phrase of ['Не звоните','Нет, ничего нет','Всё продал','Мы этим не занимаемся','Я сейчас занят'])
  console.log(phrase, '→ прямой запрет звонков', isDoNotCall(phrase))
if(history.length){
  const anchor=history[0].started
  console.log('Календарь по профилю из файла. Отсчёт от последнего разговора',anchor,example.phone.timezone)
  for(const phrase of ['Пока не продаю. Наберите через месяц','Завтра после обеда.'])
    console.log(phrase, '→',appointment(phrase,anchor,example.phone))
}
