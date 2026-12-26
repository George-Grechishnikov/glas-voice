import test from 'node:test'
import { copyTestServer } from './isolated-server.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'csv-parse/sync'
import { agro, id, nextContact, validate } from '../server/domain.ts'
import { omniConfigured } from '../../sip-lab/voice/omni.ts'
import pg from 'pg'
import {planCallback} from '../server/follow-up.ts'
import {stageId} from '../src/activity.ts'
import type { Campaign, Config, Contact, State, Result } from '../shared.ts'

const project=resolve(import.meta.dirname,'..')
const host='127.0.0.1'

// Loaded only by the child. Do not copy any telephone adapter or SIP files.
// State normally probes AMI. Reject the probe and let the actual dialer handle
// an offline line. No fabricated responses, credentials or call records.
// The isolated process receives readiness flags only, without private audio,
// paths, keys or the ability to place calls. A machine without the selected
// voice must reject resuming, while still allowing draft and history access.
const ready={omniConfigured:omniConfigured('omni'),evaConfigured:omniConfigured('eva')}
const isolate=String.raw`
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
const offline='export function voiceStatus(){return ${JSON.stringify(ready)}} export async function phoneStatus(){throw Error("SIP disabled")} export async function dial(){throw Error("Dial disabled")}'
registerHooks({resolve(specifier,context,next) {
  if(specifier.endsWith('/telephony.ts')) return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(offline)}
  return next(specifier,context)
}})
if(process.env.REPLAY_UTC)Date.now=()=>Date.parse(process.env.REPLAY_UTC)
const connect=Socket.prototype.connect
Socket.prototype.connect=function(...args) {
  const options=Array.isArray(args[0]) ? args[0][0] : args[0]
  const socket=typeof options==='string'?options:options?.path
  if(socket!==process.env.TEST_SOCKET) throw Error('Only the private PostgreSQL socket is allowed')
  return connect.apply(this,args)
}
globalThis.fetch=async()=>{throw Error('Outbound HTTP disabled')}
`

async function freePort(){
  const probe=createServer()
  await new Promise<void>((ok,fail)=>probe.once('error',fail).listen(0,host,ok))
  const addr=probe.address()
  await new Promise<void>((ok,fail)=>probe.close(e=>e?fail(e):ok()))
  assert.ok(addr && typeof addr==='object' && addr.address===host && addr.port>0)
  return addr.port
}

// Never follow Location or inherit an HTTP proxy. Check the child PID before
// issuing any request, including after a server restart.
function client(port:number,live:()=>void){
  return async function api<T>(path:string,body?:unknown,expected:number | number[]=200):Promise<T>{
    assert.notEqual(port,4343)
    assert.match(path,/^\/api\/(?:state|health|voice-metrics|search|campaigns|campaign-templates|calls\/[\w-]+\/(?:correct|preview)|contacts\/[\w-]+\/(?:plan|note)|campaigns\/[\w-]+\/(?:save|pause|work-plan|versions(?:\/\d+)?))$/)
    live()
    const result=await new Promise<{status?:number,body:string}>((ok,fail)=>{
      const req=request({
        host,port,path,method:body===undefined?'GET':'POST',agent:false,signal:AbortSignal.timeout(6000),
        headers:{'Content-Type':'application/json',Origin:'http://'+host+':'+port}
      },res=>{
        let data=''
        res.setEncoding('utf8')
        res.on('data',chunk=>{data+=chunk})
        res.on('error',fail)
        res.on('end',()=>ok({status:res.statusCode,body:data}))
      })
      req.on('error',fail)
      req.end(body===undefined?undefined:JSON.stringify(body))
    })
    const allowed=Array.isArray(expected)?expected:[expected]
    assert.ok(result.status && allowed.includes(result.status),path+' · HTTP '+result.status+' · ожидали '+allowed.join(' или '))
    return JSON.parse(result.body)
  }
}
type Client=ReturnType<typeof client>

async function readPlan(api: Client, campaign: Campaign) {
  type Plan = {
    schemaVersion: number, campaignId: string, version: number, generatedAt: string,
    items: Record<string, unknown>[]
  }
  const plan = await api<Plan>('/api/campaigns/' + campaign.id + '/work-plan')
  assert.deepEqual(Object.keys(plan).sort(), ['campaignId', 'generatedAt', 'items', 'schemaVersion', 'version'])
  assert.equal(plan.schemaVersion, 1)
  assert.equal(plan.campaignId, campaign.id)
  assert.equal(plan.version, campaign.version)
  assert.equal(new Date(plan.generatedAt).toISOString(), plan.generatedAt)
  assert.ok(Array.isArray(plan.items))
  const allowed = new Set(['id', 'kind', 'owner', 'contactId', 'callId', 'dueAt', 'reason', 'priority'])
  for (const item of plan.items) {
    assert.ok(Object.keys(item).every(key => allowed.has(key)))
    assert.ok(['id', 'kind', 'reason'].every(key => typeof item[key] === 'string' && item[key].length > 0))
    assert.ok(['manager', 'system', 'closed', 'pending'].includes(String(item.owner)))
    assert.ok(Number.isFinite(item.priority))
    if ('dueAt' in item) assert.ok(typeof item.dueAt === 'string' && Number.isFinite(Date.parse(item.dueAt)))
  }
  return plan
}

async function withServer(root:string,env:NodeJS.ProcessEnv,check:(api:Client,port:number)=>Promise<void>){
  const copy=join(root,'platform')
  const runtime=join(copy,'.runtime')
  const pidFile=join(runtime,'server.pid')
  const port=await freePort()
  assert.ok(!existsSync(pidFile))
  const server=spawn(process.execPath,[
    '--permission','--allow-net','--allow-fs-read='+root,
    '--allow-fs-read='+realpathSync(join(project,'node_modules')),'--allow-fs-write='+runtime,
    '--import','data:text/javascript,'+encodeURIComponent(isolate),'server/main.ts'
  ],{
    cwd:copy,env:{...env,PORT:String(port),TEST_SOCKET:join(runtime,'socket','.s.PGSQL.54379')},
    stdio:['ignore','ignore','pipe']
  })
  let log=''
  server.stderr.setEncoding('utf8').on('data',s=>{log=(log+s).slice(-2000)})
  const closed=new Promise<number|null>((resolve,reject)=>{
    server.once('error',reject)
    server.once('close',resolve)
  })
  const live=()=>{
    assert.ok(server.pid && server.exitCode===null && server.signalCode===null,log)
    assert.equal(readFileSync(pidFile,'utf8').trim(),String(server.pid))
  }
  try {
    await Promise.race([
      closed.then(code=>assert.fail('Сервер завершился при запуске ('+code+'). '+log)),
      (async()=>{
        for(let i=0;i<400;i++){
          if(existsSync(pidFile) && readFileSync(pidFile,'utf8').trim()) return
          if(server.exitCode!==null || server.signalCode!==null || !server.pid) return closed
          await delay(25)
        }
        assert.fail('Изолированный сервер не запустился. '+log)
      })()
    ])
    live()
    await check(client(port,live),port)
  } finally {
    if(server.exitCode===null && server.signalCode===null) server.kill('SIGTERM')
    const timer=setTimeout(()=>server.kill('SIGKILL'),6000)
    try {assert.equal(await closed,0,log)}
    finally {clearTimeout(timer)}
  }
}

test('HTTP и PostgreSQL · черновик, конфликт версий, публикация, поиск БНС, пауза и возобновление после перезапуска',async t=>{
  if(process.platform==='win32'||process.getuid?.()===0) return t.skip('Для initdb нужен пользователь Unix без прав root')
  const pathEnv={PATH:process.env.PATH,LC_ALL:'C'}
  for(const name of ['initdb','pg_ctl','psql']){
    if(spawnSync(name,['--version'],{env:pathEnv}).status!==0) return t.skip('Не найден '+name)
  }

  const original=join(project,'examples','stat-gov-kz-2026-12-01-table-1.csv')
  const prepared=join(project,'examples','stat-gov-kz-2026-12-01-table-1-import.csv')
  const raw=readFileSync(original)
  const data=readFileSync(prepared)
  assert.equal(createHash('sha256').update(raw).digest('hex'),'5b467d969ba4c59c9fbd08a5390b929c808b2c5bfe459b67c29a21d4e3e204f0')
  assert.equal(createHash('sha256').update(data).digest('hex'),'65b0b230c29bc20f39b44e1d26776dd084bbf787cc849d515183a11734946545')
  assert.ok(data.subarray(data.indexOf(10)+1).equals(raw))
  const [headers,...rows]=parse(data) as string[][]
  assert.deepEqual(rows,parse(raw))
  const document={id:id(),name:basename(prepared),format:'csv' as const,content:data.toString('utf8')}
  const originalConfig=validate(agro())
  const withKB=validate({...originalConfig,knowledge:[document]})

  const root=realpathSync(mkdtempSync('/tmp/glas-http-'))
  const copy=join(root,'platform'),db=join(root,'cluster'),socket=join(copy,'.runtime','socket')
  const env={...pathEnv,HOME:root,TMPDIR:root}
  const run=(cmd:string,args:string[])=>execFileSync(cmd,args,{cwd:root,env,encoding:'utf8',stdio:'pipe'}).trim()
  const sql=(query:string)=>run('psql',['-X','-w','-h',socket,'-p','54379','-U','grain','-d','postgres','-At','-v','ON_ERROR_STOP=1','-c',query])
  assert.match(root,/^\/(?:private\/)?tmp\/glas-http-[a-zA-Z0-9]+$/)
  try {
    mkdirSync(socket,{recursive:true,mode:0o700})
    mkdirSync(join(copy,'dist'))
    copyTestServer(copy)
    run('initdb',['-D',db,'-U','grain','--auth-local=trust','--auth-host=scram-sha-256','--encoding=UTF8','--no-locale','--no-sync'])
    run('pg_ctl',['-D',db,'-l',join(root,'postgres.log'),'-o',
      '-c listen_addresses= -c unix_socket_permissions=0700 -k '+socket+' -p 54379','-w','start'])
    assert.equal(sql("SELECT current_setting('data_directory'),current_setting('listen_addresses'),inet_server_addr() IS NULL"),db+'||t')

    const onlyCampaign=async(api:Client)=>{
      const state=await api<State>('/api/state')
      assert.equal(state.campaigns.length,1)
      assert.deepEqual(state.calls,[])
      assert.deepEqual(state.contacts,[])
      assert.equal(state.active,null)
      assert.equal(state.phone.online,false)
      return state.campaigns[0]
    }
    const setPaused=async(api:Client,c:Campaign,paused:boolean)=>{
      const next=await api<Campaign>('/api/campaigns/'+c.id+'/pause',{paused,version:c.version})
      assert.equal(next.paused,paused)
      assert.deepEqual(next,{...c,paused})
      assert.deepEqual(await onlyCampaign(api),next)
      return next
    }
    let paused:Campaign,resumed:Campaign
    await withServer(root,env,async api=>{
      const health=await api<{ok:boolean,asr:{pending:number,failed:number},gigaContext:{dialogs:number,examples:number}}>('/api/health')
      assert.ok(health.ok)
      assert.equal(health.asr.pending,0)
      assert.equal(health.asr.failed,0)
      assert.deepEqual(Object.keys(health).sort(),['active','asr','database','gigaContext','ok','uptimeSeconds'])
      assert.equal(health.gigaContext.dialogs,100)
      assert.equal(health.gigaContext.examples,0)
      const latency=await api<{baseline:{calls:number},current:{calls:number,p90Within1500:boolean|null}}>('/api/voice-metrics')
      assert.equal(latency.baseline.calls,0)
      assert.equal(latency.current.calls,0)
      assert.equal(latency.current.p90Within1500,null)
      const c=await onlyCampaign(api)
      const route='/api/campaigns/'+c.id
      await t.test('План работы · версия контракта, пустая кампания, неизвестный и ошибочный ID', async () => {
        const plan = await readPlan(api, c)
        assert.ok(plan.items.every(item => !('contactId' in item) && !('callId' in item)))
        await api('/api/campaigns/' + id() + '/work-plan', undefined, 404)
        await api(route + '_/work-plan', undefined, 400)
        assert.deepEqual(await onlyCampaign(api), c)
      })
      assert.deepEqual(c.config,originalConfig)
      assert.deepEqual(c.draft,c.config)
      assert.equal(c.dirty,false)
      const version=await api<Config>(route+'/versions/'+c.version)
      assert.deepEqual(version,originalConfig)
      // The unedited official sheet has a multi-row header and no unique column names.
      const sheet={...document,name:basename(original),content:raw.toString('utf8')}
      const rejected=await api<{error:string}>(route+'/save',{
        config:{...c.config,knowledge:[sheet]},publish:true,updated:c.updated
      },400)
      assert.match(rejected.error,/CSV/u)
      assert.deepEqual(await onlyCampaign(api),c)
      const draft=await api<Campaign>(route+'/save',{config:withKB,publish:false,updated:c.updated})
      assert.equal(draft.dirty,true)
      assert.notEqual(draft.updated,c.updated)
      assert.equal(draft.version,c.version)
      assert.deepEqual(draft.config,originalConfig)
      assert.deepEqual(draft.draft,withKB)
      assert.deepEqual(await onlyCampaign(api),draft)
      assert.equal((await api<unknown[]>(route+'/versions')).length,1)
      const stale=await api<{error:string}>(route+'/save',{config:c.config,publish:false,updated:c.updated},409)
      assert.ok(stale.error)
      assert.deepEqual(await onlyCampaign(api),draft)
      const published=await api<Campaign>(route+'/save',{config:draft.draft,publish:true,updated:draft.updated})
      assert.equal(published.dirty,false)
      assert.equal(published.version,c.version+1)
      assert.deepEqual(published.config,withKB)
      assert.deepEqual(published.draft,withKB)
      await api(route+'/save',{config:draft.draft,publish:true,updated:draft.updated},409)
      assert.deepEqual(await onlyCampaign(api),published)
      assert.equal(published.paused??false,false)
      await api(route+'/pause',{paused:true,version:c.version},409)
      assert.deepEqual(await onlyCampaign(api),published)
      paused=await setPaused(api,published,true)
    })
    await withServer(root,env,async api=>{
      const c=await onlyCampaign(api)
      assert.deepEqual(c,paused)
      assert.equal(c.paused,true)
      const route='/api/campaigns/'+c.id+'/versions'
      const versions=await api<{number:number}[]>(route)
      assert.deepEqual(versions.map(v=>v.number),[c.version,c.version-1])
      await api('/api/campaigns/'+c.id+'/pause',{paused:false,version:versions[1].number},409)
      assert.deepEqual(await onlyCampaign(api),paused)
      const before=await api<Config>(route+'/'+(c.version-1))
      const after=await api<Config>(route+'/'+c.version)
      assert.deepEqual(before,originalConfig)
      assert.deepEqual(after,withKB)
      let matched=0
      for(const [index,row] of rows.entries()){
        const query=row[0]
        if(!query || rows.filter(r=>r[0]===query).length!==1) continue
        const hits=async(config:Config)=>(await api<{hits:{source:string,text:string}[]}>('/api/search',{query,config})).hits
        assert.deepEqual(await hits(before),[])
        const hit=(await hits(after)).find(h=>h.source===document.name+' · запись '+(index+2))
        assert.ok(hit)
        assert.equal(hit.text,row.map((value,i)=>headers[i]+' = '+value).join(' · '))
        matched++
      }
      assert.equal(matched,13)
      if(ready.omniConfigured)resumed=await setPaused(api,c,false)
      else{
        await api('/api/campaigns/'+c.id+'/pause',{paused:false,version:c.version},409)
        resumed=paused
      }
      t.diagnostic('Один черновик, две версии, отклонена многострочная шапка CSV. После перезапуска сверено уникальных подписей БНС — '+matched)
    })
    await withServer(root,env,async api=>{
      const c=await onlyCampaign(api)
      assert.deepEqual(c,resumed)
      assert.equal(c.paused,!ready.omniConfigured)
      assert.equal((await api<unknown[]>('/api/campaigns/'+c.id+'/versions')).length,2)
    })
    assert.equal(sql('SELECT (SELECT count(*) FROM calls),(SELECT count(*) FROM contacts),(SELECT count(*) FROM requests),(SELECT count(*) FROM voice_tool_operations)'),'0|0|0|0')
    t.diagnostic('Состояние паузы проверено после двух перезапусков HTTP-сервера. Контактов, звонков, запросов на звонок и операций инструментов — 0.')
    await t.test('Создание из опубликованной версии и хранение блоков CRM', async () => {
      await withServer(root,env,async api=>{
        const source=await onlyCampaign(api)
        const presets=await api<{template:string,fields:number}[]>('/api/campaign-templates')
        assert.equal(presets.find(p=>p.template==='agro')?.fields,originalConfig.fields.length)
        const payload={template:'copy',copyFrom:source.id,name:source.config.name+' · копия',includeKnowledge:false}
        await api('/api/campaigns',{...payload,sourceVersion:source.version+1},409)
        await api('/api/campaigns',payload,400)
        await api('/api/campaigns',{...payload,sourceUpdated:source.created+'-stale'},409)
        // The two requests can arrive in either order. The DB transaction must
        // reserve the normalized name exactly once, without copying contacts.
        const create=(name:string)=>api<Campaign|{error:string}>('/api/campaigns',
          {...payload,name,sourceVersion:source.version},[200,409])
        const attempts=await Promise.all([create(payload.name),create(payload.name.toUpperCase())])
        const copy=attempts.find(item=>'id' in item)
        assert.ok(copy)
        assert.equal(attempts.filter(item=>'error' in item).length,1)
        assert.equal(copy.version,0)
        assert.deepEqual(copy.draft.knowledge,[])
        const block={id:id(),title:source.config.name,fields:copy.draft.fields.slice(0,2).map(f=>f.id).reverse()}
        const route='/api/campaigns/'+copy.id
        await api(route+'/save',{updated:copy.updated,publish:false,config:{...copy.draft,name:source.config.name}},409)
        const saved=await api<Campaign>(route+'/save',{updated:copy.updated,publish:false,config:{...copy.draft,crmBlocks:[block]}})
        assert.deepEqual(saved.draft.crmBlocks,[block])
        await api(route+'/save',{updated:saved.updated,publish:true,config:saved.draft})
        assert.deepEqual((await api<Config>(route+'/versions/1')).crmBlocks,[block])
        const state=await api<State>('/api/state')
        assert.equal(state.campaigns.length,2)
        assert.deepEqual(state.campaigns.find(c=>c.id===source.id),source)
        assert.deepEqual([state.contacts.length,state.calls.length,state.active],[0,0,null])
      })
    })
    if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')await t.test('Изолированные HTTP и БД · канбан и очередь на разговоре с точным временем',async()=>{
      const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
      assert.ok(res.ok)
      const input:State=await res.json()
      const call=input.calls.find(c=>c.ended&&c.contactId&&c.gigaSpeechkit&&c.result?.stageId==='offer'&&
        c.result.callbackAt&&Date.parse(c.result.callbackAt)>Date.parse(c.ended))
      const owner=input.contacts.find(p=>p.id===call?.contactId)
      const campaign=input.campaigns.find(c=>c.id===call?.campaignId)
      assert.ok(call?.ended&&call.result?.callbackAt&&campaign&&owner&&call.version===campaign.version)
      // Replay at the actual hang-up time, with no audio, live line, keys
      // or grants. Only this test's private socket may receive write requests.
      const candidate=nextContact(campaign.config,structuredClone(owner),call)
      planCallback(campaign.config,candidate,call,false,Date.parse(call.ended))
      assert.ok(candidate.paused&&candidate.scheduled===call.result.callbackAt&&!candidate.authorizedVersion)
      const client=new pg.Client({host:socket,database:'postgres',port:54379,user:'grain'})
      await client.connect()
      try{
        const check=await client.query("select current_setting('data_directory') as dir")
        assert.equal(check.rows[0].dir,db)
        for(const [name,value] of [['campaigns',campaign],['contacts',candidate],['calls',call]] as const)
          await client.query('insert into '+name+'(id,doc) values($1,$2)',[value.id,value])
        await client.query('insert into versions values ($1,$2,$3,now())',[campaign.id,campaign.version,campaign.config])
      }finally{await client.end()}
      if(process.env.GLAS_TEST_KANBAN_BROWSER==='1')cpSync(join(project,'dist'),join(copy,'dist'),{recursive:true})
      const serverEnv={...env,REPLAY_UTC:call.ended}
      const path='/api/contacts/'+candidate.id+'/plan'
      const form=(p:Contact)=>({previous:p.scheduled,callId:p.lastCallId,version:campaign.version,
        previousStageId:stageId(p),previousStageAt:p.stageUpdatedAt??p.stageOverride?.updatedAt??null})
      await withServer(root,serverEnv,async(api,port)=>{
        if(process.env.GLAS_TEST_KANBAN_BROWSER==='1'){
          const {exerciseSchemaPreview}=await import('./schema-browser.ts')
          const snapshot=async()=>{
            const {campaigns,contacts,calls}=await api<State>('/api/state')
            return JSON.stringify([campaigns,contacts,calls])
          }
          const beforePreview=await snapshot()
          await exerciseSchemaPreview(port,call,campaign)
          assert.ok(await snapshot()===beforePreview,'Предпросмотр не должен сохранять правки или изменять очередь')
          const {exerciseBoard}=await import('./kanban-browser.ts')
          await exerciseBoard(port,candidate,call.ended!,campaign)
        }
        const preview='/api/calls/'+call.id+'/preview'
        const {fields,stages,rules}=campaign.config
        const draft={campaignId:campaign.id,fields,stages,rules}
        const checksum=()=>sql("SELECT md5(string_agg(doc::text,'|' ORDER BY doc::text)) FROM (SELECT doc FROM campaigns UNION ALL SELECT doc FROM calls UNION ALL SELECT doc FROM contacts UNION ALL SELECT doc FROM versions) archive")
        const beforePreview=checksum()
        const plan = await readPlan(api, campaign)
        assert.equal(Date.parse(plan.generatedAt), Date.parse(call.ended!))
        assert.ok(plan.items.some(item => item.contactId === candidate.id))
        assert.ok(plan.items.every(item => (!item.contactId || item.contactId === candidate.id) &&
          (!item.callId || item.callId === call.id)))
        const payload = JSON.stringify(plan)
        const privateValues = [candidate.phone, candidate.company, ...call.transcript.map(line => line.text).filter(text => text.length > 24)]
        assert.ok(privateValues.every(value => !value || !payload.includes(JSON.stringify(value).slice(1, -1))))
        assert.equal(checksum(), beforePreview)
        await api(preview,{...draft,campaignId:call.id},409)
        await api(preview,{...draft,transcript:call.transcript},400)
        await api(preview,{...draft,fields:[]},400)
        const originalRun=await api<{result:Result}>(preview,draft)
        const alternate='field_'+crypto.randomUUID().slice(0,8)
        const newRun=await api<{result:Result}>(preview,{...draft,
          fields:fields.map(f=>f.id==='culture'?{...f,id:alternate,role:'culture'}:f),
          rules:rules.map(r=>r.field==='culture'?{...r,field:alternate}:r)})
        assert.ok(originalRun.result.items.length>0)
        assert.equal(newRun.result.items.length,originalRun.result.items.length)
        for(const row of newRun.result.items){
          const prior=originalRun.result.items.find(other=>other.itemId===row.itemId)
          assert.ok(!('culture' in row.fields)&&prior?.fields.culture?.quote)
          assert.ok(JSON.stringify(row.fields[alternate])===JSON.stringify(prior.fields.culture))
        }
        assert.equal(checksum(),beforePreview)
        assert.equal(sql('SELECT (SELECT count(*) FROM requests),(SELECT count(*) FROM voice_tool_operations)'),'0|0')
        t.diagnostic('Предпросмотр сохранил связи полей с цитатами. Кампании, версии, вызовы, контакты и очередь не изменились.')
        const original=(await api<State>('/api/state')).contacts.find(p=>p.id===candidate.id)!
        const item=call.result!.items.find(row=>row.fields.culture?.value)
        assert.ok(item)
        const correction='/api/calls/'+call.id+'/correct'
        const remove={itemId:item.itemId,field:'culture',fact:{value:null}}
        await api(correction,{...remove,previousFact:null,analysisAt:call.analysisAt??null},409)
        assert.notEqual(call.analysisAt,call.started)
        await api(correction,{...remove,previousFact:item.fields.culture,analysisAt:call.started},409)
        // A tab which never loaded the current plan cannot cancel or
        // authorise it. Even clearing a date is a versioned operation.
        await api(path,{scheduled:null},409)
        await api(path,{scheduled:null,previous:original.scheduled,callId:original.lastCallId},409)
        assert.deepEqual((await api<State>('/api/state')).contacts.find(p=>p.id===candidate.id),original)
        const move={...form(original),stageId:'later',scheduled:call.result!.callbackAt}
        const changed=await api<Contact>(path,move)
        assert.ok(changed.paused&&!changed.authorizedVersion)
        assert.equal(stageId(changed),'later')
        assert.equal(changed.scheduled,call.result!.callbackAt)
        await api(path,{...move,stageId:null},409)
        await api(path,{...form(changed),stageId:'evening',authorizeCallback:true,scheduled:changed.scheduled},409)
        const cleared=await api<Contact>(path,{...form(changed),scheduled:null})
        assert.equal(stageId(cleared),'later')
        assert.ok(!cleared.scheduled&&!cleared.callbackJob&&cleared.paused)
        await api(path,{...form(cleared),stageId:'nontarget',confirmNonTarget:true},422)
        const restored=await api<Contact>(path,{...form(cleared),stageId:'offer'})
        assert.equal(stageId(restored),'offer')
        assert.ok(restored.paused&&!restored.scheduled&&!restored.authorizedVersion)
      })
      await withServer(root,serverEnv,async api=>{
        const state=await api<State>('/api/state')
        const final=state.contacts.find(c=>c.id===owner.id)!
        const note = '/api/contacts/'+final.id+'/note'
        const text = originalConfig.goal
        await api(note,{previous:final.managerNote ?? '',text})
        await api(note,{previous:final.managerNote ?? '',text:''},409)
        const stored = (await api<State>('/api/state')).contacts.find(c=>c.id===final.id)
        assert.deepEqual(stored,{...final,managerNote:text})
        const plan = await readPlan(api, campaign)
        assert.ok(!JSON.stringify(plan).includes(JSON.stringify(text).slice(1, -1)))
        await api(note,{previous:text,text:final.managerNote ?? ''})
        assert.deepEqual((await api<State>('/api/state')).contacts.find(c=>c.id===final.id),final)
        assert.equal(stageId(final),'offer')
        assert.ok(!final.scheduled&&final.paused&&!final.authorizedVersion)
        assert.deepEqual(state.calls.find(c=>c.id===call.id)?.result,call.result)
        assert.deepEqual(state.calls.find(c=>c.id===call.id)?.transcript,call.transcript)
        // The current editor can save a cited value. Only a successful
        // correction creates a revision, even after the rejected writes.
        const item=call.result!.items.find(row=>row.fields.culture?.value)
        assert.ok(item)
        const original=item.fields.culture
        const update={itemId:item.itemId,field:'culture',previousFact:original,analysisAt:call.analysisAt??null,
          fact:{value:original.value,ms:original.ms,quote:original.quote}}
        const before=Number(sql('select count(*) from revisions'))
        assert.deepEqual(await api('/api/calls/'+call.id+'/correct',update),{ok:true})
        const edited=(await api<State>('/api/state')).calls.find(c=>c.id===call.id)
        assert.equal(edited?.edited,true)
        assert.equal(edited?.result?.items.find(i=>i.itemId===item.itemId)?.fields.culture.value,original.value)
        assert.equal(Number(sql('select count(*) from revisions')),before+1)
        assert.equal(sql('select count(*) from requests'),'0')
      })
    })
  } finally {
    if(existsSync(join(db,'postmaster.pid'))) run('pg_ctl',['-D',db,'-m','fast','-w','stop'])
    rmSync(root,{recursive:true,force:true})
  }
  assert.equal(existsSync(root),false)
})
