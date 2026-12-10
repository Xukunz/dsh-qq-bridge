// P6-AUDIT-CLOSE-01..08：bridge.stop() 必须在返回前排空并关闭**自己的**审计资源。
//
// 背景（T3-JOURNAL-ENCODER-VERIFY-06 Phase A 整改授权）：诊断发现 bridge.stop() 从不关闭
// createLogger 建立的 audit WriteStream——bridge 构造时已持有该 fd，stop() 返回后 fd 仍然打开，
// 缓冲区也未保证落盘。这是**资源所有权缺口**：谁打开谁关闭。
//
// 本夹具只测真实行为，不依赖产品内部结构：
//   · fd 观测走 /proc/self/fd（内核视角，非产品自报状态）
//   · 落盘/脱敏观测走真实审计文件字节
//   · 未启动的 bridge（从未 start()）同样必须可安全 stop()
//   · stop() 可重复调用，close 幂等
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { createLogger } from '../../src/log.js';

const persona = path.resolve(import.meta.dirname, '../../persona/鲸鱼娘/persona.md');

/** 内核视角：当前进程仍持有的、指向该审计文件的文件描述符。 */
function openAuditFds(auditPath) {
  const found = [];
  let names = [];
  try { names = fs.readdirSync('/proc/self/fd'); } catch { return { supported: false, fds: [] }; }
  for (const name of names) {
    let link = '';
    try { link = fs.readlinkSync(path.join('/proc/self/fd', name)); } catch { continue; }
    const clean = link.replace(/ \(deleted\)$/u, '');
    if (clean === auditPath) found.push(Number(name));
  }
  return { supported: true, fds: found.sort((a, b) => a - b) };
}

async function withBridge(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-close-'));
  const auditPath = path.join(dir, 'audit.log');
  const payload = {
    catalogFile: '',
    onebot: { accessToken: 'test-out', inboundToken: 'test-in', selfId: '10001', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: false, pathMap: {} },
    dsh: { sessionCwd: path.join(dir, 'sessions') },
    log: { auditPath },
    voice: { personaFile: persona, personaFallbackFile: persona },
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(payload));
  const streams = [];
  const realCreateWriteStream = fs.createWriteStream;
  fs.createWriteStream = function (p, opts) {
    const s = realCreateWriteStream.call(this, p, opts);
    if (String(p) === auditPath) streams.push(s);
    return s;
  };
  let bridge;
  try {
    bridge = await createBridge({
      configPath: path.join(dir, 'config.json'),
      env: {},
      deps: {
        turnRunner: async () => { throw Error('no bot model allowed'); },
        history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
        health: async () => ({ ok: true }),
      },
    });
    await run({ bridge, dir, auditPath, streams });
  } finally {
    fs.createWriteStream = realCreateWriteStream;
    try { await bridge?.stop(); } catch { /* the assertions below already observed stop() */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep evidence if removal is contested */ }
  }
}

const opened = (stream) => new Promise((resolve) => {
  if (stream.destroyed || stream.closed) return resolve();
  if (typeof stream.pending === 'boolean' && stream.pending === false) return resolve();
  stream.once('open', resolve);
  stream.once('close', resolve);
  setTimeout(resolve, 2000);
});

test('AUDIT-CLOSE-01 bridge construction opens exactly one audit stream on its own audit path', async () => {
  await withBridge(async ({ streams, auditPath }) => {
    eq(streams.length, 1);
    eq(streams[0].path ?? auditPath, auditPath);
  });
});

test('AUDIT-CLOSE-02 the audit descriptor is held by this process before stop()', async () => {
  await withBridge(async ({ streams, auditPath }) => {
    await opened(streams[0]);
    const held = openAuditFds(auditPath);
    ok(held.supported, '/proc/self/fd must be readable on this platform');
    ok(held.fds.length >= 1, 'audit descriptor must be held while the bridge is alive');
  });
});

test('AUDIT-CLOSE-03 stop() releases the audit descriptor it owns (never-started bridge)', async () => {
  await withBridge(async ({ bridge, streams, auditPath }) => {
    await opened(streams[0]);
    await bridge.stop();
    const held = openAuditFds(auditPath);
    ok(held.supported, '/proc/self/fd must be readable on this platform');
    eq(held.fds, []);
  });
});

test('AUDIT-CLOSE-04 stop() ends the audit stream (close, not merely flushed)', async () => {
  await withBridge(async ({ bridge, streams }) => {
    await opened(streams[0]);
    await bridge.stop();
    eq(streams[0].closed, true);
  });
});

test('AUDIT-CLOSE-05 stop() drains buffered audit bytes to disk before returning', async () => {
  await withBridge(async ({ bridge, auditPath, streams }) => {
    await opened(streams[0]);
    const probe = {
      existsAfterConstruct: fs.existsSync(auditPath),
      streamPendingAfterConstruct: streams[0].pending,
    };
    bridge.log.audit('audit-close.fixture', { marker: 'drain-probe-0001', count: 7 });
    probe.existsAfterAuditWrite = fs.existsSync(auditPath);
    probe.streamPendingAfterWrite = streams[0].pending;
    await bridge.stop();
    probe.existsAfterStop = fs.existsSync(auditPath);
    probe.streamClosedAfterStop = streams[0].closed;
    probe.fdsAfterStop = openAuditFds(auditPath);
    if (!probe.existsAfterStop) {
      throw new Error('audit file never materialised on disk: ' + JSON.stringify(probe));
    }
    const text = fs.readFileSync(auditPath, 'utf8');
    if (!text.includes('drain-probe-0001')) {
      throw new Error('audit bytes not drained by stop(): ' + JSON.stringify({ ...probe, textLength: text.length }));
    }
    ok(text.includes('audit-close.fixture'), 'audit event name must survive');
  });
});

test('AUDIT-CLOSE-06 audit payload and the documented redaction contract survive the close path', async () => {
  await withBridge(async ({ bridge, auditPath, streams }) => {
    await opened(streams[0]);
    // Redaction contract of src/log.js (REDACT_RULES + explicit secrets): explicit configured
    // secrets, 32+ hex, 32+ token-ish runs, base64:// payloads and dsh-auth cookies.
    bridge.log.audit('audit-close.redaction', {
      marker: 'redaction-probe-0002',
      configuredSecret: 'test-out',
      hex: '0123456789abcdef0123456789abcdef',
      tokenish: 'a'.repeat(40),
      base64: 'base64://' + 'A'.repeat(40),
      cookie: 'dsh-auth-session=v1.abcdef0123456789',
    });
    await bridge.stop();
    ok(fs.existsSync(auditPath), 'audit file must exist after stop()');
    const text = fs.readFileSync(auditPath, 'utf8');
    ok(text.includes('redaction-probe-0002'), 'non-secret payload must be preserved');
    ok(text.includes('audit-close.redaction'), 'audit event name must be preserved');
    ok(text.includes('"kind":"audit'), 'audit kind envelope must be preserved');
    ok(!text.includes('test-out'), 'configured secret must stay redacted after close');
    ok(!text.includes('0123456789abcdef0123456789abcdef'), '32-hex secret must stay redacted after close');
    ok(!text.includes('a'.repeat(40)), 'long token-ish value must stay redacted after close');
    ok(!text.includes('base64://' + 'A'.repeat(40)), 'base64 payload must stay redacted after close');
    ok(!text.includes('dsh-auth-session=v1.abcdef0123456789'), 'dsh-auth cookie must stay redacted after close');
    ok(text.includes('[redacted:secret]'), 'configured secret must use the documented placeholder');
  });
});

test('AUDIT-CLOSE-07 stop() on a never-started bridge resolves without throwing', async () => {
  await withBridge(async ({ bridge }) => {
    let threw = null;
    try { await bridge.stop(); } catch (error) { threw = error; }
    eq(threw, null);
  });
});

test('AUDIT-CLOSE-08 repeated stop() is safe and close is idempotent', async () => {
  await withBridge(async ({ bridge, streams, auditPath }) => {
    await opened(streams[0]);
    await bridge.stop();
    await bridge.stop();
    eq(streams[0].closed, true);
    eq(openAuditFds(auditPath).fds, []);
  });
});


// These cases catch successful close() resolution before the real audit fd is released.
// Only fs.close completion is gated; writes, the stream and the descriptor are real.
async function withPendingAuditClose(run) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'audit-close-gated-')),auditPath=path.join(dir,'audit.log');
 let stream,release=()=>{},enteredResolve;
 const entered=new Promise(resolve=>{enteredResolve=resolve;});
 const original=fs.createWriteStream,realClose=fs.close;
 let logger;
 try {
  fs.createWriteStream=(file,options)=>stream=original(file,{...options,fs:{...fs,close(fd,callback){
   let released=false;release=()=>{if(!released){released=true;realClose(fd,callback);}};enteredResolve();
  }}});
  logger=createLogger({auditPath});
 } finally {fs.createWriteStream=original;}
 // An observer keeps intentional dependency errors from becoming unrelated uncaught errors.
 // Tests still require logger.close() itself to reject those errors.
 stream.on('error',()=>{});
 await new Promise(resolve=>stream.once('open',resolve));
 logger.audit('audit-close.gated',{marker:'actual-buffered-bytes'});
 await new Promise((resolve,reject)=>stream.write('',error=>error?reject(error):resolve()));
 const closed=new Promise(resolve=>stream.once('close',resolve));
 const bounded=async(promise)=>{
  let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('audit close gate did not settle')),2000);})]);}
  finally{clearTimeout(timer);}
 };
 try {await run({logger,stream,auditPath,entered:()=>bounded(entered),closed:()=>bounded(closed),release:()=>release()});}
 finally {stream.destroy();await bounded(entered);release();await bounded(closed);await logger.close().catch(()=>{});}
}
const observeSettlement=promise=>{
 const state={settled:false};promise.then(()=>{state.settled=true;},()=>{state.settled=true;});return state;
};
const closeTurn=()=>new Promise(resolve=>setImmediate(resolve));

test('AUDIT-CLOSE-09 destroyed audit stream waits for actual fd close and reports incomplete drain',async()=>{
 await withPendingAuditClose(async({logger,stream,auditPath,entered,closed,release})=>{
  stream.destroy();await entered();
  const pending=logger.close(),state=observeSettlement(pending);
  await closeTurn();
  eq(stream.destroyed,true);eq(stream.closed,false);ok(openAuditFds(auditPath).fds.length>0);
  eq(state.settled,false,'destroyed does not mean the fd is closed');
  release();await closed();await rejects(()=>pending,'ERR_STREAM_PREMATURE_CLOSE');
  eq(openAuditFds(auditPath).fds,[]);
 });
});
test('AUDIT-CLOSE-10 audit write error is rejected only after the actual fd has closed',async()=>{
 await withPendingAuditClose(async({logger,stream,auditPath,entered,closed,release})=>{
  const failure=Object.assign(Error('fixture audit write failed'),{code:'EIO'});
  stream.destroy(failure);
  const pending=logger.close(),state=observeSettlement(pending);
  await entered();await closeTurn();
  eq(state.settled,false,'an error event cannot establish fd closure');
  ok(openAuditFds(auditPath).fds.length>0);
  release();await closed();await rejects(()=>pending,error=>error===failure);
  eq(openAuditFds(auditPath).fds,[]);
 });
});
test('AUDIT-CLOSE-11 finished audit writes still wait for the actual fd close',async()=>{
 await withPendingAuditClose(async({logger,stream,auditPath,entered,closed,release})=>{
  const pending=logger.close(),state=observeSettlement(pending);
  await entered();await closeTurn();
  eq(stream.writableFinished,true);eq(stream.closed,false);eq(state.settled,false);
  ok(fs.readFileSync(auditPath,'utf8').includes('actual-buffered-bytes'));
  release();await closed();await pending;
  eq(openAuditFds(auditPath).fds,[]);
 });
});
test('AUDIT-CLOSE-12 already closed failed audit stream cannot report successful drain',async()=>{
 await withPendingAuditClose(async({logger,stream,auditPath,entered,closed,release})=>{
  const failure=Object.assign(Error('fixture earlier audit failure'),{code:'EIO'});
  stream.destroy(failure);await entered();release();await closed();
  await rejects(()=>logger.close(),error=>error===failure);
  eq(openAuditFds(auditPath).fds,[]);
 });
});

await runAll();
