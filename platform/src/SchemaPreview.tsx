import { useState } from 'react'
import { ChevronRight, PanelsTopLeft, ScanText } from 'lucide-react'
import type { AnalysisReceipt, Call, Config, Field, Result } from '../shared.ts'
import { fieldTypes, schemaIssue } from './editor-model.ts'
import { api, err, pretty, Spin } from './ui.tsx'
import { actionText } from './activity.ts'
import { itemAmount } from './position-data.ts'
import { fmt, refusalText, source, timestamp } from './position-export.ts'
import { TranscriptStrip } from './TranscriptStrip.tsx'
import './schema-preview.css'

type Props = { config: Config, campaignId: string, calls: Call[] }
type Report = { result: Result, analysis: AnalysisReceipt }
type Request = Pick<Config, 'fields' | 'stages' | 'rules'> & { campaignId: string }

function Structure({ fields }: { fields: Field[] }) {
  return <details className="schema-structure">
    <summary><PanelsTopLeft size={16} />Состав CRM<ChevronRight size={15} /></summary>
    <div className="schema-columns">
      {(['contact', 'item'] as const).map(scope => {
        const rows = fields.filter(f => f.scope === scope)
        return <section key={scope}>
          <h3>{scope === 'contact' ? 'Контакт' : 'Каждая позиция'} · {rows.length}</h3>
          {!rows.length && <p>Поля ещё не добавлены</p>}
          {rows.map(f => <div key={f.id}>
            <span>{f.label || 'Без названия'}{f.required && <em aria-label="Обязательное поле"> *</em>}</span>
            <small>{fieldTypes[f.type]}</small>
          </div>)}
        </section>
      })}
    </div>
    <p>* Обязательные поля. Порядок и состав обновляются по мере редактирования.</p>
  </details>
}

type LinkSource = { reveal: (ms?: number) => void }

function Readings({ fields, row, reveal }: LinkSource & { fields: Field[], row: Result['fields'] }) {
  const filled = fields.filter(f => row[f.id]?.value != null)
  const missing = fields.filter(f => f.required && row[f.id]?.value == null)
  return <>
    {!filled.length && !missing.length && <p>Дополнительных данных нет.</p>}
    {filled.map(field => {
      const fact = row[field.id]
      return <details key={field.id} className="reading" onToggle={event => { if (event.currentTarget.open) reveal(fact.ms) }}>
        <summary><span>{field.label}</span><strong>{typeof fact.value === 'number'
          ? fact.value.toLocaleString('ru-RU', { maximumFractionDigits: 20 }) : fmt(fact.value)}</strong><ChevronRight size={15} /></summary>
        <p>{source(fact) || 'Цитаты нет'}</p>
      </details>
    })}
    {missing.length > 0 && <p className="preview-missing">Без значения · {missing.map(f => f.label).join(', ')}</p>}
  </>
}

function Sum({ row, reveal }: LinkSource & { row: Result['items'][number] }) {
  const amount = itemAmount(undefined, row)
  if (!amount || amount.basis === 'tonne' && Object.values(row.fields).some(f =>
      f.value === amount.rubles && f.ms === amount.ms)) return null
  return <details className="reading" onToggle={event => { if (event.currentTarget.open) reveal(amount.ms) }}>
    <summary><span>Сумма · {amount.basisLabel}</span><strong>{amount.rubles.toLocaleString('ru-RU')} ₽</strong><ChevronRight size={15} /></summary>
    <p>{source({ ...amount, value: amount.rubles })}</p>
  </details>
}

function Findings({ request, report, call }: { request: Request, report: Report, call: Call }) {
  const { result, analysis } = report
  const contact = request.fields.filter(f => f.scope === 'contact')
  const item = request.fields.filter(f => f.scope === 'item')
  const stage = request.stages.find(s => s.id === result.stageId)?.label
  const unclear = analysis.mentions.filter(m => m.status === 'unclear')
  const [index, select] = useState(0)
  function reveal(ms?: number) {
    if (ms == null) return
    const turn = call.transcript.findIndex(line => line.ms === ms)
    if (turn >= 0) select(turn)
  }
  return <div className="schema-preview-result">
    <div className="preview-outcome" role="status" data-action={result.refusal === 'active' ? result.action : 'refusal'}>
      <strong>{stage || 'Этап не определён'}</strong>
      <span>{actionText[result.action]}</span>
      {result.refusal !== 'active' && <span>{refusalText[result.refusal]}</span>}
    </div>
    {result.callbackAt && <p>Просьба о перезвоне · {pretty(result.callbackAt, call.schema?.timezone)}</p>}
    {result.reason && <details className="preview-reason">
      <summary>Почему выбран этот результат</summary><p>{result.reason}</p>
    </details>}
    <TranscriptStrip lines={call.transcript} index={index} select={select} />
    {!!contact.length && <div className="preview-contact"><strong>Контакт</strong>
      <Readings reveal={reveal} fields={contact} row={result.fields} />
    </div>}
    {item.length > 0 && !result.items.length && <p>Подтверждённых позиций нет.</p>}
    {result.items.length > 0 && <div className="preview-items">
      {result.items.map((row, i) => <section key={row.itemId}>
        <h3>Позиция {i + 1}</h3>
        <Sum reveal={reveal} row={row} />
        <Readings reveal={reveal} fields={item} row={row.fields} />
      </section>)}
    </div>}
    {unclear.length > 0 && <details>
      <summary>Неоднозначные фрагменты · {unclear.length}</summary>
      {unclear.map((m, i) => <p key={i}>
        {timestamp(m.ms)} · {request.fields.find(f => f.id === m.field)?.label} · «{m.quote}» {m.reason}
      </p>)}
    </details>}
  </div>
}

function Run({ request, call }: { request: Request, call: Call }) {
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState<Report>()
  const [error, setError] = useState('')
  const problem = schemaIssue(request)
  async function check() {
    setBusy(true)
    setReport(undefined)
    setError('')
    try {
      setReport(await api<Report>('calls/' + encodeURIComponent(call.id) + '/preview', request))
    } catch (e) { setError(err(e)) }
    finally { setBusy(false) }
  }
  return <>
    <button className="btn small primary" type="button" disabled={busy || !!problem} aria-busy={busy} onClick={check}>
      {busy ? <><Spin />Разбираем…</> : 'Показать результат'}
    </button>
    {(problem || error) && <p role="alert">{problem || error}</p>}
    {report && <Findings request={request} report={report} call={call} />}
  </>
}

export function SchemaPreview({ config, campaignId, calls }: Props) {
  const [selection, select] = useState('')
  const past = calls.filter(c => c.campaignId === campaignId && c.source === 'platform' &&
    c.ended && c.status === 'answered' && c.transcript.some(t => t.speaker === 'user' && t.text.trim()))
    .sort((a, b) => Date.parse(b.started) - Date.parse(a.started))
  const call = past.find(c => c.id === selection) ?? past[0]
  const structure = <Structure fields={config.fields} />
  if (!call) return <div className="schema-tools">{structure}</div>
  const { fields, stages, rules } = config
  const request = { campaignId, fields, stages, rules }
  // An old response must disappear when the user changes a rule or call.
  const key = JSON.stringify([call.id, call.analysisAt, request])
  return <div className="schema-tools">
    {structure}
    <details className="schema-preview">
      <summary><ScanText size={16} />Пример разбора<ChevronRight size={15} /></summary>
      <p>Проверьте черновик на прошлом разговоре. Локальный разбор не изменит CRM и очередь.</p>
      <div className="schema-preview-controls">
        <select aria-label="Разговор для примера" value={call.id} onChange={e => select(e.target.value)}>
          {past.map(c => <option key={c.id} value={c.id}>
            {pretty(c.started, c.schema?.timezone)} · {timestamp(c.durationMs)} · версия {c.version}
          </option>)}
        </select>
        <Run key={key} request={request} call={call} />
      </div>
    </details>
  </div>
}
