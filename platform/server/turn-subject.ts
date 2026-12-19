import { describe, predictSubject, type Profile } from './conversation-patterns.ts'

export function possibleSubjects(ctx: ReturnType<typeof describe>, move: string) {
  if (!['listen', 'continue', 'several', 'estimate', 'from', 'mass'].includes(move) || ctx.flags.has('addressed') ||
    ctx.flags.has('unknown') || ctx.flags.has('correct') || ctx.trace.has('lots')) return []
  const { trace, allCrops } = ctx
  const located = trace.has('place') || trace.has('locality')
  const canAsk: Record<string, boolean> = {
    offer: !allCrops.size && ctx.topic === 'opening',
    place: !!allCrops.size && !located,
    volume: !!allCrops.size && !trace.has('mass') && located,
    quality: !!allCrops.size && trace.has('mass') && !trace.has('quality') && !trace.has('unknown') &&
      (!trace.has('multiple') || located),
    price: !!allCrops.size && !trace.has('money') && trace.has('mass') && trace.has('quality') &&
      (located || !trace.has('multiple')),
    tax: trace.has('money') && !trace.has('tax') && ctx.topic === 'check'
  }
  return Object.keys(canAsk).filter(k => canAsk[k])
}
export function learnedSubject(ctx: ReturnType<typeof describe>, move: string, model: Profile) {
  const next = predictSubject(model, ctx.features)
  if (!next || !possibleSubjects(ctx, move).includes(next.topic)) return
  const goal = {
    offer: 'Узнай, что сейчас продают.',
    place: 'Узнай только откуда забирать.',
    volume: 'Спроси только сколько готовы продать.',
    quality: 'Объём уже сказали. Подхвати одну партию и узнай, что по качеству. Для пшеницы начни с класса. Пропусти уже известное.',
    price: 'Объём и качество человек уже дал. Разговорно спроси, сколько он хочет за тонну с места, если заберём сами. Пока без налогов.',
    tax: 'Цену уже обсуждали. Уточни только НДС, если базис понятен.'
  }[next.topic]
  return { topic: next.topic, goal, linked: next.linked, length: next.length }
}
