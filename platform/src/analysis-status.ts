import type { AnalysisProgress, Call, Contact } from '../shared.ts'
import { reviewEntry } from './review-model.ts'

// Some calls skip stages. Only report work the server says is underway.
export const analysisStage: Record<AnalysisProgress['stage'], string> = {
  recording: 'Сохраняем запись',
  transcript: 'Распознаём речь',
  verification: 'Сверяем реплики с записью',
  extraction: 'Извлекаем данные для CRM',
  saving: 'Сохраняем результат'
}

type Snapshot = Pick<Call, 'ended' | 'status' | 'source' | 'analysisProgress' | 'analysis' | 'result' | 'error'>

// A manager_review action alone says nothing about missing values. Use
// the same rules as CRM, once per immutable call snapshot, including export.
const openQuestions = new WeakMap<Call, boolean>()
function hasQuestions(call: Call) {
  const cached = openQuestions.get(call)
  if (cached !== undefined) return cached
  const { id: key, company, phone, result } = call
  const { checks, gaps } = reviewEntry({ key, company, phone, call, result }, [])
  const has = checks.length > 0 || gaps.length > 0
  openQuestions.set(call, has)
  return has
}

export function analysisStatus(call: Snapshot | Call) {
  if (call.analysisProgress) return { state: 'pending', label: call.ended ? 'Повторный анализ' : 'Идёт анализ' }
  if (!call.ended || call.status !== 'answered' || call.source !== 'platform') return
  if (call.analysis?.status === 'failed') return { state: 'failed', label: 'Ошибка анализа' }
  if (call.result?.refusal === 'refused_do_not_call') return { state: 'blocked', label: 'Не звонить' }
  if (call.result?.refusal === 'refused_non_target') return { state: 'blocked', label: 'Нецелевой контакт' }
  if (call.result?.conversationDeclined) return { state: 'declined', label: 'Отказ от разговора' }
  if (call.result && 'transcript' in call && hasQuestions(call)) return { state: 'review', label: 'Есть вопросы' }
  if (call.analysis?.status === 'completed' && call.result && !call.error && !call.analysis.localBackup)
    return { state: 'done', label: 'Анализ завершён' }
}

// The call and its contact are committed together. An older recording,
// interrupted job or in-memory draft cannot announce a contact update.
export function crmNotice(call: Snapshot & Pick<Call, 'id' | 'contactId'>,
  contacts: ReadonlyArray<Pick<Contact, 'id' | 'lastCallId' | 'result'>>) {
  if (!call.ended || call.analysisProgress || call.analysis?.status !== 'completed' ||
      call.analysis.localBackup || !call.result || call.error) return
  if (!contacts.some(c => c.id === call.contactId && c.lastCallId === call.id && c.result)) return
  const status = analysisStatus(call)
  if (!status) return
  return status.state === 'done' ? 'CRM обновлена' : 'CRM обновлена · ' + status.label
}
