import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { agro, campaign, ensure, validate } from './domain.ts'
import { defaultVoice, isCampaignVoice, type Campaign, type Config } from '../shared.ts'

const templates = ['procurement', 'agro', 'empty'] as const
export const creationInput = z.object({
  name: z.string().trim().min(1).max(100),
  template: z.enum([...templates, 'copy']),
  manager: z.string().trim().max(150).optional(),
  goal: z.string().trim().max(2000).optional(),
  copyFrom: z.string().min(1).max(100).optional(),
  sourceUpdated: z.string().trim().min(1).max(64).optional(),
  sourceVersion: z.number().int().positive().optional(),
  includeKnowledge: z.boolean().optional(),
  includeTools: z.boolean().optional()
}).refine(input => input.template !== 'copy' ||
  !!input.copyFrom && !!(input.sourceUpdated || input.sourceVersion), {
  message: 'Выберите сохранённый черновик или опубликованную версию кампании.'
})
type Creation = z.infer<typeof creationInput>

export const nameKey = (s?: string | null) => (s ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru')

export function ensureAvailableName(name: string, others: { draft: string | null, published: string | null }[]) {
  const key = nameKey(name)
  if (!key) return // Drafts may still be unnamed.
  ensure(!others.some(c => nameKey(c.draft) === key || c.published && nameKey(c.published) === key),
    'Это название уже занято. Проверьте список кампаний или укажите другое название.', 409)
}

function preset(template: typeof templates[number]): Config {
  if (template === 'procurement') {
    return validate(JSON.parse(readFileSync(new URL('./procurement.json', import.meta.url), 'utf8')))
  }
  const base = agro()
  if (template === 'agro') return base
  return { ...base, name: 'С чистого листа', manager: '', instructions: '', goal: '',
    fields: [], rules: [], stages: [], tools: [], knowledge: [] }
}

// Send only the information needed for the picker. A template can include
// large reference documents and integration settings.
export function templateCatalog() {
  return templates.map(template => {
    const c = preset(template)
    return { template, name: c.name, manager: c.manager, goal: c.goal,
      fields: c.fields.length, stages: c.stages.length, rules: c.rules.length }
  })
}

function copySettings(input: Creation, source?: Campaign): Config {
  ensure(source && source.id === input.copyFrom, 'Выберите кампанию для копирования.')
  if (input.sourceVersion !== undefined) {
    ensure(source.version === input.sourceVersion, 'Опубликована новая версия. Выберите источник заново.', 409)
  } else {
    ensure(!input.sourceUpdated || source.updated === input.sourceUpdated, 'Черновик изменился. Выберите источник заново.', 409)
  }
  // Never copy runtime state, contacts, access to live tools or the queue.
  const config = structuredClone(input.sourceVersion ? source.config : source.draft)
  config.tools = input.includeTools ? config.tools.map(t => ({ ...t, enabled: false, secretName: '' })) : []
  if (!input.includeKnowledge) config.knowledge = []
  return config
}

export function createDraft(input: Creation, source?: Campaign) {
  const config = input.template === 'copy' ? copySettings(input, source) : preset(input.template)
  config.name = input.name
  config.manager = input.manager ?? config.manager
  config.goal = input.goal ?? config.goal
  if (!isCampaignVoice(config.phone.voice)) config.phone.voice = defaultVoice
  const draft = campaign(validate(config, false), 0)
  draft.paused = false
  draft.config = structuredClone(draft.draft)
  return draft
}
