import test from 'node:test'
import assert from 'node:assert/strict'
import {cachePath,cachePathFor,cacheVersion,omniConfigured,OmniVoice,readPhraseBank} from './omni.ts'
import {fixedPhrasesFor,helloFor,introductionFor,type LocalVoice} from './local-profile.ts'

test('OmniVoice · пустой выбор сохраняет Гласа, неизвестный голос не запускает синтез',()=>{
  assert.equal(omniConfigured(),omniConfigured('omni'))
  assert.equal(cachePath,cachePathFor('omni'))
  for(const name of ['marin','eva/../omni','',null]){
    const invalid=name as LocalVoice
    assert.equal(omniConfigured(invalid),false)
    assert.throws(()=>OmniVoice.forCall(()=>{},invalid),/omni_unavailable/)
  }
})

test('OmniVoice · у Евы своё приветствие, представление и служебные реплики',()=>{
  assert.notEqual(cachePathFor('eva'),cachePathFor('omni'))
  const phrases=fixedPhrasesFor('eva')
  assert.equal(new Set(phrases).size,phrases.length)
  assert.ok(phrases.includes(helloFor('eva')))
  assert.ok(phrases.includes(introductionFor('eva')))
  assert.match(helloFor('eva'),/Меня зовут Ева/)
  assert.ok(phrases.includes('Поняла вас. Передам условия на расчёт.'))
  assert.doesNotMatch(phrases.join(' '),/Глас|остановился|Понял вас/u)
  assert.doesNotMatch(fixedPhrasesFor('omni').join(' '),/Ева|остановилась|Поняла вас/u)
})

test('OmniVoice · подмена банка не озвучивает общие фразы чужим голосом',t=>{
  const primaryVoice=readPhraseBank('mlx')
  const eva=readPhraseBank('mlx',undefined,'eva')
  if(!primaryVoice.size||!eva.size)return t.skip('Нет двух локальных банков MLX')
  assert.notEqual(cacheVersion('mlx'),cacheVersion('mlx','eva'))
  assert.equal(readPhraseBank('mlx',cachePathFor('eva')).size,0)
  assert.equal(readPhraseBank('mlx',cachePath,'eva').size,0)
  assert.equal(readPhraseBank('torch',undefined,'eva').size,0)
  const common='Сколько тонн готовы продать?'
  assert.ok(eva.has(helloFor('eva'))&&primaryVoice.has(helloFor('omni')))
  assert.ok(eva.has(common)&&primaryVoice.has(common))
  assert.ok(!eva.get(common)!.equals(primaryVoice.get(common)!))
})
