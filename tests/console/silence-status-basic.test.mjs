if(!process.env.PLAYWRIGHT_CORE_DIR||!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE){console.log('SKIP 浏览器用例：未设置 PLAYWRIGHT_CORE_DIR / PLAYWRIGHT_CHROMIUM_EXECUTABLE');process.exit(0);}
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {startFakeConsole,stopFakeConsole,DEFAULT_TOKEN} from './fake-providers.mjs';
const {default:pw}=await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_DIR+'/index.mjs').href);
const h=await startFakeConsole(), original=h.providers.overview;
let turnHealth={inflight:0,pending:0,stalled:false,state:'no-pending',lastDecision:{action:'silent',at:Date.now(),sent:0}};
h.providers.overview=async()=>({...await original(),turnHealth});
const browser=await pw.chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox','--single-process','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking']});
try{
 const page=await browser.newPage();let seq=0;
 await page.route('**/*',route=>new URL(route.request().url()).origin===h.origin?route.continue():route.abort());
 const load=async()=>{await page.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ ++seq);await page.waitForSelector('#view[data-loaded="1"]');return page.locator('#view').innerText();};
 assert.match(await load(),/模型选择沉默/);
 turnHealth={inflight:0,pending:2,stalled:true,state:'stalled'};
 assert.match(await load(),/待办停滞/);
 turnHealth={inflight:0,pending:null,stalled:false,state:'observation-failed'};
 assert.match(await load(),/待办状态读取失败/);
 console.log('PASS 3 homepage states: model silence, pending stall, observation failure');
}finally{await browser.close();await stopFakeConsole(h);}
