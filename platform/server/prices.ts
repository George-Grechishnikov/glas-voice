import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import type {Price} from './grain.ts'

// Only the operator's explicitly published file is eligible, never sample data.
export function loadPrices():Price[]{
 try{
  const file=join(import.meta.dirname,'../../sip-lab/.runtime/prices.json')
  const data=JSON.parse(readFileSync(file,'utf8'))
  return Array.isArray(data)?data:[]
 }catch{return []}
}
