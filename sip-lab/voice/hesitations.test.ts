import {test} from 'node:test'
import assert from 'node:assert/strict'
import {loadPauses,PausePlayer,sounds,hash} from './hesitations.ts'

const bank=loadPauses()
test('Глас · паузы отменяются, соблюдают обе границы и не идут серией',
  {skip:!bank.length&&'Нет локальных клипов Гласа'},t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const player=new PausePlayer(bank)
  const played:string[]=[]
  const tick=(ms:number)=>t.mock.timers.tick(ms)
  let ready=true
  function arm(turn:number){
    player.arm(turn,Date.now,()=>ready,(text,audio)=>{
      assert.equal(hash(audio),hash(bank[played.length%bank.length].audio))
      played.push(text)
    })
  }
  arm(1);tick(499);player.cancel();tick(1000)
  ready=false;arm(2);tick(500)
  assert.equal(played.length,0)
  ready=true;arm(3);tick(500)
  assert.deepEqual(played,[sounds[0].text])
  arm(7);tick(22000)
  arm(6);tick(500)
  assert.equal(played.length,1)
  arm(7);tick(500)
  assert.deepEqual(played,sounds.map(clip=>clip.text))
  tick(22000);arm(11);tick(500)
  tick(22000);arm(15);tick(500)
  assert.equal(played.length,3)
})
