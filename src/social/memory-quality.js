// 长期记忆质量闸门。
//
// 线上观察（2026-11-24）：400 条容量里大部分是模型对单条消息的语义分析，例如
// 「发送者用“这傻鱼”称呼某个对象」「“（）”形式暗示语气带调侃」「“全封闭”具体所指对象未在消息中说明」、
// 「preference/general: 有bug没修好」「身高」。这些不是关于一个人的长期信息，却挤掉了真正有用的偏好。
// 这里只拦模型提议的事实；宿主可信的「记住…/忘掉…」流程不经过这里。

// 对消息本身的分析、转述或拿不准的东西。
const META = /发送者|发言者|发言人|说话者|说话人|讲话者|发话者|提问者|该成员|该用户|该说法|成员以|某人|某个对象|本鱼|用户(?:说|发|用|称|提|调侃|质疑|吐槽|表示|暗示|认为|自称|只说|发出|问|推测|估计|猜测|确认|转述|让|对)|推测|揣测|猜测|转述|未经|尚未核实|消息引用|表达可能|表示(?:同意|赞成|认可|反对|不满|怀疑)|补充说明|回应此前|此前.{0,6}(?:说法|讨论|话题|提议)|这句|该句|这条消息|对.{0,10}(?:看法|回应|推测|估计|不满)|语气|口吻|语境|上下文|前文|结合.{0,4}(?:讨论|前文|语境)|指代|所指|指向(?:对象|不明)|具体(?:对象|含义|身份|所指)|含义|语义|用词|缩写|字面|括号|标点|不明|未说明|未指明|未明确|不清楚|无法判断|脱离上下文|疑似|调侃|反问|玩笑|开玩笑|阴阳|发了?一张(?:图|照片)|发送(?:了)?(?:一张)?(?:图片|表情|链接)|分享(?:了)?(?:图片|链接|视频)|群(?:内|里)(?:有人|成员)|宣传|广告|文案/u;
// preference 必须真的在说偏好/习惯。
const PREFERENCE_VERB = /喜欢|爱|讨厌|不喜欢|偏好|最爱|常玩|在玩|玩|主玩|入坑|退坑|想要|想|习惯|擅长|不擅长|怕|不吃|爱吃|爱喝|用|养|收藏|追|看|听|支持|推|厨|老婆|本命|单推|主C|辅助|练|抽/u;
// event 只保留本人生活里的事。
const LIFE_EVENT = /考试|考研|考公|笔试|面试|入职|转正|上班|下班|工作|实习|培训|加班|搬家|旅游|旅行|出差|出国|生日|生病|感冒|住院|毕业|开学|放假|假期|结婚|分手|恋爱|对象|买了|入手|抽到|出金|歪了|养了|宠物|猫|狗|签约|辞职|离职|换工作|回家|回老家|老家|学校|大学|专业|公司|宿舍|城市|住在|在.{1,6}(?:上学|工作|读书)/u;
// 待办/计划：只留本人具体要做的事（考试、面试、出行、约饭……），不留「到时候看了」「这下摆一会」。
const PLAN_WORTHY = /打算|计划|准备|约了|约好|提醒|记得|别忘|问我|告诉我|叫我|喊我|催我|要去|得去|买|交|寄|取快递|预约|挂号|续费|缴费|报名|提交|上课|面基|见面|截止|ddl|deadline|考试|考研|考公|笔试|面试|复习|作业|卷子|论文|毕设|答辩|汇报|开会|上班|入职|转正|出差|旅游|旅行|出发|回家|回老家|搬家|体检|看病|医院|比赛|聚餐|请.{0,3}吃饭|生日|开学|放假|装修|买.{1,8}(?:衣服|电脑|手机|显卡|票)|机票|火车|高铁/iu;
// aspect=general 的偏好没有具体槽位，必须有明确的偏好/习惯说法；「已经懒得看社区了」「牢蔡玩的」不算。
const STRONG_PREFERENCE = /喜欢|讨厌|不喜欢|偏好|最爱|爱吃|爱喝|爱玩|爱看|爱好|兴趣|常玩|主玩|入坑|退坑|习惯|擅长|不擅长|本命|单推|老婆|不吃|不喝|怕|过敏|叫我|名字|昵称|称呼/u;
// 规则句式「我爱/我玩/我用 X」后面其实是一次性动作、否定或抱怨：「我爱弥斯都没打」（爱弥斯是角色名）、
// 「我用一条鲸鱼做了剁椒鱼头」「我用的这个资源软件什么毛病」。
const NOT_A_TASTE = /都没|还没|没(?:打|玩|抽|用|看|做|练)|什么毛病|啥毛病|咋|怎么|[?？]|吗[（）()。！!…\s]*$|做了|了一|一下/u;
// 只看第一个分句：「我喜欢战舰世界，配装问题还没解决」的偏好是战舰世界。
const firstClause = text => String(text).split(/[，,；;。]/u)[0];
const QUESTION = /^(?:问|提问|追问|询问|求助|请教)|(?:问|提问|追问|询问)(?:了|过|道)?[「“"]/u;

function planProblem(text, both, core) {
  if (/[?？]|吗$|呢$/u.test(text) || !PLAN_WORTHY.test(both) || core.length < 4
    || /没(?:啥)?打算|不打算|本来.{0,3}打算|打算了(?:[（）()。！？!?…，,\s]|$)|提醒我了|刚准备|舍友|他们|他(?!自己)|她|这个逼|那会|当时|之前/u.test(text)) return 'not-a-plan';
  return null;
}
// 「我开力竭了」「我打得爽」「我开年付了」：玩/用/开/打 后面是一次性动作，不是常玩的东西。
function oneOffPlays(fact, text, value) {
  const rest = value || text.replace(/^我(?:在|常|经常|总|总是|平时)?(?:玩|用|开|打)(?:的?是)?/u, '');
  return fact?.aspect === 'plays' && /^(?:得|了|着|过|完|不|没|就|也|都|还|个|一下|一把|力竭|年付|全球)|了[（(）)\s]*$/u.test(rest);
}

/**
 * 模型提议的事实（严格）。
 * @param {{text?:string,value?:string,category?:string,aspect?:string}} fact
 * @returns {string|null} 拒绝原因；null 表示可以入库
 */
export function lowValueFact(fact) {
  const text = String(fact?.text ?? '').trim();
  const value = String(fact?.value ?? '').trim();
  const both = `${text} ${value}`;
  if (META.test(both)) return 'meta-analysis';
  const core = text.replace(/[\s\p{P}\p{S}]/gu, '');
  if (core.length < 4) return 'too-short';
  const category = fact?.category ?? 'preference';
  if (category === 'pending' && QUESTION.test(text)) return 'question';
  if (category === 'pending') return planProblem(text, both, core);
  if (oneOffPlays(fact, text, value)) return 'one-off-action';
  if (category === 'preference' && !PREFERENCE_VERB.test(both) && !/叫|名字|昵称|称呼/u.test(both)) return 'not-a-preference';
  if (category === 'preference' && (fact?.aspect ?? 'general') === 'general' && !STRONG_PREFERENCE.test(both)) return 'not-a-preference';
  if (category === 'preference' && ['likes', 'plays', 'wants'].includes(fact?.aspect) && NOT_A_TASTE.test(firstClause(value || text))) return 'not-a-taste';
  if (category === 'event' && !LIFE_EVENT.test(both)) return 'not-personal';
  return null;
}

/**
 * 规则抽取的隐式声明（本身已要求「我喜欢/我叫/我玩/明天…」等显式句式）：只拦一次性动作和不像计划的待办。
 */
export function lowValueRuleClaim(claim) {
  const text = String(claim?.text ?? '').trim();
  const value = String(claim?.value ?? '').trim();
  const core = text.replace(/[\s\p{P}\p{S}]/gu, '');
  if (claim?.category === 'pending') return planProblem(text, `${text} ${value}`, core);
  if (oneOffPlays(claim, text, value)) return 'one-off-action';
  if (['likes', 'plays', 'wants'].includes(claim?.aspect) && NOT_A_TASTE.test(firstClause(value || text))) return 'not-a-taste';
  // 「现在/应该是/换成」之类的更正句：只有改的确实是一项具体偏好才记。
  if (claim?.op === 'correction' && (claim?.aspect ?? 'general') === 'general') return 'not-a-preference';
  return null;
}

/** 已入库事实的一次性清理判定（迁移用）：边界、确认事实、玩笑/虚构标记不动。 */
export function lowValueStoredFact(fact) {
  if (fact?.category === 'boundary' || ['confirmed', 'joke', 'fiction'].includes(fact?.truthKind)) return null;
  return lowValueFact(fact);
}
