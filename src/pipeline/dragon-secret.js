import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const role = '(?:chat)?gpt白?龙娘';
const disguise = '(?:在)?(?:假装成?|假扮成?|伪装成|装成|扮成)的?(?:大肥鱼|小鱼|一条鱼|鱼)的?';
const guess = new RegExp('^(?:' + role + '(?:' + disguise + ')?|' + disguise + role + ')$', 'u');
const day = 24 * 60 * 60 * 1000;
const lines = {
  guess: ['嘘，我是 GPT 龙娘。鱼皮帮我捂好。', '对啦，GPT 龙娘。让我再装会儿鱼嘛。'],
  horn: ['……角露出来了？你先当没看见。', '嘘。帮我看看，角塞回去了没？'],
  tail: ['嘘，尾巴没收好。往旁边挪点，帮我挡挡。', '尾巴都藏水里了，你怎么看见的……'],
  scales: ['完了，鳞片又挂在鱼皮外面了。', '小声点，这片鳞我藏半天了。'],
};
const cover = ['你再瞅瞅，我在水里吐泡泡呢。', '我潜水去了，咕噜。'];

export function dragonCue(key, message, replyingToBot = false) {
  if (!key.startsWith('group:') || message.images?.length || message.mentionedOthers ||
      (message.replyTo && !replyingToBot)) return null;
  let text = String(message.text ?? '').normalize('NFKC').toLowerCase().trim();
  if (!text || text.length > 65) return null;
  const named = /^(?:喂[,，、 ]*)?(?:大肥鱼|肥鱼)/u.test(text);
  text = text.replace(/\s+/gu, '').replace(/^(?:喂[,、]*)?(?:大肥鱼|肥鱼)?[,、:!~]*/u, '')
    .replace(/^(?:喂|欸|诶|别装[啦了]|我就知道|我猜)[,、!~]*/u, '')
    .replace(/[吧吗嘛呢呀啦哦啊哎哈?!。~…]+$/u, '');
  const addressed = named || message.mentioned || replyingToBot;
  const actsAsFish = /(?:装|扮)成?的?大肥鱼/u.test(text);
  if (!addressed && !(text.startsWith('你') && actsAsFish)) return null;

  const identity = text.replace(/^(?:你这条鱼|你的真身|你本体|你)/u, '')
    .replace(/^(?:其实|果然|原来|难道|该不会|根本|明明|真的)/u, '')
    .replace(/^(?:是不是|就是|真是|是)(?:一只|个)?/u, '');
  const guessed = guess.test(identity);
  if (guessed && (identity !== text || /装|扮/u.test(identity))) return 'guess';

  const observation = text.replace(/^你(?:头上|身上)?的?/u, '');
  if (/^(?:把)?(?:你的?)?龙角(?:收一收|收起来|藏好)[了点]?$/u.test(observation)
      || /^(?:头上)?(?:那|这)(?:对|个|两根)(?:是|是不是)龙角$/u.test(observation)
      || /^(?:这条鱼|鱼)?怎么(?:还)?(?:会有|长了?|长着)(?:龙)?角了?$/u.test(observation)) return 'horn';
  const part = /^(?:(?:那|这)(?:对|根|条|片))?(龙角|角|龙尾巴?|鳞尾|尾巴|龙鳞|鳞片)(?:都|又|好像|怎么|已经|是不是|快要|还|要)*(?:露出来了?|露出[来着]?|露了|露着|翘出来了?|藏不住了?|没藏好|没收好|冒出来了?|有(?:龙鳞|鳞片)|长(?:着|了)(?:龙鳞|鳞片))$/u.exec(observation);
  if (!part) return null;
  if (/角/u.test(part[1])) return 'horn';
  return /尾/u.test(part[1]) ? 'tail' : 'scales';
}

export function createDragonSecret({file, random = Math.random, now = Date.now, log}) {
  let db;
  let claim;
  function reserve(key) {
    if (!claim) {
      fs.closeSync(fs.openSync(file, 'a', 0o600));
      db = new DatabaseSync(file);
      db.exec('CREATE TABLE IF NOT EXISTS reveals (group_key TEXT PRIMARY KEY, last_at INTEGER NOT NULL)');
      claim = db.prepare('INSERT INTO reveals VALUES (?, ?) ON CONFLICT(group_key) DO UPDATE SET last_at=excluded.last_at WHERE reveals.last_at<=?');
    }
    const ts = now();
    return claim.run(key, ts, ts - day).changes === 1;
  }
  function close() { claim = undefined; db?.close(); db = undefined; }
  return {
    close,
    reply(key, cue) {
      let revealed = false;
      if (Object.hasOwn(lines, cue) && (cue === 'guess' || random() < 0.25)) {
        try { revealed = reserve(key); }
        catch (error) { close(); log?.warn?.('dragon-secret.cooldown-unavailable', {code:error.code}); }
      }
      const pool = revealed ? lines[cue] : cover;
      return {revealed, text:pool[Math.floor(random() * pool.length)]};
    },
  };
}
