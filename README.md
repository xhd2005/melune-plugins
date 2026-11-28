# 弥音 · MELUNE 社区扩展仓库（`melune-ext/v1`）

[![Protocol](https://img.shields.io/badge/Protocol-melune--ext%2Fv1-3456be)](melune-registry.json)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

本仓库是面向 **[弥音 · MELUNE](https://github.com/xhd2005/puretone)** `v2.5.0+` 的独立开源扩展源。主程序保持纯净合规不内置任何自动化任务或第三方音源爬虫，所有扩展均采用独立原创的 **`melune-ext/v1`** 沙箱协议按需由用户自主导入、权限审计并强制通过 **SHA-256 校验** 后运行。

---

## 🚀 如何在弥音中导入本扩展源

1. 打开 **弥音 · MELUNE**（`v2.5.0` 及以上版本）。
2. 点击右上角头像进入 **个人中心 → 扩展插件**。
3. 在顶部输入框中粘贴以下任意一种地址，点击 **「导入」**：
   - 简写形式：`xhd2005/melune-plugins`
   - 仓库地址：`https://github.com/xhd2005/melune-plugins`
   - 原始清单：`https://raw.githubusercontent.com/xhd2005/melune-plugins/main/melune-registry.json`
4. 浏览列表，点击任意扩展的 **「安装」**，审阅权限与 SHA-256 指纹后确认即可生效。

---

## 🧩 收录扩展一览

| 插件 ID | 名称 | 类型 | 说明 |
| :--- | :--- | :--- | :--- |
| [`melune-daily-checkin`](plugins/melune-daily-checkin) | 每日任务签到助手 | 账号工具 | 按需执行每日任务签到、多账号批量轮签与月度打卡日历（默认不自动执行，零明文 Token 暴露） |
| [`melune-smart-unblock`](plugins/melune-smart-unblock) | 多通道智能音源扩展 | 音源扩展 | 酷我直连 320k / 酷狗同曲异版 / JOOX / B站音频四通道并行候选评分、Range 验活与单曲锁定 |
| [`melune-team-vip`](plugins/melune-team-vip) | 组队活动助手 | 账号工具 | 改编自 `oneday5799/auto-team-vip` (MIT)：默认纯端侧直连查询期次/建队/复制邀请码/手动入队；可选填自定义 v2 共享池 URL |
| [`melune-lyric-cleaner`](plugins/melune-lyric-cleaner) | 歌词元数据净化器 | 歌词增强 | 借鉴 EchoMusic 思路：自动剔除歌词首尾的作词、作曲、编曲、混音与平台版权信息行 |

---

## 🛠️ 自建 `melune-team-vip` 共享组队池（可选）

`melune-team-vip` 默认零服务器直连可用。如果你希望与朋友自建私有自动化匹配池，可使用本仓库附带的零依赖 Cloudflare Worker 模板：

```bash
cd team-pool-worker
npx wrangler deploy
```

部署后将获得的 `https://<your-worker>.workers.dev` 填入 `melune-team-vip` 插件面板的「v2 组队池 HTTPS 地址」即可。

---

## 🔒 `melune-ext/v1` 协议与安全规范

- **零明文 Token 暴露**：即使申请 `kugou.auth` 权限，插件仅能读取账号摘要并通过宿主 `ctx.kugou.callRoute(route, params, { userid })` 安全代签调用。
- **隔离沙盒存储**：`ctx.storage` 严格隔离在 `ext.data.<pluginId>:*`，无法触碰 `accounts.v1` 或其他扩展数据。
- **声明式 UI 面板**：插件仅返回结构化 JSON 视图树，由宿主以原生 Liquid Glass 组件渲染，彻底杜绝 `v-html` / XSS 注入。
- **强制 SHA-256 校验**：修改任何插件代码后，请执行 `node scripts/build-registry.mjs` 重新生成校验指纹；CI / 校验使用 `node scripts/build-registry.mjs --check`。

---

## 📄 免责声明

本仓库内扩展仅供开源插件机制与移动端架构学习交流使用，由用户自主决定是否导入与运行。请尊重音乐版权、遵守相关平台服务条款，严禁用于任何商业用途。
