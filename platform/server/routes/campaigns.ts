import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { pool, one, write, put, version, snapshot } from '../store.ts'
import { ensure, ensureVoice, Problem, agro, campaign, validate, knowledgeSchema } from '../domain.ts'
import { voiceStatus } from '../telephony.ts'
import { searchKB, validateTools } from '../tools.ts'
import { defaultVoice, isCampaignVoice, type Config } from '../../shared.ts'
import { ident } from './http.ts'
import type { FastifyInstance } from 'fastify'

function safeTools(c: Config) {
  try { validateTools(c) }
  catch (e) { throw new Problem(e instanceof Error ? e.message : 'Неверные настройки инструментов') }
}

export function registerCampaigns(app: FastifyInstance) {
  app.get('/api/campaigns/:id/versions', async req => {
    const { id } = ident.parse(req.params)
    return (await pool.query('select number,published from versions where campaign=$1 order by number desc', [id])).rows
  })

  app.get('/api/campaigns/:id/versions/:version', async req => {
    const { id, version } = ident.extend({ version: z.coerce.number().int().positive() }).parse(req.params)
    return snapshot(id, version)
  })

  app.post('/api/campaigns', async req => {
    const b = z.object({ name: z.string().trim().min(1).max(100), template: z.enum(['agro', 'procurement', 'empty', 'copy']), copyFrom: z.string().optional() }).parse(req.body)
    return write(async q => {
      const c = b.template === 'copy' ? (await one('campaigns', b.copyFrom ?? '', q)).draft :
        b.template === 'procurement' ? validate(JSON.parse(readFileSync(join(import.meta.dirname, '../procurement.json'), 'utf8'))) : agro()
      if (b.template === 'empty') Object.assign(c, { goal: '', instructions: '', manager: 'Голосовой помощник', fields: [], rules: [], stages: [] })
      if (!isCampaignVoice(c.phone.voice)) c.phone.voice = defaultVoice
      c.name = b.name
      if (b.template === 'copy') c.tools.forEach(t => t.enabled = false)
      const next = campaign(c, 0)
      next.paused = false
      next.config = { ...next.draft }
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
      ensure(c.updated === b.updated, 'Кампания изменилась в другом окне. Обновите страницу.', 409)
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
