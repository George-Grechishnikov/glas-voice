import {audio,standard} from './fast-speech.ts'
import {elevenConfig} from './eleven.ts'
if(process.argv[2]!=='--confirm-cost')throw Error('Синтез ElevenLabs может тарифицироваться. Для запуска укажите --confirm-cost.')
const config=elevenConfig()
for(const line of standard){
 let size=0
 for await(const bytes of audio(config,line,new AbortController().signal))size+=bytes.length
 console.log(line,Math.round(size/8),'мс')
}
