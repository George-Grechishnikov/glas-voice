import { parseBlocks, serializeBlocks, type ScriptBlock } from './script-blocks.ts'

export type ScriptFrame = { blocks: ScriptBlock[], selected: string | null }
export type ScriptHistory = {
  past: ScriptFrame[], current: ScriptFrame, future: ScriptFrame[],
  typing?: { field: string, at: number }
}

export function startScript(value: string): ScriptHistory {
  const blocks = parseBlocks(value)
  return { current: { blocks, selected: blocks[0].id }, past: [], future: [] }
}

// Adjacent keystrokes form one edit. Structural operations always get their own undo step.
export function recordScript(history: ScriptHistory, current: ScriptFrame, field?: string, now = Date.now()): ScriptHistory {
  const { typing, past } = history
  if (serializeBlocks(history.current.blocks) === serializeBlocks(current.blocks)) return { ...history, current }
  const group = typing && typing.field === field && now - typing.at < 700
  return {
    past: group ? past : [...past.slice(-29), history.current], current, future: [],
    typing: field ? { field, at: now } : undefined
  }
}

export function stepScript(history: ScriptHistory, direction: 'past' | 'future'): ScriptHistory {
  const current = history[direction].at(-1)
  if (!current) return history
  const { past, future } = history
  return direction === 'past'
    ? { past: past.slice(0, -1), current, future: [...future, history.current] }
    : { past: [...past, history.current], current, future: future.slice(0, -1) }
}
