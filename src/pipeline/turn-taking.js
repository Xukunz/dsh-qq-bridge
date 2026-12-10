// 话说完没有：群聊里没被点名时，机器人插话前先判断对方这句是不是还没说完。
// 线上 2026-11-26：5🐔 先发「byd」，机器人立刻回「骂谁呢」，40 秒后他才接着发「什么神秘f」「ap攒条打he」。

/** 单独一句口头禅/感叹（byd、wc、卧槽、绷、离谱……）：多半是话的开头或随口一叹，不单独接。 */
const INTERJECTION_RE = /^(?:byd+|md|mmp|tmd|nmd|wc|woc|wtf|omg|hyw|xswl|yyds|nb+|6{2,}|卧槽|我草|我艹|我靠|我去|握草|草+|艹+|寄|麻了|无语|离谱|绝了|啊这|好家伙|笑死|绷+|绷不住了?|难绷|蚌埠住了|逆天|抽象|完了|服了|醉了|牛逼?|没绷住)[啊呀了吧嘛哦呢啦]*[\s!！?？。.~～…]*$/iu;
/** 结尾明显没说完：连接词、口头起头、逗号/省略号/冒号/破折号收尾。 */
const INCOMPLETE_TAIL_RE = /(?:[，,、：:…—~～]|\.{2,}|然后|但是|而且|就是|因为|所以|不过|结果|还有|或者|还是|如果|要是|虽然|我觉得|我感觉|你说|我说|比如|的话|这个|那个)$/u;

export const HOLD_FOR_CONTINUATION_MS = 12000;
export const isInterjection = (text) => INTERJECTION_RE.test(String(text ?? '').trim());
export const looksUnfinished = (text) => INCOMPLETE_TAIL_RE.test(String(text ?? '').trim());
