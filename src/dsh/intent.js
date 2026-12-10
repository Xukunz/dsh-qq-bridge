// 独立qq-intent会话的传输；从不把判别提示加入离线重放队列。
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../errors.js';
import { resolveImageBytes } from './attachments.js';
export function createDshIntentJudge({ sessions, stream, log, timeoutMs = 15000, maxRounds = 20, resolveImages, onUsage } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new BridgeError('CONFIG_INVALID', '判别等待和会话轮数必须是正整数');
  const controllers = new Set();
  const tasks = new Set();
  const cleanSessions = new Set();
  const quarantined = new Set();
  const rounds = new Map();
  const counters = { attempted: 0, transportCompleted: 0, failed: 0, unknownUsage: 0 };
  let closed = false;
  const resolveRefs = resolveImages ?? (async refs => {
    // 下载失败（引用的旧图链接过期等）的图跳过：模型会按看不清处理，而不是整条消息判别失败、不回复。
    const images = [];
    for (const ref of refs) {
      try { images.push(await resolveImageBytes(ref, { fsImpl: fs })); }
      catch (error) { log?.audit?.('intent.image-unavailable', { code: error?.code ?? 'IMAGE_UNRESOLVED' }); }
    }
    return images;
  });
  async function retire(key) {
    quarantined.add(key);
    cleanSessions.delete(key);
    const report = await sessions.retire(key, { reason: 'intent-isolation', requireRemoteCleanup: true });
    if (report.cleanupPending || report.tolerations?.length > 0 || (report.retired !== true && report.reason !== 'no-session')) throw new BridgeError('DSH_UNREACHABLE', '旧判别会话尚未完成清理');
    quarantined.delete(key);
    rounds.delete(key);
  }
  async function run({ key, prompt, message }, controller) {
    counters.attempted += 1;
    let sessionId = null;
    let cleanupAttempted = false;
    let turn = null;
    const startedAt = Date.now();
    try {
      const existing = sessions.snapshot?.().sessions?.[key];
      if (quarantined.has(key) || (existing && !cleanSessions.has(key)) || (rounds.get(key) ?? 0) >= maxRounds) {
        cleanupAttempted = true;
        await retire(key);
        cleanupAttempted = false;
      }
      if (controller.signal.aborted) throw new BridgeError('DSH_UNREACHABLE', '意图判别已停止');
      sessionId = await sessions.ensure(key);
      const images = await resolveRefs(message?.images ?? []);
      if (controller.signal.aborted) throw new BridgeError('DSH_UNREACHABLE', '意图判别已停止');
      const pending = stream.awaitTurn(sessionId, { timeoutMs, signal: controller.signal });
      const delivered = await sessions.deliver(key, prompt, { requeueOnFailure: false, requestId: randomUUID(), images, signal:controller.signal });
      if (!delivered.ok) throw new BridgeError(delivered.code ?? 'DSH_PROTOCOL_MISMATCH', '意图判别投递未确认');
      if (delivered.sessionId && delivered.sessionId !== sessionId) throw new BridgeError('DSH_PROTOCOL_MISMATCH', '判别会话在投递期间变化');
      turn = await pending;
      if (turn.aborted || turn.timedOut) throw new BridgeError('DSH_UNREACHABLE', '意图判别未按时完成');
      // 回合以错误结束（额度耗尽、供应商故障）时文本为空：必须如实上报，不能落成"非法JSON"。
      if (turn.error) throw turn.error.code === 'LLM_QUOTA' ? turn.error : new BridgeError('DSH_UNREACHABLE', '意图判别回合失败');
      if (turn.toolCalls > 0 || turn.toolTrace?.length > 0) throw new BridgeError('DSH_PROTOCOL_MISMATCH', '判别阶段出现工具尝试，拒绝采用结果');
      cleanSessions.add(key);
      rounds.set(key, (rounds.get(key) ?? 0) + 1);
      counters.transportCompleted += 1;
      return String(turn.text ?? '');
    } catch (err) {
      counters.failed += 1;
      controller.abort();
      // ensure可能已经持久化并follow，随后selectModel抛错；仍需清理实际已建的映射。
      sessionId ??= sessions.snapshot?.().sessions?.[key] ?? null;
      if (sessionId && !cleanupAttempted) {
        try { await retire(key); } catch { log?.warn?.('intent.retire-failed', { key, quarantined: true }); }
      }
      if (err instanceof BridgeError) throw err;
      throw new BridgeError('DSH_UNREACHABLE', '意图判别暂不可用');
    } finally {
      controller.abort();
      if (sessionId) stream.forget(sessionId);
      const usageObserved = Array.isArray(turn?.usages) && turn.usages.length > 0;
      if (!usageObserved) counters.unknownUsage += 1;
      try { await onUsage?.({ key, turn, usageObserved, durationMs: Date.now() - startedAt }); }
      catch { log?.warn?.('intent.usage-record-failed', { key }); }
    }
  }
  return {
    judge(input) {
      if (closed) return Promise.reject(new BridgeError('DSH_UNREACHABLE', '判别器已关闭'));
      const controller = new AbortController();
      const onAbort=()=>controller.abort();
      input.signal?.addEventListener('abort',onAbort,{once:true});
      if(input.signal?.aborted)onAbort();
      controllers.add(controller);
      const task = run(input, controller);
      tasks.add(task);
      return task.finally(() => {input.signal?.removeEventListener('abort',onAbort); controllers.delete(controller); tasks.delete(task); });
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([...tasks]);
    },
    stats: () => ({ ...counters, active: controllers.size, quarantined: quarantined.size }),
  };
}
