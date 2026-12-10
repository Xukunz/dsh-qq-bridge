# dsh-qq-bridge

把 QQ（OneBot v11，例如 NapCat）接到 [DeepSeek Harness（DSH）](https://www.npmjs.com/package/@deepseek-ai/dsh) agent 上的聊天机器人桥接，自带一个 Web 运维控制台。

- **聊天核心**：收消息 → 唤醒/意图判定 → DSH agent 生成回复（可调用受限的 QQ / 网页工具）→ 按人格语气投递；带去重、排队、离线恢复、陪伴记忆、主动回访等能力。
- **Web 控制台**：运行总览、会话与上下文额度、人格提示词、记忆管理、行为参数、令牌花费、思考日志等，默认只监听 `127.0.0.1`。
- **零 npm 依赖**：只需要 Node.js ≥ 22.13。

> 默认人格 `persona/鲸鱼娘/persona.md` 是以「DeepSeek 娘」为题材的**非官方同人设定**，与 DeepSeek（深度求索）官方无关。你可以直接改写或换成自己的人格卡。

## 架构

```
QQ 客户端 ⇄ NapCat (OneBot v11) ──反向 WS──▶ dsh-qq-bridge ──▶ DSH agent（DeepSeek 模型）
                         ▲                     │   ├─ MCP: qq-safe / web-safe 工具
                         └──── HTTP 动作 ◀──────┘   └─ Web 控制台 http://127.0.0.1:3100
```

## 前置条件

| 依赖 | 说明 |
| --- | --- |
| Node.js ≥ 22.13 | 运行桥接 |
| DeepSeek Harness | `npx @deepseek-ai/dsh` 启动，默认 `http://127.0.0.1:3080`；需要可用的 DeepSeek 账号/密钥 |
| NapCat（或其他 OneBot v11 实现） | 开启「反向 WebSocket」指向桥接，并开启 HTTP 动作接口 |
| 可选：Python 3 + Pillow | 图片多视图预处理 |
| 可选：playwright-core + Chromium | 网页渲染阅读（通过 `PLAYWRIGHT_CORE_PATH` / `CHROMIUM_PATH` 指定） |
| 可选：SearXNG | 自建搜索，见 `deploy/searxng/` |

## 快速开始

```bash
git clone <your-repo-url> dsh-qq-bridge && cd dsh-qq-bridge
cp config.example.json config.json
cp .env.example .env        # 填写各项 token
```

1. **编辑 `config.json`**
   - `allow.groups` / `allow.private`：允许响应的群号 / QQ 号（全空时默认不响应任何消息）。
   - `onebot.httpUrl`：NapCat HTTP 动作地址；`onebot.listenPort`：桥接接收反向 WS 的端口（默认 `31400`）。
   - `onebot.platform`：官方机器人填 `qq-official`；普通 QQ 账号填 `qq-account`，并在 `onebot.selfId` 填该账号 QQ 号。
   - `wake.botNames`：群聊里能唤醒机器人的名字。
   - `social.ownerUserId`（可选）：主人的 QQ 号，机器人会用「主人」称呼他。
   - `console.enabled`：设为 `true` 开启 Web 控制台。
2. **编辑 `.env`**：至少填写 `QQ_BRIDGE_ONEBOT_TOKEN`、`QQ_BRIDGE_INBOUND_TOKEN`；启用控制台时必须填写 `QQ_BRIDGE_CONSOLE_TOKEN`。
3. **把 MCP 工具与预设装进 DSH**（只需一次）：
   ```bash
   node scripts/install-dsh-mcp.mjs
   ```
4. **接线自检**（不监听端口、不连外部服务）：
   ```bash
   node src/main.js --selftest
   ```
5. **启动**：
   ```bash
   node src/main.js
   ```
6. **NapCat 配置**：反向 WS 地址填 `ws://<桥接主机>:31400/onebot/v11/ws`，token 填 `QQ_BRIDGE_INBOUND_TOKEN` 的值。

## Web 控制台

`console.enabled=true` 并配置 `QQ_BRIDGE_CONSOLE_TOKEN` 后，访问 `http://127.0.0.1:3100`，用该 token 登录。

控制台默认只监听回环地址。如需远程访问，请通过 SSH 隧道或带鉴权的反向代理，不要直接暴露到公网。

## 可选资源（仓库不自带）

| 目录 | 说明 |
| --- | --- |
| `stickers/` | 表情包图片，放入 `png/jpg/gif/webp` 并在 `manifest.json` 补标签；配置 `stickers.enabled=true` 启用。空目录时表情工具返回空结果。 |
| `knowledge/seed.json` | 群梗/词义知识库种子，可用 `node scripts/seed-knowledge.mjs` 导入。 |
| `integrations/codex-chat/character-references/` | 角色识别参考图（`index.json` + 图片），为空时跳过该功能。 |
| `state/style-fewshot*.json` | 语气示范语料库，缺失时自动跳过。 |

请只放入你有权使用的素材。

## 可选聊天引擎

除 DSH 外，`integrations/` 下提供 Claude / Gemini / Codex 引擎适配，可在控制台「设置」中切换：

| 引擎 | 凭据 |
| --- | --- |
| Claude | 环境变量 `ANTHROPIC_API_KEY`，或本机 `claude` CLI 订阅 |
| Gemini | 环境变量 `GEMINI_API_KEY` / `GOOGLE_API_KEY`，或本机 `gemini` CLI |
| Codex | 本机 `codex` CLI 登录 |

## 作为 systemd 服务运行

参考 `deploy/dsh-qq-bridge.service`，把其中的 `<INSTALL_DIR>` 换成实际路径后安装。

## 测试

```bash
npm test                      # 全部离线回归（不联网、不发 QQ 消息）
bash tests/run_all.sh p1      # 只跑名字匹配的用例
```

测试会拒绝连接本机 3080/3081 端口，以免污染真实的 DSH 工作区：

```bash
NODE_OPTIONS="--import file://$PWD/tests/helpers/no-real-dsh.mjs" npm test
```

## 安全约定

- `.env`、`config.json`、`state/` 已在 `.gitignore` 中，**不要提交**。
- 未配置的必填密钥会让启动直接失败（fail-closed），不会静默降级。
- DSH 侧的高风险工具（shell、文件写入等）由 `plugins/qq-tool-guard.mjs` 在调用前拦截。

## 许可证

[MIT](LICENSE)。第三方代码与组件声明见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。部分实现改编自 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)（MIT），在此致谢。
