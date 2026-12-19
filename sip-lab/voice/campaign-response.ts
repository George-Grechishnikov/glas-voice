import type { RequestTag, TurnPlan } from './campaign-contract.ts'
import type { CampaignVoice } from './intro.ts'
import { hearingPrompt } from './repair.ts'
import { introductionFor } from './local-profile.ts'

type ResponseContext = {
  metadata: RequestTag
  rest?: string
  plan?: TurnPlan
  backup?: TurnPlan['backup']
  hybrid: boolean
  guided: boolean
  latest: string
  clarifyNumber: string
  firstContact: boolean
  baseInstructions: string
  firstGreeting: string
  lastHeard: string
  repairCount: number
  voice: CampaignVoice
  guide?: string
  resumePending: boolean
}

// Only this response gets the projection. It is user data, never a system
// instruction. The regular conversation keeps the original transcript.
function realtimeProjection(plan: TurnPlan, latest: string) {
  if (!plan.brief) return {}
  const text = plan.briefOnly ? plan.brief : plan.brief + '\nСейчас собеседник сказал ' + JSON.stringify(latest)
  return { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] }
}

function clarify(context: ResponseContext) {
  if (context.clarifyNumber) return 'Попроси повторить только неразобранное число. ' + context.clarifyNumber
  if (!context.guided) {
    return 'Собеседник заговорил, но слова не удалось разобрать. По-русски кратко попроси повторить. До пяти слов без представления, предположений и вопросов о сделке.'
  }
  if (context.firstContact) {
    return context.baseInstructions + '\n' + context.firstGreeting + ' Не переходи к анкете.'
  }
  return hearingPrompt(context.lastHeard, context.repairCount, context.voice)
}

// Keep provider payloads separate from call state. The metadata is echoed
// back to the caller so stale responses can be cancelled after an interruption.
export function responseFor(context: ResponseContext) {
  const { metadata, rest, plan, hybrid, backup, guide } = context
  if (metadata.purpose === 'tool_wait') {
    return {
      metadata, tool_choice: 'none', conversation: 'none', input: [],
      instructions: 'Произнеси дословно только одну фразу по-русски «Секунду, уточню информацию.»'
    }
  }
  if (rest) return { metadata, tool_choice: 'none', resumeNotice: rest }
  if (plan) {
    const projection = hybrid ? realtimeProjection(plan, context.latest) : {
      ...(plan.brief ? { brief: plan.brief } : {}),
      ...(plan.briefOnly ? { briefOnly: true } : {})
    }
    return {
      metadata,
      ...(backup ? { backup } : {}),
      ...(plan.allowEnd ? {} : { tool_choice: 'none' }),
      instructions: plan.instructions,
      ...projection
    }
  }
  if (metadata.purpose === 'clarify') {
    return { metadata, tool_choice: 'none', instructions: clarify(context) }
  }
  if (metadata.purpose === 'opening') {
    const opening = context.baseInstructions + '\n' + context.firstGreeting
    return {
      metadata,
      instructions: opening + ` Начни дословно «${introductionFor(context.voice)}» и сразу продолжи представление без повтора имени.`
    }
  }
  if (!guide) return { metadata }
  if (!hybrid) return { metadata, turnGuidance: guide }
  if (context.resumePending) return { metadata }
  return { metadata, instructions: context.baseInstructions + '\nБлижайшая реплика. ' + guide }
}
