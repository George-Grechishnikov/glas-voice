import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { recordings } from './store.ts'
import { LAB } from './history.ts'
import type { Call } from '../shared.ts'

export function audioPath(call: Call) { return join(recordings, call.id + '.wav') }
export function analysisKey() {
  if (process.env.OPENAI_ANALYSIS_API_KEY?.trim()) return process.env.OPENAI_ANALYSIS_API_KEY.trim()
  try {
    const path = join(LAB, '.runtime/openai.key'), stat = lstatSync(path)
    if (stat.isFile() && !(stat.mode & 0o077) && stat.uid === process.getuid?.()) return readFileSync(path, 'utf8').trim()
  } catch { }
  return ''
}
