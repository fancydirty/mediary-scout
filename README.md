<p align="center">
  <img src="docs/images/hero.svg" alt="巡影 · Mediary Scout" width="600">
</p>

<p align="center">
  <b>巡影 · Mediary Scout</b><br>
  <b>自部署的私人网盘影院。</b>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="license"></a>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest">📥 下载</a> ·
  <a href="https://mediaryscout.app">🌐 官网</a> ·
  <a href="https://demo.mediaryscout.app">🔭 在线 Demo</a> ·
  <a href="README.en.md">English</a>
</p>

把自己网盘里的电影、剧集和动画整理成一座私人影院。用 TMDB 维护片库，用 **Cue** 聊电影、找片单；网页支持 HTTP 302 网盘直连播放，[虚拟 Emby](docs/virtual-emby.md)可接网易爆米花、Infuse、Yamby 或 VidHub，无需挂载或生成 STRM。

点击前往下载：[GitHub Releases](https://github.com/fancydirty/mediary-scout/releases/latest)（macOS / Windows 桌面版）

交流：本项目积极参与并认可 [LINUX DO 社区](https://linux.do)，许多用户在那里自部署、交流网盘经验，部署问题也能很快得到回应。 [![认可 LINUX DO](https://img.shields.io/badge/LINUX%20DO-认可-2ecc71?style=flat&labelColor=1f1f1f)](https://linux.do)

![巡影媒体库与可选自动化流程演示](docs/images/demo.gif)

## 安装

### 桌面版（最省事）

| 平台 | 下载 | 说明 |
|---|---|---|
| macOS（Apple 芯片） | [.dmg](https://github.com/fancydirty/mediary-scout/releases/latest) | 已签名公证，直接打开 |
| Windows（x64） | [.exe](https://github.com/fancydirty/mediary-scout/releases/latest) | 未签名，SmartScreen 弹窗时点「仍要运行」 |

2.0 首次打开可[连接已有影院或在本机开始](docs/deploy.md#连接已有影院)。独立使用时，在设置里连接网盘并导入已有媒体。

本分支的 2.0 桌面版在独立窗口播放，支持选集、续看和外挂字幕。「设置 → 播放」可关闭自动连播。内置播放器适用于 Apple 芯片的 macOS 15 及以上和 Windows x64。上方下载链接指向已发布版本。

### Docker（NAS / 软路由 / 服务器）

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
docker compose up -d
```

打开 `http://<主机IP>:3000`，在设置里配置。以后在 **设置 → 更新与安全** 里一键升级，也可以设成每天自动更新。国内构建加速、OpenTunnel 公网访问、Tailscale 私有组网、访问密码、备份，以及让 AI agent 替你部署的提示词，都在 **[部署指南](docs/deploy.md)**。

| | 桌面版 | Docker |
|---|---|---|
| 适合 | 自己用，Mac / Windows | NAS、服务器，常开 |
| 播放 | 本机播放器 | 网页、外部播放器、可选虚拟 Emby |
| 定时追踪 | 启动时合并补跑当天已错过的巡检 | 可全天运行 |
| 手机、出门访问 | 仅本机 | OpenTunnel 扫码登录或[内置 Tailscale 私网](docs/deploy.md#tailscale-私有组网) |

**本分支的 2.0 默认未配置资源搜索。** 连接网盘后，可以[让编程助手配置找片服务](docs/sources.md)，也可直接连接自己的 PanSou、兼容服务或导入来源定义。不配置也能整理和播放已有媒体。

AI 功能可接入自己的 OpenAI 兼容模型。开启同步后，公网模型的配置和密钥会加密共享给影院内的设备，内网模型留在本机。使用 Kilo Code 免费模型池时，相关上下文会发送给 Kilo 及其上游模型提供商。

## 支持的网盘

可以同时连接多个网盘，在一个片库中浏览；使用可选自动化时，巡影会检查网盘余量再执行写入：

- **夸克 / UC / 115**：扫码连接。
- **123网盘**：[连接教程](docs/deploy.md#123网盘连接)。
- **光鸭云盘**：[连接教程](docs/deploy.md#光鸭云盘guangyapan连接)。
- **天翼云盘**：[连接教程](docs/deploy.md#天翼云盘连接)。

选型参考：[六大网盘功能对比](https://mediaryscout.app/guides/which-cloud-drive/)。

## 更多文档

- [官网指南中心](https://mediaryscout.app/guides/)：[NAS / Docker 部署教程](https://mediaryscout.app/guides/docker-nas-deploy/) · [网盘与搜索源配置](https://mediaryscout.app/guides/cloud-drive-setup/) · [与 MoviePilot / Sonarr 对比](https://mediaryscout.app/compare/mediary-scout-vs-moviepilot-sonarr/)
- [内置虚拟 Emby](docs/virtual-emby.md)：零 STRM、零挂载、零扫库，播放器直连六大网盘与外挂字幕
- [部署指南](docs/deploy.md)
- [Agent API](https://mediaryscout.app/features/agent-api/)（[仓库文档](docs/agent-api.md)）：让 Claude Code、Codex、OpenClaw 等 agent 直接操作巡影
- [AI 选源与外挂字幕](https://mediaryscout.app/features/smart-search-and-subtitles/) · [搜索与网页查证](docs/web-research.md)：描述也能找片；官方不分季的作品怎么对集号
- [架构速览](docs/architecture.md)

## 免责声明

巡影是开源、自部署的软件，不托管或分发影视内容。请仅管理你有权访问的媒体和服务。巡影与网盘服务商、TMDB 及其他服务提供商均无隶属关系。

## 致谢

- [Prowlarr](https://github.com/Prowlarr/Prowlarr)：索引器管理（可选）
- [p115client](https://github.com/ChenyangGao/p115client)：115 API 参考
- [p123client](https://github.com/ChenyangGao/p123client)：123网盘 API 参考
- [AList](https://github.com/AlistGo/alist)：光鸭云盘 API 参考（`drivers/guangyapan`）
- [cloud189-auto-save](https://github.com/1307super/cloud189-auto-save) / [cloudpan189-api](https://github.com/tickstep/cloudpan189-api)：天翼云盘 API 参考
- [TMDB](https://www.themoviedb.org/)：影视元数据（本产品未获 TMDB 认证或背书）

## Star History
<a href="https://www.star-history.com/?repos=fancydirty%2Fmediary-scout&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&theme=dark&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
  </picture>
</a>
