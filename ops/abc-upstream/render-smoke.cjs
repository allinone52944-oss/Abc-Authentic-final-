const {chromium}=require('playwright-core'),path=require('node:path')
;(async()=>{
 const browser=await chromium.launch({channel:'chrome'})
 try{
 for(const width of [1366,390]){
 const page=await browser.newPage({viewport:{width,height:850},isMobile:width<500})
 page.setDefaultTimeout(4500)
 page.on('pageerror',e=>console.error(e.message))
 let searches=0,family=0
 const shard={id:'demo',div_id:'1',dist_bn:'Demo',upz_name:'Test',voters:30}
 await page.route('**/*',async route=>{
 const u=new URL(route.request().url())
 if(u.hostname!=='mock.invalid')return route.abort()
 const file=u.pathname.slice('/abc-engine/'.length)
 if(file==='api/auth')return route.fulfill({json:{authenticated:true}})
 if(file.endsWith('manifest.json'))return route.fulfill({json:{shards:[shard],total_shards:1,total_voters:30}})
 if(file==='_family'){family++;return route.fulfill({json:{}})}
 if(file==='_search'){
 searches++
 await new Promise(r=>setTimeout(r,450))
 return route.fulfill({headers:{'cache-control':'no-store'},json:{state:'ready',took_ms:450,results:Array.from({length:30},(_,i)=>({id:i+1,name:'Demo '+i,unlockToken:'test'+i,gender:'male'}))}})
 }
 if(file && !/^assets\/[\w.-]+\.(css|js)$|^config\.js$/.test(file))return route.abort()
 return route.fulfill({path:path.join(process.argv[2],file||'index.html')})
 })
 await page.goto('https://mock.invalid/abc-engine/')
 await page.locator('select').nth(1).selectOption('Demo')
 await page.locator('select').nth(2).selectOption('demo')
 await page.locator('input[placeholder^="নাম"]').fill('Demo')
 await page.evaluate(()=>document.addEventListener('submit',e=>{
 const check=()=>{
 const cards=[...document.querySelectorAll('article.glass')]
 if(cards.length===30 && cards.every((c,i)=>c.querySelector('h3').textContent==='Demo '+i && +getComputedStyle(c).opacity===1 && c.offsetHeight>0))
 requestAnimationFrame(()=>window.done=Math.round(performance.now()-e.timeStamp))
 else requestAnimationFrame(check)
 }
 requestAnimationFrame(check)
 },true))
 await page.locator('form button[type=submit]').click()
 await page.waitForFunction(()=>window.done)
 await page.waitForTimeout(400)
 const ms=await page.evaluate(()=>window.done)
 console.log({width,ms,searches,family})
 if(searches!==1 || family!==0 || ms>=1000) process.exitCode=1
 await page.close()
 }
 }finally{await browser.close()}
})()
