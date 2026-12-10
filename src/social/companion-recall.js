// Independent adaptation of evidence-first recall/episode separation discussed in
// docs/陪伴插件对比与复用建议-2026-10-31.md. No upstream source is vendored here.
const ALIASES = Object.freeze([
  ['战舰世界', 'wows', 'world of warships'], ['英雄联盟', 'lol', 'league of legends'],
  ['反恐精英', 'cs2', 'counter strike'], ['原神', 'genshin'],
  ['显卡', 'gpu', '图形卡'], ['处理器', 'cpu'], ['内存', 'ram'],
  ['固态硬盘', 'ssd'], ['美股', '美国股票'], ['a股', '沪深股市'],
]);
const canonical = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s。！？!?，,、；;：:“”"'（）()]/g, '');
function hasAlias(text, alias) {
  if (/^[a-z0-9 ]+$/.test(alias)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(text);
  }
  return text.includes(alias);
}
export function aliasConcepts(value) {
  const text = String(value ?? '').normalize('NFKC').toLowerCase();
  return ALIASES.flatMap((group, index) => group.some(alias => hasAlias(text, alias)) ? [index] : []);
}
export function aliasAffinity(a, b) {
  const concepts = new Set(aliasConcepts(a));
  return aliasConcepts(b).filter(concept => concepts.has(concept)).length;
}
const MEDIA_PLACEHOLDER_RE = /\[(?:图片|表情|合并转发|卡片|语音|视频|文件|戳一戳)\]/gu;
export function topicAffinity(a, b) {
  const cleanA = String(a ?? '').replace(MEDIA_PLACEHOLDER_RE, '').trim();
  const cleanB = String(b ?? '').replace(MEDIA_PLACEHOLDER_RE, '').trim();
  if (!cleanA || !cleanB) return false;
  if (aliasAffinity(cleanA, cleanB)) return true;
  const tokens = text => new Set((String(text ?? '').toLowerCase().match(/[a-z0-9]{2,}|[\p{Script=Han}]{2,}/gu) ?? []).flatMap(word =>
    /^[a-z0-9]+$/.test(word) ? [word] : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))));
  const stop = /^(?:之前|提到|事项|现在|进展|回头|聊聊|问题|已经|解决|好了|完了|不用|再问|明天|今天|那个|这个|怎么|时候|我们|你们|图片|表情|转发|卡片)$/;
  const left = tokens(cleanA), right = tokens(cleanB);
  return [...left].some(token => !stop.test(token) && right.has(token));
}

// Check the ORIGINAL clause, never a rewritten model assertion, for ownership.
// Conservative by design: ambiguous reported speech is not a durable self fact.
export function directPersonalSource(text) {
  return !/(?:[“”"「」『』]|他说|她说|有人说|据说|听说|转述|转发|你说|假如|假设|如果|要是|比如|例如|举例|角色扮演|小说里|故事里|开玩笑|说笑|逗你|\b(?:he said|she said|they said|if|suppose|imagine|reportedly|roleplay|fiction|joking)\b)/i.test(String(text ?? ''));
}
export function groundedPersonalClaim(source, proposal) {
  const text = String(source?.text ?? '');
  if (!directPersonalSource(text)) return false;
  if (proposal.category === 'preference' && /(?:今天|此刻|刚才|现在|这会儿).{0,6}(?:心情|有点|想睡|困|累|饿|烦)/.test(text)) return false;
  const claim = canonical(proposal.text);
  if (!claim) return false;
  const value = proposal.value == null ? '' : canonical(proposal.value);
  // Ground each assertion in the speaker's own clause, never a different person's
  // preference elsewhere in a mixed message ("小明喜欢茶，我喜欢咖啡").
  return text.split(/[，,。！？!?；;\n]/).some(clause => {
    const own = /^\s*(?:(?:记住|记一下|其实|最近|重新|顺便|顺带|不过|但是|而且|对了|就是|是的)[：:\s]*)*(?:我|本人|咱)(?!们)/.test(clause)
      || /^\s*(?:i\b|my\b)/i.test(clause)
      || (proposal.category === 'pending' && /^\s*(?:明天|后天|下次|回头|待办|提醒我|计划|打算)/.test(clause));
    if (!own) return false;
    const original = canonical(clause);
    const negative = value => /(?:不(?:是|喜欢|爱|喝|吃|玩|用|想|需要|再)|没(?:有|在|玩|用)|从未|未曾|讨厌|反感|\b(?:never|hate|dislike|don't|dont)\b)/i.test(value);
    if (negative(clause) !== negative(proposal.text)) return false;
    const relation = value => {
      if (/(?:不喜欢|讨厌|反感|hate|dislike)/i.test(value)) return 'dislikes';
      if (/(?:想|打算|计划|准备|试试|want|plan)/i.test(value)) return 'intent';
      if (/(?:喜欢|爱喝|爱吃|like|love|enjoy|prefer)/i.test(value)) return 'likes';
      if (/(?:习惯|经常|每天|常喝|常吃|usually|habit)/i.test(value)) return 'habit';
      if (/(?:玩|在用|play)/i.test(value)) return 'plays';
      if (/(?:我叫|名字是|昵称是|my name)/i.test(value)) return 'named';
      return null;
    };
    // Noun overlap alone cannot turn a wish into a habit or reverse a dislike.
    const claimRelation = relation(proposal.text);
    if (claimRelation && claimRelation !== relation(clause)) return false;
    // A separate value is data too: it cannot smuggle an unsupported extra fact.
    if (value && (!original.includes(value) || !claim.includes(value))) return false;
    if (original.includes(claim)) return true;
    // Bounded restatement normalization. Require the WHOLE remaining assertion
    // to occur in the original clause, so an anchor cannot license extra claims.
    const assertion = v => canonical(v).replace(/^(?:我|本人|咱|i\b|my\b)/i, '')
      .replace(/(?:最近|其实|现在|比较|真的|通常|一般|更)/g, '').replace(/(?:了|呢|呀|啊)+$/, '')
      .replace(/爱喝/g, '喜欢喝').replace(/爱吃/g, '喜欢吃');
    const restated = assertion(proposal.text);
    return restated.length >= 2 && assertion(clause).includes(restated);
  });
}

export function affirmativeCompletion(text) {
  const value = String(text ?? '');
  return directPersonalSource(value)
    && !/(?:还没|没有|尚未|并未|未能|没能|不能|不算|不确定|能不能|是否|难道|才怪|骗你|[?？])/.test(value)
    && /(?:解决了|搞定了|弄好了|装好了|处理完了|完成了|修好了|找到了|已经.{0,8}(?:好了|完了)|取消了|不打算.{0,12}了|不用再(?:问|提醒|回访))/.test(value);
}

export function completedTopic(text, topic) {
  return String(text ?? '').split(/[，,。！？!?；;\n]|但是|不过|而且|同时/).some(clause => {
    if (!affirmativeCompletion(clause)) return false;
    // Require the completed topic to be the subject of THIS clause. A different
    // person's possessive/name or a completion in a different clause is no proof.
    const subject = clause.trim().replace(/^(?:(?:我|本人)(?:的)?|这个|那个|这张|那张|之前的|昨天的|今天的|总算|终于|已经|刚刚|刚才|刚|把|将)+/, '');
    const head = /^(?:[a-z0-9]+|[\p{Script=Han}]{2})/iu.exec(subject)?.[0];
    return Boolean(head && topicAffinity(topic, head));
  });
}
