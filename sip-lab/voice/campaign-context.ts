import type { Options, TurnPlan } from './campaign-contract.ts'
import { isPause } from './hesitations.ts'
import { companyQuestion, lastSpokenQuestion, recipientQuestion } from './intro-state.ts'
import type { Transcript } from './transcript.ts'

// One context per call. Keep the company name local to the synthesizer.
// Only the contextual projection is redacted. CRM retains the original lines.
export function campaignContext(
  opts: Pick<Options, 'turnFocus' | 'turnGuidance'>,
  verify: boolean,
  notice?: string
) {
  const named = verify ? companyQuestion.exec(lastSpokenQuestion(notice ?? '')) : null
  const name = named && new RegExp(
    '(?<!\\p{L})' + named[1].replace(/[её]/giu, '[её]').replace(/ +/gu, '\\s+') + '(?!\\p{L})',
    'giu'
  )
  const counters = {
    contextTurns: 0, styleMatches: 0, subjectMatches: 0,
    unclearLists: 0, styleHints: 0, guardedTurns: 0
  }
  let priorSupplier = ''

  function withoutContact(text: string) {
    if (!verify) return text
    const clean = name ? text.replace(name, '[название скрыто]') : text
    return clean.replace(/\+?\d(?:[ ().-]*\d){6,}/gu, '[номер скрыт]')
  }

  function projection(captions: Pick<Transcript, 'dialogueLines'>) {
    return captions.dialogueLines()
      .filter(line => line.speaker !== 'assistant' || !isPause(line.text))
      .map(line => verify ? { ...line, text: withoutContact(line.text) } : line)
      .sort((a, b) => a.ms - b.ms)
  }

  function countGuard(plan?: TurnPlan) {
    const protect = plan?.guard
    if (!protect) return
    // A reply may be synthesized in several chunks. Count the turn only once.
    let counted = false
    return (phrase: string) => {
      const selected = protect(phrase)
      if (plan.blocked && !counted) {
        counters.guardedTurns++
        counted = true
      }
      return selected
    }
  }

  function select(
    latest: string,
    lastQuestion: string,
    captions: Pick<Transcript, 'dialogueLines'>,
    disclosed: boolean,
    allowPlan: boolean
  ) {
    const plan = allowPlan ? opts.turnFocus?.(
      latest, withoutContact(lastQuestion), priorSupplier, projection(captions),
      disclosed, verify ? (named ? 'company' : true) : undefined
    ) : undefined
    if (plan?.move) counters.contextTurns++
    if (plan?.shape) counters.styleMatches++
    if (plan?.subject) counters.subjectMatches++
    if (plan?.styleHint) counters.styleHints++
    if (plan?.move === 'recoverList') counters.unclearLists++
    const guide = plan ? undefined : opts.turnGuidance?.(latest, lastQuestion)
    const guard = countGuard(plan)
    if (!plan?.localReply) priorSupplier = latest
    return { plan, guide, guard }
  }

  return {
    select,
    withoutContact,
    resetSupplier() { priorSupplier = '' },
    localReply(text?: string) { return named ? text?.replace(recipientQuestion, named[0]) : text },
    metrics() { return counters.contextTurns ? { ...counters } : {} }
  }
}
