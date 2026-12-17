import { parse } from 'csv-parse/sync'
import type { Config, Knowledge } from '../shared.ts'

const norm = (value:string) => value.normalize('NFKC').toLowerCase().replaceAll('ё','е')
const tokens = (s:string) => norm(s).match(/[\p{L}\p{N}]+/gu) || []
const cache = new WeakMap<Knowledge, {content:string, name:string, format:string, chunks:Chunk[]}>()
type Chunk = {source:string,text:string,normalized:string,words:Set<string>}

function split(doc: Knowledge): Chunk[] {
  const prior = cache.get(doc)
  if (prior && prior.content===doc.content && prior.name===doc.name && prior.format===doc.format) return prior.chunks
  if (!doc.name?.trim() || doc.name.length>240 || !doc.content?.trim()) throw new Error('В справочнике должны быть название и данные')
  const chunks:Chunk[]=[]
  const add = (source:string, text:string) => {
    if (!text.trim()) return
    for (let start=0; start<text.length; start+=1200) {
      const excerpt=text.slice(start,start+1200)
      chunks.push({
        source:doc.name+' · '+source+(text.length>1200 ? ' · символ '+(start+1) : ''),
        text:excerpt, normalized:norm(excerpt), words:new Set(tokens(excerpt)),
      })
      if (chunks.length>30000) throw new Error('Слишком много фрагментов в справочнике')
    }
  }
  const raw=doc.content.replace(/^\uFEFF/,'')
  if (doc.format==='csv') {
    const first=raw.split(/\r?\n/,1)[0].replace(/"(?:[^"]|"")*"/g,'')
    const delimiter=[',',';','\t'].sort((a,b) => first.split(b).length-first.split(a).length)[0]
    let rows:string[][]
    try { rows=parse(raw,{delimiter, skip_empty_lines:true, trim:true, max_record_size:65536, to:30002}) }
    catch { throw new Error('Проверьте разделители, кавычки и количество колонок CSV') }
    const header=rows.shift()
    if (!header || !rows.length || header.some(k=>!k) || new Set(header).size!==header.length)
      throw new Error('В CSV нужны уникальные заголовки и строки данных')
    rows.forEach((row,i)=>add('запись '+(i+2), row.map((v,j)=>header[j]+' = '+v).join(' · ')))
  } else if (doc.format==='json') {
    let json:unknown
    try { json=JSON.parse(raw) }
    catch { throw new Error('Проверьте формат JSON в справочнике') }
    function visit(obj:unknown,path:string,depth:number) {
      if (depth>24) throw new Error('Слишком глубокая вложенность JSON')
      if (Array.isArray(obj)) {
        obj.forEach((row,i)=>visit(row,path+'/'+i,depth+1))
      } else if (obj && typeof obj==='object') {
        const part:Record<string,unknown> = Object.create(null)
        for (const [k,v] of Object.entries(obj)) {
          if (v && typeof v==='object') visit(v,path+'/'+k.replaceAll('~','~0').replaceAll('/','~1'),depth+1)
          else part[k]=v
        }
        if (Object.keys(part).length) add(path || '$', JSON.stringify(part))
      } else if (obj != null) add(path || '$', JSON.stringify(obj))
    }
    visit(json,'',0)
  } else if (doc.format==='md') {
    let paragraph:string[]=[]
    let line=1
    const flush=() => { if (paragraph.length) add('строка '+line,paragraph.join('\n')); paragraph=[] }
    raw.split(/\r?\n/).forEach((value,i)=>{
      if (!value.trim() || /^#{1,6}\s/.test(value) || paragraph.length>=12) flush()
      if (value.trim()) {
        if (!paragraph.length) line=i+1
        paragraph.push(value)
      }
    })
    flush()
  } else throw new Error('Загрузите справочник в CSV, JSON или Markdown')
  if (!chunks.length) throw new Error('В справочнике нет данных для поиска')
  cache.set(doc,{name:doc.name,format:doc.format,content:doc.content,chunks})
  return chunks
}

export function validateKB(config: Config) {
  if (!Array.isArray(config.knowledge) || config.knowledge.length>64) throw new Error('Проверьте число справочников')
  let bytes=0
  const names = new Set<string>()
  for (const doc of config.knowledge) {
    if (typeof doc?.content!=='string' || typeof doc.name!=='string') throw new Error('Не удалось прочитать справочник')
    bytes+=Buffer.byteLength(doc.content)
    if (bytes>6*1024*1024) throw new Error('Общий размер справочников кампании превышает 6 МБ')
    if (names.has(doc.name)) throw new Error('Названия справочников должны быть разными')
    names.add(doc.name)
    split(doc)
  }
}

export function searchKB(config:Config,query:string):{source:string,text:string}[] {
  const phrase=norm(query).trim().slice(0,320)
  const terms=[...new Set(tokens(phrase))].slice(0,15)
  if (!terms.length) return []
  const hits:{source:string,text:string,score:number}[]=[]
  for (const doc of config.knowledge) {
    for (const chunk of split(doc)) {
      let score=0
      for (const t of terms) {
        if (chunk.words.has(t)) score+=t.length>2 ? 5 : 1
        else if (t.length>=5 && /^[а-я]+$/.test(t) && chunk.normalized.includes(t.slice(0,-1))) score+=2
      }
      if (!score) continue
      if (chunk.normalized.includes(phrase)) score+=12
      if (hits.length===5 && hits[4].score>=score) continue
      hits.push({source:chunk.source,text:chunk.text,score})
      hits.sort((a,b)=>b.score-a.score)
      if (hits.length>5) hits.pop()
    }
  }
  return hits.map(({source,text})=>({source,text}))
}
