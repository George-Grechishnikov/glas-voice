import {DEFAULT_PROFILE,profileOf} from '../../sip-lab/voice/profiles.ts'
import {localVoices,spokenName,voiceLabels} from '../../sip-lab/voice/local-profile.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {agro,allowCloudAnalysis,dialRequest,ensureGiga,ensureSpeechkit,ensureVoice,id,Problem,validate} from '../server/domain.ts'
import {campaignVoices,defaultVoice,defaultCallRoute,isCampaignVoice,maleVoice,profileName,routeOptions,
 spokenVoiceName,voiceMissing,voiceName,voiceNotice,voiceProblem} from '../shared.ts'

test('Доступны только Глас и Ева, в новых кампаниях выбран Глас',()=>{
 assert.deepEqual(campaignVoices,['omni','eva'])
 assert.equal(defaultVoice,'omni')
 assert.deepEqual(localVoices,campaignVoices)
 assert.equal(DEFAULT_PROFILE,defaultVoice)
 assert.equal(profileOf(undefined),defaultVoice)
 for(const id of ['original','marin','cedar','elevenlabs','denis','vera','sofia'])assert.throws(()=>profileOf(id),/unknown_profile/)
 assert.equal(validate(agro()).phone.voice,defaultVoice)
 assert.equal(voiceName('omni'),'Глас')
 assert.equal(voiceName('eva'),'Ева')
 assert.equal(spokenVoiceName('omni'),'Глас')
 assert.equal(spokenVoiceName('eva'),'Ева')
 assert.equal(maleVoice('omni'),true)
 assert.equal(maleVoice('eva'),false)
 for(const voice of campaignVoices){
  assert.ok(isCampaignVoice(voice))
  assert.equal(voiceLabels[profileOf(voice)],voiceName(voice))
  assert.equal(spokenName(voice),spokenVoiceName(voice))
  assert.equal(profileName(voice),voiceName(voice))
  assert.ok(voiceNotice(voice).includes('Меня зовут '+spokenVoiceName(voice)))
  assert.match(voiceNotice(voice),/остаётся на Mac/u)
  assert.match(voiceNotice(voice),/OmniVoice прогревает/u)
  assert.match(voiceNotice(voice,true),/остаётся на сервере/u)
  assert.doesNotMatch(voiceNotice(voice,true),/Mac|локальной/u)
 }
 assert.match(voiceNotice('eva'),/Для локальной пробы/u)
})

test('Оба голоса предлагают Яндекс и каждый раз требуют новых согласий',()=>{
 for(const voice of campaignVoices){
  const previous=id()
  const once=dialRequest({requestId:previous,version:1,automatic:false,consent:true,...routeOptions('yandex',previous)})
  assert.equal(once.yandexOnly,true)
  assert.equal(defaultCallRoute(voice),'yandex')
  const requestId=id()
  assert.throws(()=>dialRequest({...once,requestId}),Problem)
  const next=dialRequest({requestId,version:1,automatic:false,consent:true,...routeOptions(defaultCallRoute(voice),requestId)})
  assert.equal(next.speechkit,true)
  assert.equal(next.yandexOnly,true)
  assert.equal(next.speechkitConsent,requestId)
  assert.equal(next.yandexConsent,requestId)
  assert.equal(next.yandexAnalysisConsent,requestId)
  assert.throws(()=>dialRequest({...next,automatic:true}),Problem)
 }
})

test('SpeechKit требует отдельного согласия только на текущий разовый вызов',()=>{
 const legacy={requestId:id(),version:1,automatic:false,consent:true}
 assert.equal(dialRequest(legacy).speechkit,false)
 assert.equal(dialRequest({...legacy,automatic:true}).speechkit,false)
 const once={...legacy,speechkit:true,speechkitConsent:legacy.requestId}
 assert.equal(dialRequest(once).speechkit,true)
 for(const change of [{consent:false},{automatic:true},{requestId:id()},{speechkitConsent:undefined},{speechkit:false}]){
  assert.throws(()=>dialRequest({...once,...change}),Problem)
 }
 assert.throws(()=>dialRequest({...once,speechkit:'true'}))
})

test('Оба голоса поддерживают SpeechKit и YandexGPT только в ручном звонке на настроенном стенде',()=>{
 const config=agro()
 const status={omniConfigured:true,evaConfigured:true,speechkitConfigured:true,yandexDialogConfigured:true}
 for(const voice of campaignVoices){
  const published={...config,phone:{...config.phone,voice}}
  for(const yandexOnly of [true,false]){
   assert.doesNotThrow(()=>ensureSpeechkit(published,status,'once',yandexOnly))
   for(const kind of ['auto','due'] as const)assert.throws(()=>ensureSpeechkit(published,status,kind,yandexOnly),Problem)
   assert.throws(()=>ensureSpeechkit(published,{...status,speechkitConfigured:false},'once',yandexOnly),Problem)
  }
  assert.throws(()=>ensureSpeechkit(published,{...status,yandexDialogConfigured:false},'once',true),Problem)
 }
})

test('YandexGPT требует своего согласия на тот же разовый тест и запрещает последующий облачный разбор',()=>{
 const requestId=id()
 const speech={requestId,version:1,automatic:false,consent:true,speechkit:true,speechkitConsent:requestId}
 assert.equal(dialRequest(speech).yandexOnly,false)
 const once={...speech,yandexOnly:true,yandexConsent:requestId}
 assert.equal(dialRequest(once).yandexOnly,true)
 for(const change of [{consent:false},{automatic:true},{speechkit:false,speechkitConsent:undefined},
  {speechkitConsent:undefined},{yandexConsent:undefined},{yandexConsent:id()},{yandexOnly:false}]){
  assert.throws(()=>dialRequest({...once,...change}),Problem)
 }
 assert.throws(()=>allowCloudAnalysis({yandexOnly:true}),Problem)
 assert.doesNotThrow(()=>allowCloudAnalysis({}))
})

test('Выбранный голос сохраняется без изменения линии, настройка каждого профиля проверяется отдельно',()=>{
 const config=agro()
 for(const voice of campaignVoices){
  const draft=validate({...config,phone:{...config.phone,voice}},false)
  const published=validate(JSON.parse(JSON.stringify(draft)))
  assert.deepEqual(published.phone,{...config.phone,voice})
  assert.deepEqual(published,draft)
  assert.ok(voiceMissing(voice).includes(voiceName(voice)))
  for(const omniConfigured of [true,false])for(const evaConfigured of [true,false,undefined]){
   const status={omniConfigured,evaConfigured}
   const configured=voice==='omni'?omniConfigured:evaConfigured
   const problem=configured?'':voiceMissing(voice)
   assert.equal(voiceProblem(voice,status),problem)
   if(problem)assert.throws(()=>ensureVoice(published,status),(e:unknown)=>e instanceof Problem&&e.statusCode===409&&e.message===problem)
   else assert.doesNotThrow(()=>ensureVoice(published,status))
  }
 }
})

test('Прежние профили читаются только в истории, без выбора нового голоса публикация и вызов запрещены',()=>{
 const config=agro()
 const status={omniConfigured:true,evaConfigured:true,speechkitConfigured:true,yandexDialogConfigured:true}
 for(const [voice,name] of [[undefined,'Marin'],['marin','Marin'],['cedar','Cedar'],['elevenlabs','ElevenLabs'],['denis','Denis']] as const){
  assert.equal(profileName(voice),name)
  assert.equal(isCampaignVoice(voice),false)
  assert.equal(voiceName(voice),'Голос не выбран')
  assert.equal(voiceNotice(voice),'')
  assert.match(voiceProblem(voice,status),/выберите голос/u)
  const legacy=JSON.parse(JSON.stringify({...config,phone:{...config.phone,voice}}))
  assert.throws(()=>validate(legacy),Problem)
  assert.throws(()=>ensureVoice(legacy,status),Problem)
  assert.throws(()=>ensureSpeechkit(legacy,status,'once'),Problem)
  if(voice===undefined)assert.equal(validate(legacy,false).phone.voice,undefined)
  else assert.throws(()=>validate(legacy,false),Problem)
 }
})

test('GigaChat и Ева выбираются только для одного ручного звонка',()=>{
 const requestId=id()
 const body={requestId,version:1,automatic:false,consent:true,...routeOptions('giga',requestId,'eva')}
 const trial=dialRequest(body)
 assert.equal(trial.giga,true)
 assert.equal(trial.gigaVoice,'eva')
 assert.equal(trial.yandexOnly,false)
 assert.equal(trial.speechkit,false)
 assert.equal(defaultCallRoute('eva'),'yandex')
 for(const change of [{automatic:true},{consent:false},{giga:false},{requestId:id()},
   {gigaVoice:undefined},{gigaConsent:undefined},{gigaVoice:'marin'},{yandexAnalysisConsent:requestId},
   {speechkit:true},routeOptions('yandex',requestId)])
  assert.throws(()=>dialRequest({...body,...change}))
 const state={omniConfigured:false,evaConfigured:true,gigaamConfigured:true,gigaChatConfigured:true}
 ensureGiga(state,'once')
 for(const mask of [{gigaChatConfigured:false},{gigaamConfigured:false}])
  assert.throws(()=>ensureGiga({...state,...mask},'once'),Problem)
 for(const kind of ['auto','due'] as const)assert.throws(()=>ensureGiga(state,kind),Problem)
 for(const provider of ['openai','yandex'] as const)assert.throws(()=>allowCloudAnalysis(trial,provider),Problem)
})

test('SpeechKit и GigaChat требуют согласия на оба сервиса и не зависят от ключа YandexGPT',()=>{
 const requestId=id()
 const state={omniConfigured:true,evaConfigured:false,gigaChatConfigured:true,speechkitConfigured:true}
 const route=defaultCallRoute('omni',state)
 assert.equal(route,'giga-speechkit')
 const body={requestId,version:2,automatic:false,consent:true,...routeOptions(route,requestId)}
 const parsed=dialRequest(body)
 assert.ok(parsed.giga&&parsed.speechkit&&parsed.gigaVoice==='omni')
 assert.equal(dialRequest({...body,...routeOptions(route,requestId,'eva')}).gigaVoice,'eva')
 assert.equal(defaultCallRoute('omni',{...state,omniConfigured:false}),'yandex')
 assert.ok(!parsed.yandexOnly&&!parsed.yandexAnalysisConsent)
 ensureGiga(state,'once',true)
 for(const name of ['gigaChatConfigured','speechkitConfigured'] as const){
  const missing={...state,[name]:false}
  assert.throws(()=>ensureGiga(missing,'once',true),Problem)
  assert.notEqual(defaultCallRoute('omni',missing),route)
 }
 for(const change of [{automatic:true},{requestId:id()},{speechkitConsent:id()},{gigaConsent:id()},{gigaConsent:undefined},
  {speechkitConsent:undefined},{gigaVoice:undefined},{giga:false},{speechkit:false},{yandexAnalysisConsent:requestId},
  {yandexOnly:true,yandexConsent:requestId}])assert.throws(()=>dialRequest({...body,...change}))
 for(const provider of ['openai','yandex'] as const)assert.throws(()=>allowCloudAnalysis(parsed,provider),Problem)
})
