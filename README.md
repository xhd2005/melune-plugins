# 弥音 · MELUNE 官方社区扩展仓库（`melune-ext/v1`）

[![Protocol](https://img.shields.io/badge/Protocol-melune--ext%2Fv1-3456be)](melune-registry.json)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

本仓库是面向 **[弥音 · MELUNE](https://github.com/xhd2005/puretone)** `v2.5.0+` 的官方社区开源扩展源。主程序保持纯净合规，不内置任何自动化任务或第三方音源爬虫；所有扩展均采用独立原创的 **`melune-ext/v1`** 沙箱协议，由用户自主挑选、审阅权限并强制通过 **SHA-256 校验** 后运行。

> **v2.5.1+ 开箱即用**：本仓库已预置为弥音默认官方源，冷启动零额外请求，打开 **「我的 → 扩展插件」** 即可按需同步商店列表；随时可移除或一键恢复，且绝不自动安装任何插件。

---

## 🚀 在弥音中浏览与安装

1. 打开 **弥音 · MELUNE**（推荐 `v2.5.1+`），进入 **我的 → 扩展插件 → 扩展商店**（自动按需加载本仓库）。
2. 若使用 `v2.5.0` 或曾移除默认源，可在右上角 **「管理源 / +」** 中粘贴以下任意一种地址导入：
   - 简写：`xhd2005/melune-plugins`
   - 仓库：`https://github.com/xhd2005/melune-plugins`
   - 清单：`https://raw.githubusercontent.com/xhd2005/melune-plugins/main/melune-registry.json`
3. 点击任意扩展的 **「获取」**，审阅声明权限与 SHA-256 指纹后确认安装。
4. 在 **「已安装」** 中点击卡片即可打开原生控制面板与运行诊断抽屉，还可将常用扩展 **置顶** 至档案页快捷胶囊一行直达。

---

## 🧩 收录扩展一览

| 插件 ID | 名称 | 版本 | 类型 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| [`melune-daily-checkin`](plugins/melune-daily-checkin) | 每日任务签到助手 | `v1.1.0` | 账号 | 完整 4 步概念版任务签到、多账号轮签、自动同步 `/youth/month/vip/record` 云端打卡日历（默认不自动执行） |
| [`melune-team-vip`](plugins/melune-team-vip) | 自动组队领 VIP | `v1.1.0` | 账号 | 改编自 `oneday5799/auto-team-vip` (MIT)：完整 `①→⑧` 自动组队状态机、双维度队伍视图、支持自建或社区兼容 v2 码池（自动开关默认关闭） |
| [`melune-smart-unblock`](plugins/melune-smart-unblock) | 多通道智能音源扩展 | `v1.0.0` | 音频 | 酷我直连 320k / 酷狗同曲异版 / JOOX / B站音频四通道并行评分、Range 验活与单曲锁定 |
| [`melune-lyric-cleaner`](plugins/melune-lyric-cleaner) | 歌词元数据净化器 | `v1.0.0` | 歌词 | 借鉴 EchoMusic 思路，自动剔除歌词首尾作词、作曲、编曲、混音与版权信息行 |

---

## 🛠️ 自建 `melune-team-vip` v2 组队码池（可选）

`melune-team-vip` 在自动开关关闭时 100% 纯端侧直连（零外部服务器）。开启自动匹配后，可使用本仓库附带的零依赖标准 v2 协议 Cloudflare Worker（支持 `/v2/snapshot`、`/v2/join`、`/v2/join/result`）：

```bash
cd team-pool-worker
npx wrangler deploy
```

部署后将获得的 `https://<your-worker>.workers.dev` 填入「自动组队领 VIP」面板的 **v2 组队码池地址**，拨开「开启自动组队」即可自动建队、匹配与定时保活。

---

## 📖 开发你自己的 `melune-ext/v1` 扩展

请阅读主仓库的完整开发者协议与安全红线规范：
👉 **[MELUNE `melune-ext/v1` 插件开发规范 (`docs/PLUGIN_SPEC.md`)](https://github.com/xhd2005/puretone/blob/main/docs/PLUGIN_SPEC.md)**

修改插件后务必执行以下脚本刷新 LF 规范下的 SHA-256 与清单索引：

```bash
node scripts/build-registry.mjs
node scripts/build-registry.mjs --check
```

---

## 📄 免责声明

本仓库内扩展仅供开源插件机制与移动端架构学习交流使用，由用户自主决定是否导入与运行。请尊重音乐版权、遵守相关平台服务条款，严禁用于任何商业用途。
