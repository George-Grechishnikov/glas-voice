import { WebSocket } from 'ws'
import { campaignProfile, connection, foreground, phoneVad, phoneNoise, profileOf } from './profiles.ts'
import { ElevenOutput, type Synthesize } from './eleven-output.ts'
import { OmniVoice, omniConfigured } from './omni.ts'
import { localOutput, PhrasePlayback, singleQuestion } from './omni-output.ts'
import { introductionFor, optOutAckFor, optOutFor, localVoiceStyle } from './local-profile.ts'
import { hasSound } from './pcma.ts'
import {PausePlayer,loadPauses,isPause} from './hesitations.ts'
import { PhoneInput } from './input.ts'
import {SpeakerFocus} from './speaker-focus.ts'
import { SpeechKit,speechkitConfigured,type SttPort } from './speechkit.ts'
import {GigaAMStandby} from './gigaam-standby.ts'
import { GigaAM,gigaamConfigured } from './gigaam.ts'
import { gigaChatConfigured,gigaChatModel,gigaTransport } from './gigachat.ts'
import { TextDialog,yandexDialog,yandexDialogConfigured,yandexDialogModel } from './yandex-dialog.ts'
import { LocalStt } from './local-stt.ts'
import { IntroPlayback, continuation, opening, conversationProtocol, type CampaignVoice } from './intro.ts'
import {IntroState,QuestionHistory,pickupGreeting,repeatOpening,recipientQuestion,companyQuestion,lastSpokenQuestion,declineReply} from './intro-state.ts'
import {hearingPrompt,numberRepair,repairEcho,safeRepair} from './repair.ts'
import { recognizers, unsupportedOption, type TranscriptionHints } from './recognition.ts'
import { Playout } from './playout.ts'
import { Stereo } from './stereo.ts'
import { Transcript, partKey, type Line } from './transcript.ts'

type Fields = Record<string,unknown>
type Tool = { name:string, description:string, parameters:Fields }
export type Options = {
  id:string, callerId:string, instructions:string, tools:Tool[],
  transcriptionHints?:TranscriptionHints,voice:CampaignVoice,
  speechkit?:boolean,yandexOnly?:boolean,giga?:boolean,openingNotice?:string,
  verifyRecipient?:boolean,localOpeningNotice?:string,
  turnGuidance?:(latest:string,lastHeardQuestion:string)=>string,
  turnFocus?:(latest:string,lastQuestion:string,priorSupplier:string,history:readonly Line[],disclosed:boolean,verifyRecipient?:boolean|'company')=>
    {instructions:string,localReply?:string,backup?:{text:string,afterMs:number},hesitate?:boolean,handoff?:boolean,brief?:string,briefOnly?:boolean,guard?:(phrase:string)=>string,allowEnd?:boolean,endAfterReply?:boolean,move?:string,shape?:string,subject?:string,styleHint?:boolean,readonly blocked?:string}|undefined,
  speechGuard?:(phrase:string,latestUser:string)=>string,
  speechParts?:(phrase:string)=>string[],
  unavailableAction?:(phrase:string,latestUser:string)=>string|undefined,
  stopRequested?:(latestUser:string)=>boolean,
  endConversation?:(latestUser:string)=>boolean,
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

export const finishTool: Tool = {
  name:'end_call', description:'Заверши разговор по просьбе собеседника либо после окончательного прощания. Не вызывай для промежуточного уточнения.',
  parameters:{type:'object',properties:{},additionalProperties:false}
}
const vadSilenceMs = phoneVad.silence_duration_ms
const inputProfile=new WeakMap<WebSocket,{voice:CampaignVoice,dialogModel:string,noiseReduction:string,vadThreshold?:number,inputTranscription:string,reasoningEffort:string}>()
const recognizer=new WeakMap<WebSocket,SttPort>()
const localVoices=new WeakMap<WebSocket,OmniVoice>()
function guidedHybrid(opts:Options){
  return !!(opts.speechkit&&!opts.giga&&!opts.yandexOnly&&opts.turnFocus&&opts.openingNotice&&!opts.tools.length)
}
export function campaignInstructions(opts:Pick<Options,'instructions'|'speechkit'|'giga'|'openingNotice'>,voice:CampaignVoice,introduced=false){
  return [opts.instructions,opts.speechkit||opts.giga?
    'Ты получаешь распознанную речь собеседника на русском языке. В тексте возможны ошибки и пропуски пунктуации. При сомнении коротко переспроси, не додумывай числа, название или время. Если собеседник продолжил фразу, учитывай её части вместе.':foreground,conversationProtocol(!!opts.openingNotice),
    localVoiceStyle(false,introduced,voice)].join('\n')
}

// Preparation never sends caller audio and never starts a response.
export async function connectCampaign(opts:Options) {
  if (opts.tools.some(t => t.name === finishTool.name)) throw Error('reserved_tool')
  const voice=profileOf(opts.voice)
  if(opts.giga){
    if(opts.yandexOnly||opts.tools.length)throw Error('giga_route_conflict')
    if(!opts.speechkit&&!gigaamConfigured())throw Error('gigaam_unavailable')
    if(!gigaChatConfigured())throw Error('gigachat_unavailable')
  }
  if(opts.yandexOnly&&(!opts.speechkit||!yandexDialogConfigured()))throw Error('yandex_dialog_unavailable')
  if(opts.speechkit&&!speechkitConfigured())throw Error('speechkit_unavailable')
  if(opts.signal.aborted||!omniConfigured(voice))throw Error('omni_unavailable')
  const profile=campaignProfile(voice,opts.instructions)
  // Text-only routes never read an OpenAI credential.
  const remote = opts.yandexOnly||opts.giga?undefined:connection(profile)
  const local=OmniVoice.forCall(()=>{},voice)
  let stt:SpeechKit|GigaAM|undefined
  const dispose=()=>{local.close();stt?.close()}
  opts.signal.addEventListener('abort',dispose,{once:true})
  try{
    // Both text-only GigaChat routes share the same dialogue and local TTS.
    // SpeechKit owns the sample clock. A warm local decoder only handles
    // missing finals or takes over when the remote stream fails.
    const standby=opts.giga&&opts.speechkit&&gigaamConfigured()?new GigaAMStandby():undefined
    if(opts.giga&&opts.speechkit)stt=new SpeechKit(standby)
    else if(opts.giga)stt=new GigaAM()
    else if(opts.speechkit)stt=new SpeechKit((opts.yandexOnly||guidedHybrid(opts))&&LocalStt.available()?new LocalStt():undefined)
    if(stt)stt.focus=new SpeakerFocus()
    await Promise.all([local.prepare(),standby?.prepare().catch(()=>standby.close()),stt?.prepare().catch(err=>{
      if(opts.speechkit)throw Error('speechkit_unavailable')
      if(opts.giga)throw Error('gigaam_unavailable')
      throw err
    })])
    if(!local.alive||opts.signal.aborted)throw Error()
  }catch(e){
    opts.signal.removeEventListener('abort',dispose)
    dispose()
    if(e instanceof Error&&(e.message==='speechkit_unavailable'||e.message==='gigaam_unavailable'))throw e
    throw Error('omni_unavailable')
  }
  const release=()=>{opts.signal.removeEventListener('abort',dispose);dispose()}
  if(!remote){
    try{
      if(!stt)throw Error('recognizer_missing')
      const notice=opts.openingNotice?introductionFor(voice)+' '+opts.openingNotice:undefined
      const instructions=campaignInstructions(opts,voice)
      const tools=[...opts.tools,finishTool]
      const dialog=opts.giga
        ?new TextDialog(instructions,tools,await gigaTransport(opts.signal),notice,voice).asSocket()
        :yandexDialog(instructions,tools,notice,voice)
      if(opts.signal.aborted){dialog.terminate();throw Error('aborted')}
      localVoices.set(dialog,local)
      recognizer.set(dialog,stt)
      inputProfile.set(dialog,{voice,dialogModel:opts.giga?gigaChatModel:yandexDialogModel,noiseReduction:'local',
        inputTranscription:opts.speechkit?'Yandex SpeechKit v3 · ru-RU':'GigaAM-v4 RNN-T · ru · 160 ms',reasoningEffort:'default'})
      dialog.once('close',()=>{
        // Before media starts a closed dialog must also release the worker.
        // Once conduct has claimed the recognizer, let it drain the final transcript.
        if(opts.giga&&!recognizer.has(dialog))stt=undefined
        release()
      })
      dialog.on('error',()=>{})
      stt.onUnavailable(()=>dialog.terminate())
      return dialog
    }catch{release();throw Error(opts.giga?'gigachat_unavailable':'yandex_dialog_unavailable')}
  }
  const {url,authorization}=remote
  const choices=recognizers(opts.transcriptionHints)
  let choice=0,minimal=profile.model==='gpt-realtime-2.1-mini'
  const session = {
    ...profile.session,
    instructions:campaignInstructions(opts,voice),
    tools:[...opts.tools,finishTool].map(t=>({type:'function',name:t.name,description:t.description,parameters:t.parameters})),
    tool_choice:'auto',
    audio:{
      ...profile.session.audio,
      input:{...profile.session.audio.input,
        turn_detection:{...profile.session.audio.input.turn_detection,silence_duration_ms:vadSilenceMs}}
    }
  }
  let api:WebSocket
  try{
    api = new WebSocket(url,{headers:{Authorization:authorization}, handshakeTimeout:9000,
      followRedirects:false,perMessageDeflate:false,maxPayload:4*1024*1024})
  }catch(e){release();throw e}
  if(stt)recognizer.set(api,stt)
  localVoices.set(api,local)
  api.once('close',release)
  stt?.onUnavailable(()=>api.terminate())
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
        const {input}=e.session.audio
        const validOutput=e.session.output_modalities?.join()==='text'
        if(!validOutput||!e.session.tools?.some((tool:Tool)=>tool.name==='end_call'))return fail()
        const dialogModel=typeof e.session.model==='string'&&e.session.model?e.session.model:profile.model
        if(stt){
          if(input?.turn_detection!=null)return fail()
          inputProfile.set(api,{voice,dialogModel,noiseReduction:'local',inputTranscription:'Yandex SpeechKit v3 · ru-RU',
            reasoningEffort:e.session.reasoning?.effort??'default'})
        }else{
          if(input.format.type!=='audio/pcma'||!input.turn_detection?.create_response||
             !input.turn_detection.interrupt_response||!input.transcription?.model)return fail()
          inputProfile.set(api,{voice,dialogModel,noiseReduction:input.noise_reduction?.type===phoneNoise.type?phoneNoise.type:'off',
            inputTranscription:input.transcription.model,reasoningEffort:e.session.reasoning?.effort??'default',
            vadThreshold:input.turn_detection.threshold})
        }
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
type LocalClosing='opt_out'|'decline'
type RequestPurpose='clarify'|'caller'|'opening'|'tool_wait'|'tool_followup'|LocalClosing
type RequestTag={purpose:RequestPurpose,turn:string,request:string}

// Only this response gets the projection. It is user data, never a system
// instruction. The regular conversation keeps the original transcript.
function realtimeProjection(plan:{brief?:string,briefOnly?:boolean},latest:string){
  if(!plan.brief)return {}
  const text=plan.briefOnly?plan.brief:plan.brief+'\nСейчас собеседник сказал '+JSON.stringify(latest)
  return {input:[{type:'message',role:'user',content:[{type:'input_text',text}]}]}
}

export function conduct(opts:Options,pbx:WebSocket,api:WebSocket,synth?:Synthesize|Pick<OmniVoice,'render'|'cancelPending'>,stt=recognizer.get(api)): Promise<Result> {
  if(opts.giga&&stt===recognizer.get(api))recognizer.delete(api)
  const started=performance.now()
  const elapsed=()=>Math.round(performance.now()-started)
  const recording=new Stereo()
  const microphone=new PhoneInput()
  const voice=inputProfile.get(api)?.voice??profileOf(opts.voice)
  const local=localVoices.get(api)
  const renderer=local??(typeof synth==='object'?synth:undefined)
  let factory=typeof synth==='function'?synth:undefined
  const hybrid=guidedHybrid(opts)
  const guided=hybrid||opts.yandexOnly||opts.giga
  const externalStt=!!(opts.giga||opts.speechkit)
  const verify=!!(opts.verifyRecipient&&guided&&opts.turnFocus&&opts.openingNotice&&!opts.tools.length)
  const localNotice=verify&&opts.localOpeningNotice||opts.openingNotice
  const named=verify?companyQuestion.exec(lastSpokenQuestion(localNotice??'')):null
  // Only the local synthesizer gets the business name. Also redact repeats
  // of that name and phone numbers in any projected history.
  const name=named&&new RegExp('(?<!\\p{L})'+named[1].replace(/[её]/giu,'[её]').replace(/ +/gu,'\\s+')+'(?!\\p{L})','giu')
  const withoutContact=(text:string)=>{
    if(!verify)return text
    const clean=name?text.replace(name,'[название скрыто]'):text
    return clean.replace(/\+?\d(?:[ ().-]*\d){6,}/gu,'[номер скрыт]')
  }
  const missingStt=opts.giga&&!opts.speechkit?'gigaam_unavailable':'speechkit_unavailable'
  // Local speech doesn't have server-side item IDs. Synchronize its text
  // after playout, and never send a local identifier to Realtime.
  const spokenLocally=new Map<string,string>()
  const baseInstructions=campaignInstructions(opts,voice)
  const firstGreeting=opts.openingNotice?'При первом контакте произнеси после имени «'+opts.openingNotice+'»':opening
  const firstTextMs:number[]=[]
  let pendingText:number|undefined,callerReady=false
  const speechParts:{text:string,disputed?:boolean}[]=[]
  let numericRepair=''
  // Every detection is transcribed. Only sustained speech or actual words
  // can take over a turn, including while its first audio is still pending.
  const candidates=new Map<string,{offset:number,onset:number,stop?:[number,number,number]}>()
  let weakEmpty=0,weakWords=0,confirmedSpeech=0
  let closingRequest:LocalClosing|undefined
  const clarificationMs:number[]=[]
  let clarify=false,repeatAttempts=0,localOnset=0,localSpan=0
  let questions=new QuestionHistory()
  const repairParts=new Set<string>()
  const actionNotices=new Set<string>(),playedNotices=new Set<string>()
  const intro=new IntroPlayback()
  let identity=new IntroState()
  let openingPart='',resumePending=false,lastReminder=''
  const phrasePlayback=new PhrasePlayback()
  let introCutMs:number|undefined,introHintError=false
  let detectedOnset:number|undefined
  let latestUserId='',latestSpoken=''
  let priorSupplier=''
  let contextTurns=0,styleMatches=0,subjectMatches=0,unclearLists=0
  let styleHints=0,guardedTurns=0
  let replyGuard:((phrase:string)=>string)|undefined
  let finalRequest:string|undefined
  let localClosureTurn:number|undefined
  let earlyCut:{ms:number,at:number,turn:number}|undefined
  let savedAudio:Promise<boolean>|undefined,firstCheckpoint=false,saving=false
  const captions=new Transcript(recording,line=>notify(opts,'transcript',line))
  const flushing=new Set<Promise<void>>()
  const unplayed=new Set<string>()
  const cancelled=new Set<string>()
  const separate=new Set<string>()
  const pauses=new PausePlayer(opts.giga&&verify&&voice==='omni'&&renderer?loadPauses():[])
  const pauseIds=new Set<string>()
  let pauseCount=0,localClarifications=0,deadlineAnswers=0,backupDelayed=false,lastInterruption=-Infinity
  // This is set only between accepting a one-off waiting phrase and
  // submitting its first audio bytes. Don't play it if the result won.
  let silentAside:string|undefined
  const toolsRun=new Set<string>()
  const latenciesMs:number[]=[]
  const sinceSpeechMs:number[]=[]
  const audibleAfterVadMs:number[]=[], audibleSinceSpeechMs:number[]=[]
  const ordinaryVoiceMs:number[]=[], toolVoiceMs:number[]=[],bargeClearMs:number[]=[]
  const ordinaryPacketToAckMs:number[]=[]
  let lastSpeechPacket:number|undefined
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
  let recognitionFailed=false
  let speakingId='', currentSpeech='', manualId='', endedAt='', lastSpeechEnd:number|undefined
  let followUp=false, firstAudioMs:number|undefined
  const playout=new Playout(pbx,(event)=>{
    if(event==='playout_flushed')barrierAcks++
    if (event==='playout_barrier_timeout') { transportLost=true;notify(opts,event,{ms:elapsed()}) }
  },stop)
  const audibleText=new Map<string,string[]>()
  const changedText=new Map<string,string>()
  let adjustedTurns=0
  if(renderer)factory=localOutput(renderer,()=>{
    if(closingRequest)return raw=>raw // Only the local, fixed closing is allowed.
    const turn=generation
    const id=latestUserId
    // A caller can resume before the previous STT final arrives. Guard the
    // same combined text as the model, including an earlier opt-out.
    const combined=latestSpoken,unrecognized=clarify
    const caller=()=>stt?combined:captions.userText(id)
    const protect=replyGuard
    const choose=turn&&opts.speechGuard?singleQuestion(raw=>{
      const clean=opts.speechGuard!(unrecognized&&guided?safeRepair(raw,questions.lastHeard):raw,caller())
      return protect?protect(clean):clean
    }):(raw:string)=>raw
    const noticesThisTurn=new Set<string>()
    let acknowledged=false
    return raw=>{
      if(acknowledged)return ''
      if(opts.stopRequested?.(caller())){
        acknowledged=true
        finishing=true
        return optOutAckFor(voice)
      }
      const next=identity.filter(raw,caller(),turn)
      const notice=next&&opts.unavailableAction?.(next,caller())
      if(notice){
        if(playedNotices.has(notice)||noticesThisTurn.has(notice))return null
        noticesThisTurn.add(notice)
        actionNotices.add(notice)
        return notice
      }
      if(next===null)return null
      const selected=questions.filter(choose(next),caller(),stt?unrecognized:captions.emptyFinal(id))
      if(selected===null&&unrecognized&&guided){
        const echo=repairEcho(questions.lastHeard)
        if(echo)return questions.filter(echo,'',true)
      }
      return selected
    }
  },phrase=>{
    const parts=opts.speechParts?.(phrase)??[phrase]
    if(!guided||closingRequest||clarify||!opts.openingNotice||!parts.length)return parts
    return [...identity.beforeTradeQuestion(phrase,latestSpoken,opts.openingNotice,verify?introductionFor(voice):undefined),...parts]
  })
  const tts=factory?new ElevenOutput(factory,{
    enqueue(id,index,response){
      if(separate.has(response)) separate.add(id)
      const key=partKey(id,index)
      captions.enqueue(key,response)
      if(guided&&clarify&&questions.lastHeard)repairParts.add(key)
      // response.done only ends the text generation. Tool follow-ups and
      // end_call must also wait for synthesis and actual playout.
      unplayed.add(key)
    },
    audio:(id,index,data,phrase)=>{
      if(stopped)return
      if(separate.has(id))silentAside=undefined
      if(phrase){
        const key=partKey(id,index)
        phrasePlayback.add(key,phrase,data.length)
        audibleText.set(key,[...audibleText.get(key)??[],phrase])
      }
      playout.push(id,index,data)
    },
    omitted(id,index){
      const key=partKey(id,index)
      captions.cut(key)
      unplayed.delete(key)
      phrasePlayback.clear(key)
      audibleText.delete(key)
      changedText.delete(key)
      forgetText(id)
      waitForTurn()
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
    fail:()=>stop('omni_synthesis_failed')
  }):undefined
  const removed=new Set<string>()
  function forgetText(id:string){
    // Text messages cannot be audio-truncated. Forget an interrupted reply
    // instead of letting the model assume the caller heard its final words.
    if(stopped||separate.has(id)||removed.has(id)||spokenLocally.has(id))return
    removed.add(id)
    send({type:'conversation.item.delete',item_id:id,event_id:'discard_tts_'+removed.size})
  }
  const deadline=setTimeout(()=>stop('time_limit'),175_000)
  let silence=setTimeout(()=>closeAfterSpeech('silence_timeout'),10_000)
  let greetingDue=false
  function offerGreeting(){
    if(greetingDue&&!generation&&!active&&!speaking&&!replies&&!candidates.size){
      greetingDue=false
      request('opening')
    }
  }
  const greeting=setTimeout(()=>{greetingDue=true;offerGreeting()},guided&&opts.openingNotice?180:350)
  const abort=()=>{
    if(opts.giga&&stopped){stt?.close();settle()}
    else stop('aborted')
  }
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
    if(opts.giga)opts.signal.removeEventListener('abort',abort)
    clearTimeout(drain)
    clearTimeout(grace)
    stt?.close()
    candidates.clear()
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
      introDuplicatesRemoved:identity.removed,questionDuplicatesRemoved:questions.removed,
      ...(contextTurns?{contextTurns,styleMatches,subjectMatches,unclearLists,styleHints,guardedTurns}:{}),
      ...(introCutMs!=null?{introCutMs,introHintError}:{}),
      audibleAfterVadMs,audibleSinceSpeechMs,ordinaryVoiceMs,ordinaryPacketToAckMs,toolVoiceMs,
      ...(opts.giga?{pauseCount,localClarifications,deadlineAnswers}:{}),
      bargeClearMs,bargeClock:'pbx_packet_received',
      latencyMs,latenciesMs,sinceSpeechMs,firstAudioMs:firstAudioMs??null,flushTimesMs,
      turns,replies,interruptions,adjustedTurns,toolCalls:toolsRun.size,tokens,
      ...(tts?{ttsModel:'OmniVoice · '+(local?.engine??'local'),ttsCharacters:tts.characters,ttsStreams:tts.streams}:{}),
      ...(local?{ttsTempo:local.tempo,ttsWarmupMs:local.warmupMs,ttsCacheHits:local.hits,ttsSynthesisMs:local.timings}:{}),
      ...(stt?{...stt.metrics(),firstTextMs,clarificationMs,weakEmpty,weakWords,confirmedSpeech}:{}),
      ...(api instanceof TextDialog?{[opts.giga?'gigaTimings':'yandexTimings']:api.timing}:{}),
      ...coverage,...microphone.stats(),...playout.stats(),...inputProfile.get(api)
    }
    notify(opts,'end',{reason,durationMs,endedAt})
    resolve({status:'answered',transcript:captions.lines,durationMs,metrics})
  }

  function settle() {
    if(!stopped||finalized||!mediaClosed) return
    // The local decoder can flush a last word after the text dialog closes.
    // No pending final can arrive after cancellation or a lost worker.
    if(opts.giga&&stt){
      if(recognitionFailed||opts.signal.aborted||((apiClosed||gracePassed)&&!captions.pending))finalize()
      return
    }
    if(apiClosed||(gracePassed&&!captions.pending)) finalize()
  }

  function commitTail() {
    // At hangup there may be no trailing silence for server VAD. Commit
    // only a detected, open turn. Never append padding or request a reply.
    if(externalStt||stt||!gracePassed||!speakingId||manualId||apiClosed||api.readyState!==WebSocket.OPEN) return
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
    }else if(!externalStt&&tail.length&&!opts.signal.aborted&&api.readyState===WebSocket.OPEN&&api.bufferedAmount<=128_000){
      try{api.send(JSON.stringify({type:'input_audio_buffer.append',audio:tail.toString('base64')}))}
      catch{transportLost=true}
    }
    clearInterval(autosave)
    durationMs=elapsed()
    endedAt=new Date().toISOString()
    reason=why
    transportLost ||= /^(giga|yandex_|speechkit_|omni_|eleven_|api_(closed|transport|error)|pbx_error|playout_|stream_error|flush_error)/.test(why)
    apiClosed ||= api.readyState!==WebSocket.OPEN
    if(active&&!apiClosed&&!cancelled.has(active)) {
      try { api.send(JSON.stringify({type:'response.cancel',response_id:active})) }
      catch { transportLost=apiClosed=true }
    }
    pauses.cancel()
    clearTimeout(deadline)
    clearTimeout(silence)
    clearTimeout(greeting)
    clearTimeout(timer)
    if(!opts.giga)opts.signal.removeEventListener('abort',abort)
    // Keep the receiver only. A late speech_started or ASR completion may
    // still follow the last incoming frame, even when no turn looked pending.
    grace=setTimeout(()=>{gracePassed=true;commitTail();settle()},500)
    drain=setTimeout(finalize,5000)
    void closeMedia()
  }

  function send(message:Fields) {
    if(stopped) return
    if(externalStt&&String(message.type).startsWith('input_audio_buffer.'))return stop(missingStt)
    if(api.readyState!==WebSocket.OPEN || api.bufferedAmount>128_000) return stop('api_transport')
    try { api.send(JSON.stringify(message)) } catch { stop('api_transport') }
  }

  function request(purpose:RequestPurpose) {
    if(stopped||speaking||active||requested||closingRequest&&purpose!==closingRequest) return
    // A weak sound can start during ASR and still be pending when the
    // answer is ready. Protect that response as well as active playback.
    for(const id of candidates.keys())stt?.focus?.guard(id)
    clearTimeout(timer)
    // The creation event may arrive after an interruption or a tool result.
    // Tag requests explicitly, including the personalised opening, so they
    // cannot be mistaken for an automatic response to the next caller turn.
    const metadata:RequestTag={purpose,turn:String(generation),request:'manual_'+(++requestSequence)}
    requested=metadata
    const greeting=purpose==='caller'&&pickupGreeting(latestSpoken)
    const rest=guided&&!questions.lastHeard&&
      (greeting||purpose==='caller'&&repeatOpening(latestSpoken)||purpose==='clarify'&&!captions.lines.some(l=>l.speaker==='user'))?
        identity.remainingNotice(localNotice):undefined
    const normal=purpose==='caller'&&guided&&!rest
    const bareGreeting=greeting&&generation===1&&!identity.started&&firstAudioMs==null
    const narrow=normal&&!opts.tools.length&&(!resumePending||identity.disclosed||verify)&&!(verify&&bareGreeting)?
      opts.turnFocus?.(latestSpoken,withoutContact(questions.lastHeard),priorSupplier,
        captions.dialogueLines().filter(l=>l.speaker!=='assistant'||!isPause(l.text)).map(line=>verify?{...line,text:withoutContact(line.text)}:line).sort((a,b)=>a.ms-b.ms),
        identity.disclosed,verify?(named?'company':true):undefined):undefined
    if(narrow?.move)contextTurns++
    if(narrow?.shape)styleMatches++
    if(narrow?.subject)subjectMatches++
    if(narrow?.styleHint)styleHints++
    if(narrow?.move==='recoverList')unclearLists++
    const guide=normal&&!narrow?opts.turnGuidance?.(latestSpoken,questions.lastHeard):undefined
    const protect=narrow?.guard
    let counted=false
    replyGuard=protect?phrase=>{
      const selected=protect(phrase)
      if(narrow.blocked&&!counted){guardedTurns++;counted=true}
      return selected
    }:undefined
    finalRequest=narrow?.endAfterReply?metadata.request:undefined
    localClosureTurn=narrow?.move?generation:undefined
    if(normal&&!narrow?.localReply)priorSupplier=latestSpoken
    else if(purpose==='clarify')priorSupplier=''
    const clarifyNumber=purpose==='clarify'?numericRepair:''
    if(purpose==='decline'&&!tts)return stop('end_call')
    if((hybrid||verify||clarifyNumber||purpose==='decline'||opts.giga&&purpose==='opt_out')&&tts){
      const localReply=named?narrow?.localReply?.replace(recipientQuestion,named[0]):narrow?.localReply
      const missedOpening=verify&&purpose==='clarify'&&!identity.started&&firstAudioMs==null
      const text=purpose==='opt_out'?optOutFor(voice):purpose==='decline'?declineReply:clarifyNumber||rest||localReply||
        (purpose==='opening'||bareGreeting||missedOpening?introductionFor(voice)+' '+localNotice:
          verify&&purpose==='clarify'?'Повторите, пожалуйста?':'')
      if(text){
        requested=undefined
        pendingText=undefined
        replyGuard=undefined
        if(resumePending)resumeIntro(false)
        if(closingRequest||narrow?.endAfterReply)finishing=true
        if(narrow?.handoff){
          stt?.focus?.handoff()
          questions=new QuestionHistory()
          identity=new IntroState()
          priorSupplier=''
        }
        const id='local_'+metadata.request
        spokenLocally.set(id,text)
        const answer={id,status:'completed',output:[{id,type:'message',role:'assistant',
          content:[{type:'output_text',text}]}]}
        tts.response(answer)
        captions.response(answer)
        return
      }
    }
    // Local verification, wrong contacts and referrals are not LLM turns.
    // Do not append them and then try to retract them after generation.
    if(verify&&purpose==='caller'){
      if(!narrow)return stop('recipient_plan_missing')
      send({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text:latestSpoken}]}})
    }
    const backup=opts.giga&&verify&&purpose==='caller'&&api instanceof TextDialog&&
        !narrow?.endAfterReply&&!narrow?.allowEnd&&!closingRequest&&!resumePending&&!clarify&&identity.disclosed?narrow?.backup:undefined
    backupDelayed=!!backup?.afterMs
    if(backupDelayed&&narrow?.hesitate&&generation>1&&elapsed()-lastInterruption>4000){
      const onTurn=generation
      pauses.arm(onTurn,elapsed,()=>!stopped&&!finishing&&!speaking&&!currentSpeech&&!closingRequest&&active!==''&&
        !cancelled.has(active)&&onTurn===generation&&pendingText!==undefined&&!playout.playing&&
        !unplayed.size&&!candidates.size&&!flushing.size,(text,audio)=>{
          // Separate audio shares the same PBX marks and interruption barrier.
          // It never satisfies the actual response latency clock.
          const id='pause_'+onTurn,key=partKey(id,0)
          pauseIds.add(id)
          separate.add(id)
          captions.enqueue(key,id)
          captions.assistant(key,text)
          captions.response({id,status:'completed',output:[]})
          unplayed.add(key)
          playout.push(id,0,audio)
          playout.finish(id,0)
        })
    }
    const response=purpose==='tool_wait'?{
      metadata,tool_choice:'none',conversation:'none',input:[],
      instructions:'Произнеси дословно только одну фразу по-русски «Секунду, уточню информацию.»'
    }:rest?{
      metadata,tool_choice:'none',resumeNotice:rest
    }:narrow?{
      metadata,...(backup?{backup}:{}),...(narrow.allowEnd?{}:{tool_choice:'none'}),instructions:narrow.instructions,
      ...(hybrid?realtimeProjection(narrow,latestSpoken):
        {...(narrow.brief?{brief:narrow.brief}:{}),...(narrow.briefOnly?{briefOnly:true}:{})})
    }:purpose==='clarify'?{
      metadata,tool_choice:'none',
      instructions:clarifyNumber?'Попроси повторить только неразобранное число. '+clarifyNumber:!guided?
        'Собеседник заговорил, но слова не удалось разобрать. По-русски кратко попроси повторить. До пяти слов без представления, предположений и вопросов о сделке.':
        !identity.started&&firstAudioMs==null&&!captions.lines.some(l=>l.speaker==='assistant')?
          baseInstructions+'\n'+firstGreeting+' Не переходи к анкете.':
          hearingPrompt(questions.lastHeard,questions.repairCount,voice)
    }:purpose==='opening'?{
      metadata,instructions:baseInstructions+'\n'+firstGreeting+
        ` Начни дословно «${introductionFor(voice)}» и сразу продолжи представление без повтора имени.`
    }:{metadata,...(guide?hybrid?
      (resumePending?{}:{instructions:baseInstructions+'\nБлижайшая реплика. '+guide}):{turnGuidance:guide}:{})}
    send({type:'response.create',event_id:metadata.request,response})
  }

  function waitForTurn() {
    if(stopped || active || speaking || requested || pendingLookups || unplayed.size) return
    if(verify&&flushing.size)return
    clearTimeout(timer)
    if(finishing) { timer=setTimeout(()=>closeAfterSpeech('end_call'),450); return }
    if(callerReady){
      callerReady=false
      if(closingRequest)return request(closingRequest)
      pendingText=elapsed()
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

  // A soft reply can still be waiting for its 480 ms endpoint and final.
  // Allow one bounded grace interval. Noise must not extend it repeatedly.
  function closeAfterSpeech(reason:'end_call'|'silence_timeout'){
    if(stopped)return
    if(closingRequest||!candidates.size)return stop(reason)
    const graceTimer=setTimeout(()=>stop(reason),2000)
    if(reason==='end_call')timer=graceTimer
    else silence=graceTimer
  }
  function resetSilence() {
    clearTimeout(silence)
    if(!speaking && !stopped) silence=setTimeout(()=>closeAfterSpeech('silence_timeout'),10_000)
  }

  // A one-turn session instruction can
  // arrive during the caller's speech without creating a competing response
  // or adding assistant text that the caller did not hear to the conversation.
  function resumeIntro(enable:boolean){
    resumePending=enable
    lastReminder=identity.reminder(!!opts.openingNotice)
    send({type:'session.update',event_id:enable?'intro_arm':'intro_clear',
      session:{type:'realtime',instructions:[identity.hasName?campaignInstructions(opts,voice,true):baseInstructions,
        enable?continuation(voice,identity.hasName,!!opts.openingNotice):'',lastReminder].filter(Boolean).join('\n')}})
  }

  function resumeIfAudible(ms:number,at:number|undefined){
    if(!stopped&&speaking&&intro.interrupted(ms,at)){
      introCutMs=ms
      resumeIntro(true)
    }
  }

  async function interrupt(shutdown=false,callerAt?:number,receivedAt?:number) {
    const t=elapsed()
    const turn=generation
    if(active&&!shutdown&&!cancelled.has(active)) {
      cancelled.add(active)
      if(stt||separate.has(active)) send({type:'response.cancel',response_id:active})
    }
    if(tts)for(const id of tts.cancel())forgetText(id)
    unplayed.clear()
    const previousAcks=barrierAcks
    pauses.cancel()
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
    lastInterruption=elapsed()
    interruptions++
    const queueMs=elapsed()-t
    flushTimesMs.push(queueMs)
    // An expired barrier is not an ACK. Include VAD detection time in
    // this estimate, separately from the time to flush the Asterisk queue.
    if(receivedAt!==undefined&&barrierAcks!==previousAcks&&receivedAt<=t)
      bargeClearMs.push(elapsed()-receivedAt)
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
    if(firstAudioMs==null&&!separate.has(id))openingPart=key
    if(key===openingPart)intro.confirm(ms,chunk)
    // Keep caption boundaries at the first packet. Measure audible latency
    // independently, excluding a silent lead-in and tool-status asides.
    if(waitingForSound!==undefined&&!speaking&&!stopped&&!separate.has(id)&&hasSound(chunk)){
      // Don't spend a clarification attempt on cancelled, never-played audio.
      if(clarify)repeatAttempts++
      audibleAfterVadMs.push(Math.max(0,ms-waitingForSound))
      if(lastSpeechEnd!==undefined&&ms>=lastSpeechEnd){
        const wait=ms-lastSpeechEnd
        audibleSinceSpeechMs.push(wait)
        if(clarify)clarificationMs.push(wait)
        else if(usedTool)toolVoiceMs.push(wait)
        else {
          ordinaryVoiceMs.push(wait)
          // Keep the original media-clock SLO. A separate monotonic measure
          // exposes incoming packet bursts and PBX acknowledgement delays.
          if(lastSpeechPacket!==undefined)ordinaryPacketToAckMs.push(Math.max(0,elapsed()-lastSpeechPacket))
        }
      }
      waitingForSound=undefined
    }
    if(!firstCheckpoint) checkpoint()
    const first=captions.confirm(key,ms,recording.outputEndMs)
    if(!recording.clipped)phrasePlayback.confirm(key,chunk.length,recording.outputEndMs,(text,end)=>{
      if(!separate.has(id)){
        identity.confirm(text)
        questions.confirm(text,repairParts.has(key))
        // The text model does not need a callable hangup tool. A farewell
        // only counts once it has actually been played on this turn.
        if(localClosureTurn===generation&&!speaking&&/(?:до свидания|всего доброго|всего хорошего|хорошего дня)[!.… ]*$/iu.test(text)&&!text.includes('?'))finishing=true
        if(actionNotices.has(text))playedNotices.add(text)
      }
      captions.playedPhrase(key,text,end)
    })
    if(!first)return
    if(pauseIds.has(id)){pauseCount++;return}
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
    if(pauseIds.has(id)){waitForTurn();return}
    if(!stopped&&!resumePending&&identity.reminder(!!opts.openingNotice)!==lastReminder)resumeIntro(false)
    const actual=changedText.get(key)
    changedText.delete(key)
    if(spokenLocally.has(id)){
      const text=actual??spokenLocally.get(id)
      if(!verify&&text&&!stopped&&!speaking&&!closingRequest)send({type:'conversation.item.create',item:{type:'message',role:'assistant',
        content:[{type:'output_text',text}]}})
    }else if(actual&&!stopped&&!removed.has(id)){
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
    pauses.cancel()
    currentSpeech=id
    latestUserId=id
    if(verify&&callerReady&&latestSpoken)speechParts.unshift({text:latestSpoken})
    latestSpoken=''
    numericRepair=''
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
    const draining=playout.playing
    const flushingNow=interrupt(false,callerAt,recording.inputArrival(onset)).catch(()=>stop('flush_error'))
    if(api instanceof TextDialog)api.prepareTurn()
    flushing.add(flushingNow)
    void flushingNow.finally(()=>{
      flushing.delete(flushingNow)
      if(verify)waitForTurn()
    })
    callerReady=false
    pendingText=undefined
    if(draining)return flushingNow
  }
  function callerStop(id:string,offset:number,lastSound:number,detectedAt=elapsed()){
    // A flush at hangup can return plausible digits for half a word.
    // On the local sample clock, flag less than five quiet 20 ms frames.
    const ms=captions.stop(id,offset,!!stt&&stopped&&offset-lastSound<100)
    if(speakingId===id) speakingId=''
    if(manualId===id) manualId=''
    turns++
    if(stopped) return settle()
    if(currentSpeech&&currentSpeech!==id)return
    currentSpeech=''
    localSpan=lastSound-localOnset
    speaking=false
    resetSilence()
    lastVad=detectedAt
    waitingForSound=lastVad
    lastSpeechEnd=recording.inputTime(lastSound,true)
    lastSpeechPacket=recording.inputArrival(lastSound-1/8)
    notify(opts,'speech_stop',{ms})
  }

  function respondToSpeech(id:string){
    // A newer onset wins over late finals. Retain the words as context,
    // but request only one answer after the current turn has also ended.
    if(speaking||id!==latestUserId)return
    const parts=speechParts.splice(0)
    const words=parts.filter(p=>!p.disputed).map(p=>p.text).join(' ')
    const last=parts.at(-1)
    // Keep the entire turn together. A pause before a time restriction
    // must not turn a temporary refusal into a permanent opt-out.
    if(guided&&words){
      const closing=opts.stopRequested?.(words)?'opt_out':opts.endConversation?.(words)?'decline':undefined
      if(closing){
        closingRequest=closing
        callerReady=true
        followUp=false
        return waitForTurn()
      }
    }
    // A continuation can already contain the corrected value. Never
    // revive an older dispute, or let a repair override an opt-out.
    if(last?.disputed){
      numericRepair=numberRepair(questions.lastHeard,last.text)
      clarify=callerReady=true
      return waitForTurn()
    }
    if(!words){
      // One audible clarification per stretch of failed recognition.
      if(repeatAttempts||localSpan<160&&!resumePending)return
      clarify=callerReady=true
      return waitForTurn()
    }
    repeatAttempts=0
    latestSpoken=withoutContact(words)
    if(!verify)send({type:'conversation.item.create',item:{type:'message',role:'user',
      content:[{type:'input_text',text:words}]}})
    callerReady=true
    waitForTurn()
  }

  const focus=stt?.focus
  function takeTurn(id:string){
    const part=candidates.get(id)
    if(!part||part.stop||stopped||closingRequest)return
    candidates.delete(id)
    confirmedSpeech++
    callerStart(id,part.offset,part.onset)
  }
  if(stt)stt.listen({
    start(id,offset,onset){
      captions.start(id,offset)
      candidates.set(id,{offset,onset})
      const guarded=!!(active||requested||pendingLookups||unplayed.size||playout.playing||callerReady||finishing)
      focus?.begin(id,guarded,()=>takeTurn(id),{onset,playing:playout.playing})
    },
    frame:focus?(...frame)=>focus.observe(...frame,playout.playing):undefined,
    confirmed(id){
      if(focus)focus.sustained(id)
      else takeTurn(id)
    },
    stop(id,offset,last){
      focus?.boundary(id,last)
      const part=candidates.get(id)
      if(!part)return callerStop(id,offset,last)
      part.stop=[offset,last,elapsed()]
      captions.stop(id,offset,stopped&&offset-last<100)
    },
    lateEvidence(id,text){
      if(!finalized)captions.lateEvidence(id,text)
    },
    final(id,text,raw){
      if(finalized)return
      text=text.trim()
      const priority=!!text&&(!!opts.stopRequested?.(text)||!!opts.endConversation?.(text)||
        /^(стоп|стой|останови(?:сь|тесь)?|подождите|секунду)[.!?,… ]*$/iu.test(text))
      const verdict=focus?.final(id,!!text,priority)
      if(verdict&&verdict!=='allow'&&candidates.has(id)){
        // Keep the original recording and a review gap, but never let
        // unverified background speech supply terms or cancel a reply.
        candidates.delete(id)
        captions.withhold(id,verdict)
        if(stopped)return settle()
        return offerGreeting()
      }
      const accepted=captions.user(id,text,false,raw)
      if(!accepted)return
      const part=candidates.get(id)
      candidates.delete(id)
      if(stopped)return settle()
      if(closingRequest)return
      if(text)speechParts.push({text,disputed:accepted==='conflict'&&!priority})
      if(!part)return respondToSpeech(id)
      if(!text){
        weakEmpty++
        return offerGreeting()
      }
      weakWords++
      if(part.onset<localOnset)return
      const ack=callerStart(id,part.offset,part.onset)
      // A quiet reply reaches us with its end already known. Wait for
      // the PBX to retire the old intro before arming timing for the next
      // reply. A newer onset during the ACK still has priority.
      const settleQuietTurn=()=>{
        if(stopped||latestUserId!==id)return
        if(part.stop)callerStop(id,...part.stop)
        respondToSpeech(id)
      }
      if(ack)void ack.then(settleQuietTurn).catch(()=>stop('flush_error'))
      else settleQuietTurn()
    },
    error(){
      transportLost=true
      if(opts.giga)recognitionFailed=true
      stop(opts.giga&&!opts.speechkit?'gigaam_error':'speechkit_error')
      if(opts.giga)settle()
    }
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
    else if(!externalStt)send({type:'input_audio_buffer.append',audio:filtered.toString('base64')})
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
            pauses.cancel()
            if(e.response.backup){
              pendingText=undefined
              if(backupDelayed)deadlineAnswers++
              else localClarifications++
            }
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
          if(metadata?.purpose==='opt_out'||matched&&metadata.request===finalRequest)finishing=true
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
              pauses.cancel()
              firstTextMs.push(elapsed()-pendingText)
              pendingText=undefined
            }
            tts.text(e,e.type==='response.output_text.done')
          }
          break
        case 'response.output_audio.delta':
          if(speaking||active!==e.response_id||cancelled.has(e.response_id))return
          return stop('omni_unexpected_audio')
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
          if(opts.giga)return stop('gigachat_failed')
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
  else if(!!stt!==externalStt)stop(missingStt)
  else if(!tts)stop('omni_unavailable')
  return result
}
