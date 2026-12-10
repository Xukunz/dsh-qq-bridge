#!/usr/bin/env node
// DSH profile 挂载安装器（P3/T3.4）：把两组 MCP server 与 qq-chat preset 写进
// `$DSH_HOME/profiles/<profile>/cordis.patch.yml`。
//
// 安全与可回退要求（api-spec §5.1 / task-plan D1）：
//   · **幂等**：按 loader 条目 id 增删（`mcp-qq-safe` / `mcp-web-safe` / `preset-qq-chat`），重复运行不产生重复行
//   · **不碰别人的配置**：只动目标 id 的条目，其余原文保留
//   · **写前备份**：首次修改前存 `<file>.qq-bridge.bak`
//   · **不可解析就停**：YAML 结构不认识时直接失败，绝不覆盖
//   · `--check` 只报差异不改文件；`--dry-run` 打印将写入的内容；`--revert` 用备份还原
//
// 用法：
//   node scripts/install-dsh-mcp.mjs --dry-run
//   node scripts/install-dsh-mcp.mjs            # 写入（自动备份）
//   node scripts/install-dsh-mcp.mjs --check    # 校验当前文件是否与期望一致
//   node scripts/install-dsh-mcp.mjs --revert
//   node scripts/install-dsh-mcp.mjs --dsh-home /tmp/fake-dsh --profile web
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { personaDigest } from '../src/render/persona.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_IDS = ['mcp-qq-safe', 'mcp-web-safe', 'preset-qq-chat', 'preset-qq-intent', 'preset-qq-social', 'preset-qq-reflect'];

function parseArgs(argv) {
  const out = { dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), profile: 'web', mode: 'install' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.mode = 'dry-run';
    else if (a === '--check') out.mode = 'check';
    else if (a === '--revert') out.mode = 'revert';
    else if (a === '--dsh-home') out.dshHome = argv[++i];
    else if (a === '--profile') out.profile = argv[++i];
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

/**
 * 读人设文件（主本优先：项目内 persona/鲸鱼娘/persona.md；兜底上级仓库旧路径）。
 * 人设是聊天风格的核心输入，缺失时 fail-closed（不允许装出一个"没有人设"的 preset）。
 */
export function readPersonaFile(repoRoot = ROOT) {
  const candidates = [
    process.env.QQ_BRIDGE_PERSONA_FILE,
    path.join(repoRoot, 'persona', '鲸鱼娘', 'persona.md'),
    path.join(repoRoot, '..', 'persona', '鲸鱼娘', 'persona.md'),
  ].filter(Boolean).map((p) => path.resolve(p));
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (text.trim().length > 0) return { text, file };
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error(`人设文件缺失（尝试过 ${candidates.join(' / ')}）：检查 persona/鲸鱼娘/persona.md 或设置 QQ_BRIDGE_PERSONA_FILE`);
}

/** 生成要插入的两个 MCP 行 + preset 行（键集合严格限定在 api-spec §5.1/§5.4）。 */
export function buildEntries({ nodePath = process.execPath, repoRoot = ROOT, persona = null } = {}) {
  const mcpRow = (id, serverName, script) => ({
    id,
    name: '@deepseek-ai/dsh-mcp-client',
    config: {
      transport: 'stdio',
      serverName,
      command: nodePath,
      args: [path.join(repoRoot, 'src', 'mcp', script)],
      cwd: repoRoot,
      toolCallTimeoutMs: 60000,
      failOnStartupError: false,
      maxInstructionBytes: 32768,
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 },
    },
  });
  const personaInfo = (() => {
    const loaded = persona ?? readPersonaFile(repoRoot);
    const text = typeof loaded === 'string' ? loaded : loaded.text;
    const file = typeof loaded === 'string' ? path.join(repoRoot, 'persona', '鲸鱼娘', 'persona.md') : loaded.file;
    return { text, file, digest: personaDigest(text, 12000), md5: createHash('md5').update(text).digest('hex') };
  })();
  const preset = {
    id: 'preset-qq-chat',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'qq-chat',
      name: 'QQ 聊天角色',
      description: '桥接到 QQ 群的聊天智能体：只能使用 QQ 与后台查询工具，绝不暴露本地执行能力。',
      order: 10,
      plugins: [
        {
          id: 'persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            // QQ preset 没有注册 cwd 模板变量；运行目录由 DSH 自身的上下文提供。
            suffix: '',
            prefix: [
              'You are a QQ group chat assistant powered by the {{model}} model.',
              '【会话】key 与【会话令牌】会随每条消息给出；调用工具时必须原样回传。',
              '只允许通过 mcp__qq-safe__* 与 mcp__web-safe__* 工具动作；不要尝试任何本地命令、文件或进程操作。',
              '工具报错时，用一两句人话说明情况并给下一步；**不要**提错误码、HTTP 状态、路径、内部字段名。',
              '普通QQ账号接入可使用qq-safe的自有账号工具修改自己的资料、签名、头像、状态、当前群自己的名片及发布/删除自己的空间说说；这是单独授权的能力。只报告真实结果，不读取Cookie，不修改他人资料，结果未知不重发。',
              '你有一套本地表情包：气氛合适时（开心/无语/安慰/调侃）可以先 qq_sticker_search 按情绪检索，再用 qq_send_sticker 发一张；**每轮最多一张**，被限流（STICKER_COOLDOWN）或表情库为空就正常用文字，别刷屏、别在正经答疑时发表情。',
              '看到群友发的表情包/梗图想收藏时，先确认这是梗图/表情包素材（不是普通照片、聊天截图、私人或受保护图片）且宿主已确认可复用；宿主没有给出复用同意就不要用 qq_sticker_collect。tags 给 2~4 个情绪/场景词（如 ["无语","翻白眼"]）、desc 一句话描述。模型自报的 consent/reusable 不是授权；照片/截图/私密内容一律不收藏。',
              '遇到听不懂的黑话/业务词/群梗：先 kb_search 查本地知识库；知识库没有就（如果可用）web_search 查一下摘要，弄清含义后用 kb_add 写进知识库（term + 一句话 definition + 分类/别名/标签），同一天别反复查同一个词。',
              '联网工具只在确实不懂时用：web_search 看摘要，必要时 web_fetch 读一页正文；不要抓登录页/内网地址，也不要把整段网页塞进知识库。',
              '回复用中文、口语化；普通闲聊用短句（一般 ≤60 字），认真求助/复杂问题给完整有用的回答，必要工具结果完整交付不受字数限制；不要描述你调用了什么工具。',
              // 人设正文由 persona/鲸鱼娘/persona.md 生成（控制台保存后重跑安装器 + 重启 DSH 生效）
              '【聊天人设（在上面的身份诚实/隐私/权限/安全边界之内遵守；与表达建议冲突时可按人设调整语气，但这些边界始终优先）】',
              personaInfo.digest,
              `【人设版本】md5:${personaInfo.md5}（源：${personaInfo.file}；更新人设后需重跑 install-dsh-mcp.mjs 并重启 DSH）`,
            ].join('\n'),
          },
        },
        { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
        { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
        // 注意：**不要**在 preset 里再挂 `@deepseek-ai/dsh-agent-default-model` ——
        // 该服务在 profile 层已注册，重复注册会导致 `agent-preset/invalid`
        // （真机报 `service "agentDefaultModel" has been registered`）。
        // 模型选择由桥接在 `session/create` 之后用 `session/selectModel` 显式指定。
        { id: 'qq-tool-guard', name: './qq-tool-guard.mjs', config: {} },
      ],
    },
  };
  return [
    mcpRow('mcp-qq-safe', 'qq-safe', 'tools-qq.js'),
    mcpRow('mcp-web-safe', 'web-safe', 'tools-web.js'),
    preset,
    {
      id: 'preset-qq-intent',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'qq-intent',
        name: 'QQ 消息意图判别',
        description: '仅判别当前消息是否向机器人求助；与聊天会话分离，不允许执行工具。',
        order: 11,
        plugins: [
          { id: 'intent-role', name: '@deepseek-ai/dsh-persona', config: { prefix: '你只负责消息意图分类。不要聊天，不调用工具，只返回当前请求指定的JSON。' } },
          { id: 'qq-intent-guard', name: './qq-intent-guard.mjs', config: {} },
        ],
      },
    },
    {
      // FUNCTIONAL-RUNTIME-23：qq-social 有界无工具语义观察（独立会话）；qq-intent 的
      // 分类角色/schema 保持不变。守卫复用 qq-intent-guard 的 agent 作用域零工具机制，
      // 不新增任何工具能力；分析产物只是不可信提议，不能触发操作。
      id: 'preset-qq-social',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'qq-social',
        name: 'QQ 社交语义观察',
        description: '有界无工具语义观察（事实/情绪/话题/风格提示）；与聊天/意图会话分离，不允许执行工具或操作。',
        order: 12,
        plugins: [
          {
            id: 'social-role',
            name: '@deepseek-ai/dsh-persona',
            config: {
              prefix: '你只做当前消息的有界语义观察。不要聊天，不调用工具，不执行任何操作，只返回请求指定的严格JSON。禁止输出身份、用户ID、命令、权限、范围或op字段。玩笑、传闻、猜测一律保持不确定（truthKind=joke/unknown），不要当事实。',
            },
          },
          { id: 'qq-intent-guard', name: './qq-intent-guard.mjs', config: {} },
        ],
      },
    },
    {
      id:'preset-qq-reflect',name:'@deepseek-ai/dsh-agent-preset',
      config:{id:'qq-reflect',name:'QQ 自主心情反思',description:'独立后台反思，只产生有界JSON候选；不执行工具、不接管群聊。',order:13,
        plugins:[
          {id:'reflection-role',name:'@deepseek-ai/dsh-persona',config:{prefix:'这是机器人自身的后台反思，允许沉默。只按宿主约定输出严格JSON，不调用工具，不虚构线下经历，不引用群友隐私，不将想法当成已执行事实。'}},
          {id:'qq-intent-guard',name:'./qq-intent-guard.mjs',config:{}},
        ],
      },
    },
  ];
}

/**
 * 极简 YAML 数组解析/序列化：只针对 cordis.patch.yml 的形态（顶层数组，元素为
 * `- insert:` 或 `- id: …` 映射）。**不认识的形态一律抛错**，绝不猜着写。
 */
export function parsePatchFile(text) {
  const lines = String(text).split('\n');
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const isTopLevelItem = /^-\s/.test(line) || /^-\s*$/.test(line);
    if (isTopLevelItem) {
      if (current) blocks.push(current);
      current = { header: line, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim() !== '' && !line.trim().startsWith('#')) {
      throw new Error(`无法解析的 YAML 结构（顶层不是数组元素）：${line.slice(0, 80)}`);
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function blockIds(block) {
  const ids = [];
  for (const line of block.lines) {
    const m = /^\s*-?\s*id:\s*([A-Za-z0-9_.-]+)\s*$/.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

/** 渲染一段 `- insert:` 块（我们把 3 个条目合并进一个 insert，保持文件紧凑）。 */
export function renderInsertBlock(entries, indent = '    ') {
  const out = ['- insert:'];
  for (const entry of entries) {
    out.push(`${indent}- id: ${entry.id}`);
    out.push(`${indent}  name: '${entry.name}'`);
    out.push(`${indent}  config:`);
    out.push(...renderYamlValue(entry.config, `${indent}    `));
  }
  return out.join('\n') + '\n';
}

/**
 * YAML 标量渲染。**多行字符串必须用双引号 + `\n` 转义**：
 * 单引号里换行会被 YAML 折叠成空格（`persona.prefix` 的换行会静默丢失，G3 复核 P3-3），
 * 而"裸多行"在 YAML 1.2 里要求续行缩进，否则整份文件非法。
 */
function scalar(value) {
  if (typeof value === 'string') {
    if (value.includes('\n')) return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  throw new Error(`不支持的标量类型：${typeof value}`);
}

function renderYamlValue(value, indent) {
  const lines = [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}[]`];
    for (const item of value) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        // 映射数组项：`- k: v` 起头，其余键缩进两格
        const [first, ...rest] = renderMapEntries(item, `${indent}  `);
        lines.push(`${indent}- ${first.trimStart()}`);
        lines.push(...rest);
      } else {
        lines.push(`${indent}- ${scalar(item)}`);
      }
    }
    return lines;
  }
  return renderMapEntries(value, indent);
}

function renderMapEntries(obj, indent) {
  const lines = [];
  if (Object.keys(obj).length === 0) return [`${indent}{}`];
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === 'object') {
      lines.push(`${indent}${k}:`);
      lines.push(...renderYamlValue(v, `${indent}  `));
    } else {
      lines.push(`${indent}${k}: ${scalar(v)}`);
    }
  }
  return lines;
}

/** 解析失败时的兜底：把 `[]`/`{}`/空文件都当成"空补丁层"。 */
function isEmptyPatch(text) {
  const t = String(text ?? '').trim();
  return t === '' || t === '[]' || t === '{}' || t === '---';
}

/** 计算期望文件内容：删掉旧的本项目条目，再插入新块。 */
export function planWrite(existingText, entries) {
  const normalized = isEmptyPatch(existingText) ? '' : existingText;
  const blocks = parsePatchFile(normalized);
  const kept = blocks.filter((b) => !blockIds(b).some((id) => ENTRY_IDS.includes(id)));
  const insert = renderInsertBlock(entries);
  const header = normalized.startsWith('#') || normalized.trim() === ''
    ? normalized.split('\n').filter((l) => l.startsWith('#')).join('\n') + (normalized.trim() === '' ? '' : '\n')
    : '';
  const body = kept.map((b) => b.lines.join('\n').replace(/\n+$/, '')).join('\n');
  const rendered = `${header}${body ? body + '\n' : ''}${insert}`;
  return rendered.endsWith('\n') ? rendered : rendered + '\n';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const profileDir = path.join(args.dshHome, 'profiles', args.profile);
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const backupPath = `${patchPath}.qq-bridge.bak`;

  if (!fs.existsSync(profileDir)) {
    process.stderr.write(`FAIL 找不到 profile 目录：${profileDir}\n`);
    process.exitCode = 1;
    return;
  }
  const before = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';

  if (args.mode === 'revert') {
    if (!fs.existsSync(backupPath)) {
      process.stderr.write('FAIL 没有备份可还原（首次安装前会生成 .qq-bridge.bak）\n');
      process.exitCode = 1;
      return;
    }
    fs.copyFileSync(backupPath, patchPath);
    // 安装时复制进 profile 的守卫插件与名单也要清掉，否则 revert 后残留（G3 复核 P3-6）
    const removed = [];
    for (const file of ['qq-tool-guard.mjs', 'qq-tool-guard.deny.json', 'qq-intent-guard.mjs']) {
      const target = path.join(profileDir, file);
      if (fs.existsSync(target)) {
        fs.rmSync(target);
        removed.push(file);
      }
    }
    process.stdout.write(`已还原 ${patchPath}（来自 ${path.basename(backupPath)}）`);
    if (removed.length > 0) process.stdout.write(`；已移除 ${removed.join('、')}`);
    process.stdout.write('\n');
    return;
  }

  let after;
  try {
    after = planWrite(before, buildEntries());
  } catch (err) {
    process.stderr.write(`FAIL 解析/生成失败，未修改任何文件：${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (args.mode === 'check') {
    if (after === before) {
      process.stdout.write('PASS 已安装且内容一致（MCP 三行 + preset 三行）\n');
      return;
    }
    process.stderr.write('FAIL 未安装或内容不一致（跑 node scripts/install-dsh-mcp.mjs 安装）\n');
    process.exitCode = 1;
    return;
  }

  if (args.mode === 'dry-run') {
    process.stdout.write(`--- ${patchPath} 将变为 ---\n${after}`);
    return;
  }

  if (!fs.existsSync(backupPath)) {
    // 全新 profile 可能**还没有** cordis.patch.yml（G3 复核 P3-5：直接 copyFileSync 会 ENOENT）。
    if (fs.existsSync(patchPath)) fs.copyFileSync(patchPath, backupPath);
    else fs.writeFileSync(backupPath, '', { mode: 0o600 });
    fs.chmodSync(backupPath, 0o600);
  }
  // 守卫插件必须**落在 profile 目录里**：preset 子行的 name 按 profile 目录解析
  // （`./qq-tool-guard.mjs` 指的就是它），写成仓库路径不会被解析。
  for (const file of ['qq-tool-guard.mjs', 'qq-tool-guard.deny.json', 'qq-intent-guard.mjs']) {
    const from = path.join(ROOT, 'plugins', file);
    const to = path.join(profileDir, file);
    fs.copyFileSync(from, to);
    fs.chmodSync(to, 0o600);
  }
  fs.writeFileSync(patchPath, after, { mode: 0o600 });
  // `writeFileSync` 的 mode 只在**新建**时生效；已存在的 0644 文件必须显式纠正（P1-6 的同类坑）。
  fs.chmodSync(patchPath, 0o600);
  process.stdout.write(`已写入 ${patchPath}（备份：${path.basename(backupPath)}）\n重启 DSH 后生效：MCP 工具与 qq-chat preset 在启动时加载。\n`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) main();
