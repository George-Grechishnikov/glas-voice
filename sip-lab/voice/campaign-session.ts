import { WebSocket } from 'ws'
import type { Options, Tool } from './campaign-contract.ts'
import { campaignProfile, connection, foreground, phoneVad, phoneNoise, profileOf } from './profiles.ts'
import { OmniVoice, omniConfigured } from './omni.ts'
import { introductionFor, localVoiceStyle } from './local-profile.ts'
import { SpeakerFocus } from './speaker-focus.ts'
import { SpeechKit, speechkitConfigured, type SttPort } from './speechkit.ts'
import { GigaAMStandby } from './gigaam-standby.ts'
import { GigaAM, gigaamConfigured } from './gigaam.ts'
import { gigaChatConfigured, gigaChatModel, gigaTransport } from './gigachat.ts'
import { TextDialog, yandexDialog, yandexDialogConfigured, yandexDialogModel } from './yandex-dialog.ts'
import { LocalStt } from './local-stt.ts'
import { conversationProtocol, type CampaignVoice } from './intro.ts'
import { recognizers, unsupportedOption } from './recognition.ts'

export const finishTool: Tool = {
  name: 'end_call', description: 'Заверши разговор по просьбе собеседника либо после окончательного прощания. Не вызывай для промежуточного уточнения.',
  parameters: { type: 'object', properties: {}, additionalProperties: false }
}

type InputProfile = {
  voice: CampaignVoice
  dialogModel: string
  noiseReduction: string
  vadThreshold?: number
  inputTranscription: string
  reasoningEffort: string
}

type PreparedSession = {
  local: OmniVoice
  profile?: InputProfile
  recognizer?: SttPort
}
const prepared = new WeakMap<WebSocket, PreparedSession>()

// Before the first media packet the dialog owns the decoder. Transfer it
// exactly once so a disconnect during the call can still yield a final word.
// A caller-provided decoder may differ from the one prepared for the socket.
export function claimSession(api: WebSocket, decoder?: SttPort) {
  const session = prepared.get(api)
  const stt = decoder ?? session?.recognizer
  if (session && stt === session.recognizer) session.recognizer = undefined
  return { local: session?.local, profile: session?.profile, stt }
}

export function guidedHybrid(opts: Options) {
  return !!(opts.speechkit && !opts.giga && !opts.yandexOnly && opts.turnFocus && opts.openingNotice && !opts.tools.length)
}
export function campaignInstructions(opts: Pick<Options, 'instructions' | 'speechkit' | 'giga' | 'openingNotice'>, voice: CampaignVoice, introduced = false) {
  return [opts.instructions, opts.speechkit || opts.giga ?
    'Ты получаешь распознанную речь собеседника на русском языке. В тексте возможны ошибки и пропуски пунктуации. При сомнении коротко переспроси, не додумывай числа, название или время. Если собеседник продолжил фразу, учитывай её части вместе.' : foreground, conversationProtocol(!!opts.openingNotice),
    localVoiceStyle(false, introduced, voice)].join('\n')
}

// Preparation never sends caller audio and never starts a response.
export async function connectCampaign(opts: Options) {
  if (opts.tools.some(t => t.name === finishTool.name)) throw Error('reserved_tool')
  const voice = profileOf(opts.voice)
  if (opts.giga) {
    if (opts.yandexOnly || opts.tools.length) throw Error('giga_route_conflict')
    if (!opts.speechkit && !gigaamConfigured()) throw Error('gigaam_unavailable')
    if (!gigaChatConfigured()) throw Error('gigachat_unavailable')
  }
  if (opts.yandexOnly && (!opts.speechkit || !yandexDialogConfigured())) throw Error('yandex_dialog_unavailable')
  if (opts.speechkit && !speechkitConfigured()) throw Error('speechkit_unavailable')
  if (opts.signal.aborted || !omniConfigured(voice)) throw Error('omni_unavailable')
  const profile = campaignProfile(voice, opts.instructions)
  // Text-only routes never read an OpenAI credential.
  const remote = opts.yandexOnly || opts.giga ? undefined : connection(profile)
  const local = OmniVoice.forCall(() => { }, voice)
  let stt: SpeechKit | GigaAM | undefined
  const dispose = () => { local.close(); stt?.close() }
  opts.signal.addEventListener('abort', dispose, { once: true })
  try {
    // Both text-only GigaChat routes share the same dialogue and local TTS.
    // SpeechKit owns the sample clock. A warm local decoder only handles
    // missing finals or takes over when the remote stream fails.
    const standby = opts.giga && opts.speechkit && gigaamConfigured() ? new GigaAMStandby() : undefined
    if (opts.giga && opts.speechkit) stt = new SpeechKit(standby)
    else if (opts.giga) stt = new GigaAM()
    else if (opts.speechkit) stt = new SpeechKit((opts.yandexOnly || guidedHybrid(opts)) && LocalStt.available() ? new LocalStt() : undefined)
    if (stt) stt.focus = new SpeakerFocus()
    await Promise.all([local.prepare(), standby?.prepare().catch(() => standby.close()), stt?.prepare().catch(err => {
      if (opts.speechkit) throw Error('speechkit_unavailable')
      if (opts.giga) throw Error('gigaam_unavailable')
      throw err
    })])
    if (!local.alive || opts.signal.aborted) throw Error()
  } catch (e) {
    opts.signal.removeEventListener('abort', dispose)
    dispose()
    if (e instanceof Error && (e.message === 'speechkit_unavailable' || e.message === 'gigaam_unavailable')) throw e
    throw Error('omni_unavailable')
  }
  const resources: PreparedSession = { local, recognizer: stt }
  const release = (dialog?: WebSocket) => {
    // Until media starts the connection owns the recognizer. After conduct()
    // takes it, a closed dialog must not discard a pending final transcript.
    if (dialog && !resources.recognizer) stt = undefined
    opts.signal.removeEventListener('abort', dispose)
    dispose()
  }
  if (!remote) {
    try {
      if (!stt) throw Error('recognizer_missing')
      const notice = opts.openingNotice ? introductionFor(voice) + ' ' + opts.openingNotice : undefined
      const instructions = campaignInstructions(opts, voice)
      const tools = [...opts.tools, finishTool]
      const dialog = opts.giga
        ? new TextDialog(instructions, tools, await gigaTransport(opts.signal), notice, voice).asSocket()
        : yandexDialog(instructions, tools, notice, voice)
      if (opts.signal.aborted) { dialog.terminate(); throw Error('aborted') }
      prepared.set(dialog, resources)
      resources.profile = {
        voice, dialogModel: opts.giga ? gigaChatModel : yandexDialogModel, noiseReduction: 'local',
        inputTranscription: opts.speechkit ? 'Yandex SpeechKit v3 · ru-RU' : 'GigaAM-v4 RNN-T · ru · 160 ms', reasoningEffort: 'default'
      }
      dialog.once('close', () => release(dialog))
      dialog.on('error', () => { })
      stt.onUnavailable(() => dialog.terminate())
      return dialog
    } catch { release(); throw Error(opts.giga ? 'gigachat_unavailable' : 'yandex_dialog_unavailable') }
  }
  const { url, authorization } = remote
  const choices = recognizers(opts.transcriptionHints)
  let choice = 0, minimal = profile.model === 'gpt-realtime-2.1-mini'
  const session = {
    ...profile.session,
    instructions: campaignInstructions(opts, voice),
    tools: [...opts.tools, finishTool].map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters })),
    tool_choice: 'auto',
    audio: {
      ...profile.session.audio,
      input: {
        ...profile.session.audio.input,
        turn_detection: { ...profile.session.audio.input.turn_detection, silence_duration_ms: phoneVad.silence_duration_ms }
      }
    }
  }
  let api: WebSocket
  try {
    api = new WebSocket(url, {
      headers: { Authorization: authorization }, handshakeTimeout: 9000,
      followRedirects: false, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024
    })
  } catch (e) { release(); throw e }
  prepared.set(api, resources)
  api.once('close', () => release(api))
  stt?.onUnavailable(() => api.terminate())
  api.on('error', () => { }) // connection close is handled by the active phase
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(fail, 12_000)
    let update = 0
    function configure() {
      const input = stt ? { turn_detection: null } : { ...session.audio.input, transcription: choices[choice] }
      api.send(JSON.stringify({
        type: 'session.update', event_id: 'prepare_' + (++update), session: {
          ...session, ...(minimal ? { reasoning: { effort: 'minimal' } } : {}), audio: { ...session.audio, input }
        }
      }))
    }
    function remove() {
      clearTimeout(timer)
      api.off('message', onMessage)
      api.off('close', fail)
      opts.signal.removeEventListener('abort', fail)
    }
    function fail() {
      remove()
      api.terminate()
      reject(Error('realtime_unavailable'))
    }
    function onMessage(raw: WebSocket.RawData) {
      try {
        const e = JSON.parse(raw.toString())
        if (e.type === 'error') {
          if (!update || !e.error || (e.error.event_id && e.error.event_id !== 'prepare_' + update)) return fail()
          const option = unsupportedOption(e.error)
          if (minimal && (option === 'reasoning' || option === 'unspecified')) minimal = false
          else if (!stt && choice + 1 < choices.length && (option === 'transcription' || option === 'unspecified')) choice++
          else return fail()
          return configure()
        }
        if (e.type === 'session.created' && !update) return configure()
        if (e.type !== 'session.updated') return
        const { input } = e.session.audio
        const validOutput = e.session.output_modalities?.join() === 'text'
        if (!validOutput || !e.session.tools?.some((tool: Tool) => tool.name === 'end_call')) return fail()
        const dialogModel = typeof e.session.model === 'string' && e.session.model ? e.session.model : profile.model
        if (stt) {
          if (input?.turn_detection != null) return fail()
          resources.profile = {
            voice, dialogModel, noiseReduction: 'local', inputTranscription: 'Yandex SpeechKit v3 · ru-RU',
            reasoningEffort: e.session.reasoning?.effort ?? 'default'
          }
        } else {
          if (input.format.type !== 'audio/pcma' || !input.turn_detection?.create_response ||
            !input.turn_detection.interrupt_response || !input.transcription?.model) return fail()
          resources.profile = {
            voice, dialogModel, noiseReduction: input.noise_reduction?.type === phoneNoise.type ? phoneNoise.type : 'off',
            inputTranscription: input.transcription.model, reasoningEffort: e.session.reasoning?.effort ?? 'default',
            vadThreshold: input.turn_detection.threshold
          }
        }
        remove()
        resolve(api)
      } catch { fail() }
    }
    api.on('message', onMessage)
    api.once('close', fail)
    opts.signal.addEventListener('abort', fail, { once: true })
    if (opts.signal.aborted) fail()
  })
}
