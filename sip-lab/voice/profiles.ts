// Only these named profiles can select a provider. The caller cannot supply a URL.
import { readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import {localVoices,localVoiceStyle,type LocalVoice} from './local-profile.ts'

export type Profile=LocalVoice
export const DEFAULT_PROFILE:Profile='omni'
export const phoneVad={type:'server_vad',threshold:0.65,silence_duration_ms:430,prefix_padding_ms:300} as const
export const phoneNoise={type:'near_field'} as const
export const foreground='Слушай основного собеседника у микрофона. Игнорируй посторонние разговоры, телевизор и фоновые звуки. Не принимай их за ответ, согласие, отказ или просьбу завершить звонок. Если собеседника не расслышал, коротко переспроси.'
export function profileOf(value:unknown):Profile {
  if(value===undefined) return DEFAULT_PROFILE
  if(!localVoices.some(p=>p===value)) throw Error('unknown_profile')
  return value as Profile
}

const conversation = [
  'Ты голосовой ИИ-помощник по закупке зерна. Сейчас пробный звонок участнику команды. Говори на русском, с нейтральным русским произношением.',
  'Местный робот сам приветствует человека. Если он заговорил раньше приветствия, кратко представься роботом по закупке зерна. Не повторяй прозвучавшее приветствие.',
  'Говори спокойно и заинтересованно, как в обычном рабочем звонке. Меняй интонацию по смыслу. Дай собеседнику договорить.',
  'Одна короткая мысль за реплику. Обычно до двенадцати слов, затем остановись. Подробности давай по просьбе. Если спрашиваешь, задай только один вопрос.',
  'Отвечай прямо. Избегай рекламной бодрости, канцелярита, постоянной благодарности, заученных подтверждений и искусственных слов-паразитов.',
  'Следуй за разговором. Не проходи по списку. Если тебя перебили или поправили, учти последнюю реплику и не возвращайся к оборванному ответу без просьбы.',
  'Если обсуждаете реальную партию, выясняй по контексту культуру, объём, качество, отгрузку и цену. Не спрашивай о том, что уже сообщили.',
  'Числа произноси разборчиво с единицами измерения. Перепроверь цену и объём. Если слово или число непонятно, уточни только его. Не угадывай.',
  'Не придумывай фактов, цен и договорённостей. Нет доступа к рынку и базе. Не обещай сделку, запись или перезвон. Не запрашивай личные и платёжные данные. Уважай отказ.'
].join('\n')

function secret(name:string) {
  const file=join(import.meta.dirname,'../.runtime',name)
  const stat=lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid!==process.getuid?.()) throw Error('key_permissions')
  return readFileSync(file,'utf8').trim()
}

// The dialogue service supplies text only. Both voices are rendered on this Mac.
export function selectProfile(profile:Profile, instructions=conversation) {
  const voice=profileOf(profile)
  const format={type:'audio/pcma'}
  const session={
    type:'realtime',output_modalities:['text'],
    instructions:[instructions||conversation,localVoiceStyle(true,false,voice),foreground].join('\n'),
    audio:{input:{format,noise_reduction:phoneNoise,turn_detection:{...phoneVad,interrupt_response:false,create_response:false}}}
  }
  return {provider:'openai',model:'gpt-realtime-2.1-mini',voice,pcm:false,format,session}
}

// Campaigns use server turn detection with automatic responses. The separate
// standalone OmniVoice demo owns its turns and keeps its manual VAD settings.
export function campaignProfile(voice:Profile,instructions:string) {
  const profile=selectProfile(voice)
  profile.session.instructions=instructions
  profile.session.audio.input.turn_detection={...phoneVad,interrupt_response:true,create_response:true}
  return profile
}

export function connection(profile:ReturnType<typeof selectProfile>) {
  const token=secret('openai.key')
  if(!/^sk-[A-Za-z0-9_-]{35,500}$/.test(token))throw Error('key_format')
  const url=new URL('wss://api.openai.com/v1/realtime')
  url.searchParams.set('model',profile.model)
  return {url,authorization:'Bearer '+token}
}

// The SLIN16 test path uses JSON controls to keep it separate from the local echo path.
export function pbxCommand(pcm:boolean, line:string) {
  if(!pcm) return line
  const [command,correlation_id]=line.split(' ')
  return JSON.stringify({command,correlation_id})
}
export function pbxEvent(pcm:boolean, line:string) {
  if(!pcm) return line.trim()
  const msg=JSON.parse(line)
  return [msg.event,msg.correlation_id].filter(Boolean).join(' ')
}
