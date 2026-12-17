import loadVad from '@ozymandiasthegreat/vad'

export const VoiceDetector = await loadVad().catch(()=>undefined)

// G.711 A-law (not µ-law) to signed 16-bit PCM.
export const pcma = Int16Array.from({length:256},(_,byte)=>{
  const value = byte ^ 0x55
  const segment = value >> 4 & 7
  const mantissa = (value & 15) << 4
  const sample = segment ? (mantissa + 264) << (segment - 1) : mantissa + 8
  return value & 128 ? sample : -sample
})

// Frame RMS above -40 dBFS. Use one onset threshold for the lab and campaigns.
export function hasSound(frame:Buffer){
  let power=0
  for(const sample of frame)power+=pcma[sample]**2
  return power>frame.length*32768**2*1e-4
}
