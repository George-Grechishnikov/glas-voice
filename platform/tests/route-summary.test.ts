import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routeSummary } from '../src/route-summary.ts'

// Only UI feature flags. No connector addresses, supplier data or requests.
const resources = {
  knowledge: { length: 1 },
  tools: [{ enabled: true }, { enabled: true, trigger: 'after' as const }]
}

test('Оба режима GigaChat предупреждают об отключении базы и внешних действий', () => {
  for (const route of ['giga', 'giga-speechkit'] as const) {
    const { analysis, warning, available } = routeSummary(route, resources)
    assert.match(analysis, /Mac/)
    assert.match(warning, /поиск по базе знаний.*REST.*webhook/)
    assert.match(warning, /OpenAI Realtime/)
    assert.doesNotMatch(warning, /YandexGPT/)
    assert.equal(available, '')
  }
})

test('Сервер показывает ограничения выбранного маршрута без предложения недоступных сервисов', () => {
  const { analysis, warning, available } = routeSummary('giga-speechkit', resources, true)
  assert.match(analysis, /Сервер/)
  assert.match(warning, /поиск по базе знаний.*REST.*webhook/)
  assert.doesNotMatch(analysis + warning, /Mac|OpenAI|выберите/)
  assert.equal(available, '')
})

test('YandexGPT поддерживает поиск, оба режима OpenAI поддерживают также REST и webhook', () => {
  const yandex = routeSummary('yandex', resources)
  assert.match(yandex.analysis, /Яндекс/)
  assert.equal(yandex.available, 'поиск по базе знаний')
  assert.match(yandex.warning, /REST.*webhook/)
  assert.doesNotMatch(yandex.warning, /поиск/)
  for (const route of ['realtime', 'speechkit'] as const) {
    const summary = routeSummary(route, resources)
    assert.match(summary.analysis, /OpenAI/)
    assert.match(summary.available, /поиск по базе знаний.*REST.*webhook/)
    assert.equal(summary.warning, '')
  }
})

test('Отключённые инструменты не влияют на предупреждение и выбор совместимого режима', () => {
  const tools = resources.tools.map(tool => ({ ...tool, enabled: false }))
  const onlyKnowledge = routeSummary('giga', { knowledge: resources.knowledge, tools })
  assert.match(onlyKnowledge.warning, /YandexGPT/)
  assert.doesNotMatch(onlyKnowledge.warning, /REST|webhook/)
  assert.equal(routeSummary('giga', { knowledge: [], tools }).warning, '')
  assert.equal(routeSummary('realtime', { knowledge: [], tools }).available, '')
})
