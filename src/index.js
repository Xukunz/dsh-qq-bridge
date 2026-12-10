import {isCharacterFollowup, renderCharacterReply} from '../integrations/codex-chat/character-reply.mjs';
import {loadCharacterReferences, verifyCharacterIdentity} from '../integrations/codex-chat/character-verification.mjs';
import {buildFreshnessContext,lookupTopic,soundsUninformed,timeContextLine} from '../integrations/codex-chat/freshness.mjs';
import {createWebTools} from './mcp/tools-web.js';
import {createCodexQuotaCircuit, isCodexQuotaError} from '../integrations/codex-chat/quota.js';
import {createForwardRecords} from './onebot/forward-record.js';
import {useCodexChat, runCodexChat, runCodex} from '../integrations/codex-chat/chat.mjs';
import {createClaudeEngine, createClaudeCredentials, CLAUDE_MODELS, CLAUDE_EFFORTS} from '../integrations/claude-chat/claude.mjs';
import {createGeminiEngine, createGeminiCredentials, createGeminiApiUsage, GEMINI_MODELS, GEMINI_EFFORTS} from '../integrations/gemini-chat/gemini.mjs';
import {createAccountControl} from './onebot/account-control.js';
import {createAutonomyState} from './social/autonomy-state.js';
import {createSelfAccountMemory} from './social/self-account-memory.js';
import {createAutonomy} from './social/autonomy.js';
import {createDshReflection} from './dsh/reflection.js';
// 组装根（api-spec §8.4 / §10.4）：把配置、日志、QQ 网关、DSH、后台、路由、渲染拼成一个进程。
//
// 设计原则：
//   · **只在这里 new 具体实现**，其它模块一律构造函数注入（可离线测试）
//   · 密钥只在组装时从 config/.env 取出，注入到需要它的模块；**任何日志都不打印密钥**
//   · 启动失败即退出（fail-closed）：配置校验、人设缺失、监听端口占用都不吞
//   · `--selftest` 只做接线检查（不监听端口、不连 DSH/QQ/后台），供 CI 与部署前自检
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomUUID,createHash } from 'node:crypto';
import {createToolEffects} from './pipeline/tool-effects.js';
import { createOfflineWork } from './pipeline/offline-work.js';
import { createOfflineCoordinator } from './pipeline/offline-coordinator.js';
import { createSubmissionReconciler } from './dsh/submission-reconcile.js';
import { BridgeError } from './errors.js';
import { loadConfig, warningsOf } from './config.js';
import { configureMessageContext } from './pipeline/message-context.js';
import { createDeliveryJournal } from './pipeline/delivery-journal.js';
import { createDeliveryRecovery } from './pipeline/delivery-recovery.js';
import { createSocialTopics } from './pipeline/social-topics.js';
import { redactString } from './log.js';
import { createLogger } from './log.js';
import { createOneBotApi } from './onebot/api.js';
import { createOneBotClient } from './onebot/client.js';
import { createWsActionChannel } from './onebot/action-channel.js';
import { createAccountHealthProvider } from './onebot/account-health.js';
import { normalizeEvent } from './onebot/events.js';
import { createWsServer } from './onebot/ws-server.js';
import { createDedupe } from './pipeline/dedupe.js';
import { createWatermark } from './pipeline/watermark.js';
import { createQueue } from './pipeline/queue.js';
import { admit } from './pipeline/admit.js';
import { intake as intakeDecide } from './pipeline/intake.js';
import { createOrchestrator, FORWARD_DIGEST_TAG } from './pipeline/orchestrator.js';
import { createRequestControls } from './pipeline/request-controls.js';
import { createRequestRegistry } from './pipeline/requests.js';
import { createInteractionState } from './pipeline/interactions.js';
import { createContinuations } from './pipeline/continuations.js';
import { createIntentResolver, queryTopicActive } from './pipeline/intent.js';
import { isExplicitReadOnlyCommand } from './pipeline/explicit-command.js';
import { createDshIntentJudge } from './dsh/intent.js';
import { createVisualInspector, wantsCharacterIdentity } from './dsh/visual.js';
import { prepareImageViews } from './dsh/image-views.js';
import { createPublicReader } from './web/public-reader.js';
import { buildLinkContext } from './pipeline/link-context.js';
import { createAgentApi, createSensitiveFilter, findCatalogItem, scopeOfKey } from './agent-api/server.js';
import { createKnowledgeLearner } from './knowledge/learn.js';
import { createStyleLearner } from './social/style-learning.js';
import { createStyleFewshot } from './social/style-fewshot.js';
import { createDshAuth, resolveDshHome } from './dsh/auth.js';
import { createDshRpc } from './dsh/rpc.js';
import { createDshStream } from './dsh/stream.js';
import { createDshSessions } from './dsh/sessions.js';
import { createBackendAdapter } from './backend/adapter.js';
import { checkPolicy } from './backend/policy.js';
import { createContextStore } from './router/context.js';
import { createQueryTopics } from './router/query-topics.js';
import { createConsoleServer } from './console/server.js';
import { createContextProvider } from './console/context.js';
import { createRecentStore } from './pipeline/recent.js';
import { createRuntimeState } from './pipeline/runtime.js';
import { createDragonSecret, dragonCue } from './pipeline/dragon-secret.js';
import { createClaudeSecret } from './pipeline/claude-secret.js';
import { createGeminiSecret } from './pipeline/gemini-secret.js';
import { looksLikeEngineArtifact, stripReasoningPreamble } from './pipeline/reply-guard.js';
import { createTrollCooldown, detectPrudishModeration } from './pipeline/structured-reply.js';
import { callDeepSeekFast, embedTextsDashScope } from './llm/deepseek-fast.js';
import { rewriteSlangQuery, shouldTriggerSlangRewrite } from './web/chinese-search.js';
import { isInterjection, looksUnfinished, HOLD_FOR_CONTINUATION_MS } from './pipeline/turn-taking.js';
import { createBehaviorState } from './pipeline/behavior.js';
import { stripWake } from './pipeline/wake.js';
import { applySilence } from './render/silence.js';
import { sanitize } from './render/format.js';
import { createStickerLibrary } from './stickers/library.js';
import { buildSelfStickerImageHint, codexStickerChoices, isStickerRequest, isStickerOnlyMessage } from './stickers/chat-hint.js';
import { createTurnLog } from './pipeline/turn-log.js';
import { createStallWatchdog } from './pipeline/watchdog.js';
import { createKnowledgeStore } from './knowledge/store.js';
import { createSocialRuntime } from './social/runtime.js';
import { createInitiativeDispatcher } from './social/initiative-dispatcher.js';
import { createDshSocialAnalyzer } from './dsh/social.js';
import { resolveImageBytes } from './dsh/attachments.js';
import {
  normalizeUsage, priceUsage, totalTokensOf, addBuckets, PRICE_TABLE_VERSION,
} from './console/pricing.js';
import { route as routeFn } from './router/decide.js';
import { buildCatalog, loadSeed, loadExportedCatalog } from './router/catalog.js';
import { loadPersona } from './render/persona.js';

/**
 * 组装（不启动）。返回全部组件，便于测试与健康检查。
 * @param {{configPath?:string, env?:object, deps?:object}} opts
 */
export async function createBridge(opts = {}) {
  const { config, meta } = loadConfig({ configPath: opts.configPath, env: opts.env });
  configureMessageContext({ ownerUserId: config.social?.ownerUserId });
  const log = createLogger({
    level: config.log?.level ?? (process.env.DSH_QQ_BRIDGE_LOG_LEVEL || 'info'),
    // 密钥进脱敏名单：日志/审计里出现即被打码（组装根是唯一知道全部密钥的地方）
    secrets: [config.onebot.accessToken, config.onebot.inboundToken, config.backend.wsToken, config.dsh.authToken].filter(Boolean),
    auditPath: config.log?.auditPath || null,
  });
  // CONSTRUCTOR-CLEANUP-01: the logger owns the audit WriteStream/fd (whoever opens must
  // close, src/log.js:79-81). From here on, ANY assembly failure must first really close
  // that fd, then rethrow the ORIGINAL construction error value/identity unchanged.
  // The try body is deliberately NOT re-indented: the patch stays an additive, reviewable diff.
  try {
  for (const warning of warningsOf(config, meta)) log.warn('config.warning', { warning });
  log.info('bridge.config-loaded', {
    configPath: meta.configPath, envPath: meta.envPath, envApplied: meta.envApplied,
    auditPath: config.log?.auditPath || null,
  });

  const persona = loadPersona({
    file: config.voice.personaFile,
    fallbackFile: config.voice.personaFallbackFile,
    cwd: meta.baseDir,
  });
  log.info('bridge.persona-loaded', { source: persona.source, bytes: persona.bytes });

  const seed = loadSeed();
  const exported = config.catalogFile ? loadExportedCatalog(config.catalogFile, {
    onDiagnostic: ({ reason }) => log.warn('bridge.catalog-unavailable', { reason, fallback: 'seed' }),
  }) : null;
  const catalog = buildCatalog({ seed, exported });
  log.info('bridge.catalog-ready', { version: catalog.version, ...catalog.stats });

  // 动作通道：`ws` 时沿反向 WS 下发 `{action,params,echo}`（官方 bot 传输插件用）；
  // 否则走 HTTP（NapCat 的 HTTP 入口）。见 api-spec §3 与 onebot/action-channel.js。
  const actionMode = config.onebot.actionMode === 'ws' ? 'ws' : 'http';
  const actionChannel = createWsActionChannel({ timeoutMs: config.onebot.actionTimeoutMs, log });
  const onebotApi = createOneBotApi({
    httpUrl: config.onebot.httpUrl,
    accessToken: config.onebot.accessToken,
    timeoutMs: config.onebot.actionTimeoutMs,
    log,
    ...(actionMode === 'ws' ? { wsAction: (action, params) => actionChannel.sendAction(action, params) } : {}),
  });
  // selfId 留空 → 启动时探测一次（探测失败不阻塞启动：反向 WS 的事件里也会带 self_id）
  if (!config.onebot.selfId) {
    try {
      const info = await onebotApi.call('get_login_info', {});
      onebotApi.clientId = String(info?.user_id ?? '');
      log.info('bridge.self-id-probed', { selfId: onebotApi.clientId });
    } catch (err) {
      log.warn('bridge.self-id-probe-failed', { code: err?.code ?? 'INTERNAL', message: err?.message });
    }
  } else {
    onebotApi.clientId = String(config.onebot.selfId);
  }
  const context = createContextStore({ cooldownMs: config.send.gapMs * 3, maxTurnChars: 350 });
  const continuations=createContinuations({context,isExplicitCommand:text=>isExplicitCommand(text)||queryTopics.isCompleteCommand(text),now:opts.deps?.continuationNow});
  const queryTopics = createQueryTopics({ catalog, context, continuations });
  const requestControls = createRequestControls({catalog,perKeyMax:config.send.queueMax,totalMax:config.send.queueMaxTotal,log});
  const forwardRequests = new WeakMap();
  const forwardRecords = createForwardRecords({
    api:onebotApi,
    allowed:(key,userId)=>admit({kind:'group',groupId:key.slice(6),userId},config.allow).accept,
    recalled:(key,userId,id)=>requestControls.wasRecalled(key,userId,id) || offlineWork?.wasRecalled(key,userId,id),
    masked:(key,source)=>socialRuntime.isMaskedTurn(key,source),
  });
  // 引用消息解析：被引用的原消息可能早已不在最近历史/图片缓存里（例如引用十分钟前别人发的图、
  // 或一条旧的合并转发）。按平台消息 ID 取回原消息，只取已准入、未撤回、未被要求遗忘的内容。
  // 收到消息时下载原图：QQ 刚生成的图片链接偶尔会短暂下载失败（线上 11-26：两条消息 8 张图到达时全部失败、
  // 事后同样的消息全部能下）。失败先等一下重试，再向平台重新取这条消息换新链接重试；每次失败都记原因。
  let freshRefsCache = null;
  async function freshImageRefs(message) {
    if (!message?.messageId || !message.groupId) return null;
    if (freshRefsCache?.messageId === message.messageId && Date.now() - freshRefsCache.at < 30000) return freshRefsCache.refs;
    try {
      const raw = await Promise.race([
        onebotApi.call('get_msg', {message_id: message.messageId}),
        new Promise((_, reject) => setTimeout(() => reject(new Error('get_msg timeout')), 4000).unref?.()),
      ]);
      if (raw?.message_type !== 'group' || String(raw.group_id) !== String(message.groupId) || String(raw.message_id) !== String(message.messageId)) return null;
      if (String(raw.user_id ?? raw.sender?.user_id ?? '') !== String(message.userId)) return null;
      const refs = normalizeEvent({...raw, post_type: 'message', self_id: onebotApi.clientId}, {selfId: onebotApi.clientId}).imageFiles ?? null;
      freshRefsCache = {messageId: message.messageId, at: Date.now(), refs};
      return refs;
    } catch { return null; }
  }
  async function resolveArrivedImage(message, ref, index) {
    let lastError;
    for (const attempt of [1, 2, 3]) {
      try {
        const target = attempt === 3 ? ((await freshImageRefs(message))?.[index] ?? ref) : ref;
        const image = await resolveImageBytes(target, { fsImpl: fs });
        if (attempt > 1) log.audit?.('image.resolve-recovered', { key: message.groupId ? 'group:' + message.groupId : null, index, attempt });
        return image;
      } catch (error) {
        lastError = error;
        log.warn('image.resolve-failed', { messageId: message.messageId ?? null, index, attempt, code: error?.code ?? 'IMAGE_UNRESOLVED', message: String(error?.message ?? error).slice(0, 160) });
        if (['IMAGE_TOO_LARGE', 'IMAGE_UNSUPPORTED'].includes(error?.code)) break;
        if (attempt === 1) await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
    throw lastError;
  }

  // 群友发合并转发：后台就把它读一遍（和按需阅读同一条路径：准入、撤回、屏蔽检查都一样），
  // 摘要挂到聊天历史那条「[合并转发]」上。线上 11-26：发完转发后群友说「居然还有轮椅」，机器人没读过转发，只能说「点不开」。
  const withoutForwardDigest = text => String(text ?? '').split('\n').filter(line => !line.startsWith(FORWARD_DIGEST_TAG)).join('\n');
  async function digestForward(event) {
    const source = {messageId: String(event.messageId), userId: String(event.userId)};
    const check = () => { if (!forwardRecords.available(event.key, source)) throw Object.assign(new Error('forward revoked'), {code: 'FORWARD_REVOKED'}); };
    try {
      const out = await forwardRecords.read(event.key, source, check);
      const rows = Array.isArray(out?.rows) ? out.rows : [];
      const digest = rows.map(r => `${'  '.repeat(Math.min(Number(r.depth) || 0, 3))}${String(r.sender ?? '').slice(0, 16) || '?'}：${String(r.text ?? '').replace(/\s+/g, ' ').trim()}`)
        .join(' / ').slice(0, 800);
      // 转发里的图（前 4 张）：识图一次，每张一句话，替换摘要里对应的「[图片]」。识图失败/额度不足就保留占位。
      let described = digest, seen = 0;
      const urls = (Array.isArray(out?.images) ? out.images : []).slice(0, 4);
      if (urls.length && isExternalEngine(behavior.get().imageEngine)) {
        try {
          const settled = await Promise.allSettled(urls.map(url => resolveImageBytes(url, {fsImpl: fs})));
          const images = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
          if (images.length < urls.length) log.audit?.('forward.images-partial', {key: event.key, fetched: images.length, total: urls.length});
          check();
          if (images.length) {
            const raw = await generate({effort: 'low', timeout: 45000, images, input: [
              `下面 ${images.length} 张图来自群友转发的聊天记录，按顺序排列。记录里的文字：${JSON.stringify(digest.slice(0, 300))}`,
              '逐张用一句中性审美中文写出图里能看到的主要内容（画风、角色装束、构图氛围、显眼物件、图上文字），每句不超过 40 字；看不清就写「看不清」。严禁使用“色情/擦边/暴露/敏感/NSFW/可能违规/低俗”等风控判定词；不要道德评论，不要猜真人身份。',
              '只输出 JSON：{"images":["第1张…","第2张…"]}',
            ].join('\n')}, 'image');
            const lines = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] ?? '{}').images;
            if (Array.isArray(lines)) {
              // 第 k 个「[图片]」占位对应第 k 个链接；只替换下载成功、且模型给了描述的那几张。
              let slot = 0, line = 0;
              described = digest.replace(/\[图片\]/gu, m => {
                const k = slot++;
                if (k >= settled.length || settled[k].status !== 'fulfilled') return m;
                const text = lines[line++];
                if (typeof text !== 'string' || !text.trim()) return m;
                seen += 1;
                return `[图片${k + 1}：${text.replace(/\s+/g, ' ').trim().slice(0, 60)}]`;
              });
            }
          }
        } catch (error) { log.audit?.('forward.images-undescribed', {key: event.key, code: error?.code ?? 'ERROR'}); }
      }
      check();
      const ok = context.annotateForward({key: event.key, messageId: source.messageId, userId: source.userId, digest: described, truncated: out?.truncated || described.length >= 800, unavailable: out?.unavailable});
      log.audit?.('forward.digested', {key: event.key, rows: rows.length, chars: described.length, preview: described.slice(0, 300), images: urls.length, described: seen, truncated: Boolean(out?.truncated), unavailable: Boolean(out?.unavailable), stored: ok});
    } catch (error) {
      log.audit?.('forward.digest-failed', {key: event.key, code: error?.code ?? 'ERROR'});
    }
  }

  async function resolveQuoted(event) {
    if (event.kind !== 'group' || !event.replyTo || !event.groupId) return null;
    try {
      const raw = await Promise.race([
        onebotApi.call('get_msg', {message_id: event.replyTo}),
        new Promise((_, reject) => setTimeout(() => reject(new Error('get_msg timeout')), 4000).unref?.()),
      ]);
      if (raw?.message_type !== 'group' || String(raw.group_id) !== String(event.groupId) || String(raw.message_id) !== String(event.replyTo)) return null;
      const owner = String(raw.user_id ?? raw.sender?.user_id ?? '');
      if (!owner) return null;
      const isBot = owner === String(onebotApi.clientId);
      const parsed = normalizeEvent({...raw, post_type: 'message', self_id: onebotApi.clientId}, {selfId: isBot ? '' : onebotApi.clientId});
      if (parsed.kind !== 'group') return null;
      if (!isBot && !admit({kind: 'group', groupId: event.groupId, userId: owner}, config.allow).accept) return null;
      if (requestControls.wasRecalled(event.key, owner, String(event.replyTo)) || offlineWork?.wasRecalled?.(event.key, owner, String(event.replyTo))) return null;
      if (socialRuntime.isMaskedTurn(event.key, {userId: owner, messageId: String(event.replyTo), text: parsed.text, isBot})) return null;
      return {
        messageId: String(event.replyTo), userId: isBot ? null : owner, isBot, nickname: isBot ? null : parsed.nickname,
        text: String(parsed.text ?? '').slice(0, 500),
        imageFiles: isBot ? [] : (parsed.imageFiles ?? []).filter(Boolean).slice(0, 4),
        forward: !isBot && Boolean(parsed.forwardParts),
      };
    } catch (err) {
      log.debug?.('quote.resolve-failed', {key: event.key, message: String(err?.message ?? err).slice(0, 120)});
      return null;
    }
  }
  const workForRequest = new WeakMap();
  const continuationForWork = new Map();
  const questionWatchForWork = new WeakMap();
  const linkContinuation=(work,handle)=>{
    continuationForWork.set(work,handle);
    continuations.attach(handle,()=>requestControls.cancel(work,'source-recalled'));
    requestControls.assert(work);
    requestControls.link(work,{sources:continuations.describe(handle).sources,assertActive:()=>continuations.assert(handle)});
  };
  const cancelledMains = new Set();
  const watermark = createWatermark({ filePath: path.join(config.dsh.sessionCwd, 'watermark.json'),log });
  const backend = createBackendAdapter({ backend: config.backend, config, log });

  // ── DSH 三件套（鉴权 / RPC / 事件流）——只在需要时创建，便于 selftest 不联网 ──
  const auth = createDshAuth({ baseUrl: config.dsh.baseUrl, launchToken: config.dsh.authToken, log });
  const rpc = createDshRpc({ baseUrl: config.dsh.baseUrl, auth, log });
  const stream = createDshStream({ baseUrl: config.dsh.baseUrl, auth, log });
  // DSH 的 workspace/create 不做 mkdir，路径不存在会直接 ENOENT → 启动时先建好（0700）。
  fs.mkdirSync(config.dsh.sessionCwd, { recursive: true, mode: 0o700 });
  // 目录已存在时 mkdir 不会改权限（部署脚本/人工 mkdir -p 可能是 0775）→ 启动时纠正一次
  try {
    fs.chmodSync(config.dsh.sessionCwd, 0o700);
  } catch {
    /* 权限不足时保持原样，不阻塞启动（记在 warnings 更合适，但这里不值当） */
  }
  const sessions = createDshSessions({
    rpc, stream, config, log,
    effort: () => {
      const custom = behavior.get().reasoningEffort;
      return custom || config.dsh.reasoningEffort;
    },
    statePath: config.dsh.sessionStateFile ?? path.join(config.dsh.sessionCwd, 'sessions.json'),
  });

  // 辅助会话只运行qq-intent无工具预设，不与聊天历史/会话映射混用。
  const intentSessions = createDshSessions({
    rpc, stream, log,
    config: { ...config, dsh: { ...config.dsh, agentPreset: 'qq-intent', reasoningEffort: 'low' } },
    effort: () => 'low',
    statePath: path.join(config.dsh.sessionCwd, 'intent-sessions.json'),
  });

  // 运行模式/运行时开关（控制台「运行模式」页；落盘 state/runtime.json，重启保持）
  const runtime = createRuntimeState({
    file: config.console?.runtimeFile ?? path.join(config.dsh.sessionCwd, 'runtime.json'),
    log,
  });

  // 行为微调状态（参与意愿/发言频率/思考预算/表情倾向；控制台可改）
  const behavior = createBehaviorState({
    file: config.console?.behaviorFile ?? path.join(config.dsh.sessionCwd, 'behavior.json'),
    log,
  });
  const quotaCircuit = createCodexQuotaCircuit();
  const claudeCircuit = createCodexQuotaCircuit();
  const geminiCircuit = createCodexQuotaCircuit();
  const quotaFallbackRequests = new WeakSet();
  const codexGenerate = opts.deps?.codexGenerate ?? runCodex;
  const codexChat = opts.deps?.codexChat ?? runCodexChat;
  // Claude 引擎：本机订阅（claude CLI）或 API 密钥（官方 SDK）。凭据只写 0600 文件，控制台永不回显。
  const claudeCredentials = createClaudeCredentials({file: path.join(config.dsh.sessionCwd, 'claude-credentials.json')});
  const claudeEngine = createClaudeEngine({settings: () => behavior.get(), credentials: claudeCredentials, diagnosticsDir: path.join(config.dsh.sessionCwd, 'claude-diagnostics')});
  const claudeGenerate = opts.deps?.claudeGenerate ?? claudeEngine.run;
  // Gemini 4 引擎：本机订阅（Antigravity CLI `agy`）或 Gemini API 密钥（直连 REST API）。凭据只写 0600 文件，控制台永不回显。
  const geminiCredentials = createGeminiCredentials({file: path.join(config.dsh.sessionCwd, 'gemini-credentials.json')});
  const geminiApiUsage = createGeminiApiUsage({file: path.join(config.dsh.sessionCwd, 'gemini-api-usage.json')});
  const geminiEngine = createGeminiEngine({
    settings: () => behavior.get(),
    credentials: geminiCredentials,
    usageTracker: geminiApiUsage,
    diagnosticsDir: path.join(config.dsh.sessionCwd, 'gemini-diagnostics'),
    ...(opts.deps?.geminiQuotaFetcher !== undefined
      ? {quotaFetcher: opts.deps.geminiQuotaFetcher}
      : (opts.deps?.geminiGenerate ? {quotaFetcher: null} : {})),
  });
  const geminiGenerate = opts.deps?.geminiGenerate ?? geminiEngine.run;
  const fallbackEnabled = () => behavior.get().codexQuotaFallbackToDsh;
  const isExternalEngine = engine => engine === 'codex' || engine === 'claude' || engine === 'gemini';
  // 按用途取外部引擎：图片相关跟随「图片引擎」，其余跟随「群聊引擎」；所选为 DSH 时沿用 Codex 做规划/判别（原有行为）。
  const externalFor = purpose => {
    const selected = purpose === 'image' ? behavior.get().imageEngine : behavior.get().groupChatEngine;
    return selected === 'claude' || selected === 'gemini' ? selected : 'codex';
  };
  const engineModel = engine => engine === 'claude' ? behavior.get().claudeModel : engine === 'gemini' ? behavior.get().geminiModel : behavior.get().codexModel;
  const engineEffort = engine => engine === 'claude' ? behavior.get().claudeEffort : engine === 'gemini' ? behavior.get().geminiEffort : behavior.get().codexEffort;
  const circuitFor = engine => engine === 'claude' ? claudeCircuit : engine === 'gemini' ? geminiCircuit : quotaCircuit;
  const runnerFor = engine => engine === 'claude' ? claudeGenerate : engine === 'gemini' ? geminiGenerate : codexGenerate;
  const quotaStatus = (engine = 'codex') => fallbackEnabled() ? circuitFor(engine).status() : {active:false, retryAt:null};
  const usingEngine = (engine, operation) => fallbackEnabled() ? circuitFor(engine).run(operation) : operation();
  const usingCodex = operation => usingEngine('codex', operation);
  const generate = (input, purpose = 'image') => {
    const engine = externalFor(purpose);
    const run = runnerFor(engine);
    return usingEngine(engine, () => run({...input, model: engineModel(engine), effort: input.effort ?? engineEffort(engine)}));
  };
  function quotaAllowsFallback(error, signal) {
    return fallbackEnabled() && !signal?.aborted && isCodexQuotaError(error);
  }
  const dragonSecret = createDragonSecret({file:path.join(config.dsh.sessionCwd, 'dragon-secret.sqlite'), log});
  const claudeSecret = createClaudeSecret({file:path.join(config.dsh.sessionCwd, 'claude-secret.sqlite'), log});
  const geminiSecret = createGeminiSecret({file:path.join(config.dsh.sessionCwd, 'gemini-secret.sqlite'), log});
  const secretRequests = new WeakSet();
  // GPT 龙娘（Codex）：固定识破句式 + 固定台词，在意图阶段接管。
  function activeSecret() {
    const settings = behavior.get();
    if (runtime.mode() !== 'normal') return null;
    if (settings.dragonSecretEnabled && settings.groupChatEngine === 'codex') return {name:'dragon', cue:dragonCue, store:dragonSecret};
    return null;
  }
  function secretEnabled() { return activeSecret() !== null; }
  // Claude 大小姐 / Gemini 反重力双子：不接管意图，只在对应引擎回复时给隐藏身份，由模型临场决定露不露馅。
  const claudeSecretActive = () => behavior.get().claudeSecretEnabled === true && runtime.mode() === 'normal';
  const geminiSecretActive = () => behavior.get().geminiSecretEnabled === true && runtime.mode() === 'normal';
  // 表情包库（本地目录 + 轻量向量检索；config.stickers.enabled=false 时工具会返回未启用）
  const stickers = createStickerLibrary({
    dir: path.resolve(meta.baseDir, config.stickers?.dir ?? 'stickers'),
    log,
    maxFileBytes: config.send.imageMaxBytes ?? 2 * 1024 * 1024,
  });

  // 业务知识库（RAG）：每轮 prompt 注入相关词条；模型可 kb_search/kb_add 补充
  const knowledge = createKnowledgeStore({
    file: config.knowledge?.file || path.join(config.dsh.sessionCwd, 'knowledge.json'),
    maxEntries: config.knowledge?.maxEntries ?? 3000,
    log,
  });
  // 单群反串冷却状态机（默认触发一次后冷却 5 轮，禁止连续尬串）
  const trollCooldown = createTrollCooldown({
    file: path.join(config.dsh.sessionCwd, 'troll-cooldown.json'),
    cooldownTurns: 5,
    log,
  });
  // P2 动态风格 Few-shot 检索库（纯 ICL，二进制 Float32Array 向量 + 待审池防自污染）
  const styleFewshot = createStyleFewshot({
    file: path.join(config.dsh.sessionCwd, 'style-fewshot.json'),
    embFile: path.join(config.dsh.sessionCwd, 'style-fewshot-embeddings.json'),
    binFile: path.join(config.dsh.sessionCwd, 'style-fewshot-embeddings.bin'),
    metaFile: path.join(config.dsh.sessionCwd, 'style-fewshot-embeddings.meta.json'),
    pendingFile: path.join(config.dsh.sessionCwd, 'style-fewshot-pending.json'),
    log,
  });
  const styleQueryVecCache = new Map(); // text -> Float32Array|number[]（上限 256 条）
  async function resolveTurnQueryVec(rawText, { timeoutMs = 450, signal = null } = {}) {
    const keyText = String(rawText ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!keyText) return null;
    if (styleQueryVecCache.has(keyText)) {
      const hit = styleQueryVecCache.get(keyText);
      styleQueryVecCache.delete(keyText);
      styleQueryVecCache.set(keyText, hit);
      return hit;
    }
    try {
      const vecs = await embedTextsDashScope([keyText], { timeoutMs, signal });
      const vec = vecs?.[0] ?? null;
      if (vec) {
        styleQueryVecCache.set(keyText, vec);
        if (styleQueryVecCache.size > 256) styleQueryVecCache.delete(styleQueryVecCache.keys().next().value);
      }
      return vec;
    } catch { return null; }
  }
  // 群聊说话习惯学习（默认关闭；人格卡优先，见 social/style-learning.js）。
  let stopStyleLearning = null;
  const styleLearner = createStyleLearner({
    file: path.join(config.social?.stateDir || path.join(config.dsh.sessionCwd, 'social'), 'style-profiles.json'),
    auditFile: config.log?.auditPath,
    generate: input => generate(input, 'chat'),
    groups: () => (config.allow.groups ?? []).map(id => `group:${id}`),
    enabled: () => behavior.get().styleLearningEnabled === true,
    log,
  });
  // 联网学习器：默认优先使用轻量 DeepSeek 4.1 Flash（避免占旗舰引擎额度），无 Key 时回落外部引擎。
  const learnKnowledge = config.knowledge?.enabled ? createKnowledgeLearner({
    knowledge,
    generate: async (input) => {
      try {
        return await callDeepSeekFast({ prompt: input.input, jsonMode: true, temperature: 0.2, maxTokens: 500, timeoutMs: 20000 });
      } catch {
        return generate(input, 'chat');
      }
    },
    scopeOf: scopeOfKey,
    log,
  }) : null;

  // ── FUNCTIONAL-RUNTIME-23：社交运行时（记忆/关系/情绪/兴趣/有界主动/风格/文化/反馈）──
  // qq-social 辅助分析会话（独立会话文件 + 无工具守卫；与聊天/qq-intent 会话隔离）。
  const socialSessions = config.social?.enabled && config.social?.analysis?.enabled
    ? createDshSessions({
      rpc, stream, log,
      config: { ...config, dsh: { ...config.dsh, agentPreset: config.social.analysis.preset || 'qq-social', reasoningEffort: 'low' } },
      effort: () => 'low',
      statePath: path.join(config.dsh.sessionCwd, 'social-sessions.json'),
    })
    : null;
  const socialAnalyzer = opts.deps?.socialAnalyzer ?? (socialSessions
    ? createDshSocialAnalyzer({
      sessions: socialSessions, stream, log,
      timeoutMs: config.social?.analysis?.timeoutMs ?? 15000,
      maxRounds: config.social?.analysis?.maxRounds ?? 20,
      onUsage: ({ key, turn, usageObserved, durationMs }) => {
        if (!usageObserved) { log.audit?.('social.analysis.usage-unobserved', { key, durationMs }); return; }
        const buckets = (turn?.usages ?? []).reduce((acc, u) => addBuckets(acc, normalizeUsage(u)), normalizeUsage(null));
        const priced = priceUsage(buckets, { model: config.dsh.model, at: Date.now() });
        turnLog.record({
          key, prompt: '可选社交语义分析（独立无工具会话 qq-social）', thinking: '', tools: [],
          usage: { ...buckets, total: totalTokensOf(buckets) }, cost: priced.cost.total, costTier: priced.rates.tierLabel,
          model: priced.rates.label, reply: '', durationMs, action: 'social-analysis',
        });
      },
    })
    : null);
  let autonomy = null;
  const socialRuntime = createSocialRuntime({
    config, log,
    botUserId: String(onebotApi.clientId),
    knowledge: config.knowledge?.enabled ? knowledge : null,
    analyzer: socialAnalyzer,
    onAffect: event => autonomy?.observe(event),
    onInvalidate: () => autonomy?.invalidateSources(),
    selfContext: () => autonomy?.context(),
  });

  // 「突然沉默」看门狗：串行链卡死时自愈（重订阅会话 + 补投队列 + 审计）
  let lastInboundAt = 0;
  // 串行链积压治理：记录每条群消息的到达序号，判别前若已有更新的消息排在后面，
  // 非点名的旧消息就不再逐条过模型（它们已进上下文，由最新一条统一判断）。
  let arrivalCounter = 0;
  const latestArrival = new Map();
  const arrivalOf = new WeakMap();
  const COALESCE_STALE_MS = 60000;
  // 纯语气/附和短句（6、好好好、草、哈哈、？、（）…）：不点名时不值得一次 5 秒的模型判别。
  const FILLER_RE = /^(?:[\s6６哈好草嗯哦噢啊呃额绷乐笑典急蚌啧唉哎嘿呵吗嘛呢吧了的.。,，!！?？~～…·、()（）\[\]【】]{1,6}|nb|ok|okk|kk)$/iu;
  const isFiller = message => !message.images?.length && message.mentioned !== true && (FILLER_RE.test(String(message.text ?? '').trim()) || isInterjection(message.text));
  const latestByUser = new Map();
  let lastTurnAt = 0;
  let inflightTurns = 0;
  let lastChatOutcome = null;
  const pendingWorkCount = () => (sessions.pendingCount?.() ?? 0) + (offlineWork?.snapshot().filter(job => ['ready','preparing','dispatching','accepted','unconfirmed'].includes(job.state)).length ?? 0);
  const stallWatchdog = createStallWatchdog({
    getLastInboundAt: () => lastInboundAt,
    getLastTurnAt: () => lastTurnAt,
    isInflight: () => inflightTurns > 0,
    getPendingCount: pendingWorkCount,
    onStall: ({ pending }) => {
      log.audit?.('bridge.stall-recovery', { pending });
      for (const [key,sessionId] of Object.entries(sessions.snapshot().sessions)) {
        if(sessions.isQuarantined?.(key))continue;
        try {
          stream.follow(sessionId);
        } catch {
          /* 重订阅失败由下一轮再试 */
        }
      }
      if(offlineCoordinator){Promise.resolve(flushOffline()).catch(error=>log.warn('bridge.offline-flush-failed',{code:error.code}));}
      else if ((sessions.pendingCount?.() ?? 0) > 0) {
        Promise.resolve(sessions.flush?.()).catch((err) => log.warn('bridge.stall-flush-failed', { message: String(err?.message ?? err) }));
      }
    },
    log,
  });

  // 每轮思考记录（控制台「思考日志」：prompt/思维链/工具/token/花费/回复）
  const turnLog = createTurnLog({
    file: config.console?.turnLogFile ?? path.join(config.dsh.sessionCwd, 'turns.json'),
    log,
  });

  // 最近消息环形缓冲（控制台「会话与最近对话」用；有界 + 落盘）
  const recent = createRecentStore({
    file: config.console?.recentFile ?? path.join(config.dsh.sessionCwd, 'recent.json'),
    log,
  });
  // 启动时从 recent.json 预热内存上下文滑动窗口（重启不丢最近群聊语境）
  try {
    for (const { key: rKey, messages: rMsgs } of recent.snapshot(16)) {
      for (const m of rMsgs) {
        if (!m?.text || m.accepted === false) continue;
        context.push({
          key: rKey,
          text: m.text,
          isBot: m.dir === 'out',
          userId: m.userId,
          nickname: m.nickname,
          time: m.ts || Date.now(),
        });
      }
    }
  } catch { /* 预热失败不影响启动 */ }

  const requests = createRequestRegistry();
  const offlineForWork=new WeakMap(),offlineAdmission=new WeakMap(),offlineContexts=new WeakMap(),offlineLiveWorks=new Map();
  const submissionReconciler=config.offlineRecovery.enabled?createSubmissionReconciler({rpc,log}):null;
  const offlineWork=config.offlineRecovery.enabled?createOfflineWork({file:path.join(config.dsh.sessionCwd,'offline-work.json'),botUserId:String(onebotApi.clientId),verifyRemoval:(proof,expected)=>submissionReconciler.verifyRemoved(proof,expected),identity:work=>{requestControls.assert(work);const meta=offlineAdmission.get(work),v=requestControls.describe(work);return {actionId:v.id,key:v.key,userId:v.userId,messageId:v.messageId,text:v.text,...meta};},limits:{maxPerKey:config.send.queueMax,maxPending:config.send.queueMaxTotal},secrets:[config.onebot.accessToken,config.onebot.inboundToken,config.backend.wsToken,config.dsh.authToken].filter(Boolean)}):null;
  function stopOfflineActions(result,reason){for(const id of result?.actionIds??[]){const work=offlineLiveWorks.get(id);if(work)requestControls.cancel(work,reason);}return result;}
  function cancelOfflineSource(source){return stopOfflineActions(offlineWork?.cancelSource(source),'offline-source-invalidated');}
  const cachedMessage=view=>({...view.message,images:view.images.map(i=>'base64://'+i.data.toString('base64'))});
  const offlineCoordinator=offlineWork?createOfflineCoordinator({store:offlineWork,
    reconcile:submissionReconciler,
    assertRecovery:(_lease,view)=>{
      assertCurrentPermission({key:view.key,message:view.message});const kind=view.interpretation?.kind;
      if(runtime.mode()==='mute'||runtime.mode()==='queries-only'&&!['query','clarify'].includes(kind))return false;
      if(!['query','clarify'].includes(kind)&&view.message.mentioned!==true&&!interactions.isInvitation(view.message.text)&&interactions.isRestricted(view.key,view.userId))return false;
      return true;
    },
    admitRecovered:(lease,view,{signal})=>{
      const result=requestControls.restore({key:view.key,...view.message},{actionId:view.actionId,assertActive:()=>offlineWork.assert(lease)});
      if(!result.accepted)return null;
      const work=result.work,onAbort=()=>requestControls.cancel(work,'shutdown');signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)onAbort();offlineForWork.set(work,lease);offlineLiveWorks.set(work.id,work);
      return {work,release(){signal.removeEventListener('abort',onAbort);requestControls.finish(work);}};
    },
    dispatch:(lease,admission,view)=>orchestrator.handle({work:admission.work,key:view.key,seq:view.seq,message:cachedMessage(view),offlineBackground:view.background,unavailableImages:view.unavailableImages,recovered:true,contextRecorded:true,interactionObserved:true}),
  }):null;
  // ── 离线队列排空（SPEECH38）──────────────────────────────────────────────────
  // 一次 flush 只取“每个会话最老的一件”是既有的串行节流，不是终点：只要本轮真实推进了
  // 状态且仍有 ready 工作，就必须让出事件循环后有界地继续下一轮。否则 6 分钟看门狗
  // （或流重连）才是唯一推进来源，积压里的消息会先变老再轮到，最后被 TTL 清掉。
  // 续排规则：①只有真实进度才继续（no-change 守卫，避免 unavailable/permission/held 自旋）；
  // ②每轮 setImmediate 让出；③stop 后不再排；④连续轮数有上限，外部触发重置预算。
  // 有界：最多把当前容量内积压（每轮每会话一件）排完；容量本身来自配置，避免无界自旋。
  const OFFLINE_DRAIN_MAX_CONTINUATIONS = Math.max(64, Number(config.send.queueMaxTotal) || 500);
  let offlineFlushStop = false, offlineFlushTimer = null, offlineFlushContinuations = 0, offlineFlushChain = Promise.resolve(), offlineFlushFlight = null;
  function offlineActiveMarkers() {
    const markers = new Map();
    try { for (const job of offlineWork.snapshot()) if (job.state === 'ready' || job.state === 'unconfirmed') markers.set(job.actionId, `${job.state}:${job.revision}`); } catch { /* 快照失败不能伪造进度 */ }
    return markers;
  }
  function offlineProgressed(before) {
    const after = offlineActiveMarkers();
    for (const [actionId, marker] of before) if (after.get(actionId) !== marker) return true;
    return false;
  }
  function offlineHasReady() {
    try { return offlineWork.selectReady({ limit: 1 }).length > 0; } catch { return false; }
  }
  // 有界结构化终点审计：只放身份/状态/错误码/意图类别，绝不带原文、提示词或令牌。
  function auditOfflineOutcomes(reports) {
    for (const report of Array.isArray(reports) ? reports : []) {
      if (!report || typeof report.actionId !== 'string') continue;
      log.audit?.('offline.outcome', {
        actionId: report.actionId,
        status: typeof report.status === 'string' ? report.status : 'unknown',
        ...(typeof report.code === 'string' ? { code: report.code } : {}),
        ...(typeof report.intentKind === 'string' ? { intentKind: report.intentKind } : {}),
      });
    }
  }
  /** 一轮 host flush：串行到本会话上一次 flush 之后，审计本轮 runOne 结果，决定是否续排。 */
  function flushOfflineRound() {
    if (!offlineCoordinator) return Promise.resolve([]);
    const task = offlineFlushChain.then(async () => {
      const before = offlineActiveMarkers();
      const reports = await offlineCoordinator.flush();
      auditOfflineOutcomes(reports);
      if (!offlineFlushStop && offlineProgressed(before) && offlineHasReady()) queueOfflineContinuation();
      return reports;
    });
    offlineFlushChain = task.then(() => {}, () => {});
    return task;
  }
  /** 外部触发（测试/看门狗/流重连/新到消息/启动）：重置连续预算并排队一轮。 */
  function flushOffline() {
    if (!offlineCoordinator) return Promise.resolve([]);
    // 并发调用共享同一个 Promise（既有调度契约：两次 flush 不能各排一轮）。
    if (offlineFlushFlight) return offlineFlushFlight;
    offlineFlushContinuations = 0;
    const round = flushOfflineRound();
    offlineFlushFlight = round;
    const clear = () => { if (offlineFlushFlight === round) offlineFlushFlight = null; };
    round.then(clear, clear);
    return round;
  }
  function queueOfflineContinuation() {
    if (!offlineCoordinator || offlineFlushStop || offlineFlushTimer) return;
    if (offlineFlushContinuations >= OFFLINE_DRAIN_MAX_CONTINUATIONS) return;
    offlineFlushTimer = setImmediate(() => {
      offlineFlushTimer = null;
      if (offlineFlushStop) return;
      offlineFlushContinuations += 1;
      flushOfflineRound().catch((error) => log.warn?.('bridge.offline-drain-failed', { code: error?.code ?? 'INTERNAL' }));
    });
    offlineFlushTimer.unref?.();
  }
  /** 新到消息被更老的 ready 工作挡住时，主动排空，不要等 6 分钟看门狗。 */
  function scheduleOfflineFlush() {
    if (!offlineCoordinator || offlineFlushStop) return;
    offlineFlushContinuations = 0;
    queueOfflineContinuation();
  }
  function stopOfflineDrain() {
    offlineFlushStop = true;
    if (offlineFlushTimer) { clearImmediate(offlineFlushTimer); offlineFlushTimer = null; }
  }

  // FUNCTIONAL-RUNTIME-23：记忆更正/遗忘的旧会话退役安全点。
  // 只有当该会话没有其他成员的有效请求在途时才退役旧 DSH 映射（不打断/不丢失他人查询）；
  // 远端清理确认后才 ACK；失败如实挂起，绝不虚报删除。
  function processSocialInvalidations(key, ignoreRequest = null) {
    if (!socialRuntime?.enabled) return Promise.resolve();
    // rev02/S1：串行安全点（facade 内部按 key 串行），admission/新 prompt 前都会 await 到链尾。
    // ignoreRequest = 本请求自身（已 requests.begin 但尚未复用会话）：它不应把自己算作"他人在途"。
    // 真正无关的在途请求仍会挂起退役，绝不打断；no-session 视为已清；ACK 以持久结果为准。
    return socialRuntime.processRetirements({
      key: key ?? null,
      hasActiveRequest: (k) => { const current = requests.current(k); return current != null && current !== ignoreRequest; },
      retire: (k, opts) => sessions.retire(k, opts),
    }).then((result) => {
      if (result?.deferred) log.audit?.('social.session-invalidation-deferred', { key, id: result.id });
      else if (result?.attempted) log.audit?.('social.session-invalidation', { key, id: result.id, acked: result.acked, error: result.error ?? null });
      return result;
    }).catch((err) => { log.warn?.('social.invalidation-processing-failed', { key, code: err?.code ?? 'INTERNAL' }); return { attempted: false, acked: false, error: String(err?.message ?? err) }; });
  }

  const socialTopics=config.socialTopics.enabled?createSocialTopics({file:path.join(config.dsh.sessionCwd,'social-topics.json'),botUserId:String(onebotApi.clientId),redact:t=>redactString(t,[config.onebot.accessToken,config.onebot.inboundToken,config.backend.wsToken,config.dsh.authToken].filter(Boolean)),log}):null;
  const deliveryJournal=config.deliveryRecovery.enabled?createDeliveryJournal({file:path.join(config.dsh.sessionCwd,'delivery-recovery.json'),botUserId:String(onebotApi.clientId),identity:request=>({actionId:requests.actionId(request),key:request.key,userId:request.message.userId,messageId:request.message.messageId??null,text:String(request.message.text??'')}),secrets:[config.onebot.accessToken,config.onebot.inboundToken,config.backend.wsToken,config.dsh.authToken].filter(Boolean)}):null;
  const toolEffects=deliveryJournal?createToolEffects({journal:deliveryJournal}):null;
  // Separate account ledger leaves chat delivery unchanged. Release rollback exports its
  // two ownership stamps before removing the optional metadata for the older account reader.
  const accountJournal=config.onebot.platform==='qq-account'?createDeliveryJournal({file:path.join(config.dsh.sessionCwd,'account-control.json'),trackAccountOverrides:true,botUserId:String(onebotApi.clientId),identity:request=>({actionId:requests.actionId(request),key:request.key,userId:request.message.userId,messageId:request.message.messageId??null,text:String(request.message.text??'')}),secrets:[config.onebot.accessToken,config.onebot.inboundToken,config.backend.wsToken,config.dsh.authToken].filter(Boolean)}):null;
  const accountEffects=accountJournal?createToolEffects({journal:accountJournal}):null;
  const autonomyState=accountJournal?createAutonomyState({file:path.join(config.dsh.sessionCwd,'autonomy.json'),accountId:String(config.onebot.selfId||onebotApi.clientId),manualRevisions:()=>accountJournal.accountOverrides(),initialPolicy:{timezone:'Asia/Shanghai',quietHours:behavior.get().quietHours??[]}}):null;
  const selfAccountFilter=createSensitiveFilter(config.voice.sensitivePatterns??[]);
  const selfAccountMemory=autonomyState?createSelfAccountMemory({file:path.join(config.dsh.sessionCwd,'self-account.json'),accountId:String(config.onebot.selfId||onebotApi.clientId),timezone:autonomyState.snapshot().policy.timezone,
    filterText:text=>{const secrets=[config.onebot.accessToken,config.onebot.inboundToken,config.backend.wsToken,config.dsh.authToken,config.console.token].filter(Boolean);return {ok:!selfAccountFilter(text)&&!secrets.some(s=>text.includes(s))&&!/(?:cookie|authorization|password|密码|sk-[\w-]+)/i.test(text),text};},
  }):null;
  // Idempotently recover confirmed pre-upgrade autonomous actions, including the birthday post.
  for(const row of autonomyState?.snapshot().actions??[])if(row.status==='confirmed')selfAccountMemory.record({id:'autonomy:'+row.id,at:row.at,operation:row.action==='qzone'?'qzone_publish':'signature_set',input:row.action==='qzone'?{content:row.text,visibility:'friends'}:{signature:row.text},result:{ok:true,accountId:autonomyState.snapshot().accountId,verified:true,details:row.action==='qzone'?{tid:row.tid,visibility:'friends'}:{signature:row.text}},status:'confirmed'});
  const accountControl=accountJournal?createAccountControl({api:onebotApi,platform:config.onebot.platform,expectedSelfId:String(config.onebot.selfId||onebotApi.clientId),effects:{run:(request,options)=>{accountJournal.bindFresh(request);return accountEffects.run(request,options);}},resolveImage:ref=>resolveImageBytes(ref,{fsImpl:fs,maxBytes:config.send.imageMaxBytes}),log,autonomy:autonomyState,onManual:operation=>autonomy?.manualOverride(operation),onAction:event=>selfAccountMemory?.record(event)}):null;
  const collectionSnapshots=new WeakMap();
  function invalidateDeliveryReferences(references){
    const seen=new Set(),queue=[...references];while(queue.length){const ref=queue.shift(),id=JSON.stringify([ref.key,ref.messageId]);if(seen.has(id))continue;seen.add(id);queryTopics.invalidateSource(ref.key,{messageId:ref.messageId});queue.push(...(deliveryJournal?.invalidateSource({key:ref.key,userId:String(onebotApi.clientId),messageId:ref.messageId,isBot:true}).references??[]));}
  }
  const deliveryRecovery=deliveryJournal?createDeliveryRecovery({journal:deliveryJournal,controls:requestControls,queryTopics,offlineWork,invalidateReferences:invalidateDeliveryReferences,invalidateOriginal:source=>{if(source.messageId){queryTopics.invalidateSource(source.key,{userId:source.userId,sourceMessageId:source.messageId});continuations.revoke(source);cancelOfflineSource(source);}}}):null;
  const interactions = createInteractionState({ file: path.join(config.dsh.sessionCwd, 'interaction-boundaries.json'), log });
  const dshIntentJudge = createDshIntentJudge({
    sessions: intentSessions, stream, log,
    onUsage: ({ key, turn, usageObserved, durationMs }) => {
      if (!usageObserved) { log.audit?.('intent.usage-unobserved', { key, durationMs }); return; }
      const buckets = turn.usages.reduce((acc, u) => addBuckets(acc, normalizeUsage(u)), normalizeUsage(null));
      const priced = priceUsage(buckets, { model: config.dsh.model, at: Date.now() });
      turnLog.record({ key, prompt: '辅助意图判别（独立无工具会话）', thinking: '', tools: [], usage: { ...buckets, total: totalTokensOf(buckets) }, cost: priced.cost.total, costTier: priced.rates.tierLabel, model: priced.rates.label, reply: '', durationMs, action: 'intent-classification' });
    },
  });
  const visualSessions = createDshSessions({
    rpc, stream, log,
    config: { ...config, dsh: { ...config.dsh, agentPreset: 'qq-intent', reasoningEffort: 'high' } },
    effort: () => 'high', statePath: path.join(config.dsh.sessionCwd, 'visual-sessions.json'),
  });
  const visualJudge = createDshIntentJudge({ sessions: visualSessions, stream, log,
    timeoutMs: 18000, maxRounds: 1, resolveImages: async images => images,
    onUsage: ({key,turn,usageObserved,durationMs}) => {
      if(!usageObserved){log.audit?.('visual.usage-unobserved',{key,durationMs});return;}
      const buckets=turn.usages.reduce((acc,u)=>addBuckets(acc,normalizeUsage(u)),normalizeUsage(null));
      const priced=priceUsage(buckets,{model:config.dsh.model,at:Date.now()});
      turnLog.record({key,prompt:'当前虚构角色图像复核（独立无工具会话）',thinking:'',tools:[],usage:{...buckets,total:totalTokensOf(buckets)},cost:priced.cost.total,costTier:priced.rates.tierLabel,model:priced.rates.label,reply:'',durationMs,action:'visual-analysis'});
    },
  });
  const dshInspector = createVisualInspector({
    judge: input=>visualJudge.judge(input), log,
    retire: async key=>{
      const result=await visualSessions.retire(key,{reason:'visual-isolation',requireRemoteCleanup:true});
      if(result.cleanupPending||result.tolerations?.length)throw new BridgeError('DSH_UNREACHABLE','视觉复核会话清理未确认');
    },
  });
  const visualInspector = opts.deps?.visualInspector ?? createVisualInspector({
    judge: ({prompt,message,signal}) => generate({input:prompt, images:message.images, signal, timeout:22000}, 'image'), log,
  });
  const referencedPixels = new WeakMap();
  const characterReplyByRequest = new WeakMap();
  function previousVisual(key,message) {
    const rows=context.visualTurns(key);
    const history=context.snapshot(key,{userId:message.userId}).recentTurns;
    const here=history.findIndex(t=>t.messageId===message.messageId);
    if (here<0) return null;
    const earlier=rows.filter(row=>history.slice(0,here).some(t=>t.messageId===row.messageId)
      && !socialRuntime.isMaskedTurn(key,row) && !socialRuntime.isMaskedTurn(key,history.find(t=>t.messageId===row.messageId)));
    if (isCharacterFollowup(message.text)) {
      const match=context.characterReply(key,message);
      const row=match && earlier.find(row=>row.messageId===match.source.messageId && row.userId===match.source.userId);
      const reply=match && history.find(t=>t.messageId===match.replyId);
      if (row && reply && !socialRuntime.isMaskedTurn(key,reply)) return {...row,characterAnswer:match.answer};
    }
    if (message.replyTo) return earlier.find(row=>row.messageId===message.replyTo) ?? null;
    if (!/这张图|刚才.{0,3}图|上[一张幅]+图|图里|图中|截图里|第[一二三四五六七八九0-9]+张|最后一张|^(?:这|她|他)?是谁[？?！!。]*$/.test(message.text??'')) return null;
    return earlier.filter(row=>row.userId===message.userId).at(-1) ?? null;
  }
  function codexRoute(key, intent, message, unavailableImages) {
    if(intent?.source==='forward-record')return isExternalEngine(behavior.get().groupChatEngine);
    if (message.images?.length || unavailableImages?.length) return isExternalEngine(behavior.get().imageEngine);
    return previousVisual(key,message) ? isExternalEngine(behavior.get().imageEngine) : isExternalEngine(behavior.get().groupChatEngine) && useCodexChat(key,intent,message);
  }
  const readPublicPage = opts.deps?.readPublicPage ?? createPublicReader();
  // 测试注入 deps 时不调用真实 DeepSeek 检索（保持离线回归）；线上不传 deps。
  const searchPublicWeb = opts.deps?.searchPublicWeb ?? createWebTools(opts.deps ? {deepseek:null} : {}).find(tool => tool.name === 'web_search').handler;
  let characterReferences = [];
  try { characterReferences = loadCharacterReferences(); }
  catch (error) { log.warn('visual.references-unavailable', {code:error.code ?? 'INVALID_REFERENCE_INDEX'}); }
  const isExplicitCommand = text => isExplicitReadOnlyCommand(text, catalog, {
    readonlyAllow: config.backend.readonlyAllow, deny: config.backend.deny,
  });
  // Admission is deliberately independent of the narrower certainty shortcut.
  // Keep the original command-entry boundary even when a role is absent from the local vocabulary.
  const matchesCommandEntry = text => {
    const raw = checkPolicy(text, { readonlyAllow: config.backend.readonlyAllow, deny: config.backend.deny });
    if (raw.code === 'PERMISSION_DENIED' || String(raw.reason ?? '').includes('不可见')) return false;
    const item = findCatalogItem(catalog, text);
    return item?.readonly === true && (raw.allowed || checkPolicy(item.command, {
      readonlyAllow: config.backend.readonlyAllow, deny: config.backend.deny,
    }, item).allowed);
  };
  // 模型额度：DeepSeek 余额耗尽时 DSH 回合以 402 结束（LLM_QUOTA）。记入健康快照，日志每 10 分钟最多一条。
  const llmQuota = { lastAt: 0, lastLoggedAt: 0, message: '', fallbacks: 0 };
  function noteQuota(err, where) {
    llmQuota.lastAt = Date.now();
    llmQuota.message = String(err?.message ?? '').slice(0, 200);
    if (llmQuota.lastAt - llmQuota.lastLoggedAt >= 600000) {
      llmQuota.lastLoggedAt = llmQuota.lastAt;
      log.warn('dsh.llm-quota', { where, message: llmQuota.message });
    }
  }
  // codex 偶尔会给 JSON 套代码块或多说半句：只取第一个完整对象交给 parseIntent 严格校验。
  const codexJson = text => { const m = String(text ?? '').match(/\{[\s\S]*\}/); return m ? m[0] : String(text ?? ''); };
  const judgeIntent=opts.deps?.intentJudge??(async input=>{inflightTurns+=1;try{
      // 引用的旧图链接可能已过期（QQ 图片 URL 带时效）：下载失败的图丢掉、按文字判别，回复阶段会如实说明图打不开，
      // 不能因为一张图整条消息判别失败、机器人直接不回。
      const images = input.message?.images?.length && isExternalEngine(behavior.get().imageEngine)
        ? (await Promise.allSettled(input.message.images.map(ref => resolveImageBytes(ref,{fsImpl:fs})))).filter(r => r.status === 'fulfilled').map(r => r.value)
        : [];
      if (input.message?.images?.length && images.length < input.message.images.length) log.audit?.('intent.image-unavailable', {key:input.key, missing:input.message.images.length - images.length});
      if (images.length) {
        try {
          return codexJson(await generate({effort:intentEffort('image'),input:input.prompt,images,signal:input.signal,timeout:30000}, 'image'));
        } catch (error) {
          if (!quotaAllowsFallback(error, input.signal)) throw error;
          log.audit?.('codex.quota-fallback', {key:input.key, stage:'image-intent', engine:externalFor('image')});
          return dshIntentJudge.judge(input);
        }
      }
      try { return await dshIntentJudge.judge(input); }
      catch (err) {
        // DSH 判别不可用（额度耗尽/连不上）且群聊引擎是 codex 时改用 codex 判别：
        // 否则整群失声，未判别的消息还会在离线队列里每 6 分钟重放一次、堵住后面的新消息（11-16~11-18 实况）。
        if (err?.code === 'LLM_QUOTA') noteQuota(err, 'intent');
        if (!['LLM_QUOTA', 'DSH_UNREACHABLE'].includes(err?.code) || input.signal?.aborted || !isExternalEngine(behavior.get().groupChatEngine)) throw err;
        log.audit?.('intent.judge-fallback', { key: input.key, code: err.code });
        try { const text = codexJson(await generate({effort:'low',input:input.prompt,signal:input.signal,timeout:20000}, 'chat')); llmQuota.fallbacks += 1; return text; }
        catch { throw err; }
      }
    }finally{inflightTurns=Math.max(0,inflightTurns-1);lastTurnAt=Date.now();}});
  // 意图判别只需分类：图片判别不跟随聊天的 xhigh，最多用 medium，避免一张图卡住整条串行链 30 秒。
  function intentEffort(purpose) { const e = engineEffort(externalFor(purpose)); return ['high','xhigh','max'].includes(e) ? 'medium' : e; }
  const intentResolver=createIntentResolver({context,queryTopics,continuations,socialTopics,isExplicitCommand,mode:()=>runtime.mode(),isInvitation:text=>interactions.isInvitation(text),log,judge:judgeIntent});

  /** 写路径/主动路径共用的 key 白名单复核（与入站准入同一套配置；P3-8）。 */
  function isAllowedKey(key) {
    const [kind, id] = String(key).split(':');
    const allowAll = config.allow.allowAllWhenEmpty === true;
    if (kind === 'group') {
      if ((config.allow.denyGroups ?? []).map(String).includes(id)) return false;
      return (config.allow.groups ?? []).map(String).includes(id) || (allowAll && (config.allow.groups ?? []).length === 0);
    }
    if (kind === 'private') {
      if ((config.allow.denyPrivate ?? []).map(String).includes(id)) return false;
      return (config.allow.private ?? []).map(String).includes(id) || (allowAll && (config.allow.private ?? []).length === 0);
    }
    return false;
  }
  function assertCurrentPermission(request) {
    const { key, message } = request;
    const kind = key.startsWith('group:') ? 'group' : 'private';
    const verdict = admit({ kind, userId: message.userId, groupId: message.groupId }, config.allow);
    if (!verdict.accept) {
      const err = new BridgeError('PERMISSION_DENIED', '原请求者或会话的当前权限已撤销');
      err.permissionBoundary = true;
      err.reason = verdict.reason;
      throw err;
    }
  }
  function validatePermission(request) {
    requests.assertActive(request);
    const forwardSource=forwardRequests.get(request);
    if(forwardSource && !forwardRecords.available(request.key,forwardSource))
      throw Object.assign(new BridgeError('PERMISSION_DENIED','聊天记录来源已撤回或失效'),{requestBoundary:true,reason:'forward-source-revoked'});
    if (secretRequests.has(request) && !secretEnabled()) {
      throw Object.assign(new BridgeError('PERMISSION_DENIED','彩蛋已停用'), {requestBoundary:true});
    }
    const prior=referencedPixels.get(request);
    const visiblePrior=prior && previousVisual(request.key,request.message);
    if (prior && (context.readVisualImages(request.key,prior.row)!==prior.retained
      || visiblePrior?.messageId!==prior.row.messageId
      || prior.row.characterAnswer && visiblePrior?.characterAnswer!==prior.row.characterAnswer
      || !admit({kind:request.key.startsWith('group:')?'group':'private',userId:prior.row.userId,groupId:request.message.groupId},config.allow).accept)) {
      const err=new BridgeError('PERMISSION_DENIED','引用的图片已撤回或失效');
      err.requestBoundary=true;
      throw err;
    }
    const work=workForRequest.get(request),lease=work&&offlineForWork.get(work);if(lease)offlineWork.assert(lease);
    assertCurrentPermission(request);
  }
  function validateRequest(request, meta) {
    validatePermission(request);
    if (meta?.route && (quotaFallbackRequests.has(request) || forwardRequests.has(request))) throw new BridgeError('PERMISSION_DENIED','此回合只生成回复文字');
    interactions.assertAllowed(request);
    queryTopics.assertActive(request);
    if(deliveryJournal&&!deliveryRecovery.isBound(request))deliveryJournal.assertBound(request);
    if(deliveryRecovery?.isBound(request)&&deliveryRecovery.hasResults(request))deliveryJournal.assertBound(request);
    intentResolver.assertAllowed(request, meta);
    socialTopics?.assertAllowed(request);
    if (meta?.command && meta?.catalogItem) queryTopics.validateCommand(request, meta.command, meta.catalogItem);
  }
  function flushOfflineInterpretation(request){
    const work=workForRequest.get(request),lease=work&&offlineForWork.get(work);
    return lease?offlineCoordinator.flushInterpretation(lease):false;
  }
  /**
   * 普通账号 sourced 回访的真实宿主状态：每次预留/发送前由 socialRuntime 重新读取。
   * 只报告当前事实；缺失事实在 runtime 侧 fail-closed，平台能力不从这里获取（权威在
   * src/onebot/capabilities.js）。注意 allow.lurkGroups 是“未点名也投递”的旁观放行，
   * 不是静默/禁发频道，因此不作为主动回访的阻断条件。
   */
  function proactiveHost(ctx = {}) {
    const key = typeof ctx?.key === 'string' ? ctx.key : null;
    const userId = ctx?.userId != null ? String(ctx.userId) : null;
    const sourceMessageId = String(ctx?.source?.messageId ?? ctx?.sourceMessageId ?? '') || null;
    const mode = runtime.mode();
    let keyAllowed = false;
    let allow = false;
    let denied = false;
    let memberRestricted = null;
    let topicClosed = null;
    let activeDiscussion = false;
    let semanticWillingness = null;
    if (key) {
      const sep = key.indexOf(':');
      const kind = sep >= 0 ? key.slice(0, sep) : '';
      const id = sep >= 0 ? key.slice(sep + 1) : '';
      keyAllowed = isAllowedKey(key);
      allow = keyAllowed;
      const knownKind = kind === 'group' || kind === 'private';
      denied = kind === 'group'
        ? (config.allow.denyGroups ?? []).map(String).includes(id)
        : kind === 'private'
          ? (config.allow.denyPrivate ?? []).map(String).includes(id)
          : true;
      topicClosed = false;
      activeDiscussion = requests.current(key) != null;
      if (kind === 'group' && socialTopics) {
        try {
          // owner 必须与提议成员一致：social-topics 的 own(key,userId) 严格过滤 t.userId。
          const ownerId = userId ?? '';
          const snapshot = socialTopics.snapshot(key, { userId: ownerId });
          topicClosed = (snapshot?.topics ?? []).some((topic) => topic?.closed === true
            && (sourceMessageId === null || (topic.sources ?? []).some((s) => String(s?.messageId ?? '') === sourceMessageId)));
        } catch {
          topicClosed = true; // 话题状态不可读时保守不发
        }
      }
      if (userId && knownKind) {
        const verdict = admit({ kind, userId, groupId: kind === 'group' ? id : undefined }, config.allow);
        allow = keyAllowed && verdict.accept === true;
        memberRestricted = interactions.isRestricted(key, userId);
        try {
          semanticWillingness = socialRuntime.evaluateParticipation({ kind: 'chat', key, userId }).allowed !== false;
        } catch {
          semanticWillingness = null;
        }
      }
    }
    const behaviorState = behavior.get();
    const limits = key ? behavior.proactiveLimits(key) : { ok: false, reason: 'missing-key' };
    return {
      key, userId, mode, keyAllowed, allow, denied, topicClosed, activeDiscussion,
      memberRestricted, semanticWillingness,
      quiet: behaviorState.quietHours ? behavior.inQuietHours() : false,
      behaviorAllowed: limits.ok === true,
      behaviorReason: limits.reason ?? null,
      maxPerHour: behaviorState.maxPerHour,
      quietHours: behaviorState.quietHours,
    };
  }
  // Each confirmed QQ acknowledgement belongs to the request that initiated it.
  async function sendForRequest(request, target, message, onDelivered, backendResult=false,onAcknowledged) {
    validateRequest(request);
    if(flushOfflineInterpretation(request))validateRequest(request);
    if(!backendResult){
      const followup=socialRuntime.recheckRequestFollowup(request);
      if(!followup.allow){const error=new BridgeError('PERMISSION_DENIED','来源回访已暂停');error.permissionBoundary=true;error.reason=followup.reason;throw error;}
    }
    const result = await (target.groupId
      ? onebotApi.sendGroupMsg(target.groupId, message)
      : onebotApi.sendPrivateMsg(target.userId, message));
    const messageId = result?.message_id ?? result?.messageId;
    if (!((typeof messageId === 'string' && messageId.trim()) || (typeof messageId === 'number' && Number.isFinite(messageId)))) {
      throw new BridgeError('ONEBOT_ACTION_FAILED','平台返回缺少发送确认，送达结果未确认');
    }
    const acknowledgement={messageId:String(messageId)};if(deliveryJournal&&!deliveryJournal.isSafeAcknowledgement(acknowledgement.messageId,request))throw new BridgeError('ONEBOT_ACTION_FAILED','平台ACK内容无效，送达结果未确认');let counted=false;
    const count=()=>{if(!counted){requests.markDelivered(request);counted=true;}};
    if(deliveryJournal?.hasAcknowledgement(request.key,acknowledgement.messageId)){
      try{await onAcknowledged?.(acknowledgement);}catch{}
      throw new BridgeError('ONEBOT_ACTION_FAILED','平台ACK与已有消息冲突，当前消息送达未确认');
    }
    if(onAcknowledged)await onAcknowledged(acknowledgement,{onAccepted:count});else count();
    await onDelivered?.(acknowledgement);
    const text = message.filter(segment => segment.type === 'text').map(segment => segment.data?.text ?? '').join('');
    if (requests.current(request.key) === request) {
      try { requests.assertActive(request); socialTopics?.delivered(request,{...acknowledgement,backendResult}); }
      catch(err) { if(!err.requestBoundary)log.warn('social-topic.ack-record-failed',{key:request.key,code:err?.code}); }
      try {
        context.push({key:request.key,isBot:true,messageId:acknowledgement.messageId,text:text||(message.some(s=>s.type==='image')?'[图片]':''),characterReply:text?characterReplyByRequest.get(request):undefined});
        if(text)queryTopics.recordReply(request, text, acknowledgement);
      }
      catch (err) { log.warn('query-topic.reply-record-failed', {key:request.key,message:err?.message}); }
      // FUNCTIONAL-RUNTIME-23：只把**确认送达**的表达记入风格/关系观察（工具结果豁免）
      try {
        socialRuntime.afterDelivery({
          source: socialRuntime.normalizeSource({ key: request.key, userId: request.message.userId, messageId: request.message.messageId, text: request.message.text, time: request.message.time, nickname: request.message.nickname }),
          text, toolResult: backendResult === true,
        });
      } catch (err) { log.debug?.('social.after-delivery-failed', { code: err?.code ?? 'INTERNAL' }); }
    }
    return result;
  }
  /** 自动收集群聊图片进表情库（失败只 debug，不影响聊天）。 */
  async function autoCollectStickers(key, refs, owner) {
    if (!config.stickers?.enabled || config.stickers?.autoCollect !== true) return;
    // FUNCTIONAL-RUNTIME-23：自动收集也必须过资格谓词（宿主同意/已知可复用资产才收；
    // 模型/自报 meta 不是授权）。无宿主证据时默认拒绝。
    const hostMeta = socialRuntime.hostImageMeta({ text: owner?.source?.text ?? '', mediaMeta: owner?.source?.mediaMeta ?? [] });
    const eligibility = socialRuntime.stickerEligibility({ source: owner?.source ?? null, meta: hostMeta });
    if (!eligibility.collectible) {
      log.audit?.('sticker.auto-denied', { key, reason: eligibility.reasonCode ?? 'not-collectible' });
      return;
    }
    const maxBytes = config.stickers?.autoMaxBytes ?? 1024 * 1024;
    for (const ref of refs.slice(0, 3)) {
      try {
        const img = await resolveImageBytes(ref, { fsImpl: fs, maxBytes });
        assertCurrentPermission(owner);
        // 异步读图后按来源/范围重查（来源/同意可能已被撤回）
        const recheck = socialRuntime.stickerEligibility({ source: owner?.source ?? null, meta: hostMeta });
        if (!recheck.collectible) { log.audit?.('sticker.auto-denied', { key, reason: recheck.reasonCode ?? 'not-collectible', phase: 'after-read' }); return; }
        const res = stickers.add({
          data: img.data, mime: img.mime, source: 'auto',
          tags: ['表情', '自动收集'],
          desc: '群聊自动收集（可在控制台改标签，标签越准越容易被选中）',
        });
        log.audit?.('sticker.auto-collected', { key, id: res.sticker.id, added: res.added, bytes: img.data.length });
      } catch (err) {
        log.debug?.('sticker.auto-skip', { key, code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 120) });
      }
    }
  }

  /** 模型「收藏当前消息图片」：把可信请求快照的图片加库（manual 来源，标签由模型给）。 */
  async function collectStickerFromMessage(key, { tags = [], desc = '', meta = {} } = {}, request) {
    validateRequest(request);
    const refs = request.message.images;
    if (refs.length === 0) throw new BridgeError('IMAGE_UNRESOLVED', '当前这条消息没有图片可收藏');
    // FUNCTIONAL-RUNTIME-23：模型 meta（consent/reusable/trusted/screenshot=false…）只是不可信提议，
    // 永远不是授权；资格由宿主证据决定，照片/截图/私密/受保护一律拒绝。
    const source = () => socialRuntime.normalizeSource({
      key, userId: request.message.userId, messageId: request.message.messageId,
      text: request.message.text, time: request.message.time, nickname: request.message.nickname,
    });
    const hostMeta = () => socialRuntime.hostImageMeta({ text: request.message.text ?? '', mediaMeta: request.message.mediaMeta ?? [] });
    const eligibility = socialRuntime.stickerEligibility({ source: source(), meta: hostMeta(), modelMeta: meta });
    if (!eligibility.collectible) {
      log.audit?.('sticker.model-collect-denied', { key, reason: eligibility.reasonCode ?? 'not-collectible' });
      return { collected: [], denied: true, reason: eligibility.reasonCode ?? 'not-collectible' };
    }
    const maxBytes = config.stickers?.autoMaxBytes ?? 2 * 1024 * 1024;
    let snapshots=toolEffects?collectionSnapshots.get(request):null;
    if(toolEffects&&!snapshots){snapshots=[];collectionSnapshots.set(request,snapshots);}
    const collected=[],selected=refs.slice(0,3);
    for(const [index,ref] of selected.entries()){
      try{
        if(snapshots&&!snapshots[index])snapshots[index]=resolveImageBytes(ref,{fsImpl:fs,maxBytes});
        const img=await (snapshots?snapshots[index]:resolveImageBytes(ref,{fsImpl:fs,maxBytes}));validateRequest(request);
        const invoke=()=>{
          // 异步读图后按来源/范围/同意重查（撤回、遗忘、同意收回都要尊重）
          const recheck = socialRuntime.stickerEligibility({ source: source(), meta: hostMeta(), modelMeta: meta });
          if (!recheck.collectible) {
            log.audit?.('sticker.model-collect-denied', { key, reason: recheck.reasonCode ?? 'not-collectible', phase: 'after-read' });
            // 结果形状受 tool-effect-records 冻结协议约束：拒绝也如实返回"零收藏"，不虚报成功
            return { ok: true, collected: [] };
          }
          const res=stickers.add({data:img.data,mime:img.mime,source:'manual',tags:Array.isArray(tags)?tags:[],desc},{durable:Boolean(toolEffects)});
          log.audit?.('sticker.collected',{key,id:res.sticker.id,added:res.added,tags:(res.sticker.tags??[]).join('/')});return {ok:true,collected:[res.sticker]};
        };
        const result=toolEffects?await toolEffects.run(request,{kind:'sticker-collect',input:{tags,desc,imageIndex:index,imageHashes:[createHash('sha256').update(img.data).digest('hex')],mime:img.mime},assertActive:()=>{validateRequest(request);return true;},invoke}):invoke();
        collected.push(...result.collected);
      }catch(error){
        if(toolEffects&&error&&typeof error==='object'&&!error.requestBoundary&&!error.permissionBoundary){
          const unconfirmed=error.effect?.state==='unconfirmed'?1:0;
          const mutation={confirmed:collected.length,unconfirmed,notStarted:selected.length-index-unconfirmed};
          const report=new BridgeError(error instanceof BridgeError?error.code:'INTERNAL',`${error.message}；已确认收藏${collected.length}张，${unconfirmed}张结果未确认，${mutation.notStarted}张未开始。未确认动作不重复执行。`);
          report.mutation=mutation;throw report;
        }
        throw error;
      }
    }
    return collected;
  }
  const agentApi = createAgentApi({
    accountControl,
    requests,
    validateRequest,
    deliveryJournal,toolEffects,deliveryMedia:{allowedRoots:Object.values(config.backend.pathMap??{}),maxBytes:config.send.imageMaxBytes},
    onRecoveryDelivered:(request,command,ack)=>{const item=findCatalogItem(catalog,command);queryTopics.recordRecovered(request,deliveryJournal.deliveryFact(request,command,ack.messageId),item,ack);},
    catalog, context, queryTopics, backend, deliveryGapMs: config.send.gapMs, deliverySendTimeoutMs: config.onebot.actionTimeoutMs,
    isBackendEnabled: () => runtime.backendEnabled(),
    ...(config.stickers?.enabled ? { behavior, stickers } : {}),
    imageMaxBytes: config.send.imageMaxBytes,
    collectSticker: (key, opts, request) => collectStickerFromMessage(key, opts, request),
    ...(config.knowledge?.enabled ? { knowledge } : {}),
    sender: {
      sendFrame:({key,request,segments,onAcknowledged})=>sendForRequest(request,key.startsWith('group:')?{groupId:key.slice(6)}:{userId:key.slice(8)},segments,undefined,false,onAcknowledged),
      send: async ({ key, text, images, replyToMessageId, atUserId, request, onDelivered,onAcknowledged, backendResult, noticePrefix }) => {
        // 模型可能把静默标记塞进工具参数：这里同样按控制标记处理
        const appliedText = backendResult ? {silent:false,text:String(text ?? '')} : applySilence(text);
        if (appliedText.silent) {
          log.audit?.('agent.silence', { key });
          return { ok: true, silent: true, delivered: 0 };
        }
        text = appliedText.text;
        const target = key.startsWith('group:')
          ? { groupId: key.slice('group:'.length) }
          : { userId: key.slice('private:'.length) };
        // OneBot v11 段形状：`{type, data:{...}}`（text 的载荷键是 text，不是裸字符串）
        if(backendResult&&noticePrefix){
          const combined=[{type:'text',data:{text:String(noticePrefix)+(text?'\n'+text:'')}}];
          if(replyToMessageId)combined.push({type:'reply',data:{id:String(replyToMessageId)}});
          for(const image of images??[]){const data=typeof image==='string'?image:image?.data;if(data)combined.push({type:'image',data:{file:data}});}
          await sendForRequest(request,target,combined,onDelivered,true,onAcknowledged);if(text)recent.push({key,dir:'out',text});return {ok:true,delivered:1};
        }
        let delivered = 0;
        const segments = [];
        if (atUserId) segments.push({ type: 'at', data: { qq: String(atUserId) } });
        if (text) segments.push({ type: 'text', data: { text } });
        if (replyToMessageId && (!backendResult || segments.length>0)) segments.push({ type: 'reply', data: { id: String(replyToMessageId) } });
        if (segments.length > 0) {
          await sendForRequest(request, target, segments, onDelivered, backendResult,onAcknowledged);
          delivered += 1;
        }
        for (const image of images ?? []) {
          const data = typeof image === 'string' ? image : image?.data;
          if (!data) continue;
          const message = [{ type: 'image', data: { file: data } }];
          if(backendResult&&replyToMessageId&&segments.length===0)message.unshift({type:'reply',data:{id:String(replyToMessageId)}});
          await sendForRequest(request, target, message, onDelivered, backendResult,onAcknowledged);
          delivered += 1;
        }
        if (text) recent.push({ key, dir: 'out', text });
        return { ok: true, delivered };
      },
    },
    history: opts.deps?.history ?? {
      list: async (key, { limit }) => {
        const groupId = key.startsWith('group:') ? key.slice('group:'.length) : null;
        if (!groupId) return [];
        const res = await onebotApi.call('get_group_msg_history', { group_id: groupId, count: limit });
        const deniedUsers = new Set((config.allow.denyUsers ?? []).map(String));
        return (res?.messages ?? []).filter(m => !deniedUsers.has(String(m?.user_id ?? ''))).map((m) => {
          const event = normalizeEvent({ ...m, post_type: 'message', message_type: 'group', group_id: groupId, self_id: onebotApi.clientId }, { selfId: onebotApi.clientId });
          return {
            messageId: event.messageId ?? null,
            userId: event.userId ?? null,
            nickname: event.nickname || event.userId || null,
            text: Array.isArray(m.message)
              ? m.message.map((seg) => (seg.type === 'text' ? seg.data?.text ?? '' : `[${seg.type}]`)).join('')
              : event.text ?? '',
            replyTo: event.replyTo ?? null,
            atList: event.atList ?? [],
            mentionedSelf: event.mentionedSelf === true,
            mentionedOthers: event.mentionedOthers === true,
            isBot: Boolean(event.userId && event.userId === String(onebotApi.clientId)),
          };
        });
      },
      unread: async (key, { limit, afterSeq }) => {
        const list = opts.deps?.recent?.list ? await opts.deps.recent.list(key, { limit, afterSeq }) : [];
        return list;
      },
      markRead: async (key, { upToSeq,durable=false }) => {
        watermark.mark(key,durable?upToSeq:Number(upToSeq),{durable});
        return watermark.get(key);
      },
    },
    health: opts.deps?.health,
    log,
    limits: { perMinute: config.agentApi.callsPerMinute ?? 30 },
    // 策略与敏感词在**本地面**收口：模型不能绕过（§6.1/§7.3/§11.4）
    readonlyAllow: config.backend.readonlyAllow,
    deny: config.backend.deny,
    sensitivePatterns: config.voice.sensitivePatterns ?? [],
    // 写路径白名单复核（P3-8）：与入站准入用同一套配置
    isAllowedKey,
  });

  const dedupe = createDedupe({ windowMs: config.send.dedupeWindowMs });
  const queue = createQueue({ max: config.send.queueMax, maxTotal: config.send.queueMaxTotal });

  // ── 普通账号（onebot.platform=qq-account）有界 sourced 回访调度器 ──
  // 只有能力解析器确认的普通账号才创建；官方通道保持没有调度器的既有行为。
  // 预留/重查/结算全部走社交运行时的既有持久生命周期；冷发文本必须复用既有出站策略/格式化。
  const coldSensitiveFilter = createSensitiveFilter(config.voice.sensitivePatterns ?? []);
  const coldSecrets = [
    config.onebot.accessToken, config.onebot.inboundToken, config.backend.wsToken,
    config.dsh.authToken, config.console?.token,
  ].filter((v) => typeof v === 'string' && v.length > 0);
  /** 冷发文本出站策略：既有敏感词闸门 + 配置密钥拒绝 + 既有 sanitize（CQ/控制符/Markdown）。 */
  function coldOutboundText(raw) {
    const source = String(raw ?? '');
    if (!source.trim()) return { ok: false, reason: 'empty' };
    if (coldSensitiveFilter(source)) return { ok: false, reason: 'sensitive' };
    const cleaned = sanitize(source).slice(0, 400); // bounded one text message (proposal bound stays 400)
    if (!cleaned) return { ok: false, reason: 'empty-after-format' };
    if (coldSensitiveFilter(cleaned)) return { ok: false, reason: 'sensitive' };
    for (const secret of coldSecrets) {
      if (source.includes(secret) || cleaned.includes(secret)) return { ok: false, reason: 'configured-secret' };
    }
    return { ok: true, text: cleaned };
  }
  // Isolated map + tools-disabled preset. No global DSH plugin, no shared conversational inbox.
  const reflectionSessions=autonomyState?createDshSessions({rpc,stream,log,
    config:{...config,dsh:{...config.dsh,agentPreset:'qq-reflect',reasoningEffort:'low',workspaceTitle:'QQ 自主心情'}},effort:()=> 'low',
    statePath:path.join(config.dsh.sessionCwd,'reflection-sessions.json'),
  }):null;
  const reflection=reflectionSessions?createDshReflection({sessions:reflectionSessions,stream,log,onUsage:({key,turn,usageObserved,durationMs})=>{
    if(!usageObserved){log.audit?.('autonomy.usage-unobserved',{durationMs});return;}
    const buckets=(turn?.usages??[]).reduce((sum,u)=>addBuckets(sum,normalizeUsage(u)),normalizeUsage(null));
    const priced=priceUsage(buckets,{model:config.dsh.model,at:Date.now()});
    turnLog.record({key,prompt:'自主心情反思（独立无工具会话）',thinking:'',tools:[],usage:{...buckets,total:totalTokensOf(buckets)},cost:priced.cost.total,costTier:priced.rates.tierLabel,model:priced.rates.label,reply:'',durationMs,action:'autonomy-reflection'});
  }}):null;
  const autonomyHostReady=()=>config.social.enabled===true&&runtime.mode()==='normal'&&stream.isConnected()&&inflightTurns===0&&Date.now()-lastInboundAt>=15000;
  autonomy=autonomyState?createAutonomy({state:autonomyState,accountControl,log,
    ownActions:()=>selfAccountMemory?.recentActions()??[],
    reflect:opts.deps?.reflection??((input,options)=>reflection.reflect(input,options)),
    persona:()=>persona.text+'\n'+String(behavior.get().personaExtra??''),
    // Only operator-owned persona interests. Group/member memories are deliberately not exported to Qzone drafting.
    interests:()=>config.social.personaInterests.map(i=>typeof i==='string'?i:String(i.topic??'')).filter(Boolean).slice(0,8),
    filterText:coldOutboundText,assertHost:autonomyHostReady,
    getHost:async()=>{
      if(!autonomyHostReady())return {ready:false,reason:'chat-priority-or-mode'};
      const health=await accountHealth.get();return {ready:health.status==='online'&&!health.stale,reason:health.status};
    },
  }):null;
  const initiativeDispatcher = socialRuntime.sourcedProactiveStatus().enabled === true
    ? createInitiativeDispatcher({
      getHost: proactiveHost,
      reserve: (opts = {}) => socialRuntime.reserveSourcedDue(opts),
      recheck: ({ reservation, host }) => socialRuntime.recheckSourcedDue({
        id: reservation.id, handle: reservation.handle, key: reservation.key, userId: reservation.target, host,
      }),
      settle: ({ reservation, outcome, reason }) => socialRuntime.settleSourcedFollowup({
        id: reservation.id, handle: reservation.handle, outcome, reason,
      }),
      send: async ({ key, content }) => {
        // Existing outbound policy/formatting, applied to cold text only; normal query/tool send path untouched.
        const policy = coldOutboundText(content);
        if (!policy.ok) {
          const err = new BridgeError('SENSITIVE_BLOCKED', '主动回访文本被出站策略拒绝');
          err.definitive = true;
          err.policyReason = policy.reason;
          throw err; // no text/secret in message, no transport call, terminal in dispatcher
        }
        const text = policy.text;
        const target = key.startsWith('group:')
          ? { groupId: key.slice('group:'.length) }
          : { userId: key.slice('private:'.length) };
        const result = target.groupId
          ? await onebotApi.sendGroupMsg(target.groupId, [{ type: 'text', data: { text } }])
          : await onebotApi.sendPrivateMsg(target.userId, [{ type: 'text', data: { text } }]);
        const messageId = result?.message_id ?? result?.messageId;
        // 真实平台回执才可声称送达；缺 ID 交给调度器按 unknown 挂起，绝不构造假 ID。
        if (typeof messageId === 'string' && messageId.trim().length > 0) return { ok: true, messageId, sentText: text };
        if (typeof messageId === 'number' && Number.isFinite(messageId)) return { ok: true, messageId, sentText: text };
        return { ok: false, unknown: true };
      },
      intervalMs: config.social?.initiative?.dispatchIntervalMs,
      cooldownMs: config.social?.initiative?.dispatchCooldownMs,
      budgetPerHour: behavior.get().maxPerHour,
      onDelivered: recordColdDelivery,
      log,
    })
    : null;

  /**
   * 真实 ACK 后的冷发记账（恰好一次，由调度器保证）：
   *  - 既有 behavior 主动发言计数（与闲聊/跟话共享小时上限/冷却）；
   *  - 真实 ACK 即把实际平台 ID + 实际 SENT 清洗文本写入 context/recent；持久化引用另判；
   *  - 社交引用链只接受“真实登记来源 + 同一 owner + 未关闭话题”，不伪造 inbound/request，
   *    不复活撤回/关闭来源；失败如实审计，不声称持久链接。
   */
  function recordColdDelivery({ key, target, proposalId, messageId, sentText, persisted } = {}) {
    try { behavior.markSpoke(key); } catch { /* observation only, never affects delivery truth */ }
    try {
      const ackId = String(messageId ?? '');
      const text = String(sentText ?? '');
      if (!ackId || !text) {
        log.warn('cold.output-unrecorded', { reason: 'missing-ack-or-sent-text', key });
        return;
      }
      // 实际平台 ID + 实际 SENT 文本（不是未发送的 proposal 文本）：有真实 ACK 就是真实 bot 输出，
      // 即使 ledger 因在途撤回/关闭而无法持久化，也必须如实记录这条输出；但verified引用另判。
      context.push({ key, isBot: true, messageId: ackId, text });
      recent.push({ key, dir: 'out', text });
      if (persisted !== true) {
        log.audit?.('cold.ack-not-durable', { key, proposalId, messageId: ackId });
        return;
      }
      const record = socialRuntime.initiative.get(proposalId);
      const source = record?.source ?? null;
      if (!record || !source) {
        log.warn('cold.reference-unrecorded', { reason: 'missing-source', key, proposalId });
        return;
      }
      const reference = socialTopics
        ? socialTopics.recordBotReference({
          key, userId: record.target, sourceMessageId: source.messageId, messageId: ackId, text,
        })
        : { ok: false, reason: 'social-topics-disabled', persisted: false };
      if (reference?.ok !== true || reference?.persisted !== true) {
        log.audit?.('cold.reference-not-durable', {
          key, proposalId, messageId: ackId,
          reason: reference?.reason ?? null, persisted: reference?.persisted === true,
        });
        return;
      }
      log.audit?.('cold.reference-recorded', { key, proposalId, messageId: ackId, linked: reference.linked });
    } catch (err) {
      log.warn('cold.post-ack-record-failed', { code: err?.code ?? 'INTERNAL' });
    }
  }

  /** 返回跳过原因（burst/stale/filler）；点名、叫名字、回复机器人、命令、待答追问、改正一律不跳过。 */
  /** 没点名、结尾没说完的群消息：最多等 12 秒，期间群里来了新消息就交给 coalesceReason 合并掉这条。 */
  async function holdForContinuation(input, control) {
    const { key, message, work } = input;
    if (!key.startsWith('group:') || input.recovered || input.deliveryPlan || !work || control?.controlKind) return;
    if (message.mentioned === true || message.images?.length || interactions.isInvitation(message.text) || isExplicitCommand(message.text)) return;
    if (message.replyTo && context.snapshot(key, { userId: message.userId }).recentTurns.some(t => t.isBot && t.messageId === message.replyTo)) return;
    const text = String(message.text ?? '').trim();
    if (!text || !looksUnfinished(text)) return;
    const mine = arrivalOf.get(work);
    if (!mine) return;
    const started = Date.now();
    while (Date.now() - started < HOLD_FOR_CONTINUATION_MS && !(input.signal ?? work.signal)?.aborted && (latestArrival.get(key) ?? 0) <= mine.arrival) {
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    log.audit?.('intent.held', { key, ms: Date.now() - started, continued: (latestArrival.get(key) ?? 0) > mine.arrival });
  }

  function coalesceReason(input, control) {
    const { key, message, work } = input;
    if (!key.startsWith('group:') || input.recovered || input.deliveryPlan || !work) return null;
    if (control?.correctionOf || control?.controlKind || continuationForWork.get(work)) return null;
    if (message.mentioned === true || interactions.isInvitation(message.text) || isExplicitCommand(message.text)) return null;
    if (message.replyTo && context.snapshot(key, { userId: message.userId }).recentTurns.some(t => t.isBot && t.messageId === message.replyTo)) return null;
    try { if (queryTopicActive(queryTopics.preview({ key, message })?.queryTopic)) return null; } catch { return null; }
    const mine = arrivalOf.get(work);
    if (mine && (latestArrival.get(key) ?? 0) > mine.arrival) return 'burst';
    if (mine && Date.now() - mine.at > COALESCE_STALE_MS) return 'stale';
    if (isFiller(message)) return 'filler';
    return null;
  }

  const orchestrator = createOrchestrator({
    forwardContext:async request=>{
      const source=forwardRequests.get(request);
      if(!source)return null;
      const check=()=>validatePermission(request);
      try{return await forwardRecords.read(request.key,source,check);}
      catch(error){check();return {unavailable:true};}
    },
    selfAccountContext:input=>selfAccountMemory?.context(input)??[],
    styleProfile:key=>styleLearner.promptFor(key),
    // 同一个人在这条之后又发了（非语气词的）新消息：说明话没说完，插话回复作废。
    supersededBySameUser:input=>{const mine=input.work&&arrivalOf.get(input.work);return Boolean(mine&&(latestByUser.get(input.key+'|'+input.message?.userId)??0)>mine.arrival);},
    log, catalog, context, queryTopics, sessions, persona, runtime, behavior, interactions, socialTopics, social: socialRuntime, validateRequest: validatePermission,
    prepareWork:async input=>{
      if(!offlineCoordinator||input.deliveryPlan)return input;
      if(input.recovered){const view=offlineWork.describe(offlineForWork.get(input.work));return {...input,message:cachedMessage(view),offlineBackground:view.background,unavailableImages:view.unavailableImages};}
      requestControls.assert(input.work);const images=[],unavailableImages=[];
      if(input.message.images.length>8)throw new BridgeError('IMAGE_TOO_LARGE','原消息附图数量超过离线恢复上限');
      for(const [index,ref] of input.message.images.entries()){
        try{images.push({...await resolveArrivedImage(input.message,ref,index),name:`original-image-${index+1}`});}
        catch(error){unavailableImages.push({index,code:['IMAGE_TOO_LARGE','IMAGE_UNSUPPORTED'].includes(error.code)?error.code:'IMAGE_UNRESOLVED'});}
        requestControls.assert(input.work);
      }
      const lease=await offlineCoordinator.async.admit(input.work,{message:input.message,images,unavailableImages,background:input.offlineBackground??[],dependencies:requestControls.describe(input.work).correctionOf?.offlineSources??[]});requestControls.assert(input.work);assertCurrentPermission(input);offlineForWork.set(input.work,lease);offlineLiveWorks.set(input.work.id,input.work);
      const view=offlineWork.describe(lease);const offlineDeferred=!offlineCoordinator.isNextReady(lease);
      // 新消息被更老的 ready 工作挡住：它本身不会走模型，必须立即排空积压（有界续排），
      // 不能把推进会留给 6 分钟看门狗或流重连，否则每条新消息都会在等待中变老。
      if(offlineDeferred)scheduleOfflineFlush();
      return {...input,message:cachedMessage(view),unavailableImages,offlineDeferred};
    },
    deferFailure:async(input,error)=>{
      const lease=input.work&&offlineForWork.get(input.work);
      if(!lease||error?.requestBoundary||error?.permissionBoundary||error?.interactionBoundary)return null;
      if(!offlineWork.isWritable())throw error;
      const view=offlineWork.describe(lease),attempt=view.attempts.at(-1);
      if(view.state==='preparing'){await offlineCoordinator.async.defer(lease,{requestId:attempt.requestId,code:error?.code??'INTERNAL'});return {action:'queued',code:error?.code??'INTERNAL'};}
      if(['dispatching','accepted'].includes(view.state)){await offlineCoordinator.async.settle(lease,{submission:'unknown',requestId:attempt.requestId,code:error?.code??'INTERNAL'});return {action:'offline-unconfirmed'};}
      return null;
    },
    settleWork:async(input,result)=>{
      const lease=input.work&&offlineForWork.get(input.work);if(!lease)return result;
      let view;try{view=offlineWork.describe(lease);}catch(error){if(error.requestBoundary)return result;throw error;}
      if(result.reason==='session-isolation-storage'&&view.state==='ready'){await offlineCoordinator.async.defer(lease,{code:'CONFIG_INVALID'});return {action:'queued',code:'CONFIG_INVALID'};}
      if(input.intent?.kind==='unavailable'&&view.state==='ready'){await offlineCoordinator.async.defer(lease,{code:input.intent.code??'DSH_UNREACHABLE'});return {action:'queued',code:input.intent.code};}
      if(!['queued','offline-unconfirmed','request-cancelled'].includes(result.action)&&['ready','accepted'].includes(view.state))await offlineCoordinator.async.complete(lease,{action:result.action});
      return result;
    },
    resolveIntent: async input => {
      if(input.work)requestControls.assert(input.work);
      const lease=input.work&&offlineForWork.get(input.work),original=lease&&offlineWork.describe(lease);
      if(input.message.forwardSource && !input.deliveryPlan) {
        const passive=!input.message.mentioned && /^\s*(?:\[合并转发\]\s*)+$/u.test(input.message.text);
        return {kind:runtime.mode()==='mute'?'muted':passive?'external':'query',source:'forward-record'};
      }
      if(original?.interpretation)return {kind:runtime.mode()==='mute'?'muted':original.interpretation.kind,source:'offline-work'};
      if(input.recovered){
        // 离线重放：非点名闲聊超过聊天 TTL（5 分钟）判出来也只会过期，直接收口，不再白跑一次模型判别。
        const age=Date.now()-(original?.createdAt??Date.now());
        if(input.key.startsWith('group:')&&age>=300000&&input.message?.mentioned!==true&&!isExplicitCommand(input.message?.text)&&!interactions.isInvitation(input.message?.text)){
          log.audit?.('intent.coalesced',{key:input.key,reason:'stale-recovery',ageSec:Math.round(age/1000)});
          return {kind:'external',source:'coalesced'};
        }
        const ctx=createContextStore();for(const turn of original.background)ctx.push({key:input.key,...turn});
        const q=createQueryTopics({catalog,context:ctx}),social=socialTopics?createSocialTopics({botUserId:String(onebotApi.clientId)}):null;
        social?.observe({key:input.key,...input.message},{eligible:true});
        const resolver=createIntentResolver({context:ctx,queryTopics:q,socialTopics:social,isExplicitCommand,mode:()=>runtime.mode(),isInvitation:t=>interactions.isInvitation(t),judge:judgeIntent,log});
        const intent=await resolver.resolve({...input,signal:input.work.signal});offlineContexts.set(input.work,{query:q,social});
        return intent;
      }

      if(input.deliveryPlan)return {kind:input.deliveryPlan.status==='selected'?'query':'clarify',source:'request-control'};
      const control=input.work?requestControls.describe(input.work):null;
      if(control?.clarification||control?.needsClarification)return {kind:'clarify',source:'request-control'};
      await holdForContinuation(input, control);
      const skip=coalesceReason(input,control);
      if(skip){log.audit?.('intent.coalesced',{key:input.key,reason:skip});return {kind:'external',source:'coalesced'};}
      if(runtime.mode()==='normal' && !control?.controlKind && isStickerRequest(input.key,input.message)) {
        return {kind:'direct',source:'sticker-request'};
      }
      if (!control?.controlKind && !input.unavailableImages?.length && secretEnabled()) {
        const {key, message} = input;
        const reply = message.replyTo && context.snapshot(key,{userId:message.userId}).recentTurns.find(t => t.isBot && t.messageId === message.replyTo);
        const secret = activeSecret();
        const cue = secret?.cue(key, message, Boolean(reply && !reply.characterReply));
        if (cue && !previousVisual(key, message) && !isExplicitCommand(message.text)) {
          const social = socialTopics?.capture({key, message});
          const socialDecision = social && socialTopics.select(social.capture, {kind:'chat'});
          return {kind:'chat', source:'dragon-secret', cue, socialDecision};
        }
      }
      const resolved=await intentResolver.resolve({...input,signal:input.work?.signal,correction:control?.correctionOf});
      if(control?.controlKind==='correct'&&!['query','clarify'].includes(resolved.kind))return {kind:'clarify',source:'request-control'};
      const inherited=input.work?continuationForWork.get(input.work):null;
      const intent=inherited?Object.freeze({...resolved,continuation:inherited}):resolved;
      if(input.work&&resolved.continuation)linkContinuation(input.work,resolved.continuation);
      if(input.work)requestControls.assert(input.work);
      return intent;
    },
    assertWork: input => {if(input.work)requestControls.assert(input.work);},
    finishWork: input => {if(input.work){const lease=offlineForWork.get(input.work);if(lease)offlineCoordinator.release(lease);if(offlineLiveWorks.get(input.work.id)===input.work)offlineLiveWorks.delete(input.work.id);deliveryRecovery?.release(input.work);questionWatchForWork.get(input.work)?.();questionWatchForWork.delete(input.work);continuations.release(continuationForWork.get(input.work));continuationForWork.delete(input.work);if(input.work.signal.aborted)continuations.revoke(input.work);requestControls.finish(input.work);}},
    hostRecovery:async input=>{
      const {request,deliveryPlan}=input,commands=deliveryRecovery.commands(request);
      if(deliveryRecovery.hasResults(request)){const result=await agentApi.resumeDelivery(request,commands);return {action:'delivery-recovery',...result};}
      validateRequest(request);const target=request.key.startsWith('group:')?{groupId:request.key.slice(6)}:{userId:request.key.slice(8)};
      await sendForRequest(request,target,[{type:'text',data:{text:deliveryRecovery.notice(deliveryPlan)}}]);return {action:'delivery-recovery',status:deliveryPlan.status};
    },
    beforeMain: async request => {
      // rev02/S1 退役所有权屏障：新 prompt/会话复用前串行处理本 key 的失效退役。
      // 本请求自身不算"他人在途"；真正无关的在途请求仍会挂起，不打断。
      await processSocialInvalidations(request.key, request);
      if(cancelledMains.has(request.key)){if(flushOfflineInterpretation(request))validateRequest(request);await cleanCancelledMain(request.key);}
      const work=workForRequest.get(request),lease=work&&offlineForWork.get(work);
      if(lease){
        const attempt=offlineWork.describe(lease).attempts.at(-1),current=sessions.snapshot().sessions[request.key];
        const ambiguous=offlineWork.selectUnconfirmed({key:request.key,limit:1024}).some(other=>offlineWork.describe(other).attempts.at(-1)?.sessionId===current);
        const original=ambiguous?current:attempt?.state==='removed'?attempt.sessionId:null;
        if(original){if(flushOfflineInterpretation(request))validateRequest(request);sessions.isolateForRecovery(request.key,{sessionId:original,assertActive:()=>{validateRequest(request);return true;}});}
      }
      if(work)requestControls.markMain(work);
      if(lease){await offlineCoordinator.async.startAttempt(lease,{sessionId:null,requestId:randomUUID()});validateRequest(request);}
    },
    deliveredForRequest: request => request ? requests.delivered(request) : 0,
    controlContext: request => {
      const work=workForRequest.get(request);if(!work)return null;
      const view=requestControls.describe(work);
      return view.clarification?{kind:view.controlKind,cancelled:0,candidates:view.clarification.map(c=>c.questionId?{...c,pending:queryTopics.pendingExists(request.key,request.message.userId,c)}:c)}:null;
    },
    withRequest: async (input, next) => {
      if(input.work)requestControls.assert(input.work);
      const request = requests.begin({...input,signal:input.work?.signal,actionId:input.work?.id});
      if(input.work)workForRequest.set(request,input.work);
      if(input.intent.source==='forward-record' && input.message.forwardSource)
        forwardRequests.set(request,{...input.message.forwardSource});
      let unwatchQuestion=()=>{};
      try {
        questionWatchForWork.get(input.work)?.();questionWatchForWork.delete(input.work);
        if (input.intent.source === 'dragon-secret') secretRequests.add(request);
        intentResolver.bind(request, input.intent);
        const lease=input.work&&offlineForWork.get(input.work),saved=lease&&offlineWork.describe(lease),isolated=input.work&&offlineContexts.get(input.work),known=['query','clarify','chat','direct'].includes(input.intent.kind);
        const guard=()=>offlineWork.assert(lease),sourcesGuard=()=>!['cancelled','superseded','expired','failed'].includes(offlineWork.describe(lease).state);
        if(saved?.interpretation&&known){
          queryTopics.bindOffline(request,{view:saved.interpretation.queryView,assertActive:guard,assertSources:sourcesGuard});
          if(socialTopics)socialTopics.bindOffline(request,{view:saved.interpretation.socialView,assertActive:guard,assertSources:sourcesGuard});
        }else if(isolated&&known){
          isolated.query.bind(request,input.intent);const view=isolated.query.offlineView(request,{botUserId:String(onebotApi.clientId)});if(input.intent.kind==='query'&&!view.domain&&!isExplicitCommand(request.message.text))view.needsClarification=true;queryTopics.bindOffline(request,{view,assertActive:guard,assertSources:sourcesGuard});
          if(socialTopics){isolated.social.bind(request,input.intent.socialDecision,{kind:input.intent.kind,invited:interactions.isInvitation(request.message.text)});socialTopics.bindOffline(request,{view:isolated.social.offlineView(request),assertActive:guard,assertSources:sourcesGuard});}
        }else{
          if(socialTopics&&known)socialTopics.bind(request,input.intent.socialDecision,{kind:input.intent.kind,invited:interactions.isInvitation(request.message.text)});
          queryTopics.bind(request,input.intent,{correction:input.work?requestControls.describe(input.work).correctionOf:null,assertSources:lease?sourcesGuard:undefined});
        }
        const dependencies=lease||deliveryJournal?[...new Map([...queryTopics.deliverySources(request,String(onebotApi.clientId)),...(known?socialTopics?.deliverySources(request)??[]:[])].map(s=>[JSON.stringify(s),s])).values()]:[];
        if(lease&&!saved.interpretation&&known)offlineCoordinator.stageInterpret(lease,{kind:input.intent.kind,queryView:queryTopics.offlineView(request,{botUserId:String(onebotApi.clientId)}),...(socialTopics?{socialView:socialTopics.offlineView(request)}:{})},{dependencies});
        if(deliveryJournal){if(input.deliveryPlan)deliveryRecovery.bind(request,input.deliveryPlan,input.work);else deliveryJournal.bindFresh(request,{dependencies});}
        if(input.work){
          unwatchQuestion=queryTopics.watch(request,()=>requestControls.cancel(input.work,'question-source-invalidated'));
          requestControls.linkContext(input.work,{snapshot:queryTopics.correctionContext(request),assertActive:()=>queryTopics.assertActive(request)});
        }
        return await next({ ...input, token: request.token, message: request.message, request });
      } finally {
        try {
          if(forwardRequests.has(request)) {
            const lease=input.work && offlineForWork.get(input.work);
            let archive=true;
            if(lease){try{archive=!['unconfirmed','dispatching'].includes(offlineWork.describe(lease).state);}catch{archive=false;}}
            await sessions.finishTransient(request.key,{archive});
          }
          flushOfflineInterpretation(request);
        } finally {
          unwatchQuestion();
          if(input.work?.signal.aborted||requests.cancelReason(request))deliveryRecovery?.cancelBound(request);
          requests.end(request);
          // 请求结束后是安全点：处理记忆更正/遗忘触发的旧会话退役（他人在途则挂起）
          processSocialInvalidations(request.key);
          if(input.work?.signal.aborted||requests.cancelReason(request))queryTopics.invalidateRequest(request);
          if(input.work && requestControls.describe(input.work).mainTouched && (input.work.signal.aborted || requests.cancelReason(request))) {
            cancelledMains.add(request.key);
            sessions.dropPending?.(request.key,requests.actionId(request));
            try {await cleanCancelledMain(request.key);}catch(err){log.warn('request.main-cleanup-pending',{key:request.key,code:err?.code});}
          }
        }
      }
    },
    accountControlEnabled: Boolean(accountControl),
    stickers: config.stickers?.enabled ? {list: () => stickers.list(), search: (query, options) => stickers.search(query, options)} : null,
    knowledge: config.knowledge?.enabled
      ? { search: (q, o) => knowledge.search(q, o), touch: (ids) => knowledge.touch(ids) }
      : null,
    // 只读策略：候选/提示里绝不能出现会写数据或被禁的命令（§7.3）
    policy: (command, item) => checkPolicy(command, {
      readonlyAllow: config.backend.readonlyAllow,
      deny: config.backend.deny,
    }, item).allowed,
    router: { route: routeFn },
    sender: {
      send: async ({ key, text, replyToMessageId, request }) => {
        const target = key.startsWith('group:')
          ? { groupId: key.slice('group:'.length) }
          : { userId: key.slice('private:'.length) };
        const segments = [];
        if (text) segments.push({ type: 'text', data: { text } });
        if (replyToMessageId && config.send.replyToTrigger) segments.push({ type: 'reply', data: { id: String(replyToMessageId) } });
        if (segments.length === 0) return { ok: true, skipped: true };
        const sent = await sendForRequest(request, target, segments);
        recent.push({ key, dir: 'out', text });
        return sent;
      },
    },
    sendSticker: ({key,request,id,explicit}) => agentApi.sendSticker({id},key,request,{explicit}),
    useCodexChat:codexRoute,
    turnRunner: opts.deps?.turnRunner ?? (async ({ sessionId, key, prompt, message, request, intent, unavailableImages=[], recovered=false }) => {
      // **先订阅再投递**：全栈联调时实测，模型可能在 `session/follow` 建立之前就产出
      // assistant/message，导致我们只收到 turn/end、文本丢失（表现为"空回合"、
      // 闲聊时群里没有回复）。先把订阅挂上，再投递 prompt。
      const waitController = new AbortController();
      const requestSignal=requests.signal(request);
      const onRequestAbort=()=>waitController.abort();
      requestSignal?.addEventListener('abort',onRequestAbort,{once:true});
      if(requestSignal?.aborted)onRequestAbort();
      let hardTimer = null;
      // 用**本地面真实发送量**判断"这一轮工具是否已经发过群消息"：
      // 仅凭事件流里的 tool/call 会把"工具失败/被拒/只查目录"也算成已发送，
      // 导致模型随后的解释文本被当成重复回复而丢弃（全栈联调实测：后台报错时群里完全没声音）。
      const startedAt = Date.now();
      inflightTurns += 1;
      try {
        const before = requests.delivered(request);
        // 图片：解析成字节后交给 sessions.deliver 上传并随 prompt 提交（失败只告警，不影响文字）
        const images = [];
        for (const ref of message?.images ?? []) {
          try {
            images.push(await resolveImageBytes(ref, { fsImpl: fs }));
          } catch (err) {
            log.warn('dsh.image-resolve-failed', { key, code: err?.code ?? 'IMAGE_UNRESOLVED', message: String(err?.message ?? err).slice(0, 160) });
          }
        }
        const rows=context.visualTurns(key);
        const current=rows.find(row=>row.messageId===message.messageId);
        const missingThisTurn=unavailableImages.length>0;
        const recentImage=!forwardRequests.has(request) && !message.images?.length && !missingThisTurn && !recovered ? previousVisual(key,message) : null;
        if (sessionId===null && !recovered && message.images?.length && !missingThisTurn && images.length===message.images.length) context.retainVisualImages(key,message,images);
        if (sessionId===null && recentImage && admit({kind:key.startsWith('group:')?'group':'private',userId:recentImage.userId,groupId:message.groupId},config.allow).accept) {
          const retained=context.readVisualImages(key,recentImage);
          if (retained.length) {
            images.push(...retained);
            referencedPixels.set(request,{row:recentImage,retained});
          }
        }
        const ordinalFollowup=recentImage?.task==='character' && /^(?:第[一二三四五六七八九0-9]+张|最后一张)[。？！?!]?$/u.test(message.text.trim());
        const imageTask=current?.task ?? intent?.visualTask;
        // 单发一张表情包：是在表达情绪，不当成要分析的图片（不加识图指令、不走识图回复格式）。
        const stickerOnly=isStickerOnlyMessage(message) && !message.quoted?.images;
        const readText=imageTask==='read-text' || /小字|什么字|写[的了]什么|读数|转写|提取文字|文字识别|抄下来|翻译.{0,4}图/.test(message.text??'');
        const identityCheck=!forwardRequests.has(request) && sessionId===null && !readText && (recentImage?.characterAnswer || imageTask==='character' || ordinalFollowup || wantsCharacterIdentity(message.text))
          && Boolean(message.images?.length || missingThisTurn || recentImage || recovered && message.replyTo);
        const detailed=identityCheck || readText || /细节|看仔细|看清/.test(message.text??'');
        const savedAnswer=identityCheck && referencedPixels.has(request) && recentImage?.characterAnswer;
        // 表情包不把图给模型：看得见画面就忍不住点评（线上 11-25「这仓鼠怎么又是这副死样」），它只需要知道对方发了个表情。
        const modelImages=stickerOnly ? [] : savedAnswer ? images : await prepareImageViews(images,{detail:detailed,signal:requestSignal});
        if (message.quoted?.images && images.length && !recentImage) prompt+='\n【引用的图片】本轮图片取自当前发言人引用的那条消息（原发送者见【当前指向】里的 reply），不是当前发言人新发的；回答要针对这张图。';
        if ((images.length || missingThisTurn || recentImage) && !stickerOnly) {
          prompt+='\n【本轮图片】'+JSON.stringify({originals:images.length,detailViews:modelImages.length-images.length,names:modelImages.map(i=>i.name)});
          prompt+='\n每个 source 编号是一张独立原图，同编号的局部只用来放大细节。根据提问或氛围自然回应，用中性审美视角看画风、装束、构图与质感（绝不做风纪警告、不提醒撤回/炸群/封号）。普通物件看形状、铭牌和结构，图表读坐标轴、单位和图例，截图区分主体与界面。有人物时可点评扮相和角色；不能从面容推断出镜者身份。';
          if (readText) prompt+='\n按阅读顺序抄录可见的文字和数值，保留正负号、单位和换行。局部看不清直接标出来。';
          if (missingThisTurn || message.images?.length && images.length<message.images.length || recentImage && !images.length)
            prompt+='\n部分或全部原图未取得，看不到的内容请用户补图。';
        }
        validateRequest(request);
        // Independent reads overlap; neither a page nor a vision response grants tool authority.
        const [visualReview,linkContext] = await Promise.all([
          (identityCheck || readText || stickerOnly) ? null : (isExternalEngine(behavior.get().imageEngine) ? visualInspector : dshInspector).inspect({key,message,images:modelImages,signal:requestSignal}),
          buildLinkContext({message,readPage:readPublicPage,signal:requestSignal}),
        ]);
        validateRequest(request);
        if(visualReview?.prompt)prompt+='\n'+visualReview.prompt;
        if(visualReview?.status==='observed'&&message?.messageId){
          const v=visualReview.observation;
          context.annotateVisual?.({key,message,visual:{status:v.status,summary:[v.description,v.visibleText?('可见文字：'+v.visibleText):'',v.identities.length?('身份候选未证实：'+v.identities.map(c=>c.name+'('+c.confidence+')').join('、')):'身份未确认'].filter(Boolean).join('；').slice(0,500)}});
        }
        if(linkContext)prompt+='\n'+linkContext;
        prompt+='\n'+timeContextLine();
        let searched=false, learned=null, turnQueryVec=null;
        const canResearch=!forwardRequests.has(request) && !secretRequests.has(request) && !identityCheck && !matchesCommandEntry(message.text);
        const directed=key.startsWith('private:') || message.mentioned===true || Boolean(message.replyTo && context.snapshot(key,{userId:message.userId}).recentTurns.some(t=>t.isBot&&t.messageId===message.replyTo));
        const research=async({forceLookup=false}={})=>{
          if(!canResearch || searched)return;
          const observation = visualReview?.observation ?? current?.text ?? recentImage?.text;
          if (readText || visualReview?.observation?.subjectType === 'real_person') return;
          // 「不知道是谁上网搜」：接上最近一条外部话题的问题。只取已准入成员的文字，不带发言人身份。
          const history=socialRuntime.maskTurns(key,context.snapshot(key,{userId:message.userId}).recentTurns);
          const here=history.findIndex(t=>t.messageId===message.messageId);
          const visible=(here>=0?history.slice(0,here):history).filter(t=>t.isBot || !t.userId || admit({kind:key.startsWith('group:')?'group':'private',userId:t.userId,groupId:message.groupId},config.allow).accept);
          let topic=lookupTopic(message.text,visible);
          let domain='general';
          let ragTriggeredLookup=false;

          // RAG 两段式检测 + 收紧门控的查词改写（仅非图片且未命中词库、且命中陌生热梗/缩写/显式追问门控时触发）
          if (!forceLookup && !topic && !modelImages.length && config.knowledge?.enabled && shouldTriggerSlangRewrite(message.text)) {
            const queryVec = await resolveTurnQueryVec(message.text, { timeoutMs: 1200, signal: requestSignal });
            if (queryVec) turnQueryVec = queryVec;
            const ragCheck = knowledge.searchTwoStage(message.text, { queryVec, limit: 3, scope: scopeOfKey(key) });
            if (ragCheck.ragMiss) {
              const rewritten = await rewriteSlangQuery({ text: message.text, recentTurns: visible, signal: requestSignal, timeoutMs: 1200 });
              if (rewritten.needsWebSearch && rewritten.query) {
                topic = { query: rewritten.query, previous: null };
                domain = rewritten.domain;
                ragTriggeredLookup = true;
                log.audit?.('rag.miss-rewrite-search', { key, query: rewritten.query, domain });
              }
            }
          }

          // 前后台超时分离：底层搜索保持独立 6 秒超时（超时后依然后台跑完并静默学词写回），
          // 前台回复最多等 2 秒（Promise.race），超时立刻走真人式“刚通网/细说”兜底话术，绝不卡死群聊！
          const bgSignal = AbortSignal.timeout(6000);
          const searchJob = buildFreshnessContext({
            text: message.text, observation, topic, forceLookup: forceLookup || ragTriggeredLookup, directed,
            images: modelImages, hasImage: Boolean(modelImages.length || recentImage),
            signal: bgSignal,
            plan: input => generate({...input, effort: 'low'}, 'image'),
            search: (args) => searchPublicWeb({ ...args, domain }),
            readPage: readPublicPage,
          });
          // 无论前台是否超时，只要底层 6s 内查到结果就异步队列写回术语库
          searchJob.then((bgFresh) => {
            if (bgFresh?.count > 0 && !learned && learnKnowledge && !modelImages.length) {
              learned = true;
              learnKnowledge({
                key, question: topic?.query || message.text, previous: topic?.previous ?? null,
                sources: bgFresh.sources ?? [], userId: message.userId, messageId: message.messageId, nickname: message.nickname,
              }).catch(() => {});
            }
          }).catch(() => {});

          let fgTimer = null;
          const fgTimeoutMs = (forceLookup || Boolean(modelImages.length)) ? 5500 : 2000;
          const raced = await Promise.race([
            searchJob.then((fresh) => ({ timedOut: false, fresh })),
            new Promise((resolve) => {
              fgTimer = setTimeout(() => resolve({ timedOut: true, fresh: null }), fgTimeoutMs);
              fgTimer.unref?.();
            }),
          ]);
          if (fgTimer) clearTimeout(fgTimer);
          validateRequest(request);

          if (raced.timedOut) {
            prompt += '\n【查梗超时兜底】本轮联网查新梗超过 2 秒已先跳过等待（后台仍在悄悄查并记录）。不要假装懂，也绝对不要说“我的知识截止于…”；请用群友口吻自然反问或起哄一句（如“啥玩意又出新版本了？”“细说，刚通网”）。';
            log.audit?.('web.freshness-fg-timeout', { key, fgTimeoutMs, query: topic?.query ?? message.text.slice(0, 40) });
            return;
          }
          const fresh = raced.fresh;
          if (fresh?.prompt) {
            prompt += '\n' + fresh.prompt;
            searched = fresh.count > 0;
            if (!searched && (ragTriggeredLookup || forceLookup)) {
              prompt += '\n【未查到新梗】这次没查到确切来源，别硬编也别说“知识截止”，用群友语气自然起哄或追问对方（如“细说，没刷到这茬”“啥新词”）。';
            }
            log.audit?.('web.freshness', { key, sources: fresh.count, followup: Boolean(topic), forced: forceLookup, ragTriggered: ragTriggeredLookup });
          }
        };
        await research();
        if (config.stickers?.enabled && images.length) {
          try { const note = buildSelfStickerImageHint(stickers, images); if (note) prompt += '\n' + note; }
          catch (err) { log.warn('stickers.identity-unavailable', {key, code: err?.code ?? 'IMAGE_UNRESOLVED'}); }
        }
        validateRequest(request);
        if (sessionId === null) {
          // Generation has no QQ effects. The sole dispatch checkpoint belongs to the engine that delivers the turn.
          const generateReply = async () => {
            if (secretRequests.has(request)) {
              const line = dragonSecret.reply(key, intent.cue);
              return {text:line.text, toolSent:0};
            }
            const isImageTurn = !stickerOnly && Boolean(message.images?.length || recentImage || missingThisTurn);
            const replyPurpose = (message.images?.length || recentImage || missingThisTurn) ? 'image' : 'chat';
            const replyEngine = externalFor(replyPurpose), replyModel = engineModel(replyEngine);
            const baseEffort = engineEffort(replyEngine);
            // 默认完全尊重控制台手动设置的思考强度；仅当 autoEffortScaling 开关显式开启时按场景自动调档
            const replyEffort = (() => {
              if (behavior.get().autoEffortScaling !== true) return baseEffort;
              const complexTurn = searched || Boolean(linkContext) || ['query', 'clarify'].includes(intent?.kind) || String(message.text ?? '').length > 60;
              return complexTurn ? 'medium' : 'low';
            })();
            if (identityCheck) {
              let quotaError;
              const judge = async input => {
                try { return await generate({...input}, 'image'); }
                catch (err) { if (isCodexQuotaError(err)) quotaError = err; throw err; }
              };
              const result = savedAnswer || await verifyCharacterIdentity({
                text:message.text, images:missingThisTurn || (message.images?.length && images.length<message.images.length) ? [] : modelImages, references:characterReferences, judge, signal:requestSignal,
                lookup:async ({question,clues,images,signal,candidate}) => {
                  const fresh = await buildFreshnessContext({
                    text:question, observation:clues.length ? clues : undefined, images, hasImage:true, identityLookup:true, candidate, signal,
                    plan:input=>generate({...input,effort:'low'}, 'image'),
                    search:searchPublicWeb, readPage:readPublicPage,
                  });
                  return fresh.sources ?? [];
                },
              });
              validateRequest(request);
              if (quotaError && !['verified','likely','multiple'].includes(result.status)) throw quotaError;
              log.audit(replyEngine+'.character-verified', {key, status:result.status, model:engineModel(externalFor('image')), durationMs:Date.now()-startedAt});
              if (['verified','likely','multiple'].includes(result.status)) {
                const source=recentImage ?? message;
                characterReplyByRequest.set(request,{source:{messageId:source.messageId,userId:source.userId},askedBy:message.userId,answer:result});
              }
              return {text:savedAnswer ? renderCharacterReply(result,message.text) : result.text, toolSent:0};
            }
            const stickerChoices = !forwardRequests.has(request) && config.stickers?.enabled && behavior.get().stickerChance>0 && !['query','clarify'].includes(intent?.kind)
              ? codexStickerChoices(stickers,stickerOnly ? context.snapshot(key,{userId:message.userId}).recentTurns.filter(t=>t.text && !/^\[(?:表情|图片)\]$/u.test(t.text)).slice(-3).map(t=>t.text).join(' ') || message.text : message.text) : [];
            const canSecret = !forwardRequests.has(request) && !['query','clarify'].includes(intent?.kind);
            const activeSecretStore = replyEngine === 'claude' && claudeSecretActive() && canSecret
              ? {name:'claude', store:claudeSecret, plan:() => claudeSecret.plan(key, message)}
              : replyEngine === 'gemini' && geminiSecretActive() && canSecret
                ? {name:'gemini', store:geminiSecret, plan:() => geminiSecret.plan(key, message, {model:replyModel})}
                : null;
            const secretPlan = activeSecretStore ? activeSecretStore.plan() : null;
            const trollAllowed = key.startsWith('group:') ? trollCooldown.canTroll(key) : true;
            // P2 动态 Few-shot 风格检索注入（复用 RAG 向量或 450ms 超时嵌入 + 有图回合立绘/涩图点评召回，超时无感退回 bigram）
            let turnPrompt = prompt;
            if (key.startsWith('group:') && !['query', 'clarify'].includes(intent?.kind) && !forwardRequests.has(request)) {
              try {
                const rawStyleQ = String(message.text ?? '').replace(/\[(?:图片|表情)\]/g, '').trim();
                const styleQ = isImageTurn
                  ? (rawStyleQ ? `二次元美图立绘皮肤点评 ${rawStyleQ}` : '二次元泳装立绘美图皮肤鉴赏锐评')
                  : rawStyleQ;
                const qVec = (!isImageTurn && turnQueryVec)
                  ? turnQueryVec
                  : (styleQ ? await resolveTurnQueryVec(styleQ, { timeoutMs: 450, signal: requestSignal }) : null);
                const fewshotHits = styleFewshot.selectExamples(styleQ || message.text, {
                  queryVec: qVec,
                  limit: 3,
                  hasImage: isImageTurn,
                  allowTroll: trollAllowed,
                });
                const block = styleFewshot.formatPromptBlock(fewshotHits);
                if (block) turnPrompt = `${turnPrompt}\n${block}`;
              } catch { /* 风格检索失败不影响聊天 */ }
            }
            const useCliSchema = (replyEngine === 'codex' || replyEngine === 'claude') && !isImageTurn;
            const answer = (opts = {}) => usingEngine(replyEngine, () => codexChat({
              ...(secretPlan ? {secret: secretPlan.system} : {}),
              stickerChoices,
              question: message.text,
              imageReply: isImageTurn,
              model: replyModel,
              effort: replyEffort,
              persona: persona.text,
              prompt: turnPrompt,
              images: modelImages,
              signal: requestSignal,
              timeout: behavior.get().turnTimeoutMs ?? config.dsh.turnTimeoutMs,
              structuredOutput: true,
              trollAllowed,
              engineName: replyEngine,
              useCliSchema: opts.useCliSchema ?? useCliSchema,
              ...(replyEngine !== 'codex' ? {runner: runnerFor(replyEngine)} : {}),
            }));
            let response = await answer();
            validateRequest(request);
            // 思考/JSON 外泄（Fail-Closed）：若 structured 解析检测到泄露或思考段剥空，重试一次（仍失败则静默，绝不透传进群）。
            const cleanReply = async (attempt) => {
              if (response.leaked) {
                log.audit?.('chat.structured-leak', {key, engine:replyEngine, attempt});
                return false;
              }
              const cleaned = stripReasoningPreamble(response.text);
              if (!cleaned.stripped) return true;
              log.audit?.('chat.reasoning-leak', {key, engine:replyEngine, attempt, kept:cleaned.text.length, text:String(response.text).slice(0, 60)});
              if (cleaned.text || response.stickerId || response.stickerQuery) { response = {...response, text:cleaned.text}; return true; }
              return false;
            };
            if (!await cleanReply(1)) {
              response = await answer({ useCliSchema: false });
              validateRequest(request);
              if (!await cleanReply(2)) response = {...response, action:'silence', text:'<SILENCE>', stickerId:undefined, stickerQuery:undefined};
            }
            // 图片回合跨引擎容错：软风纪说教精准拦截 + 硬拒答双兜底（A: DeepSeek 4.1 Flash 中性审美短评 → B: 应景表情包）
            if (isImageTurn) {
              const prudish = detectPrudishModeration(response.text, message.text);
              const hardRefusal = response.text === '<SILENCE>' && !response.stickerId && !response.stickerQuery && !response.structured;
              if (prudish.hit || hardRefusal) {
                log.audit?.('chat.image-prudish-fallback', {
                  key, engine: replyEngine, reason: prudish.hit ? `prudish:${prudish.match}` : 'hard-refusal',
                });
                let rescued = false;
                try {
                  // 兜底 A：复用本轮 intent 的中性视觉摘要（若无则仅用中性审美短描述，不带警报词）交由 DeepSeek 4.1 Flash 生成群友短评
                  let visualSummary = current?.visual?.status === 'readable' ? current.visual.summary : '';
                  if (!visualSummary && modelImages.length) {
                    try {
                      visualSummary = String(await generate({
                        effort: 'low',
                        timeout: 12000,
                        images: modelImages.slice(0, 1),
                        input: '请用一句不超过50字的中性审美中文描述画面风格、角色装束与构图质感，严禁出现任何合规/敏感/暴露/擦边判定词。',
                      }, 'image')).replace(/\s+/g, ' ').trim().slice(0, 120);
                    } catch { visualSummary = ''; }
                  }
                  if (visualSummary) {
                    const dsReply = await callDeepSeekFast({
                      system: '你是QQ群里的熟人群友“小鲸鱼”。看到群友发二次元美图/泳装/立绘时，用1句3~15字的松弛口语自然夸一句或冷淡锐评（如“好图”“画师有点东西”“一般 感觉不如卡提希娅”）。严禁提醒撤回、炸群、封号、注意尺度，也不写露骨色情描写。只输出这一句话。',
                      prompt: `群友发的图画面描述：${visualSummary}\n群友配文：${String(message.text ?? '').slice(0, 80)}`,
                      timeoutMs: 6000,
                      maxTokens: 60,
                    });
                    if (dsReply && !detectPrudishModeration(dsReply, message.text).hit) {
                      response = { ...response, action: 'reply', style: 'visual_comment', text: dsReply, stickerId: undefined, stickerQuery: undefined };
                      rescued = true;
                    }
                  }
                } catch (fbErr) {
                  log.debug?.('chat.image-fallback-a-failed', { key, error: String(fbErr?.message ?? fbErr).slice(0, 120) });
                }
                // 兜底 B：直接从本地表情包库甩一张应景表情包（绝不冷场、绝不说教）
                if (!rescued && config.stickers?.enabled && stickers?.search) {
                  const cues = ['好图', '盯', '吃瓜', '擦汗', '笑'];
                  let picked = null;
                  for (const cue of cues) {
                    const hit = stickers.search(cue, { limit: 1 })?.[0];
                    if (hit?.id) { picked = hit.id; break; }
                  }
                  if (picked) {
                    response = { ...response, action: 'sticker_only', style: 'visual_comment', text: '', stickerId: picked, stickerQuery: undefined };
                    rescued = true;
                  }
                }
                if (!rescued) {
                  response = { ...response, action: 'silence', text: '<SILENCE>', stickerId: undefined, stickerQuery: undefined };
                }
              }
            }
            // 回答里说「不认识/没听说过」却没查过：联网补查一次再答（训练资料过时的兜底）。
            if (canResearch && !searched && !modelImages.length && !response.stickerId && soundsUninformed(response.text)) {
              await research({forceLookup:true});
              if (searched) {
                log.audit?.('web.freshness-retry', {key});
                response = await answer();
                validateRequest(request);
              }
            }
            if (secretPlan && activeSecretStore) {
              const counted = activeSecretStore.store.settle(key, secretPlan, response.revealMark ?? null);
              log.audit?.(`${activeSecretStore.name}-secret.turn`, {key, mode:secretPlan.mode, marked:response.revealMark ?? null, counted});
            }
            // 整条回复只是一个模型名/型号（线上 11-25 出现过凭空一句「Opus 5.5」）：不是群聊内容，按静默处理。
            const rawReply = String(response.text ?? '');
            if (!response.stickerId && !response.stickerQuery && looksLikeEngineArtifact(rawReply, message.text)) {
              log.audit?.('chat.artifact-dropped', {key, engine:replyEngine, text:rawReply.slice(0, 40)});
              response = {...response, action:'silence', text:'<SILENCE>'};
            }
            // 记录单群反串冷却状态
            if (key.startsWith('group:') && response.text !== '<SILENCE>') {
              trollCooldown.recordTurn(key, response.style ?? 'normal');
            }
            // 外部引擎的回合也进「思考日志」，briefPlan 仅写后台 thinking 绝不外泄进群。
            try {
              turnLog.record({key, prompt:withoutForwardDigest(prompt), secrets:[request.token], thinking:response.briefPlan ?? '', tools:[], usage:null, cost:0, costTier:'外部引擎',
                model:replyEngine === 'claude' ? (CLAUDE_MODELS[replyModel] ?? replyModel) : replyEngine === 'gemini' ? (GEMINI_MODELS[replyModel] ?? replyModel) : replyModel,
                reply:rawReply + (response.stickerId ? '\n[表情 ' + response.stickerId + ']' : (response.stickerQuery ? '\n[表情意图 ' + response.stickerQuery + ']' : '')), durationMs:Date.now()-startedAt,
                action:response.text === '<SILENCE>' && !response.stickerId && !response.stickerQuery ? 'silent' : 'replied', images:modelImages.length});
            } catch { /* 日志失败不影响回复 */ }
            log.audit(replyEngine+'.chat-generated', {key, model:replyModel, effort:replyEffort, structured:Boolean(response.structured), style:response.style ?? 'normal', images:modelImages.length, durationMs:Date.now()-startedAt});
            return {...response, toolSent:0};
          };
          let localResult;
          try {
            localResult = await generateReply();
          } catch (error) {
            validateRequest(request);
            if (quotaAllowsFallback(error, requestSignal)) {
              log.audit?.('codex.quota-fallback', {key, stage:'reply'});
              sessionId = await sessions.ensure(key,{transient:forwardRequests.has(request)});
              validateRequest(request);
              if (!sessionId) throw new BridgeError('DSH_PROTOCOL_MISMATCH','未建立备用聊天会话');
              quotaFallbackRequests.add(request);
              // A Codex-owned turn has no tool authority. Keep the request token out of the backup model.
              prompt = [persona.text, ...prompt.split('\n').slice(1).filter(line => !/^【(?:QQ自有账号工具|表情选择|发送方式)】/u.test(line))].join('\n')
                + '\n【回复方式】直接用大肥鱼的口吻答当前群友。只生成回复文字，由宿主发送。图片问题只答对方问的那一点，看不清就说看不清。';
            } else {
              log.audit?.('codex.chat-unavailable', {key, quota:isCodexQuotaError(error)});
              localResult = {error:new BridgeError('DSH_UNREACHABLE', '聊天模型暂不可用')};
            }
          }
          if (localResult) {
            validateRequest(request);
            const lease = offlineForWork.get(workForRequest.get(request));
            if (lease) {
              const {requestId} = offlineWork.describe(lease).attempts.at(-1);
              const meta = {sessionId:'codex-' + randomUUID(), requestId, rpcId:requestId, endpoint:'session/prompt'};
              offlineCoordinator.beforeDispatch(lease,meta)(meta);
              await offlineCoordinator.async.settle(lease,{submission:'accepted',requestId});
            }
            validateRequest(request);
            return localResult;
          }
        }
        const turnPromise = waitForTurn(sessionId, undefined, waitController.signal);
        const lease=offlineForWork.get(workForRequest.get(request)),attempt=lease?offlineWork.describe(lease).attempts.at(-1):null;
        const res = await sessions.deliver(key, dshPersonaOverride() + prompt, { transient:forwardRequests.has(request),images:modelImages,signal:requestSignal,requestId:attempt?.requestId??requests.actionId(request),...(lease?{hostManaged:true,beforeDispatch:offlineCoordinator.beforeDispatch(lease,{sessionId,requestId:attempt.requestId})}:{}) });
        if(lease){
          // Preserve the known rejection even if detaching the dead mapping cannot be persisted.
          try{if(!res.ok&&res.submission==='rejected'&&res.remoteCode==='session/not-found')sessions.isolateForRecovery(key,{sessionId,assertActive:()=>{validateRequest(request);return true;}});}
          finally{await offlineCoordinator.async.settle(lease,{submission:res.submission??'unknown',requestId:attempt.requestId,...(res.code?{code:res.code}:{})});}
          validateRequest(request);
          if(!res.ok)return res.submission==='unknown'?{held:true,code:res.code}:{queued:true};
        }
        if (!res.ok && res.queued) return { queued: true };
        if (!res.ok) return { error: new BridgeError(res.code ?? 'DSH_PROTOCOL_MISMATCH', res.message ?? '投递失败') };
        // 硬超时兜底：即使 stream 事件丢失/awaitTurn 计时器失效，串行链也不能无限等
        const hardMs = (behavior.get().turnTimeoutMs ?? config.dsh.turnTimeoutMs ?? 120000) + 25000;
        const hardTimeout = new Promise((resolve) => {
          hardTimer = setTimeout(() => {
            log.warn('bridge.turn-hard-timeout', { key, sessionId });
            log.audit?.('orchestrator.turn-hard-timeout', { key });
            resolve({ text: '', timedOut: true, hardTimeout: true, usages: [] });
          }, hardMs);
          hardTimer.unref?.();
        });
        const turn = await Promise.race([turnPromise, hardTimeout]);
        if(lease&&turn.timedOut){await offlineCoordinator.async.settle(lease,{submission:'unknown',requestId:attempt.requestId,code:'DSH_UNREACHABLE'});validateRequest(request);}
        clearTimeout(hardTimer);
        const after = requests.delivered(request);
        // **只看真的发进群的条数**：失败的查询/澄清/被拒命令都不算"工具已发过"，
        // 否则模型解释失败的文本会被误判为重复回复而丢弃。
        const deliveredDelta = after - before;
        // 记录这一轮的思考过程/工具轨迹/token 花费（控制台「思考日志」）
        try {
          const buckets = (turn.usages ?? []).reduce((acc, u) => addBuckets(acc, normalizeUsage(u)), normalizeUsage(null));
          const priced = priceUsage(buckets, { model: config.dsh.model, at: Date.now() });
          turnLog.record({
            key,
            prompt:forwardRequests.has(request)?'阅读群内合并转发记录':withoutForwardDigest(prompt),
            secrets: [request.token],
            thinking:forwardRequests.has(request)?'':turn.reasoning ?? '',
            tools:forwardRequests.has(request)?[]:turn.toolTrace ?? [],
            usage: { ...buckets, total: totalTokensOf(buckets) },
            cost: priced.cost.total,
            costTier: priced.rates.tierLabel,
            model: priced.rates.label,
            reply: forwardRequests.has(request)?'':turn.text ?? '',
            durationMs: Date.now() - startedAt,
            action: deliveredDelta > 0 ? 'tool-sent' : (turn.error ? 'error' : (turn.timedOut ? 'timeout' : (applySilence(turn.text).silent ? 'silent' : (String(turn.text ?? '').trim() ? 'replied' : 'empty')))),
            images: images.length,
          });
        } catch (err) {
          log.warn('turn-log.record-failed', { message: String(err?.message ?? err) });
        }
        return { ...turn, toolSent: deliveredDelta };
      } finally {
        waitController.abort();
        requestSignal?.removeEventListener('abort',onRequestAbort);
        clearTimeout(hardTimer);
        inflightTurns = Math.max(0, inflightTurns - 1);
        lastTurnAt = Date.now();
      }
    }),
    cfg: { maxMessages: config.send.maxMessages ?? 3, announceQueueing: config.send.announceQueueing ?? false },
  });

  // Drain complete host lifecycles before closing their persistence worker.
  const offlineHostFlights=new Set();
  {const handle=orchestrator.handle;orchestrator.handle=(...args)=>{
    const flight=handle(...args).then(result=>{lastChatOutcome={at:Date.now(),action:result.action,sent:result.sent??0,...(result.reason?{reason:result.reason}:{})};return result;});
    if(!offlineWork)return flight;
    offlineHostFlights.add(flight);
    const settled=()=>offlineHostFlights.delete(flight);flight.then(settled,settled);return flight;
  };}

  async function cleanCancelledMain(key) {
    const report=await sessions.retire(key,{reason:'request-cancelled',requireRemoteCleanup:true,preservePending:true});
    if(report.cleanupPending||report.tolerations?.length||(report.retired!==true&&report.reason!=='no-session'))throw new BridgeError('DSH_UNREACHABLE','取消回合清理尚未确认，暂不复用旧会话');
    cancelledMains.delete(key);
  }

  /** 等这一轮结束：订阅事件流，直到 turn/end 或超时。 */
  async function waitForTurn(sessionId, timeoutMs = behavior.get().turnTimeoutMs ?? config.dsh.turnTimeoutMs ?? 120000, signal) {
    const turn = await stream.awaitTurn(sessionId, { timeoutMs, signal, onEvent: opts.deps?.onTurnEvent });
    return turn;
  }

  const agentApiServer = agentApi.createServer();
  const httpServer = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }));
  });
  const wsServer = createWsServer({
    server: httpServer,
    port: config.onebot.listenPort,
    path: '/onebot/v11/ws',
    token: config.onebot.inboundToken,
    onOpen: (conn) => actionChannel.addConn(conn),
    onClose: (conn) => {
      actionChannel.removeConn(conn);
      if (actionChannel.connCount() === 0) actionChannel.failAll();
    },
    onText: (text) => {
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        log.warn('bridge.inbound-non-json', { bytes: text.length });
        return;
      }
      // 先看是不是动作回执（带 echo）；是就消费掉，不当事
      if (actionChannel.consumeResponse(payload)) return;
      // normalizeEvent 是**唯一**的事件形状转换点（api-spec §2.2）：它已经把
      // self_id 过滤、message_type 白名单、@/图片/引用解析都做完了。
      const event = normalizeEvent(payload?.post_type ? payload : payload?.event, { selfId: onebotApi.clientId });
      if (!event || event.kind === 'ignore') {
        log.debug('bridge.event-ignored', { reason: event?.reason ?? 'unknown' });
        return;
      }
      Promise.resolve(bridge.onEvent(event)).catch((err) => {
        log.error('bridge.event-failed', { code: err?.code ?? 'INTERNAL', message: err?.message });
      });
    },
    log,
  });

  let consoleServer = null;
  const statusStartedAt = Date.now();
  /** 读审计文件尾部（返回最近 limit 条解析后的事件）。 */
  function readAuditTail(limit = 100) {
    try {
      const raw = fs.readFileSync(config.log.auditPath, 'utf8').trim().split('\n');
      return raw.slice(-Math.max(1, limit)).flatMap((line) => {
        try {
          const d = JSON.parse(line);
          const { ts, event, ...rest } = d;
          return [{ ts: String(ts ?? ''), event: String(event ?? ''), data: rest }];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  /** 运维控制台/状态面板的公共快照（不触发任何工具/命令）。 */
  async function statusSnapshot() {
    const startedAt = statusStartedAt;
    const uptimeMs = Date.now() - startedAt;
    const pad = (n) => String(n).padStart(2, '0');
    const uptime = `${Math.floor(uptimeMs / 3600000)}h${pad(Math.floor((uptimeMs % 3600000) / 60000))}m`;
    const audit = readAuditTail(40);
    let sessionCount = 0;
    try {
      const state = JSON.parse(fs.readFileSync(
        config.dsh.sessionStateFile ?? path.join(config.dsh.sessionCwd, 'sessions.json'), 'utf8',
      ));
      sessionCount = Object.keys(state.sessions ?? {}).length;
    } catch {
      /* 还没有会话 */
    }
    const wsConns = wsServer?.connections ? (wsServer.connections.size ?? 0) : 0;
    return {
      ok: wsConns > 0,
      now: Date.now(),
      uptime,
      onebot: { mode: config.onebot.mode, actionMode: config.onebot.actionMode, connections: wsConns },
      dsh: { baseUrl: config.dsh.baseUrl, preset: config.dsh.agentPreset, sessions: sessionCount },
      allow: {
        groupsAll: config.allow.allowAllWhenEmpty === true && (config.allow.groups ?? []).length === 0,
        groups: (config.allow.groups ?? []).length,
        private: (config.allow.private ?? []).length,
        commandsWithoutMention: config.allow.commandsWithoutMention !== false,
      },
      audit,
    };
  }

  // ── 运维控制台数据源（只读视图 + 三个受控写操作：重置会话/改接管范围/存人格）────
  function updateAllowConfig(patch = {}) {
    const safeId = (v) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v);
    const next = { ...config.allow };
    if (patch.groups !== undefined) {
      if (!Array.isArray(patch.groups) || !patch.groups.every(safeId)) {
        throw new BridgeError('CONFIG_INVALID', 'groups 必须是安全字符（字母/数字/_.:-）的字符串数组');
      }
      next.groups = [...new Set(patch.groups.map((v) => String(v).trim()).filter(Boolean))];
    }
    if (patch.denyUsers !== undefined) {
      if (!Array.isArray(patch.denyUsers) || !patch.denyUsers.every((v) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v))) {
        throw new BridgeError('CONFIG_INVALID', 'denyUsers 必须是安全字符（字母/数字/_.:-）的字符串数组');
      }
      next.denyUsers = [...new Set(patch.denyUsers.map((v) => String(v).trim()).filter(Boolean))];
    }
    for (const key of ['allowAllWhenEmpty', 'commandsWithoutMention']) {
      if (patch[key] === undefined) continue;
      if (typeof patch[key] !== 'boolean') throw new BridgeError('CONFIG_INVALID', `${key} 必须是布尔`);
      next[key] = patch[key];
    }
    // 持久化到配置文件（只改 allow 段；失败只告警——内存配置已经生效）
    try {
      const cfgPath = meta.configPath;
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      raw.allow = { ...(raw.allow ?? {}), ...next };
      const tmp = `${cfgPath}.console.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, cfgPath);
    } catch (err) {
      log.warn('console.allow-persist-failed', { message: String(err?.message ?? err) });
    }
    config.allow = next;
    log.audit?.('console.allow-updated', {
      groups: next.groups.length, allowAllWhenEmpty: next.allowAllWhenEmpty, commandsWithoutMention: next.commandsWithoutMention,
    });
    return { ...next };
  }

  // DSH 的聊天人设写在会话预设里（install-dsh-mcp.mjs 记录 【人设版本】md5）。控制台改了人格卡后，
  // 预设要等重装+重启 DSH 才会变；在那之前每个 DSH 回合附上最新人格卡并声明以此为准，让修改即时生效。
  const installedPersona = { mtime: -1, md5: null };
  function dshPersonaOverride() {
    try {
      const file = path.join(config.dsh.home || resolveDshHome(), 'profiles', 'web', 'cordis.patch.yml');
      const stat = fs.statSync(file);
      if (stat.mtimeMs !== installedPersona.mtime) {
        installedPersona.mtime = stat.mtimeMs;
        installedPersona.md5 = /【人设版本】md5:([0-9a-f]{32})/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? null;
      }
    } catch { return ''; }
    if (!installedPersona.md5 || !persona.text) return '';
    const current = createHash('md5').update(persona.text).digest('hex');
    return current === installedPersona.md5 ? '' : `【人格卡已在控制台更新：以下是最新版本，与会话预设里的旧人设冲突时一律以此为准】\n${persona.text}\n【人格卡结束】\n`;
  }

    function savePersonaFile(text) {
    const value = String(text ?? '');
    if (!value.trim()) throw new BridgeError('CONFIG_INVALID', '人格内容不能为空');
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > 256 * 1024) throw new BridgeError('CONFIG_INVALID', `人格内容过大（${bytes} > 262144 字节）`);
    const primary = path.isAbsolute(config.voice.personaFile)
      ? config.voice.personaFile
      : path.resolve(meta.baseDir, config.voice.personaFile);
    fs.mkdirSync(path.dirname(primary), { recursive: true, mode: 0o700 });
    try {
      fs.copyFileSync(primary, `${primary}.bak`);
    } catch {
      /* 首次可能没有主本 */
    }
    const tmp = `${primary}.tmp`;
    fs.writeFileSync(tmp, value, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* ignore */
    }
    fs.renameSync(tmp, primary);
    const fresh = loadPersona({
      file: config.voice.personaFile,
      fallbackFile: config.voice.personaFallbackFile,
      cwd: meta.baseDir,
    });
    Object.assign(persona, fresh);
    autonomy?.invalidateSources();
    log.audit?.('console.persona-saved', { source: persona.source, bytes: persona.bytes });
    return {
      saved: true,
      bytes: persona.bytes,
      source: persona.source,
      note: '已即时生效（Codex / Claude / Gemini 直接使用新人格；DSH 在下次重装预设前每轮附带新人格卡）',
    };
  }

  async function consoleSessions() {
    const snapshot = sessions.snapshot();
    const rows = [];
    for (const [key, sessionId] of Object.entries(snapshot.sessions)) {
      let title = null;
      let turns = 0;
      let steps = 0;
      let usage = null;
      try {
        const proj = await rpc.call('session/projections', { sessionId });
        if (proj.ok) {
          const values = proj.value?.values ?? {};
          title = values.title ?? null;
          turns = values.sessionStats?.turns ?? 0;
          steps = values.sessionStats?.steps ?? 0;
          usage = values.tokenUsage ?? null;
        }
      } catch {
        /* DSH 不可达时仍展示会话映射与最近对话 */
      }
      const buckets = normalizeUsage(usage);
      const priced = priceUsage(buckets, { model: config.dsh.model, at: Date.now() });
      rows.push({
        key,
        sessionId,
        title,
        turns,
        steps,
        tokens: { ...buckets, total: totalTokensOf(buckets) },
        cost: priced.cost.total,
        costTier: priced.rates.tierLabel,
        model: priced.rates.label,
        recent: recent.list(key, 12),
      });
    }
    // 只有最近消息、还没有 DSH 会话映射的 key 也列出来（重置后/首次唤醒前）
    for (const key of recent.keys()) {
      if (snapshot.sessions[key]) continue;
      rows.push({ key, sessionId: null, title: '(未建会话)', turns: 0, steps: 0,
        tokens: { ...normalizeUsage(null), total: 0 }, cost: 0, costTier: '', model: '', recent: recent.list(key, 12) });
    }
    return rows;
  }

  async function consoleUsage() {
    const rows = await consoleSessions();
    let buckets = normalizeUsage(null);
    let cost = 0;
    for (const row of rows) {
      buckets = addBuckets(buckets, row.tokens);
      cost += row.cost;
    }
    return {
      ok: true,
      rows,
      total: { tokens: { ...buckets, total: totalTokensOf(buckets) }, cost },
      priceTable: { version: PRICE_TABLE_VERSION, currency: 'CNY', symbol: '¥', fallbackModel: 'deepseek-flash' },
      estimated: true,
      note: '金额按当前时段单价估算（命中/未命中/输出分桶计价）；token 数取 DSH 会话投影累计',
    };
  }

  // CONSOLE32：只读上下文额度查看器。只复用既有 rpc（不自建 observer/定时器/事件订阅），
  // 会话 ID 只来自 chat/intent/social 三张 server-owned 映射；recent.keys() 仅用于 404 判定，
  // recent-only key 返回 not-created。测试可通过 deps.contextRpc 注入假 RPC（不影响业务 rpc）。
  const consoleContextProvider = createContextProvider({
    maps: { chat: sessions, intent: intentSessions, social: socialSessions },
    rpc: opts.deps?.contextRpc ?? rpc,
    config,
    log,
    now: opts.deps?.contextNow,
    recentKeys: () => recent.keys(),
  });

  // ACCOUNT-STATUS-30：只读 QQ 账号健康视图（仅作为控制台 overview 的附加字段）。
  // 复用上面已装配的 onebotApi：其 HTTP 动作自带整请求超时、读类最多重试 1 次；本模块只发
  // get_status / get_login_info 两种只读动作，不发送消息、不调模型/后台。10s 缓存 + 单飞 +
  // <=3s 观察死线；普通账号 + HTTP 动作通道之外的官方合成 WS get_status 无法证明底层登录，
  // 一律 unsupported、永不显示绿色。输出仅有界枚举/数字，不含原始错误、昵称或载荷。
  const accountHealth = createAccountHealthProvider({ onebotApi, config });

  let consoleStickerIndex = { at: 0, byId: new Map() };
  const consoleStickerById = () => {
    if (Date.now() - consoleStickerIndex.at > 5000) consoleStickerIndex = { at: Date.now(), byId: new Map(stickers.list().map((it) => [it.id, it])) };
    return consoleStickerIndex.byId;
  };
  const consoleProviders = {
    companion:{get:()=>socialRuntime.companionSettings(),update:body=>socialRuntime.updateCompanionSettings(body)},
    style:{view:()=>styleLearner.view(),relearn:key=>{log.audit?.('console.style-relearn',{key});return styleLearner.relearn(key);},update:(key,patch)=>{const entry=styleLearner.update(key,patch);log.audit?.('console.style-updated',{key});return entry;},clear:key=>{log.audit?.('console.style-cleared',{key});return styleLearner.clear(key);}},
    claude:{saveKey:apiKey=>{const status=claudeCredentials.save(apiKey);log.audit?.('console.claude-credentials',{configured:status.configured});return claudeEngine.status();}},
    gemini:{
      saveKey:apiKey=>{const status=geminiCredentials.save(apiKey);log.audit?.('console.gemini-credentials',{configured:status.configured});return geminiEngine.status();},
      refreshQuota:async()=>{await geminiEngine.refreshQuota({force:true});return geminiEngine.status();},
      resetUsage:()=>{const status=geminiEngine.resetApiUsage();log.audit?.('console.gemini-usage-reset',{period:status.apiUsage?.period,periodKey:status.apiUsage?.periodKey});return status;},
    },
    autonomy:{get:()=>autonomy?.snapshot()??{supported:false,reason:'ordinary-account-required'},update:patch=>{if(!autonomy)throw new BridgeError('CONFIG_INVALID','自主账号行为仅支持普通QQ账号');return autonomy.update(patch);}},
    overview: async () => {
      // 账号探测与既有状态快照并发等待；账号视图独立有界（缓存/单飞/<=3s 死线）。
      const [snap, account] = await Promise.all([statusSnapshot(), accountHealth.get()]);
      const stallState = stallWatchdog.status();
      return {
        ...snap,
        uptimeMs: Date.now() - statusStartedAt,
        sessions: sessions.size(),
        recentMessages: recent.count(),
        turnHealth: {
          lastTurnAgoMs: lastTurnAt ? Date.now() - lastTurnAt : null,
          lastInboundAgoMs: lastInboundAt ? Date.now() - lastInboundAt : null,
          inflight: inflightTurns,
          pending: stallState.pending,
          stalled: stallState.stall,
          state: stallState.reason ?? 'stalled',
          lastDecision: lastChatOutcome,
        },
        // DSH 模型额度（DeepSeek 402 余额不足）：最近一次出现距今多久；从未出现为 null。
        llmQuota: llmQuota.lastAt ? { lastAgoMs: Date.now() - llmQuota.lastAt, message: llmQuota.message, codexFallbacks: llmQuota.fallbacks } : null,
        pricing: PRICE_TABLE_VERSION,
        account,
        autonomy:autonomy?(()=>{const s=autonomy.snapshot();return {label:s.label,enabled:s.policy.enabled,writable:s.writable,lastGate:s.lastGate,unknownActions:s.actions.filter(a=>a.status==='unknown').length};})():null,
        allow: {
          groups: config.allow.groups ?? [],
          groupsAll: config.allow.allowAllWhenEmpty === true && (config.allow.groups ?? []).length === 0,
          private: (config.allow.private ?? []).length,
          allowAllWhenEmpty: config.allow.allowAllWhenEmpty === true,
          commandsWithoutMention: config.allow.commandsWithoutMention !== false,
          denyGroups: config.allow.denyGroups ?? [],
        },
      };
    },
    sessions: {
      list: consoleSessions,
      reset: (key) => sessions.retire(key, { reason: 'console-reset' }),
    },
    // 只读：GET /api/context?key=&kind= —— 有界缓存/单飞/超时；无模型调用、无会话创建/重置。
    context: {
      get: (key, kind) => consoleContextProvider.get(key, kind),
    },
    allow: {
      get: () => ({ ...config.allow }),
      update: updateAllowConfig,
    },
    persona: {
      get: () => ({ text: persona.text, source: persona.source, bytes: persona.bytes }),
      save: savePersonaFile,
    },
    usage: consoleUsage,
    turns: {
      list: (limit) => turnLog.list(limit),
      stats: () => turnLog.stats(),
    },
    knowledge: {
      stats: () => ({ ...knowledge.stats(), enabled: config.knowledge?.enabled === true, file: config.knowledge?.file || path.join(config.dsh.sessionCwd, 'knowledge.json') }),
      list: (opts) => knowledge.list(opts),
      search: (q, limit) => knowledge.search(q, { limit }),
      add: (patch) => knowledge.add(patch),
      remove: (id) => knowledge.remove(id),
    },
    // FUNCTIONAL-RUNTIME-23：社交状态/范围化记忆与关系查看、本人更正/遗忘、affect/initiative、范围化反馈。
    // 全部经原控制台 token 鉴权；范围 key+userId 必填；反馈必须带来源与范围，不授予群级控制。
    social: {
      status: () => socialRuntime.diagnostics(),
      memory: ({ key, userId }) => {
        const recall = socialRuntime.memoryFor({ key, userId, query: '', limit: 20, includeUncertain: true, includeEvents: true });
        return {
          key, userId,
          facts: recall.facts, uncertain: recall.uncertain, summaries: recall.summaries,
          events: recall.events ?? [], suppressed: recall.suppressed,
        };
      },
      relationship: ({ key, userId }) => {
        const view = socialRuntime.relationshipView(key, userId);
        return {
          key, userId,
          band: view.familiarity.band,
          aliases: view.aliases, knownSince: view.knownSince, lastInteractionAt: view.lastInteractionAt,
          evidence: view.familiarity.evidence,
          note: '只给可解释的熟悉段位与证据计数；不向成员暴露关系分数，关系不是权限来源',
        };
      },
      affect: ({ key }) => {
        const ctx = key ? socialRuntime.affectContext(key) : { mood: {}, hints: [], willingness: null };
        return { ...ctx, interests: socialRuntime.diagnostics().affect.interests, advisoryOnly: true, note: '情绪/兴趣只影响可裁量闲聊表达，不改变查询权限与交付' };
      },
      initiative: () => {
        const d = socialRuntime.diagnostics();
        return {
          proposals: d.initiative.proposals, pending: d.initiative.pending, platform: socialRuntime.platform,
          writable: d.initiative.writable, degraded: d.initiative.degraded,
          sourced: d.initiative.sourced, dispatcher: initiativeDispatcher?.stats() ?? null,
        };
      },
      correct: async (body) => {
        log.audit?.('console.social-correct', { key: body.key, userId: body.userId, source: body.source, scope: body.scope });
        const result = socialRuntime.correct({ key: body.key, userId: body.userId, ...(typeof body.factId==='string'&&body.factId.trim()?{factId:body.factId.trim()}:{}), text: String(body.text ?? ''), category: 'preference', source: body.source, scope: body.scope });
        const cleanup = await processSocialInvalidations(body.key);
        return { ...result, cleanup: cleanup ? { attempted: cleanup.attempted === true, acked: cleanup.acked === true, deferred: cleanup.deferred === true, error: cleanup.error ?? null } : null };
      },
      forget: async (body) => {
        log.audit?.('console.social-forget', { key: body.key, userId: body.userId, all: body.all === true, source: body.source, scope: body.scope });
        const result = socialRuntime.forget({
          key: body.key, userId: body.userId,
          factIds: Array.isArray(body.factIds) ? body.factIds : null,
          claimHashes: Array.isArray(body.claimHashes) ? body.claimHashes : null,
          all: body.all === true, reason: body.reason ?? 'operator-console',
        });
        // rev02：控制台操作必须真正调度清理（串行安全点），并把结果如实带回
        const cleanup = await processSocialInvalidations(body.key);
        return {
          ...result,
          sessionInvalidation: result.sessionInvalidation ?? null,
          acked: Boolean(result.sessionInvalidation?.consumed),
          cleanup: cleanup ? { attempted: cleanup.attempted === true, acked: cleanup.acked === true, deferred: cleanup.deferred === true, error: cleanup.error ?? null } : null,
        };
      },
      feedback: (body) => {
        const result = socialRuntime.recordFeedback({
          key: body.key, userId: body.userId, scope: body.scope ?? 'member',
          hint: body.hint, by: body.by ?? 'operator', source: body.source ?? 'operator-console',
        });
        if (!result.ok) throw new BridgeError('CONFIG_INVALID', `反馈被拒绝：${result.reason}`);
        log.audit?.('console.social-feedback', { key: body.key, userId: body.userId, scope: body.scope ?? 'member', source: body.source ?? 'operator-console' });
        return result;
      },
    },
    audit: async (limit) => readAuditTail(limit),
    behavior: {
      get: () => {
        geminiEngine.refreshQuota().catch(() => {});
        return {
          ...behavior.get(),
          codexQuotaFallbackStatus:quotaStatus('codex'),
          claudeQuotaFallbackStatus:quotaStatus('claude'),
          geminiQuotaFallbackStatus:quotaStatus('gemini'),
          claude: claudeEngine.status(),
          claudeModels: Object.entries(CLAUDE_MODELS).map(([id,label])=>({id,label})),
          claudeEfforts: [...CLAUDE_EFFORTS],
          gemini: geminiEngine.status(),
          geminiModels: Object.entries(GEMINI_MODELS).map(([id,label])=>({id,label})),
          geminiEfforts: [...GEMINI_EFFORTS],
          defaults: behavior.defaults,
          efforts: ['low', 'high', 'max'],
          effectiveEffort: behavior.get().reasoningEffort || config.dsh.reasoningEffort,
          provider: config.dsh.provider,
          model: config.dsh.model,
        };
      },
      update: async (patch) => {
        const before = behavior.get().reasoningEffort;
        const next = behavior.update(patch ?? {});
        const changed = patch?.reasoningEffort !== undefined && next.reasoningEffort !== before;
        let applyEffort = null;
        if (changed) {
          // 对现有会话即时切换思考强度（新会话创建时也会用新值）
          const effort = next.reasoningEffort || config.dsh.reasoningEffort;
          applyEffort = { applied: 0, failed: 0 };
          for (const sessionId of Object.values(sessions.snapshot().sessions)) {
            try {
              const res = await rpc.call('session/selectModel', {
                sessionId, provider: config.dsh.provider, model: config.dsh.model,
                ...(effort ? { reasoningEffort: effort } : {}),
              });
              if (res.ok) applyEffort.applied += 1;
              else applyEffort.failed += 1;
            } catch {
              applyEffort.failed += 1;
            }
          }
          log.info('dsh.effort-applied', { effort, ...applyEffort });
        }
        log.audit?.('console.behavior-updated', {
          participation: next.participation,
          maxPerHour: next.maxPerHour,
          reasoningEffort: next.reasoningEffort || '(config)',
          maxReplyMessages: next.maxReplyMessages,
          stickerChance: next.stickerChance,
        });
        return { ...next, applyEffort, codexQuotaFallbackStatus:quotaStatus('codex'), claudeQuotaFallbackStatus:quotaStatus('claude'), geminiQuotaFallbackStatus:quotaStatus('gemini'), claude: claudeEngine.status(), gemini: geminiEngine.status() };
      },
    },
    stickers: {
      stats: () => ({
        ...stickers.stats(),
        enabled: config.stickers?.enabled === true,
        autoCollect: config.stickers?.autoCollect === true,
        autoCount: stickers.list().filter((it) => it.source === 'auto').length,
      }),
      list: () => stickers.list().map((it) => ({ ...it, enabled: config.stickers?.enabled === true })),
      search: (query, limit) => stickers.search(query, { limit }),
      setTags: (id, patch) => stickers.setTags(id, patch),
      // 控制台个人表情库的收藏/最近使用：放在状态目录，不写进 stickers/（那里的 mtime 是索引缓存签名）
      prefsFile: path.join(config.dsh?.sessionCwd || path.join(meta.baseDir, 'state'), 'console', 'sticker-prefs.json'),
      // 每次 stickers.get() 都会重扫整个目录 + 解析 manifest（2500+ 张约 30ms），控制台一页几十张图
      // 逐张走它会卡住事件循环；这里用 5 秒的只读 id 索引给原图直链/动图探测用。
      head: (id, n) => {
        const item = consoleStickerById().get(String(id));
        if (!item) return null;
        const fd = fs.openSync(path.join(stickers.dir, item.file), 'r');
        try { const buf = Buffer.alloc(Math.min(Math.max(n, 1), 4096)); return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)); }
        finally { fs.closeSync(fd); }
      },
      file: (id) => {
        const item = consoleStickerById().get(String(id));
        if (!item) return null;
        const filePath = path.join(stickers.dir, item.file);
        if (fs.statSync(filePath).size > (config.send.imageMaxBytes ?? 8 * 1024 * 1024)) return null;
        return { buf: fs.readFileSync(filePath), mime: item.mime, item };
      },
      raw: (id) => {
        const read = stickers.readBytes(id, { maxBytes: config.send.imageMaxBytes ?? 8 * 1024 * 1024 });
        if (!read || read.tooLarge) return null;
        return { buf: read.bytes, mime: read.mime, item: read.item };
      },
      send: async (key, id) => {
        if (!config.stickers?.enabled) throw new BridgeError('STICKER_DISABLED', '表情库未启用（config.stickers.enabled=false）');
        if (typeof key !== 'string' || !/^(group|private):[A-Za-z0-9_.:-]{1,80}$/.test(key)) throw new BridgeError('CONFIG_INVALID', 'key 形态非法');
        if (!behavior.canSendSticker(key)) throw new BridgeError('STICKER_COOLDOWN', '表情冷却中/概率未命中，稍后再试');
        const read = stickers.readBytes(id, { maxBytes: config.send.imageMaxBytes ?? 8 * 1024 * 1024 });
        if (!read) throw new BridgeError('STICKER_NOT_FOUND', `表情库里没有 id=${id}`);
        if (read.tooLarge) throw new BridgeError('STICKER_TOO_LARGE', `表情文件过大（${read.bytes} 字节）`);
        const message = [{ type: 'image', data: { file: `base64://${read.bytes.toString('base64')}` } }];
        const groupId = key.startsWith('group:') ? key.slice('group:'.length) : null;
        await (groupId ? onebotApi.sendGroupMsg(groupId, message) : onebotApi.sendPrivateMsg(key.slice('private:'.length), message));
        behavior.markSticker(key);
        recent.push({ key, dir: 'out', text: `[表情 ${read.item.id}]` });
        log.audit?.('console.sticker-sent', { key, id: read.item.id, bytes: read.bytes.length });
        return { sent: 1, id: read.item.id, tags: read.item.tags };
      },
    },
    chat: async (key, limit = 50) => {
      if (typeof key !== 'string' || !/^(group|private):[A-Za-z0-9_.:-]{1,80}$/.test(key)) throw new BridgeError('CONFIG_INVALID', 'key 形态非法');
      return { key, messages: recent.list(key, Math.min(Math.max(Number(limit) || 50, 1), 200)) };
    },
    system: async () => {
      const fileSize = (rel) => {
        try {
          return fs.statSync(path.resolve(meta.baseDir, rel)).size;
        } catch {
          return null;
        }
      };
      let version = 'dev';
      try {
        version = JSON.parse(fs.readFileSync(path.resolve(meta.baseDir, 'package.json'), 'utf8')).version ?? 'dev';
      } catch {
        /* ignore */
      }
      const snap = await statusSnapshot();
      const tail = readAuditTail(300);
      return {
        ok: true,
        bridgeVersion: version,
        node: process.version,
        pid: process.pid,
        platform: `${os.platform()} ${os.arch()}`,
        hostname: os.hostname(),
        uptimeMs: Date.now() - statusStartedAt,
        processUptimeSec: Math.round(process.uptime()),
        memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024 * 10) / 10,
        ports: {
          console: `${config.console?.host ?? '127.0.0.1'}:${config.console?.port ?? 3100}`,
          bridgeWs: `${config.onebot.listenHost}:${config.onebot.listenPort}`,
          agentApi: `127.0.0.1:${config.agentApi.port}`,
          dsh: config.dsh.baseUrl,
        },
        stateFiles: {
          sessions: fileSize(path.join(config.dsh.sessionCwd, 'sessions.json')),
          recent: fileSize(path.join(config.dsh.sessionCwd, 'recent.json')),
          behavior: fileSize(path.join(config.dsh.sessionCwd, 'behavior.json')),
          runtime: fileSize(path.join(config.dsh.sessionCwd, 'runtime.json')),
          audit: fileSize(config.log.auditPath),
        },
        queues: { sessions: sessions.size(), dshPending: typeof sessions.pendingCount === 'function' ? sessions.pendingCount() : null },
        limits: {
          perMinuteCalls: config.agentApi.callsPerMinute ?? 30,
          dedupeWindowMs: config.send.dedupeWindowMs,
          queueMax: config.send.queueMax,
          maxReplyMessages: behavior.get().maxReplyMessages,
          turnTimeoutMs: behavior.get().turnTimeoutMs,
        },
        connections: snap.onebot,
        recentProblems: tail.filter((e) => /failed|error|denied|timeout|muted/i.test(e.event)).slice(-20),
      };
    },
    runtime: {
      get: () => ({
        mode: runtime.mode(),
        modes: ['normal', 'mute'],
        labels: { normal: '正常回复', mute: '静默（全部不回复）' },
      }),
      update: (patch) => {
        const next = runtime.update(patch);
        log.audit?.('console.runtime-updated', { mode: next.mode });
        return next;
      },
    },
    approvals: async () => {
      // 工具守卫是"前置拒绝"模型：高风险工具在模型调用前就被拒，不存在待人工审批的队列。
      let denyNames = [];
      try {
        const denyFile = path.join(meta.baseDir, 'plugins', 'qq-tool-guard.deny.json');
        const parsed = JSON.parse(fs.readFileSync(denyFile, 'utf8'));
        denyNames = Array.isArray(parsed) ? parsed : (parsed.deny ?? []);
      } catch {
        /* 缺文件时展示空清单 */
      }
      const stats = agentApi.stats();
      return {
        policy: '工具守卫前置拒绝（policy 层直接拦下高风险工具，不进入人工审批）',
        allowedTools: ['mcp__qq-safe__qq_*', 'mcp__web-safe__*'],
        deniedToolCount: denyNames.length,
        deniedToolSample: denyNames.slice(0, 20),
        agentApi: stats,
        note: 'DSH 侧若出现 approval 请求目前不会被转发到 QQ（工具已被前置拦截）；如需人工审批流可后续接入 remote approval 通道。',
      };
    },
  };

  const bridge = {
    config, meta, log, persona, catalog, context, queryTopics, backend, onebotApi, auth, rpc, stream, sessions,
    agentApi, agentApiServer, httpServer, wsServer, orchestrator, requests, requestControls, continuations, interactions, socialTopics, deliveryJournal, deliveryRecovery, offlineWork,offlineCoordinator,flushOffline, intentResolver, intentSessions, dshIntentJudge, intake: intakeDecide, dedupe, watermark, queue,
    // FUNCTIONAL-RUNTIME-23：社交运行时与只读子系统句柄（测试/控制台视图用；协议职责不变）
    social: socialRuntime, socialSessions, knowledge, stickers, behavior, runtime, initiativeDispatcher, recent, autonomy, reflectionSessions,
    consoleProviders,
    /** 处理一条已通过准入的事件（由 ws-server 或测试调用）。 */
    async onEvent(rawEvent) {
      if(rawEvent.kind==='notice') {
        if(rawEvent.selfId && String(rawEvent.selfId)!==String(onebotApi.clientId))return {action:'dropped',reason:'foreign-self-id'};
        const group=rawEvent.noticeType==='group_recall';
        const peer=group?rawEvent.groupId:rawEvent.userId;
        const allowed=admit({kind:group?'group':'private',groupId:rawEvent.groupId,userId:rawEvent.userId},config.allow);
        if(!peer||!rawEvent.userId)return {action:'dropped',reason:'recall-permission-denied'};
        const recalled=requestControls.recall(rawEvent,{remember:allowed.accept});
        const validRecall=['group_recall','friend_recall'].includes(rawEvent.noticeType);
        if(validRecall)continuations.revoke({key:group?`group:${peer}`:`private:${peer}`,userId:rawEvent.userId,messageId:rawEvent.messageId});
        const referenceKey=group?`group:${peer}`:`private:${peer}`;
        if (group && validRecall) forwardRecords.recall(referenceKey,rawEvent.userId,rawEvent.messageId);
        if (validRecall) context.revokeVisual(referenceKey, {userId:rawEvent.userId,messageId:rawEvent.messageId,isBot:String(rawEvent.userId)===String(onebotApi.clientId)});
        if (validRecall) accountJournal?.invalidateSource({key:referenceKey,userId:String(rawEvent.userId),messageId:rawEvent.messageId,isBot:String(rawEvent.userId)===String(onebotApi.clientId),remember:allowed.accept});
        const invalidatedReferences=validRecall?queryTopics.invalidateSource(referenceKey,String(rawEvent.userId)===String(onebotApi.clientId)
          ?{messageId:rawEvent.messageId}:{userId:rawEvent.userId,sourceMessageId:rawEvent.messageId},{remember:allowed.accept}):0;
        const invalidatedDelivery=validRecall?deliveryJournal?.invalidateSource({key:referenceKey,userId:rawEvent.userId,messageId:rawEvent.messageId,isBot:String(rawEvent.userId)===String(onebotApi.clientId),remember:allowed.accept})??{actions:0,references:[]}:{actions:0,references:[]};
        if(validRecall)invalidatedDelivery.actions+=deliveryRecovery?.invalidateControl({key:referenceKey,userId:rawEvent.userId,messageId:rawEvent.messageId})??0;
        invalidateDeliveryReferences(invalidatedDelivery.references);
        if(validRecall)cancelOfflineSource({key:referenceKey,userId:rawEvent.userId,messageId:rawEvent.messageId,isBot:String(rawEvent.userId)===String(onebotApi.clientId),remember:allowed.accept});
        const invalidatedSocial=validRecall?socialTopics?.invalidate({key:referenceKey,userId:rawEvent.userId,messageId:rawEvent.messageId},{remember:allowed.accept})??0:0;
        if(validRecall){try{socialRuntime.recall({key:referenceKey,userId:String(rawEvent.userId),messageId:rawEvent.messageId,isBot:String(rawEvent.userId)===String(onebotApi.clientId)});}catch(err){log.debug?.('social.recall-failed',{code:err?.code??'INTERNAL'});}}
        if(!allowed.accept&&!recalled.cancelled&&!invalidatedReferences&&!invalidatedSocial&&!invalidatedDelivery.actions)return {action:'dropped',reason:'recall-permission-denied'};
        return {action:'request-recall',...recalled,invalidatedReferences,invalidatedDelivery:invalidatedDelivery.actions,...(socialTopics?{invalidatedSocial}:{})};
      }
      // 名字唤醒：群里不 @、直接打「大肥鱼查一下…」也算被点名（文本剥掉名字再路由）
      const wake = stripWake(rawEvent.text, { botNames: config.wake?.botNames });
      const namedSecret = !wake.addressed && !rawEvent.mentionedSelf && rawEvent.kind === 'group'
        && !rawEvent.imageFiles?.length && Boolean(activeSecret()?.cue(rawEvent.key, rawEvent));
      const event = wake.addressed || namedSecret
        ? { ...rawEvent, text: wake.text, mentionedSelf: true }
        : rawEvent;
      let decided = intakeDecide(event, {
        allow: config.allow,
        dedupe,
        // "不 @ 也能用指令"：先按路由判定它是否是一条**命令**（L1/L2 且有解析出的命令），
        // 再确认目录里该命令是只读的，并用同一套只读策略校验规范命令。
        // 这样「帮助」这种裸命令能被路由解析成 `ww帮助` 而放行，闲聊/写操作/未收录命令仍不放行。
        isCommand: (text) => {
          // 先过一遍原始文本的只读策略：命中高危/写操作或含可疑字符时，绝不因"免 @"而放行
          const raw = checkPolicy(text, {
            readonlyAllow: config.backend.readonlyAllow,
            deny: config.backend.deny,
          });
          if (raw.code === 'PERMISSION_DENIED' || String(raw.reason ?? '').includes('不可见')) return false;
          const decision = routeFn(text, catalog, {});
          if (!decision) return false;
          const allowedItem = (command) => {
            if (!command) return false;
            const item = findCatalogItem(catalog, command);
            if (!item || item.readonly !== true) return false;
            return checkPolicy(command, {
              readonlyAllow: config.backend.readonlyAllow,
              deny: config.backend.deny,
            }, item).allowed;
          };
          if (decision.layer === 'L1') return allowedItem(decision.command);
          // L2（有候选/需澄清）：只要有**只读候选**就当作命令放行，让模型走"反问澄清"而不是沉默
          if (decision.layer === 'L2') {
            return (decision.candidates ?? []).some((c) => allowedItem(c?.command));
          }
          return false;
        },
      });
      let offlineInput=null;
      if(offlineWork&&admit(event,config.allow).accept){
        offlineInput=offlineWork.inspectAdmission(event);
        if(offlineInput.duplicate&&!offlineInput.collision)return {action:'dropped',reason:'duplicate'};
        if(offlineInput.collision){
          stopOfflineActions(offlineInput,'message-id-collision');requestControls.invalidateMessage(event);queryTopics.invalidateSource(event.key,{messageId:event.messageId});
          for(const userId of offlineInput.userIds){
            continuations.revoke({key:event.key,userId,messageId:event.messageId});queryTopics.invalidateSource(event.key,{userId,sourceMessageId:event.messageId});socialTopics?.invalidate({key:event.key,userId,messageId:event.messageId});
            const result=deliveryJournal?.invalidateSource({key:event.key,userId,messageId:event.messageId,isBot:userId===String(onebotApi.clientId)});invalidateDeliveryReferences(result?.references??[]);
          }
        }
      }
      if(deliveryJournal&&admit(event,config.allow).accept){
        if(decided.reason==='duplicate'){const collision=requestControls.inspectDuplicate(event);if(collision.collision){requestControls.invalidateMessage(event);for(const userId of collision.userIds){deliveryRecovery?.invalidateControl({key:event.key,userId,messageId:event.messageId});continuations.revoke({key:event.key,userId,messageId:event.messageId});queryTopics.invalidateSource(event.key,{userId,sourceMessageId:event.messageId});}}}
        const durableInput=deliveryJournal.inspectAdmission(event);if(durableInput.duplicate){if(durableInput.collision){requestControls.invalidateMessage(event);queryTopics.invalidateSource(event.key,{messageId:event.messageId});for(const userId of durableInput.userIds){continuations.revoke({key:event.key,userId,messageId:event.messageId});queryTopics.invalidateSource(event.key,{userId,sourceMessageId:event.messageId});}invalidateDeliveryReferences(durableInput.references);}return {action:'dropped',reason:durableInput.collision?'message-id-collision':'duplicate'};}
      }
      if(offlineInput?.collision)return {action:'dropped',reason:'message-id-collision'};
      if(socialTopics&&decided.reason==='duplicate'&&admit(event,config.allow).accept){
        const collision=socialTopics.inspectDuplicate(event);
        if(collision.collision){
          requestControls.invalidateMessage(event);
          queryTopics.invalidateSource(event.key,{messageId:event.messageId});
          for(const userId of collision.userIds){deliveryRecovery?.invalidateControl({key:event.key,userId,messageId:event.messageId});continuations.revoke({key:event.key,userId,messageId:event.messageId});queryTopics.invalidateSource(event.key,{userId,sourceMessageId:event.messageId});}
          log.audit?.('social-topic.source-collision',{key:event.key});
        }
      }
      // 可观察的背景不等于可执行请求；权限拒绝、重复和未知事件不进入模型上下文。
      const contextRecorded = decided.accept || ['lurk-not-mentioned', 'at-others', 'other-plugin-command', 'observe-only'].includes(decided.reason);
      if (contextRecorded) forwardRecords.observe(event);
      if (contextRecorded && event.forwardParts) digestForward(event).catch(() => {});
      if (contextRecorded) context.push({
        key: event.key, text: event.text, isBot: false, userId: event.userId,
        nickname: event.nickname, messageId: event.messageId, replyTo: event.replyTo,
        atList: event.atList, mentionedOthers: event.mentionedOthers,
        ...(event.time ? { time: event.time < 1e12 ? event.time * 1000 : event.time } : {}),
      });
      // P2 群聊高互动自然回复自沉淀 → 仅投递待审池 style-fewshot-pending.json，绝不直写正式库
      if (contextRecorded && event.kind === 'group' && styleFewshot.isPositiveReaction(event.text)) {
        try {
          const turns = context.snapshot(event.key).recentTurns;
          if (turns.length >= 3 && turns[turns.length - 2]?.isBot && !turns[turns.length - 3]?.isBot) {
            styleFewshot.proposeToPending({
              key: event.key,
              userMsg: turns[turns.length - 3].text,
              botReply: turns[turns.length - 2].text,
              reactionText: event.text,
            });
          }
        } catch { /* ignore */ }
      }
      const interactionObserved = decided.accept || decided.reason === 'lurk-not-mentioned';
      let control=interactionObserved?(deliveryRecovery?deliveryRecovery.control(event):requestControls.observe(event)):null;
      let deliveryPlan=interactionObserved?(control?.ambiguous?deliveryRecovery?.clarification(control):deliveryRecovery?.prepare(event)):null;
      if(contextRecorded)socialTopics?.observe(event,{eligible:interactionObserved,control:Boolean(control)});
      // FUNCTIONAL-RUNTIME-23：可信准入/背景可观测之后的社交观察（记忆/情绪/复用同意/来源时间）；
      // 可选语义学习是 fire-and-forget，失败只降级学习，不影响本条处理。
      if (contextRecorded) {
        try {
          const observation = socialRuntime.observe(event, { eligible: interactionObserved });
          if (observation?.source && socialRuntime.enabled) {
            // observe 已把本来源的有界决策排入 per-key 串行队列；这里只挂遥测，不重复排队
            Promise.resolve(observation.decision).then((r) => {
              if (r && !r.degraded && !r.error) log.audit?.('social.decision', { key: event.key, messageId: observation.source.messageId, applied: r.applied === true, code: r.analysisCode ?? null });
              else if (r?.degraded && !['ANALYSIS_DISABLED'].includes(r.code)) log.debug?.('social.decision-degraded', { key: event.key, code: r.code });
            }).catch(() => {});
            processSocialInvalidations(event.key);
          }
        } catch (err) {
          log.debug?.('social.observe-failed', { key: event.key, code: err?.code ?? 'INTERNAL' });
        }
      }
      if(contextRecorded){continuations.observe(event,{eligible:interactionObserved&&!control});queryTopics.observe(event);}
      if(!deliveryRecovery&&control?.kind==='cancel'&&!control.ambiguous)control={...control,...queryTopics.cancelPending(event,control)};
      // Derive before invalidating the old request and before any asynchronous work.
      // The replacement owns a fresh lease; finishing the old work cannot release it.
      let correctionContinuation=null;
      if(control?.correctionOf?.fragments?.length) {
        const previous=[...continuationForWork].find(([work])=>work.id===control.correctionOf.id);
        try {if(!previous)throw new Error('missing correction source');correctionContinuation=continuations.derive(previous[1],{key:event.key,message:event});}
        catch {delete control.correctionOf.fragments;}
      }
      if(control&&!control.ambiguous){for(const messageId of [...(control.targetMessageIds??[]),...(control.kind==='cancel'&&event.replyTo?[event.replyTo]:[])])continuations.revoke({key:event.key,userId:event.userId,messageId});}
      if(control?.kind==='cancel'&&!control.ambiguous) {
        log.audit?.('request.control',{key:event.key,userId:event.userId,kind:control.kind,cancelled:control.cancelled});
        return {action:'request-control',...control};
      }
      if (interactionObserved) {
        const topicBoundary=socialTopics?.control(event);
        if(topicBoundary?.kind){continuations.revoke(event);log.audit?.('social-topic.control',{key:event.key,kind:topicBoundary.kind,applied:topicBoundary.applied,ambiguous:topicBoundary.ambiguous,persisted:topicBoundary.persisted});}
        const boundary = topicBoundary?.silent?topicBoundary:interactions.observe(event);
        if(boundary.kind)continuations.revoke(event);
        if (boundary.silent) {
          continuations.release(correctionContinuation);
          recent.push({ key: event.key, dir: 'in', text: event.text, userId: event.userId, nickname: event.nickname, accepted: true });
          log.audit?.('interaction.control', { key: event.key, kind: boundary.kind, persisted: boundary.persisted ?? null });
          return { action: 'interaction-silence', reason: boundary.kind, ...(boundary.persisted !== undefined ? { persisted: boundary.persisted } : {}) };
        }
      }
      // 先保留原可执行范围用于自动收藏；新增的仅判别背景不扩大图片收集范围。
      // 合法自然语言先判别意图，确认闲聊之后才使用参与概率和预算。
      const previouslyExecutable = decided.accept || (decided.reason === 'lurk-not-mentioned' && (behavior.get().participation > 0 || interactions.isInvitation(event.text)));
      if (!decided.accept && decided.reason === 'lurk-not-mentioned') {
        // 仅明确命令继续遵守免@开关；自然语言先判别，不能先按闲聊概率丢弃。
        const disabledCommand = config.allow.commandsWithoutMention === false && matchesCommandEntry(event.text);
        if (!disabledCommand) decided = { ...decided, accept: true, reason: 'intent-preflight' };
      }
      const key = event.key;
      if (!decided.accept) {
        continuations.release(correctionContinuation);
        log.debug('bridge.event-dropped', { reason: decided.reason, key: event.key });
        // 被过滤的消息也记下来（控制台可见，带"未处理"原因）——含唤醒名字的原文
        recent.push({
          key, dir: 'in', text: rawEvent.text ?? event.text, userId: event.userId,
          nickname: event.nickname, accepted: false, reason: decided.reason,
        });
        return { action: 'dropped', reason: decided.reason };
      }
      lastInboundAt = Date.now();
      autonomy?.interrupt(); // incoming work has priority; an interrupted draft has no publishing authority
      const inboundImages = Array.isArray(event.imageFiles) ? event.imageFiles.filter(Boolean) : [];
      if (previouslyExecutable && event.kind === 'group' && inboundImages.length > 0
        && !(config.allow.denyUsers ?? []).map(String).includes(String(event.userId ?? ''))) {
        // 不 await：收藏失败/慢不能拖慢正常回复
        autoCollectStickers(key, inboundImages, { key, message: { userId: event.userId, groupId: event.groupId }, source: socialRuntime.normalizeSource(event) }).catch((err) => log.debug?.('sticker.auto-failed', { message: String(err?.message ?? err) }));
      }
      recent.push({
        key, dir: 'in', text: wake.addressed ? `[叫名字] ${wake.text}` : event.text,
        userId: event.userId, nickname: event.nickname, accepted: true,
      });
      const seq = decided.seqEligible ? watermark.next(key) : null;
      const acceptedWork=requestControls.accept(event,control??{});
      if(!acceptedWork.accepted){if(socialTopics&&acceptedWork.reason==='pending-duplicate'){socialTopics.inspectDuplicate(event);requestControls.invalidateMessage(event);}continuations.release(correctionContinuation);continuations.revoke(event);log.audit?.('request.work-rejected',{key,reason:acceptedWork.reason});return {action:'dropped',reason:acceptedWork.reason};}
      if(offlineCoordinator)offlineAdmission.set(acceptedWork.work,{admittedAt:Date.now(),seq});
      if(deliveryPlan)deliveryRecovery.attach(acceptedWork.work,deliveryPlan,event);
      if(correctionContinuation)linkContinuation(acceptedWork.work,correctionContinuation);
      try {questionWatchForWork.set(acceptedWork.work,queryTopics.watchInput({key,message:event,correction:control?.correctionOf},acceptedWork.work.id,()=>requestControls.cancel(acceptedWork.work,'question-source-invalidated')));}
      catch(err){if(!err.queryTopicBoundary)throw err;requestControls.cancel(acceptedWork.work,'question-source-invalidated');}
      if (key.startsWith('group:')) {
        // 附和短句不算"更新的消息"：否则一句"6"会让前面那句正经话被合并掉、而它自己又被跳过。
        const arrival = ++arrivalCounter;
        if (!isFiller({ text: event.text, images: event.imageFiles, mentioned: event.mentionedSelf === true })) { latestArrival.set(key, arrival); latestByUser.set(key + '|' + event.userId, arrival); }
        arrivalOf.set(acceptedWork.work, { arrival, at: Date.now() });
      }
      const quoted=event.replyTo&&event.kind==='group'?await resolveQuoted(event):null;
      let forwardSource=forwardRecords.select(event);
      if(!forwardSource&&quoted?.forward&&quoted.userId)forwardSource={messageId:quoted.messageId,userId:quoted.userId};
      const ownImages=event.imageFiles??[];
      const quotedImages=!ownImages.length&&quoted?.imageFiles?.length?quoted.imageFiles:[];
      if(quoted)log.audit?.('quote.resolved',{key,images:quotedImages.length,forward:Boolean(forwardSource&&quoted.forward),bot:quoted.isBot});
      return orchestrator.handle({
        work:acceptedWork.work,
        mediaMeta: event.mediaMeta ?? [],
        ...(offlineCoordinator?{offlineBackground:context.snapshot(key,{userId:event.userId}).recentTurns.slice(-40).map(t=>Object.fromEntries(Object.entries(t).filter(([name,value])=>['userId','text','messageId','isBot','nickname','replyTo','mentionedOthers','atList'].includes(name)&&value!==null&&value!==undefined)))}:{}),
        ...(deliveryPlan?{deliveryPlan}:{}),
        key,
        seq,
        contextRecorded,
        interactionObserved,
        message: {
          text: event.text,
          ...(forwardSource?{forwardSource}:{}),
          userId: event.userId,
          groupId: event.groupId ?? undefined,
          nickname: event.nickname ?? undefined,
          messageId: event.messageId ?? undefined,
          time: event.time ?? null,
          mediaMeta: event.mediaMeta ?? [],
          mentioned: event.mentionedSelf === true,
          mentionedOthers: event.mentionedOthers === true,
          replyTo: event.replyTo ?? null,
          atList: event.atList ?? [],
          images: ownImages.length ? ownImages : quotedImages,
          // 宿主按平台标注判定「单发表情包」（快照不带 mediaMeta，只带这个布尔）。
          stickerOnly: !quotedImages.length && isStickerOnlyMessage({text:event.text, images:ownImages, mediaMeta:event.mediaMeta ?? []}),
          ...(quoted?{quoted:{messageId:quoted.messageId,userId:quoted.userId,isBot:quoted.isBot,nickname:quoted.nickname,text:quoted.text,images:quotedImages.length,forward:quoted.forward}}:{}),
        },
      });
    },
    async start() {
      stopStyleLearning = styleLearner.start();
      geminiEngine.refreshQuota().catch(() => {});
      // 反向 WS 的绑定地址取 `onebot.listenHost`（可能被显式设为 docker 网关地址，
      // 让容器里的 NapCat 能连进来）；本地面仍强制用 `agentApi.host`（回环）。
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.onebot.listenPort, config.onebot.listenHost, resolve);
      });
      await new Promise((resolve, reject) => {
        agentApiServer.once('error', reject);
        agentApiServer.listen(config.agentApi.port, config.agentApi.host, resolve);
      });
      log.info('bridge.started', {
        onebotWs: `ws://${config.onebot.listenHost}:${config.onebot.listenPort}/onebot/v11/ws`,
        agentApi: `http://${config.agentApi.host}:${config.agentApi.port}/agent/*`,
      });
      if(offlineCoordinator)stream.on('open',()=>{flushOffline().catch(error=>log.warn('bridge.offline-flush-failed',{code:error.code}));});
      await stream.connect();
      stream.on('error', (evt) => log.warn('bridge.stream-error', { sessionId: evt.sessionId, code: evt.code }));
      stallWatchdog.start();
      // FUNCTIONAL-RUNTIME-23：生命周期定时器只在实际 start 创建（stop 必取消）
      socialRuntime.startLifecycleTimer({ intervalMs: 60000 });
      // 普通账号：有界 sourced 回访调度器只随真实 bridge start() 启动（stop 必停并等待在途 tick）
      initiativeDispatcher?.start();
      autonomy?.start();
      if (config.console?.enabled) {
        consoleServer = createConsoleServer({ config, log, providers: consoleProviders });
        const addr = await consoleServer.listen();
        log.info('bridge.console', { url: `http://${addr.host}:${addr.port}/`, auth: 'token' });
      }
      return bridge;
    },
    async stop() {
      // 离线排空续排必须最先停：stop 之后不得再排一轮，也不得在持久化 worker 关闭后写审计。
      stopOfflineDrain();
      if(autonomy)await autonomy.stop();
      if(reflection)await reflection.close().catch(()=>{});
      // 普通账号：先同步停调度器并等待在途 tick 结算（stop 后即使跨 await 也不得再发送），
      // 然后再停生命周期定时器与社交状态落盘。
      if (initiativeDispatcher) await initiativeDispatcher.stop();
      // FUNCTIONAL-RUNTIME-23：生命周期定时器在 stop 取消（无泄漏）；社交状态落盘
      socialRuntime.stopLifecycleTimer();
      try { socialRuntime.flush(); } catch (err) { log.warn('bridge.social-flush-failed', { code: err?.code ?? 'INTERNAL' }); }
      offlineCoordinator?.stop();
      requestControls.close();
      continuations.close();
      requests.close();
      dragonSecret.close();
      stopStyleLearning?.();
      claudeSecret.close();
      geminiSecret.close();
      stallWatchdog.stop();
      await visualInspector.close?.();
      await dshInspector.close();
      await visualJudge.close();

      await dshIntentJudge.close();
      if (socialAnalyzer && socialAnalyzer !== opts.deps?.socialAnalyzer) await socialAnalyzer.close().catch(() => {});
      if (consoleServer) await consoleServer.close();
      recent.close();
      stream.close();
      wsServer.close();
      await new Promise((r) => agentApiServer.close(r));
      await new Promise((r) => { httpServer.closeAllConnections?.(); httpServer.close(r); });
      if(offlineWork)await Promise.allSettled([...offlineHostFlights]);
      await agentApi.queryDelivery.close();
      if(accountJournal)try{await accountJournal.close();}catch(error){log.warn('bridge.account-close-failed',{code:error.code});}
      if(deliveryJournal)try{await deliveryJournal.close();}catch(error){log.warn('bridge.delivery-close-failed',{code:error.code});}
      if(offlineWork)try{await offlineWork.close();}catch(error){log.warn('bridge.offline-close-failed',{code:error.code});}
      log.info('bridge.stopped', {});
      // 谁打开谁关闭：审计流在组装期由本 bridge 持有，必须在 stop() 返回前排空并释放 fd。
      // 未 start() 的 bridge 同样走本路径；close() 幂等，重复 stop() 安全。
      await log.close();
    },
    health: async () => ({
      onebot: { clientId: onebotApi.clientId ?? null },
      dsh: { connected: stream.isConnected(), sessions: sessions.size(), intentSessions: intentSessions.size(), intent: dshIntentJudge.stats(),
        llmQuota: llmQuota.lastAt ? { lastAt: new Date(llmQuota.lastAt).toISOString(), message: llmQuota.message, codexFallbacks: llmQuota.fallbacks } : null },
      backend: await backend.health(),
      catalog: { version: catalog.version, ...catalog.stats },
      queue: queue.stats(),
      orchestrator: orchestrator.stats(),
    }),
  };
  return bridge;
  } catch (constructionError) {
    // Best-effort cleanup: log.close() settles only on the stream's real 'close' event
    // (src/log.js:157), so nothing below can run before actual fd release.
    try {
      await log.close();
    } catch (closeError) {
      // Fallible error-field access is guarded INDEPENDENTLY from diagnostic emission:
      // neither a throwing closeError.code getter nor any failure inside build/emit/
      // process.stderr.write (src/log.js:95-112) may replace or mask constructionError.
      let cleanupCode = 'INTERNAL';
      try {
        cleanupCode = closeError?.code ?? 'INTERNAL';
      } catch { /* best-effort field read only */ }
      try {
        log.error('bridge.constructor-cleanup-failed', { code: cleanupCode });
      } catch { /* best-effort diagnostic only: dropping it costs observability, nothing else */ }
    }
    throw constructionError; // OUTSIDE both guards: unconditional, original value/identity
  }
}

