import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { withCallback, clearPlan } from '../follow-up.ts'
import { z } from 'zod'
import { one, write, put, snapshot } from '../store.ts'
import { ensure, now } from '../domain.ts'
import { current, audioPath } from '../dialer.ts'
import { checkedResult, mergeLines, unlocated } from '../transcript.ts'
import { verifyResult } from '../analysis.ts'
import { preserveRefusal, syncReviewedContact } from '../reanalysis.ts'
import { reviewAfterCall } from '../local-review.ts'
import { forgetChangedTranscript } from '../training.ts'
import { ident } from './http.ts'
import type { ReviewJobs } from '../review-jobs.ts'
import type { FastifyInstance } from 'fastify'

const common = { ms: z.number().int().nonnegative(), listened: z.literal(true) }
const correction = z.union([
  z.strictObject({ ...common, index: z.number().int().nonnegative(), text: z.string().trim().max(4000), background: z.boolean().default(false) }),
  z.strictObject({ ...common, speaker: z.enum(['user', 'assistant']), before: z.string().min(1), text: z.string().trim().min(1).max(4000) })
])

const factEdit = z.strictObject({
  value: z.union([z.string().max(500), z.number(), z.boolean(), z.null()]),
  quote: z.string().max(1500).optional(),
  ms: z.number().nonnegative().optional(),
  confirmedMs: z.number().nonnegative().optional(),
  toolCallId: z.string().optional()
})
const fieldCorrection = z.strictObject({
  itemId: z.string().min(1).nullable(),
  field: z.string().min(1),
  fact: factEdit,
  // The previous fact is a comparison token, never a source of CRM data.
  previousFact: z.record(z.string(), z.unknown()).nullable(),
  analysisAt: z.string().nullable()
})

export function registerCorrections(app: FastifyInstance, analyzing: ReviewJobs) {
  app.post('/api/calls/:id/gap', async req => {
    const { id } = ident.parse(req.params)
    const b = correction.parse(req.body)
    return write(async q => {
      const c = await one('calls', id, q)
      ensure(!analyzing.has(id), 'Дождитесь завершения разбора', 409)
      ensure(c.ended && c.source === 'platform' && c.recording && existsSync(audioPath(c)) && c.transcriptState && c.contactId && c.result, 'Нужен завершённый разговор с аудио')
      const person = await one('contacts', c.contactId, q)
      const latest = person.lastCallId === c.id
      ensure(!current(), 'Дождитесь завершения звонка', 409)
      await q.query('insert into revisions(call_id,doc) values($1,$2)', [id, { transcript: c.transcript, transcriptState: c.transcriptState, result: c.result, analysis: c.analysis, analysisAt: c.analysisAt }])
      await forgetChangedTranscript(c, q)
      if ('before' in b) {
        const found = c.transcript.filter(l => l.speaker === b.speaker && l.ms === b.ms && l.text === b.before)
        ensure(found.length === 1, 'Реплика изменилась. Обновите журнал.', 409)
        const line = found[0]
        line.text = b.text
        line.source = 'reviewed'
        if (b.speaker === 'user' && c.metrics.transcriptTailMs === b.ms)
          c.transcriptState.complete = c.transcriptState.gaps.every(g => g.reviewed) && !unlocated(c)
        if (c.analysis) c.analysis.mentions = c.analysis.mentions.filter(m => m.ms !== b.ms || line.speaker !== 'user' || line.text.includes(m.quote))
      } else {
        ensure(b.background ? !b.text : !!b.text, 'Укажите дословный текст или отметьте отсутствие слов')
        const gap = c.transcriptState.gaps[b.index]
        ensure(gap && !gap.reviewed && gap.ms === b.ms, 'Фрагмент уже проверен или изменился', 409)
        if (b.background) gap.background = true
        else c.transcript = mergeLines(c.transcript, [{ speaker: gap.speaker, ms: gap.ms, text: b.text, source: 'reviewed' }])
        gap.reviewed = true
        c.transcriptState.complete = c.transcriptState.gaps.every(g => g.reviewed) && !unlocated(c)
      }
      const config = await snapshot(c.campaignId, c.version, q)
      const before = c.result
      // A corrected transcript invalidates local draft associations, including
      // cross-turn price links. Rebuild them inside this same transaction.
      const refreshed = c.giga && !c.edited && before.refusal === 'active' && c.analysis?.model === 'local-evidence-v1' ?
        reviewAfterCall(config, c) : undefined
      if (refreshed) {
        c.analysis = refreshed.analysis
        c.analysisAt = now()
      }
      const checked = preserveRefusal(before, refreshed?.result ?? verifyResult(config, c, before))
      c.result = withCallback(config, c, {
        ...checked, action: 'manager_review', callbackAt: null,
        reason: checked.refusal !== 'active' || checked.conversationDeclined ? checked.reason : c.transcriptState.complete ?
          'Текст сверен. Повторно проверьте условия и источники.' : 'Остались непроверенные фрагменты.'
      })
      delete c.result.acceptance
      if (!refreshed && c.analysis) {
        delete c.analysis.priceCandidates
        delete c.analysis.gapPriceConflicts
      }
      if (latest && person.planOverride !== id) clearPlan(person)
      await put('calls', c, q)
      await syncReviewedContact(config, person, c, q)
      return { ok: true }
    })
  })

  app.post('/api/calls/:id/correct', async req => {
    const { id } = ident.parse(req.params)
    const b = fieldCorrection.parse(req.body)
    return write(async q => {
      const c = await one('calls', id, q)
      ensure(!analyzing.has(id), 'Дождитесь завершения разбора.', 409)
      ensure(c.ended && c.result && c.contactId, 'Для исправления нужен завершённый разговор')
      const config = await snapshot(c.campaignId, c.version, q)
      const field = config.fields.find(f => f.id === b.field && f.scope === (b.itemId ? 'item' : 'contact'))
      ensure(field, 'Поле отсутствует в версии звонка')
      const person = await one('contacts', c.contactId, q)
      ensure(person.lastCallId === id, 'У контакта уже есть более свежий звонок', 409)
      const target = b.itemId ? c.result.items.find(i => i.itemId === b.itemId)?.fields : c.result.fields
      ensure(target && (c.analysisAt ?? null) === b.analysisAt && isDeepStrictEqual(target[field.id] ?? null, b.previousFact),
        'Результат изменился. Откройте карточку заново и проверьте значение.', 409)
      await q.query('insert into revisions(call_id,doc) values($1,$2)', [id, c.result])
      target[field.id] = b.fact
      const corrected = withCallback(config, c, checkedResult(c, preserveRefusal(c.result, verifyResult(config, c, c.result))))
      const checked = b.itemId ? corrected.items.find(i => i.itemId === b.itemId)?.fields : corrected.fields
      ensure(checked?.[field.id]?.value === b.fact.value,
        ['price', 'delivered_price'].includes(field.id) ? 'Сверьте партию, сумму и единицу веса с репликой продавца.' : 'Нет подтверждения этого значения в указанном источнике. Для чисел нужна устная сверка.')
      // Editing one item cannot remove or change a neighbouring offer.
      ensure(c.result.items.every(it => {
        if (it.itemId === b.itemId) return true
        const other = corrected.items.find(x => x.itemId === it.itemId)
        return other && Object.entries(it.fields).every(([k, f]) => other.fields[k]?.value === f.value)
      }), 'Проверка затронула другую позицию. Изменения не сохранены.', 409)
      c.result = corrected; c.edited = true
      delete c.result.acceptance
      if (c.analysis) {
        delete c.analysis.priceCandidates
        delete c.analysis.gapPriceConflicts
      }
      if (person.planOverride !== id) {
        person.nextAction = corrected.action
        if (!['schedule_date', 'callback_evening', 'retry'].includes(corrected.action) || corrected.refusal !== 'active') person.scheduled = null
        if (!person.scheduled && ['schedule_date', 'callback_evening', 'retry'].includes(corrected.action)) person.nextAction = 'manager_review'
        person.paused = true; delete person.authorizedVersion
      }
      await put('calls', c, q)
      await syncReviewedContact(config, person, c, q)
      return { ok: true }
    })
  })
}
