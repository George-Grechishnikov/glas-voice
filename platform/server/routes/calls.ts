import { createReadStream, existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { byteRange, isolatedWave } from '../recording.ts'
import { z } from 'zod'
import { one, write, snapshot } from '../store.ts'
import { ensure, dialRequest } from '../domain.ts'
import { stop, startCall, current, audioPath } from '../dialer.ts'
import { styleAvailable } from '../live-conversation.ts'
import { changeSchema, eligible, readBook, review, reviewTurns, saveBook } from '../training.ts'
import { ident } from './http.ts'
import type { FastifyInstance } from 'fastify'

export function registerCalls(app: FastifyInstance) {
  app.post('/api/campaigns/:id/dial', async req => {
    const { id } = ident.parse(req.params)
    const b = dialRequest(req.body)
    return startCall({
      campaignId: id,
      request: b.requestId,
      transport: b.transport,
      kind: b.automatic ? 'auto' : 'once',
      version: b.version,
      speechkit: b.speechkit,
      yandexOnly: b.yandexOnly,
      yandexAnalysis: !!b.yandexAnalysisConsent,
      gigaVoice: b.gigaVoice,
      callbackOptIn: !!b.callbackConsent,
      retryOptIn: !!b.retryConsent
    })
  })

  app.post('/api/calls/:id/stop', async req => { stop(ident.parse(req.params).id); return { ok: true } })

  app.route({
    method: ['GET', 'POST'], url: '/api/calls/:id/training', bodyLimit: 1024, handler: async req => {
      const { id } = ident.parse(req.params)
      const change = req.method === 'POST' ? changeSchema.parse(req.body) : undefined
      return write(async q => {
        const c = await one('calls', id, q)
        const available = eligible(c) && existsSync(audioPath(c)) && styleAvailable(await snapshot(c.campaignId, c.version, q))
        if (!available) {
          ensure(!change, 'Для этого звонка обучение недоступно.', 409)
          return { available: false, turns: [], reason: 'Доступно для записанных звонков по стандартному сценарию «Агроцентр» со SpeechKit или GigaAM.' }
        }
        if (change) ensure(!current(), 'Дождитесь окончания звонка.', 409)
        const book = await readBook(c, q)
        const result = review(book, c, change)
        if (change) await saveBook(c, q, book)
        const related = await q.query(`select doc from calls where doc->>'campaignId'=$1 and doc->>'version'=$2
    and doc->>'profile'=$4 and doc->>'recording'='true' and id<>$3 order by created desc limit 30`,
          [c.campaignId, String(c.version), id, c.profile])
        const others = related.rows.flatMap(({ doc }) => {
          if (!eligible(doc) || !existsSync(audioPath(doc))) return []
          const turns = reviewTurns(doc)
          return turns.length ? [{ id: doc.id, started: doc.started, ms: turns[0].ms, count: turns.length }] : []
        })
        return { ...result, others }
      })
    }
  })

  app.get('/api/calls/:id/recording', async (req, reply) => {
    const c = await one('calls', ident.parse(req.params).id)
    const file = audioPath(c)
    const { channel } = z.object({ channel: z.enum(['user', 'assistant']).optional() }).parse(req.query)
    ensure(c.recording && existsSync(file), 'Записи нет', 404)
    const diskSize = statSync(file).size
    ensure(!channel || diskSize <= 181 * 32000 + 44, 'Дорожка слишком велика для разделения.', 422)
    const mono = channel ? isolatedWave(await readFile(file), channel) : undefined
    const size = mono?.length ?? diskSize
    reply.header('Accept-Ranges', 'bytes').type('audio/wav')
    if (req.headers.range !== undefined) {
      const range = byteRange(size, req.headers.range)
      if (!range) return reply.code(416).header('Content-Range', 'bytes */' + size).send()
      const { start, end } = range
      reply.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size).header('Content-Length', end - start + 1)
      return reply.send(mono ? mono.subarray(start, end + 1) : createReadStream(file, range))
    }
    return reply.header('Content-Length', size).send(mono ?? createReadStream(file))
  })
}
