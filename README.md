# 弥音 · MELUNE 官方精选扩展源（`melune-ext/v1`）

[![Protocol](https://img.shields.io/badge/Protocol-melune--ext%2Fv1-3456be)](melune-registry.json)
[![Android Registry](https://img.shields.io/badge/Android-melune--registry.json-brightgreen)](melune-registry.json)
[![Desktop Registry](https://img.shields.io/badge/PC%20Desktop-melune--desktop--registry.json-3456be)](melune-desktop-registry.json)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

本仓库是面向 **[弥音 · MELUNE（Android & Windows PC 桌面端）](https://github.com/HaydenXue/puretone)** 的官方社区精选扩展仓库。主程序核心保持纯净合规，所有扩展均支持**独立热更新（不随软件发版而受限）**、强制 **SHA-256 校验** 与隔离沙箱运行。

> **双端同仓零冲突分流**：
> - **Android 手机 / 平板端** 自动拉取 [`melune-registry.json`](melune-registry.json)（收录全部 9 款扩展）。
> - **Windows PC 桌面端** 自动拉取 [`melune-desktop-registry.json`](melune-desktop-registry.json)（仅收录 4 款纯跨平台扩展；本地音乐与高并发下载已在 PC 端以纯 Rust 原生能力内置，避免冗余与移动端专属能力冲突）。
> - 每次推送新版插件并通过校验后，CI 自动刷新全球 CDN 缓存；弥音内可一键无损热更新，升级软件本体也绝不覆盖你的已装插件与本地数据。

---

## 🧩 精选 9 款官方扩展

| 名称 | 插件 ID | 版本 | 适配平台 | 简介 |
| :--- | :--- | :---: | :---: | :--- |
| **音源解灰** | [`melune-smart-unblock`](plugins/melune-smart-unblock) | `v1.3.0` | Android & PC | 酷我 320k / 酷狗同曲异版 / JOOX / B站音频四通道并行评分、Range 验活与单曲锁定 |
| **歌词净化** | [`melune-lyric-cleaner`](plugins/melune-lyric-cleaner) | `v1.2.0` | Android & PC | 自动剔除歌词首尾作词、作曲、编曲、混音与平台版权水印，还原纯净逐字歌词 |
| **每日签到** | [`melune-daily-checkin`](plugins/melune-daily-checkin) | `v1.2.0` | Android & PC | 一键领取每日畅听与特权升级，自动同步云端全月打卡日历，支持多账号轮签 |
| **自动组队** | [`melune-team-vip`](plugins/melune-team-vip) | `v1.2.0` | Android & PC | 改编自 `oneday5799/auto-team-vip` (MIT)：开箱全自动建队、匹配 3 人车队瓜分 VIP，支持自建 v2 Worker |
| **听歌识曲** | [`melune-audio-match`](plugins/melune-audio-match) | `v2.0.1` | Android | 常驻可控识曲悬浮球（单击即识 / 双击回应用 / 长按防误关），适配多端音频采集 |
| **封面视界** | [`melune-folia`](plugins/melune-folia) | `v3.1.0` | Android | 竖版球面蜂窝歌手墙 + 横屏 3 档沉浸视觉舞台（沉浸工作台 / 2D 封面矩阵 / 零闪烁 3D 封面墙） |
| **本地音乐** | [`melune-local-music`](plugins/melune-local-music) | `v2.5.0` | Android | MediaStore + SAF 无损本地扫描播放、内嵌封面读取与主流 Android ROM 通话/语音录音全链路强过滤 |
| **歌单导入** | [`melune-playlist-import`](plugins/melune-playlist-import) | `v2.0.1` | Android | 三步极简外部歌单迁入引擎，支持最高 2,000 首网易云 / QQ 歌单分页拉取与批量入库 |
| **歌曲下载** | [`melune-song-download`](plugins/melune-song-download) | `v1.1.0` | Android | 64 KB 流式 MP3 ID3v2.3 / FLAC Vorbis 元数据、专辑封面与逐字歌词内嵌写入（零大文件 OOM） |

---

## 🛠️ 自建 `melune-team-vip` v2 组队码池（可选）

「自动组队」默认开箱免配置可用。如果你希望与朋友自建私有 v2 匹配池，可一键部署仓库自带的零依赖 Cloudflare Worker（支持 `/v2/snapshot`、`/v2/join`、`/v2/join/result`）：

```bash
cd team-pool-worker
npx wrangler deploy
```

部署后在「自动组队」面板底部的 **「更多选项」** 折叠区填入你的 HTTPS Worker 地址即可切换。

---

## 📖 开发你自己的 `melune-ext/v1` 扩展

完整开发规范与安全红线详见主仓库 👉 **[`docs/PLUGIN_SPEC.md`](https://github.com/HaydenXue/puretone/blob/main/docs/PLUGIN_SPEC.md)**。

修改插件后请运行以下命令生成 LF 规范下的 SHA-256 并通过校验：

```bash
node scripts/build-registry.mjs
node scripts/build-registry.mjs --check
```
