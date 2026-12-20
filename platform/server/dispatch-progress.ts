import type { Config } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'

// Conversation hints only. These flags can suppress a duplicate question,
// never populate a CRM value. The extractor still needs the seller's words.
type Topic = 'district' | 'pickup_point' | 'shipping'
type Prompt = { role: Topic, goal: string, fallback: string, accepts: RegExp }

const prompts: Prompt[] = [
  { role: 'district', goal: 'Узнай только район отгрузки этой партии.',
    fallback: 'А в каком районе у вас зерно?', accepts: /район/u },
  { role: 'pickup_point', goal: 'Узнай только населённый пункт или склад этой партии.',
    fallback: 'А откуда именно забирать?', accepts: /откуда|населенн|склад|станиц|пункт/u },
  { role: 'shipping', goal: 'При самовывозе узнай, кто грузит в машину покупателя. Не обещай транспорт.',
    fallback: 'А погрузка на чьей стороне?', accepts: /погруз|грузит|грузите|загруз/u }
]
const district = /(?:^|[^\p{L}])район/u
const point = /откуда|населенн|склад|станиц|хутор|элеватор|деревн|город|поселок|село |(?:точк[аиу]|место) (?:отгрузки|вывоза)/u
const loading = /погруз|грузит|загруз|погрузчик|самосвал/u
const delivery = /достав|привез|привоз|довез/u

export function dispatchProgress() {
  const covered = new Set<Topic>()
  let otherBasis = false
  function observe(question: string, answer: string) {
    // A direct question already asked need not be repeated when a seller
    // has no answer. Missing information stays null after the call.
    if (district.test(question) || district.test(answer)) covered.add('district')
    if (point.test(question) || point.test(answer)) covered.add('pickup_point')
    if (loading.test(question) || loading.test(answer)) covered.add('shipping')
    if (delivery.test(answer)) otherBasis = true
    if (/самовывоз|с места/u.test(answer)) otherBasis = false
  }
  function next(campaign?: Config) {
    if (!campaign || otherBasis) return
    const required = new Set(campaign.fields.filter(f => f.required && f.scope === 'item').map(fieldRole))
    return prompts.find(p => required.has(p.role) && !covered.has(p.role))
  }
  function repeats(question: string) {
    if (district.test(question)) return covered.has('district')
    if (point.test(question)) return covered.has('pickup_point')
    if (loading.test(question)) return covered.has('shipping')
  }
  return { observe, next, repeats }
}
