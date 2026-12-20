import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { Config, ToolLog, RestTool, Call, Fact } from '../shared.ts'
import { hasProvisionalFacts } from '../shared.ts'
import { fetchTool, publicData, sensitive, ToolError } from './tools-http.ts'
import { confirmation, refreshFor, schema } from './tools-schema.ts'
import { searchKB } from './tools-kb.ts'
export { searchKB }
export { toolDefs, validateTools } from './tools-schema.ts'

type Args=Record<string,unknown>

export async function initTools(pool:Pool):Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS voice_tool_operations (
      idempotency_key text PRIMARY KEY,
      call_id text NOT NULL,
      invocation_id text NOT NULL,
      tool_name text NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      response jsonb,
      UNIQUE (call_id, invocation_id)
    )`)
}

function digest(value:unknown) {
  return createHash('sha256').update(JSON.stringify(value,(_,v) =>
    v && typeof v==='object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v
  )).digest('hex')
}

function failed(log:ToolLog,status:number,error:string,result:unknown=null): ToolLog {
  return {...log,ok:false,status,error,result}
}

function errorLog(log:ToolLog,e:unknown) {
  return e instanceof ToolError ? failed(log,e.status,e.message) :
    failed(log,502,'Результат не установлен. Требуется проверка. Не подтверждать и не повторять операцию.')
}

function validateArgs(tool:RestTool,args:Args) {
  const {validate}=schema(tool)
  if (Buffer.byteLength(JSON.stringify(args))>65536) throw new ToolError('Слишком много данных для API',413)
  if (!validate(args)) {
    const err=validate.errors?.[0]
    throw new ToolError('Параметры не соответствуют схеме. '+(err?.instancePath || '')+' '+(err?.message || ''),422)
  }
}

async function conflict(config:Config,tool:RestTool,log:ToolLog,args:Args,deadline:number) {
  const reader=refreshFor(config,tool)
  const message='Конфликт. Запись не подтверждена. Снова запросить варианты и согласовать замену с собеседником.'
  if (!reader) return failed(log,409,message)
  const params=schema(reader).parameters.properties as Args
  const getArgs=Object.fromEntries(Object.entries(args).filter(([k])=>Object.hasOwn(params,k)))
  try {
    validateArgs(reader,getArgs)
    const fresh=await fetchTool(reader,getArgs,'',deadline)
    if (fresh.status===200 && fresh.data!=null)
      return failed(log,409,'Конфликт. Получены актуальные варианты. До новой записи согласовать замену с собеседником.',{
        refreshTool:reader.name,status:fresh.status,options:fresh.data
      })
    return failed(log,409,message,{refreshTool:reader.name,status:fresh.status})
  } catch (e) {
    return failed(log,409,message,{refreshTool:reader.name,error:errorLog(log,e).error})
  }
}

function notConfirmed(data:unknown) {
  if (!data || typeof data!=='object') return false
  const record=data as Args
  return record.success===false || record.ok===false || record.confirmed===false ||
    !!record.error || (Array.isArray(record.errors) && record.errors.length>0) ||
    /^(?:accepted|queued|pending|processing|failed|rejected|cancelled|canceled|error|in_progress)$/i.test(String(record.status))
}

async function send(config:Config, tool:RestTool, args:Args, log:ToolLog, key:string, deadline:number) {
  const read=tool.method==='GET'
  const payload=!read && schema(tool).bodyKey ? {...args,idempotency_key:key} : args
  const {status,data}=await fetchTool(tool,payload,key,deadline)
  if (status===409 && !read && tool.trigger!=='after') return conflict(config,tool,log,args,deadline)
  if (status<200 || status>=300) return failed(log,status,'API не подтвердил операцию. HTTP '+status)
  if (read) return data==null ? failed(log,status,'Сервис не вернул данные') : {...log,ok:true,status,result:data}
  const id=confirmation(data,tool.confirmationPath || 'id')
  if (!id || id===key || status===202 || notConfirmed(data))
    return failed(log,status,'Выполнение не подтверждено. Проверить состояние у поставщика. Не повторять запись.',data)
  return {...log,ok:true,status,confirmationId:id,result:data}
}

export async function executeTool(pool:Pool,config:Config,callId:string,name:string,args:Args,toolCallId:string):Promise<ToolLog> {
  const deadline=Date.now()+3000
  let log:ToolLog={id:toolCallId,name,at:new Date().toISOString(),ok:false,status:0,args:{},result:null}
  const tool=config.tools.find(t=>t.enabled && t.name===name)
  try {
    if (!callId || !toolCallId || !args || typeof args!=='object' || Array.isArray(args))
      return failed(log,400,'Не указаны идентификаторы вызова или параметры')
    if (name==='search_kb') {
      if (!config.knowledge.length || typeof args.query!=='string' || !args.query.trim() || args.query.length>320)
        return failed(log,422,'Нужен поисковый запрос и загруженный справочник')
      return {...log,ok:true,status:200,args:{query:args.query},result:searchKB(config,args.query)}
    }
    if (!tool) return failed(log,404,'Инструмент не подключён')
    if (tool.trigger==='after' && (tool.method!=='POST' || toolCallId!==afterId(callId,tool)))
      return failed(log,403,'Webhook доступен только после завершения звонка')
    if (tool.trigger!=='after') validateArgs(tool,args)
    log.args=publicData(args,tool) as Args
    // A read with a new tool call ID must be fresh. For writes, identical intent
    // inside one call always reuses the saved outcome, even after process restart.
    const key=digest([callId,tool.id,tool.name,tool.method,tool.url,tool.secretName,
      tool.method==='GET'?toolCallId:null,args])
    if (tool.method!=='GET') log.idempotencyKey=key
    const created=await pool.query(
      `INSERT INTO voice_tool_operations (idempotency_key,call_id,invocation_id,tool_name)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING idempotency_key`,
      [key,callId,toolCallId,name])
    if (!created.rowCount) {
      const existing=await pool.query(
        `SELECT idempotency_key,response FROM voice_tool_operations
         WHERE idempotency_key=$1 OR (call_id=$2 AND invocation_id=$3)
         ORDER BY (invocation_id=$3) DESC LIMIT 1`,[key,callId,toolCallId])
      const row=existing.rows[0]
      if (!row || row.idempotency_key!==key)
        return failed(log,409,'Идентификатор вызова уже использован для других параметров')
      if (!row.response) return failed(log,202,'Вызов уже зарегистрирован. Проверить результат, не отправлять повторно.')
      return {...row.response,id:toolCallId}
    }
    // Reservation is durable before doing network I/O. If the process crashes here
    // the previous write has an unknown outcome and must never be resubmitted blindly.
    let response:ToolLog
    try { response=await send(config,tool,args,log,key,deadline) }
    catch (e) { response=errorLog(log,e) }
    const saved=await pool.query(
      'UPDATE voice_tool_operations SET response=$2::jsonb, finished_at=now() WHERE idempotency_key=$1 AND response IS NULL',
      [key,JSON.stringify(response)])
    if (saved.rowCount!==1) return failed(log,503,'Не удалось зафиксировать результат. Требуется сверка.')
    return response
  } catch (e) { return errorLog(log,e) }
}

function afterId(callId:string,tool:RestTool) {
  return 'after_'+digest([callId,tool.id])
}

function values(fields:Record<string,Fact>) {
  const out:Args=Object.create(null)
  for (const [k,f] of Object.entries(fields)) {
    if (!f || sensitive.test(k) || /phone|телефон|mobile|contact|email|address|адрес|номер|name|фио|quote|transcript|recording/i.test(k)) continue
    if (typeof f.value==='string' && (f.value.length>240 || f.value.includes('@'))) continue
    if (/(?:\d[\s()+.\-]*){10,}/.test(String(f.value))) continue
    out[k]=f.value
  }
  return out
}

export async function executeAfter(pool:Pool,config:Config,call:Call):Promise<ToolLog[]> {
  if (!call.ended || call.result && hasProvisionalFacts(call.result)) return []
  const {id,campaignId,version,contactId,status,durationMs,result}=call
  const data:Args={id,campaignId,version,contactId,status,durationMs,result:result && {
    stageId:result.stageId,action:result.action,refusal:result.refusal,callbackAt:result.callbackAt,
    fields:values(result.fields),items:result.items.map(i=>({itemId:i.itemId,fields:values(i.fields)})),
  }}
  return Promise.all(config.tools.filter(t=>t.enabled && t.trigger==='after' && t.method==='POST').map(tool=>{
    const params=Object.keys(schema(tool).parameters.properties as Args)
    const payload=params.length ? Object.fromEntries(Object.entries(data).filter(([k])=>params.includes(k))) : data
    return executeTool(pool,config,call.id,tool.name,payload,afterId(call.id,tool))
  }))
}
