// DSH 会话映射与生命周期（api-spec §4.2/§6）。
//
// 每个 QQ 会话（group:<id>/private:<id>）对应一个 DSH 会话；映射与**权限元数据**落
// `state/sessions.json`：`{ sessions: {key: sessionId}, sessionPolicies: {key: "[mode,preset,owner]"} }`。
// 元数据一变就退役重建（而不是就地改权限）。
//
// 三条不变量：
//   1. **fail-closed 建会话**：拿不到 agentPreset 就拒绝建会话，绝不回退到默认 preset
//      （默认 preset 带 bash/文件工具，等于把宿主机交给群里）。
//   2. 退役三步曲顺序固定：清 inbox → cancel → archive；前两步容忍 not-found。
//   3. `sessions.json` 读坏 → **只读不写**（绝不把一次截断变成永久丢映射）。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { requestStopped } from '../pipeline/request-controls.js';
import { BridgeError } from '../errors.js';

const POLICY_MODE = 'chat'; // 桥接目前只有一种模式；保留元组位置以便后续扩展

export function policyOf(preset, owner = null) {
  return JSON.stringify([POLICY_MODE, preset ?? '', owner]);
}

/** 从投影值里取待处理项 id（api-spec §4.2：values.inbox{next-turn[],next-step[]}）。 */
export function inboxItemIds(projections) {
  const values = projections?.values ?? projections;
  const inbox = values?.inbox;
  if (inbox === undefined || inbox === null) return [];
  const ids = [];
  for (const boundary of ['next-turn', 'next-step']) {
    const list = inbox[boundary];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new BridgeError('DSH_PROTOCOL_MISMATCH', 'inbox 形状不符（期望 next-turn/next-step 数组）');
    for (const item of list) {
      if (typeof item?.id !== 'string' || !item.id) {
        throw new BridgeError('DSH_PROTOCOL_MISMATCH', 'inbox 项缺少可用的 id（清不掉队列就不能退役）');
      }
      ids.push(item.id);
    }
  }
  return ids;
}

/**
 * @param {{rpc:object, stream:object, config:object, log:object, statePath?:string, now?:Function}} deps
 */
export function createDshSessions(deps) {
  const { rpc, stream, config, log } = deps;
  const statePath = deps.statePath ?? path.join(config.dsh.sessionCwd, '..', 'sessions.json');
  const now = deps.now ?? (() => Date.now());
  const preset = config.dsh.agentPreset;

  let state = { sessions: {}, sessionPolicies: {} };
  let writable = true;
  const transientSessions = new Map(); // one read-only transcript turn per serialized room, never restored as room history
  const reverse = new Map(); // sessionId -> key
  const quarantined = new Map(); // Strict cleanup starts before its first remote await.
  const retirements = new Map(); // Concurrent callers share cleanup without weakening it.
  const pending = new Map(); // key -> [{text, requestId}]
  const queueMax = config.send.queueMax ?? 50;
  const poisonMaxAttempts = deps.poisonMaxAttempts ?? 3;
  let workspaceId = null;
  let dropped = 0;

  function load() {
    if (!fs.existsSync(statePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || typeof parsed.sessions !== 'object') {
        throw new Error('sessions.json 形状不符');
      }
      state = { sessions: parsed.sessions ?? {}, sessionPolicies: parsed.sessionPolicies ?? {} };
      for (const [key, sessionId] of Object.entries(state.sessions)) {
        if (typeof sessionId === 'string' && sessionId) reverse.set(sessionId, key);
      }
      ensurePermissions();
    } catch (err) {
      writable = false;
      log?.error?.('dsh.sessions.load-failed', { statePath, error: err?.message ?? String(err), mode: 'read-only' });
    }
  }

  function ensurePermissions() {
    try {
      fs.chmodSync(statePath, 0o600);
    } catch {
      /* 文件可能不存在 */
    }
  }

  function persist() {
    if (!writable) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date(now()).toISOString(), ...state }, null, 2), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, statePath);
      ensurePermissions();
    } catch (err) {
      writable = false;
      log?.error?.('dsh.sessions.persist-failed', { statePath, error: err?.message ?? String(err), mode: 'read-only' });
    }
  }

  async function ensureWorkspace() {
    if (workspaceId) return workspaceId;
    const res = await rpc.call('workspace/create', { path: config.dsh.sessionCwd });
    if (!res.ok) {
      log?.audit?.('dsh.workspace-create-rejected', {
        path: config.dsh.sessionCwd, code: res.code, message: String(res.message ?? '').slice(0, 160),
      });
      throw new BridgeError('DSH_PROTOCOL_MISMATCH', `workspace/create 失败：${res.code}: ${res.message}`);
    }
    workspaceId = res.value?.workspace?.workspaceId;
    if (!workspaceId) {
      log?.audit?.('dsh.workspace-create-malformed', { value: JSON.stringify(res.value ?? null).slice(0, 120) });
      throw new BridgeError('DSH_PROTOCOL_MISMATCH', 'workspace/create 未返回 workspaceId');
    }
    if (res.value?.created && config.dsh.workspaceTitle) {
      await rpc.call('workspace/rename', { workspaceId, title: config.dsh.workspaceTitle });
    }
    return workspaceId;
  }

  /** 当前 key 的映射是否仍然有效（元数据变了就视为失效 → 重建）。 */
  function isCurrent(key, sessionId) {
    return state.sessions[key] === sessionId && state.sessionPolicies[key] === policyOf(preset);
  }

  async function createSession(key, transient = false) {
    const wsId = await ensureWorkspace();
    assertReusable(key);
    const res = await rpc.call('session/create', { workspaceId: wsId, agentPreset: preset });
    if (!res.ok) {
      // preset 缺失绝不回退默认 preset（fail-closed）
      const code = /preset/i.test(res.code) ? 'SESSION_PRESET_MISSING' : 'DSH_PROTOCOL_MISMATCH';
      // P2-5 余项：建会话失败也必须留痕（否则只剩群里一句"出错"，日志里查不到原因）
      log?.audit?.('dsh.session-create-rejected', { key, preset, code: res.code, message: String(res.message ?? '').slice(0, 120) });
      throw new BridgeError(code, `建会话失败：${res.code}: ${res.message}`, { key, preset });
    }
    const sessionId = res.value?.sessionId;
    if (!sessionId) {
      log?.audit?.('dsh.session-create-malformed', { key, preset, value: JSON.stringify(res.value ?? null).slice(0, 120) });
      throw new BridgeError('DSH_PROTOCOL_MISMATCH', 'session/create 未返回 sessionId');
    }
    assertReusable(key);
    if(transient) {
      transientSessions.set(key,sessionId);
    } else {
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policyOf(preset);
      reverse.set(sessionId, key);
      persist();
    }
    stream.follow(sessionId);
    log?.info?.('dsh.session.created', { key, sessionId, preset });
    // 模型固定是尽力而为：失败只记日志，不阻塞会话（api-spec §4.2）
    // 思考强度可由控制台「性格与行为」动态调整（空则用 config 默认）
    const effort = typeof deps.effort === 'function' ? deps.effort() : config.dsh.reasoningEffort;
    const sel = await rpc.call('session/selectModel', {
      sessionId, provider: config.dsh.provider, model: config.dsh.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
    if (!sel.ok) log?.warn?.('dsh.session.select-model-failed', { key, sessionId, code: sel.code, message: sel.message });
    assertReusable(key);
    return sessionId;
  }

  function assertReusable(key) {
    if (quarantined.has(key)) throw new BridgeError('DSH_UNREACHABLE', '会话清理尚未确认，暂不允许复用或补投');
  }

  async function ensure(key, {transient=false}={}) {
    assertReusable(key);
    if(transient) return transientSessions.get(key) ?? createSession(key,true);
    const existing = state.sessions[key];
    if (existing && isCurrent(key, existing)) {
      stream.follow(existing);
      return existing;
    }
    if (existing && !isCurrent(key, existing)) {
      log?.info?.('dsh.session.policy-changed', { key, old: state.sessionPolicies[key], next: policyOf(preset) });
      await retire(key, { reason: 'policy-changed' });
    }
    return createSession(key);
  }

  async function finishTransient(key,{archive=true}={}) {
    const sessionId=transientSessions.get(key);
    if(!sessionId)return;
    transientSessions.delete(key);
    stream.forget(sessionId);
    if(archive) {
      try{await rpc.call('workspace/archiveSession',{sessionId});}catch{/* a disconnected session has no reusable mapping */}
    }
  }

  // A positive durable removal belongs to the original session only. Detaching
  // its local mapping does not clear/cancel/archive unrelated remote work.
  function isolateForRecovery(key,{sessionId,assertActive}={}) {
    if(typeof key!=='string'||!/^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/u.test(key)||typeof sessionId!=='string'||!sessionId||sessionId.length>128||sessionId!==sessionId.trim()||typeof assertActive!=='function')throw new BridgeError('CONFIG_INVALID','会话隔离缺少原任务身份');
    const allowed=assertActive();if(allowed&&typeof allowed.then==='function'){Promise.resolve(allowed).catch(()=>{});throw new BridgeError('CONFIG_INVALID','会话隔离守卫必须同步');}
    if(allowed!==true)throw requestStopped('recovery-source-invalidated');
    const storageFailed=()=>{quarantined.set(key,{preservePending:true});const e=new BridgeError('CONFIG_INVALID','会话隔离写入失败，停止恢复');e.requestBoundary=true;e.stopAction='request-cancelled';e.reason='session-isolation-storage';throw e;};
    if(!writable)storageFailed();
    if(state.sessions[key]!==sessionId)return {isolated:false,reason:'changed-session'};
    assertReusable(key);
    const policy=state.sessionPolicies[key];delete state.sessions[key];delete state.sessionPolicies[key];persist();
    if(!writable){state.sessions[key]=sessionId;state.sessionPolicies[key]=policy;storageFailed();}
    reverse.delete(sessionId);stream.forget(sessionId);
    log?.audit?.('dsh.session.recovery-isolated',{key,sessionId});return {isolated:true,sessionId};
  }

  /** 退役三步曲：清 inbox → cancel → archive（顺序不可颠倒）。 */
  function retire(key, { reason = 'retire', requireRemoteCleanup = false, preservePending = false } = {}) {
    const existing = retirements.get(key);
    // An ordinary reset/recovery must never downgrade an earlier strict cleanup.
    const strict = requireRemoteCleanup || quarantined.has(key);
    const keepPending = preservePending || quarantined.get(key)?.preservePending || false;
    if (strict) {
      quarantined.set(key,{preservePending:keepPending});
      if (state.sessions[key]) stream.forget(state.sessions[key]);
    }
    if (existing) {
      existing.requireRemoteCleanup ||= strict;
      existing.preservePending ||= keepPending;
      return existing.promise;
    }
    const operation = { reason, requireRemoteCleanup: strict, preservePending: keepPending };
    retirements.set(key, operation);
    operation.promise = performRetire(key, operation).finally(() => retirements.delete(key));
    return operation.promise;
  }

  async function performRetire(key, operation) {
    const { reason } = operation;
    const sessionId = state.sessions[key];
    if (!sessionId) { quarantined.delete(key);return { retired: false, reason: 'no-session' }; }
    const report = { retired: false, sessionId, cleared: 0, cancelled: false, archived: false, tolerations: [] };

    const proj = await rpc.call('session/projections', { sessionId });
    if (proj.ok) {
      let ids = [];
      try {
        ids = inboxItemIds(proj.value);
      } catch (err) {
        report.tolerations.push(err.code ?? 'inbox-invalid');
      }
      for (const itemId of ids) {
        const removed = await rpc.call('session/updateQueue', { sessionId, itemId, action: { kind: 'remove' } });
        if (removed.ok) report.cleared += 1;
        else if (!/queue-item-not-found|not-found/.test(removed.code)) {
          report.tolerations.push(removed.code);
          log?.warn?.('dsh.session.clear-queue-failed', { key, sessionId, itemId, code: removed.code });
        }
      }
    } else if (!/not-found/.test(proj.code)) {
      report.tolerations.push(proj.code);
    }

    const cancelled = await rpc.call('session/cancel', { sessionId });
    report.cancelled = cancelled.ok;
    if (!cancelled.ok && !/not-found/.test(cancelled.code)) report.tolerations.push(cancelled.code);

    // 真机实测：`workspace/archiveSession` 只认 sessionId，多传的 workspaceId 会被静默忽略 → 不传。
    const archived = await rpc.call('workspace/archiveSession', { sessionId });
    if (archived.ok) report.archived = true;
    else if (!/not-found/.test(archived.code)) report.tolerations.push(archived.code);

    stream.forget(sessionId);
    // Auxiliary sessions must keep a retryable handle until remote cleanup is confirmed.
    // Preserve the persisted mapping, policy, reverse lookup and local pending queue on failure.
    if (operation.requireRemoteCleanup && report.tolerations.length > 0) {
      report.reason = 'remote-cleanup-pending';
      report.cleanupPending = true;
      log?.warn?.('dsh.session.retire-pending', { key, reason, ...report });
      return report;
    }
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    reverse.delete(sessionId);
    // R2-7：退役会清掉该会话的离线队列 —— 必须**先取快照再清**（顺序反了就等于静默丢弃），
    // 留痕（数量+首条摘要）并写进返回值，便于上层决定是否提示用户。
    const abandoned = operation.preservePending?[]:[...(pending.get(key) ?? [])];
    if(operation.preservePending)report.preservedPending=pending.get(key)?.length??0;
    if (abandoned.length > 0) {
      report.abandonedPending = abandoned.length;
      report.abandonedSample = String(abandoned[0]?.text ?? '').slice(0, 40);
      dropped += abandoned.length;
      log?.audit?.('queue.abandoned-on-retire', { key, reason, count: abandoned.length, sample: report.abandonedSample });
    }
    if(!operation.preservePending)pending.delete(key);
    persist();
    quarantined.delete(key);
    report.retired = true;
    log?.info?.('dsh.session.retired', { key, sessionId, reason, ...report });
    return report;
  }

  /** 把一条消息放进离线队列（有界，满则丢最旧并审计）。 */
  function enqueue(key, text, requestId) {
    const list = pending.get(key) ?? [];
    list.push({ text, requestId, attempts: 0 });
    pending.set(key, list);
    while (list.length > queueMax) {
      const lost = list.shift();
      dropped += 1;
      log?.audit?.('queue.overflow', { key, scope: 'dsh-offline', limit: queueMax, dropped: 1, text: String(lost.text).slice(0, 40) });
    }
    log?.warn?.('dsh.session.queued', { key, pending: list.length });
    return list.length;
  }

  /**
   * 投递一条用户消息；DSH 不可达时进内存队列（有界，满则丢最旧并审计）。
   * @param {{requeueOnFailure?: boolean}} opts `flush()` 用 false：由调用方管理队列，
   *        否则"失败即重新入队"会把同一条消息**重复**投递（P2 复核 P2-1）。
   */
  function promptContent(key,text,images){
    // 图片：直接以内联多模态 part 提交（PromptContentPart: {type:'image', mediaType, data:base64}）
      const content = [{ type: 'text', text }];
      for (const image of images) {
        try {
          content.push({
            type: 'image',
            mediaType: image.mime,
            data: Buffer.from(image.data).toString('base64'),
            ...(image.name ? { name: String(image.name).slice(0, 80) } : {}),
          });
          log?.audit?.('dsh.image-attached', { key, mime: image.mime, bytes: image.data.length });
        } catch (err) {
          log?.warn?.('dsh.image-skip', { key, message: String(err?.message ?? err).slice(0, 160) });
        }
      }
    return content;
  }
  // The host owns raw work, leases and retries; never retain its credential-bearing prompt here.
  async function deliverHostManaged(key,text,opts){
    const assertSignal=()=>{if(opts.signal?.aborted)throw requestStopped(opts.signal.reason?.reason);};
    assertSignal();
    if(typeof opts.requestId!=='string'||!opts.requestId.trim())throw new BridgeError('CONFIG_INVALID','宿主投递缺少本次尝试标识',{submission:'not-sent'});
    let sessionId=null,promptCalled=false;
    try{
      sessionId=await ensure(key,{transient:opts.transient===true});assertSignal();assertReusable(key);
      const content=promptContent(key,text,opts.images??[]);assertSignal();assertReusable(key);promptCalled=true;
      const result=await rpc.call('session/prompt',{sessionId,mode:'queue',content,requestId:opts.requestId},{signal:opts.signal,beforeDispatch:opts.beforeDispatch});assertSignal();
      return result.ok?{ok:true,sessionId,submission:result.submission??'accepted'}:{ok:false,queued:false,sessionId,submission:result.submission??'unknown',code:'DSH_PROTOCOL_MISMATCH',remoteCode:result.code,message:`${result.code}: ${result.message}`};
    }catch(error){
      assertSignal();if(error?.requestBoundary||error?.code==='AGENT_TOKEN_INVALID')throw error;
      return {ok:false,queued:false,...(sessionId?{sessionId}:{}),submission:promptCalled?error?.detail?.submission??'unknown':'not-sent',code:error?.code??'DSH_PROTOCOL_MISMATCH',message:String(error?.message??'宿主投递失败')};
    }
  }

  async function deliver(key, text, opts = {}) {
    const assertSignal=()=>{if(opts.signal?.aborted)throw requestStopped(opts.signal.reason?.reason);};
    assertSignal();
    if(opts.hostManaged===true || opts.transient===true)return deliverHostManaged(key,text,opts);
    const { requeueOnFailure = true, requestId: givenRequestId = null, item = null, images = [] } = opts;
    // R2-3：该会话还有积压时，新消息排队尾（否则补投期间新消息会插队：M1,M4,M2,M3）。
    if (requeueOnFailure && (pending.get(key)?.length ?? 0) > 0) {
      const size = enqueue(key, text, givenRequestId ?? (deps.uuid ? deps.uuid() : undefined));
      return { ok: false, queued: true, code: 'DSH_UNREACHABLE', pending: size, reason: 'behind-backlog' };
    }
    // R2-2：补投必须复用**原本**的 requestId —— DSH 用它做幂等键，换新 id 会让
    // "响应丢失但已入队"的消息被再投一次（群里出现重复回复）。
    const requestId = givenRequestId ?? (deps.uuid ? deps.uuid() : undefined);
    try {
      const sessionId = await ensure(key);
      assertSignal();
      assertReusable(key);
      const content=promptContent(key,text,images);
      assertSignal();
      assertReusable(key);
      const res = await rpc.call('session/prompt', { sessionId, mode: 'queue', content, ...(requestId ? { requestId } : {}) },{signal:opts.signal});
      assertSignal();
      if (!res.ok) {
        if (/not-found/.test(res.code)) {
          // 会话被 DSH 侧清掉 → 退役映射后重试一次
          await retire(key, { reason: 'session-not-found' });
          assertSignal();
          const retryId = await ensure(key);
          assertSignal();
          assertReusable(key);
          const retry = await rpc.call('session/prompt', { sessionId: retryId, mode: 'queue', content, ...(requestId ? { requestId } : {}) },{signal:opts.signal});
          assertSignal();
          if (retry.ok) return { ok: true, sessionId: retryId };
          return { ok: false, code: 'DSH_PROTOCOL_MISMATCH', message: `${retry.code}: ${retry.message}` };
        }
        // 业务失败（非网络问题）不能静默丢：记审计并把原因带回调用方。
        log?.audit?.('dsh.prompt-rejected', { key, code: res.code, text: String(text).slice(0, 40) });
        return { ok: false, code: 'DSH_PROTOCOL_MISMATCH', message: `${res.code}: ${res.message}` };
      }
      return { ok: true, sessionId };
    } catch (err) {
      assertSignal();
      if (err?.code === 'DSH_UNREACHABLE') {
        const size = requeueOnFailure ? enqueue(key, text, requestId) : (pending.get(key)?.length ?? 0);
        return { ok: false, queued: true, code: 'DSH_UNREACHABLE', pending: size };
      }
      throw err;
    }
  }

  /**
   * DSH 恢复后补投队列：**先取队首 → 投递 → 成功才出队**；失败保留在队首（顺序不变、
   * 不重复入队）。返回按会话汇总的补投结果。
   */
  async function flush() {
    const results = [];
    for (const [key, list] of [...pending]) {
      let delivered = 0;
      let lastError = null;
      let droppedForPoison = 0;
      try {
        while (list.length > 0) {
          const item = list[0];
          // requeueOnFailure=false：这条已经在队列里，失败时不能再次入队。
          const res = await deliver(key, item.text, { requeueOnFailure: false, requestId: item.requestId });
          if (res.ok) {
            list.shift();
            delivered += 1;
            continue;
          }
          lastError = res.code;
          // R2-4：可重试错误（DSH 还没恢复）→ 留在队首等下一轮；
          // 不可重试错误（协议/业务拒绝）→ 计次，超过上限就丢弃并审计，否则一条毒消息
          // 会永久堵住整个会话（后面的消息永远发不出去）。
          const retriable = res.queued === true || res.code === 'DSH_UNREACHABLE';
          if (retriable) break;
          item.attempts = (item.attempts ?? 0) + 1;
          if (item.attempts < poisonMaxAttempts) break;
          const poison = list.shift();
          droppedForPoison += 1;
          dropped += 1;
          log?.audit?.('queue.poison-dropped', {
            key, attempts: poison.attempts, code: lastError, text: String(poison.text).slice(0, 40),
          });
        }
      } catch (err) {
        // R2-1：一个会话失败不能连累其它会话（早先的实现在这里直接抛出，后面的会话永不补投）。
        lastError = err?.code ?? 'INTERNAL';
        log?.audit?.('queue.flush-failed', { key, code: lastError, message: String(err?.message ?? err).slice(0, 120) });
      }
      if (list.length === 0) pending.delete(key);
      results.push({
        key, delivered, remaining: list.length,
        ...(lastError ? { error: lastError } : {}),
        ...(droppedForPoison > 0 ? { droppedForPoison } : {}),
      });
    }
    return results;
  }

  load();

  // ── 会话令牌（api-spec §6.3）：MCP 工具每次都要回传，桥接按 key 查表校验 ──
  const tokens = state.agentTokens && typeof state.agentTokens === 'object' ? state.agentTokens : (state.agentTokens = {});
  function tokenFor(key) {
    const k = String(key);
    if (!tokens[k]) {
      tokens[k] = deps.tokenFactory ? deps.tokenFactory() : randomBytes(32).toString('base64url');
      persist();
    }
    return tokens[k];
  }

  return {
    ensure,isolateForRecovery,finishTransient,
    isQuarantined: key => quarantined.has(key),
    /** 取（或首次生成）该会话的 agentToken；不落日志。 */
    tokenFor,
    size: () => Object.keys(state.sessions).length,
    retire,
    dropPending(key,actionId) {
      if(typeof actionId!=='string'||!actionId)return 0;
      const list=pending.get(key)??[];const kept=list.filter(item=>item.requestId!==actionId);const removed=list.length-kept.length;
      if(kept.length)pending.set(key,kept);else pending.delete(key);
      if(removed)log?.audit?.('queue.cancelled',{key,count:removed});return removed;
    },
    deliver,
    flush,
    /** 会话 key ↔ sessionId 映射（只读快照）。 */
    snapshot: () => ({ sessions: { ...state.sessions }, policies: { ...state.sessionPolicies } }),
    keyOf: (sessionId) => reverse.get(String(sessionId)) ?? null,
    pendingCount: (key) => (key == null
      ? [...pending.values()].reduce((n, l) => n + l.length, 0)
      : (pending.get(key)?.length ?? 0)),
    stats: () => ({ sessions: Object.keys(state.sessions).length, pending: [...pending.values()].reduce((n, l) => n + l.length, 0), dropped, writable, workspaceId }),
    isWritable: () => writable,
  };
}
