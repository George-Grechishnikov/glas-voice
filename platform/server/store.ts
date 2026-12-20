import pg from 'pg'
import {resolve} from 'node:path'
import {mkdirSync,existsSync} from 'node:fs'
import {agro,campaign,ensure,now,review} from './domain.ts'
import {recipientRefusal,withConversationDecline} from './analysis.ts'
import {history} from './history.ts'
import type {Campaign,Config,Call,Contact} from '../shared.ts'
export const base=resolve(import.meta.dirname,'..')
export const runtime=resolve(base,'.runtime')
export const recordings=resolve(runtime,'audio')
mkdirSync(recordings,{recursive:true,mode:0o700})
export const pool=new pg.Pool({host:resolve(runtime,'socket'),database:'postgres',port:54379,user:'grain',max:8,connectionTimeoutMillis:4000})
type Client=pg.Pool|pg.PoolClient
type Rows={campaigns:Campaign,contacts:Contact,calls:Call}
// Older campaign documents have no pause field. Read them without rewriting
// the saved configuration, its revision timestamp, or any contact permissions.
function document<K extends keyof Rows>(k:K,row:{doc:Rows[K]}):Rows[K]{
 return k==='campaigns'?{paused:false,...row.doc}:row.doc
}
export async function write<T>(fn:(q:pg.PoolClient)=>Promise<T>){
 const q=await pool.connect()
 let discard=false
 try{
  await q.query('BEGIN')
  await q.query('select pg_advisory_xact_lock(783004)')
  const result=await fn(q)
  await q.query('COMMIT')
  return result
 }catch(error){
  // A broken connection must not mask the original failure or be reused.
  try{await q.query('ROLLBACK')}catch{discard=true}
  throw error
 }finally{q.release(discard)}
}
export async function all<K extends keyof Rows>(k:K,q:Client=pool):Promise<Rows[K][]>{
 return (await q.query('select doc from '+k+' order by created desc')).rows.map(r=>document(k,r))
}
export async function one<K extends keyof Rows>(k:K,key:string,q:Client=pool):Promise<Rows[K]>{
 const r=(await q.query('select doc from '+k+' where id=$1',[key])).rows[0]
 ensure(r,'Запись не найдена',404)
 return document(k,r)
}
// A single statement reads one committed snapshot. Three independent pool
// reads can pair a newly scheduled contact with an older call or campaign.
type StateRow = {[K in keyof Rows]: {kind:K,doc:Rows[K]}}[keyof Rows]
export async function readState(){
 const {rows}=await pool.query<StateRow>(`
   SELECT 'campaigns' AS kind, doc, created, id FROM campaigns
   UNION ALL SELECT 'contacts', doc, created, id FROM contacts
   UNION ALL SELECT 'calls', doc, created, id FROM calls
   ORDER BY created DESC, id`)
 const result:{[K in keyof Rows]:Rows[K][]}={campaigns:[],contacts:[],calls:[]}
 for(const row of rows){
  switch(row.kind){
   case 'campaigns':result.campaigns.push(document('campaigns',row));break
   case 'contacts':result.contacts.push(row.doc);break
   case 'calls':result.calls.push(row.doc);break
  }
 }
 return result
}

export async function campaignContact(campaignId:string,phone:string,q:pg.PoolClient):Promise<Contact|undefined>{
 const {rows}=await q.query<{doc:Contact}>(
  "SELECT doc FROM contacts WHERE doc->>'campaignId'=$1 AND doc->>'phone'=$2",[campaignId,phone])
 return rows[0]?.doc
}
// Keep both sources authoritative. An import or a later contact card
// cannot hide a ban already recorded in a different campaign.
const refusalPath="doc->'result'->>'refusal'"
const blocked="in ('refused_do_not_call','refused_non_target')"
export async function blockedNumber(phone:string,q:Client=pool):Promise<boolean>{
 const found=await q.query(
   `select 1 from contacts where doc->>'phone'=$1 and ${refusalPath} ${blocked}
    union all select 1 from calls where doc->>'phone'=$1 and ${refusalPath} ${blocked} limit 1`,[phone])
 return found.rows.length>0
}
export async function pauseNumber(phone:string,q:pg.PoolClient){
 await q.query("update contacts set doc=(doc-'authorizedVersion'-'callbackJob'-'retryJob') || jsonb_build_object('paused',true,'scheduled',null,'nextAction','manager_review') where doc->>'phone'=$1",[phone])
}

export async function put<K extends keyof Rows>(name:K,row:Rows[K],q:Client=pool){
 // Reject a lost ban even if a future editor bypasses the route guard.
 // A direct opt-out can supersede a wrong-business classification.
 const guard=name==='campaigns'?'':` where
   coalesce(${name}.${refusalPath} ${blocked},false)=false or
   (${name}.doc->>'phone'=excluded.doc->>'phone' and
    (excluded.${refusalPath}=${name}.${refusalPath} or excluded.${refusalPath}='refused_do_not_call'))`
 const saved=await q.query('insert into '+name+'(id,doc) values($1,$2) on conflict(id) do update set doc=excluded.doc'+guard,[row.id,row])
 ensure(saved.rowCount,'Номер находится в стоп-листе. Правка не может снять запрет.',409)
}
export async function version(c:Campaign,q:Client){
 await q.query('insert into versions values ($1,$2,$3,now())',[c.id,c.version,c.config])
}
export async function snapshot(id:string,v:number,q:Client=pool):Promise<Config>{
 const r=await q.query('select doc from versions where campaign=$1 and number=$2',[id,v])
 ensure(r.rowCount,'Версия не найдена',404)
 return r.rows[0].doc
}
export async function initialize(){
 const client=await pool.connect()
 try{
  const {rows}=await client.query('select pg_try_advisory_lock(782101) as ok')
  if(!rows[0].ok)throw Error('Сервер уже запущен')
  client.on('error',()=>process.exit(1))
  await prepareDatabase(client)
  // A session lock survives release() to an idle pool. Close its owner
  // on both normal shutdown and failure so a restart can acquire it.
  return ()=>client.release(true)
 }catch(error){
  client.release(true)
  throw error
 }
}

async function prepareDatabase(client:pg.PoolClient){
 for(const table of ['campaigns','contacts','calls'])
  await client.query('create table if not exists '+table+'(id text primary key,doc jsonb not null,created timestamptz not null default clock_timestamp())')
 await client.query(`create table if not exists versions(campaign text,number int,doc jsonb not null,published timestamptz,primary key(campaign,number));
 create table if not exists revisions(call_id text,doc jsonb not null,changed timestamptz default clock_timestamp());
 create table if not exists local_training(campaign text,version int,doc jsonb not null,primary key(campaign,version));
 create unique index if not exists unique_contact on contacts((doc->>'campaignId'),(doc->>'phone'));
 create index if not exists call_campaign on calls((doc->>'campaignId'));
 create index if not exists contact_phone on contacts((doc->>'phone'));
 create index if not exists call_phone on calls((doc->>'phone'));
 create index if not exists last_conversation on calls((doc->>'contactId'),created DESC)
   where doc->>'status'='answered' and doc->>'ended' is not null;
 create index if not exists pending_contacts on contacts((doc->>'phone'),(doc->>'scheduled'))
   where doc->>'paused'='false' and doc->>'scheduled' is not null;
 create table if not exists requests(key text primary key,call_id text not null);`)
 await write(async q=>{
  if(!(await q.query('SELECT 1 FROM campaigns LIMIT 1')).rowCount){
   const c=campaign(agro())
   c.paused=false
   await put('campaigns',c,q);await version(c,q)
   for(const call of history(c.id))await put('calls',call,q)
  }
  const interrupted=await q.query<{doc:Call}>("SELECT doc FROM calls WHERE doc->>'ended' IS NULL")
  for(const {doc:a} of interrupted.rows){
   a.ended=a.analysisProgress?.startedAt??now()
   delete a.analysisProgress
   if(a.status!=='answered')a.status='failed'
   a.recording=existsSync(resolve(recordings,a.id+'.wav'))
   a.metrics.sessionInterrupted=true
   a.transcriptState={...a.transcriptState,complete:false,gaps:a.transcriptState?.gaps??[]}
   a.transcript.sort((l,r)=>l.ms-r.ms)
   a.error='Сервер был остановлен. Нужна ручная проверка.'
   // Use only the interrupted call's published schema and actual words.
   const refusal=recipientRefusal(a.schema??{fields:[],stages:[]},a)
   a.result=refusal??withConversationDecline(a,review(a.error))
   await put('calls',a,q)
   if(a.contactId){
    const c=await one('contacts',a.contactId,q)
    if(c.lastCallId===a.id){
     delete c.authorizedVersion;delete c.callbackJob;delete c.retryJob
     const result=c.result?.refusal==='refused_do_not_call'?c.result:refusal??
       (c.result?.refusal==='refused_non_target'?c.result:a.result.conversationDeclined?a.result:c.result??a.result)
     await put('contacts',{...c,status:a.status,result,nextAction:'manager_review',paused:true,scheduled:null},q)
    }
   }
   if(refusal)await pauseNumber(a.phone,q)
  }
 })
}
