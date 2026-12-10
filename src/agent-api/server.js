// 桥接本地面（api-spec §6）：MCP 工具唯一能碰到的东西。
//
//   POST /agent/send           模型要发群消息
//   POST /agent/read           只读：group_history / unread / mark_read / status / backend_status
//   POST /agent/catalog        命令目录检索
//   POST /agent/backend-query  交给后台查询 bot 执行（policy 在这里把关）
//
// 安全边界（写进用例）：
//   · 只监听回环地址；`x-agent-call: 1` 头 + `x-agent-token` 双要素，令牌按会话查表（`tokens` 注入）
//   · 令牌错了返回 401（不区分"会话不存在"与"令牌不对"，避免枚举）
//   · 写动作（send / backend-query）先过 policy，再限速，再审计；被拒的命令根本不触达后台
//   · 请求体一律有大小上限；`key` 必须是 `group:<号>` / `private:<号>`
import http from 'node:http';
import { BridgeError, isRetriableForRead } from '../errors.js';
import { renderReply } from '../render/format.js';
import { relevantHits } from '../knowledge/store.js';
import { searchCatalog, byCommandSpecificity } from '../router/catalog.js';
import { createQueryDelivery } from '../pipeline/query-delivery.js';
import {createToolMessageDelivery} from '../pipeline/tool-message-delivery.js';
import {applySilence} from '../render/silence.js';
import {snapshotDeliveryMedia} from '../pipeline/delivery-media.js';
import {createToolEffects} from '../pipeline/tool-effects.js';
import {normalizeKnowledgeInput} from '../knowledge/store.js';
import { checkPolicy } from '../backend/policy.js';

/** 允许模型回传的图片形态：**只允许** base64 与 http(s) URL。
 *  绝不允许模型指定宿主文件（`kind:'file'`）—— 那等于让模型读宿主文件系统再发到群里。 */
const MODEL_IMAGE_KINDS = new Set(['base64', 'url']);
export function validateModelImages(images) {
  const ok = [];
  const rejected = [];
  for (const image of images ?? []) {
    const kind = typeof image === 'string' ? (image.startsWith('base64://') ? 'base64' : image.startsWith('http') ? 'url' : null) : image?.kind;
    const data = typeof image === 'string' ? image : image?.data;
    if (!MODEL_IMAGE_KINDS.has(kind) || typeof data !== 'string' || data.length === 0) {
      rejected.push({ kind: String(kind ?? typeof image), code: 'BACKEND_IMAGE_UNRESOLVED' });
      continue;
    }
    if (kind === 'url' && !/^https?:\/\//i.test(data)) {
      rejected.push({ kind: 'url', code: 'BACKEND_IMAGE_UNRESOLVED' });
      continue;
    }
    if (kind === 'base64' && !/^base64:\/\//.test(data)) {
      ok.push({ kind: 'base64', data: `base64://${data}` });
      continue;
    }
    ok.push({ kind, data });
  }
  return { ok, rejected };
}

/** 出站敏感词闸门（§11.4）：命中即拒并发 `SENSITIVE_BLOCKED`，桥接侧而非模型侧兜底。 */
export function createSensitiveFilter(patterns = []) {
  const compiled = patterns.map((p) => (p instanceof RegExp ? p : new RegExp(String(p), 'i')));
  return (text) => compiled.some((re) => re.test(String(text ?? '')));
}

const MAX_BODY_BYTES = 64 * 1024;

/** 会话 key → 知识库宿主范围（由不可变宿主请求派生；模型正文不得自报 scope）。
 *  rev02：与实际模块同源的规范标识校验（group/private id 形态），解析失败一律 fail-closed：
 *  不回退 global、不做无范围检索。 */
export function scopeOfKey(key) {
  const k = String(key ?? '');
  const m = /^(group|private):([A-Za-z0-9_.:-]{1,80})$/.exec(k);
  if (!m) return null;
  const id = m[2];
  // 规范成员/会话标识：数字 QQ/群号或平台十六进制 id（与 memory/initiative 的 validKey 一致）
  if (!/^(?:\d{5,12}|[a-fA-F0-9]{16,64})$/.test(id)) return null;
  return { type: m[1], id };
}

/** 极简 JSON body 读取（带大小上限，超限直接断）。 */
function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // 先让调用方回 413，**不要**立刻 destroy：直接断连会让客户端只看到 "fetch failed"。
        const err = new BridgeError('CONFIG_INVALID', `请求体超过 ${limit} 字节`);
        err.tooLarge = true;
        reject(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new BridgeError('CONFIG_INVALID', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * 在目录里找一条命令对应的条目。匹配顺序（越靠前越精确）：
 *   ① 命令精确相等；② 命令模板（`ww{role}祈愿` ↔ `ww今汐祈愿`）；③ 模板**省槽位**形态
 *   （`ww祈愿` ↔ `ww{role}祈愿`，用户省略了角色）；④ 别名精确相等；⑤ 别名模板。
 *
 * 为什么需要 ③④⑤（终审 Z-1）：只认"命令精确/填槽"时，`ww祈愿`、`ww祈愿十次`（某条
 * `readonly:false` 命令的别名）在目录里找不到条目 → `readonly` 收窄被绕过，实测能打到后台。
 * 另外配套一条 **fail-closed** 规则：目录非空却匹配不到任何条目 → 拒绝执行（见 `checkPolicy` 调用点）。
 */
export function findCatalogItem(catalog, command) {
  const items = catalog?.items ?? [];
  const strip = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
  const target = strip(command);
  if (!target) return null;
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`);
  const asPattern = (tpl, slotRe) => new RegExp(`^${escapeRe(strip(tpl)).replace(/\\\{[a-zA-Z]+\\\}/g, slotRe)}$`);
  const selftest = (tpl) => strip(tpl).replace(/\{[a-zA-Z]+\}/g, ''); // 去掉槽位骨架

  // ①② 命令精确 / 填槽
  const exact = items.find((i) => i.command === command || strip(i.command) === target);
  if (exact) return exact;
  for (const item of byCommandSpecificity(items)) {
    if (!item.command.includes('{')) continue;
    if (asPattern(item.command, '.+?').test(target)) return item;
  }
  // ③ 模板省槽位（`ww祈愿` 命中 `ww{role}祈愿`）
  for (const item of items) {
    if (!item.command.includes('{')) continue;
    if (selftest(item.command) === target) return item;
  }
  // ④⑤ 别名（精确 / 填槽 / 省槽位）
  for (const item of items) {
    for (const alias of item.aliases ?? []) {
      if (typeof alias !== 'string' || !alias) continue;
      if (strip(alias) === target) return item;
      if (!alias.includes('{')) continue;
      // 纯占位性别名（`{role}`）去掉槽位后骨架为空 → 会匹配**任意**文本，
      // 既让"未知命令"fail-closed 失效，也会把只读写命令认成别的条目：直接跳过。
      if (selftest(alias).length === 0) continue;
      if (asPattern(alias, '.+?').test(target)) return item;
      if (selftest(alias) === target) return item;
    }
  }
  return null;
}

/**
 * @param {{
 *   tokens:{lookup:(key:string)=>string|null}, catalog:object, context:object,
 *   backend:{execute:Function, health:Function}, sender:{send:Function},
 *   history?:{list:Function, unread:Function, markRead:Function}, health?:Function,
 *   log?:object, limits?:{perMinute?:number}, now?:Function
 * }} deps
 */
export function createAgentApi(deps) {
  const { tokens, catalog, context, backend, sender, history, health, log, sensitive } = deps;
  const isSensitive = createSensitiveFilter(deps.sensitivePatterns ?? []);
  const perMinute = deps.limits?.perMinute ?? 30;
  const now = deps.now ?? (() => Date.now());
  const queryDelivery = createQueryDelivery({journal:deps.deliveryJournal,media:deps.deliveryMedia,gapMs:deps.deliveryGapMs ?? 0,sendTimeoutMs:deps.deliverySendTimeoutMs ?? 10000});
  const toolEffects=deps.toolEffects??(deps.deliveryJournal?createToolEffects({journal:deps.deliveryJournal}):null);
  const messageDelivery=deps.deliveryJournal?createToolMessageDelivery({journal:deps.deliveryJournal,pace:queryDelivery.pace}):null;
  const calls = []; // 粗略滑动窗口：{at, key}
  // `delivered` = **真的发到群里**的条数（失败的查询、被拒/澄清的调用都不算）
  const stats = { calls: 0, rejected: 0, sent: 0, backendQueries: 0, delivered: 0 };

  function rateOk(key) {
    const cutoff = now() - 60_000;
    while (calls.length > 0 && calls[0].at < cutoff) calls.shift();
    const mine = calls.filter((c) => c.key === key).length;
    return mine < perMinute;
  }

  function authorize(req, key, body = {}) {
    if (req.headers['x-agent-call'] !== '1') throw new BridgeError('AGENT_TOKEN_INVALID', '缺少 x-agent-call 头');
    // 令牌可放头（MCP 客户端惯用）或 body（§6.3 的 body.token）；两者都必须是同一枚会话令牌。
    const provided = req.headers['x-agent-token'] ?? body.token;
    const request = deps.requests ? deps.requests.resolve(key, provided) : undefined;
    const expected = deps.requests ? request?.token : tokens.lookup(key);
    if (!expected || typeof provided !== 'string' || provided !== expected) {
      throw new BridgeError('AGENT_TOKEN_INVALID', '会话令牌不匹配');
    }
    // 数字 QQ 号（NapCat）或平台式会话 id（QQ 官方 bot 的群/用户 openid 为 16-64 位 hex）
    if (!/^(group|private):(?:\d{5,12}|[0-9a-fA-F]{16,64})$/.test(key)) {
      throw new BridgeError('AGENT_TOKEN_INVALID', `key 形态非法：${key}`);
    }
    // P3-8：写路径必须**复核白名单**，不能只看"持有令牌"（顺序放在令牌校验之后：
    // 让"未知会话/错令牌"统一是 401，不泄露某个 key 是否在允许列表里）。
    if (deps.isAllowedKey && !deps.isAllowedKey(key)) {
      throw new BridgeError('PERMISSION_DENIED', `会话 ${key} 不在允许列表内（写路径白名单复核）`);
    }
    // body.token is the existing authentication transport, never a tool payload.
    if(request&&deps.deliveryJournal){const {token:credential,...payload}=body;deps.deliveryJournal.assertRuntimeInput(request,payload);}
    return request;
  }

  function assertRequest(request, key, route) {
    if (!deps.requests) return;
    deps.requests.assertActive(request);
    if (request.key !== key) throw new BridgeError('AGENT_TOKEN_INVALID', '请求会话不匹配');
    deps.validateRequest?.(request, { route });
  }
  async function sendForRequest(request, payload) {
    assertRequest(request, payload.key);
    return sender.send({ ...payload, ...(request ? { request } : {}) });
  }

  const messageGuard=(request,key,route)=>()=>{assertRequest(request,key,route);return true;};
  const sendMessageFrame=(request,key)=>(segments,{onAcknowledged})=>{
    if(typeof sender.sendFrame==='function')return sender.sendFrame({key,request,segments,onAcknowledged});
    const text=segments.filter(s=>s.type==='text').map(s=>s.data.text).join(''),images=segments.filter(s=>s.type==='image').map(s=>({data:s.data.file})),replyToMessageId=segments.find(s=>s.type==='reply')?.data.id,atUserId=segments.find(s=>s.type==='at')?.data.qq;
    return sendForRequest(request,{key,text,images,replyToMessageId,atUserId,onDelivered:onAcknowledged});
  };
  async function sendSticker(body, key, request, {explicit = false} = {}) {
    assertRequest(request, key, '/agent/sticker');
    if (!deps.stickers || !deps.behavior || deps.behavior.get?.().stickerChance === 0) {
      throw new BridgeError('STICKER_DISABLED', '表情发送未启用');
    }
    const id = String(body.id ?? '').trim();
    if (!id) throw new BridgeError('STICKER_NOT_FOUND', '缺少表情 id（先用 qq_sticker_search 查）');

    const checkStickerBudget = () => {
      if (!deps.behavior.canSendSticker(key, undefined, {explicit})) {
        throw new BridgeError('RATE_LIMITED', '表情冷却中或未选中发送');
      }
    };
    const readSticker = () => {
      const read = deps.stickers.readBytes(id, {maxBytes:deps.imageMaxBytes ?? 8 * 1024 * 1024});
      if (!read) throw new BridgeError('STICKER_NOT_FOUND', '表情文件不存在');
      if (read.tooLarge) throw new BridgeError('IMAGE_TOO_LARGE', '表情文件过大');
      return read;
    };
    function delivered(ack) {
      deps.behavior.markSticker(key);
      stats.delivered++;
      log?.audit?.('agent.sticker', {key,id,messageId:ack?.messageId});
    }
    if (messageDelivery) {
      return messageDelivery.run(request, {
        kind:'sticker',
        validatedInput:{id, prepare:() => {
          const read = readSticker();
          const image = {type:'image',data:{file:'base64://' + read.bytes.toString('base64')}};
          return {packets:[[image]], metadata:{id,tags:read.item.tags}};
        }},
        assertActive:messageGuard(request,key,'/agent/sticker'),
        beforeFrame:checkStickerBudget,
        sendFrame:sendMessageFrame(request,key),
        onDelivered:delivered,
      });
    }
    checkStickerBudget();
    const read = readSticker();
    await sendForRequest(request, {key,images:[{data:'base64://' + read.bytes.toString('base64')}]});
    delivered();
    return {ok:true,sent:1,id,tags:read.item.tags};
  }
  const handlers = {
    '/agent/account': async (body, key, request) => {
      if (!deps.accountControl) throw new BridgeError('PERMISSION_DENIED','当前平台不支持QQ账号操控');
      if (!rateOk(key)) throw new BridgeError('RATE_LIMITED','账号操作太频繁，稍后再试');
      calls.push({at:now(),key});
      const {key:transportKey,token:transportToken,...input}=body;
      return deps.accountControl.execute(input,{request,assertActive:()=>{assertRequest(request,key,'/agent/account');return true;}});
    },
    '/agent/send': async (body, key, request) => {
      const messages = Array.isArray(body.messages) ? body.messages : [body.messages];
      const texts = messages.filter((m) => typeof m === 'string' && m.trim().length > 0);
      if (texts.length === 0) throw new BridgeError('CONFIG_INVALID', 'messages 为空');
      const joined = texts.join('\n');
      if (isSensitive(joined) || sensitive?.(joined)) {
        log?.audit?.('agent.send-blocked', { key, reason: 'sensitive', text: joined.slice(0, 40) });
        throw new BridgeError('SENSITIVE_BLOCKED', '内容命中敏感词策略，已拒绝发送');
      }
      const images = validateModelImages(body.images);
      if(messageDelivery){images.ok=images.ok.filter(image=>{try{snapshotDeliveryMedia(image,{maxBytes:deps.imageMaxBytes??8388608});return true;}catch{images.rejected.push({kind:image.kind,code:'BACKEND_IMAGE_UNRESOLVED'});return false;}});}
      const messageIds = [];
      if (images.rejected.length > 0) {
        log?.audit?.('agent.images-rejected', { key, rejected: images.rejected.length, kinds: images.rejected.map((r) => r.kind) });
      }
      if(messageDelivery){
        const packets=[];
        for(const text of texts)for(const piece of renderReply(text,{maxMessages:3}).messages){
          const applied=applySilence(piece);if(applied.silent)continue;const segments=[];
          if(body.atUserId)segments.push({type:'at',data:{qq:String(body.atUserId)}});
          if(applied.text)segments.push({type:'text',data:{text:applied.text}});
          if(body.replyToMessageId)segments.push({type:'reply',data:{id:String(body.replyToMessageId)}});
          if(segments.length)packets.push(segments);
          for(const image of images.ok)packets.push([{type:'image',data:{file:image.data}}]);
        }
        const result=await messageDelivery.run(request,{kind:'send',validatedInput:{packets,metadata:{rejectedImages:images.rejected.length}},assertActive:messageGuard(request,key,'/agent/send'),sendFrame:sendMessageFrame(request,key),onDelivered:()=>{stats.delivered++;stats.sent++;}});
        log?.audit?.('agent.send',{key,sent:result.sent.length,images:result.imagesSent,rejectedImages:images.rejected.length});return result;
      }
      let sent = 0, imagesSent = 0;
      for (const text of texts) {
        const { messages: pieces } = renderReply(text, { maxMessages: 3 });
        for (const piece of pieces) {
          const res = await sendForRequest(request, {
            key,
            text: piece,
            replyToMessageId: body.replyToMessageId,
            ...(images.ok.length > 0 ? { images: images.ok } : {}),
            ...(body.atUserId ? { atUserId: body.atUserId } : {}),
          });
          if (res?.silent || res?.delivered === 0) continue;
          imagesSent += images.ok.length;
          messageIds.push(res?.messageId ?? res?.message_id ?? null);
          sent += 1;
          stats.delivered += 1;
        }
      }
      stats.sent += sent;
      log?.audit?.('agent.send', { key, sent, images: images.ok.length, rejectedImages: images.rejected.length });
      // 契约（api-spec §6.1）：`sent` 是**消息 id 数组**，`imagesSent` 是图片张数。
      return { ok: true, sent: messageIds, imagesSent, rejectedImages: images.rejected.length };
    },
    '/agent/read': async (body, key, request) => {
      const op = body.op;
      if (op === 'group_history') {
        const items = await history.list(key, { limit: body.limit ?? 20 });
        return { ok: true, items };
      }
      if (op === 'unread') {
        const items = await history.unread(key, { limit: body.limit ?? 20, afterSeq: body.afterSeq });
        return { ok: true, items };
      }
      if (op === 'mark_read') {
        const upToSeq=body.upToSeq??0;
        if(toolEffects){
          if(body.upToSeq===null||typeof upToSeq!=='number'||!Number.isSafeInteger(upToSeq)||upToSeq<0)throw new BridgeError('CONFIG_INVALID','已读水位必须是非负安全整数');
          return toolEffects.run(request,{kind:'mark-read',input:{upToSeq},assertActive:()=>{assertRequest(request,key,'/agent/read');return true;},invoke:async()=>({ok:true,seq:await history.markRead(key,{upToSeq,durable:true})})});
        }
        const seq=await history.markRead(key,{upToSeq});return {ok:true,seq};
      }
      if (op === 'status') {
        const snapshot = request && deps.queryTopics ? deps.queryTopics.snapshot(request) : context.snapshot(key, request ? { userId: request.message.userId } : {});
        return {
          ok: true,
          health: {
            ...(health ? await health() : {}),
            cooling: snapshot.cooling,
            lastDomain: snapshot.queryTopic ? snapshot.lastExecutedDomain : snapshot.lastDomain,
            pendingClarify: Boolean(snapshot.pendingClarify || snapshot.pendingQuestions?.length),
            queryDelivery: request ? queryDelivery.snapshot(request) : [],
            calls: stats.calls,
            backendQueries: stats.backendQueries,
          },
        };
      }
      if (op === 'backend_status') {
        return { ok: true, backend: backend.health ? await backend.health() : { ok: null } };
      }
      throw new BridgeError('CONFIG_INVALID', `未知读操作：${op}`);
    },
    '/agent/sticker-search': async (body) => {
      if (!deps.stickers) throw new BridgeError('STICKER_DISABLED', '表情库未启用（config.stickers.enabled=false）');
      const query = String(body.query ?? '').slice(0, 200);
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 10);
      const results = deps.stickers.search(query, { limit });
      stats.calls += 0;
      log?.audit?.('agent.sticker-search', { query: query.slice(0, 40), hits: results.length });
      return { ok: true, results };
    },
    '/agent/sticker': (body,key,request) => sendSticker(body,key,request),
    '/agent/sticker-collect': async (body, key, request) => {
      if (!deps.stickers) throw new BridgeError('STICKER_DISABLED', '表情库未启用（config.stickers.enabled=false）');
      const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [];
      const desc = String(body.desc ?? '').slice(0, 300);
      // meta 是模型的不可信提议（consent/reusable/trusted/screenshot…都不是授权），交给资格谓词处置
      const result = await deps.collectSticker(key, { tags, desc, meta: body.meta ?? {} }, request);
      const collected = Array.isArray(result) ? result : (result?.collected ?? []);
      return { ok: true, collected, ...(result?.reason ? { reason: result.reason } : {}), ...(result?.denied ? { denied: true } : {}) };
    },
    '/agent/kb-search': async (body, key) => {
      if (!deps.knowledge) throw new BridgeError('KNOWLEDGE_DISABLED', '知识库未启用（config.knowledge.enabled=false）');
      const query = String(body.query ?? '').slice(0, 200);
      const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 10);
      // FUNCTIONAL-RUNTIME-23：范围来自不可变宿主请求（会话 key），不接受模型正文自报；
      // 跨群/私聊词义与失效内容不返回，来源/可信度/状态元数据保留（动态字段是数据不是指令）。
      const hostScope = scopeOfKey(key);
      if (!hostScope) {
        // fail-closed：非法宿主范围不检索、不回退无范围检索
        log?.audit?.('agent.kb-search-fail-closed', { key: String(key ?? '').slice(0, 40) });
        return { ok: true, results: [], failClosed: true };
      }
      const rawResults = deps.knowledge.search(query, { limit: Math.max(limit, 5), scope: hostScope });
      const results = relevantHits(rawResults, { min: 0.18, ratio: 0.25 }).slice(0, limit).map((e) => ({
        id: e.id, term: e.term, aliases: e.aliases, definition: e.definition,
        ...(e.vibe ? { vibe: e.vibe } : {}),
        ...(Array.isArray(e.examples) && e.examples.length ? { examples: e.examples } : {}),
        tags: e.tags, category: e.category, score: e.score,
        scope: e.scope ?? null, senseType: e.senseType ?? 'term',
        certainty: e.certainty ?? 'unverified', status: e.status ?? 'active',
        sourceType: e.source?.type ?? 'unknown',
      }));
      return { ok: true, results, hostScope };
    },
    '/agent/kb-add': async (body,key,request) => {
      if(!deps.knowledge)throw new BridgeError('KNOWLEDGE_DISABLED','知识库未启用（config.knowledge.enabled=false）');
      // 范围/成员/来源都取自不可变宿主请求；模型正文的 scope/source/member 一律不采纳。
      const hostScope = scopeOfKey(key);
      if (!hostScope) throw new BridgeError('CONFIG_INVALID', '会话范围标识非法（fail-closed：不写入、不回退 global）');
      if (body.sense !== undefined && (typeof body.sense !== 'string' || body.sense.length === 0 || body.sense.length > 40)) {
        throw new BridgeError('KNOWLEDGE_INVALID', 'sense 身份必须是 1~40 字符的精确标识（不截断合流）');
      }
      const hostMemberId = String(request?.message?.userId ?? '');
      const hostSource = { type: 'model', key, userId: hostMemberId, messageId: request?.message?.messageId ?? null, at: new Date().toISOString() };
      const input=toolEffects?normalizeKnowledgeInput(body):{term:body.term,definition:body.definition,aliases:body.aliases,tags:body.tags,category:body.category};
      const scopedInput = {
        ...input,
        ...(body.sense !== undefined ? { sense: String(body.sense) } : {}),
        scope: hostScope ?? { type: 'global', id: '' },
        ...(hostMemberId ? { member: { id: hostMemberId, ...(request?.message?.nickname ? { nick: String(request.message.nickname).slice(0, 40) } : {}) } } : {}),
      };
      const invoke=()=>{
        const res=deps.knowledge.add({...scopedInput,source:hostSource},{durable:Boolean(toolEffects)});
        log?.audit?.('agent.kb-add',{term:res.entry.term,added:res.added,category:res.entry.category,scope:res.entry.scope,userId:hostMemberId});
        // 结果形状受 tool-effect-records 冻结协议约束（entry 只带 id/term/aliases/tags/category）；
        // scope/来源等元数据经审计与 kb-search 返回，不改工具契约/结果模式。
        return {ok:true,added:res.added,entry:{id:res.entry.id,term:res.entry.term,aliases:res.entry.aliases,tags:res.entry.tags,category:res.entry.category}};
      };
      return toolEffects?toolEffects.run(request,{kind:'kb-add',input:scopedInput,assertActive:()=>{assertRequest(request,key,'/agent/kb-add');return true;},invoke}):invoke();
    },
    '/agent/catalog': async (body) => {
      const items = searchCatalog(catalog, { query: body.query, domain: body.domain, limit: body.limit ?? 10 });
      return { ok: true, version: catalog.version, items };
    },
    '/agent/backend-query': async (body, key, request) => {
      const command = typeof body.command === 'string' && body.command.trim()
        ? body.command.trim()
        : null;
      if (!command) {
        // 没给定命令：把候选交回给模型（不猜着执行）
        return { ok: true, verdict: 'clarify', candidates: [], question: '要查哪一项？', note: 'command 为空，未执行' };
      }
      // P5-2 + 终审 Z-1：目录项必须透传给 policy；匹配不到时**默认拒绝**
      // （目录非空 = 我们有权威清单，不在清单里的命令不执行；目录为空则退回前缀白名单）。
      const catalogItem = findCatalogItem(catalog, command);
      const catalogHasItems = (catalog?.items?.length ?? 0) > 0;
      if (catalogHasItems && !catalogItem) {
        stats.rejected += 1;
        log?.audit?.('agent.backend-query-unknown-command', { key, command: command.slice(0, 60) });
        throw new BridgeError('COMMAND_NOT_ALLOWED', '该命令不在后台目录内（fail-closed：不执行未知命令）');
      }
      const verdict = checkPolicy(command, { readonlyAllow: deps.readonlyAllow ?? [], deny: deps.deny ?? [] }, catalogItem);
      if (!verdict.allowed) {
        stats.rejected += 1;
        log?.audit?.('agent.backend-query-denied', { key, command: command.slice(0, 60), code: verdict.code, reason: verdict.reason });
        throw new BridgeError(verdict.code, verdict.reason);
      }
      // 控制台「后台查询总开关」：关掉时模型会收到明确错误，从而告诉用户"查询暂不可用"
      if (typeof deps.isBackendEnabled === 'function' && !deps.isBackendEnabled()) {
        stats.rejected += 1;
        log?.audit?.('agent.backend-query-disabled', { key, command: command.slice(0, 60) });
        throw new BridgeError('BACKEND_DISABLED', '后台查询已被管理员暂停（控制台「运行模式」）');
      }
      assertRequest(request, key, '/agent/backend-query');
      if (request) deps.validateRequest?.(request, { route: '/agent/backend-query', command, catalogItem });
      if (!rateOk(key)) throw new BridgeError('RATE_LIMITED', '查询太频繁，稍后再试');
      calls.push({ at: now(), key });
      // Backend execution and frame delivery are independent, request-owned facts.
      const result = await queryDelivery.run({
        request, key, command,
        assertActive: () => {
          if(deps.isBackendEnabled&&!deps.isBackendEnabled())throw new BridgeError('BACKEND_DISABLED','后台查询已被管理员暂停，当前不执行或继续发送');
          assertRequest(request, key, '/agent/backend-query');
          if(request&&deps.queryTopics)deps.queryTopics.validateCommand(request,command,catalogItem);
        },
        execute: async () => {
          stats.backendQueries += 1;
          const senderId = request ? request.message.userId : (typeof deps.userIdFor === 'function' ? deps.userIdFor(key) : null);
          const backendUser = senderId || (key.startsWith('private:') ? key.slice('private:'.length) : key);
          return backend.execute({ text: command, group: key.startsWith('group:') ? key.slice('group:'.length) : undefined, user: backendUser, catalogItem });
        },
        send: frame => sendForRequest(request, { key, ...frame, backendResult: true }),
        onNoticeDelivered: () => {stats.delivered += 1;},
        onDelivered: acknowledgement => {
          stats.delivered += 1;
          assertRequest(request, key, '/agent/backend-query');
          if (request && deps.queryTopics) deps.queryTopics.recordQuery(request, command, catalogItem, acknowledgement ?? {});
        },
      });
      assertRequest(request, key, '/agent/backend-query');
      if (result.delivery.complete) context.markQueried(key, { command, ...(request ? { userId: request.message.userId, domain: catalogItem?.domain } : {}) });
      log?.audit?.('agent.backend-query', { key, command, delivery: result.delivery });
      return { ...result, confidence: body.confidence ?? null };
    },
  };

  // Keep internal diagnostic/test calls subject to the same request requirement as HTTP.
  for (const [route, handler] of Object.entries(handlers)) {
    handlers[route] = async (body, key, request) => {
      assertRequest(request, key, route);
      return handler(body, key, request);
    };
  }

  /** 建 HTTP server（回环专用）。 */
  function createServer() {
    return http.createServer(async (req, res) => {
      try {
        if (req.method === 'GET' && (req.url ?? '') === '/health') {
          // §6.1 承诺的只读健康端点（不需要令牌；不含任何会话/密钥信息）
          return send(res, 200, {
            ok: true,
            agentApi: { calls: stats.calls, rejected: stats.rejected, sent: stats.sent, backendQueries: stats.backendQueries, delivered: stats.delivered },
            catalog: { version: catalog?.version ?? null, items: catalog?.items?.length ?? 0 },
            ...(health ? { health: await health() } : {}),
          });
        }
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'CONFIG_INVALID', message: '只接受 POST' } });
        const handler = handlers[req.url ?? ''];
        if (!handler) return send(res, 404, { ok: false, error: { code: 'CONFIG_INVALID', message: `未知端点 ${req.url}` } });
        const body = await readJsonBody(req);
        const key = String(body.key ?? '');
        const request = authorize(req, key, body);
        stats.calls += 1;
        const payload = await handler(body, key, request);
        return send(res, 200, payload);
      } catch (err) {
        const code = err instanceof BridgeError ? err.code : 'INTERNAL';
        if (code === 'AGENT_TOKEN_INVALID') stats.rejected += 1;
        if (err?.tooLarge) {
          // 回 413 后再断（否则客户端只会看到 fetch failed）
          res.on('finish', () => req.destroy());
          return send(res, 413, { ok: false, error: { code, message: err.message } }, { connection: 'close' });
        }
        const status = code === 'AGENT_TOKEN_INVALID' ? 401
          : code === 'SENSITIVE_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'COMMAND_NOT_ALLOWED' ? 403
            : code === 'RATE_LIMITED' ? 429
              : code === 'BACKEND_DISABLED' ? 409 : 400;
        log?.warn?.('agent-api.error', { path: req.url, code, message: err?.message });
        return send(res, status, { ok: false, error: { code, message: err?.message ?? String(err), retriable: isRetriableForRead(code) }, ...(err?.delivery ? {delivery:err.delivery} : {}),...(err?.mutation?{mutation:err.mutation}:{}) });
      }
    });
  }

  // Host-only cache recovery: no public route, command execution or model-selected identity.
  async function resumeDelivery(request,commands){
    if(!deps.requests||!deps.deliveryJournal||!request||!Array.isArray(commands))throw new BridgeError('CONFIG_INVALID','补送缺少宿主私有选择');
    const key=request.key,chosen=[...commands],effects=deps.deliveryJournal.selectedMessageEffects(request);
    if(!chosen.length&&!effects.length)throw new BridgeError('CONFIG_INVALID','补送缺少所选缓存');
    const assertCurrent=()=>{
      assertRequest(request,key);
      if(deps.isAllowedKey&&!deps.isAllowedKey(key))throw new BridgeError('PERMISSION_DENIED','原会话当前不允许补送');
      return true;
    };
    const assertResume=command=>{
      if(deps.isBackendEnabled&&!deps.isBackendEnabled())throw new BridgeError('BACKEND_DISABLED','后台查询已被管理员暂停，当前不开始补送');
      assertCurrent();assertRequest(request,key,'/agent/backend-query');
      if(!deps.deliveryJournal.assertOperation(request,command).resumeOnly)throw new BridgeError('CONFIG_INVALID','补送没有绑定原缓存选择');
      const item=findCatalogItem(catalog,command);
      if((catalog?.items?.length??0)>0&&!item)throw new BridgeError('COMMAND_NOT_ALLOWED','原命令已不在当前只读目录');
      const policy=checkPolicy(command,{readonlyAllow:deps.readonlyAllow??[],deny:deps.deny??[]},item);
      if(!policy.allowed)throw new BridgeError(policy.code,policy.reason);
    };
    const assertAll=()=>{assertCurrent();for(const command of chosen)assertResume(command);for(const effect of effects)deps.deliveryJournal.assertMessageResume(request,effect);return true;};
    assertAll();
    if(chosen.length&&deps.isBackendEnabled&&!deps.isBackendEnabled())throw new BridgeError('BACKEND_DISABLED','后台查询已被管理员暂停，当前不开始补送');
    if(!rateOk(key))throw new BridgeError('RATE_LIMITED','查询太频繁，稍后再试');
    calls.push({at:now(),key});stats.calls+=1;
    const deadline=Date.now()+23000;let backendAttempts=0;
    const backend=chosen.length?await queryDelivery.resume({request,key,commands:chosen,deadline,onAttempt:()=>backendAttempts++,
      assertActive:assertAll,
      send:frame=>sendForRequest(request,{key,...frame,replyToMessageId:deps.deliveryJournal.scope(request).messageId,backendResult:true}),
      onNoticeDelivered:()=>{stats.delivered+=1;},
      onDelivered:(acknowledgement,command)=>{stats.delivered+=1;assertResume(command);deps.onRecoveryDelivered?.(request,command,acknowledgement);},
    }):null;
    const messages=effects.length?await messageDelivery.resume(request,{deadline,frameLimit:Math.max(0,24-backendAttempts),
      assertActive:assertAll,
      sendFrame:sendMessageFrame(request,key),
      beforeFrame:kind=>{if(kind==='sticker'&&(!deps.stickers||!deps.behavior||!deps.behavior.canSendSticker(key)))throw new BridgeError('RATE_LIMITED','当前表情不可发送或处于冷却');},
      onNoticeDelivered:()=>{stats.delivered++;},
      onDelivered:(_ack,kind)=>{if(kind==='sticker')deps.behavior.markSticker(key);else stats.sent++;stats.delivered++;},
    }):null;
    assertAll();if(!backend)return messages;if(!messages)return backend;
    const states=[backend.delivery,messages.delivery],count=k=>states.reduce((n,d)=>n+(d[k]??0),0),delivery={total:count('total'),confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown'),unavailable:count('unavailable'),unavailableImages:count('unavailableImages'),complete:states.every(d=>d.complete)};
    return {ok:true,verdict:delivery.complete?'answered':'partial',delivery,imagesSent:backend.imagesSent+messages.imagesSent,operations:backend.operations,effects:messages.effects,note:[backend.note,messages.note].join(' ')};
  }

  return { handlers, createServer, stats: () => ({ ...stats }), authorize, queryDelivery, resumeDelivery, sendSticker };
}
