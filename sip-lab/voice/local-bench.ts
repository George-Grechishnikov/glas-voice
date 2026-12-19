// Offline comparison only. No AMI, phone, microphone, customer data or API.
import {strict as assert} from 'node:assert'
import {OmniVoice,omniConfigured} from './omni.ts'
import {fixedPhrases} from './local-profile.ts'
import {hasSound} from './pcma.ts'

// Keep the same documented lines between runs. The full quoted price is
// for pronunciation only. Never save it as a reusable utterance.
const script=[
  'Сколько тонн готовы продать?', 'А откуда именно забирать?',
  'Пшеница какого класса?', 'А протеин сколько показывает?',
  'Пятнадцать тысяч рублей за тонну, верно?',
  'Вы уже всё продали или сами не выращиваете?', 'Это с НДС или без?',
  'По влажности сколько?', 'Хорошо, я посчитаю.',
  'А за эту пшеницу вам уже что-нибудь предлагали с места?',
  'Когда вам лучше перезвонить?',
  'Если мы сами заберём всю партию, сколько хотите за тонну с места?'
]

function stats(values:number[]){
  const v=values.toSorted((a,b)=>a-b), mid=Math.floor(v.length/2)
  const median=(v[mid]+v[Math.floor((v.length-1)/2)])/2
  return {medianMs:+median.toFixed(2),p90Ms:+v[Math.ceil(.9*v.length)-1].toFixed(2)}
}

if(!omniConfigured())throw Error('Проверьте локальный профиль «Локальный голос».')
const voice=OmniVoice.forCall(()=>{})
try{
  for(const cached of [false,true]){
    await voice.prepare(cached)
    if(!cached)console.log({engine:voice.engine,warmupMs:voice.warmupMs})
    const render:number[]=[],onset:number[]=[]
    for(const text of cached?fixedPhrases:script){
      const start=performance.now()
      const audio=await voice.render(text,()=>true)
      const ms=performance.now()-start
      let offset=0
      while(offset<audio.length&&!hasSound(audio.subarray(offset,offset+80)))offset+=80
      assert.ok(offset<audio.length,'Нет речи выше −40 dBFS')
      render.push(ms)
      onset.push(ms+offset/8)
      audio.fill(0)
    }
    console.log({cached,count:render.length,hits:voice.hits,render:stats(render),localOnset:stats(onset)})
    assert.equal(voice.hits,cached?fixedPhrases.length:0,'Пересоберите банк фраз через node voice/local-prepare.ts')
  }
}finally{voice.close()}
