// 入站判定顺序（api-spec §2.4 的**唯一实现**）：
//   ① self_id 过滤（在 onebot/events.js 的 normalizeEvent 里完成）
//   ② 去重（message_id，窗口内只投递一次）
//   ③ 黑名单 → ④ 白名单（含 allowAllWhenEmpty 的 fail-closed 语义）
//   ⑤ 群聊旁观门（未点名且群不在 lurkGroups → 只留历史，不投递）；
//      例外：`allow.commandsWithoutMention` 且消息本身就是只读命令（如「帮助」「ww今汐面板」）
//      → 投递（官方 bot 群里没 @ 也能用指令；闲聊仍沉默，避免刷屏）
//
// 之所以单独成一个模块：顺序本身是契约（"被拒消息是否占用去重窗"会改变行为），
// 分散在编排层里会出现 e2e 用例与文档不一致的漂移（P1 复核 P1-19 就是这个坑）。
import { admit } from './admit.js';
import { shouldDeliver } from '../onebot/events.js';

/**
 * @param {{kind:'group'|'private', messageId?:string|null, groupId?:string|null, userId?:string|null, text?:string}} event
 * @param {{allow:object, dedupe:{firstTime:(id:string)=>boolean}, isCommand?:(text:string)=>boolean}} deps
 * @returns {{accept:boolean, reason:string, seqEligible:boolean}}
 */
export function intake(event, deps) {
  // ② 去重先于准入：重复消息不该消耗白名单/黑名单判定，也不该分配 seq。
  if (!deps.dedupe.firstTime(event.messageId)) {
    return { accept: false, reason: 'duplicate', seqEligible: false };
  }
  // ③④ 准入
  const verdict = admit(event, deps.allow);
  if (!verdict.accept) return { accept: false, reason: verdict.reason, seqEligible: false };
  // ④.4 仅观察透传（例如 AstrBot 侧转发的 @别人 消息）：只记入群聊上下文，绝不触发回复。
  if (event.observeOnly === true) {
    return { accept: false, reason: 'observe-only', seqEligible: false };
  }
  // ④.5 明确 @ 的是别人（另一个 bot/群友）：不是给我们的，直接丢弃。
  //      尤其是「@AXBot /战绩总览」这类其它机器人的指令——之前会被当成闲聊/查询处理，造成抢答。
  if (event.kind === 'group' && event.mentionedOthers === true && event.mentionedSelf !== true) {
    return { accept: false, reason: 'at-others', seqEligible: false };
  }
  // ④.6 以 / 开头的是 AstrBot 其它插件的指令（官方 bot 的 wake_prefix 是 /），我们不抢。
  if (String(event.text ?? '').trim().startsWith('/')) {
    return { accept: false, reason: 'other-plugin-command', seqEligible: false };
  }
  // ⑤ 旁观门：未点名默认不投递；但"纯只读命令"可按配置放行（官方 bot 群常见用法）
  if (!shouldDeliver(event, deps.allow)) {
    const allowCmd = deps.allow?.commandsWithoutMention !== false;
    const text = String(event.text ?? '').trim();
    if (allowCmd && text && typeof deps.isCommand === 'function' && deps.isCommand(text)) {
      return { accept: true, reason: 'command-without-mention', seqEligible: true };
    }
    return { accept: false, reason: 'lurk-not-mentioned', seqEligible: true };
  }
  return { accept: true, reason: 'accepted', seqEligible: true };
}
