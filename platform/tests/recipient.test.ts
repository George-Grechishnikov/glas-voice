import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {classifyRecipient,wrongRecipient,type Recipient} from '../server/recipient.ts'
import {analyze,isNonTarget,localYandexReview,recipientRefusal,verifyResult} from '../server/analysis.ts'
import {checkedResult} from '../server/transcript.ts'
import {contact,nextContact,review} from '../server/domain.ts'
import type {Config,Call,Line} from '../shared.ts'

const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
function call(...turns:(string|Partial<Line>)[]):Call{
 const transcript=turns.map((t,i):Line=>({speaker:'user',text:'',ms:i*1000,...(typeof t==='string'?{text:t}:t)}))
 return {id:'call',campaignId:'test',version:1,contactId:'contact',company:'',phone:'sip:labuser',
  status:'answered',started:new Date(0).toISOString(),ended:new Date(10000).toISOString(),durationMs:10000,
  transcript,recording:true,source:'platform',profile:'eva',giga:true,metrics:{},result:null,tools:[]}
}

test('Адресат определяется по предмету отрицания, роли и виду деятельности',()=>{
 const groups:Record<Recipient,string[]>={
  wrong:['Здравствуйте, вы ошиблись номером.','Допустите? Нет, не туда позвонили.','Вы попали в автосервис.',
    'Мы агентство недвижимости','Мы продаём только мебель','Мы зерном вообще не занимаемся.',
    'Продажей зерна мы не занимаемся.','Мы никогда не продавали зерно.','У нас только покупают? Мы только закупаем зерно.'],
  redirect:['Я водитель.','Это приёмная.','Этим занимается другой сотрудник.','Передам трубку.','Я за продажи не отвечаю.','Я зерном не занимаюсь, позвоните директору.'],
  seller:['Мы сами не выращиваем, а продаём.','Есть пшеница.','У нас на продажу ячмень.','Продаём.','Да, мы занимаемся.'],
  unavailable:['Сейчас не продаём зерно.','Всё уже продано.','Я занят.','Позвоните завтра.','Зерна пока нет.'],
  unclear:['Я фермер.','Это мой личный номер.','Вы не ошиблись номером.','Вы ошиблись номером?','Мы не занимаемся пшеницей.',
   'Мы не занимаемся доставкой зерна.','Вы ошиблись номером партии.','Мы не выращиваем зерновые.','Я не фермер.',
   'Покупаем.','Нет.','Да.','Откуда мой номер?','Это не склад.','Самовывоз у аптеки.','Не то хозяйство?']
 }
 for(const [kind,phrases] of Object.entries(groups))for(const text of phrases){
  assert.equal(classifyRecipient(text),kind,text)
  assert.equal(isNonTarget(text),kind==='wrong',text)
 }
})

test('Установленная непрофильность блокирует повтор даже при локальном разборе GigaChat',async()=>{
 const original='Мы не занимаемся продажей зерна.'
 const c=call({speaker:'assistant',text:'С кем можно обсудить продажу зерна?'},original)
 const result=checkedResult(c,await analyze(config,c,''))
 assert.equal(result.refusal,'refused_non_target')
 assert.equal(result.stageId,'nontarget')
 assert.equal(result.action,'manager_review')
 assert.equal(result.callbackAt,null)
 assert.deepEqual(result.items,[])
 assert.deepEqual(result.evidence?.refusal,{value:'refused_non_target',quote:original,ms:1000})
 assert.deepEqual(result.evidence?.stage,{value:'nontarget',quote:original,ms:1000})
 const person={...contact('test','',c.phone),paused:false,authorizedVersion:1,scheduled:new Date().toISOString()}
 const next=nextContact(config,person,{...c,result})
 assert.equal(next.paused,true)
 assert.equal(next.scheduled,null)
 assert.equal(next.result?.refusal,'refused_non_target')
 const bogus={...review(''),stageId:'offer',items:[{itemId:'1',fields:{}}],callbackAt:new Date().toISOString()}
 assert.deepEqual(verifyResult(config,c,bogus),result)
})

test('Приоритет запрета на звонки, исключение гипотез и реплик ассистента',()=>{
 const stopped=call('Вы ошиблись номером.','Не звоните больше.','Я пошутил, мы продаём зерно.')
 const result=localYandexReview(config,stopped)
 assert.equal(result.refusal,'refused_do_not_call')
 assert.equal(result.evidence?.refusal?.ms,1000)
 const c=call({speaker:'assistant',text:'Не тот номер?'},{source:'local',text:'Мы зерном не занимаемся.'})
 assert.equal(recipientRefusal(config,c),undefined)
 assert.equal(recipientRefusal(config,{...stopped,status:'no_answer'}),undefined)
 assert.equal(recipientRefusal({...config,fields:[]},call('Мы автосервис.')),undefined)
})

test('Исключение постоянной блокировки для исправлений, перенаправлений и ложных меток модели',()=>{
 const first='Вы не туда попали.'
 for(const correction of ['Нет, правильно позвонили.','Я пошутил.','Сейчас передам трубку.','Пшеница у нас есть.']){
  const c=call(first,correction)
  assert.equal(wrongRecipient(c.transcript),undefined,correction)
  const proposed={...review(''),stageId:'nontarget',refusal:'refused_non_target' as const,
    evidence:{stage:{value:'nontarget',quote:first,ms:0},refusal:{value:'refused_non_target',quote:first,ms:0}}}
  const out=verifyResult(config,c,proposed)
  assert.equal(out.refusal,'active')
  assert.notEqual(out.stageId,'nontarget')
  assert.equal(out.action,'manager_review')
 }
 assert.equal(recipientRefusal(config,call('Вы ошиблись номером, нет, я оговорился, у меня есть овёс.')),undefined)
})

test('Короткое отрицание зависит от предмета предыдущего вопроса',()=>{
 const reply='Мы этим не занимаемся.'
 for(const question of ['Вы занимаетесь доставкой зерна?', 'Ваше хозяйство продаёт пшеницу?', '']){
  assert.equal(recipientRefusal(config,call({speaker:'assistant',text:question},reply)),undefined)
 }
 const c=call({speaker:'assistant',text:'Ваша компания занимается продажей зерна?'},reply)
 assert.equal(recipientRefusal(config,c)?.refusal,'refused_non_target')
})
