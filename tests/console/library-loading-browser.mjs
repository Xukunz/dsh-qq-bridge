// One local browser regression, no QQ/model/external service calls.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createFakeProviders,createFixtureState} from './fake-providers.mjs';
import {createConsoleServer} from '../../src/console/server.js';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_DIR+'/index.mjs'));
const TOKEN='library-test-token';
const items=Array.from({length:200},(_,i)=>({id:'test-'+i,file:'test-'+i+(i%10===0?'.gif':'.png'),tags:['测试'],desc:'测试图片',bytes:68,mime:i%10===0?'image/gif':'image/png'}));
const providers=createFakeProviders(createFixtureState());providers.stickers.list=()=>items;providers.stickers.stats=()=>({count:items.length,enabled:true});
const server=createConsoleServer({config:{console:{host:'127.0.0.1',port:0,token:TOKEN}},providers});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV3sAAAAASUVORK5CYII=','base64');
let browser,requested=[];const reads={browse:0,kb:0},errors=[];
try {
 const {port}=await server.listen();
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
 const page=await browser.newPage({viewport:{width:1280,height:900}});page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/stickers/browse?*',async route=>{reads.browse++;if(reads.browse===1)return route.fulfill({status:502,body:'temporary gateway failure'});return route.continue();});
 await page.route('**/api/kb?*',async route=>{reads.kb++;if(reads.kb===1)return route.fulfill({status:200,contentType:'application/json',body:'{"items":['});return route.continue();});
 await page.route('**/api/stickers/file/**',async route=>{
  const req=route.request();requested.push(decodeURIComponent(new URL(req.url()).pathname.split('/')[4]));
  assert.equal(req.headers()['x-console-token'],undefined,'image requests carry no console token header');
  await route.fulfill({status:200,contentType:'image/png',body:png});
 });
 await page.goto('http://127.0.0.1:'+port+'/?token='+TOKEN+'#/library/stickers');
 await page.locator('#view[data-view="stickers"][data-loaded="1"]').waitFor();
 assert.equal(reads.browse,2,'one bounded retry recovers browse 502');
 await page.evaluate(()=>{location.hash='#/library/knowledge';});
 await page.locator('#view[data-view="kb"][data-loaded="1"]').waitFor();
 assert.equal(reads.kb,2,'one bounded retry recovers truncated knowledge response');
 await page.evaluate(()=>{localStorage.removeItem('qq-console-sticker-view');location.hash='#/library/stickers';});
 await page.locator('#view[data-view="stickers"][data-loaded="1"]').waitFor();
 // compact (斗图) view by default: 96 per page, real <img> with signed absolute URLs, lazy + draggable
 assert.equal(await page.locator('[data-sticker-card]').count(),96);
 const imgs=await page.$$eval('img[data-sticker-thumb]',els=>els.map(e=>({src:e.getAttribute('src'),lazy:e.loading,drag:e.draggable})));
 assert.ok(imgs.every(i=>i.lazy==='lazy'&&i.drag===true),'every thumbnail is lazy and draggable');
 assert.ok(imgs.every(i=>/^http:\/\/127\.0\.0\.1:\d+\/api\/stickers\/file\/test-\d+\/test-\d+\.(png|gif)\?exp=\d+&sig=/.test(i.src)),'signed absolute original URLs');
 assert.ok(imgs.every(i=>!i.src.includes(TOKEN)),'console token never in DOM');
 assert.equal(await page.locator('.sticker-card .sticker-id').count(),0,'compact view hides management info');
 await page.waitForFunction(()=>document.querySelector('img[data-sticker-thumb]').complete);
 assert.ok(requested.length>0&&requested.length<=96);
 await page.locator('[data-act="sticker-page"][data-page="1"]').first().click();
 await page.waitForFunction(()=>document.querySelector('[data-sticker-card]')?.dataset.id==='test-96');
 // manage (管理) view: 48 per page, keeps the first visible item's page, survives reload
 await page.locator('[data-act="sticker-view"][data-mode="detail"]').click();
 await page.waitForFunction(()=>document.querySelectorAll('[data-sticker-card]').length===48);
 assert.equal(await page.locator('[data-sticker-card]').first().getAttribute('data-id'),'test-96');
 assert.ok(await page.locator('[data-act="sticker-tags"]').count()===48,'manage view keeps 编辑标签');
 await page.reload();
 await page.locator('#view[data-view="stickers"][data-loaded="1"]').waitFor();
 assert.equal(await page.locator('[data-act="sticker-view"][data-mode="detail"]').getAttribute('aria-pressed'),'true','view mode persisted');
 assert.deepEqual(errors,[]);
 console.log('PASS library browser: bounded GET retry, compact 96 / manage 48 pagination, signed lazy draggable <img>, view persisted; no QQ/model calls');
} finally {
 if(browser)await browser.close();server.server.closeAllConnections();await server.close();
}
