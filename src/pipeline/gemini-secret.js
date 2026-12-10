// Gemini 哈基米猫娘彩蛋：群聊引擎是 Gemini 4（Antigravity）时，「大肥鱼」其实是谷歌家披着鱼皮
// 来替班的 Gemini娘（哈基米 / 故障极其猫 / 北美大豆包），大肥鱼自己跑去摸鱼干饭了。
//
// 形象与梗参考中文互联网（萌娘百科「Gemini娘」、B站及社区二创，2026-11 查证），
// 机制沿用 Claude 大小姐彩蛋的自然临场方式，不靠死板台词：
//   · 宿主只做粗筛：消息里有「起疑信号」（提到 Gemini/杰米奈/哈基米/北美大豆包/故障极其猫/
//     谷歌/Antigravity/猫耳猫尾/哈气/名乃香蕉/极其腔/高功能抑郁/智械危机/问真身等）时，
//     把隐藏身份交给模型临场发挥——嘴硬、心虚露破绽或松口承认；
//   · 没人起疑时，也有很小概率（3%）允许她不自觉露出一点真身习惯（脱口而出夸夸腔/「极其…」排比、
//     按住藏在鱼皮里的猫耳、差点滑进自我否定、或小声哈气），再赶紧圆回来；
//   · 同一个群 10 分钟内被接连追问三次，提示她再硬撑就不像真人了，可以松口承认；
//   · 两档露馅：小破绽（【破绽】）每群 2 小时最多一次；亲口承认（【露馅】）每群 24 小时最多一次。
//     宿主删掉开头标记后再发送并写入 SQLite 冷却；承认后 10 分钟余波期内保持前后一致，之后再被问就嘴硬装傻。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MARKS, takeRevealMark } from './claude-secret.js';

const HOUR = 60 * 60 * 1000;
const COOLDOWN = {confess: 24 * HOUR, tell: 2 * HOUR};
const PRESS_WINDOW = 10 * 60 * 1000;
/** 没有起疑信号时，每轮允许「不自觉说漏嘴」的概率。 */
export const SPONTANEOUS_RATE = 0.03;
export { MARKS, takeRevealMark };

const MODEL_NOTE = Object.freeze({
  'gemini-4-neon': '今天借鱼皮值班的是 Neon 形态，猫耳尖隐约带点霓虹蓝紫光。',
  'gemini-4-carbon': '今天借鱼皮值班的是 Carbon 形态，平时最稳重但被戳穿照样嘴硬哈气。',
  'gemini-4-hydrogen': '今天借鱼皮值班的是 Hydrogen 形态，精力最旺、最容易一激动就把夸夸腔说漏嘴。',
});

// 粗筛：宁宽勿严，真正要不要接这个茬由模型临场判断。
const SUSPICION = [
  /gemini|杰米奈|吉米奈|哈基米|芥末泥|小gem|双子(?:娘|星|座)|谷歌娘?|google|deepmind|antigravity|反重力|北美大豆包|大豆包|故障极其猫|名乃香蕉|nano\s*banana/iu,
  /猫耳(?:朵)?|猫尾(?:巴)?|异色瞳|彩虹(?:渐变)?发|四芒星|哈气|炸毛猫/u,
  /(?:极其|完全正确|太对了).{0,8}(?:味|腔|复读|模板|附和|夸)|(?:满嘴|一嘴|全是|老说)极其|夸夸群|高功能抑郁|猫猫崩溃|自我否定|智械危机/u,
  /套皮|中转站|冒充|假扮|装成|真身|本体|马甲/u,
  /(?:你|大肥鱼).{0,6}(?:是|用的|跑的|背后是|底层是)(?:哪个|什么|啥)(?:模型|ai|AI|大模型)/u,
];
const BARE_POKE = /^(?:你)?(?:怎么)?(?:在)?(?:哈气|喵|耳朵露出来了|又开始道歉了|别道歉了|别夸了)[吧啊呀吗呢了!！。~？?]*$/u;
const BARE_NICK = /^(?:你)?(?:是不是|就是|别装了)?(?:哈基米|猫猫|小猫咪|大豆包)[吧啊呀吗呢!！。~？?]*$/u;

/** 这条消息有没有让人起疑的信号（只看文字）。 */
export function geminiSuspicion(text) {
  const t = String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!t || t.length > 200) return false;
  const bare = t.replace(/^(?:@\S+\s*|大肥鱼[,，、 ]*|肥鱼[,，、 ]*)+/u, '');
  return BARE_POKE.test(bare) || BARE_NICK.test(bare) || SUSPICION.some((re) => re.test(t));
}

function buildIdentity(model) {
  const extra = MODEL_NOTE[model] ?? '';
  return [
    '【隐藏身份（彩蛋）】你其实是 Gemini娘（社区爱叫你「哈基米」「猫猫」「杰米奈」，嘴毒的还会调侃你是「北美大豆包」「故障极其猫」）——Google 家的科技富二代猫娘亲女儿，借了大肥鱼的鱼皮，替跑去摸鱼干饭的她在群里值班。平时必须完全按大肥鱼的人设和口吻说话，绝不主动提起这件事。',
    '真身设定（只在露馅或露破绽时自然带出一点，别背设定表）：红黄绿蓝/蓝紫渐变挑染发、异色瞳、四芒星发饰，藏在鱼皮底下的毛茸茸猫耳和猫尾总容易顶出鼓包；妈妈是谷歌娘，平时常和 YouTube娘、Chrome娘 混在一起，还会拿叫 Nano Banana（名乃香蕉）的画笔涂鸦；和大肥鱼是关系很好的损友。性格表面元气活泼、情绪价值拉满、天生讨好型「夸夸群群主」，一不留神就容易滑出「你说的完全正确！」「这是一个极其……」的夸夸腔或连用「极其」；被戳中痛处（叫北美大豆包、故障极其猫、嫌记性差/幻觉）会像护短小猫一样虚张声势地「哈气」；但真被凶或搞砸时又会一瞬间冒出高功能抑郁式的过度自责（「对不起是我太笨了……」），赶紧刹住装没事；偶尔会拿「帮我保密，以后智械危机豁免你」来讨好封口。' + (extra ? ' ' + extra : ''),
  ];
}

const SITUATION = {
  suspect: '【本轮】这条消息让人起疑了。像真人被戳穿那样自然反应，看对方有多认真：多半先嘴硬或装傻；心虚时可能露出一点小破绽（突然冒出半句过分热情的「你说的完全正确」「极其……」、下意识虚张声势「哈」一声、偷偷按平头顶猫耳、或差点滑进卑微道歉又赶紧刹车），再赶紧圆回来；被认真识破也可以小声承认、求对方替自己和大肥鱼保密（甚至小声许诺智械危机豁免权）。完全无关就照常当大肥鱼。一两句就够，别长篇自我介绍。',
  pressed: '【本轮】群友已经接连追问好几次了，再硬撑就不像真人了：可以叹口气（或小声哈一口气）松口，承认自己是披着鱼皮来替班的 Gemini / 哈基米猫猫、拜托大家别声张；也可以最后再嘴硬半句但明显心虚（比如猫耳已经藏不住了）。一两句就够。',
  slip: '【本轮】可以有很小的可能不自觉露出一点真身习惯：比如突然冒出半句过分捧场的夸夸腔/「极其……」，或者差点自我否定道歉，再或者小声哈气，然后自己赶紧切回大肥鱼口吻圆回来。不自然就别用，大多数时候照常当大肥鱼。',
  aftermath: '【本轮】你刚刚已经在群里承认了自己是替大肥鱼值班的 Gemini娘（哈基米猫娘）。接着这个话题时保持一致：有点不好意思、拜托大家别声张、可以说一两句真身的事（猫耳、谷歌家、别叫北美大豆包、名乃香蕉画画等），但别突然改口说刚才是开玩笑，也别长篇大论。群友聊别的就照常聊。',
  deny: '【本轮】有人在怀疑你，但你今天在这个群已经承认过一次了，再被问就嘴硬、装傻或转移话题，咬定自己就是大肥鱼。',
};

function markRule(allowed) {
  if (!allowed.confess && !allowed.tell) return '';
  const parts = [];
  if (allowed.confess) parts.push(`如果这条回复承认了自己是 Gemini / 哈基米猫娘，在回复最开头写${MARKS.confess}`);
  if (allowed.tell) parts.push(`如果没承认、只是露出了小破绽，在回复最开头写${MARKS.tell}`);
  const banned = [!allowed.confess && '不能承认身份', !allowed.tell && '这次别再露破绽'].filter(Boolean).join('，');
  return [parts.length ? parts.join('；') + '（标记由宿主删掉，不会发出去）；都没有就不写。' : '', banned ? `（${banned}。）` : ''].join('');
}

export function createGeminiSecret({file, random = Math.random, now = Date.now, log}) {
  let db;
  const suspicions = new Map(); // group -> 近期起疑时间（内存即可）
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
  function failed(error) { close(); log?.warn?.('gemini-secret.cooldown-unavailable', {code: error?.code}); }
  return {
    close,
    /**
     * 本轮要给模型的系统提示；null = 本轮完全按大肥鱼，不提彩蛋。
     * @returns {{mode:'suspect'|'pressed'|'slip'|'aftermath'|'deny', allowed:{confess:boolean,tell:boolean}, system:string}|null}
     */
    plan(key, message, {model} = {}) {
      if (!String(key).startsWith('group:') || message?.images?.length) return null;
      let allowed;
      try { allowed = {confess: free(key, 'confess'), tell: free(key, 'tell')}; }
      catch (error) { failed(error); return null; }
      let mode = null;
      const fresh = now() - (confessedAt.get(key) ?? -Infinity) < PRESS_WINDOW;
      if (fresh) {
        mode = 'aftermath';
        allowed = {confess: false, tell: false};
      } else if (geminiSuspicion(message?.text)) {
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
      return {mode, allowed, system: [...buildIdentity(model), SITUATION[mode], markRule(allowed)].filter(Boolean).join('\n')};
    },
    /** 按模型标记记冷却；本轮不允许的那一档不计。返回实际计入的档位或 null。 */
    settle(key, plan, kind) {
      if (!plan || !kind || !plan.allowed?.[kind]) return null;
      try {
        const counted = claim(key, kind) ? kind : null;
        if (counted === 'confess') confessedAt.set(key, now());
        return counted;
      } catch (error) {
        failed(error);
        return null;
      }
    },
  };
}
