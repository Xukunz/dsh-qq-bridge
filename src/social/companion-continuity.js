// Extractive, source-dependent dialogue episodes. A record proves a delivered
// utterance, not the truth of its contents. Account actions retain their own
// receipt authority; this module never feeds public reflection or sends messages.
// Mechanism inspiration: memory_companion / private_companion (see research doc).
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { assertLocalTarget, commitLocalFile } from '../pipeline/local-commit.js';
import { aliasAffinity, topicAffinity } from './companion-recall.js';

const KEY = /^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/;
const ID = /^[A-Za-z0-9_.:@-]{1,96}$/;
const SENSITIVE = /password|passwd|pwd|token|secret|api[_-]?key|authorization|bearer|cookie|session[_-]?id|密码|口令|令牌|验证码|私钥|银行卡|卡号|身份证/i;
const DAY = 86400000, MAX_EPISODES = 128, MAX_TURNS = 6;
const normalize = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const ownerValid = (key, memberId) => KEY.test(key) && ID.test(memberId) && (!key.startsWith('private:') || key.slice(8) === memberId);

export function createCompanionContinuity({ file, now = () => Date.now(), fsImpl = fs, invalid = () => false, timezone = 'Asia/Shanghai', getSettings = () => ({}) } = {}) {
  const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  let episodes = [], writable = true;
  const validTurn = t => t && ID.test(t.messageId) && typeof t.userText === 'string' && t.userText.length <= 240
    && typeof t.selfText === 'string' && t.selfText.length > 0 && t.selfText.length <= 320
    && !SENSITIVE.test(t.userText + t.selfText) && Number.isFinite(t.time) && Number.isFinite(t.deliveredAt);
  try {
    assertLocalTarget(file, { fsImpl });
    if (fsImpl.statSync(file).size > 1048576) throw Error('oversized');
    const data = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.episodes) || data.episodes.length > MAX_EPISODES
      || data.episodes.some(e => !e || typeof e.id !== 'string' || !ownerValid(e.key, e.memberId)
        || !Array.isArray(e.turns) || !e.turns.length || e.turns.length > MAX_TURNS || e.turns.some(t => !validTurn(t)))) throw Error('invalid');
    episodes = data.episodes;
  } catch (error) { if (error.code !== 'ENOENT') writable = false; }

  const opts = () => ({dialogueRetentionDays:30,dialogueIdleMinutes:360,dialogueMaxTurns:6,dialogueContextTurns:4,phaseRecap:true,...getSettings()});
  const active = turn => now() - turn.deliveredAt <= opts().dialogueRetentionDays * DAY && !invalid(turn);
  const prune = list => list.map(e => ({ ...e, turns: e.turns.filter(t => active({ ...t, key: e.key, userId: e.memberId })).map(t => ({ ...t })) })).filter(e => e.turns.length);
  function commit(next) {
    if (!writable) return false;
    try { commitLocalFile(file, JSON.stringify({ version: 1, episodes: next }), { fsImpl }); episodes = next; return true; }
    catch { writable = false; return false; }
  }
  function record({ source, text }) {
    if (!writable || !source || source.identityConflict || !ownerValid(source.key, source.userId) || !ID.test(String(source.messageId ?? ''))
      || !Number.isFinite(source.time) || !String(text ?? '').trim() || text === 'SILENCE'
      || SENSITIVE.test(String(source.text ?? '') + String(text)) || invalid(source)) return false;
    const next = prune(episodes);
    const scoped = next.filter(e => e.key === source.key && e.memberId === source.userId);
    const prior = scoped.flatMap(e => e.turns).find(t => t.messageId === String(source.messageId));
    if (prior) {
      const bubble = clean(text, 320);
      if (prior.selfText.includes(bubble)) return true;
      prior.selfText = clean(`${prior.selfText} ${bubble}`, 320);
      return commit(next);
    }
    const turn = { messageId: String(source.messageId), time: source.time, deliveredAt: now(), userText: clean(source.text, 240), selfText: clean(text, 320) };
    let episode = scoped.at(-1);
    if (!episode || episode.turns.length >= opts().dialogueMaxTurns || now() - episode.turns.at(-1).deliveredAt > opts().dialogueIdleMinutes * 60000) {
      episode = { id: randomUUID(), key: source.key, memberId: source.userId, turns: [] }; next.push(episode);
    }
    episode.turns.push(turn);
    const overflow = next.filter(e => e.key === source.key && e.memberId === source.userId).slice(0, -8);
    return commit(next.filter(e => !overflow.includes(e)).slice(-MAX_EPISODES));
  }
  function invalidate({ key, messageIds = [], values = [] }) {
    const needles = values.map(normalize).filter(Boolean);
    const next = episodes.map(e => e.key !== key ? e : { ...e, turns: e.turns.filter(t => !messageIds.includes(t.messageId)
      && !needles.some(v => normalize(t.userText + t.selfText).includes(v))) }).filter(e => e.turns.length);
    // Drop in-memory views even if the disk fails. Runtime masks remain a second,
    // persistent veto at retrieval; a failed commit never claims success.
    if (JSON.stringify(next) === JSON.stringify(episodes)) return true;
    if (commit(next)) return true;
    episodes = next; return false;
  }
  function context({ key, userId, query = '' }) {
    if (!ownerValid(key, userId)) return [];
    const rows = prune(episodes).filter(e => e.key === key && e.memberId === userId).flatMap(e => e.turns.map(t => ({ ...t, phase: e.id })));
    const score = t => aliasAffinity(query, t.userText + t.selfText) * 10 + (topicAffinity(query, t.userText + t.selfText) ? 1 : 0);
    rows.sort((a, b) => score(b) - score(a) || b.deliveredAt - a.deliveredAt);
    const phases = [...new Set(rows.map(t => t.phase))].slice(0, 2);
    const selected = rows.filter(t => phases.includes(t.phase)).slice(0, opts().dialogueContextTurns).sort((a, b) => a.deliveredAt - b.deliveredAt);
    if (!selected.length) return [];
    const turns = selected.map(t => ({ sourceMessageId: t.messageId, time: new Date(t.time).toISOString(), memberSaid: t.userText.slice(0, 140), iReplied: t.selfText.slice(0, 200) }));
    const dates = [...new Set(rows.map(t => calendar.format(t.deliveredAt)))].sort();
    const interaction = {timezone,firstRetainedDeliveryDate:dates[0],lastRetainedDeliveryDate:dates.at(-1),activeDays:dates.length,retentionDays:opts().dialogueRetentionDays};
    const shown=new Set(selected.map(t=>t.messageId));
    const recap=opts().phaseRecap?phases.map(phase=>{
      const unseen=rows.filter(t=>t.phase===phase&&!shown.has(t.messageId)).sort((a,b)=>a.deliveredAt-b.deliveredAt);
      return unseen.length?{date:calendar.format(unseen[0].deliveredAt),excerpts:[unseen[0],...(unseen.length>1?[unseen.at(-1)]:[])].map(t=>({sourceMessageId:t.messageId,memberSaid:t.userText.slice(0,80),iReplied:t.selfText.slice(0,100)}))}:null;
    }).filter(Boolean):[];
    return [...(recap.length?['【阶段回顾】'+JSON.stringify({mode:'source-dependent-excerpts',phases:recap})+'（未展示片段的首尾摘录，不是事实总结；适用下方回顾用法约束）']:[]),'【真实互动日期】' + JSON.stringify(interaction) + '（只统计同会话同成员保留窗口内的实际送达，不等于首次认识日期或完整交往天数）', '【对话片段】' + JSON.stringify({ turns }), '【回顾用法】这是同一会话、同一成员与你实际送达的对话摘录，区别于稳定事实。iReplied 是你自己当时说的话；保持观点连续，有新证据可以改口并说明原因。言论不证明内容为真，玩笑、计划和推测不能变成真实经历；账号操作以已确认的自身账号事实为准。不必复述这些记录。'];
  }
  const stats = () => { const visible = prune(episodes); return { writable, episodes: visible.length, turns: visible.reduce((n, e) => n + e.turns.length, 0), maxEpisodes: MAX_EPISODES, maxTurnsPerEpisode: opts().dialogueMaxTurns, retentionDays: opts().dialogueRetentionDays, mode: 'source-dependent-excerpts' }; };
  function sourceIds({ key, userId, all = false, target = '' }) {
    if (!ownerValid(key, userId)) return [];
    const needle = normalize(target);
    return [...new Set(episodes.filter(e => e.key === key && e.memberId === userId).flatMap(e => e.turns)
      .filter(t => all || (needle && normalize(t.userText + t.selfText).includes(needle))).map(t => t.messageId))];
  }
  return { record, invalidate, context, stats, sourceIds };
}
