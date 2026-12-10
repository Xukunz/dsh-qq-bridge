// DSH 一元 RPC 客户端（api-spec §4.2）。
//
// 信封：POST /api/<namespace>/<method>
//   {"type":"client-request","rpcId":"…","method":"<ns>/<method>","payload":{"args":<ARGS>}}
// 返回：{"type":"server-response","rpcId":"…","result":{"ok":true,"value":…}|{"ok":false,"error":{code,message}}}
//
// 关键细节（都在安装包里对账过）：
//   · `args` 的键是**宿主参数名**：session/list 用 `_request`，多数用 `request`，少数平铺
//   · `session/prompt` 必须带 `requestId`（缺失即被拒），这里自动补
//   · Host 头必须与 authority 一致，Content-Type 必须恰为 application/json
//   · 业务错误走 HTTP 200 + result.ok=false（不能当网络错误处理）
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../errors.js';
import {singleAttemptRpcHttp} from './rpc-http.js';

/** 方法 → args 包装方式。'flat' = 平铺；'none' = 无参数。 */
export const METHOD_ARG_WRAPPERS = Object.freeze({
  'session/list': '_request',
  'session/create': 'request',
  'session/prompt': 'request',
  'session/cancel': 'request',
  'session/selectModel': 'request',
  'session/rename': 'request',
  'session/fork': 'request',
  'session/updateQueue': 'request',
  'session/page': 'request',
  'session/search': 'request',
  'session/follow': 'request',
  'session/projections': 'request',
  'workspace/create': 'request',
  'workspace/rename': 'request',
  'workspace/delete': 'request',
  'workspace/archiveSession': 'request',
  'workspace/insertBefore': 'request',
  'workspace/insertSessionBefore': 'request',
  'agentPresets/list': 'none',
  'agentPresets/select': 'flat',
  'session/modelCatalog': 'none',
  'settings/describe': 'none',
  '$events/result': 'flat',
});

export function wrapArgs(method, payload, opts = {}) {
  const endpoint = method.replace(/\./g, '/');
  let body = payload ?? {};
  if (endpoint === 'session/prompt' && typeof body.requestId !== 'string') {
    body = { ...body, requestId: (opts.uuid ?? randomUUID)() };
  }
  const wrapper = METHOD_ARG_WRAPPERS[endpoint];
  if (wrapper === 'none') return { args: {} };
  if (wrapper === 'flat' || wrapper === undefined) return { args: body };
  return { args: { [wrapper]: body } };
}

/**
 * @param {{baseUrl:string, auth:{authenticate:Function,onUnauthorized:Function,invalidate:Function},
 *          log?:object, timeoutMs?:number, fetchImpl?:Function, uuid?:Function}} opts
 */
export function createDshRpc(opts) {
  const { baseUrl, auth, log, timeoutMs = 15000, fetchImpl = singleAttemptRpcHttp, uuid = randomUUID } = opts;
  const authority = new URL(baseUrl).host;
  const base = String(baseUrl).replace(/\/+$/, '');

  const preAdmissionRefusals=new Set(['gateway/bad-request','gateway/arguments-invalid','session/invalid-time-zone','session/not-found']);
  const connectionCodes=new Set(['ECONNREFUSED','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','UND_ERR_CONNECT_TIMEOUT']);
  function connectionNotEstablished(error,seen=new Set(),depth=0){
    if(!error||typeof error!=='object'||depth>8||seen.has(error))return false;
    seen.add(error);
    try {
      const code=typeof error.code==='string'?error.code:null;
      if(code&&!connectionCodes.has(code))return false;
      const children=[];
      if(error.cause!==undefined)children.push(error.cause);
      if(error.errors!==undefined){if(!Array.isArray(error.errors)||!error.errors.length)return false;children.push(...error.errors);}
      return children.length?children.every(child=>connectionNotEstablished(child,seen,depth+1)):Boolean(code);
    } catch {return false;}
  }
  async function post(endpoint, message, { signal, timeout, beforeDispatch } = {},prepared={}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout ?? timeoutMs);
    const onAbort=()=>controller.abort();
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted)onAbort();
    const checkAbort=()=>{if(controller.signal.aborted)throw new DOMException('RPC aborted','AbortError');};
    let submission='not-sent',phase='prepare';
    try {
      checkAbort();
      let encoded,dispatchMeta;
      try {encoded=prepared.encoded??(prepared.encoded=JSON.stringify(message));if(beforeDispatch!==undefined){if(!prepared.dispatchMeta){const wire=JSON.parse(encoded);prepared.dispatchMeta=Object.freeze({endpoint,rpcId:wire.rpcId,requestId:endpoint==='session/prompt'?wire.payload.args.request.requestId:null,sessionId:endpoint==='session/prompt'?wire.payload.args.request.sessionId:null});}dispatchMeta=prepared.dispatchMeta;}}catch{throw new BridgeError('DSH_PROTOCOL_MISMATCH',`DSH RPC ${endpoint} 参数无法序列化`,{endpoint});}
      const cookie = await auth.authenticate();
      checkAbort();
      if(beforeDispatch!==undefined){
        if(typeof beforeDispatch!=='function')throw new BridgeError('CONFIG_INVALID','RPC提交检查必须是同步函数',{endpoint});
        let result;
        try {result=beforeDispatch(dispatchMeta);}
        catch(error){if(error instanceof BridgeError)throw error;throw new BridgeError('CONFIG_INVALID','RPC提交检查失败，未发送',{endpoint});}
        if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new BridgeError('CONFIG_INVALID','RPC提交检查必须同步完成，未发送',{endpoint});}
      }
      checkAbort();
      phase='fetch';submission='unknown';
      const res = await fetchImpl(`${base}/api/${endpoint}`, {
        method: 'POST',redirect:'error',
        headers: { 'content-type': 'application/json', cookie, Host: authority },
        body: encoded, signal: controller.signal,
      });
      phase='response';
      if (res.status === 401) {submission='rejected';await res.body?.cancel?.();return { unauthorized: true, status: 401, submission };}
      if (res.status === 403) {
        submission='rejected';await res.body?.cancel?.();
        throw new BridgeError('DSH_UNREACHABLE', `DSH RPC ${endpoint} 被信任围栏拒绝（403）：Host/Origin 不匹配`, { endpoint });
      }
      if (res.status === 415) {
        submission='rejected';await res.body?.cancel?.();
        throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH RPC ${endpoint} 要求 Content-Type: application/json（415）`, { endpoint });
      }
      if([301,302,303,307,308].includes(res.status)){await res.body?.cancel?.();throw new BridgeError('DSH_UNREACHABLE',`DSH RPC ${endpoint} 不跟随重定向，接受结果未确认`,{endpoint,status:res.status});}
      if (!res.ok) {
        const text = await res.text().catch(() => '');checkAbort();
        throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH RPC ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`, { endpoint, status: res.status });
      }
      let body;
      try {body = await res.json();}
      catch (err) {checkAbort();if(err?.name==='AbortError')throw err;throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH RPC ${endpoint} 返回非 JSON`, { endpoint });}
      checkAbort();
      if (!body || body.type !== 'server-response' || body.rpcId !== message.rpcId || !body.result || typeof body.result.ok!=='boolean') {
        throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH RPC ${endpoint} 返回信封不符（期望 server-response/rpcId/result）`, {endpoint,got:body?.type ?? null});
      }
      if(body.result.ok&&endpoint==='session/prompt'&&body.result.value?.accepted!==true)throw new BridgeError('DSH_PROTOCOL_MISMATCH','DSH prompt缺少明确接受确认',{endpoint});
      submission=body.result.ok?'accepted':preAdmissionRefusals.has(body.result.error?.code)?'rejected':'unknown';
      return {body,submission};
    } catch (err) {
      if(phase==='fetch'&&connectionNotEstablished(err))submission='not-sent';
      if (err instanceof BridgeError){err.detail={...err.detail,endpoint,submission};throw err;}
      const detail = err?.name === 'AbortError' ? `timeout after ${timeout ?? timeoutMs}ms` : String(err?.message ?? err);
      throw new BridgeError('DSH_UNREACHABLE', `DSH RPC ${endpoint} 连接失败：${detail}`, { endpoint,submission });
    } finally {
      clearTimeout(timer);signal?.removeEventListener('abort',onAbort);
    }
  }

  /**
   * 调用一元 RPC。
   * @returns {Promise<{ok:true, value:unknown, rpcId:string}|{ok:false, code:string, message:string, rpcId:string}>}
   *          业务错误不抛异常（由上层决定语义，如 preset 缺失 → SESSION_PRESET_MISSING）
   */
  async function call(method, payload, callOpts = {}) {
    const endpoint = method.replace(/\./g, '/');
    const message = {
      type: 'client-request',
      rpcId: uuid(),
      method: endpoint,
      payload: wrapArgs(method, payload, { uuid }),
    };
    let attempt = 0;
    const prepared={};
    for (;;) {
      const result = await post(endpoint, message, callOpts,prepared);
      if (result.unauthorized) {
        if (attempt >= 1) {
          throw new BridgeError('DSH_UNREACHABLE', `DSH RPC ${endpoint} 鉴权失败（401，已切换策略重试一次）`, { endpoint,submission:'rejected' });
        }
        attempt += 1;
        auth.onUnauthorized();
        log?.warn?.('dsh.rpc.retry-after-401', { endpoint, strategy: auth.strategy });
        continue;
      }
      const { result: envelope } = result.body;
      if (envelope.ok) return { ok: true, value: envelope.value, rpcId: message.rpcId,submission:result.submission };
      return {
        ok: false,
        code: envelope.error?.code ?? 'unknown',
        message: envelope.error?.message ?? 'unknown error',
        rpcId: message.rpcId,submission:result.submission,
      };
    }
  }

  /** 业务错误即抛异常的版本（用于必须成功的调用）。 */
  async function callOrThrow(method, payload, callOpts = {}) {
    const res = await call(method, payload, callOpts);
    if (!res.ok) {
      throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH ${method} 失败：${res.code}: ${res.message}`, { code: res.code,submission:res.submission });
    }
    return res.value;
  }

  return { call, callOrThrow, authority, baseUrl: base };
}
