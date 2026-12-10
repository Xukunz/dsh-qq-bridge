// 控制台页面组装：把同目录的 page.html / style.css / client.js 读成**自包含** HTML。
//
// 约束（spec 2026-10-29-console-v2-design §视觉与交互）：
//   · 不新增任何匿名静态资源入口：样式/脚本全部内联进 HTML；
//   · 不依赖 CDN/外部字体/图片，图标全部内联 SVG；
//   · 页面字符串在模块加载时组装一次，server.js 只保留原有 CONSOLE_PAGE 导出，
//     鉴权/API handler 完全不变。
//   · 客户端脚本是普通（非 module）脚本，p6 CONSOLE-00 用 vm.Script 直接校验语法。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONSOLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STYLE_SLOT = '__CONSOLE_STYLE__';
const SCRIPT_SLOT = '__CONSOLE_SCRIPT__';

function readLocal(name) {
  return readFileSync(path.join(CONSOLE_DIR, name), 'utf8');
}

/** 组装自包含页面 HTML（导出便于测试断言 CONSOLE_PAGE 与其一致）。 */
export function assembleConsolePage() {
  const template = readLocal('page.html');
  const style = readLocal('style.css');
  const script = readLocal('client.js');

  for (const [slot, content, name] of [
    [STYLE_SLOT, style, 'style.css'],
    [SCRIPT_SLOT, script, 'client.js'],
  ]) {
    if (!template.includes(slot)) throw new Error(`console page.html 缺少占位符 ${slot}`);
    // split/join：不解释 replacement 里的 $& / $' 等特殊序列
    if (template.split(slot).length !== 2) throw new Error(`console page.html 占位符 ${slot} 必须恰好出现一次`);
    if (content.includes(slot)) throw new Error(`${name} 不得包含占位符 ${slot}`);
  }
  // 内联脚本里的字面量 </script> 会提前截断整页（旧模板字符串事故的同类风险）。
  if (/<\/script/i.test(script)) {
    throw new Error('client.js 不得包含字面量 </script>（会被 HTML 解析器截断）');
  }
  if (script.includes('<!--')) {
    throw new Error('client.js 不得包含 HTML 注释起始标记 <!--（经典脚本的解析兼容问题）');
  }

  return template.split(STYLE_SLOT).join(style).split(SCRIPT_SLOT).join(script);
}

/** 供 server.js 原样导出的自包含页面（保持 CONSOLE_PAGE 导出兼容）。 */
export const CONSOLE_PAGE = assembleConsolePage();
