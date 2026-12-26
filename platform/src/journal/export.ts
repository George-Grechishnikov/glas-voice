import { contactForCall } from '../../contact-state.ts'
import type { Call, Campaign, Contact } from '../../shared.ts'
import { actionText } from '../activity.ts'
import { analysisStatus } from '../analysis-status.ts'
import { csvCell, refusalText } from '../position-export.ts'
import { callStatus, day, time } from './presentation.ts'

// One row per call in the displayed order, independent of how many goods were
// discussed. Only include the dialled number, not the rest of the contact file.
export function journalCSV(calls: Call[], campaign: Campaign, contacts: ReadonlyMap<string, Contact>) {
  const config = campaign.config
  const zone = config.phone.timezone
  const stamp = (iso: string) => day(iso, zone, { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + time(iso, zone, true)
  const header = [
    'ID звонка', 'Кампания', 'Начало (' + zone + ')', 'Длительность, с', 'Контакт', 'Телефон',
    'Статус вызова', 'Запись', 'Анализ', 'Этап по итогу звонка', 'Действие', 'Отказ', 'Позиций',
    'Перезвон (' + zone + ')'
  ]
  const rows = calls.map(call => {
    const result = call.result
    const stages = call.schema?.stages ?? config.stages
    return [
      call.id, config.name, stamp(call.started), Math.floor(call.durationMs / 1000),
      contactForCall(call, contacts)?.company || call.company, call.phone, callStatus(call),
      call.recording ? 'Да' : 'Нет', analysisStatus(call)?.label,
      stages.find(stage => stage.id === result?.stageId)?.label,
      result && actionText[result.action],
      result?.conversationDeclined ? 'Отказ от разговора' : result && refusalText[result.refusal],
      result?.items.length, result?.callbackAt && stamp(result.callbackAt)
    ]
  })
  return '\uFEFF' + [header, ...rows].map(row => row.map(csvCell).join(';')).join('\r\n')
}

export function downloadJournal(calls: Call[], campaign: Campaign, contacts: ReadonlyMap<string, Contact>) {
  const file = new Blob([journalCSV(calls, campaign, contacts)], { type: 'text/csv;charset=utf-8' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = 'glas-journal-' + campaign.id + '.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
