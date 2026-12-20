import test from 'node:test'
import { copyTestServer } from './isolated-server.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'csv-parse/sync'
import type {State,Call,Contact,Item} from '../shared.ts'
import { agro, id, now, validate, nextContact } from '../server/domain.ts'
import { searchKB, validateKB } from '../server/tools-kb.ts'

type Store = typeof import('../server/store.ts')
const project = resolve(import.meta.dirname, '..')
const files = join(project, 'examples')
const original = join(files,'stat-gov-kz-2026-12-01-table-1.csv')
const prepared = join(files,'stat-gov-kz-2026-12-01-table-1-import.csv')

// store.ts binds its Pool to a socket relative to import.meta.dirname. A private
// copy of just these sources gives it a new runtime and an empty history root.
// Never import the actual application store, HTTP server or telephone adapters.
test('PostgreSQL · черновик, две версии агропрофиля и поиск по выгрузке БНС после открытия нового пула', async t => {
  if (!existsSync(original) || !existsSync(prepared)) return t.skip('Нет исходных CSV БНС')
  if (process.platform==='win32' || process.getuid?.()===0) return t.skip('Нужны Unix и запуск initdb без root')
  const env = { PATH: process.env.PATH, LC_ALL: 'C' }
  for (const command of ['initdb','pg_ctl']) {
    if (spawnSync(command,['--version'],{env}).status!==0) return t.skip('Не найден '+command)
  }

  const raw=readFileSync(original)
  const data=readFileSync(prepared)
  assert.equal(createHash('sha256').update(raw).digest('hex'),'5b467d969ba4c59c9fbd08a5390b929c808b2c5bfe459b67c29a21d4e3e204f0')
  assert.equal(createHash('sha256').update(data).digest('hex'),'65b0b230c29bc20f39b44e1d26776dd084bbf787cc849d515183a11734946545')
  assert.ok(data.subarray(data.indexOf(10)+1).equals(raw))
  const content=new TextDecoder('utf-8',{fatal:true}).decode(data)
  const [header,...rows]=parse(content) as string[][]
  assert.deepEqual(rows,parse(raw))
  const doc={id:id(),name:basename(prepared),format:'csv' as const,content}

  const root=realpathSync(mkdtempSync('/tmp/grain-pg-'))
  const copy=join(root,'app')
  const db=join(root,'cluster')
  const socket=join(copy,'.runtime','socket')
  const run=(cmd:string,args:string[])=>execFileSync(cmd,args,{cwd:root,env:{...env,HOME:root},stdio:'pipe'})
  let started=false
  try {
    assert.match(root,/^\/(?:private\/)?tmp\/grain-pg-[a-zA-Z0-9]+$/)
    mkdirSync(socket,{recursive:true,mode:0o700})
    copyTestServer(copy)
    run('initdb',['-D',db,'-U','grain','--auth-local=trust','--auth-host=scram-sha-256','--encoding=UTF8','--no-locale','--no-sync'])
    // The port only names a socket in this 0700 directory. No TCP listener.
    run('pg_ctl',['-D',db,'-l',join(root,'postgres.log'),'-o',
      '-c listen_addresses= -c unix_socket_permissions=0700 -k '+socket+' -p 54379','-w','start'])
    started=true
    const load=async (phase:string, check:(s:Store)=>Promise<void>)=>{
      const uri=pathToFileURL(join(copy,'server','store.ts'))
      uri.searchParams.set('phase',phase)
      const store:Store=await import(uri.href)
      const pool=store.pool
      let unlock:(()=>void)|undefined
      try {
        assert.equal(store.base,copy)
        assert.equal(pool.options.host,socket)
        assert.equal(pool.options.port,54379)
        assert.equal(pool.options.connectionString,undefined)
        const info=await pool.query('SELECT current_setting($1) AS dir, current_setting($2) AS listen, inet_server_addr() AS ip',
          ['data_directory','listen_addresses'])
        assert.deepEqual(info.rows,[{dir:db,listen:'',ip:null}])
        unlock=await store.initialize()
        await check(store)
      } finally {
        unlock?.()
        await pool.end()
      }
    }
    const originalConfig=validate(agro())
    const published=validate({...originalConfig,knowledge:[doc]})
    validateKB(published)
    let campaignId=''
    let firstVersion=0
    await load('save',async store=>{
      // The advisory lock is held for the server lifetime. A rejected
      // second start must return its client, or the pool eventually stalls.
      const checkedOut=()=>store.pool.totalCount-store.pool.idleCount
      const before=checkedOut()
      await assert.rejects(store.initialize(),/уже запущен/u)
      assert.equal(checkedOut(),before)
      const all=await store.all('campaigns')
      assert.equal(all.length,1)
      const [c]=all
      campaignId=c.id
      firstVersion=c.version
      assert.deepEqual(c.config,originalConfig)
      assert.deepEqual(await store.snapshot(c.id,c.version),originalConfig)
      assert.equal((await store.all('calls')).length,0)
      assert.equal((await store.all('contacts')).length,0)
      await store.write(async q=>{
        const current=await store.one('campaigns',campaignId,q)
        current.draft=validate(published,false)
        current.updated=now()
        current.dirty=true
        await store.put('campaigns',current,q)
      })
      const draft=await store.one('campaigns',campaignId)
      assert.equal(draft.dirty,true)
      assert.equal(draft.version,firstVersion)
      assert.deepEqual(draft.config,originalConfig)
      assert.deepEqual(draft.draft,published)
      assert.equal((await store.pool.query('SELECT number FROM versions')).rowCount,1)
      await store.write(async q=>{
        const current=await store.one('campaigns',campaignId,q)
        current.config=validate(current.draft)
        validateKB(current.config)
        current.dirty=false
        current.version++
        current.updated=now()
        await store.version(current,q)
        // A new version is visible inside the publishing transaction only.
        // Reading via the pool here would wait for a second connection.
        assert.deepEqual(await store.snapshot(current.id,current.version,q),current.config)
        await store.put('campaigns',current,q)
      })
    })
    await load('reopen',async store=>{
      const c=await store.one('campaigns',campaignId)
      assert.equal(c.dirty,false)
      assert.equal(c.version,firstVersion+1)
      assert.deepEqual(c.config,published)
      assert.deepEqual(c.draft,published)
      const prev=await store.snapshot(campaignId,firstVersion)
      const next=await store.snapshot(campaignId,c.version)
      assert.deepEqual(prev,originalConfig)
      assert.deepEqual(next,published)
      const versions=await store.pool.query('SELECT number FROM versions WHERE campaign=$1 ORDER BY number',[campaignId])
      assert.deepEqual(versions.rows.map(r=>r.number),[firstVersion,c.version])
      let matched=0
      for (const [index,row] of rows.entries()) {
        const label=row[0]
        if (!label || rows.filter(r=>r[0]===label).length!==1) continue
        assert.equal(searchKB(prev,label).length,0)
        const hit=searchKB(next,label).find(h=>h.source===doc.name+' · запись '+(index+2))
        assert.ok(hit)
        assert.equal(hit.text,row.map((s,i)=>header[i]+' = '+s).join(' · '))
        matched++
      }
      assert.ok(matched>0)
      t.diagnostic('Версии '+firstVersion+' и '+c.version+', исходных ячеек '+rows.length*header.length+', сверено уникальных подписей '+matched)
    })
    if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')await t.test('Изолированная БД · автоматический разбор исходной записи и повторное чтение звонка и карточки',async()=>{
      const state:State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})).json()
      const original=state.calls.find(c=>c.gigaSpeechkit&&c.ended&&c.status==='answered'&&
        c.transcript.every(l=>!l.source)&&c.transcript.some(l=>l.speaker==='user'&&/лям/iu.test(l.text))&&
        c.transcript.some(l=>l.speaker==='assistant'&&/миллион.+тысяч.+ндс/iu.test(l.text)))
      const contact=state.contacts.find(x=>x.id===original?.contactId)
      const config=state.campaigns.find(x=>x.id===original?.campaignId)?.config
      assert.ok(original?.schema&&contact&&config)
      const before=JSON.stringify(original)
      const cfg={...config,fields:original.schema.fields,stages:original.schema.stages,
        phone:{...config.phone,timezone:original.schema.timezone}}
      const {reviewAfterCall}:typeof import('../server/local-review.ts')=await import(pathToFileURL(join(copy,'server','local-review.ts')).href)
      const call:Call={...original,analysis:undefined,result:null}
      const draft=reviewAfterCall(cfg,call)
      assert.equal(draft.analysis.status,'completed')
      Object.assign(call,draft)
      const live:Contact=nextContact(cfg,contact,call)
      const [first,...rest]=draft.result.items
      assert.equal(first.amount?.rubles,1_200_000)
      assert.equal(first.amount?.basis,'unclear')
      assert.equal(first.fields.price.value,null)
      const amount=first.amount!
      assert.ok(amount.ms<amount.readbackMs!&&amount.readbackMs!<amount.confirmedMs!)
      for(const field of ['volume','protein','pickup_point','vat']){
        const fact=first.fields[field]
        assert.ok(fact.readbackMs!>fact.ms!&&fact.confirmedMs==null)
        assert.ok(fact.related?.every(p=>call.transcript.some(l=>l.ms===p.ms&&l.text.includes(p.quote))))
      }
      assert.equal(draft.analysis.mentions.filter(m=>m.field==='protein').length,1)
      assert.ok(!draft.analysis.mentions.some(m=>m.field==='protein'&&/лям/iu.test(m.quote)))
      assert.ok(first.fields.volume.value&&first.fields.protein.value&&first.fields.pickup_point.value&&first.fields.vat.value)
      assert.ok(rest.length&&rest.every(i=>!i.amount&&!i.fields.volume.value&&!i.fields.protein.value))
      assert.ok(live.paused&&!live.scheduled)
      await load('call-write',async store=>{
        await store.write(async q=>{
          await store.put('calls',call,q)
          await store.put('contacts',live,q)
        })
      })
      await load('call-read',async store=>{
        const stored=await store.one('calls',call.id),person=await store.one('contacts',contact.id)
        assert.deepEqual(stored.result,draft.result)
        assert.deepEqual(stored.analysis,draft.analysis)
        assert.deepEqual(stored.transcript,original.transcript)
        assert.deepEqual(person.result,stored.result)
        assert.ok(person.paused&&!person.scheduled)
      })
      // Execute the actual completion transaction against a disposable
      // socket. No telephony implementation is present in the copied tree.
      const owner=state.campaigns.find(c=>c.id===call.campaignId)!
      const keys=new Map(cfg.fields.map(field=>[field.id,'field_'+id().slice(0,8)]))
      const renamed=validate({...cfg,
        fields:cfg.fields.map(f=>({...f,id:keys.get(f.id)!})),
        rules:cfg.rules.map(r=>({...r,field:keys.get(r.field)!}))})
      const projected:Call={...call,result:null,analysis:undefined,
        schema:{...original.schema,fields:renamed.fields}}
      const next=reviewAfterCall(renamed,projected)
      assert.ok(projected.giga&&next.analysis.status==='completed'&&next.result.action==='manager_review')
      Object.assign(projected,next)
      const isolated:Store=await import(pathToFileURL(join(copy,'server','store.ts')).href)
      assert.equal(isolated.pool.options.host,socket)
      assert.equal(isolated.base,copy)
      try{
        const {completeCall}:typeof import('../server/call-completion.ts')=await import(
          pathToFileURL(join(copy,'server','call-completion.ts')).href)
        await isolated.write(async q=>{
          await isolated.put('campaigns',{...owner,config:renamed,draft:renamed,paused:true},q)
        })
        await completeCall(projected,renamed,live,new AbortController().signal)
      }finally{await isolated.pool.end()}
      await load('read-renamed',async store=>{
        const stored=await store.one('calls',call.id),person=await store.one('contacts',contact.id)
        assert.ok(person.paused&&!person.scheduled&&!person.authorizedVersion)
        assert.equal(person.result?.items.length,draft.result.items.length)
        for(const row of draft.result.items){
          for(const result of [stored.result,person.result]){
            const record:Item|undefined=result?.items.find(i=>i.itemId===row.itemId)
            assert.ok(record&&!('culture' in record.fields))
            assert.ok(isDeepStrictEqual(row.amount,record.amount))
            for(const [key,fact] of Object.entries(row.fields))
              assert.ok(isDeepStrictEqual(record.fields[keys.get(key)!],fact))
          }
        }
      })
      assert.ok(before===JSON.stringify(original))
    })
    if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')await t.test('Изолированная БД · пауза, стоп-лист, ручная правка и перезапуск',async()=>{
      const state:State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})).json()
      const before=JSON.stringify(state)
      const {reviewAfterCall}:typeof import('../server/local-review.ts')=await import(pathToFileURL(join(copy,'server','local-review.ts')).href)
      const {planCallback,dueAppointment,clearPlan}:typeof import('../server/follow-up.ts')=await import(pathToFileURL(join(copy,'server','follow-up.ts')).href)
      const archived=state.calls.filter(c=>c.status==='answered'&&c.contactId&&c.ended&&c.schema)
      const replayed=archived.map(c=>{
        const cfg=state.campaigns.find(p=>p.id===c.campaignId)!.config
        const fresh={...c,analysis:undefined,result:null}
        return {...fresh,...reviewAfterCall({...cfg,fields:c.schema!.fields,stages:c.schema!.stages},fresh)}
      })
      const temporary=replayed.find(c=>c.result.conversationDeclined)
      const permanent=replayed.find(c=>c.result.refusal==='refused_non_target')
      const pending=archived.find(c=>c.gigaSpeechkit&&c.contactId===temporary?.contactId&&c.transcriptState?.complete&&
        c.transcript.some(l=>l.speaker==='user'&&l.source!=='local'&&/\d+:\d+/u.test(l.text)))
      const original=archived.find(c=>c.id===permanent?.id)
      const person=state.contacts.find(c=>c.id===temporary?.contactId)
      assert.ok(temporary&&permanent&&original&&pending?.ended&&person)
      assert.ok(temporary.phone===permanent.phone&&permanent.phone===person.phone)
      const cfg=state.campaigns.find(c=>c.id===person.campaignId)!.config
      const clock=pending.transcript.findIndex(l=>l.speaker==='user'&&l.source!=='local'&&/\d+:\d+/u.test(l.text))
      const prefix={...pending,callbackOptIn:true,transcript:pending.transcript.slice(0,clock+1)}
      const earlier=nextContact(cfg,structuredClone(person),prefix)
      clearPlan(earlier)
      delete earlier.planOverride
      planCallback(cfg,earlier,prefix,true,Date.parse(pending.ended))
      assert.ok(!earlier.paused&&earlier.authorizedVersion&&earlier.callbackJob&&earlier.scheduled)
      const at=Date.parse(earlier.scheduled)
      assert.equal(dueAppointment(cfg,earlier,pending.version,at),true)
      const paused=nextContact(cfg,earlier,temporary)
      planCallback(cfg,paused,temporary,true,at)
      assert.ok(paused.result?.conversationDeclined&&paused.result.refusal==='active')
      assert.ok(paused.paused&&!paused.scheduled&&!paused.callbackJob&&!paused.authorizedVersion)
      assert.equal(dueAppointment(cfg,paused,pending.version,at),false)
      await load('pause-only',async store=>{
        await store.write(async q=>{
          await store.put('calls',temporary,q)
          await store.put('contacts',paused,q)
          assert.equal(await store.blockedNumber(person.phone,q),false)
          // The same real extension in the second, isolated campaign.
          await store.put('contacts',{...earlier,campaignId,id:id()},q)
          await store.put('calls',permanent,q)
          assert.equal(await store.blockedNumber(person.phone,q),true)
          await store.pauseNumber(person.phone,q)
          await store.put('contacts',nextContact(cfg,paused,permanent),q)
        })
      })
      await load('blocked-again',async store=>{
        assert.equal(await store.blockedNumber(person.phone),true)
        const all=(await store.all('contacts')).filter(c=>c.phone===person.phone)
        assert.equal(all.length,2)
        assert.ok(all.every(c=>c.paused&&!c.scheduled&&!c.authorizedVersion&&!c.callbackJob&&c.nextAction==='manager_review'))
        // The unedited archive predates the new classifier. A stale write
        // must fail on each surface, regardless of the presentation layer.
        await assert.rejects(store.write(q=>store.put('calls',{...original,result:null},q)),{statusCode:409})
        await assert.rejects(store.write(q=>store.put('contacts',earlier,q)),{statusCode:409})
        assert.equal((await store.one('contacts',person.id)).result?.refusal,permanent.result.refusal)
        assert.deepEqual((await store.one('calls',permanent.id)).result?.evidence?.refusal,permanent.result.evidence?.refusal)
        assert.equal(await store.blockedNumber(person.phone),true)
      })
      assert.ok(before===JSON.stringify(state))
    })
  } finally {
    if (started || existsSync(join(db,'postmaster.pid')))
      run('pg_ctl',['-D',db,'-m','fast','-w','stop'])
    rmSync(root,{recursive:true,force:true})
  }
})
