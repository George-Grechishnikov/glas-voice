import { useId, useRef, useState } from 'react'
import { ChartNoAxesColumn, ChevronRight, CircleHelp, Timer, X } from 'lucide-react'
import type { Call } from '../../shared.ts'
import { distribution, samples } from '../../voice-statistics.ts'
import { count, day, heading, pretty } from './presentation.ts'

// Keep both ends of a measurement consistent. Older calls may have only
// packet timing or only a timestamp from the end-of-speech detector.
const splitTiming = (m: Call['metrics']) => 'ordinaryVoiceMs' in m || 'toolVoiceMs' in m
const delaySeries = [
  { key: 'ordinaryVoiceMs', label: 'От конца речи до первого звука без внешних запросов', speech: true, audible: true, after: null },
  { key: 'audibleSinceSpeechMs', label: 'От конца речи до первого звука', speech: true, audible: true, after: 'audibleAfterVadMs' },
  { key: 'sinceSpeechMs', label: 'От конца речи до первого аудиопакета', speech: true, audible: false, after: 'latenciesMs' },
  { key: 'audibleAfterVadMs', label: 'От сигнала детектора до первого звука', speech: false, audible: true, after: null },
  { key: 'latenciesMs', label: 'От сигнала детектора до начала аудио', speech: false, audible: false, after: null }
] as const
function responseTiming(m: Call['metrics']) {
  // An empty ordinary series can mean every measured answer needed a tool.
  // Never substitute the combined series for this category.
  const split = splitTiming(m)
  for (const series of delaySeries) {
    if (split !== (series.key === 'ordinaryVoiceMs')) continue
    const values = samples(m[series.key])
    const stats = distribution(values)
    if (stats) return { series, values, stats }
  }
}

function Delays({ values, maximum, label }: { values: number[], maximum: number, label: string }) {
  // HTML owns the responsive layout and hit area. Only the measured part of
  // each column is painted, so the numbers and axes never stretch like an SVG.
  const [picked, setPicked] = useState<number | null>(null)
  const [tab, setTab] = useState(0)
  const items = useRef<Array<HTMLButtonElement | null>>([])
  const plotHelp = useId()
  const step = maximum <= 1000 ? 50 : maximum <= 2000 ? 100 : 250
  const tick = Math.max(step, Math.ceil(maximum / (4 * step)) * step)
  const top = tick * 4
  function move(i: number, key: string) {
    const target = key === 'Home' ? 0 : key === 'End' ? values.length - 1 :
      key === 'ArrowLeft' ? i - 1 : key === 'ArrowRight' ? i + 1 : null
    if (target == null) return false
    items.current[Math.max(0, Math.min(target, values.length - 1))]?.focus()
    return true
  }
  return <div className="jr-plot" role="group" aria-label={label + ' в порядке ответов'} aria-describedby={plotHelp}>
    <span className="jr-visually-hidden" id={plotHelp}>Выбирайте ответ стрелками влево и вправо. Для первого и последнего используйте Home и End.</span>
    <div className="jr-plot-inner" style={{ minWidth: 42 + values.length * 27 }}>
      <div className="jr-bars">
        {[0, 1, 2, 3, 4].map(t => <div key={t} aria-hidden="true" className="jr-axis" style={{ bottom: t * 25 + '%' }}>
          <span>{pretty(t * tick / 1000, 2)} с</span>
        </div>)}
        {values.map((n, i) => {
          const active = picked === i
          const position = (i + .5) / values.length * 100
          return <button key={i} className="jr-bar" type="button" ref={node => { items.current[i] = node }}
            aria-label={'Ответ ' + (i + 1) + ' из ' + values.length + ', ' + pretty(n) + ' мс. ' + label}
            data-pick={active} tabIndex={i === Math.min(tab, values.length - 1) ? 0 : -1}
            onKeyDown={e => {
              if (e.key === 'Escape') setPicked(null)
              if (move(i, e.key)) e.preventDefault()
            }}
            onFocus={() => { setPicked(i); setTab(i) }} onBlur={() => setPicked(null)}
            onPointerEnter={e => { if (e.pointerType === 'mouse') setPicked(i) }}
            onPointerLeave={e => { if (e.pointerType === 'mouse' && document.activeElement !== e.currentTarget) setPicked(null) }}
            onClick={() => { setPicked(i); setTab(i) }}>
            <span className="jr-column" style={{ height: 100 * n / top + '%' }} aria-hidden="true">
              <svg width="100%" height="100%" focusable="false" style={{ animationDelay: Math.min(i, 8) * 28 + 'ms' }}>
                <rect width="100%" height="100%" />
              </svg>
              <span className="jr-reading" style={{ animationDelay: 160 + Math.min(i, 8) * 28 + 'ms' }}>{pretty(n / 1000, 3)}</span>
            </span>
            <span aria-hidden="true" className="jr-sequence">{i + 1}</span>
            {active && <span aria-hidden="true" className="jr-tooltip" style={{
              bottom: 'calc(' + 100 * n / top + '% + 6px)',
              transform: 'translateX(-' + (position < 28 ? 10 : position > 72 ? 90 : 50) + '%)'
            }}>№ {i + 1} · {pretty(n)} мс</span>}
          </button>
        })}
      </div>
    </div>
  </div>
}

export function Metrics({ call }: { call: Call }) {
  const m = call.metrics
  const device = m.transport === 't2' ? 'аудиомосте' : 'АТС'
  const timing = responseTiming(m), flush = samples(m.flushMs ?? m.flushTimesMs)
  const stats = timing?.stats
  const split = splitTiming(m)
  const barge = distribution(samples(m.bargeClearMs))
  const after = timing?.series.after ? distribution(samples(m[timing.series.after])) : null
  const interrupted = typeof m.interruptions === 'number' ? m.interruptions : null
  if (!stats && !split && !barge && interrupted == null && !flush.length) return null
  return <section className="jr-section jr-metrics">
    <div className="jr-line">
      <h3><Timer size={17} />{timing?.series.label ?? (split ? 'Ответы без внешних запросов' : 'Перебивания')}</h3>
      {stats && <span className="jr-caption">{count(stats.n, 'замер', 'замера', 'замеров')}</span>}
    </div>
    {split && !stats && <p className="jr-explain">Нет замеров для ответов без внешних запросов.</p>}
    {timing && <p className="jr-explain">{timing.series.speech
      ? 'Отсчёт идёт от предполагаемого конца фразы собеседника. Пауза на определение конца речи включена. '
      : 'В этом звонке отсчёт начинается после того, как детектор подтвердил конец речи. Ожидание паузы исключено. '}
      {timing.series.audible ? 'Первый звук определяем по кадру громче −40 дБFS. ' : 'Начало аудио может включать тишину. '}
      {split ? 'Замер заканчивается на ' + device + '. Задержка до телефона в него не входит.' : 'Измеряем на сервере, без доставки до телефона.'}</p>}
    <div className="jr-numbers">
      {stats && <div><span>Медиана</span><strong>{pretty(stats.median / 1000, 3)} <small>с</small></strong></div>}
      {stats && <div><span>P90</span><strong>{pretty(stats.p90 / 1000, 3)} <small>с</small></strong></div>}
      {interrupted != null && <div><span>Перебивания</span><strong>{interrupted}</strong></div>}
      {barge ? <div><span>Макс. до сброса на {device}</span><strong>{pretty(barge.max)} <small>мс</small></strong></div>
        : !!flush.length && <div><span>Макс. сброс</span><strong>{pretty(Math.max(...flush))} <small>мс</small></strong></div>}
    </div>
    {timing?.series.key === 'ordinaryVoiceMs' && <p className="jr-explain">
      <strong>{timing.stats.p90 <= 2000 ? 'Порог P90 соблюдён' : 'Порог P90 превышен'}</strong>
      {' · до 2 с — ' + timing.values.filter(v => v <= 2000).length + ' из ' + timing.stats.n}
      {' · до 1,5 с — ' + timing.values.filter(v => v <= 1500).length + ' из ' + timing.stats.n}
      {samples(m.clarificationMs).length > 0 ? ' · переспросы считаются отдельно' : ''}
    </p>}
    {timing && <Delays label={timing.series.label} values={timing.values} maximum={timing.stats.max} />}
    {after && <p className="jr-explain">После сигнала детектора до {timing?.series.audible ? 'первого звука' : 'первого аудиопакета'} прошло {pretty(after.median / 1000, 3)} с по медиане. P90 — {pretty(after.p90 / 1000, 3)} с · {count(after.n, 'замер', 'замера', 'замеров')}.</p>}
    {(stats || barge || flush.length > 0 || interrupted != null) && <details className="jr-definitions">
      <summary><CircleHelp size={15} />Как читать показатели<ChevronRight size={14} /></summary>
      {stats && <>
        <p>Столбцы идут в порядке ответов. Выберите столбец, чтобы увидеть время в миллисекундах.</p>
        <p>Медиана — середина упорядоченных замеров ({pretty(stats.median)} мс). Для чётного числа берём среднее двух центральных значений.</p>
        <p>P90 — время, за которое начались как минимум 90% измеренных ответов ({pretty(stats.p90)} мс).</p>
      </>}
      {barge && <p>Время до сброса отсчитываем от начала перебивания до подтверждения очистки очереди на {device}. На телефоне звук может остановиться позже.</p>}
      {!!flush.length && <p>Сброс очереди после сигнала о начале речи занял {flush.map(ms => pretty(ms)).join(', ')} мс. Это время обработки на сервере и {device}.</p>}
      {interrupted != null && <p>Перебивания учитываются при прерывании воспроизведения. Намерение собеседника по этим событиям определить нельзя.</p>}
    </details>}
  </section>
}

export function Compare({ calls, zone, current, select }: { calls: Call[], zone: string, current: string, select: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const measured = calls.flatMap(call => {
    const timing = responseTiming(call.metrics)
    return timing ? [{ call, key: timing.series.key, ...timing.stats }] : []
  })
  if (measured.length < 2) return null
  const groups = delaySeries.flatMap(series => {
    const rows = measured.filter(row => row.key === series.key)
    return rows.length ? [{ series, rows, max: rows.reduce((v, row) => Math.max(v, row.median), 0) }] : []
  })
  return <>
    <button className="jr-compare-trigger" title="Сравнить задержки звонков" aria-label="Сравнить задержки звонков" type="button" onClick={() => dialog.current?.showModal()} aria-haspopup="dialog">
      <ChartNoAxesColumn size={17} />
    </button>
    <dialog ref={dialog} className="jr-compare" aria-labelledby={title}
      onClick={e => { if (e.target === e.currentTarget) dialog.current?.close() }}>
      <div className="jr-compare-in">
        <div className="jr-line"><h2 id={title}>Сравнение звонков</h2>
          <button type="button" className="jr-dismiss" onClick={() => dialog.current?.close()} aria-label="Закрыть сравнение"><X size={19} /></button>
        </div>
        <p className="jr-explain">Доставка звука до телефона в замер не входит. {groups.length > 1 && 'Сравнивайте полосы внутри одной группы. Состав ответов и границы замера могут различаться.'}</p>
        {groups.map(({ series, rows, max }) => <section key={series.key} aria-label={series.label}>
          <h3>{series.label}</h3>
          <p className="jr-explain">{series.key === 'ordinaryVoiceMs' ? 'Замер до подтверждения аудиокадра. ' : 'Замер на сервере. '}{series.speech ? 'С учётом паузы на определение конца речи. ' : 'Без паузы на определение конца речи. '}{series.audible ? 'Порог звука −40 дБFS.' : 'Начало аудио может включать тишину.'}</p>
          <div className="jr-vs-head" aria-hidden="true"><span>Звонок</span><span>Медиана</span><span>С замером</span></div>
          <div className="jr-vs-body">{rows.map(({ call, median, n }) => {
            const total = call.metrics.replies
            const replies = typeof total === 'number' && total >= n && Number.isInteger(total) ? n + ' из ' + total : String(n)
            const when = day(call.started, zone, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
            return <button key={call.id} type="button" className="jr-vs-row" aria-current={current === call.id}
              aria-label={heading(call) + ', ' + when + '. Медиана ' + pretty(median) + ' мс. Ответов с замером ' + replies + '. Открыть звонок'}
              onClick={() => { dialog.current?.close(); select(call.id) }}>
              <span className="jr-vs-name"><b>{heading(call)}</b><small>{when}</small></span>
              <span className="jr-vs-measure"><b>{pretty(median)} мс</b>
                {rows.length > 1 && <span className="jr-meter"><span style={{ width: (max ? 100 * median / max : 0) + '%' }} /></span>}</span>
              <span className="jr-vs-count">{replies}<ChevronRight size={15} /></span>
            </button>
          })}</div>
        </section>)}
        <p className="jr-explain">В последнем столбце — число ответов с замером. Общее число начатых ответов указано, когда оно сохранилось в журнале.</p>
      </div>
    </dialog>
  </>
}
