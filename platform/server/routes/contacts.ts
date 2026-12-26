import { z } from 'zod'
import { blockedNumber, pauseNumber, one, write, put } from '../store.ts'
import { ensure, inWindow, ensureGiga, ensureVoice, readContacts } from '../domain.ts'
import { voiceStatus } from '../telephony.ts'
import { current } from '../dialer.ts'
import { applyContactPlan, planInput } from '../contact-stage.ts'
import { ident } from './http.ts'
import type { ReviewJobs } from '../review-jobs.ts'
import type { FastifyInstance } from 'fastify'

const contactUpload = z.union([
  z.strictObject({ csv: z.string().max(5000000), apply: z.boolean() }),
  z.strictObject({
    rows: z.array(z.strictObject({
      line: z.number().int().min(1).max(1048576), name: z.string().max(200), phones: z.array(z.string().max(256)).max(20)
    })).min(1).max(20000), apply: z.boolean()
  })
])

export function registerContacts(app: FastifyInstance, analyzing: ReviewJobs) {
  app.post('/api/campaigns/:id/import', async req => {
    const { id } = ident.parse(req.params)
    const body = contactUpload.parse(req.body)
    return write(async q => {
      await one('campaigns', id, q)
      const existing = (await q.query("select doc->>'phone' as phone, doc->'alternatePhones' as others from contacts where doc->>'campaignId'=$1", [id]))
        .rows.flatMap(r => [r.phone, ...(r.others ?? [])])
      const { contacts, ...summary } = readContacts('csv' in body ? body.csv : body.rows, id, existing)
      if (body.apply && contacts.length) {
        await q.query(`insert into contacts(id,doc) select value->>'id',value from jsonb_array_elements($1::jsonb) on conflict do nothing`, [JSON.stringify(contacts)])
      }
      return { count: contacts.length, ...summary, sample: contacts.slice(0, 5) }
    })
  })

  app.post('/api/contacts/:id/note', async req => {
    const { id } = ident.parse(req.params)
    const { previous, text } = z.strictObject({
      previous: z.string().max(2000),
      text: z.string().trim().max(2000).refine(value => !value.includes('\0'))
    }).parse(req.body)
    return write(async q => {
      const contact = await one('contacts', id, q)
      ensure((contact.managerNote ?? '') === previous, 'Заметка уже изменилась. Обновите карточку.', 409)
      if (text) contact.managerNote = text
      else delete contact.managerNote
      await put('contacts', contact, q)
      return { ok: true }
    })
  })

  app.post('/api/contacts/:id/plan', async req => {
    const { id } = ident.parse(req.params)
    const b = planInput.parse(req.body)
    return write(async q => {
      const c = await one('contacts', id, q)
      const campaign = await one('campaigns', c.campaignId, q)
      if (c.lastCallId) ensure(!analyzing.has(c.lastCallId) && current() !== c.lastCallId,
        'Дождитесь окончания обработки звонка.', 409)
      if (b.stageId === 'nontarget') ensure(!current(), 'Дождитесь окончания звонка.', 409)
      const last = c.lastCallId ? await one('calls', c.lastCallId, q) : undefined
      if (last) ensure(last.ended, 'Дождитесь окончания звонка.', 409)
      const job = applyContactPlan(c, b, campaign, last, await blockedNumber(c.phone, q))
      if (b.scheduled) {
        if (b.authorizeCallback) {
          ensure(job && job.callId === c.lastCallId && job.callId === b.callId && b.previous !== undefined && c.phone === 'sip:labuser' &&
            job.voice && (job.route === 'giga' || job.route === 'giga-speechkit'), 'Нужен запрос на перезвон с внутренней линии GigaChat.', 409)
          const source = last
          ensure(source, 'Исходный разговор не найден.', 409)
          ensure(source.ended && source.giga && source.profile === job.voice && source.version === b.version && campaign.version === b.version &&
            source.result?.refusal === 'active' && !source.result.conversationDeclined && source.contactId === c.id && source.campaignId === campaign.id &&
            !!source.gigaSpeechkit === (job.route === 'giga-speechkit'), 'Версия или маршрут разговора изменились.', 409)
          ensure(!campaign.paused && c.attempts < campaign.config.phone.attempts, 'Кампания на паузе или достигнут лимит попыток.', 409)
          ensure(inWindow(campaign.config, new Date(b.scheduled)), 'Выберите время в рабочем окне кампании.')
          ensureGiga(voiceStatus(), 'due', job.route === 'giga-speechkit', true)
          ensureVoice({ ...campaign.config, phone: { ...campaign.config.phone, voice: job.voice } }, voiceStatus())
          c.callbackJob = { ...job, hold: undefined }
          c.authorizedVersion = campaign.version
          c.paused = false
        }
      }
      await put('contacts', c, q)
      if (b.stageId === 'nontarget') await pauseNumber(c.phone, q)
      return c
    })
  })
}
