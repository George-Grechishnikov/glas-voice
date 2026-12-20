// Audio lookup only. Never include these lists in the dialogue prompt.
// Neither live content nor commercial terms are added to the bank.
export const profileName='Локальный голос'
export const botName='Глас'
export const localVoices=['omni','eva'] as const
export type LocalVoice=typeof localVoices[number]
export const voiceLabels={omni:botName,eva:'Ева'} as const
export const spokenName=(voice:LocalVoice)=>voice==='eva'?'Ева':botName
export const introductionFor=(voice:LocalVoice)=>`Здравствуйте! Меня зовут ${spokenName(voice)}.`
export const helloFor=(voice:LocalVoice)=>`${introductionFor(voice)} Я робот по закупке зерна. Удобно сейчас говорить?`
export const optOutAckFor=(voice:LocalVoice)=>`${voice==='eva'?'Поняла':'Понял'} вас. Больше беспокоить не будем.`
export const optOutFor=(voice:LocalVoice)=>optOutAckFor(voice)+' До свидания!'
export const introduction=introductionFor('omni')
export const hello=helloFor('omni')
export const optOutNotice=optOutFor('omni')
const generalQuestions=[
  'Удобно сейчас говорить?',
  'Когда вам лучше перезвонить?',
  'Что означает это число?'
]
// The parser submits the refusal acknowledgement and goodbye separately.
const serviceLines=[
  'Так, на чём я остановился?',
  'Секунду, уточню информацию.',
  'Спасибо, хорошего дня!',
  optOutAckFor('omni'),
  'До свидания!'
]
// Approved wording from Агроцентр and platform/server/dialogue.ts. No amounts,
// party-specific terms or customer-derived text in this bank.
const grain=[
  'Что у вас сейчас есть на продажу?',
  'Сколько тонн готовы продать?',
  'А откуда именно забирать?',
  'В каком районе у вас зерно?',
  'Пшеница какого класса?',
  'А протеин сколько показывает?',
  'По влажности сколько?',
  'А по клейковине сколько?',
  'Вы уже всё продали или сами не выращиваете?',
  'Мы закупаем зерновые и масличные.',
  'А что из показателей помните навскидку?',
  'В каких единицах указан протеин?',
  'Какую цену вы сейчас предлагаете за эту партию?',
  'В какой валюте указана цена?',
  'За какой вес эта цена?',
  'Эта цена с НДС или без НДС?',
  'Если мы сами заберём всю партию, сколько хотите за тонну с места?'
]
// Keep alternate script lines usable without adding more instructions per turn.
const alternatives=[
  'Что у вас есть на продажу?',
  'Это с НДС или без?',
  'А если мы сами заберём со склада, сколько будет за тонну?',
  'А за эту пшеницу вам уже что-нибудь предлагали с места?',
  'А сколько до вашей цены не хватило?',
  'А если мы сами всё заберём, с какой цены за тонну вам уже интересно?',
  'А куда вы за эти деньги доставляете?',
  'Сейчас не вижу, откуда у нас ваш номер.'
]
// The original list is part of the old bank's fingerprint. Keep it
// separate so a local migration can verify and retain the original audio.
export const initialPhrases=Object.freeze([hello,...serviceLines,...generalQuestions,...grain,...alternatives,introduction])
// Literal outputs of supplierSpeech and unavailableMessenger. These go
// through the same exact lookup as the rest, after the dialogue guard.
export const guardPhrases=Object.freeze([
  'В каком районе забирать?',
  'Понял вас. Передам условия на расчёт.',
  'С какой партии начнём?',
  'Уточните, пожалуйста, во сколько, в часах и минутах?',
  'Как точно называется место отгрузки?',
  'Я не могу отправлять сообщения в мессенджеры.'
])
export const fixedPhrases=Object.freeze([...initialPhrases,...guardPhrases])
const evaPhrases=Object.freeze(fixedPhrases.map(text=>{
  if(text===hello)return helloFor('eva')
  if(text===introduction)return introductionFor('eva')
  return text.replace('остановился?', 'остановилась?').replace(/^Понял вас\./u,'Поняла вас.')
}))
// Only exact, non-commercial questions may reuse audio across calls.
// The choice of question still depends on the seller's latest statement.
export const clarificationQuestions=Object.freeze([
  'А отгружаете всё из одного места?',
  'А что это за показатель?',
  'Какой именно показатель вы сейчас назвали?',
  'Повторите цену за тонну целиком, пожалуйста?',
  'Сколько рублей хотите за тонну с места?',
  'А какая культура?',
  'Что известно по качеству?',
  'Это какой показатель качества?',
  'А сколько рублей хотите за тонну с места?',
  'А НДС в эту сумму входит?',
  'А НДС в цену входит?',
  'Повторите сумму целиком, пожалуйста?',
  'Повторите объём, пожалуйста?',
  'Что именно поправить?',
  'А откуда нам забирать?',
  'А в каком районе у вас зерно?',
  'А погрузка на чьей стороне?'
])
const primaryVoicePhrases=Object.freeze([...fixedPhrases,...clarificationQuestions])
export const fixedPhrasesFor=(voice:LocalVoice):readonly string[]=>voice==='eva'?evaPhrases:primaryVoicePhrases
export const completeStatements=new Set([...fixedPhrases,...evaPhrases].filter(line=>line.endsWith('.')))
export function localVoiceStyle(standalone:boolean,introduced=false,voice:LocalVoice='omni') {
  const name=spokenName(voice)
  return [
    (introduced?`Тебя зовут ${name}. Называй имя только по прямой просьбе.`:
      `Тебя зовут ${name}. Только при первом знакомстве скажи «Меня зовут ${name}». После этого называй имя лишь по прямой просьбе.`)+
      ` Ты голосовой ИИ-помощник, говори о себе в ${voice==='eva'?'женском':'мужском'} роде. Не выдавай себя за человека.`,
    'Говори как по телефону. Можно связать короткую реакцию с одним вопросом. Меняй ритм по ситуации. Без разметки и ремарок. Произносимые числа и единицы пиши словами, не меняй значения и аргументы функций.',
    'Реагируй на последнюю реплику. Не повторяй известное. Если собеседник сменил тему, ответь по существу и не договаривай оборванный вопрос.',
    standalone?'Это пробный разговор. Если обсуждение завершено, попрощайся.':
      'Следуй сценарию кампании по смыслу. Строй следующую реплику из того, что собеседник действительно сказал. Не копируй образцы и не возвращай его к началу.'
  ].join('\n')
}
