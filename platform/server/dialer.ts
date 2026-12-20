import { one, readState, write, put, pool, blockedNumber } from './store.ts'
import { ensure, id, inWindow, Problem } from './domain.ts'
import { phoneStatus, voiceStatus } from './telephony.ts'
import { scanQueue } from './follow-up.ts'
import type { Call, Contact, State, PhoneStatus } from '../shared.ts'
import { voiceProblem } from '../shared.ts'
import { runCall } from './call-session.ts'
import { t2Enabled } from './t2-line.ts'
import { destination, validateLaunch, reserveCall, type CallRequest, type Launch } from './call-reservation.ts'

export { destination } from './call-reservation.ts'
export { audioPath, analysisKey } from './call-files.ts'
export { instructions } from './dialogue.ts'
export { transcriptionHints } from './call-session.ts'

let active: { call: Call, abort: AbortController } | undefined
let starting: Launch | undefined
let draining = false
const callsDisabled = process.env.GLAS_DISABLE_CALLS === '1'
const statusTtlMs = 4_500
let phone: PhoneStatus | undefined
let until = 0
let checking: Promise<PhoneStatus> | undefined

// Share the same probe across polling clients. An explicit refresh bypasses
// the cache but does not open another AMI connection while a probe is running.
export async function status(refresh = false): Promise<PhoneStatus> {
  if (callsDisabled) {
    return {
      online: false, registered: false, busy: false, callerIds: [], extension: '',
      detail: 'Звонки на этом сервере отключены', ...voiceStatus()
    }
  }
  if (checking) return checking
  if (!refresh && phone && Date.now() < until) return phone

  checking = phoneStatus()
    .catch(() => ({
      online: false, registered: false, busy: false, callerIds: [],
      extension: 'labuser', detail: 'Стенд не отвечает', ...voiceStatus()
    }))
    .then(result => {
      phone = result
      until = Date.now() + statusTtlMs
      return result
    })
    .finally(() => { checking = undefined })
  return checking
}

export async function state(): Promise<State> {
  const [snapshot, p] = await Promise.all([readState(), status()])
  const { calls } = snapshot
  const live = active?.call
  const index = live ? calls.findIndex(c => c.id === live.id && !c.ended) : -1
  // Results and the next contact plan are committed together. Keep the
  // previous snapshot until then instead of exposing half of that update.
  if (index >= 0 && live && !live.ended) calls[index] = structuredClone(live)
  if (index >= 0 && live?.ended && live.analysisProgress) calls[index].analysisProgress = { ...live.analysisProgress }
  calls.sort((a, b) => Date.parse(b.started) - Date.parse(a.started))
  return { ...snapshot, phone: p, active: index >= 0 && live ? live.id : null }
}
export function drainDialer() {
  draining = true
  starting?.abort.abort()
  active?.abort.abort()
}
export function stop(callId: string) {
  if (starting?.id === callId) { starting.abort.abort(); return }
  ensure(active?.call.id === callId, 'Активного звонка нет', 409)
  stopMedia(active.call, active.abort)
}

// A stale browser may still show the hangup button after the PBX ended
// the conversation. Never pass that command on to the analysis worker.
export function stopMedia(call: Pick<Call, 'ended' | 'analysisProgress'>, abort: AbortController) {
  ensure(!call.ended && !call.analysisProgress, 'Разговор уже завершён. Разбор записи продолжается.', 409)
  abort.abort()
}
export function current() { return active?.call.id ?? starting?.id }

export async function startCall(input: CallRequest) {
  ensure(!callsDisabled, 'Звонки на этом сервере отключены', 403)
  validateLaunch(input)
  // Reserve synchronously, before the status check or the transaction yields.
  // This also lets shutdown cancel a pending request before AMI origination.
  ensure(!draining, 'Сервер завершает работу.', 503)
  ensure(!active && !starting, 'Линия занята', 409)
  const launch = { id: id(), abort: new AbortController() }
  starting = launch

  try {
    const line = await status(true)
    const record = await reserveCall(input, launch, line)
    const abort = launch.abort
    active = { call: record.call, abort }
    const ownsLine = () => !draining && active?.call.id === record.call.id
    void runCall(record, abort.signal, ownsLine)
      .catch(error => console.error('Не завершена обработка звонка', error?.code || 'call_error'))
      .finally(() => {
        active = undefined
        until = 0
      })
    return { id: record.call.id }

  } finally { starting = undefined }
}

let scanning = false
export async function tick() {
  if (callsDisabled || t2Enabled || draining || active || starting || scanning) return
  scanning = true
  try {
    const { rows } = await pool.query<{ doc: Contact }>(`
    SELECT doc FROM contacts
    WHERE doc->>'paused'='false' AND doc->>'scheduled' IS NOT NULL AND doc->>'phone'=$1
    ORDER BY doc->>'scheduled', id`, [destination])
    if (!rows.length || await blockedNumber(destination)) return
    await scanQueue(rows.map(row => row.doc), async c => {
      if (draining || active || starting) return 'stop'
      if (!c.authorizedVersion || !c.scheduled || !Number.isFinite(Date.parse(c.scheduled)) ||
        Date.parse(c.scheduled) > Date.now() || c.result?.conversationDeclined) return 'skip'
      const campaign = await one('campaigns', c.campaignId)
      if (c.callbackJob && Date.now() >= Date.parse(c.scheduled) + 60_000) {
        await write(async q => {
          const live = await one('contacts', c.id, q)
          if (!live.paused && live.scheduled === c.scheduled && live.callbackJob?.callId === c.callbackJob?.callId && live.callbackJob) {
            live.paused = true
            live.callbackJob.hold = 'Время прошло. Требуется новое время.'
            delete live.authorizedVersion
            await put('contacts', live, q)
          }
        })
        return 'skip'
      }
      if (campaign.paused || campaign.version !== c.authorizedVersion || c.attempts >= campaign.config.phone.attempts) return 'skip'
      if (!inWindow(campaign.config, new Date())) return 'skip'
      const voices = voiceStatus()
      const job = c.callbackJob ?? c.retryJob
      if (voiceProblem(job?.voice ?? campaign.config.phone.voice, voices)) return 'skip'
      if (job && (job.route === 'giga' || job.route === 'giga-speechkit') &&
        (!voices.gigaChatConfigured || !(job.route === 'giga-speechkit' ? voices.speechkitConfigured : voices.gigaamConfigured))) return 'skip'
      const line = await status()
      if (!line.online || !line.registered || line.busy || draining || active || starting) return 'stop'
      if (!line.callerIds.includes(campaign.config.phone.callerId)) return 'skip'
      await startCall({
        campaignId: c.campaignId,
        request: c.id + '-' + c.scheduled,
        kind: 'due',
        version: c.authorizedVersion
      })
      return 'stop'
    })
  } catch (error) {
    if (!(error instanceof Problem)) console.error('Ошибка очереди')
  } finally {
    scanning = false
  }
}
