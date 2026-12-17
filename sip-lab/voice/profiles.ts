// Only these named profiles can select a provider. The caller cannot supply a URL.
import { readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import {localVoiceStyle} from './local-profile.ts'

const profiles = ['original','marin','cedar','denis','vera','sofia','omni','elevenlabs'] as const
export type Profile = typeof profiles[number]
export const DEFAULT_PROFILE:Profile='original' // OpenAI Realtime, Marin
export const phoneVad={type:'server_vad',threshold:0.65,silence_duration_ms:430,prefix_padding_ms:300} as const
export const phoneNoise={type:'near_field'} as const
export const spokenText=[
  'Твои ответы сразу озвучиваются женским голосом. Говори о себе в женском роде. Пиши только слова для собеседника, без разметки и ремарок.',
  'Тёплый, естественный разговор по телефону. Одна короткая мысль за раз, максимум один вопрос. Не начинай каждый ответ с подтверждения.',
  'В произносимом тексте пиши суммы, числа, проценты и единицы словами, сохраняя значение. Не меняй форматы аргументов функций.',
  'Не повторяй контактные данные собеседника. Если тебя перебили, не считай, что человек слышал конец ответа.'
].join('\n')
export const foreground='Слушай основного собеседника у микрофона. Игнорируй посторонние разговоры, телевизор и фоновые звуки. Не принимай их за ответ, согласие, отказ или просьбу завершить звонок. Если собеседника не расслышал, коротко переспроси.'
export function profileOf(value:unknown):Profile {
  if(value===undefined) return DEFAULT_PROFILE
  if(!profiles.some(p=>p===value)) throw Error('unknown_profile')
  return value as Profile
}

const conversation = [
  'Ты голосовой ИИ-помощник по закупке зерна. Сейчас пробный звонок участнику команды. Говори на русском, с нейтральным русским произношением.',
  'Поздоровайся, коротко представься ИИ-помощником по закупке зерна и спроси, удобно ли говорить. Дождись ответа.',
  'Говори спокойно и заинтересованно, как в обычном рабочем звонке. Меняй интонацию по смыслу. Дай собеседнику договорить.',
  'Одна короткая мысль за реплику. Обычно до двенадцати слов, затем остановись. Подробности давай по просьбе. Если спрашиваешь, задай только один вопрос.',
  'Отвечай прямо. Избегай рекламной бодрости, канцелярита, постоянной благодарности, заученных подтверждений и искусственных слов-паразитов.',
  'Следуй за разговором. Не проходи по списку. Если тебя перебили или поправили, учти последнюю реплику и не возвращайся к оборванному ответу без просьбы.',
  'Если обсуждаете реальную партию, выясняй по контексту культуру, объём, качество, отгрузку и цену. Не спрашивай о том, что уже сообщили.',
  'Числа произноси разборчиво с единицами измерения. Перепроверь цену и объём. Если не расслышал слово или число, уточни только его. Не угадывай.',
  'Не придумывай фактов, цен и договорённостей. Нет доступа к рынку и базе. Не обещай сделку, запись или перезвон. Не запрашивай личные и платёжные данные. Уважай отказ.'
].join('\n')

function secret(name:string) {
  const file=join(import.meta.dirname,'../.runtime',name)
  const stat=lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o077) || stat.uid!==process.getuid?.()) throw Error('key_permissions')
  return readFileSync(file,'utf8').trim()
}

export function selectProfile(profile:Profile, original:string) {
  const provider=['denis','vera','sofia'].includes(profile)?'yandex':'openai'
  const voice=profile==='original'?'marin':profile
  const instructions=profile==='original'?original:conversation
  const vad={type:'server_vad',threshold:0.5,silence_duration_ms:430}
  const model=provider==='yandex'?'speech-realtime-max-tts-live/latest':'gpt-realtime-2.1-mini'
  const pcm=provider==='yandex'
  const format=pcm?{type:'audio/pcm',rate:16000}:{type:'audio/pcma'}
  const session=profile==='elevenlabs'?{
    type:'realtime',output_modalities:['text'],instructions:instructions+'\n'+spokenText,
    audio:{input:{format,noise_reduction:phoneNoise,turn_detection:{...phoneVad,interrupt_response:true,create_response:true}}}
  }:profile==='omni'?{
    type:'realtime',output_modalities:['text'],
    instructions:conversation.replace(conversation.split('\n')[1],
      'Местный робот сам приветствует человека. Если он заговорил раньше приветствия, кратко представься роботом по закупке зерна. Не повторяй прозвучавшее приветствие.')+
      '\n'+localVoiceStyle(true),
    audio:{input:{format,noise_reduction:phoneNoise,turn_detection:{...phoneVad,interrupt_response:false,create_response:false}}}
  }:{
    type:'realtime',output_modalities:['audio'],instructions,
    audio:{
      input:pcm?{format,languages:['ru-RU'],turn_detection:vad}
        :{format,noise_reduction:phoneNoise,turn_detection:{...phoneVad,interrupt_response:true,create_response:true}},
      output:pcm?{format,voice,role:'casual'}:{format,voice}
    }
  }
  if(!pcm)session.instructions+='\n'+foreground
  return {provider,model,voice,pcm,format,session}
}

export function connection(profile:ReturnType<typeof selectProfile>) {
  if(profile.provider==='yandex') {
    const folder=secret('yandex.folder')
    const token=secret('yandex.key')
    if(!/^[a-z0-9-]{8,64}$/i.test(folder)||!/^[a-z0-9._-]{20,512}$/i.test(token))throw Error('yandex_config')
    const url=new URL('wss://ai.api.cloud.yandex.net/v1/realtime/openai')
    url.searchParams.set('model','gpt://'+folder+'/'+profile.model)
    return {url,authorization:'Api-Key '+token}
  }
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
