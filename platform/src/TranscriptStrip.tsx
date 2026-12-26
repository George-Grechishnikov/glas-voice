import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useMemo, type CSSProperties } from 'react'
import type { Line } from '../shared.ts'
import { timestamp } from './position-export.ts'

type Props = { lines: Line[], index: number, select: (index: number) => void }

// Equal space per turn, not per second. Bucket long transcripts so the strip
// stays legible on phones. Keyboard navigation still visits every turn.
function lengths(lines: Line[]) {
  const count = Math.min(72, lines.length)
  const sizes = Array<number>(count).fill(0)
  lines.forEach((line, i) => {
    const bucket = Math.floor(i * count / lines.length)
    sizes[bucket] = Math.max(sizes[bucket], line.text.length)
  })
  const max = Math.max(1, ...sizes)
  return sizes.map(size => 5 + Math.round(25 * Math.sqrt(size / max)))
}

export function TranscriptStrip({ lines, index, select }: Props) {
  const bars = useMemo(() => lengths(lines), [lines])
  if (!lines.length) return null
  const last = lines.length - 1
  const current = Math.min(index, last)
  const line = lines[current]
  const position = current + 1 + ' из ' + lines.length
  const speaker = line.speaker === 'user' ? 'Собеседник' : 'Менеджер'
  const time = timestamp(line.ms)
  const active = Math.floor(current * bars.length / lines.length)
  return <div className="transcript-strip" role="group" aria-label="Контекст разговора">
    <div className="strip-controls">
      <button type="button" aria-label="Предыдущая реплика" disabled={!current} onClick={() => select(current - 1)}>
        <ChevronLeft size={17} />
      </button>
      <div className="strip-track" title="Высота показывает длину текста реплики">
        <div aria-hidden="true">
          {bars.map((height, i) => <i key={i} data-current={active === i} style={{ height }} />)}
        </div>
        <input type="range" min={0} max={last} value={current} disabled={!last}
          style={{ '--turn-size': 100 / lines.length + '%' } as CSSProperties}
          aria-label="Реплика разговора" aria-valuetext={position + ', ' + time + ', ' + speaker}
          onChange={e => select(e.target.valueAsNumber)} />
      </div>
      <button type="button" aria-label="Следующая реплика" disabled={current === last} onClick={() => select(current + 1)}>
        <ChevronRight size={17} />
      </button>
    </div>
    <div className="strip-caption" aria-live="polite" aria-atomic="true">
      <strong>{speaker}</strong><span>{time}</span><small>Реплика {position}</small>
      <div key={current}>{line.text}</div>
    </div>
  </div>
}
