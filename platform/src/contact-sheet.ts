import {unzipSync} from 'fflate'
import {contactColumns,type ContactRow} from '../shared.ts'

function xml(file:Uint8Array){
 const source=new TextDecoder('utf-8',{fatal:true}).decode(file)
 if(/<!DOCTYPE|<!ENTITY/i.test(source))throw Error('Недопустимая структура XML.')
 const doc=new DOMParser().parseFromString(source,'application/xml')
 if(doc.getElementsByTagNameNS('*','parsererror').length)throw Error('Ошибка XML.')
 return doc
}
function elements(el:Element|Document,name:string){
 return Array.from(el.getElementsByTagNameNS('*',name))
}
function readSheet(bytes:Uint8Array){
 // Only these XML parts are needed. Never open external relationships, macros or hyperlinks.
 let total=0,entries=0
 const names=new Set<string>()
 const files=unzipSync(bytes,{filter:({name,size,originalSize})=>{
  if(++entries>2048)throw Error('Слишком много частей.')
  if(!/^xl\/(?:workbook|sharedStrings|worksheets\/sheet\d+)\.xml$/.test(name))return false
  total+=Math.max(size,originalSize)
  if(total>16*1024*1024||names.has(name))throw Error('Некорректный архив.')
  names.add(name)
  return true
 }})
 const sheets=Object.keys(files).filter(name=>name.startsWith('xl/worksheets/'))
 const workbook=xml(files['xl/workbook.xml'])
 if(elements(workbook,'sheet').length!==1||sheets.length!==1)return
 const table=files['xl/sharedStrings.xml']
 const strings=table?elements(xml(table),'si').map(stringValue):[]
 return {strings,rows:elements(xml(files[sheets[0]]),'row')}
}
function stringValue(el:Element){
 return elements(el,'t').map(t=>t.textContent).join('')
}
function readCell(cell:Element,strings:string[]){
 if(elements(cell,'f').length)throw Error('В таблице есть формулы. Скопируйте контакты как значения в отдельный лист.')
 const type=cell.getAttribute('t')
 if(type==='inlineStr')return stringValue(cell).trim()
 const raw=elements(cell,'v')[0]?.textContent?.trim()||''
 if(type==='s'){
  if(!/^\d+$/.test(raw)||strings[Number(raw)]===undefined)throw Error('Повреждён текст ячейки Excel.')
  return strings[Number(raw)].trim()
 }
 return raw
}

// The raw workbook, identifiers and links stay in the browser. The server
// receives only the fields needed to preview contacts and locate errors.
export function contactSheet(bytes:Uint8Array):ContactRow[]{
 let sheet
 try{sheet=readSheet(bytes)}
 catch{throw Error('Не удалось прочитать XLSX. Проверьте формат и размер таблицы.')}
 if(!sheet)throw Error('Для импорта сохраните нужный лист в отдельный файл XLSX.')
 let head:ReturnType<typeof contactColumns<string>>|undefined
 const result:ContactRow[]=[]
 let last=0,characters=0
 for(const row of sheet.rows){
  const line=Number(row.getAttribute('r'))
  if(!Number.isInteger(line)||line<=last||line>1048576)throw Error('Проверьте нумерацию строк в XLSX.')
  last=line
  const values=new Map<string,string>()
  for(const cell of elements(row,'c')){
   const address=/^([A-Z]{1,3})(\d+)$/.exec(cell.getAttribute('r')||'')
   if(!address||Number(address[2])!==line||values.has(address[1]))throw Error('Проверьте адреса ячеек в XLSX.')
   const col=address[1]
   if(!head||head.name===col||head.phones.includes(col))values.set(col,readCell(cell,sheet.strings))
  }
  if(!head){
   const columns=contactColumns(values)
   if(columns.phones.length){
    if(columns.phones.length>20)throw Error('В таблице больше 20 столбцов с телефонами.')
    head=columns
   }
   continue
  }
  const name=head.name?values.get(head.name)||'':''
  const phones=head.phones.map(col=>values.get(col)||'').filter(Boolean)
  if(!phones.length&&!name)continue
  if(name.length>200||phones.some(p=>p.length>256))throw Error('Слишком длинное имя или телефон в строке '+line+'.')
  characters+=name.length+phones.reduce((n,p)=>n+p.length,0)
  if(characters>5000000)throw Error('В таблице больше 5 млн символов. Разделите её на несколько файлов.')
  if(result.length>=20000)throw Error('Разделите таблицу на файлы до 20 000 контактов.')
  result.push({line,name,phones})
 }
 if(!head)throw Error('В XLSX нет столбца «Телефон» или «Телефон 1».')
 if(!result.length)throw Error('Под заголовками нет контактов.')
 return result
}
