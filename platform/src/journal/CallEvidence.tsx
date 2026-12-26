import { memo, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronRight, MessageSquareText, Check, CircleDashed } from 'lucide-react'
import { recognitionReview, type Campaign, type Call, type Fact, type Field, type Item, type Mention, type Result } from '../../shared.ts'
import { reconciliation } from '../../language/evidence.ts'
import type { TranscriptView } from '../Conversation.tsx'
import { actionText } from '../activity.ts'
import { indicators, projectedMentions, sourceClip, unassigned } from '../position-data.ts'
import { positionLabel } from '../Positions.tsx'
import { OfferSummary } from '../OfferSummary.tsx'
import { api, err } from '../ui.tsx'
import { count, duration } from './presentation.ts'
import { reviewCue } from './review.ts'

type Seek = (ms: number, view?: TranscriptView) => void
export function sourceView(call: Call, ms?: number): TranscriptView {
  if (ms != null && !call.transcript.some(l => l.source !== 'local' && l.ms === ms)) {
    const { secondPass, focusedPass, gigaPass } = call.transcriptState ?? {}
    if (call.transcript.some(l => l.source === 'local' && l.ms === ms) ||
      [secondPass, focusedPass, gigaPass].some(pass => pass?.some(l => l.ms === ms))) return 'local'
    const gap = call.transcriptState?.gaps.find(g => !g.reviewed && g.ms === ms)
    if (gap) return gap.acoustic && !gap.proposal ? 'noise' : 'gaps'
  }
  return 'lines'
}
// Suggestions stay out of the editable value and the confirmed prices.
export function PriceReview({ call, seek }: { call: Call, seek: Seek }) {
  const hints = call.analysis?.priceCandidates ?? []
  const conflicts = call.analysis?.gapPriceConflicts ?? []
  if (call.edited || !hints.length && !conflicts.length) return null
  return <section className="jr-readings">
    <h4>Возможная цена · черновик</h4>
    {hints.map(({ rubles, ms, relatedMs, kind }) => <div className="jr-difference" key={ms}>
      <b>{rubles.toLocaleString('ru-RU')} ₽/т</b>
      <p>{kind === 'split' ? 'Сумма прозвучала по частям. Возможна поправка продавца.' :
        'Валюта в потоке и на записи различается.'}</p>
      {[...new Set([ms, ...relatedMs])].map((at, i) => <button key={at} type="button" className="jr-jump"
        onClick={() => seek(at, sourceView(call, at))}>{i ? 'Сверить' : 'Слушать'} · {duration(at)}</button>)}
    </div>)}
    {conflicts.map(({ ms, first, second }) => <div className="jr-difference" key={ms}>
      <b>Разные суммы в пропущенном ответе</b>
      <p>Whisper · «{first}»</p><p>GigaAM · «{second}»</p>
      <button type="button" className="jr-jump" onClick={() => seek(ms, sourceView(call, ms))}>
        Слушать · {duration(ms)}</button>
    </div>)}
  </section>
}

function Readings({ call, seek, fields }: { call: Call, seek: Seek, fields: Field[] }) {
  const differences = reconciliation(call, call.result).pending
  const { pending: conflicts, resolved } = recognitionReview(call, call.result)
  const mentions = projectedMentions(call, fields)
  const statuses = { replaced: 'Исправлено позже', stated: 'Со слов собеседника', unclear: 'Неясно' }
  const schema = new Map(fields.map(f => [f.id, f]))
  const items = call.result?.items ?? []
  const groups = new Map(items.map((item, i) => [item.itemId, { title: positionLabel(item, i, fields), quotes: [] as Mention[] }]))
  const shared = { title: 'По контакту', quotes: [] as Mention[] }
  const unassigned = { title: 'Без привязки к партии', quotes: [] as Mention[] }
  for (const m of [...mentions].sort((a, b) => a.ms - b.ms)) {
    // Older receipts omitted itemId. Explicit null always means unassigned.
    const id = m.itemId === undefined && items.length === 1 ? items[0].itemId : m.itemId
    const group = schema.get(m.field)?.scope === 'contact' ? shared : (id && groups.get(id)) || unassigned
    group.quotes.push(m)
  }
  return <>
    {(!!differences.length || !!conflicts.length) && <div className="jr-readings">
      <h4>Расхождения в записи</h4>
      {conflicts.map(({ ms, raw, normalized, source }, i) => <div className="jr-difference" key={'asr-' + i}>
        <b>{source === 'speechkit_late' ? 'Распознаватели по-разному услышали число' : 'Разные варианты числа'}</b>
        <p><button type="button" className="jr-jump" onClick={() => seek(ms)}>{duration(ms)}</button><span>{source === 'speechkit_late' ? 'SpeechKit · поздний ответ' : 'Словами'} · «{raw}»</span></p>
        <p><button type="button" className="jr-jump" onClick={() => seek(ms)}>{duration(ms)}</button><span>{source === 'speechkit_late' ? 'Во время разговора' : 'Цифрами'} · «{normalized}»</span></p>
      </div>)}
      {differences.map(({ label, live, ms, local }, i) => <div className="jr-difference" key={i}>
        <b>{label}</b>
        <p><button type="button" className="jr-jump" onClick={() => seek(ms)}>{duration(ms)}</button><span>В звонке · «{live}»</span></p>
        <p><button type="button" className="jr-jump" onClick={() => seek(local.ms, 'local')}>{duration(local.ms)}</button><span>По записи · черновик · «{local.text}»</span></p>
      </div>)}
    </div>}
    {resolved.map(({ ms, raw, normalized, replacement }) =>
      <details className="jr-alternate" key={ms}>
        <summary>Продавец уточнил ставку · {replacement.value}</summary>
        <p><button type="button" className="jr-jump" onClick={() => seek(ms)}>{duration(ms)}</button>
          Первое распознавание · «{raw}» / «{normalized}»</p>
        <p><button type="button" className="jr-jump" onClick={() => seek(replacement.ms!)}>{duration(replacement.ms!)}</button>
          Повтор продавца · «{replacement.quote}»</p>
      </details>)}
    {!!mentions.length && <details className="jr-alternate">
      <summary>История упоминаний · {mentions.length}</summary>
      <p className="jr-explain">В истории есть черновики и исправления. Нажмите на время, чтобы перейти к реплике.</p>
      {[...groups.values(), shared, unassigned].filter(group => group.quotes.length).map(({ title, quotes }) =>
        <section className="jr-readings" key={title}>
          <h4>{title}</h4>
          {quotes.map((m, i) => <div className="jr-audit-row" key={i}>
            <button type="button" className="jr-jump" onClick={() => seek(m.ms, m.source === 'local' ? 'local' : 'lines')}>{duration(m.ms)}</button>
            <div><b>{schema.get(m.field)?.label ?? m.field}</b><span> · {m.source === 'local' ? 'По записи · черновик' : statuses[m.status]}</span><p>«{m.quote}»</p>{m.reason && <p>{m.reason}</p>}</div>
          </div>)}
        </section>)}
    </details>}
  </>
}


type EvidenceProps = { campaign: Campaign, call: Call, seek: Seek, openTool: (id: string) => void }

// Preserve the preview and expanded sources while the manager checks the audio.
// Playback ticks need not rebuild a hidden summary. Refresh it whenever shown.
export const ReplaySummary = memo(ReplayPanel, (previous, next) => !previous.active && !next.active)
function ReplayPanel(props: EvidenceProps & { active: boolean }) {
  const [preview, setPreview] = useState<Pick<Call, 'analysis' | 'result'>>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const { call } = props
  const notice = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!preview || !notice.current?.getClientRects().length) return
    notice.current.focus({ preventScroll: true })
    notice.current.scrollIntoView({ block: 'center' })
  }, [preview])
  const canReplay = !call.analysisProgress && call.giga && call.source === 'platform' && call.ended && call.status === 'answered' &&
    call.result?.refusal === 'active' && call.transcript.length > 0
  async function toggle() {
    if (preview) { setPreview(undefined); return }
    if (pending) return
    setPending(true); setError('')
    try {
      const data = await api<Pick<Call, 'analysis' | 'result'> & { analysisAt: string | null }>('calls/' + call.id + '/preview')
      if (data.analysisAt !== (call.analysisAt ?? null)) throw Error('Разговор изменился. Обновите журнал.')
      setPreview({ analysis: data.analysis, result: data.result })
    } catch (e) { setError(err(e)) } finally { setPending(false) }
  }
  return <>
    {canReplay && preview && <div className="jr-local-review jr-preview">
      <p role="status">Предпросмотр. Карточка и очередь не изменены.</p>
      <button type="button" ref={notice} className="btn small" onClick={toggle}>К сохранённому итогу</button>
    </div>}
    <Evidence {...props} preview={!!(canReplay && preview)} call={canReplay && preview ? { ...call, ...preview } : call} />
    {canReplay && !preview && <div className="jr-local-review">
      <button type="button" className="btn small" disabled={pending} onClick={toggle}>
        {pending ? 'Разбираем…' : 'Предпросмотр разбора'}</button>
      {error ? <p role="alert" className="jr-problem">{error}</p> :
        <p role="status">По текущей расшифровке, без изменения CRM.</p>}
    </div>}
  </>
}


const asText = (value: Fact['value']) => value == null ? '—' : typeof value === 'boolean' ? value ? 'Да' : 'Нет' : String(value)
type Citation = { label: string, proof: Fact, text?: string }
type EvidenceSchema = Pick<Campaign['config'], 'fields' | 'stages'>

function citationValue({ label, proof, text }: Citation, result: Result, schema: EvidenceSchema, zone: string) {
  if (text != null) return text
  if (label === 'Этап') return schema.stages.find(stage => stage.id === proof.value)?.label ?? asText(proof.value)
  if (label === 'Отказ') return proof.value === 'refused_do_not_call' ? 'Не звонить' : 'Нецелевой'
  if (label === 'Перезвон' && result.callbackAt) return new Date(result.callbackAt).toLocaleString('ru-RU', { timeZone: zone })
  return asText(proof.value)
}

// Compute all rows and citations before rendering to preserve their order
// independently of which sections are expanded in the UI.
function evidenceRows(call: Call, result: Result, schema: EvidenceSchema) {
  const facts: Citation[] = []
  function add(label: string, proof?: Fact, text?: string) {
    if (proof?.quote || proof?.toolCallId) facts.push({ label, proof, text })
  }
  function collect(fields: Record<string, Fact>, item: Item | null, title?: string) {
    const scope = item ? 'item' : 'contact'
    const definition = schema.fields.filter(f => f.scope === scope)
    const rows = indicators(result, call, item, definition)
    for (const [id, proof] of Object.entries(fields)) {
      const label = definition.find(f => f.id === id)?.label ?? id
      add(title ? title + ' · ' + label : label, proof, rows.find(r => r.id === id && r.kind === 'saved')?.text)
    }
    const captured = rows.filter(r => r.kind !== 'empty')
    const missing = definition.filter(f => f.required && fields[f.id]?.value == null && !captured.some(r => r.id === f.id))
    return { captured, missing, fields }
  }
  const contact = collect(result.fields, null)
  const positions = result.items.map((item, i) => {
    const title = positionLabel(item, i, schema.fields)
    return { id: item.itemId, title, rows: collect(item.fields, item, title) }
  })
  const loose = unassigned(call, schema.fields)
  add('Этап', result.evidence?.stage)
  add('Перезвон', result.evidence?.callback)
  add('Отказ', result.evidence?.refusal)
  add('Отказ от разговора', result.evidence?.declined, 'Автоповтор снят')
  add('Повторное уточнение', result.evidence?.clarification)
  return { contact, positions, loose, facts }
}

type EvidenceGroupProps = Pick<EvidenceProps, 'call' | 'seek' | 'openTool'> & {
  rows: ReturnType<typeof evidenceRows>['contact']
}

function EvidenceGroup({ call, seek, openTool, rows }: EvidenceGroupProps) {
  const { captured, missing, fields } = rows
  return <>
    {!!captured.length && <dl className="jr-facts">{captured.map(row => {
      const proof = fields[row.id]
      // A comparison can point at the local recording slightly before
      // the actual statement. Keep the primary jump on the source words.
      const ms = row.field && sourceView(call, row.ms) === 'local' ?
        row.clips.findLast(c => sourceView(call, c.ms) === 'lines')?.ms ?? row.ms : row.ms
      const isDraft = row.kind === 'check'
      const value = <><b>{row.text}</b><small>{isDraft && <span>Черновик</span>}{row.note}</small></>
      return <div key={row.id} className={isDraft ? 'jr-draft' : ''}>
        <dt>{row.label}</dt>
        <dd>{row.clips.length ? <details className="jr-quotes">
          <summary title="Показать цитаты">{value}<ChevronRight size={14} /></summary>
          {row.clips.map((clip, i) => <div key={i}>
            <button type="button" className="jr-jump" onClick={() => seek(clip.ms, sourceView(call, clip.ms))}>
              {duration(clip.ms)}</button> {clip.label} · «{clip.text}»
          </div>)}
          {proof?.readbackMs != null && !row.clips.some(c => c.ms === proof.readbackMs) && <button type="button" className="jr-jump" onClick={() => seek(proof.readbackMs!)}>Сверка · {duration(proof.readbackMs)}</button>}
          {proof?.confirmedMs != null && !row.clips.some(c => c.ms === proof.confirmedMs) && <button type="button" className="jr-jump" onClick={() => seek(proof.confirmedMs!)}>Подтверждение · {duration(proof.confirmedMs)}</button>}
        </details> : value}</dd>
        <dd>{ms != null && <button type="button" className="jr-jump" title={proof?.quote ?? row.clips.find(q => q.ms === ms)?.text}
          aria-label={'К реплике · ' + row.label + ' · ' + duration(ms)} onClick={() => seek(ms, sourceView(call, ms))}><MessageSquareText size={14} />{duration(ms)}</button>}
          {proof?.toolCallId && <button type="button" className="jr-jump" onClick={() => openTool(proof.toolCallId!)}>API <ArrowUpRight size={13} /></button>}</dd>
      </div>
    })}</dl>}
    {!!missing.length && <p className="jr-missing">Не указано · {missing.map(f => f.label).join(', ')}</p>}
  </>
}

function Evidence({ campaign, call, seek, openTool, preview }: EvidenceProps & { preview: boolean }) {
  const result = call.result
  if (!result) return null
  const schema = call.schema ?? campaign.config
  const { contact, positions, loose, facts } = evidenceRows(call, result, schema)
  const actions = { call, seek, openTool }
  const stage = schema.stages.find(s => s.id === result.stageId)
  const automatic = !preview && !call.edited && !call.analysisProgress && call.analysis?.status === 'completed' &&
    call.source === 'platform' && call.ended && call.status === 'answered'
  const captured = [contact, ...positions.map(p => p.rows)].flatMap(group => group.captured)
  const saved = captured.filter(row => row.kind === 'saved').length
  const drafts = captured.length - saved
  const next = actionText[result.action]
  const cue = reviewCue(call)
  const reason = result.reason && result.reason !== stage?.label && result.reason
  const zone = call.schema?.timezone ?? campaign.config.phone.timezone
  return <section className="jr-section jr-result" aria-label="Результат и источники">
    <div className="jr-finding">
      <dl className="jr-dl jr-insight">
        <div className="jr-stage"><dt>Этап после звонка</dt><dd>{stage?.label || 'Не определён'}</dd></div>
        {result.refusal === 'active' && !result.conversationDeclined && (result.action === 'manager_review' ?
          <div className="jr-position-count"><dt>Позиций</dt><dd>{result.items.length}</dd></div> :
          <div><dt>Решение</dt><dd>{next}</dd></div>)}
        {automatic && captured.length > 0 && <div className="jr-insight-counts">
          <dt>Авторазбор</dt>
          <dd>
            {saved > 0 && <span><Check size={15} />{count(saved, 'поле', 'поля', 'полей')}</span>}
            {drafts > 0 && <span><CircleDashed size={14} />{count(drafts, 'черновик', 'черновика', 'черновиков')}</span>}
          </dd>
        </div>}
        {result.conversationDeclined && <div><dt>Отказ от разговора</dt><dd>Автоповтор снят. Постоянного запрета нет.</dd></div>}
        {result.refusal !== 'active' && <div><dt>Причина отказа</dt><dd>{result.refusal === 'refused_do_not_call' ? 'Не звонить' : 'Нецелевой'}</dd></div>}
        {result.callbackAt && <div><dt>Запрошенное время</dt><dd>{new Date(result.callbackAt).toLocaleString('ru-RU', { timeZone: zone })} · {zone} · <a href="#phone/contacts">Открыть очередь</a></dd></div>}
      </dl>
      {!preview && result.acceptance?.card && result.action === 'complete' &&
        <p className="pos-accepted">Карточка принята автоматически</p>}
      {(reason || cue) && <div className="jr-context">
        {reason && <details className="jr-why">
          <summary><ChevronRight size={15} />Основание решения</summary>
          <p>{reason}</p>
        </details>}
        {cue && <button type="button" className="jr-jump" onClick={() => seek(cue.ms, cue.view ?? sourceView(call, cue.ms))}>
          <MessageSquareText size={14} />{cue.label} · {duration(cue.ms)}
        </button>}
      </div>}
      <PriceReview call={call} seek={seek} />
      <OfferSummary result={result} fields={schema.fields} seek={seek} />
      <EvidenceGroup rows={contact} {...actions} />
      {positions.map(({ id, title, rows }) => <section className="jr-readings jr-position" key={id}>
        <h4>{title}</h4>
        <EvidenceGroup rows={rows} {...actions} />
      </section>)}
      {!!loose.length && <section className="jr-readings">
        <h4>Без привязки к партии</h4>
        {loose.map((m, i) => {
          const other = result.items.flatMap((item, n) => {
            const fact = item.fields[m.field]
            if (fact?.value == null || fact.ms == null || !fact.quote || fact.ms === m.ms) return []
            return [<button type="button" className="jr-jump" key={item.itemId} onClick={() => seek(fact.ms!)}>
              {duration(fact.ms)} · Позиция {n + 1} · «{fact.quote}»</button>]
          })
          return <div className="jr-audit-row" key={i}>
            <button type="button" className="jr-jump" onClick={() => seek(m.ms)}>{duration(m.ms)}</button>
            <div><b>{m.label}</b><span> · уточнить</span><p>«{m.quote}»</p>
              {!!other.length && <div className="jr-other"><span>Сравнить с другими репликами</span>{other}</div>}
            </div>
          </div>
        })}
      </section>}
    </div>
    <Readings call={call} fields={schema.fields} seek={seek} />
    {!!facts.length && <details className="jr-alternate"><summary>Цитаты к результату · {facts.length}</summary>
      {facts.map(({ label, proof: f, text }, i) => <div className="jr-proof" key={i}>
        <div><span>{label === 'Этап' ? 'Основание этапа' : label}</span>
          <b>{citationValue({ label, proof: f, text }, result, schema, zone)}</b></div>
        {f.quote && <div className="jr-cite">
          {f.ms != null && <button className="jr-jump" onClick={() => seek(f.ms!)}>{duration(f.ms)}</button>}
          <span>«{f.quote}»</span>
          {f.related?.map((q, i) => <span key={i}><button className="jr-jump" onClick={() => seek(q.ms)}>{sourceClip(call, q).label} · {duration(q.ms)}</button> «{q.quote}»</span>)}
          {f.readbackMs != null && <button className="jr-jump" onClick={() => seek(f.readbackMs!)}>Пересказ робота · {duration(f.readbackMs)}</button>}
          {f.confirmedMs != null && <button className="jr-jump" onClick={() => seek(f.confirmedMs!)}>Подтверждение · {duration(f.confirmedMs)}</button>}
        </div>}
        {f.toolCallId && <button className="jr-jump" onClick={() => openTool(f.toolCallId!)}>API · {f.toolCallId}<ArrowUpRight size={13} /></button>}
      </div>)}</details>}
  </section>
}
