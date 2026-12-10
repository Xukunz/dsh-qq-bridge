import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { apply } from '../../plugins/qq-intent-guard.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshPackagesDir } from '../../scripts/dsh-tool-names.mjs';
const native = name => import(pathToFileURL(path.join(dshPackagesDir(), name, 'lib/index.js')));
const [{Context},{default:ToolRuntime},{createScope}] = await Promise.all([native('cordis'),native('dsh-tools'),native('dsh-scope')]);
function setup(mode='native'){
 const root=new Context();root.provide('systemPrompt',{tools(){},section(){},getSectionOrder(){return 0;}});root.provide('ptcRuntime',{language:'typescript'});new ToolRuntime(root,{mode});
 const intentKey={},chatKey={},intent=createScope(root,intentKey),chat=createScope(root,chatKey);let executed=0;
 const def=name=>({name,description:'D1 fixture',parameters:{type:'object',properties:{}},output:{schema:{type:'string'},render:value=>value},execute:async()=>{executed++;return 'fixture result';}});
 const off=root.tools.register(def('mcp__web-safe__web_search'));
 return {root,intentKey,chatKey,intent,chat,def,executed:()=>executed,close:async()=>{off();await intent.dispose();await chat.dispose();}};
}
test('INTENTGUARD-01 actual ToolRuntime hides classifier tools without affecting chat scope',async()=>{
 const h=setup();try{apply(h.intent.ctx);eq(h.root.tools.wireSchemas(h.intentKey).schemas.map(t=>t.name),[]);eq(h.root.tools.wireSchemas(h.chatKey).schemas.map(t=>t.name),['mcp__web-safe__web_search']);ok(h.root.tools.guardReason({agent:h.intentKey,name:'mcp__web-safe__web_search'}));eq(h.root.tools.guardReason({agent:h.chatKey,name:'mcp__web-safe__web_search'}),undefined);}finally{await h.close();}
});
test('INTENTGUARD-02 native execution guard blocks later local registration and leaves chat execution available',async()=>{
 const h=setup();let off;try{apply(h.intent.ctx);off=h.intent.ctx.tools.register(h.def('dynamic_scope_tool'));const denied=await h.root.tools.execute({name:'dynamic_scope_tool',arguments:{},agent:h.intentKey,callId:'classifier-test',signal:new AbortController().signal});eq(h.executed(),0);eq(denied.isError,true,'classifier local tool must be denied');const allowed=await h.root.tools.execute({name:'mcp__web-safe__web_search',arguments:{},agent:h.chatKey,callId:'chat-test',signal:new AbortController().signal});eq(h.executed(),1);eq(allowed.isError,false);eq(allowed.value,'fixture result');}finally{off?.();await h.close();}
});
test('INTENTGUARD-03 unscoped registration fails before any global execution guard is installed',async()=>{
 const h=setup();try{await rejects(()=>apply(h.root),e=>String(e.message).includes('scoped context'));eq(h.root.tools.guardReason({agent:h.chatKey,name:'mcp__web-safe__web_search'}),undefined);}finally{await h.close();}
});
test('INTENTGUARD-04 classifier has no run_code presentation even beside a PTC or both-mode chat agent',async()=>{
 for(const mode of ['ptc','both']){const h=setup(mode);try{apply(h.intent.ctx);eq(h.root.tools.wireSchemas(h.intentKey).schemas.map(t=>t.name),[]);ok(h.root.tools.wireSchemas(h.chatKey).schemas.some(t=>t.name==='run_code'));eq(h.root.tools.modeFor(h.chatKey),mode);ok(h.root.tools.guardReason({agent:h.intentKey,name:'run_code'}));eq(h.root.tools.guardReason({agent:h.chatKey,name:'run_code'}),undefined);}finally{await h.close();}}
});
await runAll();
