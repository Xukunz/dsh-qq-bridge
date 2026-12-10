// One local browser smoke: real console + real companion runtime, no QQ/model calls.
import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {pathToFileURL} from 'node:url';
import {createFakeProviders,createFixtureState} from './fake-providers.mjs';
import {createConsoleServer} from '../../src/console/server.js';
import {createSocialRuntime} from '../../src/social/runtime.js';
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_CORE_DIR?path.join(process.env.PLAYWRIGHT_CORE_DIR,'index.mjs'):'/home/xukunz/桌面/reputation-management/plugin/node/node_modules/playwright-core/index.mjs'));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'companion-browser-')),runtime=createSocialRuntime({config:{social:{enabled:true,stateDir:tmp,initiative:{enabled:true}},dsh:{sessionCwd:tmp}}});
const providers=createFakeProviders(createFixtureState());providers.companion={get:()=>runtime.companionSettings(),update:b=>runtime.updateCompanionSettings(b)};
const server=createConsoleServer({config:{console:{host:'127.0.0.1',port:0,token:'companion-browser-token'}},providers});
let browser;
try{
 const {port}=await server.listen();browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||'/home/xukunz/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell',args:['--no-sandbox']});
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto('http://127.0.0.1:'+port+'/?token=companion-browser-token#/memory/companion');
 await page.locator('#cp-memoryTopK').waitFor();assert.equal(await page.locator('#cp-catalog-results article').count(),40);
 await page.locator('#cp-memoryTopK').fill('2');await page.locator('[data-act="save-companion"]').click();
 await page.waitForFunction(()=>document.querySelector('[data-save-state]')?.dataset.state==='saved');assert.equal(runtime.companionSettings().settings.memoryTopK,2);
 await page.reload();await page.locator('#cp-memoryTopK').waitFor();assert.equal(await page.locator('#cp-memoryTopK').inputValue(),'2');
 await page.locator('#cp-search').fill('embedding');assert.ok(await page.locator('#cp-catalog-results article').count()>0);assert.equal(await page.locator('#cp-catalog-results input').count(),0);
 await page.locator('#cp-plugin').selectOption('private');assert.equal(await page.locator('#cp-catalog-results article').count(),0);
 await page.locator('#cp-search').fill('');await page.locator('#cp-plugin').selectOption('');
 await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:'/tmp/companion-console-desktop.png'});
 await page.setViewportSize({width:390,height:844});await page.waitForFunction(()=>document.querySelector('#sidebar').getBoundingClientRect().right<=1);await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:'/tmp/companion-console-mobile.png'});
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'mobile must not overflow');
 assert.deepEqual(errors,[]);console.log('PASS companion console browser: load, real save, reload, search/filter, read-only catalog, narrow viewport, no script errors');
}finally{if(browser)await browser.close();server.server.closeAllConnections();await server.close();fs.rmSync(tmp,{recursive:true,force:true});}
