import type { CampaignVoice } from './intro.ts'
import type { TranscriptionHints } from './recognition.ts'
import type { Line } from './transcript.ts'

export type Fields = Record<string, unknown>
export type Tool = {
  name: string
  description: string
  parameters: Fields
}

export type LocalClosing = 'opt_out' | 'decline'
export type RequestPurpose = 'clarify' | 'caller' | 'opening' | 'tool_wait' | 'tool_followup' | LocalClosing
export type RequestTag = { purpose: RequestPurpose, turn: string, request: string }

// Return from the synchronous decision hook. Only the chosen text, instructions
// and projection cross the provider boundary. The guard stays in this process.
export type TurnPlan = {
  instructions: string
  localReply?: string
  backup?: { text: string, afterMs: number }
  hesitate?: boolean
  handoff?: boolean
  brief?: string
  briefOnly?: boolean
  guard?: (phrase: string) => string
  allowEnd?: boolean
  endAfterReply?: boolean
  move?: string
  shape?: string
  subject?: string
  styleHint?: boolean
  readonly blocked?: string
}

export type Options = {
  id: string
  callerId: string
  instructions: string
  tools: Tool[]
  transcriptionHints?: TranscriptionHints
  voice: CampaignVoice
  drainReceiver?: boolean
  speechkit?: boolean
  yandexOnly?: boolean
  giga?: boolean
  openingNotice?: string
  verifyRecipient?: boolean
  localOpeningNotice?: string

  turnGuidance?: (latest: string, lastHeardQuestion: string) => string
  turnFocus?: (
    latest: string,
    lastQuestion: string,
    priorSupplier: string,
    history: readonly Line[],
    disclosed: boolean,
    verifyRecipient?: boolean | 'company'
  ) => TurnPlan | undefined
  speechGuard?: (phrase: string, latestUser: string) => string
  speechParts?: (phrase: string) => string[]
  unavailableAction?: (phrase: string, latestUser: string) => string | undefined
  stopRequested?: (latestUser: string) => boolean
  endConversation?: (latestUser: string) => boolean

  onTool: (name: string, args: Fields, toolCallId: string) => Promise<unknown>
  onEvent: (type: string, data: Fields) => void
  recordingPath: string
  signal: AbortSignal
}

export type Result = {
  status: 'answered' | 'busy' | 'failed' | 'no_answer'
  transcript: Line[]
  durationMs: number
  metrics: Fields
}
