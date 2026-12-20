import { z } from 'zod'
import { ensure, Problem } from '../domain.ts'
import type { FastifyInstance } from 'fastify'

export const ident = z.object({ id: z.string().regex(/^[a-zA-Z0-9-]+$/) })

export function configureHttp(app: FastifyInstance, host: string, port: number, vpnHost?: string) {
  const hosts = new Set([host, 'localhost', ...(vpnHost ? [vpnHost] : [])].map(h => h + ':' + port))
  app.addHook('onRequest', async (req, reply) => {
    const name = req.headers.host
    ensure(name && hosts.has(name), 'Недопустимый адрес', 403)
    if (req.headers.origin) ensure(req.headers.origin === 'http://' + name, 'Запрос с другого сайта запрещён', 403)
    if (!['GET', 'HEAD'].includes(req.method)) ensure(req.headers['content-type']?.startsWith('application/json'), 'Ожидается JSON', 415)
    reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY')
    reply.header('Content-Security-Policy', "default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store')
  })
  app.setErrorHandler((e, req, reply) => {
    const err = e as Error & { statusCode?: number }
    const statusCode = err.statusCode || (err instanceof z.ZodError ? 400 : 500)
    if (statusCode >= 500) console.error('Обработка запроса', req.routeOptions.url, err.name, (err as { code?: string }).code)
    const message = err instanceof Problem ? err.message
      : statusCode === 400 ? 'Проверьте входные параметры'
      : statusCode === 413 ? 'Файл слишком большой'
      : 'Не удалось выполнить операцию. Изменения не подтверждены.'
    return reply.code(statusCode).send({ error: message })
  })
}
