if(!process.env.PLAYWRIGHT_CORE_DIR||!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE){console.log('SKIP 浏览器用例：未设置 PLAYWRIGHT_CORE_DIR / PLAYWRIGHT_CHROMIUM_EXECUTABLE');process.exit(0);}
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {createContextProvider} from '../../src/console/context.js';
import {createBehaviorState} from '../../src/pipeline/behavior.js';
import fs from 'node:fs';
import path from 'node:path';
import {startFakeConsole,stopFakeConsole,DEFAULT_TOKEN,KEY_GROUP_A} from './fake-providers.mjs';
const {default:pw}=await import(pathToFileURL(path.join(process.env.PLAYWRIGHT_CORE_DIR,'index.mjs')).href);
const h=await startFakeConsole();
let data={};let actualRouteMode=false;let actualCalls=0;
const ownId='test-owned-chat';const actualProvider=createContextProvider({maps:{chat:{snapshot:()=>({sessions:{[KEY_GROUP_A]:ownId}})}},rpc:{call:async(method,args)=>{actualCalls++;assert.equal(method,'session/projections');assert.equal(args.sessionId,ownId);return {ok:true,value:{kind:'sequenced',asOfSeq:12,values:{contextPressure:{projectedTokens:123456,pressureTokens:120000,contextWindow:1000000},modelSelection:{lastUsed:{provider:'deepseek-official',model:'deepseek-flash'},next:{provider:'deepseek-official',model:'deepseek-flash'}}}}};}}});
h.providers.context={get:(key,kind)=>actualProvider.get(key,kind)};
const browser=await pw.chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox','--single-process','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--js-flags=--max-old-space-size=128']});
const c=await browser.newContext({viewport:{width:1440,height:1000},locale:'zh-CN',timezoneId:'America/New_York',colorScheme:'light'});
await c.route('**/*',async route=>{
 const u=new URL(route.request().url());if(u.origin!==h.origin)return route.abort();
 if(u.pathname==='/api/context'&&!actualRouteMode)return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({...data,key:u.searchParams.get('key'),kind:u.searchParams.get('kind')})});
 return route.continue();
});
const p=await c.newPage();const errors=[];p.on('pageerror',e=>errors.push(e.message));
let failures=0;let loadSeq=0;
function fixture(){return {ok:true,status:'available',model:{id:'deepseek-flash',provider:'deepseek-official',label:'DeepSeek-V4.1-Flash'},context:{usedTokens:54496,limitTokens:1000000,remainingTokens:945504,utilization:0.054496,metric:'current',estimated:true,source:'dsh.contextPressure',observedAt:null,limitSource:'effective',pending:false},compaction:{status:'unknown',observedAt:null},notices:[{code:'observation_time_unknown',severity:'warn'},{code:'context_snapshot_non_atomic',severity:'info'},{code:'context_capacity_combined_window',severity:'info'}]};}
async function load(d){data=d;await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/conversations/context');await p.waitForSelector('[data-context-field="used"]');}
async function check(name,fn){try{await fn();console.log('PASS '+name);}catch(e){failures++;console.log('FAIL '+name+': '+e.message);}}
try{
 await check('REFERENCE must not manufacture percentage or gauge from declared capacity',async()=>{const d=fixture();d.context.limitSource='adapter-declaration';d.context.remainingTokens=null;d.context.utilization=null;await load(d);assert.equal(await p.locator('[data-gauge-fill]').count(),0);assert.equal((await p.locator('.gauge-percent').innerText()).includes('%'),false);});
 await check('Structured backend notices are rendered as actionable Chinese',async()=>{await load(fixture());const t=await p.locator('#view').innerText();assert.match(t,/没有提供采样时间/);assert.match(t,/并非同一次请求/);});
 await check('Pending sample does not imply model currently running',async()=>{const d=fixture();d.status='pending';Object.assign(d.context,{usedTokens:null,remainingTokens:null,utilization:null,metric:'unknown',pending:true});await load(d);assert.match(await p.locator('[data-context-field="status"]').innerText(),/等待.*采样/);assert.doesNotMatch(await p.locator('[data-context-panel]').innerText(),/有进行中的模型请求|请求进行中/);});
 await check('Flat navigation shows every page without toggles and legacy config links land in the settings center',async()=>{await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN));await p.waitForSelector('#view[data-loaded="1"]');assert.equal(await p.locator('[data-nav-section]').count(),0);assert.equal(await p.locator('#sidebar .nav-group-title').count(),6);await p.locator('.nav-link[data-view="memory"]').click();await p.waitForSelector('#view[data-view="memory"][data-loaded="1"]');assert.equal(await p.locator('.nav-link[aria-current="page"]').getAttribute('data-view'),'memory');await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'#/runtime/allow');await p.waitForSelector('#view[data-view="settings"][data-loaded="1"]');assert.equal(await p.evaluate(()=>location.hash),'#/settings/scope');assert.equal(await p.locator('.set-tab.is-on').getAttribute('data-section-tab'),'scope');});
 await check('Overview shows truthful operational metrics and context feature entry',async()=>{await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN));await p.waitForSelector('#view[data-view="overview"][data-loaded="1"]');assert.equal(await p.locator('.operations-hero').count(),1);assert.equal(await p.locator('.metric-rail .metric-tile').count(),4);assert.equal(await p.locator('.context-feature[href="#/conversations/context"]').count(),1);});
 await check('Actual authenticated context route renders backend projection without interception',async()=>{actualRouteMode=true;await load(fixture());assert.match(await p.locator('[data-context-field="used"]').innerText(),/123,456/);assert.match(await p.locator('#view').innerText(),/没有提供采样时间/);assert.equal(actualCalls,1);actualRouteMode=false;});
 await check('Tablet and phone keep the drawer closed and content within viewport',async()=>{await p.emulateMedia({reducedMotion:'reduce'});for(const width of [768,390]){await p.setViewportSize({width,height:844});await load(fixture());await p.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector('.main')).marginLeft)===0);const box=await p.locator('#sidebar').boundingBox();assert.ok(box.x+box.width<=1);const card=await p.locator('#view>.card').first().boundingBox();assert.ok(card.x+card.width<=width+1,JSON.stringify(card));}await p.setViewportSize({width:1440,height:1000});});
 await check('No-session retirement report must not show reset success',async()=>{h.providers.sessions.reset=async()=>({retired:false,reason:'no-session'});await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/conversations/sessions');await p.waitForSelector('[data-act="reset-session"]');await p.locator('[data-act="reset-session"]').first().click();await p.locator('#confirm-ok').click();await p.waitForSelector('#toast.show');assert.match(await p.locator('#toast').innerText(),/没有映射|无需重置/);});
 await check('Denied correction must never display success',async()=>{h.providers.social.correct=async()=>({status:'denied',code:'SENSITIVE_CONTENT',persisted:false});await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/memory/members');await p.waitForSelector('#skm-correct');await p.fill('#skm-key',KEY_GROUP_A);await p.fill('#skm-user','30001');await p.fill('#skm-correct','测试更正');await p.locator('[data-act="social-correct"]').click();await p.waitForSelector('#toast.show');assert.match(await p.locator('#toast').innerText(),/拒绝|未执行/);});
 await check('Unpersisted forget result and deferred cleanup are explicit',async()=>{h.providers.social.forget=async()=>({status:'forgotten',forgotten:[],persisted:false,cleanup:{deferred:true,acked:false}});await p.locator('[data-act="social-forget"]').click();await p.locator('#confirm-ok').click();await p.waitForFunction(()=>document.querySelector('#toast').textContent.includes('遗忘'));const t=await p.locator('#toast').innerText();assert.match(t,/未持久化/);assert.match(t,/清理待完成/);});
 await check('QQ account capability text distinguishes sourced policy from official limitation',async()=>{const original=h.providers.social.status;h.providers.social.status=()=>({...original(),platform:{platform:'qq-account',proactivePush:'supported-qq-account',arbitraryColdPush:false,sourcedProactive:true,passiveWindowFollowup:'supported-sourced-due-followup'}});try{await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/memory/social');await p.waitForSelector('#view[data-loaded="1"]');const t=await p.locator('#view').innerText();assert.match(t,/普通 QQ 账号/);assert.match(t,/运行策略：需要真实来源/);assert.match(t,/没有新消息/);assert.doesNotMatch(t,/官方通道不支持任意冷启动推送/);}finally{h.providers.social.status=original;}});
 await check('QQ account initiative view reports sourced out-of-window support',async()=>{const original=h.providers.social.initiative;h.providers.social.initiative=()=>({...original(),platform:{platform:'qq-account',proactivePush:'supported-qq-account',arbitraryColdPush:false,sourcedProactive:true,passiveWindowFollowup:'supported-sourced-due-followup'}});try{await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/memory/initiative');await p.waitForSelector('#view[data-loaded="1"]');const t=await p.locator('#view').innerText();assert.match(t,/不依赖新消息窗口/);assert.match(t,/真实来源/);}finally{h.providers.social.initiative=original;}});
 await check('设置中心可保存、刷新及关闭外部引擎额度回退，并显示服务端报告的恢复时间', async () => {
   const behavior = createBehaviorState();
   behavior.update({groupChatEngine: 'codex', imageEngine: 'codex'});
   let quotaActive = false;
   const retryAt = Date.parse('2026-11-24T16:05:00Z');
   const read = () => {
     const settings = behavior.get();
     const active = settings.codexQuotaFallbackToDsh && quotaActive;
     return {...settings, codexQuotaFallbackStatus: {active, retryAt: active ? retryAt : null}, claudeQuotaFallbackStatus: {active: false, retryAt: null}};
   };
   h.providers.behavior = {get: read, update(patch) { behavior.update(patch); return read(); }};
   const open = async () => { await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'#/settings/engines'); await p.reload(); await p.waitForSelector('#view[data-view="settings"][data-loaded="1"]'); };
   await open();
   const toggle = p.getByRole('switch', {name: /Codex.*Claude.*额度.*DSH/});
   const status = p.locator('[data-quota-status]');
   const save = p.locator('[data-act="save-settings"]');
   assert.equal(await toggle.count(), 1);
   assert.equal(await toggle.isChecked(), false);
   assert.match(await status.innerText(), /关闭/);
   await toggle.check();
   await save.click();
   await p.waitForSelector('[data-save-bar]', {state: 'hidden'});
   assert.equal(behavior.get().codexQuotaFallbackToDsh, true);
   quotaActive = true;
   await open();
   assert.equal(await toggle.isChecked(), true);
   assert.match(await status.innerText(), /DSH.*11:05/);
   await toggle.uncheck();
   await save.click();
   await p.waitForSelector('[data-save-bar]', {state: 'hidden'});
   assert.match(await status.innerText(), /关闭/);
   assert.equal(behavior.get().codexQuotaFallbackToDsh, false);
   await open();
   assert.equal(await toggle.isChecked(), false);
   assert.equal(await p.locator('.seg-opt[data-setting="behavior.groupChatEngine"][aria-checked="true"]').getAttribute('data-value'), 'codex');
   assert.equal(await p.locator('.seg-opt[data-setting="behavior.imageEngine"][aria-checked="true"]').getAttribute('data-value'), 'codex');
 });
 await check('设置中心切换到 Claude：模型与思考强度只提交改动字段，密钥只写且只回显脱敏状态', async () => {
   const behavior = createBehaviorState();
   const patches = [];
   let key = {configured: false, source: null, hint: null};
   const read = () => ({...behavior.get(), claude: {backend: key.configured ? 'api' : 'subscription', cliInstalled: true, apiKey: key, subscriptionLimit: null}});
   h.providers.behavior = {get: read, update(patch) { patches.push(patch); behavior.update(patch); return read(); }};
   h.providers.claude = {saveKey(apiKey) { key = apiKey ? {configured: true, source: 'console', hint: apiKey.slice(0, 7) + '…' + apiKey.slice(-4)} : {configured: false, source: null, hint: null}; return read().claude; }};
   await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'#/settings/engines');
   await p.waitForSelector('#view[data-view="settings"][data-loaded="1"]');
   await p.click('.seg-opt[data-setting="behavior.groupChatEngine"][data-value="claude"]');
   await p.click('.seg-opt[data-setting="behavior.claudeModel"][data-value="claude-sonnet-5-5"]');
   await p.click('.seg-opt[data-setting="behavior.claudeEffort"][data-value="xhigh"]');
   assert.match(await p.locator('[data-save-summary]').innerText(), /3 项/);
   await p.click('[data-act="save-settings"]');
   await p.waitForSelector('[data-save-bar]', {state: 'hidden'});
   assert.deepEqual(patches.at(-1), {groupChatEngine: 'claude', claudeModel: 'claude-sonnet-5-5', claudeEffort: 'xhigh'});
   assert.match(await p.locator('.engine-card[data-engine="claude"]').innerText(), /群聊/);
   const secret = 'sk-ant-api03-' + 'x'.repeat(40) + 'WXYZ';
   await p.fill('#claude-key', secret);
   await p.click('[data-act="claude-key-save"]');
   await p.waitForFunction(() => document.querySelector('.engine-card[data-engine="claude"]')?.innerText.includes('已配置'));
   const html = await p.content();
   assert.ok(!html.includes(secret), 'the key must never be rendered back');
   assert.match(await p.locator('.engine-card[data-engine="claude"]').innerText(), /WXYZ/);
 });
 await check('设置中心切换到 Gemini 4（Antigravity / API 密钥）并可在人格页开关 Gemini 彩蛋', async () => {
   const behavior = createBehaviorState();
   const patches = [];
   let key = {configured: false, source: null, hint: null};
   let limit = {
     status: 'allowed',
     observedAt: Date.now(),
     windows: {
       five_hour: {utilization: 0.32, remaining: 0.68, resetsAt: Math.floor(Date.parse('2026-11-28T11:00:30Z') / 1000), status: 'allowed'},
       seven_day: {utilization: 0.09, remaining: 0.91, resetsAt: Math.floor(Date.parse('2026-12-05T06:00:30Z') / 1000), status: 'allowed'},
     },
   };
   const read = () => {
     const s = behavior.get();
     const backend = s.geminiBackend === 'subscription' ? 'subscription' : s.geminiBackend === 'api' ? 'api' : (key.configured ? 'api' : 'subscription');
     return {
       ...s,
       gemini: {backend, apiKey: key, cliInstalled: true, lastSlug: 'gemini-4-neon-high', lastUsage: null, observedAt: Date.now(), subscriptionLimit: limit},
       geminiQuotaFallbackStatus: {active: false, retryAt: null},
     };
   };
   h.providers.behavior = {get: read, update(patch) { patches.push(patch); behavior.update(patch); return read(); }};
   h.providers.gemini = {
     saveKey(apiKey) {
       key = apiKey ? {configured: true, source: 'console', hint: apiKey.slice(0, 6) + '…' + apiKey.slice(-4)} : {configured: false, source: null, hint: null};
       return read().gemini;
     },
     async refreshQuota() {
       limit = {
         status: 'allowed',
         observedAt: Date.now(),
         windows: {
           five_hour: {utilization: 0.45, remaining: 0.55, resetsAt: Math.floor(Date.parse('2026-11-28T11:00:30Z') / 1000), status: 'allowed'},
           seven_day: {utilization: 0.10, remaining: 0.90, resetsAt: Math.floor(Date.parse('2026-12-05T06:00:30Z') / 1000), status: 'allowed'},
         },
       };
       return read().gemini;
     },
   };
   await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/settings/engines');
   await p.waitForSelector('#view[data-view="settings"][data-loaded="1"]');
   await p.click('.seg-opt[data-setting="behavior.groupChatEngine"][data-value="gemini"]');
   await p.click('.seg-opt[data-setting="behavior.geminiBackend"][data-value="api"]');
   await p.click('.seg-opt[data-setting="behavior.geminiModel"][data-value="gemini-4-hydrogen"]');
   await p.click('.seg-opt[data-setting="behavior.geminiEffort"][data-value="xhigh"]');
   await p.click('[data-act="save-settings"]');
   await p.waitForSelector('[data-save-bar]', {state: 'hidden'});
   assert.deepEqual(patches.at(-1), {groupChatEngine: 'gemini', geminiBackend: 'api', geminiModel: 'gemini-4-hydrogen', geminiEffort: 'xhigh'});
   const gCard = await p.locator('.engine-card[data-engine="gemini"]').innerText();
   assert.match(gCard, /群聊/);
   assert.match(gCard, /agy 命令可用/);
   assert.match(gCard, /5 小时窗口/);
   assert.match(gCard, /32%/);
   assert.match(gCard, /剩余 68%/);
   assert.match(gCard, /7 天窗口/);
   await p.click('[data-act="gemini-quota-refresh"]');
   await p.waitForFunction(() => document.querySelector('.engine-card[data-engine="gemini"]')?.innerText.includes('45%'));
   assert.match(await p.locator('.engine-card[data-engine="gemini"]').innerText(), /剩余 55%/);
   const gSecretKey = 'AIzaSy' + 'g'.repeat(28) + 'WXYZ';
   await p.fill('#gemini-key', gSecretKey);
   await p.click('[data-act="gemini-key-save"]');
   await p.waitForFunction(() => document.querySelector('.engine-card[data-engine="gemini"]')?.innerText.includes('已配置'));
   const gHtml = await p.content();
   assert.ok(!gHtml.includes(gSecretKey), 'the Gemini API key must never be rendered back');
   assert.match(await p.locator('.engine-card[data-engine="gemini"]').innerText(), /WXYZ/);
   await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN)+'&case='+ (++loadSeq)+'#/settings/persona');
   await p.waitForSelector('#view[data-view="settings"][data-loaded="1"]');
   const gSecret = p.getByRole('switch', {name: /Gemini 哈基米猫娘彩蛋/});
   assert.equal(await gSecret.count(), 1);
   await gSecret.check();
   await p.click('[data-act="save-settings"]');
   await p.waitForSelector('[data-save-bar]', {state: 'hidden'});
   assert.equal(behavior.get().geminiSecretEnabled, true);
 });
 const shots=process.env.CONSOLE_SHOT_DIR;
 if(shots){fs.mkdirSync(shots,{recursive:true});await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN));await p.waitForSelector('#view[data-view="overview"][data-loaded="1"]');for(const theme of ['light','dark']){await p.evaluate(t=>{document.documentElement.dataset.theme=t;localStorage.setItem('qq-console-theme',t);},theme);await p.screenshot({path:path.join(shots,'main-overview-desktop-'+theme+'.png'),fullPage:true,animations:'disabled'});}await load(fixture());await p.evaluate(()=>document.documentElement.dataset.theme='light');await p.screenshot({path:path.join(shots,'main-context-desktop-light.png'),fullPage:true,animations:'disabled'});await p.setViewportSize({width:390,height:844});await p.waitForFunction(()=>document.documentElement.clientWidth===390);await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));await p.screenshot({path:path.join(shots,'main-context-mobile-light.png'),fullPage:true,animations:'disabled'});const width=await p.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:innerWidth}));assert.ok(width.scroll<=width.client+1,JSON.stringify(width));await p.goto(h.url+'?token='+encodeURIComponent(DEFAULT_TOKEN));await p.waitForSelector('#view[data-loaded="1"]');await p.screenshot({path:path.join(shots,'main-overview-mobile-light.png'),fullPage:true,animations:'disabled'});}
 assert.deepEqual(errors,[]);
}finally{await browser.close();await stopFakeConsole(h);}
console.log(JSON.stringify({failures,checks:13}));process.exitCode=failures?1:0;
