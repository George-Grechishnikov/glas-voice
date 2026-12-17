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
export const campaignVoices=['marin','cedar','omni','elevenlabs'] as const
export type CampaignVoice=typeof campaignVoices[number]
export const voiceNames:Record<CampaignVoice,string>={marin:'Marin',cedar:'Cedar',omni:'Локальный голос',elevenlabs:'ElevenLabs'}
export const voiceName=(voice:CampaignVoice='marin')=>voiceNames[voice]
export const maleVoice=(voice:CampaignVoice)=>voice==='cedar'||voice==='omni'
export const profileName=(id:string)=>Object.hasOwn(voiceNames,id)?voiceNames[id as CampaignVoice]:id?id[0].toUpperCase()+id.slice(1):''
export const elevenMissing='Для звонка с ElevenLabs проверьте API-ключ и Voice ID на сервере. Затем обновите статус линии.'
export const elevenNotice='Текст реплик робота передаётся в ElevenLabs для озвучивания. Синтез оплачивается отдельно.'
export const omniMissing='Для голоса «Локальный голос» проверьте локальный профиль, исходную запись и установку OmniVoice на Mac. Затем обновите статус линии.'
export const omniNotice='Робот скажет «Меня зовут Глас». Образец голоса остаётся на Mac. Перед набором номера OmniVoice прогревает модель. Это может занять около минуты.'
export type VoiceStatus={elevenConfigured:boolean,omniConfigured:boolean,speechkitConfigured?:boolean,yandexDialogConfigured?:boolean}
export function voiceProblem(voice:CampaignVoice|undefined,status:VoiceStatus){
 if(voice==='omni'&&!status.omniConfigured)return omniMissing
 if(voice==='elevenlabs'&&!status.elevenConfigured)return elevenMissing
 return ''
}
export const voiceNotice=(voice?:CampaignVoice)=>voice==='omni'?omniNotice:voice==='elevenlabs'?elevenNotice:''
export type Config={
 name:string,manager:string,instructions:string,goal:string,fields:Field[],stages:Stage[],rules:Rule[],
 knowledge:Knowledge[],tools:RestTool[],phone:{adapter:'sip-lab',voice?:CampaignVoice,callerId:string,timezone:string,start:string,end:string,
 attempts:number,interval:number,evening:string}
}
export type Campaign={id:string,version:number,created:string,updated:string,config:Config,draft:Config,dirty:boolean,paused?:boolean}
// Older campaigns have no voice field. Switching back to Marin must not dirty them.
export function withVoice(phone:Config['phone'],voice:CampaignVoice,saved:Config['phone']){
 const next:Config['phone']={...phone,voice}
 if(voice==='marin'&&saved.voice===undefined)delete next.voice
 return next
}
export type ToolLog={idempotencyKey?:string,id:string,name:string,at:string,ok:boolean,status:number,args:Record<string,unknown>,result:unknown,confirmationId?:string,error?:string}
export type Line={speaker:'user'|'assistant',text:string,ms:number,source?:'local'|'reviewed'}
export type Gap={speaker:Line['speaker'],ms:number,endMs:number,reason:string,proposal?:string,proposalSource?:'segment'|'context',reviewed?:boolean,background?:boolean}
export type ListeningSegment={ms:number,endMs:number,text:string}
export type TranscriptState={gaps:Gap[],unplaced?:string[],complete:boolean,local?:'pending'|'processed'|'unavailable'|'failed',
  secondPass?:ListeningSegment[],secondStatus?:'processed'|'unavailable'|'failed'}
// Missing only on old receipts. Null is an explicit contact-level or unassigned quote.
export type Mention={field:string,itemId?:string|null,ms:number,quote:string,source:'stream'|'local',status:'replaced'|'stated'|'unclear'}
export type AnalysisReceipt={model:string,status:'completed'|'failed',http?:number,mentions:Mention[],tokens?:number}
export type CallSchema={fields:Field[],stages:Stage[],timezone:string}
export type Fact={value:string|boolean|number|null,quote?:string,confirmedMs?:number,readbackMs?:number,related?:{ms:number,quote:string}[],ms?:number,toolCallId?:string}
export type Item={itemId:string,fields:Record<string,Fact>}
export type Result={evidence?:{stage?:Fact,refusal?:Fact,callback?:Fact,clarification?:Fact},stageId:string|null,action:Action,refusal:Refusal,callbackAt:string|null,reason:string,fields:Record<string,Fact>,items:Item[]}
export type CallStatus='queued'|'dialing'|'ringing'|'answered'|'busy'|'no_answer'|'rejected'|'failed'
export type Call={
 yandexOnly?:boolean,
 id:string,campaignId:string,version:number,contactId:string|null,company:string,phone:string,
 status:CallStatus,started:string,ended:string|null,durationMs:number,transcript:Line[],recording:boolean,
 schema?:CallSchema,transcriptState?:TranscriptState,analysisAt?:string,analysis?:AnalysisReceipt,edited?:boolean,tools:ToolLog[],metrics:Record<string,unknown>,result:Result|null,error?:string,source:'sip-lab'|'platform',profile:string
}
export type Contact={id:string,campaignId:string,company:string,phone:string,status:CallStatus,nextAction?:Action,
 attempts:number,scheduled:string|null,result:Result|null,lastCallId:string|null,paused:boolean,authorizedVersion?:number}
export type PhoneStatus=VoiceStatus&{online:boolean,registered:boolean,busy:boolean,callerIds:string[],extension:string,detail:string}
export type State={campaigns:Campaign[],contacts:Contact[],calls:Call[],phone:PhoneStatus,active:string|null}
