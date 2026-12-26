import type { Config } from '../shared.ts'
import { equal } from './campaign-review.ts'

const areas = {
  name: 'Название', manager: 'Роль менеджера', goal: 'Цель звонка',
  instructions: 'Сценарий', schema: 'Поля, блоки CRM, этапы, правила и инструменты',
  knowledge: 'База знаний', phone: 'Настройки линии и расписание'
}

type Area = keyof typeof areas
export type Choices = Partial<Record<Area, 'local' | 'server'>>

// Keep dependent IDs together. A rule from one tab may reference a field
// removed in the other. New Config keys need an explicit merge policy.
const policy: Record<keyof Config, Area> = {
  name: 'name', manager: 'manager', goal: 'goal', instructions: 'instructions',
  fields: 'schema', crmBlocks: 'schema', stages: 'schema', rules: 'schema', tools: 'schema',
  knowledge: 'knowledge', phone: 'phone'
}

export function reconcileDraft(base: Config, local: Config, server: Config, choices: Choices = {}) {
  const merged = { ...server }
  const conflicts: { area: Area, title: string }[] = []
  const keys = Object.keys(policy) as (keyof Config)[]
  let complete = true
  for (const area of Object.keys(areas) as Area[]) {
    const group = keys.filter(key => policy[key] === area)
    const same = (a: Config, b: Config) => group.every(k => equal(a[k], b[k]))
    if (same(base, local) || same(server, local)) continue
    if (!same(base, server)) {
      conflicts.push({ area, title: areas[area] })
      if (!choices[area]) complete = false
      if (choices[area] !== 'local') continue
    }
    for (const key of group) {
      if (key === 'crmBlocks' && !local.crmBlocks) delete merged.crmBlocks
      else Object.assign(merged, { [key]: local[key] })
    }
  }
  return { conflicts, merged: complete ? merged : null }
}
