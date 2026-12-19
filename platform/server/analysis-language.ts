/// <reference lib="esnext.temporal" />
import type { Config } from '../shared.ts'
import { norm, numericText } from '../language/evidence.ts'

// The editor and server must interpret quotes and units identically.
// Scheduling additionally depends on the campaign clock and time zone.
export { norm, numericText, quoteSource, tradeNumbers, spokenTonnes, compareReadings,
  type TradeNumber } from '../language/evidence.ts'

const months = ['январ','феврал','март','апрел','ма','июн','июл','август','сентябр','октябр','ноябр','декабр']
const weekdays = ['понедельник','вторник','сред','четверг','пятниц','суббот','воскресень']
const daySuffixes = '(?:а|у|е|ы)?'
const word = (s: string) => new RegExp('(?:^| )' + s + '(?= |$)', 'u')
const clock = (s: string) => Temporal.PlainTime.from(s)

export type Appointment = { utc: string, date: string, explicitDay: boolean, explicitTime: boolean, evening: boolean, monthOnly: boolean }

// Relative requests are anchored to the call, never to the worker's local clock.
// A month-only request schedules the first opening of that month, not an asserted sale date.
export function appointment(text: string, started: string, phone: Config['phone'], allowHistoricalField=false): Appointment | null {
  try {
    const anchor = Temporal.Instant.from(started).toZonedDateTimeISO(phone.timezone)
    const today = anchor.toPlainDate()
    const original = norm(text)
    if (/(?:не раньше|не позже|не вечером|может быть|примерно|приблизительно|около |между |через некоторое| или | либо |плюс.минус)/u.test(original)) return null
    if ((original.match(/\d{1,2}:\d{2}/gu) ?? []).length > 1 || /\d\s*[-–—]\s*\d/u.test(original.replace(/\d{4}-\d{2}-\d{2}/gu,''))) return null
    const dateDigits = original.match(/(?:^|\D)(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?(?!\d)/u)
    const iso = original.match(/(?:^|\D)(\d{4}-\d{2}-\d{2})(?!\d)/u)
    const clean = numericText(original.replace(dateDigits?.[0] ?? '', ' ').replace(iso?.[0] ?? '', ' '))
    const evening = /вечер/u.test(clean)
    const dayOfWeek = weekdays.findIndex(day => word(day + daySuffixes).test(clean)) + 1
    const month = months.findIndex((m, i) => word(m + (i === 4 ? '(?:й|я|е)' : '(?:ь|я|а|е)?')).test(clean)) + 1
    const intervals=[...clean.matchAll(/(?:^| )через (?:(\d+) )?(день|дня|дней|недел[июья]|месяц(?:а|ев)?)(?= |$)/gu)]
    if(intervals.length>1)return null
    const after=intervals[0]
    if(after && ((!after[1]&&!/^(?:день|неделю|месяц)$/u.test(after[2])) ||
        /(?:половин|четверт|с лишним| и \d+ |через \d+ (?:минут|час))/u.test(clean)))return null
    const relative = ['сегодня', 'завтра', 'послезавтра'].findIndex(d => word(d).test(clean))
    let date = today
    let day = false, monthOnly = false
    if ([dateDigits,iso,month,after,dayOfWeek,relative >= 0].filter(Boolean).length > 1) return null
    if (iso) {
      date = Temporal.PlainDate.from(iso[1])
      day = true
    } else if (dateDigits || month) {
      const explicit = month ? clean.match(new RegExp('(?:^| )(\\d{1,2}) ' + months[month-1], 'u')) : null
      const d = Number(dateDigits?.[1] ?? explicit?.[1] ?? 1)
      const year = dateDigits?.[3] ?? clean.match(/(?:^| )(20\d\d)(?: |$)/u)?.[1]
      const m = Number(dateDigits?.[2] ?? month)
      if (!dateDigits && !explicit && /начале|конце|середине|числ|\p{L}ого |\p{L}его /u.test(clean)) return null
      day = !!(dateDigits || explicit)
      monthOnly = !day
      if (monthOnly && m === today.month && (!year || Number(year) === today.year)) return null
      date = Temporal.PlainDate.from({year: Number(year || today.year), month:m, day:d}, {overflow:'reject'})
      if (!year && Temporal.PlainDate.compare(date,today) < 0) date = date.add({years:1}, {overflow:'reject'})
    } else if (after) {
      const count=Number(after[1]??1)
      if(!Number.isSafeInteger(count)||count<=0)return null
      day = true
      // Use a calendar month in the campaign's timezone, not 30 × 24 hours.
      // With no spoken hour, the opening time remains a scheduling default
      // and the caller receives explicitTime=false.
      date = after[2].startsWith('месяц') ? date.add({months:count}) :
        date.add({days:count * (after[2].startsWith('недел') ? 7 : 1)})
    } else if (dayOfWeek) {
      day = true
      date = date.add({ days: (dayOfWeek - today.dayOfWeek + 7) % 7 || 7 })
    } else if (relative >= 0) {
      date = date.add({days: relative})
      day = true
    }
    const interval = clean.match(/через (\d+) (минут[уы]?|час(?:а|ов)?)(?= |$)/u)
    if (interval && !day && !monthOnly && !evening) {
      const n = Number(interval[1])
      if (n < 1 || n > 1440) return null
      const target = anchor.add({minutes: interval[2].startsWith('час') ? 60*n : n})
      return {utc:target.toInstant().toString({smallestUnit:'millisecond'}), date:target.toPlainDate().toString(),
        explicitDay:true, explicitTime:true, evening:false, monthOnly:false}
    }
    const digits = original.match(/(?:^|\D)(\d{1,2}):(\d{2})(?!\d)/u)
    const withoutDay = month ? clean.replace(new RegExp('(?:^| )\\\\d{1,2} '+months[month-1]+'[^ ]*','u'),' ') : clean
    const spoken = withoutDay.match(/(?:^| )(?:в|во|к|на|вечером в) (\d{1,2})(?: час(?:а|ов)?)?(?: (\d{1,2})(?!\d))?(?= |$)/u)
    const match = digits ?? spoken
    if (!match && !day && !monthOnly && !evening) return null
    if (!match && (/(утр|днем|обед|полдень|ноч|после |до |половин|четверт)/u.test(clean) || /\d/u.test(clean) && !month && !after)) return null
    if (match && /после |до |половин|без четверт|без \d/u.test(clean)) return null
    let time = clock(evening ? phone.evening : phone.start)
    if (match) {
      let hour = Number(match[1])
      if (hour < 12 && evening) hour += 12
      if (hour < 12 && /(?<!\p{L})(?:дня|днем|пополудни)(?!\p{L})/u.test(clean)) hour += 12
      time = Temporal.PlainTime.from({hour, minute:Number(match[2] ?? 0)}, {overflow:'reject'})
    }
    const target = date.toPlainDateTime(time).toZonedDateTime(phone.timezone, {disambiguation:'reject'})
    // Generic date fields can contain a date of a past event. Never infer a
    // past year, and never permit this exception for an actual callback.
    const explicitYear=!!(iso || dateDigits?.[3] || month && /(?:^| )20\d\d(?: |$)/u.test(clean))
    if (Temporal.ZonedDateTime.compare(target, anchor) <= 0 && !(allowHistoricalField && (explicitYear || relative===0))) return null
    return {utc:target.toInstant().toString({smallestUnit:'millisecond'}), date:date.toString(),
      explicitDay:day, explicitTime:!!match, evening, monthOnly}
  } catch { return null }
}
