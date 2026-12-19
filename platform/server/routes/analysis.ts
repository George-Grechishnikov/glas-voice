import { existsSync } from 'node:fs'
import { z } from 'zod'
import { one, snapshot } from '../store.ts'
import { ensure, allowCloudAnalysis } from '../domain.ts'
import { analysisKey, current, audioPath } from '../dialer.ts'
import { recover } from '../transcript.ts'
import { analyze } from '../analysis.ts'
import { saveReanalysis } from '../reanalysis.ts'
import { repeatLocalReview, reviewAfterCall } from '../local-review.ts'
import { analyzeYandex } from '../yandex-analysis.ts'
import { ident } from './http.ts'
import type { ReviewJobs } from '../review-jobs.ts'
import type { FastifyInstance } from 'fastify'

export function registerAnalysis(app: FastifyInstance, analyzing: ReviewJobs) {
  // Preview uses the local extractor without saving, calling providers or scheduling.
  app.get('/api/calls/:id/preview', async req => {
    const { id } = ident.parse(req.params)
    const call = await one('calls', id)
    ensure(call.ended && call.giga && call.source === 'platform' && call.status === 'answered' &&
      call.result?.refusal === 'active' && call.transcript.length, 'Для проверки нужен завершённый разговор.', 409)
    const cfg = await snapshot(call.campaignId, call.version)
    const draft = reviewAfterCall(cfg, call)
    ensure(draft.analysis.status === 'completed', 'Локальный разбор не завершился.', 422)
    return { ...draft, analysisAt: call.analysisAt ?? null }
  })

  app.post('/api/calls/:id/local-review', async req => {
    const { id } = ident.parse(req.params)
    const { analysisAt } = z.strictObject({ analysisAt: z.string().nullable() }).parse(req.body)
    ensure(!analyzing.size && !current(), 'Дождитесь окончания обработки текущего разговора.', 409)
    return analyzing.run(id, async () => {
      const call = await one('calls', id)
      return await repeatLocalReview(call, analysisAt, audioPath(call), () => !!current())
    })
  })

  app.post('/api/calls/:id/analyze', async req => {
    const { id } = ident.parse(req.params)
    const { analysisAt, partial, provider } = z.strictObject({
      consent: z.literal(true), analysisAt: z.string().nullable(),
      partial: z.boolean().default(false), provider: z.enum(['openai', 'yandex']).default('openai')
    }).parse(req.body)
    return analyzing.run(id, async () => {
      const c = await one('calls', id)
      allowCloudAnalysis(c, provider)
      ensure(c.ended && c.contactId && c.source === 'platform' && c.status === 'answered' && c.transcript.some(l => l.speaker === 'user'), 'Нет реплик собеседника')
      ensure(c.transcriptState && c.recording && existsSync(audioPath(c)), 'Для сверки нужна исходная запись')
      const incomplete = !c.transcriptState.complete
      ensure(partial === incomplete, 'Статус проверки изменился. Откройте звонок заново.', 409)
      if (incomplete) ensure(c.analysis?.status !== 'completed' && !c.result?.items.length && !c.result?.stageId &&
        !c.result?.callbackAt && !Object.values(c.result?.fields ?? {}).some(f => f.value != null),
        'Предварительный разбор уже есть. Сначала проверьте запись и пропуски.', 409)
      ensure(c.result?.action === 'manager_review' && c.result.refusal === 'active' && !c.edited, 'Повторный разбор этой карточки недоступен')
      ensure((c.analysisAt ?? null) === analysisAt && (await one('contacts', c.contactId)).lastCallId === id, 'Обновите карточку контакта', 409)
      const cfg = await snapshot(c.campaignId, c.version)
      const key = c.yandexOnly ? '' : analysisKey()
      ensure(c.yandexOnly || key, 'Не настроен доступ к разбору', 503)
      const before = JSON.stringify(c.transcriptState)
      if (c.transcriptState.secondStatus !== 'processed' || c.transcriptState.local !== 'processed') {
        await recover(c, audioPath(c), new AbortController().signal)
      }
      const unchanged = async () => {
        const current = await one('calls', id)
        return current.analysisAt === c.analysisAt && !current.edited && JSON.stringify(current.transcriptState) === before &&
          (await one('contacts', c.contactId!)).lastCallId === id
      }
      ensure(await unchanged(), 'Запись изменилась во время локальной проверки', 409)
      const run: Pick<typeof c, 'analysis'> = {}
      const attempt = c.yandexOnly ? await analyzeYandex(cfg, c, undefined, r => { run.analysis = r })
        : await analyze(cfg, c, key, undefined, r => { run.analysis = r })
      ensure(run.analysis?.status === 'completed', attempt.reason, 422)
      return await saveReanalysis(cfg, c, before, attempt, run.analysis)
    })
  })
}
