// Audio lookup only. Never include these lists in the dialogue prompt.
// Neither live content nor commercial terms are added to the bank.
export const profileName='Локальный голос'
export const botName='Глас'
export const introduction=`Здравствуйте! Меня зовут ${botName}.`
export const hello=`${introduction} Я робот по закупке зерна. Удобно сейчас говорить?`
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
  'Понял вас. Больше беспокоить не будем.',
  'До свидания!'
]
export const fixedPhrases=[hello,...serviceLines,...generalQuestions,introduction]
export const completeStatements=new Set(fixedPhrases.filter(line=>line.endsWith('.')))
export function localVoiceStyle(standalone:boolean) {
  return [
    `Тебя зовут ${botName}. При знакомстве скажи «Меня зовут ${botName}». Ты голосовой ИИ-помощник, говори о себе в мужском роде. Не выдавай себя за человека.`,
    'Ответ озвучивается сразу. Одна короткая фраза, один вопрос за раз. Без разметки, ремарок и вступительных слов. Произносимые числа и единицы пиши словами, не меняй значения и аргументы функций.',
    'Реагируй на последнюю реплику. Не повторяй известное. Если собеседник сменил тему, ответь по существу и не договаривай оборванный вопрос.',
    standalone?'Это пробный разговор. Если обсуждение завершено, попрощайся.':
      'Следуй сценарию кампании, выбирай только уместную ветку. Примеры показывают смысл, формулируй ответ по контексту.'
  ].join('\n')
}
