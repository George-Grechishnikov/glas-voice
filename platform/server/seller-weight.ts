import { recognitionConflicts, type Fact } from '../shared.ts'
import type { EvidenceText } from './analysis-field.ts'
import { compareReadings, norm, tradeNumbers } from './analysis-language.ts'
import { currentLot, lotReference } from './analysis-lot.ts'
import { cropMentions } from '../language/crops.ts'

const distinction = /(?:ещ[её] одн|друг\p{L}* парти|отдельн|суммарн|итого|вместе|всего|из них|вместо|втор\p{L}* парти)/u
const uncertain = /(?:^|[^\p{L}])(?:примерно|порядка|или|около|наверно|до|может|не|нет|если|больше|меньше|минимум|максимум|сотня|от|за|на)(?=\s*\d| [а-я-]+ тонн)/u

// Two independent statements by the same seller, both with tonnes, are
// stronger than an assistant repeating a number. The second quote is
// attached to the first, without inventing a yes or a readback time.
export function repeatedWeight(call: EvidenceText, index: number, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const lines = call.transcript
  const blocked = new Set([...recognitionConflicts(call), ...compareReadings(call)].map(d => d.ms))
  function stated(i: number) {
    const line = lines[i]
    if (line.speaker !== 'user' || line.source === 'local' || line.text.includes('?') ||
        line.ms === call.metrics.transcriptTailMs || blocked.has(line.ms)) return false
    const text = norm(line.text)
    if (uncertain.test(text) || distinction.test(text) || /(?:^|\s)(?:не|нет|еще|либо|или|около|вроде|примерно|плюс|минус)(?!\p{L})/u.test(text)) return false
    const match = lotReference(text, undefined, own, anchors)
    if (match === false || match === undefined && (cropMentions(text).length || !currentLot(lines, i, own, anchors))) return false
    const numbers = tradeNumbers(text)
    const weights = numbers.filter(n => n.role === 'volume')
    return weights.length === 1 && weights[0].unit === 't' && weights[0].value === proof.value &&
      numbers.every(n => !n.shorthand && !n.superseded && ['volume', 'price', 'percent'].includes(n.role))
  }

  if (proof.quote !== lines[index].text.trim() || !stated(index)) return
  let exchange = false
  for (let i = index - 1; i >= 0; i--) {
    const other = lines[i]
    if (other.source === 'local' || distinction.test(norm(other.text)) ||
        lotReference(other.text, undefined, own, anchors) === false) return
    if (other.speaker === 'assistant') {
      exchange = true
      continue
    }
    if (!tradeNumbers(other.text).some(n => n.role === 'volume')) continue
    if (!exchange || !stated(i) || other.ms >= lines[index].ms ||
        call.transcriptState?.gaps.some(g => g.speaker === 'user' && !g.reviewed && g.proposal &&
          g.ms < lines[index].ms && g.endMs > other.ms)) return
    return { ...proof, related: [{ ms: other.ms, quote: other.text.trim() }] }
  }
}
