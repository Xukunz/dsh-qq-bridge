# 第三方声明 / Third-Party Notices

本仓库自身以 MIT 协议发布（见 `LICENSE`）。仓库**不打包**任何第三方 npm/Python 依赖（`package.json` 中 `dependencies` 为空）。

## 1. 改编自上游的代码

### Derpyu520/qq-bridge — MIT

- 来源：<https://github.com/Derpyu520/qq-bridge>
- 涉及文件：
  - `src/console/pricing.js`：改编自 `src/model-prices.js`
  - `scripts/scan-dsh-tool-names.mjs`：移植自同名脚本
  - `src/pipeline/watermark.js`：参考其 `sessions.json` 降级策略（设计借鉴）
  - 整体的 OneBot 协议接入与安全设计思路

```
MIT License

Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. 运行时外部组件（不随仓库分发，由使用者自行安装）

| 组件 | 用途 | 许可证 |
| --- | --- | --- |
| DeepSeek Harness（`@deepseek-ai/dsh`、`@deepseek-ai/dsh-mcp-client`） | 聊天与工具调用 agent | MIT |
| NapCat / 任意 OneBot v11 实现 | QQ 协议端 | 以各项目自身协议为准 |
| playwright-core + Chromium headless shell（可选） | 网页渲染阅读 | Apache-2.0 / BSD-3-Clause 等 |
| Pillow（可选） | 图片多视图预处理 | MIT-CMU (HPND) |
| SearXNG（可选，`deploy/searxng/` 仅引用官方 Docker 镜像） | 自建搜索 | AGPL-3.0 |

使用 SearXNG 等 AGPL 组件时，请遵守其自身协议；本仓库只通过网络接口调用，不包含其源码。

## 3. 人设与素材

- `persona/鲸鱼娘/persona.md` 是以「DeepSeek 娘」为题材的**非官方同人设定**，与 DeepSeek（深度求索）官方无关联、未获其背书。相关名称与形象归其各自权利人所有。
- 仓库不包含任何表情包图片、游戏官方立绘或抓取的语料数据集；`stickers/` 等目录需使用者自行放入有权使用的素材。
