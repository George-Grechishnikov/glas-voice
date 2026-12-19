import {interpreter,localPass} from './asr-worker.ts'

type Interval={ms:number,endMs:number}

/** Re-decode caller audio only. No transcript, context or labels leave this process. */
export async function relisten(path:string,spans:Interval[],signal:AbortSignal):Promise<(Interval&{text:string})[]>{
 signal.throwIfAborted()
 if(!Array.isArray(spans)||spans.length>8)throw new RangeError('Некорректное число фрагментов')
 if(!spans.length)return []
 const intervals=spans.map(({ms,endMs})=>{
  if(!Number.isSafeInteger(ms)||!Number.isSafeInteger(endMs)||ms<0||ms>=endMs||endMs>181000)
   throw new RangeError('Некорректный интервал записи')
  return {ms,endMs}
 })
 const python=interpreter()
 if(!python)throw new Error('Нет локального окружения распознавания')
 const output=await localPass(python,'relisten.py',path,signal,JSON.stringify(intervals))
 const texts:unknown=JSON.parse(output)
 if(!Array.isArray(texts)||texts.length!==intervals.length||texts.some(t=>typeof t!=='string'))
  throw new Error('Неполный ответ локального распознавания')
 return intervals.map((span,i)=>({...span,text:texts[i]}))
}
