import { rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Fastify from 'fastify'
import serveStatic from '@fastify/static'
import { initialize, pool, base, runtime } from './store.ts'
import { current, tick, drainDialer } from './dialer.ts'
import { initTools } from './tools.ts'
import { ReviewJobs } from './review-jobs.ts'
import { claimSocket, pbx } from './private-pbx.ts'
import { configureHttp } from './routes/http.ts'
import { registerSystem } from './routes/system.ts'
import { registerCampaigns } from './routes/campaigns.ts'
import { registerContacts } from './routes/contacts.ts'
import { registerCalls } from './routes/calls.ts'
import { registerAnalysis } from './routes/analysis.ts'
import { registerCorrections } from './routes/corrections.ts'

process.umask(0o077)
const port = Number(process.env.PORT ?? 4343)
const host = '127.0.0.1'
// A multi-user host can forward this owner-only socket over SSH. Never
// fall back to a TCP listener when the private listener cannot start.
const socket = pbx?.crm ?? (process.env.GLAS_PRIVATE_SOCKET === '1' ? resolve(runtime, 'glas.sock') : undefined)
const app = Fastify({ bodyLimit: 9 * 1024 * 1024, logger: false })
const unlock = await initialize()
const jobs = new ReviewJobs()
const pidFile = resolve(runtime, 'server.pid')

try {
  await initTools(pool)
  configureHttp(app, host, port, pbx?.address)
  registerSystem(app, jobs)
  registerCampaigns(app)
  registerCalls(app)
  registerContacts(app, jobs)
  registerAnalysis(app, jobs)
  registerCorrections(app, jobs)
  await app.register(serveStatic, { root: resolve(base, 'dist'), index: 'index.html' })
  app.setNotFoundHandler((_, r) => r.code(404).send({ error: 'Адрес не найден' }))
  if (socket) {
    // initialize() holds the singleton database lock before stale cleanup.
    claimSocket(socket)
    await pbx?.start()
    await app.listen({ path: socket })
  } else {
    await app.listen({ host, port })
  }
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 })
} catch (error) {
  pbx?.close()
  await app.close().catch(() => undefined)
  unlock()
  await pool.end()
  throw error
}

const timer = setInterval(() => void tick(), 1000)
console.log(socket ? 'Глас · закрытый сокет' : 'Глас · http://' + host + ':' + port)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  clearInterval(timer)
  drainDialer()
  try {
    await app.close()
    // A hard stop is recovered by the next startup from the last snapshot.
    const deadline = performance.now() + 9_000
    while (current() && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  } finally {
    pbx?.close()
    try {
      rmSync(pidFile, { force: true })
    } finally {
      unlock()
      await pool.end()
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void shutdown())
