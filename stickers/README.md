# 表情包库

仓库不附带任何表情包图片。请自行放入**有权使用**的图片后，在 `config.json` 中设置 `stickers.enabled: true`。

- 支持格式：`png / jpg / jpeg / webp / gif`（单文件默认 ≤2MB，发送时还受 `send.imageMaxBytes` 限制）
- 元数据写在 `manifest.json`：`{"version":1,"items":[{"file":"happy.png","tags":["开心","笑"],"desc":"...","enabled":true}]}`
- 没写进 manifest 的图片会自动入库（标签取文件名）——**建议写 tags**，检索靠 tags + desc + 文件名（字符 n-gram TF-IDF 余弦）
- 可在控制台「表情库」页按关键词检索测试
- 发送由模型通过 `qq_sticker_search` → `qq_send_sticker` 完成，受行为页的「表情概率 / 冷却」限制
- 目录为空时，表情工具返回空结果，不影响聊天
