import {createHash} from 'node:crypto'
import type {PoolClient} from 'pg'
import {z} from 'zod'
import {isCampaignVoice,type Call} from '../shared.ts'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {ensure,id} from './domain.ts'
import {describe} from './conversation-patterns.ts'
import {baseProfile,livePlan,possibleSubjects} from './live-conversation.ts'
import {adapt,adaptedFor,validateAdapter,type Adapter,type Sample} from './adapt.ts'
import {pool} from './store.ts'

const names={
 respond:'Ответить по сути и дать собеседнику слово',check:'Переспросить об одном условии',ask:'Задать короткий вопрос по ситуации',
 offer:'Узнать, что продают',place:'Уточнить место отгрузки',volume:'Спросить об объёме',
 quality:'Уточнить качество',price:'Спросить цену с места',tax:'Уточнить НДС'
}
const choices=Object.entries(names).map(([id,title])=>({id,title}))
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const revision=z.string().length(64)
// A human writes both sides. Basic leak checks supplement the explicit
// review and do not claim to detect names or spoken telephone numbers.
const editedText=z.string().trim().min(2).max(480).refine(t=>
 !/(?:@|https?:|www\.|(?:\d[ ().-]*){7}|\[SEP\]|<\/?s>|[\r\n])/iu.test(t))
const wording=z.strictObject({context:editedText,answer:editedText,reviewed:z.literal(true)})
export type Wording=z.infer<typeof wording>&{group:string,index:number}
export const changeSchema=z.discriminatedUnion('action',[
 z.strictObject({action:z.literal('label'),revision,index:z.number().int().nonnegative(),label:z.enum(namesToKeys()).nullable()}),
 z.strictObject({action:z.literal('wording'),revision,index:z.number().int().nonnegative(),example:wording.nullable()}),
 z.strictObject({action:z.literal('train'),revision}),z.strictObject({action:z.literal('undo'),revision})
])
function namesToKeys(){return Object.keys(names) as (keyof typeof names)[]}
type Change=z.infer<typeof changeSchema>
type Approved=Sample&{index:number}
type Version={number:number,adapter:Adapter,score:ReturnType<typeof validateAdapter>,digest:string}
export type LessonBook={revision:string,rows:Approved[],wordings?:Wording[],serial:number,active?:Version,previous?:Version|null}
export function emptyBook():LessonBook{return {revision:'',rows:[],serial:0}}
export const eligible=(c:Call)=>c.source==='platform'&&c.status==='answered'&&!!c.ended&&c.recording&&
 isCampaignVoice(c.profile)&&(c.giga&&!c.gigaSpeechkit?String(c.metrics.inputTranscription).includes('GigaAM'):String(c.metrics.inputTranscription).includes('SpeechKit'))

// Replay only what was already said. The assistant answer is shown to the
// reviewer, but is never a feature or a target. Do not offer partial turns.
export function reviewTurns(c:Call){
 const turns=[]
 if(!isCampaignVoice(c.profile))return []
 const intro=new IntroState(),q=new QuestionHistory()
 const t=c.transcript
 let prior=''
 for(const [index,l] of t.entries()){
  if(l.speaker==='assistant'){
   intro.confirm(l.text)
   q.confirm(l.text,t[index-1]?.speaker==='assistant')
   continue
  }
  const reply=t[index+1],previous=prior
  prior=l.text
  if(!intro.disclosed||reply?.speaker!=='assistant'||t[index-1]?.speaker!=='assistant'||
    l.source==='local'||reply.source==='local'||!l.text.trim()||!reply.text.trim())continue
  if(c.transcriptState?.gaps.some(g=>!g.reviewed&&g.ms<reply.ms&&g.endMs>l.ms))continue
  const prefix=t.slice(0,index+1)
  const {move}=livePlan(prefix,l.text,q.lastHeard,previous,c.schema?.timezone??'Europe/Moscow',baseProfile,undefined,c.profile)
  if(!['continue','listen','resume','confirmed'].includes(move))continue
  const ctx=describe(prefix,l.text,q.lastHeard)
  if(ctx.features.length<2)continue
  const allowed=['respond','check','ask',...possibleSubjects(ctx,move)]
  turns.push({index,ms:l.ms,user:l.text,assistant:reply.text,allowed,move,features:ctx.features})
 }
 return turns
}

function status(book:LessonBook,c:Call){
 const group=digest(c.id)
 const turns=reviewTurns(c).map(({features,move,...t})=>{
  const example=book.wordings?.find(r=>r.group===group&&r.index===t.index)
  return {...t,label:book.rows.find(r=>r.group===group&&r.index===t.index)?.label,
   ...(example?{example:{context:example.context,answer:example.answer}}:{})}
 })
 const count=book.rows.length,calls=new Set(book.rows.map(s=>s.group)).size
 const changed=book.active?.digest!==digest(book.rows)
 const reason=[
  !turns.length?'Здесь нет подходящих пар. Пропущены вступление, обязательные уточнения, отказы и фрагменты с пробелами в расшифровке.':'',
  calls<2?'Для проверки на другом разговоре нужна разметка хотя бы двух звонков этой версии кампании.':'',
  book.active&&changed?'Новая разметка пока не применена.':''
 ].filter(Boolean).join(' ')
 return {available:true,revision:digest([book.revision,c.id,c.transcript,c.transcriptState?.gaps]),choices,turns,
  count,calls,canTrain:calls>=2&&changed,canUndo:book.previous!==undefined,version:book.active?.number??0,
  activeCount:book.active?.score.items??0,score:book.active?.score,examples:book.wordings?.length??0,reason}
}

export function review(book:LessonBook,c:Call,change?:Change){
 ensure(eligible(c),'Нужен завершённый звонок с OmniVoice и распознаванием SpeechKit или GigaAM.')
 const view=status(book,c)
 if(!change)return view
 ensure(change.revision===view.revision,'Разметка или текст изменились. Обновите данные.',409)
 if(change.action==='wording'){
  const t=view.turns.find(t=>t.index===change.index)
  ensure(t,'Реплика недоступна для обучения.')
  const group=digest(c.id)
  const rest=(book.wordings??[]).filter(w=>w.group!==group||w.index!==t.index)
  if(change.example){
   ensure(change.example.answer!==t.assistant,'Напишите свою редакцию ответа помощника.')
   rest.push({group,index:t.index,...change.example})
  }
  book.wordings=rest
 }else if(change.action==='label'){
  const t=reviewTurns(c).find(t=>t.index===change.index)
  ensure(t&&(!change.label||t.allowed.includes(change.label)),'Для этой реплики действие недоступно.')
  const group=digest(c.id)
  const index=book.rows.findIndex(r=>r.group===group&&r.index===t.index)
  if(index>=0){
   ensure(book.rows[index].label!==change.label,'Эта оценка уже сохранена.',409)
   book.rows.splice(index,1)
   // Revoking or replacing a label must also remove its influence.
   delete book.active
   delete book.previous
  }
  if(change.label)book.rows.push({group,index:t.index,features:t.features,move:t.move,label:change.label})
 }else if(change.action==='train'){
  ensure(view.canTrain,view.reason||'Модель уже обучена на этих оценках.',409)
  const score=validateAdapter(baseProfile,book.rows)
  ensure(score.after>=score.before,'На отложенных звонках новая модель уступила базовой. Оставлена текущая версия.',409)
  const adapter=adapt(baseProfile,book.rows)
  book.previous=book.active??null
  book.active={number:++book.serial,adapter,score,digest:digest(book.rows)}
 }else{
  ensure(view.canUndo,'Нет предыдущей версии.',409)
  book.active=book.previous??undefined
  delete book.previous
 }
 book.revision=id()
 return status(book,c)
}

type Scope=Pick<Call,'campaignId'|'version'>
export async function readBook(c:Scope,q:PoolClient|typeof pool=pool):Promise<LessonBook>{
 const result=await q.query('select doc from local_training where campaign=$1 and version=$2',[c.campaignId,c.version])
 return result.rows[0]?.doc??emptyBook()
}
export async function saveBook(c:Scope,q:PoolClient,book:LessonBook){
 await q.query('insert into local_training(campaign,version,doc) values($1,$2,$3) on conflict(campaign,version) do update set doc=excluded.doc',[c.campaignId,c.version,book])
}
export async function forgetChangedTranscript(c:Call,q:PoolClient){
 const book=await readBook(c,q)
 const group=digest(c.id)
 const wordings=(book.wordings??[]).filter(r=>r.group!==group)
 const changed=book.rows.some(r=>r.group===group)
 if(!changed&&wordings.length===(book.wordings?.length??0))return
 await saveBook(c,q,{...(changed?emptyBook():book),serial:book.serial,revision:id(),wordings,rows:book.rows.filter(r=>r.group!==group)})
}
export async function activeLesson(c:Call){
 if(!c.yandexOnly&&!c.giga)return
 const result=await pool.query("select doc->'active' as active from local_training where campaign=$1 and version=$2",[c.campaignId,c.version])
 const active:Version|undefined=result.rows[0]?.active
 if(!active)return
 const select=adaptedFor(baseProfile,active.adapter)
 let matches=0
 return {version:active.number,get matches(){return matches},
  choose(features:string[],move:string){
   const profile=select(features,move)
   if(profile)matches++
   return profile
  }}
}
