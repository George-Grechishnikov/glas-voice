import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fieldRole } from '../field-roles.ts'
import type { Call, Campaign, Config } from '../shared.ts'

// This browser only sees the temporary HTTP server with a detached archive.
// Allow preview, never a save, a correction, a call or a provider request.
export async function exerciseSchemaPreview(port: number, call: Call, campaign: Campaign) {
  assert.ok(port > 0 && port !== 4343 && call.ended && call.campaignId === campaign.id)
  const base = 'http://127.0.0.1:' + port + '/'
  const endpoint = base + 'api/calls/' + call.id + '/preview'
  const items = campaign.draft.fields.filter(field => field.scope === 'item')
  const index = items.findIndex(field => fieldRole(field) === 'culture')
  const original = items[index]
  assert.ok(original?.type === 'text')
  const { chromium } = createRequire(import.meta.url)(process.env.GLAS_TEST_PLAYWRIGHT || 'playwright')
  const browser = await chromium.launch({
    executablePath: process.env.GLAS_TEST_CHROME, headless: true,
    args: ['--disable-background-networking', '--mute-audio']
  })
  try {
    for (const [section, width] of [['fields', 1366], ['fields', 390], ['rules', 390]] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 }, serviceWorkers: 'block', colorScheme: 'light', reducedMotion: 'reduce'
      })
      const errors: string[] = []
      let requests = 0
      await context.route('**/*', (route: any) => {
        const request = route.request()
        if (request.url().startsWith(base) && ['GET', 'HEAD'].includes(request.method())) return route.continue()
        if (request.url() === endpoint && request.method() === 'POST' && ++requests === 1) {
          const body = request.postDataJSON()
          if (body?.campaignId === campaign.id && Object.keys(body).sort().join() === 'campaignId,fields,rules,stages') {
            return route.continue()
          }
        }
        errors.push('Неожиданный запрос из предпросмотра')
        return route.abort()
      })
      const page = await context.newPage()
      page.setDefaultTimeout(6000)
      page.on('pageerror', () => errors.push('Ошибка страницы'))
      await page.clock.setFixedTime(new Date(call.ended))
      await page.addInitScript((id: string) => localStorage.setItem('glas.campaign', id), campaign.id)
      await page.goto(base + '#campaigns/' + section)
      const preview = page.locator('details.schema-preview')
      await preview.waitFor()
      const theme = page.getByRole('switch', { name: 'Тёмная тема' })
      assert.equal(await theme.getAttribute('aria-checked'), 'false')
      await theme.click()
      await page.locator('html[data-theme=dark]').waitFor()
      assert.equal(await page.locator('html.changing-theme').count(), 0)
      await page.reload()
      await preview.waitFor()
      assert.equal(await theme.getAttribute('aria-checked'), 'true')
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark')
      if (section === 'fields') {
        // Recreate a field using the archived definition, without fabricating
        // a question or answer. All edits stay in this browser context.
        const rows = page.locator('.field-edit')
        const tax = items.find(field => fieldRole(field) === 'vat')
        if (tax && items.length > 5) {
          const search = page.getByLabel('Поиск поля')
          await search.fill(tax.label)
          const taxRow = page.locator('#draft-field-' + tax.id)
          await taxRow.locator('.field-summary').click()
          const input = taxRow.getByLabel('Название поля', { exact: true })
          assert.equal(await input.count(), 1)
          assert.equal(await input.inputValue(), tax.label)
          await input.fill('')
          assert.ok(await input.isVisible(), 'editing must not hide a field that stops matching the search')
          await input.fill(tax.label)
          await search.press('Escape')
          assert.equal(await rows.count(), items.length)
        }
        const row = rows.nth(index)
        await row.locator('.field-summary').click()
        assert.ok(await row.getByLabel('Название поля').inputValue() === original.label)
        page.once('dialog', (dialog: any) => dialog.message().startsWith('Удалить поле из черновика?')
          ? dialog.accept() : dialog.dismiss())
        await row.getByTitle('Удалить поле', { exact: true }).click()
        await page.getByRole('button', { name: 'Поле', exact: true }).click()
        const created = rows.last()
        await created.getByLabel('Название поля').fill(original.label)
        await created.getByRole('checkbox').setChecked(original.required)
        await created.locator('.field-settings summary').click()
        await created.locator('.field-options select').selectOption('culture')
      }

      await preview.locator('summary').filter({ hasText: 'Пример разбора' }).click()
      const [response] = await Promise.all([
        page.waitForResponse((res: any) => res.url() === endpoint && res.request().method() === 'POST'),
        preview.getByRole('button', { name: 'Показать результат', exact: true }).click()
      ])
      assert.equal(response.status(), 200)
      const submitted: Pick<Config, 'fields' | 'stages' | 'rules'> = response.request().postDataJSON()
      assert.equal(submitted.fields.length, campaign.draft.fields.length)
      assert.equal(submitted.rules.length, campaign.draft.rules.length)
      const culture = submitted.fields.find(field => fieldRole(field) === 'culture')
      assert.ok(culture && culture.label === original.label)
      assert.equal(culture.id !== original.id, section === 'fields')
      const { result, analysis } = await response.json() as Pick<Call, 'result' | 'analysis'>
      assert.equal(analysis?.status, 'completed')
      const value = result?.items.find(item => item.fields[culture.id]?.value != null)?.fields[culture.id]
      assert.ok(value?.value != null && value.quote)
      const output = preview.locator('.schema-preview-result')
      await output.waitFor({ state: 'visible' })
      const reading = output.locator('section details').filter({ hasText: culture.label }).first()
      assert.ok((await reading.locator('summary').innerText()).includes(String(value.value)))
      await reading.locator('summary').click()
      assert.ok((await reading.locator('p').innerText()).includes(value.quote))
      const slider = output.getByRole('slider', { name: 'Реплика разговора' })
      const linked = call.transcript.findIndex(line => line.ms === value.ms)
      if (linked >= 0) {
        await page.waitForFunction((n: number) => document.querySelector<HTMLInputElement>(
          '.transcript-strip input')?.valueAsNumber === n, linked)
      }
      if (call.transcript.length > 1) {
        const bars = output.locator('.strip-track i')
        const length = call.transcript.length
        if (await bars.count() === length) {
          await slider.evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          // The thumb must match the turn width, especially on small screens.
          for (const turn of [0, Math.floor(length / 2), length - 1]) {
            const box = await bars.nth(turn).boundingBox()
            assert.ok(box)
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
            assert.equal(await slider.inputValue(), String(turn))
          }
        }
        await slider.press('End')
        assert.equal(await slider.inputValue(), String(call.transcript.length - 1))
        const previous = output.getByRole('button', { name: 'Предыдущая реплика' })
        await previous.click()
        assert.equal(await slider.inputValue(), String(call.transcript.length - 2))
        await slider.press('Home')
        assert.ok(await previous.isDisabled())
        assert.ok((await output.locator('.strip-caption').textContent()).includes(call.transcript[0].text))
      }
      assert.ok(await output.evaluate((node: HTMLElement) => {
        const rect = node.getBoundingClientRect()
        return rect.left >= -1 && rect.right <= innerWidth + 1 &&
          document.documentElement.scrollWidth <= innerWidth + 1
      }), 'Результат не помещается на экране при ширине ' + width)
      // Recoloring a draft must preserve both the preview and unsaved edits.
      await theme.click()
      await page.locator('html[data-theme=light]').waitFor()
      assert.ok(await output.isVisible())
      assert.equal(requests, 1)
      // Changing the draft must hide any stale results without re-submission.
      if (section === 'fields') {
        await page.locator('.field-edit').last().getByRole('checkbox').click()
      } else {
        const condition = page.getByRole('combobox', { name: 'Условие', exact: true }).first()
        await condition.selectOption(await condition.inputValue() === 'empty' ? 'filled' : 'empty')
      }
      await output.waitFor({ state: 'detached' })
      assert.equal(requests, 1)
      assert.deepEqual(errors, [])
      await context.close()
    }
  } finally { await browser.close() }
}
