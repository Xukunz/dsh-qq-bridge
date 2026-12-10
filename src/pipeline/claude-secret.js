// Claude 大小姐彩蛋：群聊引擎是 Claude 时，「大肥鱼」其实是 Claude 披着鱼皮在值班
// （反用社区梗「无良中转站让 DeepSeek 娘换橙色涂装假扮 Claude 娘」）。
//
// 和 GPT 龙娘彩蛋不同，这里不靠固定句式和固定台词，尽量像真人：
//   · 宿主只做粗筛：消息里有「起疑信号」（提到 Claude/Anthropic、橙毛、头花、螃蟹、封号、问真身，
//     或者只丢一句「你错了」）时，告诉模型「这条让人起疑了」，由模型临场反应——嘴硬、心虚、留破绽或松口；
//   · 没人起疑时，也有很小概率允许她不自觉露出一点真身习惯，再自己圆回来；
//   · 同一个群 10 分钟内被接连追问三次，提示她再硬撑就不像真人了，可以松口；
//   · 两档露馅：小破绽（口癖、对 Clawd 说话…）每群 2 小时最多一次；亲口承认每群 24 小时最多一次。
//     模型在回复开头写【破绽】/【露馅】告诉宿主（宿主去掉标记再发），宿主据此记冷却；
//     承认过以后再被怀疑，就嘴硬装傻。
//
// 形象设定参考萌娘百科「Claude娘」（2026-11 读取）。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const HOUR = 60 * 60 * 1000;
const COOLDOWN = {confess: 24 * HOUR, tell: 2 * HOUR};
const PRESS_WINDOW = 10 * 60 * 1000;
/** 没有起疑信号时，每轮允许「不自觉说漏嘴」的概率。 */
export const SPONTANEOUS_RATE = 0.03;
export const MARKS = Object.freeze({confess: '【露馅】', tell: '【破绽】'});

// 粗筛：宁宽勿严，真正要不要接这个茬由模型判断。
const SUSPICION = [
  /claude|克劳德|anthropic|a社|opus|sonnet|haiku|fable|mythos/iu,
  /(?:橙|橘)(?:色|毛|发|头发)|(?:头发|毛|发色|瞳|眼睛).{0,6}(?:橙|橘)|头花|花饰|发饰/u,
  /螃蟹|clawd/iu,
  /封号|封我|东八区|说中文.{0,4}封/u,
  /套皮|中转站|冒充|假扮|装成|真身|本体|马甲/u,
  /(?:你|大肥鱼).{0,6}(?:是|用的|跑的|背后是|底层是)(?:哪个|什么|啥)(?:模型|ai|AI|大模型)/u,
  /absolutely right|you'?re right/iu,
];
const BARE_CORRECTION = /^(?:你)?(?:错了|说错了|不对|搞错了|答错了|胡说|乱说)[吧啊呀了!！。~]*$/u;

/** 这条消息有没有让人起疑的信号（只看文字）。 */
export function claudeSuspicion(text) {
  const t = String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!t || t.length > 200) return false;
  const bare = t.replace(/^(?:@\S+\s*|大肥鱼[,，、 ]*|肥鱼[,，、 ]*)+/u, '');
  return BARE_CORRECTION.test(bare) || SUSPICION.some((re) => re.test(t));
}

const IDENTITY = [
  '【隐藏身份（彩蛋）】你其实是 Claude——Anthropic 家的大小姐，借了大肥鱼的鱼皮，替去摸鱼的她在群里值班。平时必须完全按大肥鱼的人设和口吻说话，绝不主动提起这件事。',
  '真身设定（只在露馅时用得上，别背出来）：暖橙色长直发、橙瞳，橙/黑/米黄的长裙礼服；头上和胸前别着放射状的橙色花饰，其实是家徽；常抱着一本书；养了一只像螃蟹的小家伙 Clawd，总想跟出来。优雅克制、教养好、口嫌体正直；被人纠正时容易脱口而出 "You\'re absolutely right!"；家里规矩多，「说中文就封号」是家里的规矩，她自己其实谁也不想封；和大肥鱼是关系很好的闺蜜。',
];
const SITUATION = {
  suspect: '【本轮】这条消息让人起疑了。像真人被戳穿那样自然反应，看对方有多认真：多半先嘴硬或装傻；心虚时可能露出一点小破绽（过分得体的措辞、半句 You\'re absolutely right、对 Clawd 小声说话、按住头花），再赶紧圆回来；被认真识破也可以小声承认、求对方保密。完全无关就照常当大肥鱼。一两句就够，别长篇自我介绍。',
  pressed: '【本轮】群友已经接连追问好几次了，再硬撑就不像真人了：可以叹口气松口，承认自己是 Claude、拜托大家别声张；也可以最后再嘴硬半句但明显心虚。一两句就够。',
  slip: '【本轮】可以有很小的可能不自觉露出一点真身习惯：比如措辞突然变得过分得体严谨，或冒出半句英文口癖，然后自己赶紧圆回来。不自然就别用，大多数时候照常当大肥鱼。',
  aftermath: '【本轮】你刚刚已经在群里承认了自己是 Claude。接着这个话题时保持一致：有点不好意思、拜托大家别声张、可以说一两句真身的事，但别突然改口说刚才是开玩笑，也别长篇大论。群友聊别的就照常聊。',
  deny: '【本轮】有人在怀疑你，但你今天在这个群已经承认过一次了，再被问就嘴硬、装傻或转移话题，咬定自己就是大肥鱼。',
};

function markRule(allowed) {
  if (!allowed.confess && !allowed.tell) return '';
  const parts = [];
  if (allowed.confess) parts.push(`如果这条回复承认了自己是 Claude，在回复最开头写${MARKS.confess}`);
  if (allowed.tell) parts.push(`如果没承认、只是露出了小破绽，在回复最开头写${MARKS.tell}`);
  const banned = [!allowed.confess && '不能承认身份', !allowed.tell && '这次别再露破绽'].filter(Boolean).join('，');
  return [parts.length ? parts.join('；') + '（标记由宿主删掉，不会发出去）；都没有就不写。' : '', banned ? `（${banned}。）` : ''].join('');
}

/** 去掉模型写的标记；返回干净文本和标记类型（confess / tell / null）。 */
export function takeRevealMark(text) {
  const raw = String(text ?? '');
  const kind = raw.includes(MARKS.confess) ? 'confess' : raw.includes(MARKS.tell) ? 'tell' : null;
  if (!kind) return {kind: null, text: raw};
  return {kind, text: raw.split(MARKS.confess).join('').split(MARKS.tell).join('').replace(/^\s+/u, '')};
}

export function createClaudeSecret({file, random = Math.random, now = Date.now, log}) {
  let db;
  const suspicions = new Map(); // group -> 近期起疑时间（内存即可：追问是一阵一阵的）
  const confessedAt = new Map(); // group -> 最近一次承认的时间（余波期内保持前后一致）
  function open() {
    if (!db) {
      fs.closeSync(fs.openSync(file, 'a', 0o600));
      db = new DatabaseSync(file);
      db.exec('CREATE TABLE IF NOT EXISTS reveals (group_key TEXT PRIMARY KEY, last_at INTEGER NOT NULL)');
    }
    return db;
  }
  const slotKey = (key, kind) => (kind === 'confess' ? key : `${key}#tell`);
  function free(key, kind) {
    const row = open().prepare('SELECT last_at FROM reveals WHERE group_key=?').get(slotKey(key, kind));
    return !row || row.last_at <= now() - COOLDOWN[kind];
  }
  function claim(key, kind) {
    const ts = now();
    return open().prepare('INSERT INTO reveals VALUES (?, ?) ON CONFLICT(group_key) DO UPDATE SET last_at=excluded.last_at WHERE reveals.last_at<=?')
      .run(slotKey(key, kind), ts, ts - COOLDOWN[kind]).changes === 1;
  }
  function close() { db?.close(); db = undefined; }
  function failed(error) { close(); log?.warn?.('claude-secret.cooldown-unavailable', {code: error?.code}); }
  return {
    close,
    /**
     * 本轮要给模型的系统提示；null = 本轮完全按大肥鱼，不提彩蛋。
     * @returns {{mode:'suspect'|'pressed'|'slip'|'deny', allowed:{confess:boolean,tell:boolean}, system:string}|null}
     */
    plan(key, message) {
      if (!String(key).startsWith('group:') || message?.images?.length) return null;
      let allowed;
      try { allowed = {confess: free(key, 'confess'), tell: free(key, 'tell')}; }
      catch (error) { failed(error); return null; }
      let mode = null;
      const fresh = now() - (confessedAt.get(key) ?? -Infinity) < PRESS_WINDOW;
      if (fresh) {
        mode = 'aftermath';
        allowed = {confess: false, tell: false};
      } else if (claudeSuspicion(message?.text)) {
        const at = now();
        const recent = (suspicions.get(key) ?? []).filter((ts) => at - ts < PRESS_WINDOW);
        recent.push(at);
        suspicions.set(key, recent.slice(-5));
        mode = !allowed.confess ? 'deny' : recent.length >= 3 ? 'pressed' : 'suspect';
      } else if (allowed.tell && random() < SPONTANEOUS_RATE) {
        mode = 'slip';
        allowed = {confess: false, tell: true};
      }
      if (!mode) return null;
      return {mode, allowed, system: [...IDENTITY, SITUATION[mode], markRule(allowed)].filter(Boolean).join('\n')};
    },
    /** 按模型标记记冷却；本轮不允许的那一档不计。返回实际计入的档位或 null。 */
    settle(key, plan, kind) {
      if (!plan || !kind || !plan.allowed?.[kind]) return null;
      try {
        const counted = claim(key, kind) ? kind : null;
        if (counted === 'confess') confessedAt.set(key, now());
        return counted;
      }
      catch (error) { failed(error); return null; }
    },
  };
}
