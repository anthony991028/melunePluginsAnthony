# 弥音 · MELUNE 官方精选扩展源（`melune-ext/v1`）

[![Protocol](https://img.shields.io/badge/Protocol-melune--ext%2Fv1-3456be)](melune-registry.json)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

本仓库是面向 **[弥音 · MELUNE](https://github.com/xhd2005/puretone)** 的官方社区精选扩展仓库。主程序核心保持纯净合规，所有扩展均支持**独立热更新（不随软件 APK 发版而受限）**、强制 **SHA-256 校验** 与隔离沙箱运行。

> **独立更新说明**：每次向本仓库推送新版插件并校验通过后，CI 会自动刷新全球 CDN 缓存；弥音内可随时对单个或全部已装插件一键无损热更新，无需重装软件；升级弥音软件本身也绝不覆盖或重置你已安装的插件与本地数据。

---

## 🧩 精选 7 款官方扩展

| 名称 | 插件 ID | 版本 | 简介 |
| :--- | :--- | :---: | :--- |
| **每日签到** | [`melune-daily-checkin`](plugins/melune-daily-checkin) | `v1.2.0` | 一键领取每日畅听与特权升级，自动同步云端全月打卡日历，支持多账号轮签 |
| **自动组队** | [`melune-team-vip`](plugins/melune-team-vip) | `v1.2.0` | 改编自 `oneday5799/auto-team-vip` (MIT)：开箱全自动建队、匹配 3 人车队瓜分 VIP，支持自定义自建 v2 Worker |
| **音源解灰** | [`melune-smart-unblock`](plugins/melune-smart-unblock) | `v1.2.0` | 酷我 320k / 酷狗异版 / JOOX / B站音频四通道并行评分、Range 验活与单曲锁定 |
| **歌单导入** | [`melune-playlist-import`](plugins/melune-playlist-import) | `v1.1.0` | 千首大歌单迁入引擎：最高 2,000 首网易云 / QQ 全量分页拉取与纯文本导入，4 路并发 + 429 退避 + 每 25 首断点续传 + 分批写入进度条与超限自动分卷（需弥音 `v2.6.1+`） |
| **本地识曲** | [`melune-local-music`](plugins/melune-local-music) | `v1.0.0` | 系统只读 MediaStore 扫描本机 FLAC / MP3 / M4A 等音频，支持目录筛选、文件名清洗与 3 路联网补全高清封面和 KRC 逐字歌词，播放时 100% 离线直放本机原文件（需弥音 `v2.6.1+`） |
| **歌词净化** | [`melune-lyric-cleaner`](plugins/melune-lyric-cleaner) | `v1.2.0` | 自动剔除歌词首尾作词、作曲、编曲、混音与平台版权水印，还原纯净歌词 |
| **助眠定时** | [`melune-sleep-timer`](plugins/melune-sleep-timer) | `v1.0.0` | 一键设定 15/30/45/60 分钟或播完本曲自动暂停播放（需弥音 `v2.5.2+`） |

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

完整开发规范与安全红线详见主仓库 👉 **[`docs/PLUGIN_SPEC.md`](https://github.com/xhd2005/puretone/blob/main/docs/PLUGIN_SPEC.md)**。

修改插件后请运行以下命令生成 LF 规范下的 SHA-256 并通过校验：

```bash
node scripts/build-registry.mjs
node scripts/build-registry.mjs --check
```
