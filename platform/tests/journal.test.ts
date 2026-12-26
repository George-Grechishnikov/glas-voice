import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'csv-parse/sync'
import type { State } from '../shared.ts'
import { dayInZone, recentDates } from '../src/filter-utils.ts'
import { csvCell } from '../src/position-export.ts'
import { journalScope, journalSelection } from '../src/journal/selection.ts'
import { answeredCalls } from '../src/activity.ts'
import { journalCSV } from '../src/journal/export.ts'
import { activeFilters, emptyFilter, matchingCalls, sortCalls, type JournalFilter } from '../src/journal/filters.ts'
import { reviewEntry } from '../src/review-model.ts'
import { reviewCue } from '../src/journal/review.ts'
import { searchCalls } from '../src/journal/presentation.ts'

test('Журнал · календарный день выбран в часовом поясе кампании, границы включены', () => {
  const day = dayInZone('Europe/Moscow')
  const midnight = Date.UTC(1970, 0, 1, 21)
  assert.equal(day(midnight - 1), '1970-01-01')
  assert.equal(day(midnight), '1970-01-02')
  const range = recentDates('Europe/Moscow', 2, midnight)
  assert.deepEqual(range, { from: day(midnight - 1), to: day(midnight) })
  assert.equal(activeFilters(emptyFilter).length, 0)
  assert.deepEqual(activeFilters({ ...emptyFilter, ...range }).map(entry => entry.key), ['from', 'to'])
})

test('Журнал · CSV экранирует разделители, переносы и формулы', () => {
  const plain = '«Журнал»;"Итог"\r\nЗапись'
  const unsafe = ['=1', '+1', '   -1', '\t@', '\u200b＝1']
  const [row] = parse([plain, ...unsafe].map(csvCell).join(';'), { delimiter: ';' })
  assert.deepEqual(row, [plain, ...unsafe.map(value => "'" + value)])
})

// Pass a private, local State snapshot, never a phone list committed as a fixture.
const path = process.env.GLAS_JOURNAL_SNAPSHOT
test('Журнал · поиск, фильтры, порядок и экспорт реального архива', { skip: !path }, t => {
  const data: State = JSON.parse(readFileSync(path!, 'utf8'))
  const before = JSON.stringify(data)
  let total = 0, hits = 0
  for (const campaign of data.campaigns) {
    const calls = data.calls.filter(call => call.campaignId === campaign.id)
    const people = new Map(data.contacts.filter(p => p.campaignId === campaign.id).map(p => [p.id, p]))
    if (!calls.length) continue
    total += calls.length
    const zone = campaign.config.phone.timezone
    const day = dayInZone(zone)
    const by = (filter: Partial<JournalFilter>) => matchingCalls(calls, zone, { ...emptyFilter, ...filter })
    assert.equal(by({ audio: 'yes' }).length + by({ audio: 'no' }).length, calls.length)
    assert.equal(by({ outcome: 'items' }).length, calls.filter(c => c.result?.items.length).length)
    assert.equal(by({ check: 'gaps' }).length, calls.filter(c => c.transcriptState?.complete === false).length)
    for (const call of calls) {
      const date = day(Date.parse(call.started))
      const rows = by({ from: date, to: date, audio: call.recording ? 'yes' : 'no', status: call.status })
      assert.ok(rows.includes(call))
      assert.ok(rows.every(r => day(Date.parse(r.started)) === date && r.recording === call.recording && r.status === call.status))
      const name = people.get(call.contactId ?? '')?.company
      for (const word of [name, call.phone, call.company]) {
        if (word) assert.ok(searchCalls(calls, zone, word, people).calls.includes(call))
      }
      const line = call.transcript.find(l => l.text.trim().length >= 6 && /[а-я]/iu.test(l.text))
      if (!line) continue
      const result = searchCalls([call], zone, line.text.toUpperCase(), people)
      assert.ok(result.calls.includes(call) && result.hits.get(call.id) === line)
      hits++
    }
    const dated = sortCalls(calls, 'oldest')
    assert.ok(dated.every((c, i) => !i || Date.parse(c.started) >= Date.parse(dated[i - 1].started)))
    const ordered = sortCalls(by({ audio: 'yes' }), 'longest')
    assert.ok(ordered.every((c, i) => !i || c.durationMs <= ordered[i - 1].durationMs))
    const csv = journalCSV(ordered, campaign, people)
    assert.equal(csv.charCodeAt(0), 0xfeff)
    const [header, ...rows]: string[][] = parse(csv, { delimiter: ';', bom: true })
    assert.ok(header.includes('Телефон') && !header.includes('Расшифровка'))
    assert.equal(rows.length, ordered.length)
    assert.ok(rows.every((row, i) => row[0] === ordered[i].id && row[header.indexOf('Запись')] === 'Да'))
  }
  assert.ok(hits && total && before === JSON.stringify(data))
  t.diagnostic('Звонков ' + total + ', проверенных переходов к тексту ' + hits)
})

test('Журнал · ссылка вне фильтра не меняет выбор, счётчик и выгрузку', { skip: !path }, t => {
  const data: State = JSON.parse(readFileSync(path!, 'utf8'))
  let checked = 0
  for (const campaign of data.campaigns) {
    assert.notEqual(journalScope(campaign.id, true), journalScope(campaign.id, false))
    const all = data.calls.filter(call => call.campaignId === campaign.id)
    const answered = answeredCalls(all)
    const linked = all.find(c => c.status !== 'answered')
    const saved = answered.at(-1)
    if (!linked || !saved) continue
    const prior = answered.map(c => c.id)
    for (const rows of [answered, []]) {
      const detail = journalSelection(all, rows, saved.id, linked.id)
      assert.equal(detail.call?.id, linked.id)
      assert.equal(detail.outside, true)
      assert.equal(detail.index, -1)
      const [, ...csv] = parse(journalCSV(rows, campaign, new Map()), { delimiter: ';', bom: true })
      assert.deepEqual(csv.map(row => row[0]), rows.length ? prior : [])
      const list = journalSelection(all, rows, saved.id, '')
      assert.equal(list.outside, false)
      assert.equal(list.call?.id, rows.length ? saved.id : undefined)
      checked++
    }
    const first = journalSelection(all, answered, saved.id, answered[0].id)
    assert.equal(first.index, 0)
    assert.equal(first.outside, false)
  }
  if (!checked) t.skip('Для проверки нужны звонки с ответом и без него в одной кампании')
})

test('Журнал · переход к спорной сумме, неясной реплике или пропуску собеседника', { skip: !path }, t => {
  const data: State = JSON.parse(readFileSync(path!, 'utf8'))
  const before = JSON.stringify(data)
  let cues = 0, gaps = 0
  for (const campaign of data.campaigns) {
    const calls = data.calls.filter(call => call.campaignId === campaign.id)
    const reviews = matchingCalls(calls, campaign.config.phone.timezone, { ...emptyFilter, check: 'review' })
    const analyzed = matchingCalls(calls, campaign.config.phone.timezone, { ...emptyFilter, check: 'done' })
    for (const call of calls) {
      const { id: key, company, phone, result } = call
      if (call.analysis?.status === 'completed' && !call.analysisProgress && call.ended && result) {
        assert.ok(analyzed.includes(call))
        const { checks, gaps } = reviewEntry({ key, company, phone, call, result }, [])
        const active = call.status === 'answered' && call.source === 'platform' && result.refusal === 'active' && !result.conversationDeclined
        assert.equal(reviews.includes(call), active && !!(checks.length || gaps.length))
      }
      const cue = reviewCue(call)
      if (!cue) continue
      cues++
      assert.ok(reviews.includes(call))
      assert.ok(cue.ms >= 0 && cue.ms < call.durationMs)
      const conflict = call.analysis?.gapPriceConflicts?.[0] ?? call.analysis?.priceCandidates?.[0]
      if (!call.edited && conflict) assert.equal(cue.ms, conflict.ms)
      else if (cue.view === 'gaps') {
        gaps++
        const candidates = call.transcriptState!.gaps.filter(g => g.speaker === 'user' && !g.reviewed && (!g.acoustic || g.proposal))
        const gap = candidates.find(g => g.ms === cue.ms)
        assert.ok(gap)
        if (!gap.proposal) {
          assert.ok(!candidates.some(g => g.proposal))
          assert.equal(gap.endMs - gap.ms, Math.max(...candidates.map(g => g.endMs - g.ms)))
        }
      } else assert.ok(!call.edited && call.analysis?.mentions?.some(m => m.status === 'unclear' && m.ms === cue.ms))
    }
  }
  assert.ok(JSON.stringify(data) === before)
  if (!cues) t.skip('В архиве нет звонков со спорными фрагментами')
  else t.diagnostic('Проверено меток ' + cues + ', из них пропусков ' + gaps)
})
