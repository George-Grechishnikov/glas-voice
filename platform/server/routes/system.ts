import { pool } from '../store.ts'
import { state, status, current } from '../dialer.ts'
import { summarizeVoice, voiceSampleQuery } from '../voice-metrics.ts'
import { asrStatus } from '../asr-worker.ts'
import { gigaContextStatus } from '../giga-examples.ts'
import type { FastifyInstance } from 'fastify'
import type { ReviewJobs } from '../review-jobs.ts'

export function registerSystem(app: FastifyInstance, jobs: ReviewJobs) {
  // Process-local counters only. A health check never reads calls or opens
  // a connection to a speech provider, the PBX or a model server.
  app.get('/api/health', async (_req, reply) => {
    const probe = { text: 'SELECT 1', query_timeout: 1500 }
    const database = await pool.query(probe).then(() => true, () => false)
    if (!database) reply.code(503)
    return { ok: database, database, uptimeSeconds: Math.floor(process.uptime()), active: !!current(), asr: asrStatus(), gigaContext: gigaContextStatus() }
  })

  app.get('/api/voice-metrics', async () => {
    const { rows } = await pool.query(voiceSampleQuery)
    return {
      route: 'giga-speechkit', callsPerGroup: 3,
      baseline: summarizeVoice(rows.filter(row => row.strategy == null)),
      current: summarizeVoice(rows.filter(row => row.strategy === 'parallel-v1'))
    }
  })

  app.get('/api/state', async () => {
    const snapshot = await state()
    jobs.annotate(snapshot.calls)
    return snapshot
  })
  app.get('/api/phone', () => status(true))
}
