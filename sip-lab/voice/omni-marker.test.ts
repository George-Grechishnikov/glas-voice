import {strict as assert} from 'node:assert'
import test from 'node:test'
import {OmniTurnText} from './omni-turn.ts'
import {localOutput} from './omni-output.ts'

// Exact assistant text and trailing markup from the YandexGPT text probe.
const samples=[
  ['Спасибо за информацию. До свидания!', '[endcall {}]'],
  ['Спасибо за информацию.', '[TOOLCALLSTART]endcall'],
  ['Да, не разобрать. К сожалению, связь плохая, не могу уточнить цену. Спасибо за звонок, до свидания!', '[endcall]'],
  ['Спасибо за информацию.', 'Endcall {}']
] as const

for(const [speech,marker] of samples){
  test('OmniVoice · служебный хвост YandexGPT '+marker+' не попадает в синтез',()=>{
    const text=speech+' '+marker
    for(const chunks of [[],[text],[speech,' '+marker],[...text]]){
      const parts:string[]=[]
      const stream=new OmniTurnText(phrase=>parts.push(phrase))
      for(const delta of chunks)stream.text({delta},false)
      if(chunks.length)stream.text({},true)
      stream.complete([{role:'assistant',content:[{type:'output_text',text}]}])
      assert.equal(parts.join(' '),speech)
    }
  })
}

test('OmniVoice · служебный хвост без речи не создаёт реплику',()=>{
  for(const [,marker] of samples){
    const stream=new OmniTurnText(()=>assert.fail('unexpected speech'))
    for(const delta of marker)stream.text({delta},false)
    stream.text({},true)
    assert.throws(()=>stream.complete(),/omni_no_text/)
  }
})

test('OmniVoice · служебная строка без фразы не запускает синтез и не роняет звонок',async()=>{
  const unexpected=()=>assert.fail('unexpected output')
  const factory=localOutput({render:async()=>unexpected(),cancelPending:unexpected})
  for(const [,marker] of samples){
    let omitted=0
    const stream=factory({done:unexpected,audio:unexpected,error:unexpected,omitted:()=>{omitted++}})
    for(const delta of marker)stream.write(delta)
    stream.finish()
    await Promise.resolve()
    assert.equal(omitted,1)
  }
})

test('OmniVoice · обычный текст в скобках и вне скобок сохраняется',()=>{
  const [speech]=samples[1]
  for(const text of [speech,'['+speech+']']){
    const parts:string[]=[]
    const stream=new OmniTurnText(phrase=>parts.push(phrase))
    for(const delta of text)stream.text({delta},false)
    stream.text({text},true)
    stream.complete()
    assert.deepEqual(parts,[text])
  }
})
