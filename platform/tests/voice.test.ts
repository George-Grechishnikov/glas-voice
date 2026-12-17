import test from 'node:test'
import assert from 'node:assert/strict'
import {agro,allowCloudAnalysis,dialRequest,ensureSpeechkit,ensureVoice,id,Problem,validate} from '../server/domain.ts'
import {campaignVoices,voiceName,withVoice,elevenMissing,omniMissing,maleVoice,profileName,voiceNotice,voiceProblem} from '../shared.ts'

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

test('SpeechKit доступен только на настроенном стенде для ручного звонка Гласа',()=>{
 const config=agro()
 const status={omniConfigured:true,elevenConfigured:false,speechkitConfigured:true}
 for(const voice of campaignVoices){
  const published={...config,phone:{...config.phone,voice}}
  for(const kind of ['once','auto','due'] as const){
   const check=()=>ensureSpeechkit(published,status,kind)
   if(kind==='once'&&voice==='omni')assert.doesNotThrow(check)
   else assert.throws(check,Problem)
  }
  assert.throws(()=>ensureSpeechkit(published,{...status,speechkitConfigured:false},'once'),Problem)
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
 const config=agro()
 config.phone.voice='omni'
 const status={elevenConfigured:false,omniConfigured:true,speechkitConfigured:true,yandexDialogConfigured:true}
 assert.doesNotThrow(()=>ensureSpeechkit(config,status,'once',true))
 for(const kind of ['auto','due'] as const)assert.throws(()=>ensureSpeechkit(config,status,kind,true),Problem)
 assert.throws(()=>ensureSpeechkit(config,{...status,yandexDialogConfigured:false},'once',true),Problem)
 assert.throws(()=>allowCloudAnalysis({yandexOnly:true}),Problem)
 assert.doesNotThrow(()=>allowCloudAnalysis({}))
})

test('Отмена выбора голоса сохраняет настройки старых и новых линий',()=>{
 const legacy={...agro().phone}
 delete legacy.voice
 for(const saved of [legacy,...campaignVoices.map(voice=>({...legacy,voice}))]){
  for(const voice of campaignVoices){
   const next=withVoice(saved,voice,saved)
   assert.equal(next.voice??'marin',voice)
   assert.deepEqual(withVoice(next,saved.voice??'marin',saved),saved)
   assert.equal(withVoice({...next,interval:next.interval+1},'marin',saved).interval,saved.interval+1)
  }
 }
})

test('Профиль опубликованной версии и черновика сохраняется, старые версии используют Marin',()=>{
 const config=agro()
 assert.equal(voiceName(validate(config).phone.voice),'Marin')
 for(const voice of campaignVoices){
  const draft=validate({...config,phone:{...config.phone,voice}},false)
  const published=validate(JSON.parse(JSON.stringify(draft)))
  assert.equal(published.phone.voice,voice)
  assert.deepEqual(published,draft)
  for(const omniConfigured of [true,false])for(const elevenConfigured of [true,false]){
   const status={omniConfigured,elevenConfigured}
   const problem=voice==='omni'&&!omniConfigured?omniMissing:
    voice==='elevenlabs'&&!elevenConfigured?elevenMissing:''
   assert.equal(voiceProblem(voice,status),problem)
   if(problem)assert.throws(()=>ensureVoice(published,status),(e:unknown)=>e instanceof Problem&&e.statusCode===409&&e.message===problem)
   else assert.doesNotThrow(()=>ensureVoice(published,status))
  }
 }
 // A stand-only profile must not silently change a campaign to Marin.
 assert.throws(()=>validate({...config,phone:{...config.phone,voice:'denis'}}),Problem)
})

test('Голос «Локальный голос» сохраняет имя в истории и предупреждает о локальном прогреве',()=>{
 assert.equal(voiceName('omni'),'Локальный голос')
 assert.equal(profileName('omni'),'Локальный голос')
 assert.ok(maleVoice('omni'))
 assert.match(voiceNotice('omni'),/остаётся на Mac/u)
 assert.match(voiceNotice('omni'),/прогревает/u)
 assert.match(voiceNotice('omni'),/Глас/u)
 assert.equal(voiceName('elevenlabs'),'ElevenLabs')
})
