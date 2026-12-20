import type { Call } from '../shared.ts'
import { cropMentions } from '../language/crops.ts'
import { norm, tradeNumbers } from './analysis-language.ts'
import { answerPrompt } from './commercial.ts'
import { isUncertain } from './custom-evidence.ts'

// Parse labelled answers as spoken. Keep a neighbourhood distinct from a
// municipality, and never fill in a place name from the assistant's recap.
type Place = { district?: string, pickup_point?: string }
const label = /(?<!\p{L})(?:микрорайоне?|район(?!\s+микрорайон)|город|станиц[аеы]|село|пос[её]лок|деревня|хутор)\s+([а-яё]{3,}(?:-[а-яё]+)*)(?![\p{L}-])/giu
const district = /районе?\s/iu
const filler = /^(?:(?:ну|да|вот|это|у нас|в|а|и)[, ]+)*$/iu
const invalidName = /^(?:(?:микро)?район[ае]?|город[ае]?|станиц[аеы]|склад[ае]?|наша?|ваша?|этот|тот|другой|там|тут|рядом|где|есть|около|сам|такой|скажите|потом|будет)$/iu

function parsePlace(text: string): Place | undefined {
  const place: Place = {}
  let end = 0
  for (const match of text.matchAll(label)) {
    const prefix = text.slice(end, match.index)
    const gap = !end && /^микрорайон/iu.test(match[0]) ? prefix.replace(/район\s+$/iu, '') : prefix
    if (end ? !/^[,; ]+$/u.test(gap) : !filler.test(gap)) return
    const key = district.test(match[0]) ? 'district' : 'pickup_point'
    if (place[key] || invalidName.test(match[1])) return
    place[key] = match[0]
    end = match.index + match[0].length
  }
  if (!end || !/^(?:[, ]+там (?:мой )?склад(?: мой)?)?[.! ]*$/iu.test(text.slice(end))) return
  return place
}

// A bare warehouse noun does not replace a named town. Likewise, an
// unchanged neighbourhood may be repeated while recapping other terms.
export function samePlace(field: keyof Place, prior: unknown, text: string) {
  if (typeof prior !== 'string') return false
  if (field === 'pickup_point') return /^склад[.! ]*$/u.test(text)
  const mentions = [...text.matchAll(label)].filter(([part]) => district.test(part))
  return mentions.length === 1 && norm(mentions[0][0]) === norm(prior) &&
    !/(?:^| )(?:не|вместо|другой|исправ|поправ|ошиб)/u.test(text)
}

function pickupQuestion(text: string) {
  const question = norm(answerPrompt(text))
  if (/куда достав|привез|вы живете|адрес офиса|обе партии|все партии/u.test(norm(text))) return
  if (/откуда|самовывоз|(?:место|точк[аиу]) отгрузки|в каком (?:микро)?районе|в какой станице|где забир/u.test(question))
    return question
}

// A short answer inherits only the type of place, never its spelling.
// In particular, a combined district + warehouse question is ambiguous.
function shortPlace(question: string, text: string): Place | undefined {
  const [, answer, suffix] = text.match(/^[Вв] ([А-ЯЁ][а-яё-]{3,})( (?:микро)?районе)?[.!]?$/u) ?? []
  if (!answer || invalidName.test(answer) || /^(?:одном|одной|основном|основной|соседней)$/iu.test(answer)) return
  if (/^(?:а )?в каком (?:микро)?районе\?$/u.test(question) && /(?:ском|цком|ном)$/u.test(answer))
    return { district: answer }
  if (!suffix && /^(?:а )?в какой станице\?$/u.test(question) && /(?:ской|цкой|ной)$/u.test(answer))
    return { pickup_point: answer }
}

function readings(call: Call, index: number) {
  const reply = call.transcript[index]
  const spans = call.metrics.transcriptSpans
  const end = Array.isArray(spans) ? spans.find(s => s.speaker === 'user' && s.ms === reply.ms)?.endMs : undefined
  const state = call.transcriptState
  return [...state?.secondPass ?? [], ...state?.focusedPass ?? []]
    .filter(s => s.endMs > reply.ms && s.ms < (end ?? reply.ms + 1))
    .map(s => s.text.trim()).filter(Boolean)
}

// Street names are particularly sensitive to recognition errors. Two
// consecutive pickup answers may support the same city, never a street.
function addressCity(text: string) {
  const [city, other] = text.trim().matchAll(label)
  if (!city || city.index || other || !/^город /iu.test(city[0]) || invalidName.test(city[1])) return
  if (isUncertain(text) || /(?:^|[\s,])(?:не|нет|друг|вместо|исправ|поправ|ошиб|достав|офис|парт|обе|все)/iu.test(text)) return
  const tail = text.trim().slice(city[0].length)
  // Avoid guessing the boundary of a multiword municipality.
  if (!/^[,;]|^\s+улица /iu.test(tail) && /(?:ий|ый|ая|ое)$/iu.test(city[1])) return
  const [number, extra] = tradeNumbers(tail)
  if (!number || extra || number.role !== 'other' || number.unit !== 'missing' || !Number.isInteger(number.value) ||
      number.value <= 0 || !/^[,; ]+\p{L}{3}/u.test(tail)) return
  return { name: city[0], number: number.value }
}

function repeatedCity(call: Call, index: number, reply: string): Place | undefined {
  const current = addressCity(reply)
  if (!current) return
  const previous = call.transcript[index - 2], first = call.transcript[index - 3]
  if (previous?.speaker !== 'user' || previous.source === 'local' || call.metrics.transcriptTailMs === previous.ms ||
      first?.speaker !== 'assistant' || first.source === 'local' || !pickupQuestion(first.text)) return
  const agrees = (text: string) => {
    const city = addressCity(text)
    return city && norm(city.name) === norm(current.name) && city.number === current.number
  }
  if (!agrees(previous.text)) return
  const sellers = call.transcript.slice(0, index + 1).filter(l => l.speaker === 'user' && l.source !== 'local')
  if (new Set(sellers.flatMap(l => cropMentions(l.text).map(c => c.id))).size !== 1) return
  const checks = [...readings(call, index - 2), ...readings(call, index)]
  // The two direct answers must literally agree. In a secondary
  // transcription the same consonant-final city may occur in the locative.
  const inflected = (s: string) => {
    const city = addressCity(s)
    return city && /[бвгджзклмнпрстфхцчшщ]$/iu.test(current.name) &&
      norm(city.name) === norm(current.name) + 'е' && city.number === current.number
  }
  if (!checks.some(agrees) || !checks.every(s => agrees(s) || inflected(s))) return
  return { pickup_point: current.name }
}

// A spelling disagreement needs a separate seller statement, not a
// majority of clips from the same model. Match the municipality and
// neighbourhood as a pair, and never copy an uncertain street or number.
function repeatedLocation(call: Call, index: number, district: string, town: string) {
  const state = call.transcriptState, answer = call.transcript[index]
  if (!district || !town.startsWith('город ') || state?.gigaStatus !== 'processed') return false
  const city = town.slice('город '.length)
  const contains = (text: string) => {
    const words = ' ' + norm(text).replace(/[^\p{L}-]+/gu, ' ') + ' '
    return words.includes(' ' + city + ' ') && words.includes(' ' + district + ' ') &&
      !/ не | вместо | поправ| ошиб| исправ| другой | или | достав/u.test(words)
  }
  const exact = state.gigaPass?.filter(g => g.ms === answer.ms)
  if (!exact?.length || !exact.every(g => contains(g.text) && contains(g.raw))) return false
  const crops = new Set<number>()
  for (const l of call.transcript.slice(index + 1)) {
    cropMentions(l.text).forEach(c => crops.add(c.id))
    if (crops.size > 1) return false
    if (l.source === 'local' || l.ms - answer.ms > 90000 || /другая парти|следующая парти|другой район/iu.test(l.text)) break
    if (l.speaker !== 'user') continue
    if (contains(l.text) && l.ms !== call.metrics.transcriptTailMs &&
        state.gigaPass?.some(g => g.ms === l.ms && contains(g.text))) return true
    if (Array.from(l.text.matchAll(label)).length) break
  }
  return false
}

export function labelledPickup(call: Call, index: number): Place | undefined {
  const reply = call.transcript[index], prompt = call.transcript[index - 1]
  if (reply?.speaker !== 'user' || reply.source === 'local' || prompt?.speaker !== 'assistant' || prompt.source === 'local') return
  const question = pickupQuestion(prompt.text)
  if (!question || reply.source !== 'reviewed' && call.metrics.transcriptTailMs === reply.ms) return
  const text = reply.text.trim()
  const short = shortPlace(question, text)
  const place = short ?? parsePlace(text)
  if (!place) return repeatedCity(call, index, text)
  if (reply.source === 'reviewed') return place
  const checks = readings(call, index)
  if (short) return checks.every(s => norm(s).replace(/[.!]$/u, '') === norm(text).replace(/[.!]$/u, '')) ? short : undefined
  // A conflicting town cannot be repaired with a secondary transcript.
  // Keep the neighbourhood only if both readings explicitly agree on it.
  const labels = checks.flatMap(s => [...s.matchAll(label)].map(m => norm(m[0])))
  const areas = labels.filter(l => district.test(l))
  const towns = labels.filter(l => !district.test(l))
  const area = norm(place.district ?? ''), town = norm(place.pickup_point ?? '')
  if (area && areas.some(l => l !== area)) return
  if (town && towns.some(l => l !== town)) {
    if (area && areas.includes(area)) return repeatedLocation(call, index, area, town)
      ? place : { district: place.district }
    return
  }
  return place
}
