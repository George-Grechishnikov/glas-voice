import type { Knowledge, RestTool } from '../shared.ts'

export const maxSources = 64
export const maxSourceBytes = 6 * 1024 * 1024
export const bytes = (text: string) => new TextEncoder().encode(text).length
export const formats = { csv: 'CSV', json: 'JSON', md: 'Markdown' }
export const metadata = {
  id: 'ID звонка', campaignId: 'ID кампании', version: 'Версия', contactId: 'ID контакта',
  status: 'Исход звонка', durationMs: 'Длительность', result: 'Результат без цитат'
}
export const normalizeResource = (s: string) => s.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е')

export function formatSize(size: number) {
  if (size < 1024) return size + ' Б'
  const mb = size >= 1024 * 1024
  return (size / (mb ? 1024 * 1024 : 1024)).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + (mb ? ' МБ' : ' КБ')
}

export function sameKnowledge(left: Knowledge[], right: Knowledge[]) {
  return left === right || left.length === right.length && left.every((doc, i) => {
    const other = right[i]
    return doc.id === other.id && doc.name === other.name && doc.format === other.format && doc.content === other.content
  })
}

type SourceRow = { doc: Knowledge, size: number }
export const measureSources = (documents: Knowledge[]) => documents.map(doc => ({ doc, size: bytes(doc.content) }))
export function filterSources(all: SourceRow[], query: string, format: string, order: string) {
  const text = normalizeResource(query)
  const rows = all.filter(({ doc }) => (!format || format === doc.format) && normalizeResource(doc.name).includes(text))
  if (order === 'name') rows.sort((a, b) => a.doc.name.localeCompare(b.doc.name, 'ru', { numeric: true }))
  if (order === 'size') rows.sort((a, b) => b.size - a.size)
  return { rows, total: all.reduce((sum, row) => sum + row.size, 0) }
}

export function sourceRows(documents: Knowledge[], query: string, format: string, order: string) {
  return filterSources(measureSources(documents), query, format, order)
}

// server/tools-kb.ts indexes each CSV row with its column names and groups
// Markdown lines into paragraphs. Both limits apply before replacing a file.
const indexLimit = 30000
const chunks = (length: number) => Math.ceil(length / 1200)
export function csvIssue(rows: string[][]) {
  const header = rows[0]
  if (rows.length < 2 || header.some(key => !key) || new Set(header).size !== header.length)
    return 'Нужны уникальные заголовки таблицы и строки с данными.'
  const prefix = header.join(' · ').length + 3 * header.length
  let count = 0
  for (let i = 1; i < rows.length; i++) {
    count += chunks(rows[i].reduce((sum, cell) => sum + cell.length, prefix))
    if (count > indexLimit) return 'В CSV больше 30 000 поисковых фрагментов. Разделите таблицу на части.'
  }
  return ''
}

export function markdownIssue(text: string) {
  let count = 0, lines = 0, length = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^#{1,6}\s/.test(line) || lines >= 12) {
      count += chunks(length)
      lines = length = 0
    }
    if (line.trim()) {
      length += (lines ? 1 : 0) + line.length
      lines++
    }
    if (count + chunks(length) > indexLimit) return 'В Markdown больше 30 000 поисковых фрагментов. Разделите файл на части.'
  }
  return ''
}

// Match the limits of the local index before replacing an existing JSON file.
// Empty arrays and objects have no searchable content.
export function jsonIssue(text: string) {
  let root: unknown
  try { root = JSON.parse(text) }
  catch { return 'Проверьте синтаксис JSON.' }
  let fragments = 0
  let deep = false
  function visit(value: unknown, depth: number) {
    if (depth > 24) { deep = true; return }
    if (fragments > 30000 || deep) return
    if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1)
      return
    }
    if (value && typeof value === 'object') {
      const flat: Record<string, unknown> = Object.create(null)
      for (const [key, child] of Object.entries(value)) {
        if (child && typeof child === 'object') visit(child, depth + 1)
        else flat[key] = child
      }
      if (Object.keys(flat).length) fragments += Math.ceil(JSON.stringify(flat).length / 1200)
    } else if (value != null) {
      fragments += Math.ceil(JSON.stringify(value).length / 1200)
    }
  }
  visit(root, 0)
  if (deep) return 'Глубина вложенности JSON превышает 24 уровня.'
  if (fragments > 30000) return 'В JSON больше 30 000 фрагментов. Разделите файл на части.'
  if (!fragments) return 'В JSON нет данных для поиска.'
  return ''
}

// The editor accepts the compact parameter map and full object schemas. Keep
// properties such as title and description when editing an existing schema.
type Schema = RestTool['parameters']
export const asObject = (value: unknown): Schema =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Schema : {}
const structured = (base: Schema) => Object.hasOwn(base, 'properties') || base.type === 'object'
export const activeProperties = (base: Schema) => structured(base) ? asObject(base.properties) : base

export function parameters(base: Schema, rows: [string, unknown][], required: string[]): Schema {
  return {
    ...(structured(base) ? base : {}),
    type: 'object', properties: Object.fromEntries(rows), required, additionalProperties: false
  }
}

// An empty payload schema in executeAfter() sends every metadata field.
// idempotency_key is stripped by the server before it makes that decision.
export function webhookFields(base: Schema) {
  const keys = Object.keys(activeProperties(base)).filter(key => key !== 'idempotency_key')
  return keys.length ? keys : Object.keys(metadata)
}

export function webhookParameters(base: Schema, selected: string[]) {
  const keys = new Set(selected)
  if (!keys.size || selected.some(key => !Object.hasOwn(metadata, key))) return base
  const current = activeProperties(base)
  if (Object.hasOwn(current, 'idempotency_key')) keys.add('idempotency_key')
  const rows: [string, unknown][] = [...keys].map(key => {
    const type = key === 'result' ? 'object' : ['durationMs', 'version'].includes(key) ? 'integer' : 'string'
    return [key, current[key] ?? { type }]
  })
  const required = Array.isArray(base.required) ? base.required.filter(key => keys.has(key)) : []
  return parameters(base, rows, required)
}

const sensitive = /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|signature|credential|private[-_]?key|^auth$|^key$)/iu
const reserved = ['prototype', 'constructor', '__proto__']
export function privateAddressData(address: string) {
  const query = address.split('?').slice(1).join('?').split('#', 1)[0]
  if ([...new URLSearchParams(query).keys()].some(k => sensitive.test(k) || /(?:key|auth)/iu.test(k))) return true
  try {
    const url = new URL(address)
    return !!url.username || !!url.password
  } catch {
    return address.split(/[?#]/u)[0].includes('@')
  }
}

function addressIssue(raw: string) {
  let url: URL
  try { url = new URL(raw) } catch { return 'Введите полный HTTPS-адрес.' }
  if (url.protocol !== 'https:' || url.hash || url.username || url.password || !url.hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|invalid)\.?$/iu.test(url.hostname) ||
      /^(?:0|10|127)\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^192\.168\./u.test(url.hostname)) {
    return 'Укажите публичный HTTPS-адрес без логина, пароля и фрагмента.'
  }
  if (privateAddressData(raw)) return 'Удалите данные доступа из адреса. Укажите имя секрета в разделе авторизации.'
  return ''
}

export function readersFor(tool: RestTool, tools: RestTool[]) {
  return tools.filter(t => t.enabled && t.trigger !== 'after' && t.method === 'GET' && t.id !== tool.id)
}

export function dependsOn(tool: RestTool, reader: RestTool) {
  return tool.id !== reader.id && !!tool.refreshTool && (tool.refreshTool === reader.id || tool.refreshTool === reader.name)
}

export function patchTool(tools: RestTool[], tool: RestTool, patch: Partial<RestTool>) {
  const next = { ...tool, ...patch }
  const reader = tool.method === 'GET' && tool.trigger !== 'after'
  const lostReader = reader && (next.method !== 'GET' || next.trigger === 'after' || tool.enabled && !next.enabled)
  return tools.map(t => {
    if (t.id === tool.id) return next
    if (!reader || !dependsOn(t, tool)) return t
    // Older drafts may link by name. Pin the existing target before a rename.
    if (lostReader || next.name !== tool.name)
      return { ...t, refreshTool: tool.id, enabled: t.enabled && !lostReader }
    return t
  })
}

export function removeTool(tools: RestTool[], tool: RestTool) {
  return tools.filter(t => t.id !== tool.id).map(t => dependsOn(t, tool) ? { ...t, refreshTool: '', enabled: false } : t)
}

// Local preflight only. DNS, stored secrets and complete JSON Schema validation
// stay on the server and are never probed as the manager types.
export function toolIssues(tool: RestTool, tools: RestTool[]) {
  const errors: string[] = []
  const after = tool.trigger === 'after'
  if (!tool.name) {
    errors.push('Укажите имя инструмента.')
  } else if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(tool.name)) {
    errors.push('Начните имя с латинской буквы или подчёркивания. Дальше допустимы также цифры и дефис.')
  } else if (['search_kb', 'end_call'].includes(tool.name) || tools.some(t => t.id !== tool.id && t.name === tool.name)) {
    errors.push('Это имя уже занято. Укажите другое.')
  }
  const address = addressIssue(tool.url)
  if (address) errors.push(address)
  if (!after && !tool.description.trim()) errors.push('Опишите, когда использовать инструмент.')
  if (after && tool.method !== 'POST') errors.push('Для действия после звонка нужен POST.')
  if (tool.secretName) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(tool.secretName)) errors.push('Для имени секрета используйте заглавные латинские буквы, цифры и подчёркивание.')
    const header = tool.secretHeader || 'Authorization'
    if (!/^(?:Authorization|X-[A-Z0-9-]{1,60}|Api-Key)$/iu.test(header) ||
        /^x-(?:forwarded|original|real-ip|rewrite|http-method|host|proxy|accel)/iu.test(header)) {
      errors.push('Укажите допустимый заголовок авторизации. Поддерживаются Authorization, Api-Key и разрешённые заголовки X-.')
    }
  }
  if (tool.method !== 'GET' && tool.refreshTool &&
      !readersFor(tool, tools).some(reader => dependsOn(tool, reader))) {
    errors.push('Для обновления после конфликта выберите включённый GET-инструмент или очистите выбор.')
  }
  const props = activeProperties(tool.parameters)
  const keys = Object.keys(props)
  if (keys.length > 64 || bytes(JSON.stringify(tool.parameters)) > 24000) errors.push('Сократите схему параметров до 64 полей и 24 000 байт.')
  if (keys.some(k => !/^[-\p{L}\p{N}_.]{1,80}$/u.test(k) || reserved.includes(k) || sensitive.test(k))) {
    errors.push('Проверьте имена параметров. Пустые имена, пробелы, системные ключи и данные доступа запрещены.')
  }
  if (tool.method === 'GET' && keys.includes('idempotency_key')) errors.push('Уберите ключ операции из GET-запроса.')
  if (tool.method === 'GET' && !address) {
    const query = new URL(tool.url).searchParams
    if (keys.some(key => query.has(key))) errors.push('Параметр GET уже есть в адресе. Оставьте его только в одном месте.')
  }
  if (after && keys.some(k => k !== 'idempotency_key' && !Object.hasOwn(metadata, k))) errors.push('После звонка можно передавать только поля из списка.')
  if (Array.isArray(tool.parameters.required) && tool.parameters.required.some(k => !Object.hasOwn(props, k))) {
    errors.push('В списке обязательных параметров есть удалённые поля.')
  }
  return errors
}
