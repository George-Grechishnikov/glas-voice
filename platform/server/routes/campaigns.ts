import { createDraft, creationInput, ensureAvailableName, nameKey, templateCatalog } from '../campaign-creation.ts'
import { z } from 'zod'
import { pool, one, write, put, version, snapshot, readState } from '../store.ts'
import { ensure, ensureVoice, Problem, validate, knowledgeSchema } from '../domain.ts'
import { voiceStatus } from '../telephony.ts'
import { searchKB, validateTools } from '../tools.ts'
import { type Config } from '../../shared.ts'
import { blockedNumbers, workPlan } from '../../work-plan.ts'
import { ident } from './http.ts'
import type { FastifyInstance } from 'fastify'

// Call inside write() so concurrent tabs cannot both reserve the same name.
// Version zero has no published name. Its initial config can predate a rename.
async function checkName(q: Pick<typeof pool, 'query'>, name: string, exclude: string) {
  const { rows } = await q.query<{ draft: string | null, published: string | null }>(
    `SELECT doc#>>'{draft,name}' AS draft,
      CASE WHEN (doc->>'version')::int > 0 THEN doc#>>'{config,name}' END AS published
    FROM campaigns WHERE id <> $1`, [exclude])
  ensureAvailableName(name, rows)
}

function safeTools(c: Config) {
  try { validateTools(c) }
  catch (e) { throw new Problem(e instanceof Error ? e.message : 'Неверные настройки инструментов') }
}

export function registerCampaigns(app: FastifyInstance) {
  app.get('/api/campaigns/:id/work-plan', async req => {
    const { id } = ident.parse(req.params)
    // Compute the global stop list and this campaign's plan from one committed
    // snapshot. No queue mutation, line probe or external request on reads.
    const state = await readState()
    const campaign = state.campaigns.find(c => c.id === id)
    ensure(campaign, 'Кампания не найдена', 404)
    const bans = blockedNumbers(state.contacts, state.calls)
    const contacts = state.contacts.filter(c => c.campaignId === id)
    const calls = state.calls.filter(c => c.campaignId === id)
    const now = Date.now()
    // Do not spread internal objects into this automation contract. The reason
    // is a plan label, never a transcript, CRM note or raw conversation result.
    const items = workPlan(campaign, contacts, calls, bans, now).map(item => ({
      id: item.id, kind: item.kind, owner: item.owner, contactId: item.contactId,
      callId: item.callId, dueAt: item.dueAt, reason: item.reason, priority: item.priority
    }))
    return { schemaVersion: 1, campaignId: id, version: campaign.version, generatedAt: new Date(now).toISOString(), items }
  })

  app.get('/api/campaigns/:id/versions', async req => {
    const { id } = ident.parse(req.params)
    return (await pool.query('select number,published from versions where campaign=$1 order by number desc', [id])).rows
  })

  app.get('/api/campaigns/:id/versions/:version', async req => {
    const { id, version } = ident.extend({ version: z.coerce.number().int().positive() }).parse(req.params)
    return snapshot(id, version)
  })

  app.get('/api/campaign-templates', async () => templateCatalog())

  app.post('/api/campaigns', async req => {
    const input = creationInput.parse(req.body)
    return write(async q => {
      const source = input.template === 'copy' && input.copyFrom
        ? await one('campaigns', input.copyFrom, q) : undefined
      const next = createDraft(input, source)
      await checkName(q, next.draft.name, next.id)
      await put('campaigns', next, q)
      return next
    })
  })

  app.post('/api/campaigns/:id/save', { bodyLimit: 16 * 1024 * 1024 }, async req => {
    const { id } = ident.parse(req.params)
    const b = z.object({ config: z.unknown(), updated: z.string(), publish: z.boolean() }).parse(req.body)
    const config = validate(b.config, b.publish)
    if (b.publish) safeTools(config)
    return write(async q => {
      const c = await one('campaigns', id, q)
      ensure(c.updated === b.updated, 'Кампания изменилась в другом окне. Сверьте правки перед сохранением.', 409)
      if (nameKey(config.name) !== nameKey(c.draft.name)) await checkName(q, config.name, c.id)
      c.draft = config
      // The timestamp doubles as an optimistic revision. Two saves within
      // the same millisecond must not share the same token.
      c.updated = new Date(Math.max(Date.now(), Date.parse(c.updated) + 1)).toISOString()
      c.dirty = !b.publish
      if (b.publish) {
        c.config = config; c.version++
        await version(c, q)
        await q.query("update contacts set doc=(doc-'authorizedVersion') || jsonb_build_object('paused',true) where doc->>'campaignId'=$1 and doc ? 'authorizedVersion'", [c.id])
      }
      await put('campaigns', c, q)
      return c
    })
  })

  app.post('/api/search', { bodyLimit: 16 * 1024 * 1024 }, async req => {
    const b = z.object({ config: z.object({ knowledge: knowledgeSchema }), query: z.string().max(320) }).parse(req.body)
    try { return { hits: searchKB(b.config as Config, b.query) } } catch (e) { throw new Problem(e instanceof Error ? e.message : 'Проверьте справочник') }
  })

  app.post('/api/campaigns/:id/pause', async req => {
    const { id } = ident.parse(req.params)
    const b = z.strictObject({ paused: z.boolean(), version: z.number().int().nonnegative() }).parse(req.body)
    return write(async q => {
      const c = await one('campaigns', id, q)
      ensure(c.version === b.version, 'Версия кампании изменилась. Обновите страницу и повторите действие.', 409)
      // Only gate the scheduler. Do not edit the draft or grant contact permissions.
      if (c.paused !== b.paused) {
        if (!b.paused) ensureVoice(c.config, voiceStatus())
        c.paused = b.paused
        await put('campaigns', c, q)
      }
      return c
    })
  })
}
