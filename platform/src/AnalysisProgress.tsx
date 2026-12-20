import { useEffect, useState } from 'react'
import type { AnalysisProgress as Progress } from '../shared.ts'
import { analysisStage } from './analysis-status.ts'
import { count, duration } from './journal/presentation.ts'
import { Spin } from './ui.tsx'

function Elapsed({ started }: { started: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const ms = now - Date.parse(started)
  if (!Number.isFinite(ms) || ms < 0) return null
  return <span role="timer" aria-label="Время анализа" className="job-time">{duration(ms)}</span>
}

// Extraction can finish between two polls. Keep the overall task visible
// throughout the job and show only the stage actually reported by the server.
export function AnalysisProgress({ job, repeat }: { job: Progress, repeat: boolean }) {
  const n = job.draftItems ?? 0
  return <>
    <Spin />
    <div role="status" aria-atomic="true" className="job-status">
      <b>{repeat ? 'Повторный анализ звонка' : 'Анализируем разговор и заполняем CRM'}</b>
      <span>{analysisStage[job.stage]}</span>
      {n > 0 && <span>В черновике {count(n, 'позиция', 'позиции', 'позиций')}</span>}
    </div>
    <Elapsed started={job.startedAt} />
  </>
}
