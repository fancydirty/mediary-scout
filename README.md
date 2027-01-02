<p align="center">
  <img src="docs/images/hero.svg" alt="巡影 Mediary 2.0" width="640">
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-35D477?labelColor=121c18" alt="0BSD License"></a>
</p>

<p align="center">
  <a href="README.en.md">🌐 English</a> ·
  <a href="#安装与下载">📥 客户端直下</a> ·
  <a href="https://mediaryscout.app">🌐 官网</a> ·
  <a href="https://mediaryscout.app/#library">🔭 交互预览</a> ·
  <a href="https://sync.mediaryscout.app/checkout">🎫 同步通行证</a>
</p>

把 **115、夸克、UC、光鸭、123、天翼、PikPak** 七大网盘，变成一座由 **AI Agent 自动收片追更、四端原画直连开看** 的私人影院。

传统找片工具只管往网盘塞文件不管播放，纯网盘播放器又得靠你手动到处找链接转存。巡影 2.0 把「AI 自动化管盘」和「跨设备原生观影」真正打通成完整闭环：说出想看的电影、剧集或番剧（哪怕只记得一段剧情），确认后由后台 **Agent** 自动联合你已连接的网盘检索片源、按画质与字幕偏好挑版本、转存进你自己的网盘并**读回真实目录核实验收**；连载新集定时自动巡检补齐，哪一集音画不对跟影伴 **Cue** 说一句就能只换这一集。文件落盘那一刻——**无需挂载 FUSE、无需生成 STRM、无需等待媒体库扫库**——打开电脑桌面端、安卓手机或客厅电视直接原画开播。

- **AI Agent 全自动收片、追更与单集换源**：影伴 **Cue** 支持公开网页实时联网查证排期、按剧情模糊找片与按需补查片源（问「有没有」只查不写盘，明确确认才动手交办）；不内置公共爬虫，但**自带搜源 Skill（`mediary-sources`）**——一键复制提示词交给 Claude Code / Codex 等 AI Agent，即可自动为你发现、构建并验收[资源连接器](docs/sources.md)，接好后由影院主机跨多盘联合寻源、按季定时巡检补缺集、自动对齐动漫民间季名与连续集号，并支持精确到单集的定向换源。
- **四端原生原画直连播放**：Mac / Windows 桌面端内置独立原生 `mpv` 播放窗口（4K HDR / 杜比视界 / ASS 特效双语字幕）；Android 手机与 Android TV 客户端直接从网盘官方 CDN 拉流，不经第三方服务器中转；Docker 实例内置[虚拟 Emby 服务](docs/virtual-emby.md)（在「设置 → 播放」中开启「启用私人影院直连」后，即可支持网页直连播放，并接入 Infuse、VidHub、网易爆米花、Yamby 等播放器）。
- **单机永久免费，多端按需同步**：电脑桌面端与 NAS Docker 单机功能永久免费。可选开通 **[多端同步（Mediary Sync）](https://sync.mediaryscout.app/checkout)**，不用手抄密钥，同一个邮箱即可让 **1 台影院主机 + 最多 4 台观影设备** 实时同步片库、播放进度、作品首选双语字幕、Cue 的偏好记忆与授权组内共用的网盘登录；在手机或另一台电脑上随时下单，家里的影院主机自动收片入库。

---

## 巡影 2.0 实机界面

<p align="center">
  <img src="docs/images/desktop-library.png" alt="巡影 2.0 桌面端片库海报墙与跨端续播进度" width="100%">
</p>

| 作品详情、多盘版本与分集直连播放 | 影伴 Cue 联网查证推荐与一键获取 |
|:---:|:---:|
| ![桌面端作品详情与分集剧照](docs/images/desktop-detail.png) | ![影伴 Cue 实时联网推荐片单与一键获取](docs/images/desktop-cue.png) |

| 追更与入库动态日历（多盘自动补齐） | Android TV 客厅大屏首页（实机截图） |
|:---:|:---:|
| ![桌面端追更与入库动态日历](docs/images/desktop-feed.png) | ![Android TV 客厅大屏实机界面](docs/images/tv-home.png) |

### Android 手机端实机界面

| 移动片库与续播 | 作品详情与分集 | 随身影伴 Cue |
|:---:|:---:|:---:|
| <img src="docs/images/mobile-library.png" alt="Android 手机端片库海报墙" width="240"> | <img src="docs/images/mobile-detail.png" alt="Android 手机端作品详情" width="240"> | <img src="docs/images/mobile-cue.png" alt="Android 手机端影伴 Cue" width="240"> |

## 安装与下载

### 1. 原生客户端（点击直接下载安装包，国内直连）

| 平台 | 一键直下 | 说明 |
|---|---|---|
| **macOS**（Apple 芯片，macOS 15+） | [**下载 `.dmg`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg) | Apple 公证签名，内置独立原生 `mpv` 窗口，支持后台静默验签更新 |
| **Windows**（64 位 x64） | [**下载 `.exe`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe) | 内置独立原生 `mpv` 窗口（安装包未签名，SmartScreen 提示时点「仍要运行」） |
| **Android 手机**（ARM64） | [**下载 `.apk`**](https://updates.mediaryscout.app/mobile/Mediary-Android-arm64.apk) | 观影设备客户端（登录同步账号或扫主机二维码接入影院），七盘直连 + 联网 Cue |
| **Android TV 电视**（ARM64 / ARMv7） | [**下载 `.apk`**](https://updates.mediaryscout.app/tv/Mediary-TV.apk) | 客厅电视客户端（扫码或输入配对短码加入影院），遥控器选版、切字幕与直连播放 |

> 历史版本归档于 [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases)。暂不提供 iOS 直装包；iPhone / iPad / Apple TV 用户可通过 Docker 主机的[内置虚拟 Emby](docs/virtual-emby.md) 搭配 Infuse、VidHub 或网易爆米花直连播放。

### 2. Docker 自部署（NAS / 软路由 / Linux 服务器）

#### 方式 A：预构建多架构镜像（推荐 NAS 面板 / 飞牛 / 极空间 / 群晖 / 1Panel）

在面板中新建项目（Docker Compose v2.24 或更高版本），粘贴 [`docker-compose.image.yml`](docker-compose.image.yml) 的完整内容并启动。Docker 会按主机架构（`amd64` 或 `arm64`）拉取 `ghcr.io/fancydirty/mediary-scout:latest`，无需本地构建。保留 `updater` 服务即可在网页上一键更新或开启每日自动更新。

使用命令行时，将文件保存到空目录，再进入该目录执行以下命令。

```bash
docker compose -f docker-compose.image.yml up -d
```

#### 方式 B：源码构建（开发者 / 自定义构建）

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
# 中国大陆网络若拉不动 Docker Hub，先写一行镜像源：
# echo 'DOCKER_MIRROR=docker.1ms.run' >> .env
# 默认端口 3000；若宿主机 3000 已被占用，可改端口（如 3300）：
# echo 'WEB_PORT=3300' >> .env
docker compose up -d
```

打开 `http://<主机局域网IP>:3000`（若设了 `WEB_PORT` 则用对应端口）即可使用。后续在 **设置 → 系统与更新** 里可一键升级或开启每日自动更新。远程管理支持 **内置 Tailscale 私网**、**OpenTunnel 公网 HTTPS**（自动分配域名并由实例访问密码保护）和自建反代；在手机或桌面客户端的「影院设备」里也能一键复制主机远程链接直达后台。完整教程与 AI 辅助部署提示词见 **[部署指南](docs/deploy.md)**。

### 3. 桌面版主机 vs Docker 主机怎么选？

| 维度 | 桌面版（macOS / Windows） | Docker 版（NAS / 软路由 / 服务器） |
|---|---|---|
| **适合场景** | 主力电脑即装即用，不想折腾 Docker | 家里有 24 小时常开的 NAS 或主机 |
| **数据存储** | 本地 SQLite | 容器内 PostgreSQL |
| **播放体验** | 内置独立原生 `mpv` 播放窗口 | 开启[虚拟 Emby](docs/virtual-emby.md)后支持网页直连，并可接 Infuse / 爆米花 / VidHub |
| **Agent 定时追更** | 运行期间按点巡检，唤醒自动合并补跑当日漏检 | 全天 24 小时自动巡检补缺集 |
| **手机 / 电视 / 异地观看** | 开通[多端同步](https://sync.mediaryscout.app/checkout)后可作为影院主机，手机、电视与另一台电脑随时连入 | 局域网 / Tailscale / OpenTunnel 浏览器直连；开通多端同步后四端原生客户端无缝接入 |

---

## 2.0 核心能力

- **确定性门禁下的 Agent 管盘与多盘容灾**：支持 **115、夸克、UC、光鸭、123、天翼、PikPak**。可扫码或打开 [PikPak 授权页](docs/pikpak.md) 连接，使用磁力链接和 HTTP(S) 直链云下载。其他网盘的登录方式见 [部署指南](docs/deploy.md)。Agent 负责语义选片与版本判断，工作流确定性核查余量并在转存后读盘验真，杜绝假入库；同一部作品在多块网盘都有副本时，遇到单盘文件失效会自动切换至其他健康网盘续播，登录过期在「需要处理」中明确提醒重登。
- **跨设备首选字幕与进度合并**：在手机或桌面观影端打开字幕面板即可由在线影院主机并行查找字幕，合集压缩包一包一行、默认只收录所选的那一份。在电脑上选好的双语或特效字幕会自动同步为该片首选，拿起手机或打开电视接着看自动挂载同一份字幕；播放进度按作品季集跨网盘自动合并。
- **多服务商模型中心与联网 Cue**：仅走标准 OpenAI Chat Completions 协议，内置 DeepSeek、Kimi、通义千问、火山方舟、智谱、硅基流动、OpenRouter、OpenAI 等 14 家常用平台预设与支持加密自定义请求头的自定义网关，「测试并使用」一步生效。分配给 Cue 且已保存的公网 HTTPS 模型会自动加密同步给整座影院（手机端 Cue 无需重复填 Key），本机 Ollama 与内网模型仅留本机；原始聊天记录与附件不进入多端同步（调用公网模型时，当轮对话上下文与附图会发送至你所选的模型服务商）。
- **纯净开源边界与自带搜源 Skill**：主仓遵循 `0BSD` 许可，不内置任何公共影视搜索源或免 Key 字幕爬虫，但并非把找源甩给用户手动折腾。网盘已有媒体可直接整理归库（桌面端开箱即播，Docker 网页端开启[私人影院直连](docs/virtual-emby.md)即可播放）；主动找片可借助[公开网页联网补查](docs/web-research.md)；需要稳定查源或按季定时自动追更时，直接用内置的**搜源 Skill（[`skills/mediary-sources`](docs/sources.md)）**一键交给 Claude Code / Codex 等 AI Agent，由 Agent 自动完成片源调研、资源连接器构建与联调验收。

---

## 更多文档

- [部署指南](docs/deploy.md)：Docker Compose 部署、国内镜像加速、七大网盘登录、Tailscale / OpenTunnel / 自建反代远程访问、1.x 自动快照升级与备份恢复
- [内置虚拟 Emby 服务端](docs/virtual-emby.md)：零 STRM、零挂载、零扫库，网页与第三方播放器直连七大网盘与外挂字幕
- [PikPak 开放平台授权与配置](docs/pikpak.md)：OAuth 授权接入、磁力链接与 HTTP(S) 直链云下载说明
- [接入搜索服务与连接器](docs/sources.md) · [公开网页联网查证](docs/web-research.md)：自定义来源协议与 AI 编程助手自动接入流程
- [Agent API](docs/agent-api.md)：让 Claude Code、Codex、OpenClaw 等编程助手直接调用巡影
- [官网首页](https://mediaryscout.app) · [交互预览](https://mediaryscout.app/#library)
- [架构速览](docs/architecture.md)

## 安全与隐私

- **凭据字段级本地加密**：七大网盘登录态、模型中心 API Key 与敏感实例配置均在本地主库采用字段级 `AES-256-GCM` 静态加密存储（由系统 `safeStorage`、受保护密钥文件或 `MEDIARY_MASTER_KEY` 保护；数据库备份本身仍包含片库与聊天记录，请妥善保管）。
- **可选匿名诊断默认关闭**：可选匿名诊断（`pulse.mediaryscout.app`）**默认关闭**，绝不持久化客户端 IP（仅在边缘内存瞬时限流），不包含任何影视片名、文件路径或账号标识/凭据（显式开启后仅上报粗粒度激活分桶与布尔状态）；开启前可在应用内实时预览完整 JSON 载荷，关闭即刻删除本地匿名安装 UUID（已上传匿名快照 90 天自动过期清理），并支持通过环境变量 `MEDIARY_TELEMETRY_DISABLED=1` 强制锁定关闭。
- **安全漏洞私密上报**：请通过 [GitHub 私密漏洞上报](https://github.com/fancydirty/mediary-scout/security/advisories/new) 或发送邮件至 `support@mediaryscout.app` 私密反馈安全问题，切勿提交公开 Issue。完整安全架构与披露策略见 [`SECURITY.md`](SECURITY.md)。

## 免责声明

巡影是开源、自部署的软件，不托管或分发影视内容。请仅管理你有权访问的媒体和服务。巡影与各网盘服务商、TMDB 及其他第三方服务提供商均无隶属关系。

## 致谢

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
