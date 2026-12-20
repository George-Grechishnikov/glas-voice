import { WebSocket } from 'ws'
import type { Fields, LocalClosing, Options, RequestPurpose, RequestTag, Result } from './campaign-contract.ts'
import { campaignInstructions, claimSession, guidedHybrid } from './campaign-session.ts'
import { responseFor } from './campaign-response.ts'
import { campaignContext } from './campaign-context.ts'
import { CampaignHistory } from './campaign-history.ts'
import { CampaignTiming } from './campaign-timing.ts'
import { phoneVad, profileOf } from './profiles.ts'
import { ElevenOutput, type Synthesize } from './eleven-output.ts'
import type { OmniVoice } from './omni.ts'
import { localOutput, PhrasePlayback, singleQuestion } from './omni-output.ts'
import { introductionFor, optOutAckFor, optOutFor } from './local-profile.ts'
import { PausePlayer, loadPauses } from './hesitations.ts'
import { PhoneInput } from './input.ts'
import type { SttPort } from './speechkit.ts'
import { TextDialog } from './yandex-dialog.ts'
import { IntroPlayback, continuation, opening } from './intro.ts'
import {
  IntroState, QuestionHistory, pickupGreeting, repeatOpening,
  declineReply
} from './intro-state.ts'
import { numberRepair, repairEcho, safeRepair } from './repair.ts'
import { Playout } from './playout.ts'
import { Stereo } from './stereo.ts'
import { Transcript, partKey } from './transcript.ts'

export type { Options, Result } from './campaign-contract.ts'
export { connectCampaign, finishTool, campaignInstructions } from './campaign-session.ts'

export function notify(opts: Options, type: string, data: Fields) {
  // A subscriber going away must never strand a channel.
  try { void Promise.resolve(opts.onEvent(type, data)).catch(() => { }) } catch { /* still return the final state */ }
}

type FunctionCall = { type: 'function_call', name: string, call_id: string, arguments: string, status?: string }

export function conduct(
  opts: Options,
  pbx: WebSocket,
  api: WebSocket,
  synth?: Synthesize | Pick<OmniVoice, 'render' | 'cancelPending'>,
  decoder?: SttPort
): Promise<Result> {
  const { local, profile, stt } = claimSession(api, decoder)
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const recording = new Stereo()
  const microphone = new PhoneInput()
  const voice = profile?.voice ?? profileOf(opts.voice)
  const renderer = local ?? (typeof synth === 'object' ? synth : undefined)
  let factory = typeof synth === 'function' ? synth : undefined
  const hybrid = guidedHybrid(opts)
  const guided = hybrid || opts.yandexOnly || opts.giga
  const externalStt = !!(opts.giga || opts.speechkit)
  const verify = !!(opts.verifyRecipient && guided && opts.turnFocus && opts.openingNotice && !opts.tools.length)
  const localNotice = verify && opts.localOpeningNotice || opts.openingNotice
  const context = campaignContext(opts, verify, localNotice)
  const missingStt = opts.giga && !opts.speechkit ? 'gigaam_unavailable' : 'speechkit_unavailable'
  const history = new CampaignHistory(send)
  const baseInstructions = campaignInstructions(opts, voice)
  const firstGreeting = opts.openingNotice ? 'При первом контакте произнеси после имени «' + opts.openingNotice + '»' : opening

  // Turn state is scoped to the call. A new onset invalidates the previous generation.
  let callerReady = false
  const speechParts: { text: string, disputed?: boolean }[] = []
  let numericRepair = ''
  // Every detection is transcribed. Only sustained speech or actual words
  // can take over a turn, including while its first audio is still pending.
  const candidates = new Map<string, { offset: number, onset: number, stop?: [number, number, number] }>()
  let weakEmpty = 0, weakWords = 0, confirmedSpeech = 0
  let closingRequest: LocalClosing | undefined
  let clarify = false, repeatAttempts = 0, localOnset = 0, localSpan = 0
  let questions = new QuestionHistory()
  const repairParts = new Set<string>()
  const actionNotices = new Set<string>(), playedNotices = new Set<string>()
  const intro = new IntroPlayback()
  let identity = new IntroState()
  let openingPart = '', resumePending = false, lastReminder = ''
  const phrasePlayback = new PhrasePlayback()
  let introCutMs: number | undefined, introHintError = false
  let detectedOnset: number | undefined
  let latestUserId = '', latestSpoken = ''
  let replyGuard: ((phrase: string) => string) | undefined
  let finalRequest: string | undefined
  let localClosureTurn: number | undefined
  let earlyCut: { ms: number, at: number, turn: number } | undefined
  let savedAudio: Promise<boolean> | undefined, firstCheckpoint = false, saving = false
  const captions = new Transcript(recording, line => notify(opts, 'transcript', line))
  const flushing = new Set<Promise<void>>()
  const unplayed = new Set<string>()
  const cancelled = new Set<string>()
  const separate = history.separate
  const pauses = new PausePlayer(opts.giga && verify && voice === 'omni' && renderer ? loadPauses() : [])
  const pauseIds = new Set<string>()
  let pauseCount = 0, localClarifications = 0, deadlineAnswers = 0, backupDelayed = false
  // This is set only between accepting a one-off waiting phrase and
  // submitting its first audio bytes. Don't play it if the result won.
  let silentAside: string | undefined
  const toolsRun = new Set<string>()
  const timing = new CampaignTiming(elapsed)
  let resolve!: (value: Result) => void
  const result = new Promise<Result>(done => { resolve = done })
  let stopped = false, finalized = false, speaking = false, finishing = false
  let turns = 0, tokens = 0, pendingLookups = 0
  let generation = 0, durationMs = 0, reason = '', active = '', requestSequence = 0
  let requested: RequestTag | undefined
  let timer: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined, grace: NodeJS.Timeout | undefined
  let mediaClosed = false, apiClosed = false, gracePassed = false, transportLost = false
  let recognitionFailed = false
  let speakingId = '', currentSpeech = '', manualId = '', endedAt = ''
  let followUp = false

  // Synthesis. Queue captions now and commit only audio confirmed by the PBX.
  const playout = new Playout(pbx, (event) => {
    if (event === 'playout_flushed') timing.confirmFlush()
    if (event === 'playout_barrier_timeout') { transportLost = true; notify(opts, event, { ms: elapsed() }) }
  }, stop)
  if (renderer) factory = localOutput(renderer, () => {
    if (closingRequest) return raw => raw // Only the local, fixed closing is allowed.
    const turn = generation
    const id = latestUserId
    // A caller can resume before the previous STT final arrives. Guard the
    // same combined text as the model, including an earlier opt-out.
    const combined = latestSpoken, unrecognized = clarify
    const caller = () => stt ? combined : captions.userText(id)
    const protect = replyGuard
    const choose = turn && opts.speechGuard ? singleQuestion(raw => {
      const clean = opts.speechGuard!(unrecognized && guided ? safeRepair(raw, questions.lastHeard) : raw, caller())
      return protect ? protect(clean) : clean
    }) : (raw: string) => raw
    const noticesThisTurn = new Set<string>()
    let acknowledged = false
    return raw => {
      if (acknowledged) return ''
      if (opts.stopRequested?.(caller())) {
        acknowledged = true
        finishing = true
        return optOutAckFor(voice)
      }
      const next = identity.filter(raw, caller(), turn)
      const notice = next && opts.unavailableAction?.(next, caller())
      if (notice) {
        if (playedNotices.has(notice) || noticesThisTurn.has(notice)) return null
        noticesThisTurn.add(notice)
        actionNotices.add(notice)
        return notice
      }
      if (next === null) return null
      const selected = questions.filter(choose(next), caller(), stt ? unrecognized : captions.emptyFinal(id))
      if (selected === null && unrecognized && guided) {
        const echo = repairEcho(questions.lastHeard)
        if (echo) return questions.filter(echo, '', true)
      }
      return selected
    }
  }, phrase => {
    const parts = opts.speechParts?.(phrase) ?? [phrase]
    if (!guided || closingRequest || clarify || !opts.openingNotice || !parts.length) return parts
    return [...identity.beforeTradeQuestion(phrase, latestSpoken, opts.openingNotice, verify ? introductionFor(voice) : undefined), ...parts]
  })
  const tts = factory ? new ElevenOutput(factory, {
    enqueue(id, index, response) {
      if (separate.has(response)) separate.add(id)
      const key = partKey(id, index)
      captions.enqueue(key, response)
      if (guided && clarify && questions.lastHeard) repairParts.add(key)
      // response.done only ends the text generation. Tool follow-ups and
      // end_call must also wait for synthesis and actual playout.
      unplayed.add(key)
    },
    audio: (id, index, data, phrase) => {
      if (stopped) return
      if (separate.has(id)) silentAside = undefined
      if (phrase) {
        const key = partKey(id, index)
        phrasePlayback.add(key, phrase, data.length)
        history.append(key, phrase)
      }
      playout.push(id, index, data)
    },
    omitted(id, index) {
      const key = partKey(id, index)
      captions.cut(key)
      unplayed.delete(key)
      phrasePlayback.clear(key)
      history.cut(key)
      forgetText(id)
      waitForTurn()
    },
    finish(id, index, text) {
      if (stopped) return
      const key = partKey(id, index)
      captions.assistant(key, history.synthesized(id, key, text))
      playout.finish(id, index)
    },
    fail: () => stop('omni_synthesis_failed')
  }) : undefined
  function forgetText(id: string) {
    if (!stopped) history.discard(id)
  }

  // Lifecycle. Stop new output before draining the last speech and recording.
  const deadline = setTimeout(() => stop('time_limit'), 175_000)
  let silence = setTimeout(() => closeAfterSpeech('silence_timeout'), 10_000)
  let greetingDue = false
  function offerGreeting() {
    if (greetingDue && !generation && !active && !speaking && !timing.hasAudio && !candidates.size) {
      greetingDue = false
      request('opening')
    }
  }
  const greeting = setTimeout(() => { greetingDue = true; offerGreeting() }, guided && opts.openingNotice ? 180 : 350)
  const abort = () => {
    if (stt && stopped) { stt.close(); settle() }
    else stop('aborted')
  }
  const autosave = setInterval(checkpoint, 2000)

  function checkpoint() {
    if (stopped || saving || !recording.durationMs) return
    firstCheckpoint = saving = true
    void recording.checkpoint(opts.recordingPath, elapsed())
      .catch(() => notify(opts, 'recording_error', { ms: elapsed() }))
      .finally(() => { saving = false })
  }

  async function finalize() {
    if (finalized) return
    finalized = true
    opts.signal.removeEventListener('abort', abort)
    clearTimeout(drain)
    clearTimeout(grace)
    stt?.close()
    candidates.clear()
    api.close()
    setTimeout(() => api.terminate(), 1200).unref()
    durationMs = Math.max(durationMs, recording.durationMs)
    const coverage = captions.finish(transportLost)
    for (const gap of coverage.transcriptGaps) notify(opts, 'transcript_gap', gap)
    const saved = await savedAudio ?? false
    if (!saved) notify(opts, 'recording_error', { ms: durationMs })
    recording.clear()
    const metrics: Fields = {
      reason, recording: saved, callerId: opts.callerId, extension: 'labuser', voice,
      introDuplicatesRemoved: identity.removed, questionDuplicatesRemoved: questions.removed,
      ...context.metrics(),
      ...(introCutMs != null ? { introCutMs, introHintError } : {}),
      ...timing.metrics(!!stt),
      ...(opts.giga ? { pauseCount, localClarifications, deadlineAnswers } : {}),
      turns, adjustedTurns: history.adjustedTurns, toolCalls: toolsRun.size, tokens,
      ...(tts ? { ttsModel: 'OmniVoice · ' + (local?.engine ?? 'local'), ttsCharacters: tts.characters, ttsStreams: tts.streams } : {}),
      ...(local ? { ttsTempo: local.tempo, ttsWarmupMs: local.warmupMs, ttsCacheHits: local.hits, ttsSynthesisMs: local.timings } : {}),
      ...(stt ? { ...stt.metrics(), weakEmpty, weakWords, confirmedSpeech } : {}),
      ...(api instanceof TextDialog ? { [opts.giga ? 'gigaTimings' : 'yandexTimings']: api.timing } : {}),
      ...coverage, ...microphone.stats(), ...playout.stats(), ...profile
    }
    notify(opts, 'end', { reason, durationMs, endedAt })
    resolve({ status: 'answered', transcript: captions.lines, durationMs, metrics })
  }

  function settle() {
    if (!stopped || finalized || !mediaClosed) return
    // An independent decoder can flush a last word after the dialog closes.
    // No pending final can arrive after cancellation or a lost worker.
    if (stt) {
      if (recognitionFailed || opts.signal.aborted || ((apiClosed || gracePassed) && !captions.pending)) finalize()
      return
    }
    if (apiClosed || (gracePassed && !captions.pending)) finalize()
  }

  function commitTail() {
    // At hangup there may be no trailing silence for server VAD. Commit
    // only a detected, open turn. Never append padding or request a reply.
    if (externalStt || stt || !gracePassed || !speakingId || manualId || apiClosed || api.readyState !== WebSocket.OPEN) return
    manualId = speakingId
    try { api.send(JSON.stringify({ type: 'input_audio_buffer.commit' })) }
    catch { transportLost = apiClosed = true }
  }

  async function closeMedia() {
    try {
      // During a local stop collect marks already travelling back from the
      // PBX, bounded by the existing 300 ms FLUSH barrier. Do not send audio.
      if (pbx.readyState === WebSocket.OPEN) {
        if (unplayed.size) await interrupt(true)
        await Promise.allSettled(flushing)
        if (pbx.readyState === WebSocket.OPEN) {
          pbx.send('FLUSH_MEDIA')
          pbx.send('HANGUP')
          pbx.close()
        }
      }
    } catch { transportLost = true; pbx.terminate() }
    finally {
      playout.close()
      mediaClosed = true
      // Start the final write immediately after the last possible PBX ACK,
      // independently of Realtime's transcription grace period.
      savedAudio = recording.finishFile(opts.recordingPath, Math.max(durationMs, recording.durationMs)).catch(() => false)
      settle()
    }
  }

  function stop(why: string) {
    if (stopped) return
    stopped = true
    tts?.cancel()
    // Drain the receiver clock for the last utterance, except after an abort.
    const tail = microphone.finish()
    if (stt) {
      if (opts.signal.aborted) stt.close()
      else {
        if (tail.length) stt.push(tail)
        stt.finish()
      }
    } else if (!externalStt && tail.length && !opts.signal.aborted && api.readyState === WebSocket.OPEN && api.bufferedAmount <= 128_000) {
      try { api.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: tail.toString('base64') })) }
      catch { transportLost = true }
    }
    clearInterval(autosave)
    durationMs = elapsed()
    endedAt = new Date().toISOString()
    reason = why
    transportLost ||= /^(giga|yandex_|speechkit_|omni_|eleven_|api_(closed|transport|error)|pbx_error|playout_|stream_error|flush_error)/.test(why)
    apiClosed ||= api.readyState !== WebSocket.OPEN
    if (active && !apiClosed && !cancelled.has(active)) {
      try { api.send(JSON.stringify({ type: 'response.cancel', response_id: active })) }
      catch { transportLost = apiClosed = true }
    }
    pauses.cancel()
    clearTimeout(deadline)
    clearTimeout(silence)
    clearTimeout(greeting)
    clearTimeout(timer)
    if (!stt) opts.signal.removeEventListener('abort', abort)
    // Keep the receiver only. A late speech_started or ASR completion may
    // still follow the last incoming frame, even when no turn looked pending.
    grace = setTimeout(() => { gracePassed = true; commitTail(); settle() }, 500)
    drain = setTimeout(finalize, 5000)
    void closeMedia()
  }

  // Dialog. Only request() may create a manually tagged turn.
  function send(message: Fields) {
    if (stopped) return
    if (externalStt && String(message.type).startsWith('input_audio_buffer.')) return stop(missingStt)
    if (api.readyState !== WebSocket.OPEN || api.bufferedAmount > 128_000) return stop('api_transport')
    try { api.send(JSON.stringify(message)) } catch { stop('api_transport') }
  }

  function request(purpose: RequestPurpose) {
    if (stopped || speaking || active || requested || closingRequest && purpose !== closingRequest) return
    // A weak sound can start during ASR and still be pending when the
    // answer is ready. Protect that response as well as active playback.
    for (const id of candidates.keys()) stt?.focus?.guard(id)
    clearTimeout(timer)
    // The creation event may arrive after an interruption or a tool result.
    // Tag requests explicitly, including the personalised opening, so they
    // cannot be mistaken for an automatic response to the next caller turn.
    const metadata: RequestTag = { purpose, turn: String(generation), request: 'manual_' + (++requestSequence) }
    requested = metadata
    const greeting = purpose === 'caller' && pickupGreeting(latestSpoken)
    const rest = guided && !questions.lastHeard &&
      (greeting || purpose === 'caller' && repeatOpening(latestSpoken) || purpose === 'clarify' && !captions.lines.some(l => l.speaker === 'user')) ?
      identity.remainingNotice(localNotice) : undefined
    const normal = purpose === 'caller' && guided && !rest
    const bareGreeting = greeting && generation === 1 && !identity.started && !timing.hasAudio
    const allowPlan = !opts.tools.length && (!resumePending || identity.disclosed || verify) && !(verify && bareGreeting)
    const selection = normal
      ? context.select(latestSpoken, questions.lastHeard, captions, identity.disclosed, allowPlan)
      : undefined
    const narrow = selection?.plan
    const guide = selection?.guide
    replyGuard = selection?.guard
    finalRequest = narrow?.endAfterReply ? metadata.request : undefined
    localClosureTurn = narrow?.move ? generation : undefined
    if (purpose === 'clarify') context.resetSupplier()
    const clarifyNumber = purpose === 'clarify' ? numericRepair : ''
    if (purpose === 'decline' && !tts) return stop('end_call')
    if ((hybrid || verify || clarifyNumber || purpose === 'decline' || opts.giga && purpose === 'opt_out') && tts) {
      const localReply = context.localReply(narrow?.localReply)
      const missedOpening = verify && purpose === 'clarify' && !identity.started && !timing.hasAudio
      const text = purpose === 'opt_out' ? optOutFor(voice) : purpose === 'decline' ? declineReply : clarifyNumber || rest || localReply ||
        (purpose === 'opening' || bareGreeting || missedOpening ? introductionFor(voice) + ' ' + localNotice :
          verify && purpose === 'clarify' ? 'Повторите, пожалуйста?' : '')
      if (text) {
        requested = undefined
        timing.cancelText()
        replyGuard = undefined
        if (resumePending) resumeIntro(false)
        if (closingRequest || narrow?.endAfterReply) finishing = true
        if (narrow?.handoff) {
          stt?.focus?.handoff()
          questions = new QuestionHistory()
          identity = new IntroState()
          context.resetSupplier()
        }
        const id = 'local_' + metadata.request
        history.rememberLocal(id, text)
        const answer = {
          id, status: 'completed', output: [{
            id, type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text }]
          }]
        }
        tts.response(answer)
        captions.response(answer)
        return
      }
    }
    // Local verification, wrong contacts and referrals are not LLM turns.
    // Do not append them and then try to retract them after generation.
    if (verify && purpose === 'caller') {
      if (!narrow) return stop('recipient_plan_missing')
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: latestSpoken }] } })
    }
    const backup = opts.giga && verify && purpose === 'caller' && api instanceof TextDialog &&
      !narrow?.endAfterReply && !narrow?.allowEnd && !closingRequest && !resumePending && !clarify && identity.disclosed ? narrow?.backup : undefined
    backupDelayed = !!backup?.afterMs
    if (backupDelayed && narrow?.hesitate && generation > 1 && elapsed() - timing.lastInterruption > 4000) {
      const onTurn = generation
      pauses.arm(onTurn, elapsed, () => !stopped && !finishing && !speaking && !currentSpeech && !closingRequest && active !== '' &&
        !cancelled.has(active) && onTurn === generation && timing.waitingForText && !playout.playing &&
        !unplayed.size && !candidates.size && !flushing.size, (text, audio) => {
          // Separate audio shares the same PBX marks and interruption barrier.
          // It never satisfies the actual response latency clock.
          const id = 'pause_' + onTurn, key = partKey(id, 0)
          pauseIds.add(id)
          separate.add(id)
          captions.enqueue(key, id)
          captions.assistant(key, text)
          captions.response({ id, status: 'completed', output: [] })
          unplayed.add(key)
          playout.push(id, 0, audio)
          playout.finish(id, 0)
        })
    }
    const response = responseFor({
      metadata, rest, plan: narrow, backup, hybrid, guided: !!guided,
      latest: latestSpoken, clarifyNumber, baseInstructions, firstGreeting,
      firstContact: !identity.started && !timing.hasAudio && !captions.lines.some(l => l.speaker === 'assistant'),
      lastHeard: questions.lastHeard, repairCount: questions.repairCount,
      voice, guide, resumePending
    })
    send({ type: 'response.create', event_id: metadata.request, response })
  }

  function waitForTurn() {
    if (stopped || active || speaking || requested || pendingLookups || unplayed.size) return
    if (verify && flushing.size) return
    clearTimeout(timer)
    if (finishing) { timer = setTimeout(() => closeAfterSpeech('end_call'), 450); return }
    if (callerReady) {
      callerReady = false
      if (closingRequest) return request(closingRequest)
      timing.expectText()
      return request(clarify ? 'clarify' : 'caller')
    }
    if (followUp) {
      followUp = false
      return request('tool_followup')
    }
  }

  function retireWait() {
    if (requested?.purpose === 'tool_wait') requested = undefined
    if (!silentAside || playout.playing || active && active !== silentAside) return
    const id = silentAside
    silentAside = undefined
    cancelled.add(id)
    if (active === id) {
      active = ''
      send({ type: 'response.cancel', response_id: id })
    }
    // The aside runs outside conversation history, only when there was no
    // in-flight playout. A text response can be done while TTS is still busy.
    tts?.cancel()
    unplayed.clear()
  }

  // A soft reply can still be waiting for its 480 ms endpoint and final.
  // Allow one bounded grace interval. Noise must not extend it repeatedly.
  function closeAfterSpeech(reason: 'end_call' | 'silence_timeout') {
    if (stopped) return
    if (closingRequest || !candidates.size) return stop(reason)
    const graceTimer = setTimeout(() => stop(reason), 2000)
    if (reason === 'end_call') timer = graceTimer
    else silence = graceTimer
  }
  function resetSilence() {
    clearTimeout(silence)
    if (!speaking && !stopped) silence = setTimeout(() => closeAfterSpeech('silence_timeout'), 10_000)
  }

  // A one-turn session instruction can
  // arrive during the caller's speech without creating a competing response
  // or adding assistant text that the caller did not hear to the conversation.
  function resumeIntro(enable: boolean) {
    resumePending = enable
    lastReminder = identity.reminder(!!opts.openingNotice)
    send({
      type: 'session.update', event_id: enable ? 'intro_arm' : 'intro_clear',
      session: {
        type: 'realtime', instructions: [identity.hasName ? campaignInstructions(opts, voice, true) : baseInstructions,
        enable ? continuation(voice, identity.hasName, !!opts.openingNotice) : '', lastReminder].filter(Boolean).join('\n')
      }
    })
  }

  function resumeIfAudible(ms: number, at: number | undefined) {
    if (!stopped && speaking && intro.interrupted(ms, at)) {
      introCutMs = ms
      resumeIntro(true)
    }
  }

  // Playout. The flush acknowledgement separates consecutive turns.
  async function interrupt(shutdown = false, callerAt?: number, receivedAt?: number) {
    const t = elapsed()
    const turn = generation
    if (active && !shutdown && !cancelled.has(active)) {
      cancelled.add(active)
      if (stt || separate.has(active)) send({ type: 'response.cancel', response_id: active })
    }
    if (tts) for (const id of tts.cancel()) forgetText(id)
    unplayed.clear()
    const previousAcks = timing.flushCount
    pauses.cancel()
    const cuts = await playout.interrupt()
    if (finalized) return
    // FLUSH_MEDIA clears the PBX queue only. Keep the receiver's jitter
    // buffer from releasing the end of the cut phrase on the next answer.
    if (opts.drainReceiver && !shutdown && !stopped && cuts.length) playout.drainReceiver()
    // An empty cuts array by itself does not prove that the caller heard
    // anything (the media socket may have closed before the last mark).
    for (const c of cuts) {
      const key = partKey(c.item_id, c.content_index)
      captions.cut(key)
      history.cut(key)
      phrasePlayback.clear(key)
    }
    if (!cuts.length || stopped) return
    const queueMs = timing.interrupted(t, previousAcks, receivedAt)
    notify(opts, 'interruption', { ms: t, queueMs })
    for (const cut of cuts) {
      if (tts) forgetText(cut.item_id)
      else if (!separate.has(cut.item_id)) send({ type: 'conversation.item.truncate', ...cut })
      if (!shutdown && openingPart === partKey(cut.item_id, cut.content_index)) {
        // A cancelled text response may arrive before the VAD start event.
        // Match only the next onset, even when it overtakes the FLUSH ACK.
        if (tts && callerAt === undefined && turn === generation && !speaking)
          earlyCut = { ms: cut.audio_end_ms, at: t, turn }
        else if (tts && turn + 1 === generation) resumeIfAudible(cut.audio_end_ms, detectedOnset)
        else if (turn === generation) resumeIfAudible(cut.audio_end_ms, callerAt)
      }
    }
  }

  playout.onConfirmed = (id, chunk, index) => {
    if (finalized) return
    resetSilence()
    const ms = recording.append(1, chunk, stopped ? durationMs : elapsed())
    const key = partKey(id, index)
    // When the caller spoke first, the server creates the introduction in
    // reply to that turn. Bind to the first actually played audio in either
    // path, excluding tool asides and previously cancelled, unplayed audio.
    if (!timing.hasAudio && !separate.has(id)) openingPart = key
    if (key === openingPart) intro.confirm(ms, chunk)
    // Keep caption boundaries at the first packet. Measure audible latency
    // independently, excluding a silent lead-in and tool-status asides.
    if (!speaking && !stopped && !separate.has(id) && timing.audible(ms, chunk, clarify) && clarify) {
      repeatAttempts++
    }
    if (!firstCheckpoint) checkpoint()
    const first = captions.confirm(key, ms, recording.outputEndMs)
    if (!recording.clipped) phrasePlayback.confirm(key, chunk.length, recording.outputEndMs, (text, end) => {
      if (!separate.has(id)) {
        identity.confirm(text)
        questions.confirm(text, repairParts.has(key))
        // The text model does not need a callable hangup tool. A farewell
        // only counts once it has actually been played on this turn.
        if (localClosureTurn === generation && !speaking && /(?:до свидания|всего доброго|всего хорошего|хорошего дня)[!.… ]*$/iu.test(text) && !text.includes('?')) finishing = true
        if (actionNotices.has(text)) playedNotices.add(text)
      }
      captions.playedPhrase(key, text, end)
    })
    if (!first) return
    if (pauseIds.has(id)) { pauseCount++; return }
    const delta = timing.firstChunk(ms, !separate.has(id) && !speaking)
    notify(opts, 'audio_out', { ms, latencyMs: delta ?? null })
  }
  playout.onPlayed = (id, index) => {
    const key = partKey(id, index)
    unplayed.delete(key)
    if (opts.drainReceiver && !stopped && !unplayed.size && !speaking) playout.drainReceiver()
    phrasePlayback.clear(key)
    captions.played(key)
    if (pauseIds.has(id)) { waitForTurn(); return }
    if (!stopped && !resumePending && identity.reminder(!!opts.openingNotice) !== lastReminder) resumeIntro(false)
    if (!stopped) history.played(id, key, speaking, !verify && !closingRequest)
    else history.cut(key)
    waitForTurn()
  }

  // Tools. An interrupted lookup cannot start another side effect.
  async function runTools(calls: FunctionCall[]) {
    const current = generation
    pendingLookups++
    clearTimeout(timer)
    const filler = setTimeout(() => {
      if (stopped || generation !== current || speaking || active || requested || unplayed.size) return
      notify(opts, 'tool_wait', { ms: elapsed() })
      request('tool_wait')
    }, 1000)
    try {
      for (const call of calls) {
        if (stopped || toolsRun.has(call.call_id)) continue
        toolsRun.add(call.call_id)
        let output: string
        if (current !== generation || finishing && call.name !== 'end_call') {
          // Don't start another side effect from an interrupted batch.
          output = '{"error":"interrupted"}'
        } else if (call.name === 'end_call') {
          if (generation === current) finishing = true
          output = '{"ok":true}'
        } else {
          try {
            if (!opts.tools.some(t => t.name === call.name)) throw Error()
            const args = JSON.parse(call.arguments)
            if (!args || Array.isArray(args) || typeof args !== 'object') throw Error()
            timing.markTool()
            output = JSON.stringify(await opts.onTool(call.name, args, call.call_id)) ?? 'null'
          } catch { output = '{"error":"tool_failed"}' }
        }
        send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.call_id, output } })
      }
    } finally {
      clearTimeout(filler)
      pendingLookups--
      if (!stopped && current === generation && !pendingLookups) retireWait()
      if (!stopped && current === generation && !finishing) followUp = true
      waitForTurn()
    }
  }

  // Caller. Both native and independent ASR feed the same turn boundaries.
  function callerStart(id: string, offset: number, onset: number) {
    if (currentSpeech && currentSpeech === id) return
    pauses.cancel()
    currentSpeech = id
    latestUserId = id
    if (verify && callerReady && latestSpoken) speechParts.unshift({ text: latestSpoken })
    latestSpoken = ''
    numericRepair = ''
    clarify = false
    localOnset = onset
    localSpan = 0
    timing.startSpeech()
    const ms = captions.start(id, offset)
    speakingId = id
    if (stopped) { commitTail(); return }
    generation++
    speaking = true
    // A tagged response may already be on the wire. In text-only mode
    // don't send a competing response until the stale one has been retired.
    if (!stt) requested = undefined
    silentAside = undefined
    if (resumePending) resumeIntro(false)
    followUp = finishing = false
    clearTimeout(silence)
    clearTimeout(timer)
    clearTimeout(greeting)
    notify(opts, 'speech_start', { ms: ms ?? elapsed() })
    const callerAt = recording.inputTime(onset)
    detectedOnset = callerAt
    if (earlyCut && earlyCut.turn + 1 === generation && elapsed() - earlyCut.at < 1000)
      resumeIfAudible(earlyCut.ms, callerAt)
    earlyCut = undefined
    const draining = playout.playing
    const flushingNow = interrupt(false, callerAt, recording.inputArrival(onset)).catch(() => stop('flush_error'))
    if (api instanceof TextDialog) api.prepareTurn()
    flushing.add(flushingNow)
    void flushingNow.finally(() => {
      flushing.delete(flushingNow)
      if (verify) waitForTurn()
    })
    callerReady = false
    timing.cancelText()
    if (draining) return flushingNow
  }
  function callerStop(id: string, offset: number, lastSound: number, detectedAt = elapsed()) {
    // A flush at hangup can return plausible digits for half a word.
    // On the local sample clock, flag less than five quiet 20 ms frames.
    const ms = captions.stop(id, offset, !!stt && stopped && offset - lastSound < 100)
    if (speakingId === id) speakingId = ''
    if (manualId === id) manualId = ''
    turns++
    if (stopped) return settle()
    if (currentSpeech && currentSpeech !== id) return
    currentSpeech = ''
    localSpan = lastSound - localOnset
    speaking = false
    resetSilence()
    timing.endSpeech(detectedAt, recording.inputTime(lastSound, true), recording.inputArrival(lastSound - 1 / 8))
    notify(opts, 'speech_stop', { ms })
  }

  function respondToSpeech(id: string) {
    // A newer onset wins over late finals. Retain the words as context,
    // but request only one answer after the current turn has also ended.
    if (speaking || id !== latestUserId) return
    const parts = speechParts.splice(0)
    const words = parts.filter(p => !p.disputed).map(p => p.text).join(' ')
    const last = parts.at(-1)
    // Keep the entire turn together. A pause before a time restriction
    // must not turn a temporary refusal into a permanent opt-out.
    if (guided && words) {
      const closing = opts.stopRequested?.(words) ? 'opt_out' : opts.endConversation?.(words) ? 'decline' : undefined
      if (closing) {
        closingRequest = closing
        callerReady = true
        followUp = false
        return waitForTurn()
      }
    }
    // A continuation can already contain the corrected value. Never
    // revive an older dispute, or let a repair override an opt-out.
    if (last?.disputed) {
      numericRepair = numberRepair(questions.lastHeard, last.text)
      clarify = callerReady = true
      return waitForTurn()
    }
    if (!words) {
      // One audible clarification per stretch of failed recognition.
      if (repeatAttempts || localSpan < 160 && !resumePending) return
      clarify = callerReady = true
      return waitForTurn()
    }
    repeatAttempts = 0
    latestSpoken = context.withoutContact(words)
    if (!verify) send({
      type: 'conversation.item.create', item: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: words }]
      }
    })
    callerReady = true
    waitForTurn()
  }

  // Independent ASR. Promote speech candidates only after speaker checks.
  const focus = stt?.focus
  function takeTurn(id: string) {
    const part = candidates.get(id)
    if (!part || part.stop || stopped || closingRequest) return
    candidates.delete(id)
    confirmedSpeech++
    callerStart(id, part.offset, part.onset)
  }
  if (stt) stt.listen({
    start(id, offset, onset) {
      captions.start(id, offset)
      candidates.set(id, { offset, onset })
      const guarded = !!(active || requested || pendingLookups || unplayed.size || playout.playing || callerReady || finishing)
      focus?.begin(id, guarded, () => takeTurn(id), { onset, playing: playout.playing })
    },
    frame: focus ? (...frame) => focus.observe(...frame, playout.playing) : undefined,
    confirmed(id) {
      if (focus) focus.sustained(id)
      else takeTurn(id)
    },
    stop(id, offset, last) {
      focus?.boundary(id, last)
      const part = candidates.get(id)
      if (!part) return callerStop(id, offset, last)
      part.stop = [offset, last, elapsed()]
      captions.stop(id, offset, stopped && offset - last < 100)
    },
    lateEvidence(id, text) {
      if (!finalized) captions.lateEvidence(id, text)
    },
    final(id, text, raw) {
      if (finalized) return
      text = text.trim()
      const priority = !!text && (!!opts.stopRequested?.(text) || !!opts.endConversation?.(text) ||
        /^(стоп|стой|останови(?:сь|тесь)?|подождите|секунду)[.!?,… ]*$/iu.test(text))
      const verdict = focus?.final(id, !!text, priority)
      if (verdict && verdict !== 'allow' && candidates.has(id)) {
        // Keep the original recording and a review gap, but never let
        // unverified background speech supply terms or cancel a reply.
        candidates.delete(id)
        captions.withhold(id, verdict)
        if (stopped) return settle()
        return offerGreeting()
      }
      const accepted = captions.user(id, text, false, raw)
      if (!accepted) return
      const part = candidates.get(id)
      candidates.delete(id)
      if (stopped) return settle()
      if (closingRequest) return
      if (text) speechParts.push({ text, disputed: accepted === 'conflict' && !priority })
      if (!part) return respondToSpeech(id)
      if (!text) {
        weakEmpty++
        return offerGreeting()
      }
      weakWords++
      if (part.onset < localOnset) return
      const ack = callerStart(id, part.offset, part.onset)
      // A quiet reply reaches us with its end already known. Wait for
      // the PBX to retire the old intro before arming timing for the next
      // reply. A newer onset during the ACK still has priority.
      const settleQuietTurn = () => {
        if (stopped || latestUserId !== id) return
        if (part.stop) callerStop(id, ...part.stop)
        respondToSpeech(id)
      }
      if (ack) void ack.then(settleQuietTurn).catch(() => stop('flush_error'))
      else settleQuietTurn()
    },
    error() {
      transportLost = true
      recognitionFailed = true
      stop(opts.giga && !opts.speechkit ? 'gigaam_error' : 'speechkit_error')
      settle()
    }
  })

  // Transport. Keep listeners synchronous to preserve media and event ordering.
  pbx.on('message', (data, binary) => {
    if (finalized || mediaClosed) return
    if (!binary) { playout.control(data.toString()); return }
    if (stopped || !Buffer.isBuffer(data) || !data.length) return
    recording.append(0, data, elapsed())
    if (!firstCheckpoint) checkpoint()
    const filtered = microphone.push(data, playout.playing)
    if (!filtered.length) return
    if (stt) stt.push(filtered)
    else if (!externalStt) send({ type: 'input_audio_buffer.append', audio: filtered.toString('base64') })
  })
  pbx.once('close', code => {
    if (!stopped && code !== 1000 && code !== 1005) transportLost = true
    stop('phone_closed')
  })
  pbx.once('error', () => { transportLost = true; stop('pbx_error') })
  api.once('close', () => {
    if (finalized) return
    transportLost = apiClosed = true
    if (stopped) settle()
    else stop('api_closed')
  })
  api.once('error', () => { transportLost = apiClosed = true; stop('api_error'); settle() })
  api.on('message', raw => {
    if (finalized) return
    try {
      const e = JSON.parse(raw.toString())
      // Drain only timestamps and final transcripts. No audio, actions or new
      // assistant turns are allowed once the phone side has ended.
      switch (e.type) {
        case 'conversation.item.input_audio_transcription.completed':
        case 'conversation.item.input_audio_transcription.failed':
          captions.user(e.item_id, e.transcript, e.type.endsWith('.failed'))
          if (speakingId === e.item_id) speakingId = ''
          return settle()
        case 'input_audio_buffer.committed':
          captions.commit(e.item_id, manualId)
          if (manualId) turns++
          if (manualId || speakingId === e.item_id) speakingId = ''
          manualId = ''
          return settle()
        case 'input_audio_buffer.speech_started':
          if (!stt) callerStart(e.item_id, e.audio_start_ms, e.audio_start_ms + phoneVad.prefix_padding_ms)
          return
        case 'input_audio_buffer.speech_stopped':
          if (!stt) callerStop(e.item_id, e.audio_end_ms, e.audio_end_ms - phoneVad.silence_duration_ms)
          return
        case 'response.output_audio_transcript.done':
          captions.assistant(partKey(e.item_id, e.content_index), e.transcript)
          return settle()
        case 'response.done':
          if (!stopped && !speaking && active === e.response.id && !cancelled.has(e.response.id)) {
            pauses.cancel()
            if (e.response.backup) {
              timing.cancelText()
              if (backupDelayed) deadlineAnswers++
              else localClarifications++
            }
            if (e.response.status === 'completed') tts?.response(e.response)
            else if (tts) void interrupt().catch(() => stop('flush_error'))
          }
          captions.response(e.response)
          if (stopped) return settle()
          break
      }
      if (stopped) {
        if (e.type === 'response.created' && api.readyState === WebSocket.OPEN)
          api.send(JSON.stringify({ type: 'response.cancel', response_id: e.response.id }))
        return
      }
      switch (e.type) {
        case 'response.created': {
          const { id, metadata } = e.response
          if (!id || cancelled.has(id) || active === id) return
          // Automatic VAD responses don't carry manual request metadata.
          const manual = metadata?.purpose !== undefined
          const matched = manual && requested && metadata.request === requested.request &&
            metadata.turn === String(generation) && metadata.purpose === requested.purpose
          if (matched || stt && manual && requested?.request === metadata.request) requested = undefined
          if (speaking || stt && !manual || manual && (!matched || metadata.purpose === 'tool_wait' && !pendingLookups)) {
            cancelled.add(id)
            if (stt && !active) active = id
            send({ type: 'response.cancel', response_id: id })
            waitForTurn()
            return
          }
          // An untagged response to the caller owns this turn. Retire a
          // pending local request before it can overtake that response.
          if (!manual) requested = undefined
          earlyCut = undefined
          active = id
          if (metadata?.purpose === 'opt_out' || matched && metadata.request === finalRequest) finishing = true
          clearTimeout(timer)
          if (metadata?.purpose === 'tool_wait') {
            separate.add(active)
            silentAside = active
          }
          else if (resumePending) resumeIntro(false)
          break
        }
        case 'response.output_text.delta':
        case 'response.output_text.done':
          if (tts && !speaking && active === e.response_id && !cancelled.has(e.response_id)) {
            if (timing.waitingForText && (e.delta || e.text)) {
              pauses.cancel()
              timing.receiveText()
            }
            tts.text(e, e.type === 'response.output_text.done')
          }
          break
        case 'response.output_audio.delta':
          if (speaking || active !== e.response_id || cancelled.has(e.response_id)) return
          return stop('omni_unexpected_audio')
        case 'response.done': {
          const r = e.response
          const wasActive = r.id === active
          if (wasActive) active = ''
          tokens += r.usage?.total_tokens ?? 0
          if (!wasActive || cancelled.has(r.id) || speaking) { waitForTurn(); break }
          if (r.status === 'failed') return stop('api_response_failed')
          if (r.status === 'completed' && !separate.has(r.id)) {
            const calls: FunctionCall[] = (r.output ?? []).filter((o: FunctionCall) =>
              o.type === 'function_call' && o.call_id && (!o.status || o.status === 'completed'))
            if (calls.length) {
              void runTools(calls).catch(() => stop('tool_error'))
              return
            }
          }
          waitForTurn()
          break
        }
        case 'error':
          if (opts.giga) return stop('gigachat_failed')
          if (opts.yandexOnly) return stop('yandex_dialog_failed')
          if (tts && e.error?.event_id?.startsWith('discard_tts_') && e.error?.code === 'item_not_found') break
          if (e.error?.event_id === 'intro_arm' || e.error?.event_id === 'intro_clear') {
            introHintError = true
            resumePending = false
          }
          else if (!['response_cancel_not_active', 'conversation_already_has_active_response', 'audio_end_ms_out_of_bounds'].includes(e.error?.code))
            stop('api_error')
          else if (e.error.code === 'conversation_already_has_active_response' &&
            (!e.error.event_id || e.error.event_id === requested?.request)) {
            // Never drop a recognized turn and then wait for a silence timeout.
            if (stt && (requested?.purpose === 'caller' || requested?.purpose === 'clarify')) {
              if (!active) return stop('api_error')
              callerReady = true
            }
            requested = undefined
          }
          break
      }
    } catch { transportLost = true; stop('stream_error') }
  })
  opts.signal.addEventListener('abort', abort, { once: true })
  if (opts.signal.aborted) abort()
  else if (opts.yandexOnly && !stt) stop('yandex_dialog_unavailable')
  else if (!!stt !== externalStt) stop(missingStt)
  else if (!tts) stop('omni_unavailable')
  return result
}
