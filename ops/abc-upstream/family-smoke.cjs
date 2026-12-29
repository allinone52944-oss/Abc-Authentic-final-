const {chromium}=require('playwright-core'),path=require('node:path')
const engine=require('../../engines/abc-engine')
const lookup=require('../../backend/lib/abcFamily')
const {EventEmitter}=require('node:events')
const token=i=>'v1.abcdef123456.'+i+'.'+'a'.repeat(64)
const row=i=>[i===6?'Demo 6':'Member '+(i-6),'Parent One',0,'Parent Two',i%2,30,'','','','','']
let upstream=0
engine.signedPage=async(_,q)=>{
 upstream++
 if(q.family!=='center'||q.token!==token(6))throw Error('Unexpected request')
 await new Promise(r=>setTimeout(r,450))
 return {summary:{area_total:13},members:Array.from({length:13},(_,n)=>({
   index:n+6,token:token(n+6),fields:row(n+6),relation:n===0?'self':n===12?'household':'sibling',
   relation_bn:n===0?'মূল ব্যক্তি':'ভাই'
 }))}
}
;(async()=>{
 const browser=await chromium.launch({channel:'chrome'})
 try{
 for(const width of [1366,390]){
 const page=await browser.newPage({viewport:{width,height:850},isMobile:width<500})
 page.setDefaultTimeout(4500)
 page.on('pageerror',e=>console.error(e.message))
 upstream=0
 let searches=0,family=0
 const shard={id:'demo',div_id:'1',dist_bn:'Demo',upz_name:'Test',voters:30}
 await page.route('**/*',async route=>{
 const u=new URL(route.request().url())
 if(u.hostname!=='mock.invalid')return route.abort()
 const file=u.pathname.slice('/abc-engine/'.length)
 if(file==='api/auth')return route.fulfill({json:{authenticated:true}})
 if(file.endsWith('manifest.json'))return route.fulfill({json:{shards:[shard],total_shards:1,total_voters:30}})
 if(file==='_family'){
 family++
 const result=await lookup({},route.request().postDataJSON().token,new EventEmitter())
 if(!result.ok || result.all_members.length!==12) throw Error('Incorrect member count')
 return route.fulfill({headers:{'cache-control':'no-store'},json:{ok:true,reused:false,
   summary:result.summary,all_members:result.all_members}})
 }
 if(file==='_search'){
 searches++
 await new Promise(r=>setTimeout(r,450))
 return route.fulfill({headers:{'cache-control':'no-store'},json:{state:'ready',took_ms:450,results:Array.from({length:30},(_,i)=>({id:i+1,record_id:"abcdef123456:"+i,name:'Demo '+i,unlockToken:token(i),gender:'male'}))}})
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
 await page.addStyleTag({path:path.join(__dirname,'../../frontend/css/abc-engine.css')})
 const btn=page.locator('article.glass').nth(6).getByRole('button',{name:/পরিবার দেখুন/})
 await btn.click()
 const panel=page.locator('[data-family-panel]')
 await panel.getByText('Member 11',{exact:true}).first().waitFor({state:'visible'})
 if(await panel.getByText("Member 12",{exact:true}).count())throw Error("Unrelated member shown")
 const badge=panel.getByText(/পরিবার লোড/).first()
 await badge.waitFor()
 const ms=Number((await badge.innerText()).match(/লোড (\d+) ms/)[1])
 console.log({width,ms,searches,family,upstream})
 if(!ms || ms>=1000 || family!==1 || upstream!==1 || searches!==1)process.exitCode=1
 await page.close()
 }
 }finally{await browser.close()}
})()
