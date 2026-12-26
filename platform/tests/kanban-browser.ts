import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import type {Campaign,Contact} from '../shared.ts'
import {localTime} from '../src/queue.ts'

// Only invoked by http.test.ts in its isolated child with telephony disabled.
// Keep Playwright optional for command-line installs without a browser.
export async function exerciseBoard(port:number,p:Contact,ended:string,c:Campaign){
  assert.ok(port>0&&port!==4343&&p.scheduled&&p.lastCallId)
  const base='http://127.0.0.1:'+port+'/'
  const plan=base+'api/contacts/'+p.id+'/plan'
  const {chromium}=createRequire(import.meta.url)(process.env.GLAS_TEST_PLAYWRIGHT||'playwright')
  const browser=await chromium.launch({executablePath:process.env.GLAS_TEST_CHROME,headless:true,
    args:['--disable-background-networking','--mute-audio']})
  try{
    const context=await browser.newContext({viewport:{width:1366,height:900},serviceWorkers:'block'})
    const page=await context.newPage()
    const errors:string[]=[]
    page.on('pageerror',(e:Error)=>errors.push(e.message))
    await page.context().route('**/*',(route:any)=>{
      const req=route.request()
      const safe=req.url().startsWith(base)&&['GET','HEAD'].includes(req.method())
      if(safe||req.url()===plan&&req.method()==='POST')return route.continue()
      errors.push('Неожиданный сетевой запрос')
      return route.abort()
    })
    page.setDefaultTimeout(5000)
    await page.clock.setFixedTime(new Date(ended))
    await page.goto(base+'#results/board/'+p.id)
    const lane=(name:string)=>page.locator('.fn-column[data-stage="'+name+'"]')
    const card=page.locator('.kb-card')
    const save=async(name:string)=>{
      const [response]=await Promise.all([
        page.waitForResponse((response:any)=>response.url()===plan),
        page.getByRole('button',{name,exact:true}).click()
      ])
      assert.equal(response.status(),200)
      const row:Contact=await response.json()
      assert.ok(row.paused&&!row.authorizedVersion)
      await page.locator('dialog').waitFor({state:'detached'})
      return row
    }
    await page.getByRole('button',{name:'По этапам',exact:true}).click()
    await page.getByRole('button',{name:/Показать пустые/}).click()
    await lane('offer').locator('article').waitFor()
    assert.ok((await card.innerText()).includes('Вне рабочего окна'))
    const second=await page.context().newPage()
    second.setDefaultTimeout(5000)
    await second.goto(base+'#phone/contacts/'+p.id)
    await second.locator('.ph-entry[data-focused=true] .ph-plan').click()
    await second.locator('dialog').waitFor()
    await page.bringToFront()
    await card.dragTo(lane('evening'))
    const dialog=page.getByRole('dialog',{name:'Изменить этап'})
    await dialog.waitFor()
    assert.equal(await dialog.locator('select').inputValue(),'evening')
    const moved=await save('Сохранить этап')
    assert.equal(moved.stageOverride?.id,'evening')
    assert.equal(moved.scheduled,p.scheduled)
    await second.locator('dialog [role=alert]').filter({hasText:'Карточка изменилась'}).waitFor()
    assert.ok(await second.getByRole('button',{name:'Отменить план'}).isDisabled())
    await second.close()
    await lane('evening').locator('article').waitFor()
    await card.locator('a[href^="#phone/contacts/"]').click()
    const row=page.locator('.ph-entry[data-focused=true]')
    await row.waitFor()
    assert.equal(await row.locator('time').getAttribute('datetime'),p.scheduled)
    assert.ok((await row.innerText()).includes(c.config.stages.find(s=>s.id==='evening')!.label))
    await row.locator('.ph-plan').click()
    const removed=await save('Отменить план')
    assert.ok(!removed.scheduled&&!removed.callbackJob)
    await row.getByText('Не назначено',{exact:false}).first().waitFor()
    await row.locator('.qp-board-link').click()
    await lane('evening').locator('article').waitFor()
    for(const width of [390,320]){
      await page.setViewportSize({width,height:820})
      await card.waitFor()
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1))
      assert.equal(await page.getByLabel('Этап канбана').inputValue(),'evening')
    }
    await card.locator('.kb-schedule').click()
    await page.locator('input[type=datetime-local]').fill(localTime(c.config.phone.timezone,Date.parse(p.scheduled)))
    const planned=await save('Сохранить время')
    assert.equal(planned.scheduled,p.scheduled)
    await card.locator('time').waitFor()
    await card.locator('.kb-change').click()
    await dialog.locator('select').selectOption('offer')
    const back=await save('Сохранить этап')
    assert.equal(back.stageOverride?.id,'offer')
    await lane('offer').locator('article').waitFor()
    assert.deepEqual(errors,[])
  }finally{await browser.close()}
}
