import pg from 'pg'
import {resolve} from 'node:path'
import {mkdirSync,existsSync} from 'node:fs'
import {agro,campaign,ensure,now,review} from './domain.ts'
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
 try{
  await q.query('BEGIN')
  await q.query('select pg_advisory_xact_lock(783004)')
  const result=await fn(q)
  await q.query('COMMIT')
  return result
 }catch(e){await q.query('ROLLBACK');throw e}finally{q.release()}
}
export async function all<K extends keyof Rows>(k:K,q:Client=pool):Promise<Rows[K][]>{
 return (await q.query('select doc from '+k+' order by created desc')).rows.map(r=>document(k,r))
}
export async function one<K extends keyof Rows>(k:K,key:string,q:Client=pool):Promise<Rows[K]>{
 const r=(await q.query('select doc from '+k+' where id=$1',[key])).rows[0]
 ensure(r,'Запись не найдена',404)
 return document(k,r)
}
export async function put<K extends keyof Rows>(name:K,row:Rows[K],q:Client=pool){
 await q.query('insert into '+name+'(id,doc) values($1,$2) on conflict(id) do update set doc=excluded.doc',[row.id,row])
}
export async function version(c:Campaign,q:Client){
 await q.query('insert into versions values ($1,$2,$3,now())',[c.id,c.version,c.config])
}
export async function snapshot(id:string,v:number):Promise<Config>{
 const r=await pool.query('select doc from versions where campaign=$1 and number=$2',[id,v])
 ensure(r.rowCount,'Версия не найдена',404)
 return r.rows[0].doc
}
export async function initialize(){
 const client=await pool.connect()
 if(!(await client.query('select pg_try_advisory_lock(782101) as ok')).rows[0].ok)throw Error('Сервер уже запущен')
 client.on('error',()=>process.exit(1))
 for(const table of ['campaigns','contacts','calls'])
  await client.query('create table if not exists '+table+'(id text primary key,doc jsonb not null,created timestamptz not null default clock_timestamp())')
 await client.query(`create table if not exists versions(campaign text,number int,doc jsonb not null,published timestamptz,primary key(campaign,number));
 create table if not exists revisions(call_id text,doc jsonb not null,changed timestamptz default clock_timestamp());
 create unique index if not exists unique_contact on contacts((doc->>'campaignId'),(doc->>'phone'));
 create index if not exists call_campaign on calls((doc->>'campaignId'));
 create table if not exists requests(key text primary key,call_id text not null);`)
 await write(async q=>{
  if(!(await all('campaigns',q)).length){
   const c=campaign(agro())
   c.paused=false
   await put('campaigns',c,q);await version(c,q)
   for(const call of history(c.id))await put('calls',call,q)
  }
  for(const a of await all('calls',q))if(!a.ended){
   a.ended=now()
   if(a.status!=='answered')a.status='failed'
   a.recording=existsSync(resolve(recordings,a.id+'.wav'))
   a.metrics.sessionInterrupted=true
   a.transcriptState={...a.transcriptState,complete:false,gaps:a.transcriptState?.gaps??[]}
   a.transcript.sort((l,r)=>l.ms-r.ms)
   a.error='Сервер был остановлен. Нужна ручная проверка.'
   a.result=review(a.error)
   await put('calls',a,q)
   if(a.contactId){
    const c=await one('contacts',a.contactId,q)
    if(c.lastCallId===a.id){
     delete c.authorizedVersion
     await put('contacts',{...c,status:a.status,result:c.result??a.result,nextAction:'manager_review',paused:true,scheduled:null},q)
    }
   }
  }
 })
 return ()=>client.release()
}
