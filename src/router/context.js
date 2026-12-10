// 群级短期消息窗口与成员级查询状态。昵称只显示，不参与身份归并。
export function createContextStore(opts = {}) {
  const recentLimit = opts.recentLimit ?? 40;
  const maxTurnChars = opts.maxTurnChars ?? 200;
  const defaultCooldownMs = opts.cooldownMs ?? 3000;
  const maxMembers = opts.maxMembers ?? 128;
  const maxTopics = opts.maxTopics ?? 8;
  const maxReplyReferences = opts.maxReplyReferences ?? 128;
  let replySequence = 0;
  let sourceSequence = 0;
  let topicSequence = 0;
  const memberTtlMs = opts.memberTtlMs ?? 20 * 60 * 1000;
  for (const value of [recentLimit, maxTurnChars, maxMembers, memberTtlMs, maxTopics, maxReplyReferences]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('上下文容量和有效期必须是正整数');
  }
  const now = opts.now ?? (() => Date.now());
  const store = new Map();
  const emptyQuery = () => ({ lastDomain: null, pendingClarify: null, subject: {}, lastCommand: null });
  const empty = () => ({ ...emptyQuery(), cooldownUntil: 0, recentTurns: [], members: new Map(), replies: new Map(), forwards: new Map() });
  // 合并转发后台读取到的内容摘要（按消息 ID + 发送人绑定；撤回即删；只在内存）。
  // 不并进历史正文：历史会进离线持久化和意图判别，转发内容两处都不该去；只由回复提示词单独引用。

  // Original pixels stay out of snapshots and storage. Keep a small, expiring total across rooms.
  const pixels = new Map();
  const characterReplies = new WeakMap();
  let pixelBytes = 0;
  function forgetPixels(turn) {
    const entry = pixels.get(turn);
    if (!entry) return;
    clearTimeout(entry.timer);
    pixelBytes -= entry.bytes;
    pixels.delete(turn);
  }
  function visualTurn(key, message) {
    if (!message?.messageId) return null;
    const turn = store.get(String(key))?.recentTurns.find(t=>t.messageId===message.messageId);
    return turn?.visual && turn.userId===message.userId && !turn.visualRevoked && now()-turn.time<300000 ? turn : null;
  }
  function ensure(key) {
    const k = String(key);
    if (!store.has(k)) store.set(k, empty());
    return store.get(k);
  }
  // Scoped reads must never fall back to legacy group state or another member.
  function queryState(state, userId, write = false) {
    if (userId === undefined) return state;
    if (typeof userId !== 'string' || !userId) return emptyQuery();
    const members = state.members;
    const member = members.get(userId);
    if (member && now() - member.updatedAt < memberTtlMs) {
      if (write) {
        member.updatedAt = now();
        members.delete(userId);
        members.set(userId, member);
      }
      return member;
    }
    members.delete(userId);
    if (!write) return emptyQuery();
    const fresh = { ...emptyQuery(), updatedAt: now(), topics: new Map() };
    members.set(userId, fresh);
    while (members.size > maxMembers) members.delete(members.keys().next().value);
    return fresh;
  }

  // Message IDs share one conversation-wide namespace, even after recentTurns rolls off.
  function sourceClaims(state,messageId) {
    const claims=[];if(!state)return claims;
    for(const [userId,member] of state.members) {
      if(now()-member.updatedAt>=memberTtlMs)continue;
      for(const topic of member.topics.values()) {
        if(now()-topic.confirmedAt>=memberTtlMs)continue;
        for(const source of topic.sources)if(source.messageId===messageId&&now()-source.time<memberTtlMs)claims.push({userId,topic,source});
      }
    }
    return claims;
  }

  return {
    push({ key, text, isBot = false, domain = null, command = null, time = now(), userId, nickname, messageId, replyTo, atList, mentionedOthers, characterReply }) {
      const state = ensure(key);
      const rawText = String(text ?? '');
      const turn = { text: rawText.slice(0, maxTurnChars), isBot, time, ...(rawText.length > maxTurnChars ? { textTruncated: true } : {}) };
      for (const [name, value] of Object.entries({ userId, nickname, messageId, replyTo })) {
        if (typeof value === 'string' && value) turn[name] = value;
      }
      if (Array.isArray(atList)) turn.atList = atList.filter(v => typeof v === 'string').slice(0, 32);
      if (typeof mentionedOthers === 'boolean') turn.mentionedOthers = mentionedOthers;
      const reply=state.replies.get(turn.messageId);
      if(reply&&!reply.ambiguous&&(!isBot||state.recentTurns.some(t=>t.messageId===turn.messageId))) {
        reply.ambiguous=true;reply.revision=++replySequence;
      }
      // 重复来源不能把先前的图像观察挪给另一个成员或新正文。
      const duplicate = turn.messageId && state.recentTurns.filter(t => t.messageId === turn.messageId);
      if (duplicate?.length) { turn.visualRevoked = true; for (const old of duplicate) { old.visualRevoked = true; delete old.visual; forgetPixels(old); } }
      if (isBot && turn.messageId && !turn.visualRevoked && characterReply
        && pixels.has(visualTurn(key,characterReply.source))) characterReplies.set(turn,characterReply);
      // 发送层已按条记过（带 messageId）的机器人回复，编排层再整段记一次会让历史里同一句话出现两遍；跳过这种重复。
      let tail = state.recentTurns.length, delivered = [];
      while (tail > 0 && state.recentTurns[tail - 1].isBot && state.recentTurns[tail - 1].messageId) delivered.unshift(state.recentTurns[--tail].text);
      const repeat = isBot && !turn.messageId && rawText.trim() && delivered.length && delivered.join('\n').trim() === rawText.trim();
      if (!repeat) state.recentTurns.push(turn);
      while (state.recentTurns.length > recentLimit) forgetPixels(state.recentTurns.shift());
      if (domain || command) {
        const query = queryState(state, userId, true);
        if (domain) query.lastDomain = domain;
        if (command) query.lastCommand = command;
      }
      return state;
    },
    // 只保存在已有的有界消息窗口；不把图片或模型观察写入长期事实。
    annotateVisual({ key, message, visual }) {
      const matches = store.get(String(key))?.recentTurns.filter(t => t.messageId === message?.messageId) ?? [];
      const turn = matches[0];
      if (matches.length !== 1 || !message?.messageId || turn.isBot || turn.userId !== message.userId || turn.visualRevoked || now() - turn.time >= 300000) return false;
      if (!visual || !['readable', 'unreadable'].includes(visual.status)) return false;
      turn.visual = { status: visual.status, ...(visual.task?{task:visual.task}:{}), summary: visual.status === 'readable' ? String(visual.summary ?? '').slice(0, 500) : '' };
      return true;
    },
    retainVisualImages(key, message, images) {
      const turn = visualTurn(key,message);
      if (!turn || !images.length || pixels.has(turn)) return;
      const bytes = images.reduce((sum,img)=>sum+img.data.length,0);
      const limit = 32*1024*1024;
      if (bytes>limit) return;
      while (pixels.size>=24 || pixelBytes+bytes>limit) forgetPixels(pixels.keys().next().value);
      const timer=setTimeout(()=>forgetPixels(turn),300000-(now()-turn.time));
      timer.unref?.();
      pixels.set(turn,{images:[...images],bytes,timer});
      pixelBytes+=bytes;
    },
    readVisualImages(key,message) {
      return pixels.get(visualTurn(key,message))?.images ?? [];
    },
    characterReply(key,message) {
      const turns=store.get(String(key))?.recentTurns ?? [];
      const here=turns.findIndex(turn=>turn.messageId===message.messageId);
      if (here<0) return null;
      // The orchestrator also records a bot summary without a QQ message ID.
      const history=turns.slice(0,here).filter(t=>t.messageId || !t.isBot);
      let reply=history.at(-1);
      if (message.replyTo) {
        const exact=history.filter(t=>t.messageId===message.replyTo);
        if (exact.length!==1 || exact[0].visualRevoked) return null;
        reply=exact[0].isBot ? exact[0] : history.findLast(t=>characterReplies.get(t)?.source.messageId===message.replyTo);
      }
      if (!reply || reply.visualRevoked) return null;
      const match=characterReplies.get(reply);
      if (!match || (!message.replyTo && match.askedBy!==message.userId)
        || !pixels.has(visualTurn(key,match.source))) return null;
      return {...match,replyId:reply.messageId};
    },
    visualTurns(key) {
      const turns = store.get(String(key))?.recentTurns ?? [];
      return turns.filter(t => t.visual && !t.visualRevoked && now() - t.time < 300000).slice(-3).map(t => ({
        messageId: t.messageId, userId: t.userId, time: t.time, ...(t.visual.task?{task:t.visual.task}:{}),
        text: t.visual.status === 'readable'
          ? '[图像观察，模型识别未核实] ' + JSON.stringify(t.visual)
          : '[图片内容不可用：未能取得可靠视觉观察，不可声称看清图片]',
      }));
    },
    annotateForward({ key, messageId, userId, digest, truncated = false, unavailable = false }) {
      if (!messageId || !userId || !String(digest ?? '').trim()) return false;
      const state = ensure(key);
      state.forwards.set(String(messageId), { userId: String(userId), digest: String(digest).slice(0, 800), truncated: Boolean(truncated), unavailable: Boolean(unavailable), at: now() });
      while (state.forwards.size > 20) state.forwards.delete(state.forwards.keys().next().value);
      return true;
    },
    /** 仍在最近消息窗口里、30 分钟内的转发摘要（最多 2 条，新的在后）。 */
    recentForwards(key) {
      const state = store.get(String(key));
      if (!state?.forwards?.size) return [];
      const present = new Map(state.recentTurns.filter(t => t.messageId && !t.isBot).map(t => [String(t.messageId), t.userId]));
      return [...state.forwards.entries()].filter(([id, f]) => present.get(id) === f.userId && now() - f.at < 30 * 60 * 1000).slice(-2)
        .map(([messageId, f]) => ({ messageId, author: f.userId, content: f.digest, ...(f.truncated ? { truncated: true } : {}), ...(f.unavailable ? { unavailable: true } : {}) }));
    },
    revokeVisual(key, { userId, messageId, isBot=false } = {}) {
      const forward = store.get(String(key))?.forwards?.get(String(messageId));
      if (forward && (!userId || forward.userId === String(userId))) store.get(String(key)).forwards.delete(String(messageId));
      const turns = store.get(String(key))?.recentTurns ?? [];
      for (const turn of turns) if (turn.messageId === messageId && (!userId || turn.userId === String(userId) || isBot && turn.isBot)) { turn.visualRevoked = true; delete turn.visual; forgetPixels(turn); }
    },
    markQueried(key, { command, domain, userId, cooldownMs = defaultCooldownMs } = {}) {
      const state = ensure(key);
      state.cooldownUntil = now() + cooldownMs;
      const query = queryState(state, userId, true);
      query.pendingClarify = null;
      if (command) query.lastCommand = command;
      if (domain) query.lastDomain = domain;
      return state;
    },
    markClarify(key, { question, candidates = [], userId, sourceMessageId, managedQuestion = false }) {
      const state = ensure(key);
      const query = queryState(state, userId, true);
      query.pendingClarify = { question: String(question ?? '').slice(0, 200), candidates: structuredClone(candidates), ...(typeof sourceMessageId === 'string' ? { sourceMessageId } : {}), askedAt: now(), ...(managedQuestion?{managedQuestion:true}:{}) };
      return state;
    },
    setSubject(key, patch, { userId } = {}) {
      const state = ensure(key);
      const query = queryState(state, userId, true);
      query.subject = { ...query.subject, ...structuredClone(Object.fromEntries(Object.entries(patch ?? {}).filter(([, v]) => v != null && v !== ''))) };
      return state;
    },
    topicSnapshot(key, { userId } = {}) {
      const state = store.get(String(key));
      if (!state || !userId) return { topics: [] };
      const query = queryState(state, userId);
      const topics = query.topics;
      if (!topics) return { topics: [] };
      for (const [id, topic] of topics) {
        if (now() - topic.confirmedAt >= memberTtlMs) topics.delete(id);
      }
      return { topics: structuredClone([...topics.values()].map(topic => ({ ...topic,
        sources: topic.sources.filter(source => !source.invalidated && now() - source.time < memberTtlMs),
      })).filter(topic=>topic.sources.length>0||query.topics.get(topic.id).sources.length===0)) };
    },
    rememberTopic(key, { userId, domain, command, subject = {}, sourceMessageId, requestId } = {}) {
      if (!userId || typeof domain !== 'string' || typeof command !== 'string' || !command) throw new TypeError('话题需要可信成员、域和已确认命令');
      const state = ensure(key), query = queryState(state, userId, true);
      for (const [id, topic] of query.topics) if (now() - topic.confirmedAt >= memberTtlMs) query.topics.delete(id);
      const safeSubject = Object.fromEntries(['role','uid','server'].filter(field => typeof subject[field] === 'string' && subject[field]).map(field => [field,subject[field]]));
      const identity = JSON.stringify([domain, Object.entries(safeSubject).sort(), Object.keys(safeSubject).length ? null : command]);
      let topic = [...query.topics.values()].find(t => t.identity === identity);
      if (!topic) topic = { id: `topic-${++topicSequence}`, identity, domain, command, subject: safeSubject, sources: [] };
      topic.command = command;
      topic.confirmedAt = now();
      if (typeof sourceMessageId === 'string' && sourceMessageId) {
        topic.sources = topic.sources.filter(s => !(s.messageId === sourceMessageId && s.command === command));
        topic.sources.push({ messageId: sourceMessageId, revision:++sourceSequence, ...(requestId?{requestId}:{}), command, subject: { ...safeSubject }, domain, time: now(), delivery: 'at-least-one-frame-confirmed' });
        topic.sources = topic.sources.filter(s => now() - s.time < memberTtlMs).slice(-16);
      }
      query.topics.delete(topic.id);query.topics.set(topic.id, topic);
      while (query.topics.size > maxTopics) query.topics.delete(query.topics.keys().next().value);
      return structuredClone(topic);
    },
    recordReplyReference(key, input) {
      const {messageId,userId,requestId,sourceMessageId,kind}=input;
      if (![messageId,userId,requestId].every(v=>typeof v==='string'&&v.trim()) || !['query','clarify'].includes(kind)) return null;
      const state=ensure(key), replies=state.replies;
      for(const [id,reply] of replies)if(now()-reply.confirmedAt>=memberTtlMs)replies.delete(id);
      const data={messageId,userId,requestId,sourceMessageId:sourceMessageId??null,kind,
        ...(kind==='query'?{topicId:input.topicId,command:input.command,domain:input.domain,subject:structuredClone(input.subject)}
          :{question:String(input.question??'').slice(0,200),candidates:structuredClone(input.candidates??[]).slice(0,maxTopics),...(input.managedQuestion?{managedQuestion:true}:{})})};
      const signature=JSON.stringify(data),existing=replies.get(messageId);
      const collision=sourceClaims(state,messageId).length>0;
      if(existing&&collision&&!existing.ambiguous){existing.ambiguous=true;existing.revision=++replySequence;return null;}
      if(existing) {
        if(existing.signature===signature || existing.ambiguous || existing.invalidated)return null;
        replies.set(messageId,{messageId,confirmedAt:now(),revision:++replySequence,ambiguous:true});
        return null;
      }
      replies.set(messageId,{...data,signature,confirmedAt:now(),revision:++replySequence,...(collision?{ambiguous:true}:{})});
      while(replies.size>maxReplyReferences)replies.delete(replies.keys().next().value);
      return messageId;
    },
    replyReference(key,{messageId,userId}={}) {
      const state=store.get(String(key)),reply=state?.replies.get(messageId);
      if(!reply)return {status:'missing'};
      if(now()-reply.confirmedAt>=memberTtlMs){state.replies.delete(messageId);return {status:'expired'};}
      const seen=state.recentTurns.filter(turn=>turn.messageId===messageId);
      if(!reply.ambiguous&&(seen.length>1||seen.some(turn=>!turn.isBot)||sourceClaims(state,messageId).length)) {reply.ambiguous=true;reply.revision=++replySequence;}
      if(reply.ambiguous)return {status:'ambiguous'};
      if(reply.invalidated)return {status:'invalidated'};
      if(reply.userId!==userId)return {status:'foreign'};
      const member=queryState(state,userId),topic=member.topics?.get(reply.topicId);
      if(!member.topics || (reply.kind==='query'&&(!topic||now()-topic.confirmedAt>=memberTtlMs)))return {status:'expired'};
      const {signature,...view}=reply;return {status:'confirmed',...structuredClone(view)};
    },
    requestReference(key,{messageId,userId}={}) {
      const state=store.get(String(key)),claims=sourceClaims(state,messageId),reply=state?.replies.get(messageId);
      if(reply&&now()-reply.confirmedAt<memberTtlMs)return {status:'ambiguous',candidates:[]};
      if(!claims.length)return {status:'missing',candidates:[]};
      if(new Set(claims.map(c=>c.userId)).size>1)return {status:'ambiguous',candidates:[]};
      if(claims[0].userId!==userId)return {status:'foreign',candidates:[]};
      const valid=claims.filter(c=>!c.source.invalidated);
      return {status:valid.length?'confirmed':'invalidated',candidates:structuredClone(valid.map(({topic,source})=>({id:topic.id,domain:source.domain,command:source.command,subject:source.subject,sourceRevision:source.revision,sources:[{messageId}]})))};
    },
    invalidateReplyReferences(key,selector={}, {remember=false}={}) {
      const fields=Object.entries(selector).filter(([name,value])=>['requestId','sourceMessageId','userId','messageId'].includes(name)&&typeof value==='string'&&value);
      if(!fields.some(([name])=>name==='requestId'||name==='messageId')&&!fields.some(([name])=>name==='sourceMessageId'))return 0;
      if(fields.some(([name])=>name==='sourceMessageId')&&!fields.some(([name])=>name==='userId'))return 0;
      let count=0;for(const reply of store.get(String(key))?.replies.values()??[]) {
        if(reply.invalidated||reply.ambiguous||!fields.every(([name,value])=>reply[name]===value))continue;
        reply.invalidated=true;reply.revision=++replySequence;count++;
      }
      // Original-message compatibility references carry the same request/version revocation.
      if(fields.some(([name])=>name==='requestId'||name==='sourceMessageId')) {
        const state=store.get(String(key));
        for(const [userId,member] of state?.members??[])for(const topic of member.topics.values())for(const source of topic.sources) {
          if(source.invalidated||!fields.every(([name,value])=>name==='userId'?userId===value:name==='sourceMessageId'?source.messageId===value:source[name]===value))continue;
          source.invalidated=true;source.revision=++sourceSequence;
        }
      }
      if(remember&&fields.length===1&&fields[0][0]==='messageId') {
        const replies=ensure(key).replies,messageId=fields[0][1];
        for(const [id,reply] of replies)if(now()-reply.confirmedAt>=memberTtlMs)replies.delete(id);
        if(!replies.has(messageId))replies.set(messageId,{messageId,invalidated:true,confirmedAt:now(),revision:++replySequence});
        while(replies.size>maxReplyReferences)replies.delete(replies.keys().next().value);
      }
      return count;
    },
    snapshot(key, { contextBoost = 0, roles = [], servers = [], userId } = {}) {
      const state = store.get(String(key)) ?? empty();
      const query = queryState(state, userId);
      return {
        lastDomain: query.lastDomain,
        pendingClarify: structuredClone(query.pendingClarify),
        subject: structuredClone(query.subject),
        cooldownUntil: state.cooldownUntil,
        recentTurns: structuredClone(state.recentTurns.map(({visual, visualRevoked, ...turn}) => turn)),
        lastCommand: query.lastCommand,
        cooling: state.cooldownUntil > now(),
        contextBoost, roles, servers,
      };
    },
    isCooling(key) { return (store.get(String(key))?.cooldownUntil ?? 0) > now(); },
    clear(key) {
      if (key == null) { for (const turn of pixels.keys()) forgetPixels(turn); store.clear(); }
      else { for (const turn of store.get(String(key))?.recentTurns ?? []) forgetPixels(turn); store.delete(String(key)); }
    },
    stats: () => ({ conversations: store.size }),
  };
}
