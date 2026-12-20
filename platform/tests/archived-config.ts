import assert from 'node:assert/strict'
import type { Call, Config } from '../shared.ts'

// Each replay must use the published version heard by the caller.
// The current campaign may even have an unpublished draft.
export function archiveVersions() {
  const cache = new Map<string, Config>()
  return async ({ campaignId, version }: Pick<Call, 'campaignId' | 'version'>) => {
    assert.ok(/^[A-Za-z0-9_-]+$/u.test(campaignId) && Number.isSafeInteger(version) && version > 0)
    const url = 'http://127.0.0.1:4343/api/campaigns/' + campaignId + '/versions/' + version
    let config = cache.get(url)
    if (!config) {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(6000) })
      assert.ok(response.ok, 'Не удалось прочитать опубликованную версию кампании')
      const data: Config = await response.json()
      cache.set(url, data)
      config = data
    }
    return structuredClone(config)
  }
}
