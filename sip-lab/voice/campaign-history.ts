import type { Fields } from './campaign-contract.ts'

// The model sees its generated text immediately. The caller only hears text
// that passed the local guard, synthesis and a final PBX acknowledgement.
// Keep the two histories consistent without exposing local item IDs.
export class CampaignHistory {
  readonly separate = new Set<string>()
  private readonly local = new Map<string, string>()
  private readonly rendered = new Map<string, string[]>()
  private readonly adjusted = new Map<string, string>()
  private readonly removed = new Set<string>()
  private readonly send: (event: Fields) => void
  private corrections = 0

  constructor(send: (event: Fields) => void) {
    this.send = send
  }

  get adjustedTurns() {
    return this.corrections
  }

  rememberLocal(id: string, text: string) {
    this.local.set(id, text)
  }

  append(key: string, phrase: string) {
    const parts = this.rendered.get(key)
    if (parts) parts.push(phrase)
    else this.rendered.set(key, [phrase])
  }

  // End of TTS is not proof of playout. Stage changes until played().
  synthesized(id: string, key: string, original: string) {
    const spoken = this.rendered.get(key)?.join(' ')
    this.rendered.delete(key)
    if (spoken && spoken !== original.replace(/\s+/gu, ' ').trim() && !this.separate.has(id)) {
      this.adjusted.set(key, spoken)
    }
    return spoken ?? original
  }

  cut(key: string) {
    this.rendered.delete(key)
    this.adjusted.delete(key)
  }

  discard(id: string) {
    if (this.separate.has(id) || this.removed.has(id) || this.local.has(id)) return
    this.removed.add(id)
    this.send({
      type: 'conversation.item.delete',
      item_id: id,
      event_id: 'discard_tts_' + this.removed.size
    })
  }

  played(id: string, key: string, speaking: boolean, publishLocal: boolean) {
    const actual = this.adjusted.get(key)
    this.adjusted.delete(key)
    if (this.local.has(id)) {
      const text = actual ?? this.local.get(id)
      if (text && publishLocal && !speaking) this.publish(text)
      return
    }
    if (!actual || this.removed.has(id)) return
    this.corrections++
    this.discard(id)
    if (!speaking) this.publish(actual)
  }

  private publish(text: string) {
    this.send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
    })
  }
}
