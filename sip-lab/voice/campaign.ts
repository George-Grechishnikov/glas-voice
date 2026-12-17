import { WebSocket } from 'ws'
import { connection, foreground, phoneVad, phoneNoise, selectProfile, spokenText } from './profiles.ts'
import { ElevenOutput, prepareEleven, type Synthesize } from './eleven-output.ts'
import { elevenModel } from './eleven.ts'
import { OmniVoice, omniConfigured } from './omni.ts'
import { localOutput, PhrasePlayback, singleQuestion } from './omni-output.ts'
import { introduction, localVoiceStyle } from './local-profile.ts'
import { hasSound } from './pcma.ts'
import { PhoneInput } from './input.ts'
import { SpeechKit,speechkitConfigured,type SttPort } from './speechkit.ts'
import { yandexDialog,yandexDialogConfigured,yandexDialogModel } from './yandex-dialog.ts'
import { IntroPlayback, continuation, opening, protocol, type CampaignVoice } from './intro.ts'
import { recognizers, unsupportedOption, type TranscriptionHints } from './recognition.ts'
import { Playout } from './playout.ts'
import { Stereo } from './stereo.ts'
import { Transcript, partKey, type Line } from './transcript.ts'

type Fields = Record<string,unknown>
type Tool = { name:string, description:string, parameters:Fields }
export type Options = {
  id:string, callerId:string, instructions:string, tools:Tool[],
  transcriptionHints?:TranscriptionHints,voice?:CampaignVoice,
  speechkit?:boolean,yandexOnly?:boolean,
  speechGuard?:(phrase:string,latestUser:string)=>string,
  stopRequested?:(latestUser:string)=>boolean,
  onTool:(name:string,args:Fields,toolCallId:string)=>Promise<unknown>,
  onEvent:(type:string,data:Fields)=>void, recordingPath:string, signal:AbortSignal
}
export type Result = {
  status:'answered'|'busy'|'failed'|'no_answer',
  transcript:Line[], durationMs:number, metrics:Fields
}

export function notify(opts:Options,type:string,data:Fields) {
  // A subscriber going away must never strand a channel.
  try { void Promise.resolve(opts.onEvent(type,data)).catch(()=>{}) } catch { /* still return the final state */ }
}

const finishTool: Tool = {
  name:'end_call', description:'Заверши разговор по просьбе собеседника либо после окончательного прощания. Не вызывай для промежуточного уточнения.',
  parameters:{type:'object',properties:{},additionalProperties:false}
}
const vadSilenceMs = phoneVad.silence_duration_ms
const inputProfile=new WeakMap<WebSocket,{voice:CampaignVoice,noiseReduction:string,vadThreshold?:number,inputTranscription:string,reasoningEffort:string}>()
const synthesis=new WeakMap<WebSocket,Synthesize>()
const recognizer=new WeakMap<WebSocket,SttPort>()
const localVoices=new WeakMap<WebSocket,OmniVoice>()
const campaignVoice=(opts:Options):CampaignVoice=>opts.voice??'marin'
function instructions(opts:Options,voice:CampaignVoice){
  return [opts.instructions,opts.speechkit?
    'Ты получаешь распознанную речь собеседника на русском языке. В тексте возможны ошибки и пропуски пунктуации. При сомнении коротко переспроси, не додумывай числа, название или время. Если собеседник продолжил фразу, учитывай её части вместе.':foreground,protocol,
    voice==='omni'?localVoiceStyle(false):
    voice==='elevenlabs'?spokenText:voice==='cedar'?'Говори о себе в мужском роде.':'Говори о себе в женском роде.'].join('\n')
}

// Preparation never sends caller audio and never starts a response.
export async function connectCampaign(opts:Options) {
  if (opts.tools.some(t => t.name === finishTool.name)) throw Error('reserved_tool')
  const voice=campaignVoice(opts)
  if(opts.yandexOnly&&(!opts.speechkit||voice!=='omni'||!yandexDialogConfigured()))throw Error('yandex_dialog_unavailable')
  if(opts.speechkit&&(voice!=='omni'||!speechkitConfigured()))throw Error('speechkit_unavailable')
  let factory:Synthesize|undefined
  if(voice==='elevenlabs'){
    try {factory=prepareEleven()}catch{throw Error('eleven_unavailable')}
  }
  // External voices use text responses. Only native audio input needs server VAD.
  // selectProfile sets the format, not a connection to a TTS provider.
  const profile = selectProfile(factory||voice==='omni'?'elevenlabs':'original', opts.instructions)
  // In Yandex-only mode don't even read a credential for OpenAI.
  const remote = opts.yandexOnly?undefined:connection(profile)
  let local:OmniVoice|undefined
  let stt:SpeechKit|undefined
  const dispose=()=>{local?.close();stt?.close()}
  if(voice==='omni'){
    if(opts.signal.aborted||!omniConfigured())throw Error('omni_unavailable')
    local=OmniVoice.forCall(()=>{})
    opts.signal.addEventListener('abort',dispose,{once:true})
    try{
      if(opts.speechkit)stt=new SpeechKit()
      await Promise.all([local.prepare(),stt?.prepare()])
      if(!local.alive||opts.signal.aborted)throw Error()
      factory=localOutput(local)
    }catch(e){
      opts.signal.removeEventListener('abort',dispose)
      dispose()
      if(e instanceof Error&&e.message==='speechkit_unavailable')throw e
      throw Error('omni_unavailable')
    }
  }
  const release=()=>{opts.signal.removeEventListener('abort',dispose);dispose()}
  if(!remote){
    try{
      if(!opts.yandexOnly||!local||!factory||!stt)throw Error('yandex_dialog_unavailable')
      const dialog=yandexDialog(instructions(opts,voice),[...opts.tools,finishTool])
      localVoices.set(dialog,local)
      recognizer.set(dialog,stt)
      synthesis.set(dialog,factory)
      inputProfile.set(dialog,{voice,noiseReduction:'local',inputTranscription:'Yandex SpeechKit v3 · ru-RU',
        reasoningEffort:'default'})
      dialog.once('close',release)
      dialog.on('error',()=>{})
      stt.onUnavailable(()=>dialog.terminate())
      return dialog
    }catch{release();throw Error('yandex_dialog_unavailable')}
  }
  const {url,authorization}=remote
  const choices=recognizers(opts.transcriptionHints)
  let choice=0,minimal=profile.model==='gpt-realtime-2.1-mini'
  const session = {
    ...profile.session,
    instructions:instructions(opts,voice),
    tools:[...opts.tools,finishTool].map(t=>({type:'function',name:t.name,description:t.description,parameters:t.parameters})),
    tool_choice:'auto',
    audio:{
      ...profile.session.audio,
      ...(!factory?{output:{...profile.session.audio.output,voice}}:{}),
      input:{...profile.session.audio.input,
        turn_detection:{...profile.session.audio.input.turn_detection,silence_duration_ms:vadSilenceMs}}
    }
  }
  let api:WebSocket
  try{
    api = new WebSocket(url,{headers:{Authorization:authorization}, handshakeTimeout:9000,
      followRedirects:false,perMessageDeflate:false,maxPayload:4*1024*1024})
  }catch(e){release();throw e}
  if(local){
    if(stt)recognizer.set(api,stt)
    localVoices.set(api,local)
    api.once('close',release)
    stt?.onUnavailable(()=>api.terminate())
  }
  api.on('error',()=>{}) // connection close is handled by the active phase
  return new Promise<WebSocket>((resolve,reject)=>{
    const timer=setTimeout(fail,12_000)
    let update=0
    function configure(){
      const input=stt?{turn_detection:null}:{...session.audio.input,transcription:choices[choice]}
      api.send(JSON.stringify({type:'session.update',event_id:'prepare_'+(++update),session:{
        ...session,...(minimal?{reasoning:{effort:'minimal'}}:{}),audio:{...session.audio,input}
      }}))
    }
    function remove() {
      clearTimeout(timer)
      api.off('message',onMessage)
      api.off('close',fail)
      opts.signal.removeEventListener('abort',fail)
    }
    function fail() {
      remove()
      api.terminate()
      reject(Error('realtime_unavailable'))
    }
    function onMessage(raw:WebSocket.RawData) {
      try {
        const e=JSON.parse(raw.toString())
        if(e.type==='error') {
          if(!update||!e.error||(e.error.event_id&&e.error.event_id!=='prepare_'+update))return fail()
          const option=unsupportedOption(e.error)
          if(minimal&&(option==='reasoning'||option==='unspecified')) minimal=false
          else if(!stt&&choice+1<choices.length&&(option==='transcription'||option==='unspecified')) choice++
          else return fail()
          return configure()
        }
        if(e.type==='session.created'&&!update)return configure()
        if(e.type!=='session.updated') return
        const {input,output}=e.session.audio
        const validOutput=factory ? e.session.output_modalities?.join()==='text'
          : output?.format?.type==='audio/pcma'&&output.voice===voice
        if(!validOutput||!e.session.tools?.some((tool:Tool)=>tool.name==='end_call'))return fail()
        if(stt){
          if(input?.turn_detection!=null)return fail()
          inputProfile.set(api,{voice,noiseReduction:'local',inputTranscription:'Yandex SpeechKit v3 · ru-RU',
            reasoningEffort:e.session.reasoning?.effort??'default'})
        }else{
          if(input.format.type!=='audio/pcma'||!input.turn_detection?.create_response||
             !input.turn_detection.interrupt_response||!input.transcription?.model)return fail()
          inputProfile.set(api,{voice,noiseReduction:input.noise_reduction?.type===phoneNoise.type?phoneNoise.type:'off',
            inputTranscription:input.transcription.model,reasoningEffort:e.session.reasoning?.effort??'default',
            vadThreshold:input.turn_detection.threshold})
        }
        if(factory)synthesis.set(api,factory)
        remove()
        resolve(api)
      } catch { fail() }
    }
    api.on('message',onMessage)
    api.once('close',fail)
    opts.signal.addEventListener('abort',fail,{once:true})
    if(opts.signal.aborted) fail()
  })
}

type FunctionCall = {type:'function_call',name:string,call_id:string,arguments:string,status?:string}
type RequestPurpose='clarify'|'caller'|'opening'|'tool_wait'|'tool_followup'
type RequestTag={purpose:RequestPurpose,turn:string,request:string}

export function conduct(opts:Options,pbx:WebSocket,api:WebSocket,factory=synthesis.get(api),stt=recognizer.get(api)): Promise<Result> {
  const started=performance.now()
  const elapsed=()=>Math.round(performance.now()-started)
  const recording=new Stereo()
  const microphone=new PhoneInput()
  const voice=inputProfile.get(api)?.voice??campaignVoice(opts)
  const local=localVoices.get(api)
  const baseInstructions=instructions(opts,voice)
  const firstTextMs:number[]=[]
  let pendingText:number|undefined,callerReady=false
  const speechParts:string[]=[]
  const clarificationMs:number[]=[]
  let clarify=false,askedToRepeat=false,localOnset=0,localSpan=0
  const intro=new IntroPlayback()
  let openingPart='',resumePending=false,heardName=false
  const phrasePlayback=new PhrasePlayback()
  let introCutMs:number|undefined,introHintError=false
  let detectedOnset:number|undefined
  let latestUserId='',latestSpoken=''
  let earlyCut:{ms:number,at:number,turn:number}|undefined
  let savedAudio:Promise<boolean>|undefined,firstCheckpoint=false,saving=false
  const captions=new Transcript(recording,line=>notify(opts,'transcript',line))
  const flushing=new Set<Promise<void>>()
  const unplayed=new Set<string>()
  const cancelled=new Set<string>()
  const separate=new Set<string>()
  // This is set only between accepting a one-off waiting phrase and
  // submitting its first audio bytes. Don't play it if the result won.
  let silentAside:string|undefined
  const toolsRun=new Set<string>()
  const latenciesMs:number[]=[]
  const sinceSpeechMs:number[]=[]
  const audibleAfterVadMs:number[]=[], audibleSinceSpeechMs:number[]=[]
  const ordinaryVoiceMs:number[]=[], toolVoiceMs:number[]=[],bargeClearMs:number[]=[]
  let usedTool=false,barrierAcks=0
  let waitingForSound:number|undefined
  const flushTimesMs:number[]=[]
  let resolve!: (value:Result)=>void
  const result=new Promise<Result>(done=>{resolve=done})
  let stopped=false,finalized=false,speaking=false,finishing=false
  let turns=0, replies=0, interruptions=0, tokens=0, pendingLookups=0
  let generation=0, lastVad=-1, durationMs=0, reason='', active='', requestSequence=0
  let requested:RequestTag|undefined
  let timer:NodeJS.Timeout|undefined, drain:NodeJS.Timeout|undefined, grace:NodeJS.Timeout|undefined
  let mediaClosed=false,apiClosed=false,gracePassed=false,transportLost=false
  let speakingId='', currentSpeech='', manualId='', endedAt='', lastSpeechEnd:number|undefined
  let followUp=false, firstAudioMs:number|undefined
  const playout=new Playout(pbx,(event)=>{
    if(event==='playout_flushed')barrierAcks++
    if (event==='playout_barrier_timeout') { transportLost=true;notify(opts,event,{ms:elapsed()}) }
  },stop)
  const textVoice=voice==='elevenlabs'||voice==='omni'
  const audibleText=new Map<string,string[]>()
  const changedText=new Map<string,string>()
  let adjustedTurns=0
  if(local&&opts.speechGuard)factory=localOutput(local,()=>{
    if(!generation)return raw=>raw
    const id=latestUserId
    // A caller can resume before the previous STT final arrives. Guard the
    // same combined text as the model, including an earlier opt-out.
    const combined=latestSpoken
    const caller=()=>stt?combined:captions.userText(id)
    const choose=singleQuestion(raw=>opts.speechGuard!(raw,caller()))
    let acknowledged=false
    return raw=>{
      if(acknowledged)return ''
      if(opts.stopRequested?.(caller())){
        acknowledged=true
        finishing=true
        return 'Понял вас. Больше беспокоить не будем.'
      }
      return choose(raw)
    }
  })
  const tts=textVoice&&factory?new ElevenOutput(factory,{
    enqueue(id,index,response){
      if(separate.has(response)) separate.add(id)
      const key=partKey(id,index)
      captions.enqueue(key,response)
      // response.done only ends the text generation. Tool follow-ups and
      // end_call must also wait for synthesis and actual playout.
      unplayed.add(key)
    },
    audio:(id,index,data,phrase)=>{
      if(stopped)return
      if(separate.has(id))silentAside=undefined
      if(voice==='omni'&&phrase){
        const key=partKey(id,index)
        phrasePlayback.add(key,phrase,data.length)
        if(opts.speechGuard)audibleText.set(key,[...audibleText.get(key)??[],phrase])
      }
      playout.push(id,index,data)
    },
    finish(id,index,text){
      if(stopped)return
      const key=partKey(id,index)
      const spoken=audibleText.get(key)?.join(' ')
      audibleText.delete(key)
      if(spoken&&spoken!==text.replace(/\s+/gu,' ').trim()&&!separate.has(id))
        changedText.set(key,spoken)
      captions.assistant(key,spoken??text)
      playout.finish(id,index)
    },
    fail:reason=>stop(voice==='omni'?'omni_synthesis_failed':reason)
  }):undefined
  const removed=new Set<string>()
  function forgetText(id:string){
    // Text messages cannot be audio-truncated. Forget an interrupted reply
    // instead of letting the model assume the caller heard its final words.
    if(stopped||separate.has(id)||removed.has(id))return
    removed.add(id)
    send({type:'conversation.item.delete',item_id:id,event_id:'discard_tts_'+removed.size})
  }
  const deadline=setTimeout(()=>stop('time_limit'),175_000)
  let silence=setTimeout(()=>stop('silence_timeout'),10_000)
  // One timer per call. A caller speaking first cancels this timer permanently.
  const greeting=setTimeout(()=>{
    if(!generation&&!active&&!speaking&&!replies){
      request('opening')
    }
  },350)
  const abort=()=>stop('aborted')
  const autosave=setInterval(checkpoint,2000)

  function checkpoint(){
    if(stopped||saving||!recording.durationMs) return
    firstCheckpoint=saving=true
    void recording.checkpoint(opts.recordingPath,elapsed())
      .catch(()=>notify(opts,'recording_error',{ms:elapsed()}))
      .finally(()=>{saving=false})
  }

  async function finalize() {
    if(finalized) return
    finalized=true
    clearTimeout(drain)
    clearTimeout(grace)
    stt?.close()
    api.close()
    setTimeout(()=>api.terminate(),1200).unref()
    durationMs=Math.max(durationMs,recording.durationMs)
    const coverage=captions.finish(transportLost)
    for(const gap of coverage.transcriptGaps) notify(opts,'transcript_gap',gap)
    const saved=await savedAudio??false
    if(!saved) notify(opts,'recording_error',{ms:durationMs})
    recording.clear()
    const sorted=[...latenciesMs].sort((a,b)=>a-b)
    const mid=Math.floor(sorted.length/2)
    const latencyMs=sorted.length ? (sorted[mid]+sorted[Math.floor((sorted.length-1)/2)])/2 : null
    const metrics:Fields={
      reason,recording:saved,callerId:opts.callerId,extension:'labuser',voice,
      ...(introCutMs!=null?{introCutMs,introHintError}:{}),
      ...(voice==='omni'?{audibleAfterVadMs,audibleSinceSpeechMs,ordinaryVoiceMs,toolVoiceMs}:{}),
      bargeClearMs,
      latencyMs,latenciesMs,sinceSpeechMs,firstAudioMs:firstAudioMs??null,flushTimesMs,
      turns,replies,interruptions,adjustedTurns,toolCalls:toolsRun.size,tokens,
      ...(tts?{ttsModel:voice==='omni'?'OmniVoice · '+(local?.engine??'local'):elevenModel,ttsCharacters:tts.characters,ttsStreams:tts.streams}:{}),
      ...(local?{ttsTempo:local.tempo,ttsWarmupMs:local.warmupMs,ttsCacheHits:local.hits,ttsSynthesisMs:local.timings}:{}),
      ...(stt?{...stt.metrics(),firstTextMs,clarificationMs,dialogModel:opts.yandexOnly?yandexDialogModel:'gpt-realtime-2.1-mini'}:{}),
      ...coverage,...microphone.stats(),...playout.stats(),...inputProfile.get(api)
    }
    notify(opts,'end',{reason,durationMs,endedAt})
    resolve({status:'answered',transcript:captions.lines,durationMs,metrics})
  }

  function settle() {
    if(!stopped||finalized||!mediaClosed) return
    if(apiClosed||(gracePassed&&!captions.pending)) finalize()
  }

  function commitTail() {
    // At hangup there may be no trailing silence for server VAD. Commit
    // only a detected, open turn. Never append padding or request a reply.
    if(opts.speechkit||stt||!gracePassed||!speakingId||manualId||apiClosed||api.readyState!==WebSocket.OPEN) return
    manualId=speakingId
    try { api.send(JSON.stringify({type:'input_audio_buffer.commit'})) }
    catch { transportLost=apiClosed=true }
  }

  async function closeMedia() {
    try {
      // During a local stop collect marks already travelling back from the
      // PBX, bounded by the existing 300 ms FLUSH barrier. Do not send audio.
      if(pbx.readyState===WebSocket.OPEN) {
        if(unplayed.size) await interrupt(true)
        await Promise.allSettled(flushing)
        if(pbx.readyState===WebSocket.OPEN) {
          pbx.send('FLUSH_MEDIA')
          pbx.send('HANGUP')
          pbx.close()
        }
      }
    } catch { transportLost=true;pbx.terminate() }
    finally {
      playout.close()
      mediaClosed=true
      // Start the final write immediately after the last possible PBX ACK,
      // independently of Realtime's transcription grace period.
      savedAudio=recording.finishFile(opts.recordingPath,Math.max(durationMs,recording.durationMs)).catch(()=>false)
      settle()
    }
  }

  function stop(why:string) {
    if(stopped) return
    stopped=true
    tts?.cancel()
    // Drain the receiver clock for the last utterance, except after an abort.
    const tail=microphone.finish()
    if(stt){
      if(opts.signal.aborted)stt.close()
      else{
        if(tail.length)stt.push(tail)
        stt.finish()
      }
    }else if(!opts.speechkit&&tail.length&&!opts.signal.aborted&&api.readyState===WebSocket.OPEN&&api.bufferedAmount<=128_000){
      try{api.send(JSON.stringify({type:'input_audio_buffer.append',audio:tail.toString('base64')}))}
      catch{transportLost=true}
    }
    clearInterval(autosave)
    durationMs=elapsed()
    endedAt=new Date().toISOString()
    reason=why
    transportLost ||= /^(yandex_|speechkit_|omni_|eleven_|api_(closed|transport|error)|pbx_error|playout_|stream_error|flush_error)/.test(why)
    apiClosed ||= api.readyState!==WebSocket.OPEN
    if(active&&!apiClosed&&!cancelled.has(active)) {
      try { api.send(JSON.stringify({type:'response.cancel',response_id:active})) }
      catch { transportLost=apiClosed=true }
    }
    clearTimeout(deadline)
    clearTimeout(silence)
    clearTimeout(greeting)
    clearTimeout(timer)
    opts.signal.removeEventListener('abort',abort)
    // Keep the receiver only. A late speech_started or ASR completion may
    // still follow the last incoming frame, even when no turn looked pending.
    grace=setTimeout(()=>{gracePassed=true;commitTail();settle()},500)
    drain=setTimeout(finalize,5000)
    void closeMedia()
  }

  function send(message:Fields) {
    if(stopped) return
    if(opts.speechkit&&String(message.type).startsWith('input_audio_buffer.'))return stop('speechkit_unavailable')
    if(api.readyState!==WebSocket.OPEN || api.bufferedAmount>128_000) return stop('api_transport')
    try { api.send(JSON.stringify(message)) } catch { stop('api_transport') }
  }

  function request(purpose:RequestPurpose) {
    if(stopped||speaking||active||requested) return
    clearTimeout(timer)
    // The creation event may arrive after an interruption or a tool result.
    // Tag requests explicitly, including the personalised opening, so they
    // cannot be mistaken for an automatic response to the next caller turn.
    const metadata:RequestTag={purpose,turn:String(generation),request:'manual_'+(++requestSequence)}
    requested=metadata
    const response=purpose==='tool_wait'?{
      metadata,tool_choice:'none',conversation:'none',input:[],
      instructions:'Произнеси дословно только одну фразу по-русски «Секунду, уточню информацию.»'
    }:purpose==='clarify'?{
      metadata,tool_choice:'none',
      instructions:'Собеседник заговорил, но слова не удалось разобрать. По-русски кратко попроси повторить. До пяти слов без представления, предположений и вопросов о сделке.'
    }:purpose==='opening'?{
      metadata,instructions:baseInstructions+'\n'+opening+
        (voice==='omni'?` Начни дословно «${introduction}» и сразу продолжи представление без повтора имени.`:'')
    }:{metadata}
    send({type:'response.create',event_id:metadata.request,response})
  }

  function waitForTurn() {
    if(stopped || active || speaking || requested || pendingLookups || unplayed.size) return
    clearTimeout(timer)
    if(finishing) { timer=setTimeout(()=>stop('end_call'),450); return }
    if(callerReady){
      callerReady=false
      pendingText=elapsed()
      if(clarify)askedToRepeat=true
      return request(clarify?'clarify':'caller')
    }
    if(followUp) {
      followUp=false
      return request('tool_followup')
    }
  }

  function retireWait(){
    if(requested?.purpose==='tool_wait')requested=undefined
    if(!silentAside||playout.playing||active&&active!==silentAside)return
    const id=silentAside
    silentAside=undefined
    cancelled.add(id)
    if(active===id){
      active=''
      send({type:'response.cancel',response_id:id})
    }
    // The aside runs outside conversation history, only when there was no
    // in-flight playout. A text response can be done while TTS is still busy.
    tts?.cancel()
    unplayed.clear()
  }

  function resetSilence() {
    clearTimeout(silence)
    if(!speaking && !stopped) silence=setTimeout(()=>stop('silence_timeout'),10_000)
  }

  // A one-turn session instruction can
  // arrive during the caller's speech without creating a competing response
  // or adding assistant text that the caller did not hear to the conversation.
  function resumeIntro(enable:boolean){
    resumePending=enable
    send({type:'session.update',event_id:enable?'intro_arm':'intro_clear',
      session:{type:'realtime',instructions:enable?baseInstructions+'\n'+continuation(voice,heardName):baseInstructions}})
  }

  function resumeIfAudible(ms:number,at:number|undefined){
    if(!stopped&&speaking&&intro.interrupted(ms,at)){
      introCutMs=ms
      resumeIntro(true)
    }
  }

  async function interrupt(shutdown=false,callerAt?:number) {
    const t=elapsed()
    const turn=generation
    if(active&&!shutdown&&!cancelled.has(active)) {
      cancelled.add(active)
      if(stt||separate.has(active)) send({type:'response.cancel',response_id:active})
    }
    if(tts)for(const id of tts.cancel())forgetText(id)
    unplayed.clear()
    const previousAcks=barrierAcks
    const cuts=await playout.interrupt()
    if(finalized) return
    // An empty cuts array by itself does not prove that the caller heard
    // anything (the media socket may have closed before the last mark).
    for(const c of cuts) {
      const key=partKey(c.item_id,c.content_index)
      captions.cut(key)
      audibleText.delete(key)
      changedText.delete(key)
      phrasePlayback.clear(key)
    }
    if(!cuts.length||stopped) return
    interruptions++
    const queueMs=elapsed()-t
    flushTimesMs.push(queueMs)
    // An expired barrier is not an ACK. Include VAD detection time in
    // this estimate, separately from the time to flush the Asterisk queue.
    if(callerAt!==undefined&&barrierAcks!==previousAcks&&callerAt<=t)
      bargeClearMs.push(elapsed()-callerAt)
    notify(opts,'interruption',{ms:t,queueMs})
    for(const cut of cuts) {
      if(tts)forgetText(cut.item_id)
      else if(!separate.has(cut.item_id)) send({type:'conversation.item.truncate',...cut})
      if(!shutdown&&openingPart===partKey(cut.item_id,cut.content_index)){
        // A cancelled text response may arrive before the VAD start event.
        // Match only the next onset, even when it overtakes the FLUSH ACK.
        if(tts&&callerAt===undefined&&turn===generation&&!speaking)
          earlyCut={ms:cut.audio_end_ms,at:t,turn}
        else if(tts&&turn+1===generation)resumeIfAudible(cut.audio_end_ms,detectedOnset)
        else if(turn===generation)resumeIfAudible(cut.audio_end_ms,callerAt)
      }
    }
  }

  playout.onConfirmed=(id,chunk,index)=>{
    if(finalized) return
    resetSilence()
    const ms=recording.append(1,chunk,stopped?durationMs:elapsed())
    const key=partKey(id,index)
    // When the caller spoke first, the server creates the introduction in
    // reply to that turn. Bind to the first actually played audio in either
    // path, excluding tool asides and previously cancelled, unplayed audio.
    if(firstAudioMs==null&&generation<=1&&!separate.has(id))openingPart=key
    if(key===openingPart)intro.confirm(ms,chunk)
    // Keep caption boundaries at the first packet. Measure audible latency
    // independently, excluding a silent lead-in and tool-status asides.
    if(waitingForSound!==undefined&&!speaking&&!stopped&&!separate.has(id)&&hasSound(chunk)){
      audibleAfterVadMs.push(Math.max(0,ms-waitingForSound))
      if(lastSpeechEnd!==undefined&&ms>=lastSpeechEnd){
        const wait=ms-lastSpeechEnd
        audibleSinceSpeechMs.push(wait)
        if(clarify)clarificationMs.push(wait)
        else if(usedTool)toolVoiceMs.push(wait)
        else ordinaryVoiceMs.push(wait)
      }
      waitingForSound=undefined
    }
    if(!firstCheckpoint) checkpoint()
    const first=captions.confirm(key,ms,recording.outputEndMs)
    if(voice==='omni'&&!recording.clipped)phrasePlayback.confirm(key,chunk.length,recording.outputEndMs,(text,end)=>{
      if(key===openingPart&&text===introduction)heardName=true
      captions.playedPhrase(key,text,end)
    })
    if(!first)return
    firstAudioMs ??= ms
    replies++
    const delta=lastVad>=0 && !separate.has(id) && !speaking ? Math.max(0,ms-lastVad) : undefined
    if(delta!==undefined) {
      latenciesMs.push(delta)
      sinceSpeechMs.push(lastSpeechEnd===undefined?delta+vadSilenceMs:Math.max(0,ms-lastSpeechEnd))
      lastVad=-1
    }
    notify(opts,'audio_out',{ms,latencyMs:delta??null})
  }
  playout.onPlayed=(id,index)=>{
    const key=partKey(id,index)
    unplayed.delete(key)
    phrasePlayback.clear(key)
    captions.played(key)
    const actual=changedText.get(key)
    changedText.delete(key)
    if(actual&&!stopped&&!removed.has(id)){
      adjustedTurns++
      // Future turns must only see the content the PBX actually played.
      forgetText(id)
      if(!speaking)send({type:'conversation.item.create',item:{type:'message',role:'assistant',
        content:[{type:'output_text',text:actual}]}})
    }
    waitForTurn()
  }

  async function runTools(calls:FunctionCall[]) {
    const current=generation
    pendingLookups++
    clearTimeout(timer)
    const filler=setTimeout(()=>{
      if(stopped || generation!==current || speaking || active || requested || unplayed.size) return
      notify(opts,'tool_wait',{ms:elapsed()})
      request('tool_wait')
    },1000)
    try {
      for(const call of calls) {
        if(stopped || toolsRun.has(call.call_id)) continue
        toolsRun.add(call.call_id)
        let output:string
        if(current!==generation||finishing&&call.name!=='end_call') {
          // Don't start another side effect from an interrupted batch.
          output='{"error":"interrupted"}'
        } else if(call.name==='end_call') {
          if(generation===current) finishing=true
          output='{"ok":true}'
        } else {
          try {
            if(!opts.tools.some(t=>t.name===call.name)) throw Error()
            const args=JSON.parse(call.arguments)
            if(!args || Array.isArray(args)||typeof args!=='object') throw Error()
            usedTool=true
            output=JSON.stringify(await opts.onTool(call.name,args,call.call_id)) ?? 'null'
          } catch { output='{"error":"tool_failed"}' }
        }
        send({type:'conversation.item.create',item:{type:'function_call_output',call_id:call.call_id,output}})
      }
    } finally {
      clearTimeout(filler)
      pendingLookups--
      if(!stopped&&current===generation&&!pendingLookups)retireWait()
      if(!stopped && current===generation && !finishing) followUp=true
      waitForTurn()
    }
  }

  function callerStart(id:string,offset:number,onset:number){
    if(currentSpeech&&currentSpeech===id)return
    currentSpeech=id
    latestUserId=id
    latestSpoken=''
    clarify=false
    localOnset=onset
    localSpan=0
    waitingForSound=undefined
    const ms=captions.start(id,offset)
    speakingId=id
    if(stopped) {commitTail();return}
    generation++
    speaking=true
    usedTool=false
    // A tagged response may already be on the wire. In text-only mode
    // don't send a competing response until the stale one has been retired.
    if(!stt)requested=undefined
    silentAside=undefined
    if(resumePending)resumeIntro(false)
    followUp=finishing=false
    clearTimeout(silence)
    clearTimeout(timer)
    clearTimeout(greeting)
    notify(opts,'speech_start',{ms:ms??elapsed()})
    const callerAt=recording.inputTime(onset)
    detectedOnset=callerAt
    if(earlyCut&&earlyCut.turn+1===generation&&elapsed()-earlyCut.at<1000)
      resumeIfAudible(earlyCut.ms,callerAt)
    earlyCut=undefined
    const flushingNow=interrupt(false,callerAt).catch(()=>stop('flush_error'))
    flushing.add(flushingNow)
    void flushingNow.finally(()=>flushing.delete(flushingNow))
    callerReady=false
    pendingText=undefined
  }
  function callerStop(id:string,offset:number,lastSound:number){
    const ms=captions.stop(id,offset)
    if(speakingId===id) speakingId=''
    if(manualId===id) manualId=''
    turns++
    if(stopped) return settle()
    if(currentSpeech&&currentSpeech!==id)return
    currentSpeech=''
    localSpan=lastSound-localOnset
    speaking=false
    resetSilence()
    lastVad=elapsed()
    if(voice==='omni')waitingForSound=lastVad
    lastSpeechEnd=recording.inputTime(lastSound,true)
    notify(opts,'speech_stop',{ms})
  }

  if(stt)stt.listen({
    start:callerStart, stop:callerStop,
    final(id,text){
      if(finalized)return
      captions.user(id,text,false)
      if(stopped)return settle()
      if(text)speechParts.push(text)
      // A newer onset wins over late finals. Retain the words as context,
      // but request only one answer after the current turn has also ended.
      if(speaking||id!==latestUserId)return
      const words=speechParts.splice(0).join(' ')
      if(!words){
        // No guessed transcript and no business tools. Only ask once per
        // run of empty finals, for sustained speech or an interrupted intro.
        if(askedToRepeat||localSpan<160&&!resumePending)return
        clarify=callerReady=true
        return waitForTurn()
      }
      askedToRepeat=false
      latestSpoken=words
      send({type:'conversation.item.create',item:{type:'message',role:'user',
        content:[{type:'input_text',text:words}]}})
      callerReady=true
      waitForTurn()
    },
    error(){transportLost=true;stop('speechkit_error')}
  })

  pbx.on('message',(data,binary)=>{
    if(finalized||mediaClosed) return
    if(!binary) { playout.control(data.toString()); return }
    if(stopped||!Buffer.isBuffer(data)||!data.length) return
    recording.append(0,data,elapsed())
    if(!firstCheckpoint) checkpoint()
    const filtered=microphone.push(data,playout.playing)
    if(!filtered.length)return
    if(stt)stt.push(filtered)
    else if(!opts.speechkit)send({type:'input_audio_buffer.append',audio:filtered.toString('base64')})
  })
  pbx.once('close',code=>{
    if(!stopped&&code!==1000&&code!==1005) transportLost=true
    stop('phone_closed')
  })
  pbx.once('error',()=>{transportLost=true;stop('pbx_error')})
  api.once('close',()=>{
    if(finalized) return
    transportLost=apiClosed=true
    if(stopped) settle()
    else stop('api_closed')
  })
  api.once('error',()=>{transportLost=apiClosed=true;stop('api_error');settle()})
  api.on('message',raw=>{
    if(finalized) return
    try {
      const e=JSON.parse(raw.toString())
      // Drain only timestamps and final transcripts. No audio, actions or new
      // assistant turns are allowed once the phone side has ended.
      switch(e.type) {
        case 'conversation.item.input_audio_transcription.completed':
        case 'conversation.item.input_audio_transcription.failed':
          captions.user(e.item_id,e.transcript,e.type.endsWith('.failed'))
          if(speakingId===e.item_id) speakingId=''
          return settle()
        case 'input_audio_buffer.committed':
          captions.commit(e.item_id,manualId)
          if(manualId) turns++
          if(manualId||speakingId===e.item_id) speakingId=''
          manualId=''
          return settle()
        case 'input_audio_buffer.speech_started':
          if(!stt)callerStart(e.item_id,e.audio_start_ms,e.audio_start_ms+phoneVad.prefix_padding_ms)
          return
        case 'input_audio_buffer.speech_stopped':
          if(!stt)callerStop(e.item_id,e.audio_end_ms,e.audio_end_ms-vadSilenceMs)
          return
        case 'response.output_audio_transcript.done':
          captions.assistant(partKey(e.item_id,e.content_index),e.transcript)
          return settle()
        case 'response.done':
          if(!stopped&&!speaking&&active===e.response.id&&!cancelled.has(e.response.id)){
            if(e.response.status==='completed')tts?.response(e.response)
            else if(tts)void interrupt().catch(()=>stop('flush_error'))
          }
          captions.response(e.response)
          if(stopped) return settle()
          break
      }
      if(stopped) {
        if(e.type==='response.created'&&api.readyState===WebSocket.OPEN)
          api.send(JSON.stringify({type:'response.cancel',response_id:e.response.id}))
        return
      }
      switch(e.type) {
        case 'response.created': {
          const {id,metadata}=e.response
          if(!id||cancelled.has(id)||active===id)return
          // Automatic VAD responses don't carry manual request metadata.
          const manual=metadata?.purpose!==undefined
          const matched=manual&&requested&&metadata.request===requested.request&&
            metadata.turn===String(generation)&&metadata.purpose===requested.purpose
          if(matched||stt&&manual&&requested?.request===metadata.request)requested=undefined
          if(speaking||stt&&!manual||manual&&(!matched||metadata.purpose==='tool_wait'&&!pendingLookups)){
            cancelled.add(id)
            if(stt&&!active)active=id
            send({type:'response.cancel',response_id:id})
            waitForTurn()
            return
          }
          // An untagged response to the caller owns this turn. Retire a
          // pending local request before it can overtake that response.
          if(!manual)requested=undefined
          earlyCut=undefined
          active=id
          clearTimeout(timer)
          if(metadata?.purpose==='tool_wait'){
            separate.add(active)
            silentAside=active
          }
          else if(resumePending)resumeIntro(false)
          break
        }
        case 'response.output_text.delta':
        case 'response.output_text.done':
          if(tts&&!speaking&&active===e.response_id&&!cancelled.has(e.response_id)){
            if(pendingText!==undefined&&(e.delta||e.text)){
              firstTextMs.push(elapsed()-pendingText)
              pendingText=undefined
            }
            tts.text(e,e.type==='response.output_text.done')
          }
          break
        case 'response.output_audio.delta':
          if(speaking||active!==e.response_id||cancelled.has(e.response_id))return
          if(tts)return stop(voice==='omni'?'omni_unexpected_audio':'eleven_unexpected_audio')
          if(e.delta) {
            if(separate.has(e.response_id)){
              separate.add(e.item_id)
              silentAside=undefined
            }
            const key=partKey(e.item_id,e.content_index)
            captions.enqueue(key,e.response_id)
            unplayed.add(key)
            playout.push(e.item_id,e.content_index,Buffer.from(e.delta,'base64'))
          }
          break
        case 'response.output_audio.done':
          playout.finish(e.item_id,e.content_index)
          break
        case 'response.done': {
          const r=e.response
          const wasActive=r.id===active
          if(wasActive) active=''
          tokens+=r.usage?.total_tokens??0
          if(!wasActive||cancelled.has(r.id)||speaking){waitForTurn();break}
          if(r.status==='failed') return stop('api_response_failed')
          if(r.status==='completed'&&!separate.has(r.id)) {
            const calls:FunctionCall[]=(r.output??[]).filter((o:FunctionCall)=>
              o.type==='function_call' && o.call_id && (!o.status || o.status==='completed'))
            if(calls.length) {
              void runTools(calls).catch(()=>stop('tool_error'))
              return
            }
          }
          waitForTurn()
          break
        }
        case 'error':
          if(opts.yandexOnly)return stop('yandex_dialog_failed')
          if(tts&&e.error?.event_id?.startsWith('discard_tts_')&&e.error?.code==='item_not_found')break
          if(e.error?.event_id==='intro_arm'||e.error?.event_id==='intro_clear'){
            introHintError=true
            resumePending=false
          }
          else if(!['response_cancel_not_active','conversation_already_has_active_response','audio_end_ms_out_of_bounds'].includes(e.error?.code))
            stop('api_error')
          else if(e.error.code==='conversation_already_has_active_response'&&
            (!e.error.event_id||e.error.event_id===requested?.request)){
            // Never drop a recognized turn and then wait for a silence timeout.
            if(stt&&(requested?.purpose==='caller'||requested?.purpose==='clarify')){
              if(!active)return stop('api_error')
              callerReady=true
            }
            requested=undefined
          }
          break
      }
    } catch { transportLost=true;stop('stream_error') }
  })
  opts.signal.addEventListener('abort',abort,{once:true})
  if(opts.signal.aborted) abort()
  else if(opts.yandexOnly&&!stt)stop('yandex_dialog_unavailable')
  else if(!!stt!==!!opts.speechkit||stt&&voice!=='omni')stop('speechkit_unavailable')
  else if(textVoice&&!tts)stop(voice==='omni'?'omni_unavailable':'eleven_unavailable')
  return result
}
