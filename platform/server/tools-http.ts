import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { RestTool } from '../shared.ts'

// Only addresses eligible for public routing. Also exclude shared, transition,
// documentation, platform control and local interface addresses.
const blocked = new BlockList()
for (const cidr of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.31.196.0/24','192.52.193.0/24',
  '192.88.99.0/24','192.168.0.0/16','192.175.48.0/24','198.18.0.0/15',
  '198.51.100.0/24','203.0.113.0/24','224.0.0.0/3','168.63.129.16/32',
  '2001::/23','2001:db8::/32','2002::/16','3fff::/20','2620:4f:8000::/48'
]) {
  const [addr, bits] = cidr.split('/')
  blocked.addSubnet(addr, Number(bits), isIP(addr) === 6 ? 'ipv6' : 'ipv4')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

export class ToolError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

function assertPublic(address: string) {
  const family = isIP(address)
  if (!family || (family === 6 && !globalV6.check(address,'ipv6')) ||
      blocked.check(address, family === 4 ? 'ipv4' : 'ipv6') ||
      Object.values(networkInterfaces()).some(list => list?.some(i => i.address === address))) {
    throw new ToolError('Сетевой адрес назначения запрещён', 403)
  }
}

export const sensitive = /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|signature|credential|private[-_]?key|^auth$|^key$)/i

export function destination(tool: RestTool) {
  let url: URL
  try { url = new URL(tool.url) }
  catch { throw new ToolError('Укажите полный URL инструмента') }
  if (tool.url.length > 2048 || url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|invalid)\.?$/i.test(url.hostname)) {
    throw new ToolError('Разрешён только публичный HTTPS-адрес без логина, пароля и фрагмента')
  }
  if (isIP(url.hostname)) assertPublic(url.hostname)
  for (const key of url.searchParams.keys()) {
    if (sensitive.test(key)) throw new ToolError('Передавайте ключ доступа через серверный секрет')
  }
  if (tool.secretName) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(tool.secretName)) throw new ToolError('Имя секрета должно содержать только A–Z, цифры и _')
    const name = tool.secretHeader || 'Authorization'
    if (!/^(?:Authorization|X-[A-Z0-9-]{1,60}|Api-Key)$/i.test(name) ||
        /^x-(?:forwarded|original|real-ip|rewrite|http-method|host|proxy|accel)/i.test(name))
      throw new ToolError('Заголовок секрета не разрешён')
    if (process.env['TOOL_ORIGIN_' + tool.secretName] !== url.origin || !process.env['TOOL_SECRET_' + tool.secretName]) {
      throw new ToolError('Для этого адреса на сервере не настроен указанный секрет', 403)
    }
  }
  return url
}

function sanitize(value: unknown, secret: string, depth = 0): unknown {
  if (depth > 10) return null
  if (typeof value === 'string') return secret ? value.replaceAll(secret, '[скрыто]') : value
  if (Array.isArray(value)) return value.map(v => sanitize(v, secret, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) =>
      !sensitive.test(k) && !['__proto__','prototype','constructor'].includes(k) && !(secret && k.includes(secret))
    ).map(([k,v]) => [k, sanitize(v, secret, depth + 1)]))
  }
  return value
}

export function publicData(value: unknown, tool?: RestTool) {
  return sanitize(value, tool?.secretName ? process.env['TOOL_SECRET_' + tool.secretName] ?? '' : '')
}

export async function fetchTool(tool: RestTool, args: Record<string,unknown>, key: string, deadline: number) {
  const url = destination(tool)
  const headers: Record<string,string> = { Host: url.host, Accept: 'application/json', 'Accept-Encoding': 'identity' }
  if (tool.secretName) {
    const header = tool.secretHeader || 'Authorization'
    const secret = process.env['TOOL_SECRET_' + tool.secretName]!
    headers[header] = /^authorization$/i.test(header) && !/^(?:Bearer|Basic) /i.test(secret) ? 'Bearer ' + secret : secret
  }
  let body: string | undefined
  if (tool.method === 'GET') {
    for (const [k,v] of Object.entries(args)) {
      if (url.searchParams.has(k)) throw new ToolError('Параметр уже задан в адресе API')
      url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v))
    }
  } else {
    headers['Idempotency-Key'] = key
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(args)
  }
  if (url.href.length > 8192) throw new ToolError('Слишком длинный запрос')
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new ToolError('Истекло время проверки API', 504)
  const signal = AbortSignal.timeout(remaining)
  const timeout = new ToolError('Превышено время ожидания API', 504)
  const addresses = await Promise.race([
    lookup(url.hostname, {all:true, verbatim:false}),
    new Promise<never>((_,reject) => signal.addEventListener('abort', () => reject(timeout), {once:true}))
  ])
  if (!addresses.length) throw new ToolError('Имя сервера не разрешено', 502)
  addresses.forEach(a => assertPublic(a.address))
  // Connect directly to the checked address, keeping the original name for TLS and Host.
  return new Promise<{status:number,data:unknown}>((resolve,reject) => {
    const req = request({
      hostname: addresses[0].address, port: url.port || 443, method: tool.method, headers, signal,
      path: url.pathname + url.search, agent:false, rejectUnauthorized:true,
      servername: isIP(url.hostname) ? undefined : url.hostname,
    }, res => {
      const status = res.statusCode ?? 502
      const fail = (reason: string) => {
        reject(new ToolError(reason, status >= 400 ? status : 502))
        res.destroy()
      }
      res.on('error', () => reject(signal.aborted ? timeout : new ToolError('Соединение с API прервано',502)))
      if (status >= 300 && status < 400) return fail('Перенаправление API заблокировано')
      if (status >= 400) {
        resolve({status, data:null})
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (b:Buffer) => {
        size += b.length
        if (size > 128 * 1024) return fail('Превышен допустимый размер ответа API')
        chunks.push(b)
      })
      res.on('end', () => {
        if (size === 0) return resolve({status,data:null})
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          const data = JSON.parse(text)
          resolve({status, data:publicData(data, tool)})
        } catch { fail('API не вернул корректный JSON') }
      })
    })
    req.on('error', () => reject(signal.aborted ? timeout : new ToolError('Не удалось получить ответ API',502)))
    req.end(body)
  })
}
