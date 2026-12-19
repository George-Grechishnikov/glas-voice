export type Field={id:string,label:string,type:'text'|'number'|'boolean'|'date'|'datetime'|'enum',options?:string[],scope:'contact'|'item',required:boolean}
export type Stage={id:string,label:string,description:string}
export type Action='complete'|'retry'|'callback_evening'|'schedule_date'|'manager_review'
export type Refusal='active'|'refused_non_target'|'refused_do_not_call'
export type Rule={id:string,field:string,op:'empty'|'filled'|'eq'|'gt'|'lt',value:string,stageId:string,action:Action}
export type Knowledge={id:string,name:string,format:'csv'|'json'|'md',content:string}
export type RestTool={
 trigger?:'live'|'after',
 id:string,name:string,description:string,method:'GET'|'POST'|'PUT'|'PATCH',url:string,
 parameters:Record<string,unknown>,secretName:string,secretHeader:string,confirmationPath:string,
 refreshTool:string,enabled:boolean
}
export const campaignVoices=['omni','eva'] as const
export type CampaignVoice=typeof campaignVoices[number]
export const defaultVoice:CampaignVoice='omni'
export const isCampaignVoice=(voice:unknown):voice is CampaignVoice=>campaignVoices.some(v=>v===voice)
export type CallRoute='realtime'|'speechkit'|'yandex'|'giga'|'giga-speechkit'
// A preselected manual route never grants consent or enables scheduling.
export function defaultCallRoute(voice?:CampaignVoice,status?:VoiceStatus):CallRoute{
 if(status&&(status.omniConfigured||status.evaConfigured)&&status.speechkitConfigured&&status.gigaChatConfigured)return 'giga-speechkit'
 return isCampaignVoice(voice)?'yandex':'realtime'
}
export function routeOptions(route:CallRoute,requestId:string,gigaVoice:CampaignVoice=defaultVoice){
 if(route==='giga-speechkit')return {giga:true,gigaConsent:requestId,gigaVoice,speechkit:true,speechkitConsent:requestId,yandexOnly:false}
 if(route==='giga')return {giga:true,gigaConsent:requestId,gigaVoice,speechkit:false,yandexOnly:false}
 if(route==='realtime')return {speechkit:false,yandexOnly:false}
 return {speechkit:true,speechkitConsent:requestId,yandexOnly:route==='yandex',
   ...(route==='yandex'?{yandexConsent:requestId,yandexAnalysisConsent:requestId}:{})}
}
export const voiceNames:Record<CampaignVoice,string>={omni:'Глас',eva:'Ева'}
export const voiceName=(voice?:string)=>isCampaignVoice(voice)?voiceNames[voice]:'Голос не выбран'
export const spokenVoiceName=(voice:CampaignVoice)=>voice==='eva'?'Ева':voiceNames[voice]
export const maleVoice=(voice:CampaignVoice)=>voice==='omni'
// Only historical calls without a profile used the old default.
export function profileName(id?:string){
 if(isCampaignVoice(id))return voiceNames[id]
 if(!id)return 'Marin'
 return id==='elevenlabs'?'ElevenLabs':id[0].toUpperCase()+id.slice(1)
}
export type VoiceStatus={omniConfigured:boolean,evaConfigured?:boolean,speechkitConfigured?:boolean,yandexDialogConfigured?:boolean,gigaamConfigured?:boolean,gigaChatConfigured?:boolean}
export const voiceMissing=(voice:CampaignVoice)=>'Для голоса «'+voiceName(voice)+'» проверьте локальный профиль, исходную запись и установку OmniVoice на Mac. Затем обновите статус линии.'
export function voiceProblem(voice:string|undefined,status:VoiceStatus){
 if(!isCampaignVoice(voice))return 'В разделе «Телефония» выберите голос менеджера и опубликуйте кампанию.'
 const configured=voice==='eva'?status.evaConfigured:status.omniConfigured
 return configured?'':voiceMissing(voice)
}
export function voiceNotice(voice?:string){
 if(!isCampaignVoice(voice))return ''
 const intro=voice==='eva'?'Для локальной пробы выбран голос '+voiceName(voice)+'. ':''
 return intro+'Робот скажет «Меня зовут '+spokenVoiceName(voice)+'». Образец голоса остаётся на Mac. Перед набором номера OmniVoice прогревает модель. Это может занять около минуты.'
}
export type Config={
 name:string,manager:string,instructions:string,goal:string,fields:Field[],stages:Stage[],rules:Rule[],
 knowledge:Knowledge[],tools:RestTool[],phone:{adapter:'sip-lab',voice?:CampaignVoice,callerId:string,timezone:string,start:string,end:string,
 attempts:number,interval:number,evening:string}
}
export type Campaign={id:string,version:number,created:string,updated:string,config:Config,draft:Config,dirty:boolean,paused?:boolean}
export type ToolLog={idempotencyKey?:string,id:string,name:string,at:string,ok:boolean,status:number,args:Record<string,unknown>,result:unknown,confirmationId?:string,error?:string}
export type Line={speaker:'user'|'assistant',text:string,ms:number,source?:'local'|'reviewed'}
export type Gap={speaker:Line['speaker'],ms:number,endMs:number,reason:string,proposal?:string,proposalSource?:'segment'|'context',
 acoustic?:'possible_echo'|'quiet',reviewed?:boolean,background?:boolean}
export type ListeningSegment={ms:number,endMs:number,text:string}
export type TranscriptState={gaps:Gap[],unplaced?:string[],complete:boolean,local?:'pending'|'processed'|'unavailable'|'failed',
  secondPass?:ListeningSegment[],secondStatus?:'processed'|'unavailable'|'failed',
  focusedPass?:ListeningSegment[],focusedStatus?:'processed'|'failed'}
// Missing only on old receipts. Null is an explicit contact-level or unassigned quote.
export type OfferAmount={rubles:number,basis:'lot'|'tonne'|'unclear',ms:number,quote:string,readbackMs?:number,confirmedMs?:number,related?:{ms:number,quote:string}[]}
export type Mention={field:string,amount?:OfferAmount,reason?:string,related?:{ms:number,quote:string}[],itemId?:string|null,ms:number,quote:string,source:'stream'|'local',status:'replaced'|'stated'|'unclear'}
export type AnalysisReceipt={model:string,status:'completed'|'failed',http?:number,mentions:Mention[],tokens?:number}
export type CallSchema={fields:Field[],stages:Stage[],timezone:string}
export type Fact={value:string|boolean|number|null,quote?:string,confirmedMs?:number,readbackMs?:number,related?:{ms:number,quote:string}[],ms?:number,toolCallId?:string}
export type Item={itemId:string,amount?:OfferAmount,fields:Record<string,Fact>}
// Ending only this conversation pauses the queue without a number-wide ban.
export type Result={conversationDeclined?:true,evidence?:{stage?:Fact,refusal?:Fact,declined?:Fact,callback?:Fact,clarification?:Fact},stageId:string|null,action:Action,refusal:Refusal,callbackAt:string|null,reason:string,fields:Record<string,Fact>,items:Item[]}
export type CallStatus='queued'|'dialing'|'ringing'|'answered'|'busy'|'no_answer'|'rejected'|'failed'
export type Call={
 yandexOnly?:boolean,yandexAnalysis?:boolean,giga?:boolean,gigaSpeechkit?:boolean,
 callbackOptIn?:boolean,callbackFrom?:string,callbackScheduled?:string,
 retryOptIn?:boolean,retryFrom?:string,
 id:string,campaignId:string,version:number,contactId:string|null,company:string,phone:string,
 status:CallStatus,started:string,ended:string|null,durationMs:number,transcript:Line[],recording:boolean,
 schema?:CallSchema,transcriptState?:TranscriptState,analysisAt?:string,analysis?:AnalysisReceipt,edited?:boolean,tools:ToolLog[],metrics:Record<string,unknown>,result:Result|null,error?:string,source:'sip-lab'|'platform',profile:string
}
export type Contact={id:string,campaignId:string,company:string,phone:string,alternatePhones?:string[],status:CallStatus,nextAction?:Action,
 stageOverride?:{id:string|null,callId:string|null,version:number,updatedAt:string},stageUpdatedAt?:string,
 callbackJob?:{callId:string,requestedAt:string,route:CallRoute,voice?:CampaignVoice,reason:string,hold?:string},
 retryJob?:{callId:string,route:'giga'|'giga-speechkit',voice:CampaignVoice,scheduled:string},
 planOverride?:string,
 attempts:number,scheduled:string|null,result:Result|null,lastCallId:string|null,paused:boolean,authorizedVersion?:number}
export type PhoneStatus=VoiceStatus&{online:boolean,registered:boolean,client?:'Zoiper'|'Linphone'|'SIP',busy:boolean,callerIds:string[],extension:string,detail:string}
export type State={campaigns:Campaign[],contacts:Contact[],calls:Call[],phone:PhoneStatus,active:string|null}

export type ContactRow={line:number,name:string,phones:string[]}
export type ContactFile={rows:ContactRow[]}|{csv:string}
export type ImportPreview={
 count:number,numbers:number,duplicates:number,invalid:number[],conflicts:number[][],sample:Contact[]
}

// Keep the column keys of the source. Gaps in an Excel row are significant.
export function contactColumns<T>(cells:Iterable<[T,string]>){
 const phones:T[]=[]
 let name:T|undefined
 for(const [key,value] of cells){
  const label=value.toLowerCase().trim().replace(/\s+/gu,' ')
  if(/^(?:номер|телефон|phone|номер телефона|mobile|телефонный номер)(?:\s*№?\s*\d+)?$/u.test(label))phones.push(key)
  if(['фио','ф.и.о.','имя','предприятие','организация','название','компания','company','name'].includes(label))name??=key
 }
 return {phones,name}
}

export type RecognitionConflict={ms:number,endMs:number,raw:string,normalized:string,source?:'speechkit_late'}
// Keep both machine readings for the audit even after a manual correction.
// Only unresolved disagreements on the caller's own line block extraction.
export function recognitionConflicts(call:Pick<Call,'metrics'|'transcript'>):RecognitionConflict[]{
 const items=call.metrics.sttConflicts
 if(!Array.isArray(items))return []
 return items.filter(v=>Number.isFinite(v?.ms)&&typeof v.raw==='string'&&typeof v.normalized==='string'&&
   call.transcript.some(l=>l.speaker==='user'&&l.ms===v.ms&&!l.source))
}
