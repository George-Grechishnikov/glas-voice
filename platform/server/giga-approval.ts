import {createHash} from 'node:crypto'
import type {Example} from './conversation-patterns.ts'

// The compiler can inspect and propose a new index. Only a reviewed digest
// permits its use in an external prompt, even on a developer workstation.
const approved = new Set([
  'd3dd6b995e595430a47ef8dafe7d7f28651d6e1eb7d63ae408afff964323469f',
  'e8f808321ac69e5fa128df68a90466d8025e8f9c3e73eb59224128f88408f807',
])

export type ContextRow = {
  kind: string
  case: string
  example: string
  features: string[]
  from: 'dialogue' | 'extension' | 'review'
}

export type ContextIndex = {
  dialogs: number
  reviewed: number
  rows: ContextRow[]
  // The original 50-dialogue index had no embedded neighbours.
  situations?: Example[][]
  profileHash?: string
}

export const maxIndexBytes = 128_000
export const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')

export function approvedContext(input: string | Buffer) {
  return approved.has(digest(input))
}
