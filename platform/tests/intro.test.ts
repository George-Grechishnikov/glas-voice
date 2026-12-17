import assert from 'node:assert/strict'
import test from 'node:test'
import {continuation,opening} from '../../sip-lab/voice/intro.ts'
import {campaignVoices} from '../shared.ts'

test('Вводная фраза выбирается по голосу только для продолжения вступления',()=>{
  assert.doesNotMatch(opening,/остановил/iu)
  for(const voice of campaignVoices){
    const text=continuation(voice)
    const masculine=voice==='cedar'||voice==='omni'
    assert.match(text,masculine?/на чём я остановился\?/u:/на чём я остановилась\?/u)
    assert.doesNotMatch(text,masculine?/остановилась/u:/остановился/u)
    assert.match(text,/запрете звонить/u)
  }
})
