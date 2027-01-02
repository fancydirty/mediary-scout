# Deploy Mediary Scout

Mediary Scout 有两种部署方式:

| | 桌面版（macOS / Windows） | Docker Compose（服务器） |
|---|---|---|
| 适合 | 自己用，不想折腾 Docker | NAS / 软路由 / VPS / 闲置 PC |
| 数据层 | SQLite（本地文件） | Postgres |
| 部署 | 直接下载 DMG / EXE 安装 | `docker compose up -d` |
| 下载 | [macOS `.dmg`](https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg) · [Windows `.exe`](https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe) | 本指南下方 |

**桌面版与移动/电视客户端**可直接下载安装包（[macOS `.dmg`](https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg)、[Windows `.exe`](https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe)、[Android `.apk`](https://updates.mediaryscout.app/mobile/Mediary-Android-arm64.apk)、[Android TV `.apk`](https://updates.mediaryscout.app/tv/Mediary-TV.apk)，历史版本归档于 [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases)）。macOS 会在后台静默下载并验证新版本公证签名，点击顶栏「重启更新」才会停止播放、备份 SQLite 并替换应用。直接从磁盘映像启动、应用目录不可写或验证未通过时，请手动覆盖安装。Windows 安装包尚未签名，只提供手动下载。详见 [README → 安装与下载](../README.md#安装与下载)。

**Docker 版**可直接[粘贴预构建镜像的 Compose 配置](#预构建镜像部署)，也可[从源码构建](#源码构建)。

---

> **English summary.** Paste [docker-compose.image.yml](../docker-compose.image.yml) into a Compose project or run `docker compose -f docker-compose.image.yml up -d` for prebuilt Linux amd64/arm64 images. Open `http://<host>:3000` and connect a personal drive in Settings. For optional automated tracking, configure your own resource connector. For remote access, enable **OpenTunnel** from your LAN in **设置 → 系统与更新 → 访问与安全** or use a private mesh such as Tailscale. Keep `:3000` off the public internet.

一行命令启动 Web、Postgres 和更新助手。本指南覆盖部署、网盘连接、远程访问、升级和备份。

## 目录
- [让 AI agent 帮你部署](#让-ai-agent-帮你部署)
- [选择你的宿主](#选择你的宿主)
- [Compose 快速开始](#compose-快速开始)
  - [预构建镜像部署](#预构建镜像部署)
  - [源码构建](#源码构建)
- [PikPak 网盘连接](pikpak.md)
- [光鸭云盘(GuangYaPan)连接](#光鸭云盘guangyapan连接)
- [天翼云盘连接](#天翼云盘连接)
- [123网盘连接](#123网盘连接)
- [可选自动追踪](#可选自动追踪)
- [可选增强](#可选增强)
- [从你的设备访问](#从你的设备访问)
- [安全](#安全)
- [忘记访问密码怎么办](#忘记访问密码怎么办)
- [国内构建加速](#国内构建加速docker-hub-常年不稳定)
- [升级](#升级)
- [备份与恢复](#备份与恢复pgdata)

## 让 AI agent 帮你部署

想让 AI agent(Claude Code、Codex、opencode 等)带你部署,把下面这段提示词丢给它,它会先问清楚再替你执行:

````markdown
你要部署 Mediary Scout(巡影),一个自部署的私人网盘影院。按仓库 docs/deploy.md 来。按下面顺序问用户,然后执行。

## 必问(没答案别开始)
1. **部署到哪台机器?** NAS / 软路由 / 闲置 PC / VPS,以及我怎么操作它——SSH 进去,还是在它本机终端跑命令?

## 建议问(有默认,但确认偏好)
2. **只在局域网用,还是出门也要用?**
   - 只在局域网(默认——同一 WiFi 下的设备打开 `http://<主机IP>:3000`)
   - OpenTunnel（公网 HTTPS 地址，需主动开启，支持五盘直连）
   - Tailscale（私网访问，设备直连或走私人中继时支持七盘）
3. **要连接哪块网盘？** 可选夸克、UC、115、光鸭、123、天翼或 PikPak。要使用自动追踪，再配置用户自己的资源连接器。

## 可选——一句话问,都不需要就跳过
4. 这些可选项有想现在配的吗?都不需要就回「跳过」:
   - 通知推送(Bark / Server酱 / 企业微信 / webhook)
   - 自己的 TMDB key(不配默认走作者代理,开箱即用)
   - 用户自己的资源连接器和字幕服务
   - 国内构建加速(registry mirror + npm 镜像)

## 然后执行
- NAS 面板或只需预构建镜像时，按「预构建镜像部署」粘贴 docker-compose.image.yml，跳过下面的克隆和构建步骤。
- 需要从源码构建时，执行以下三步。
- `git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout`
- 国内构建加速(首次 `up` **之前**):按本文「国内构建加速」一节配镜像加速——Linux(软路由 / NAS 上直接装的 Docker)改 `/etc/docker/daemon.json`,Docker Desktop(macOS / Windows)在它自己的设置里改;npm 镜像用 `docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`
- `docker compose up -d`(首次构建要几分钟)
- 单用户单实例，局域网默认免密。共享网络可[开启局域网访问密码](#访问锁)。若经 Nginx / Caddy / Traefik / FRP 等自建反代暴露，**必须在反代层启用前置鉴权**。
- 选 OpenTunnel 时，由用户在「设置 → 系统与更新 → 访问与安全」开启。不要在聊天里传密码。
- 选择 Tailscale 时，由用户从「设置 → 系统与更新 → 访问与安全 → Tailscale 私网」完成授权。观看设备需连接同一私网。不要代替用户在聊天里传授权链接、登录码或设备凭据。
- 打开 `http://<主机>:3000`,带用户走设置页(网盘 / AI 模型 / 可选项)
- 确认跑起来，报出网址，说明「设置 → 系统与更新」里的一键更新和每天自动更新。只有源码部署使用 `./scripts/deploy.sh`。
````

## 选择你的宿主

任何能跑 Docker 的常开机器都行。挑一个:

- **NAS** 常开、省电。直接在容器面板中粘贴 [docker-compose.image.yml](../docker-compose.image.yml)，建议把 `pgdata` 卷放在阵列或 SSD 上。
- **软路由(iStoreOS 等)** —— 作者实测在带镜像加速的 iStoreOS 上一把过。用 Docker 插件或 ssh 跑 compose;软路由存储小,`pgdata` 指到外挂盘。
- **闲置 PC / Linux 主机** —— 装 Docker + Compose 插件,`git clone` 后 `docker compose up -d`。睡眠会停巡检,建议设为常开。
- **VPS** —— 跑得动;115/夸克转存走网盘服务端,VPS 带宽不影响转存速度,只要能连上网盘 API 即可。⚠️ VPS 在公网,务必看[安全](#安全)。

下面的 compose 步骤在以上任何宿主都一样。

## Compose 快速开始

### 预构建镜像部署

在飞牛 fnOS、极空间、绿联、群晖 Container Manager、威联通 Container Station、1Panel、Portainer 或 Docker Desktop 的 Compose 项目中，**粘贴 [docker-compose.image.yml 全文](../docker-compose.image.yml)，保存并启动**。支持 Linux amd64 和 arm64。无需 Git、源码或本地构建。请用普通 Compose 项目，保持单个 `web` 和单个 `postgres` 实例。

也可把这一份文件保存到独立目录后运行以下命令。后文的 `docker compose` 示例若使用此文件名，都要加上 `-f docker-compose.image.yml`。

```bash
docker compose -f docker-compose.image.yml up -d
docker compose -f docker-compose.image.yml ps
```

等到 `web` 和 `postgres` 显示健康后，从局域网打开 `http://主机IP:3000`。请勿把此端口暴露到公网。默认配置无需创建 `.env`。旧面板若不支持可选的 `env_file`，请升级到 Compose v2.24+，或在不使用文件传参时删掉 `web` 下的 `env_file` 三行。

| 面板环境变量 | 用途 |
|---|---|
| `WEB_PORT` | 宿主机端口，默认 `3000`，占用时可改成 `3300` |
| `DOCKER_MIRROR` | Docker Hub 镜像源前缀，只影响 PostgreSQL 和可选的 cloudflared |
| `MEDIARY_IMAGE_REPO` | Web 及自动更新所用仓库，默认 `ghcr.io/fancydirty/mediary-scout` |
| `MEDIARY_UPDATER_IMAGE_REPO` | 更新助手仓库，默认 `ghcr.io/fancydirty/mediary-scout-updater` |
| `MEDIARY_TAG`、`MEDIARY_UPDATER_TAG` | 各自的部署标签，默认 `latest`。可指定已发布的日期标签，例如 `v2026.12.31` |

仓库名只填可信的镜像路径，不带协议、凭证和标签。拉取走 Docker 守护进程的网络与代理。更换仓库时请确认它同时提供日期标签、正确的提交标记和所需架构。只有 `updater` 挂载 Docker 套接字，具有控制宿主 Docker 的权限。不要给它映射端口。

远程访问可直接使用内置 OpenTunnel 或 Tailscale。镜像版没有源码目录，网页无法替你写入自建 cloudflared 配置。手动使用时，按下文配置专用入口和 `TUNNEL_TOKEN`，在面板启用 `tunnel` 配置或运行 `docker compose -f docker-compose.image.yml --profile tunnel up -d cloudflared`。只转发到 `web:3301`。

### 源码构建

需要本地编译或自定义构建参数时，使用仓库里的 `docker-compose.yml`。此方式需要完整仓库。

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
# 若宿主机 3000 端口已被其他服务占用，可改用其他端口（如 3300）：
# echo 'WEB_PORT=3300' >> .env
docker compose up -d        # 首次会构建 web 镜像,几分钟
```

> ### ⚠️ 墙内先看这个:Docker Hub 大概率拉不动
>
> 本项目的核心容器镜像均来自 Docker Hub（`postgres`、构建 web 用的 `node`、更新助手用的 `docker:27-cli`，以及可选的 `cloudflared`），
> 而 **Docker Hub 在中国大陆常年不稳定**。典型报错:
>
> ```
> failed to fetch anonymous token: Get "https://auth.docker.io/token...": EOF
> failed to resolve reference "docker.io/library/node:22-slim"
> read: connection reset by peer
> ```
>
> **这不是你配置错了,重试也没用**(作者实测重试十余次全失败)。在仓库根 `.env` 里
> 加一行镜像源,上述 Docker Hub 镜像会一起生效:
>
> ```bash
> echo 'DOCKER_MIRROR=docker.1ms.run' >> .env
> docker compose up -d
> ```
>
> 已实测可用(2026-08-01,大陆直连,以下四个镜像站均可拉取所需 Docker Hub 镜像):
>
> | 镜像源 | 备注 |
> |---|---|
> | `docker.1ms.run` | 作者实测首选 |
> | `dockerproxy.net` | |
> | `docker.m.daocloud.io` | |
> | `hub.rat.dev` | |
>
> **公共镜像站会轮流失效 —— 一个不通就换下一个,别只记住一个。** 验证某站可用:
>
> ```bash
> docker pull docker.1ms.run/library/node:22-slim
> ```
>
> 留空(默认)= 直连 Docker Hub 官方,**境外网络无需任何设置**。
>
> 另一条路是给 Docker daemon 配全局 `registry-mirrors`(`/etc/docker/daemon.json`),
> 效果一样。`DOCKER_MIRROR` 的好处是只影响本项目、不需要 root、不用重启 daemon。

打开 `http://<你的主机>:3000`。第一次使用巡影 2.0 时，选「在这里开始」就能独立使用，默认关闭同步。已有影院可以直接连接。升级保留原有片库和配置。

1. 在 **设置 → 网盘与片源** 连接网盘。115、夸克、UC、天翼、123、光鸭均支持扫码登录。[PikPak 网盘](pikpak.md) 支持扫码或打开授权页，请按弹窗提示完成授权。
2. 导入已有媒体，用 TMDB 元数据整理片库。默认不启用资源搜索，仍可管理已有媒体（桌面版可直接用内置播放器观看；Docker 版在 **设置 → 播放** 开启「启用私人影院直连」后即可在浏览器或外部 Emby 播放器中观看）。

### 连接已有影院（多端同步）

1. 在作为影院主机的电脑或容器打开 **设置 → 多端同步**，开通或登录你的 [Mediary Sync 同步通行证](https://sync.mediaryscout.app/checkout) 邮箱账号，并逐块网盘确认设为「组内共用」还是「仅本机登录」（2.0 采用服务端托管加密主密钥，仅向通过验证的本人设备下发，无需手抄恢复密钥）。
2. 在其他设备上接入同一座影院：
   - **另一台电脑**：打开巡影，用同一个邮箱收验证码登录即可接入；
   - **Android 手机**：用同一个邮箱登录，或在影院主机的「设置 → 多端同步」里点 **「快捷登录」** 展示一次性二维码，用手机端扫码加入；
   - **Android TV 电视**：在电视端打开巡影，于主机的「设置 → 多端同步」里点 **「添加电视」** 输入配对短码（或用已登录手机扫码授权）即可接入。
3. 每座影院最多支持 **5 台设备**（1 台影院主机 + 最多 4 台观影设备，浏览器网页访问不占设备名额）。片库、观看进度、作品首选字幕、Cue 的偏好记忆、获准共享的网盘登录、分配给 Cue 且已保存的公网 HTTPS 模型配置以及主机远程访问链接会自动加密同步；播放倍速、音轨记忆、内网模型/私网连接器与 Cue 原始聊天留在本机。

**更换影院主机**　一座影院同一时间只有一台影院主机负责寻源、定时巡检和派单。原主机在线时，可在 **设置 → 多端同步 → 管理影院** 中将主机角色直接移交给另一台在线且已验证的桌面端设备；若需由新的容器/电脑接管或原主机已离线无法恢复，可在目标设备的「多端同步 → 管理影院」中按接管流程完成切换（新主机沿用追更排期，私网连接器与本机通知通道需在新主机单独连接）。

### 组成 / 端口

| 服务 | 镜像 | 说明 |
|---|---|---|
| `web` | `mediary-scout` 或本仓库 `Dockerfile` | Next.js + 进程内 worker（`instrumentation.ts` 自启），宿主机默认映射 `:3000`（可在 `.env` 设 `WEB_PORT=3300` 改端口） |
| `postgres` | `postgres:16-alpine` | 持久卷 `pgdata`;表首次查询自建,无需迁移 |
| `updater` | `mediary-scout-updater` 或 `updater/Dockerfile` | 网页更新助手 |

### 覆盖配置

`docker-compose.yml` 已设好数据库连接和运行适配器。额外配置放在仓库根目录的 `.env`，参照 `.env.example`；可以不创建此文件。

## 光鸭云盘(GuangYaPan)连接

光鸭云盘(迅雷旗下,2026 年上线)和 115、123 一样走两条路:

- 支持转存有权访问的光鸭分享和网盘自身的离线导入能力。其他网盘的分享链接不能直接转存到光鸭。

光鸭现已支持在设置页直接扫码登录，也可以手动粘贴 **`access_token` + `refresh_token`**（不是 cookie）。`access_token` 约 2 小时过期，`refresh_token` 会在过期时自动续期，续期后的新 token 自动写回该盘，无需你手动重粘。

### 1. 在设置页粘 token

**设置 → 网盘与片源 → 添加网盘 → 选「光鸭云盘」→ 切换到「手动填写 Token」**。最省事:把下面 Console 打印出来的内容(打印的两段、或它复制到剪贴板的 JSON,都行)整段粘到**第一个框**,再点框下方的 **「识别并拆分 token」**,两个框会自动填好;确认无误后点「连接光鸭」。(也可以仍按老办法手动把两个值分别粘进两个框。)连接时会用 token 校验登录态、并在你盘里建好 `Mediary Scout/{Movies,TV,Anime}` 分类目录。

### 2. 怎么拿到这两个 token

1. 用浏览器登录光鸭云盘网页版:**[https://www.guangyapan.com](https://www.guangyapan.com)**(或 app.guangyapan.com),确保已登录。
2. 按 **F12** 打开 DevTools → 切到 **Console(控制台)** 标签。
3. 粘贴并运行下面这段(它从 `localStorage` 里读出登录态。光鸭把凭证存在键 `credentials_<clientid>`,当前 clientid 是 `aMe-8VSlkrbQXpUR`,即键名 `credentials_aMe-8VSlkrbQXpUR`):

   ```js
   (() => {
     const clientId = "aMe-8VSlkrbQXpUR"; // 光鸭 web app 的 client_id
     const raw = localStorage.getItem(`credentials_${clientId}`);
     if (!raw) { console.warn("没找到 credentials_* —— 请确认已登录光鸭网页版后重试"); return; }
     const c = JSON.parse(raw);
     const out = { accessToken: c.access_token, refreshToken: c.refresh_token };
     console.log("accessToken:\n" + out.accessToken);
     console.log("\nrefreshToken:\n" + out.refreshToken);
     try { copy(JSON.stringify(out, null, 2)); console.log("\n(已复制到剪贴板)"); } catch {}
     return out;
   })();
   ```

   > 如果 `credentials_aMe-8VSlkrbQXpUR` 取不到(光鸭后续改了 clientid),在 Console 里跑 `Object.keys(localStorage).filter(k => k.startsWith("credentials_"))` 看实际键名,把后缀换进上面的 `clientId`。

4. 控制台会打印 `accessToken` 与 `refreshToken`(且尝试把 `{accessToken, refreshToken}` JSON 复制到剪贴板)。把打印的两段、或复制的 JSON,整段粘到设置页**第一个框**,点 **「识别并拆分 token」**即可自动填好两个框(不必手动分辨哪段是哪个)。

> 🔒 **别把 token 贴到任何公开地方**(issue、聊天群、截图、粘贴板网站)。它们等同你光鸭账号的登录态;只该出现在你自己实例的设置页里。

### 3. 来源致谢(API 逆向)

光鸭云盘的网盘 API 集成,基于开源项目 **[AList](https://github.com/AlistGo/alist)** 的 `guangyapan` driver(目录 [`drivers/guangyapan`](https://github.com/AlistGo/alist/tree/main/drivers/guangyapan))。该 driver 是本项目逆向光鸭 API 的来源,在此致谢。

## 天翼云盘连接

天翼云盘(中国电信)是第四个支持的品牌,走**转存分享**路径(`cloud.189.cn/t/…` 分享链,与夸克同模型;无磁力/离线 API,不支持磁力来源)。

- **连接**:设置 → 网盘与片源 → 添加网盘 → 选「天翼云盘」→ 默认用天翼云盘 App 扫码。扫码不便时点「手动填写 SSON」:浏览器登录 [cloud.189.cn](https://cloud.189.cn) 后,从开发者工具 → Application → Cookies 里复制 `SSON` 的值粘入。
- 会话由系统自动续期;显示「掉线」时重新扫码绑定同一账号即可恢复,追踪数据不丢。

## 123网盘连接

123网盘是第五个支持的品牌,和 115 一样两条路:**转存分享**(`123pan.com/s/…` 分享链;免费账号即可转存——转存是服务端秒传复制,不消耗提取流量)和**磁力**(走 123 自己的离线下载)。

- **连接**:设置 → 网盘与片源 → 添加网盘 → 选「123网盘」→ 默认用 123网盘 App 扫码(登录约 **90 天**有效)。扫码不便时点「手动填写 Token」:浏览器登录 [123pan.com](https://www.123pan.com) 网页版后,开发者工具 → Application → Local Storage 里找 `eyJ…` 开头的登录 token 整段粘入。
- token 到期后显示「掉线」,重新扫码即恢复。

## 可选自动追踪

连接网盘后，向影伴 Cue 主动找片或交办获取时，若尚未配置专用搜索源或未命中候选，主机可按需使用[公开网页免密联网补查](web-research.md)（要关闭公开网页补查，可在部署环境中设 `MEDIA_TRACK_EXA_MCP=0` 并重建容器）。

**按季定时自动追更**则需要接入你自己的搜索服务：在影院主机的 **设置 → 网盘与片源 → 片源** 点击「接入指引」复制指令交给编程助手配置并验证，或通过「影院连接器」连接已有兼容服务、导入来源定义。详见[来源接入、实测与 Agent Skill](sources.md)。

如果旧版 Compose 同时部署了自己的搜索服务，请先保留原容器和配置。2.0 不会自动读取旧版捆绑搜索源的配置。确认迁移前不要清理孤立容器。

## 可选增强

- **自己的 TMDB key**（设置 → 网盘与片源 → 字幕与资料 → TMDB 影视资料）：直连你自己的额度，调不通自动回退作者代理。
- **出站代理**（`.env` 设 `HTTP_PROXY` / `HTTPS_PROXY`）：墙内想用**自己的 TMDB token / 额度**或拉取 GitHub 更新时用得到。TMDB 的 API 主机（`api.themoviedb.org`）在国内常被单独阻断（官网能开 ≠ API 能通），直连不到你的 token 就用不上。给容器配一个能穿透的代理即可让常规出站请求（如 TMDB、GitHub 更新检查等；注：自定义资源连接器采用独立 DNS 钉死直连，不经过环境代理）走它：在仓库根 `.env` 里写 `HTTP_PROXY=http://172.17.0.1:7890` 和 `HTTPS_PROXY=http://172.17.0.1:7890`（`172.17.0.1` 是 Docker 默认网关，指向宿主机；端口换成你宿主上代理软件的实际端口，如 Clash 的 7890），再 `docker compose up -d`。`NO_PROXY` 可排除内网地址。**不设代理时行为不变**——TMDB token 留空走作者内置代理依旧开箱即用，这条只为「墙内 + 想用自己 token」准备。
  - **内置代理也连不上时同样用此法**(#83 实例,现已缓解):内置 TMDB 代理曾托管在 `*.workers.dev` 域名下,该域名在部分国内网络/运营商下会被整域阻断——症状是搜索报 `All N TMDB access(es) failed: TimeoutError`(N 为通道数,未配 token 时为 1)。**现默认代理已换自定义域名 `tmdb-proxy.mediaryscout.app`,绝大多数国内网络可直连**;若你的网络连它也阻断,再按上面配 `HTTP_PROXY` / `HTTPS_PROXY` 让容器出站走代理。
  - **WSL2 部署注意**(#83 踩坑实录):容器内的 `127.0.0.1` 指容器自身,填 Windows 宿主上的代理要用 WSL2 虚拟网卡的宿主 IP;且 Windows 防火墙常拦截来自 WSL2 虚拟网卡的入站连接(即使代理软件开了「允许局域网连接」),需要放行防火墙或在 WSL2 内起一层转发(监听 0.0.0.0 转发到 127.0.0.1:代理端口),容器再指向 WSL2 自身 IP。
- **AI 模型与字幕**：可配置 OpenAI 兼容模型接口；字幕服务也可按需单独启用。

## 从你的设备访问

局域网内用浏览器打开 `http://<主机局域网IP>:3000`。如配置过 `WEB_PORT`，请填写实际端口。**不要把这个端口映射到公网**。

### 访问锁

在 **设置 → 系统与更新 → 访问与安全** 管理实例访问密码和远程访问。本机和局域网浏览器默认直接进入。内置 Tailscale 验真后免密进入。OpenTunnel 与自建公网反代共用实例访问密码。**四个入口进入后都拥有完整主机管理权限**（可管理网盘、模型凭证、片源、追更和远程入口，涉及 Mediary Sync 账号持有人专属操作时仍需验证同步账号）。浏览器不占同步设备名额，独立同步客户端的角色不变。

- 首次设密请从本机、局域网或已连接的内置 Tailscale 打开 **访问与安全 → 访问密码与浏览器**。公网未设密码时只显示指引。
- 在公司、宿舍或合租网络中，设密后打开 **局域网访问也需要密码**，输入当前密码确认。当前局域网浏览器保持登录，其他本机和局域网浏览器需解锁。也可在 `.env` 中设置 `MEDIA_TRACK_REQUIRE_LAN_AUTH=1` 强制开启，设密后才生效。桌面版内嵌窗口和已验真的内置 Tailscale 不受影响。
- 公网默认「本次访问（最长 8 小时）」，局域网默认「在此浏览器保留 30 天」。前者使用会话 Cookie，浏览器可能恢复上次会话。两者都从解锁时计时，不随使用续期。局域网支持 HTTP，但 HTTP 不加密密码和会话，网络不可信时请使用 HTTPS 或内置 Tailscale。
- 解锁后可选「锁定此浏览器」，只撤销当前会话。同源标签页会一起遮挡。断网时请在遮挡页重试，直到确认锁定。展开浏览器列表可按入口和地址逐个撤销。
- 重设、清除密码和切换局域网验证都需要当前密码。改密撤销所有旧会话，已开启局域网验证时会为发起改密的局域网浏览器续签。清密会复位局域网开关。**清除密码仅限从本机、局域网或已验证的 Tailscale 执行，且须先关闭 OpenTunnel 并取消配置 `MEDIA_TRACK_PROXY_ORIGIN`**。锁定或改密不会退出同步、删除设备或轮换独立播放器密钥。已签发的网盘直链可能继续有效到期。
- 升级前备份数据库与数据卷，确认能从本机或局域网进入。升级保留密码、节点身份和域名，旧网页会话和临时邀请失效。回退前先关闭旧版不兼容的入口并重设密码，保留局域网恢复路径。Go 和 Web 必须使用同一版本。

### Tailscale 私有组网

Docker 版内置 [tsnet](https://tailscale.com/docs/features/tsnet)，默认关闭。巡影在私网中是独立节点，无需挂载 TUN 或给容器特权。

1. 在 **设置 → 系统与更新 → 访问与安全 → Tailscale 私网** 打开开关，点击 **前往 Tailscale 授权**，确认设备与网络。如需审批，请在 Tailscale 管理台批准该节点。
2. 在手机、电脑或电视连接同一私网，打开巡影的 `http://100.x.y.z`（80 端口）。设备间连接由 WireGuard 加密。**免密进入，拥有完整站主权限。请只将可信设备加入私网。与他人共享时，请用 [Tailscale ACL](https://tailscale.com/docs/features/access-control/acls) 限制巡影端口的访问。**
3. 如需 HTTPS，请在 Tailscale 管理台开启 MagicDNS 与 HTTPS，再选择「启用 HTTPS 域名」。证书就绪后，`https://…ts.net`（443 端口）与私网 IP 可同时使用。等待证书期间 IP 仍可用。

关闭开关会中断该入口，保留节点身份。要彻底移除设备，请在 Tailscale 管理台操作。可用 `MEDIA_TRACK_TAILNET=0` 停用此功能。宿主机自行组网的地址不具备内置桥接凭据。

### OpenTunnel 公网访问

Docker 主机默认关闭公网入口。在 **设置 → 系统与更新 → 访问与安全 → OpenTunnel 公网** 打开开关。尚未设密时，先自定并保存实例访问密码。主机通过 [OpenTunnel](https://github.com/anomalyco/opentunnel) 自动分配 `*.opentunnel.xyz` HTTPS 地址并支持一键复制，无需开放路由器端口。

关闭开关将断开隧道并撤销此入口的浏览器授权，自建反代会话不受影响。重新开启时保留原地址。可在 `.env` 用 `MEDIA_TRACK_REMOTE_ACCESS=0` 停用该功能。若希望恢复功能时保持关闭，请先关闭开关。

### 自建反代与原有 Cloudflare 入口

**反代必须连接专用公网入口。不要把局域网端口作为公网回源。** 在部署目录的 `.env` 设置外部 HTTPS 来源，使用小写域名，无路径、端口或尾斜杠。未设置时不开启专用入口。

```dotenv
MEDIA_TRACK_PROXY_ORIGIN=https://cinema.example.org
MEDIA_TRACK_PROXY_PORT=3301
MEDIA_TRACK_PROXY_BIND=0.0.0.0
```

默认监听容器内 `127.0.0.1:3301`。上例的 `0.0.0.0` 用于容器间连接，只让可信反代所在的隔离网络访问，不要对公网发布端口。重建 Web 容器后，将同一容器网络中的 Cloudflare Tunnel、Caddy 或 Nginx 指向 `http://web:3301`，保留精确的外部 Host、Origin 和请求路径，关闭私有页面缓存。例如 Caddy 配置如下。

```caddyfile
cinema.example.org {
    reverse_proxy web:3301
}
```

若反代运行在宿主机，在 Compose 的 web 服务下额外映射 `127.0.0.1:3301:3301`，回源使用 `http://127.0.0.1:3301`。上游拒绝不匹配的 Host，并清除来路不明的转发头。旧部署请保留原有前置鉴权，先验证匿名访问只到门禁、登录与锁定可用，再切换流量。旧 Cloudflare 入口可用 `MEDIA_TRACK_RETIRE_CF_WEB=1` 停用，含虚拟 Emby。修改环境变量后重建 Web 容器。

可设置 `MEDIA_TRACK_LAN_ORIGIN=http://<局域网IP>:<端口>` 指定播放器和片源配置助手可达的局域网地址。助手仍需在主机或内网运行，并单独获得限时授权。公网地址不能代替助手的内网连接。

### 播放路径

**设置 → 播放 → 私人影院直连服务** 提供独立的播放器地址、用户名和密钥。详见[虚拟 Emby](virtual-emby.md)。115、123、光鸭、天翼和 PikPak 走 302 直连。局域网与 Tailscale 设备直连、Peer Relay、可确认的自建 DERP 还支持夸克、UC 代理流。公共 DERP、路径未知、OpenTunnel 与自建反代仅支持五盘直连。路径变化时会中断不再允许的代理流，管理权限不变。

## 安全

- 局域网访问默认免密，请限制能访问主机端口的设备。关闭路由器上的端口映射、DMZ 和 UPnP 自动打洞。公网 VPS 应限制宿主监听地址，例如 `127.0.0.1:3000:3000`。
- 内置后台任务无需配置密钥。如用外部定时任务调用 `/api/workflows/run-next` 或 `/api/workflows/run-type3`，请设置非空 `MEDIA_TRACK_WORKER_SECRET` 并在请求头 `x-media-track-worker-secret` 中传入相同密钥。
- 内置 OpenTunnel 有独立的远程鉴权入口。请勿用外部隧道工具直接转发局域网端口。
- 只连接你有权访问的网盘及服务。

## 忘记访问密码怎么办

在主机部署目录运行随镜像提供的重置命令。它会生成并显示新密码，撤销所有浏览器会话，保留局域网验证设置。请妥善保存新密码。

```bash
docker compose exec web node scripts/reset-password.mjs
```

## 国内构建加速(Docker Hub 常年不稳定)

内置 Tailscale 由独立 Go 构建阶段编译，运行镜像只带可执行文件（默认已配置 `https://goproxy.cn|https://proxy.golang.org,direct` 双源自动容错，国内与海外网络均可直连拉取；如需自定义也可在部署目录的 `.env` 中通过 `GOPROXY` 覆写）。

Docker Hub 在国内可能不稳定，导致首次 `docker compose up` 构建或拉取失败。以下镜像加速仅适用于 Docker Hub。典型报错：

```
failed to fetch oauth token: Post "https://auth.docker.io/token": ... i/o timeout
DeadlineExceeded / dial tcp ...:443: i/o timeout
```

解决办法是**给 Docker 配一个国内 registry 镜像**。按你的平台来 —— ⚠️ 两者方式不同,别搞混:

**Docker Desktop(macOS / Windows)** — 不是改 `daemon.json` 文件、也没有 `systemctl`:
1. 打开 **Settings(设置)→ Docker Engine**;
2. 在那段 JSON 里加上 `registry-mirrors`(和已有字段并列):
   ```json
   {
     "registry-mirrors": ["https://docker.1ms.run"]
   }
   ```
3. **Apply & Restart**(应用并重启),等鲸鱼图标变绿再重试 `docker compose up -d`。

**Linux(含软路由 / NAS,直接装的 Docker Engine)**:把镜像写进 `/etc/docker/daemon.json` 的 `registry-mirrors`,然后 `sudo systemctl restart docker`:
```json
{ "registry-mirrors": ["https://docker.1ms.run"] }
```

**npm 也慢的话**,构建时换国内源:
```bash
docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com
```

> 镜像地址会失效/限速,`docker.1ms.run` 只是示例;搜「Docker 镜像加速 可用」找当前能用的即可。配好后,所有 **Docker Hub** 镜像(`postgres`、构建 web 用的 `node`、`cloudflared`)都会走镜像 —— 本仓库 Dockerfile 已**特意不写 `# syntax=` 指令**,避免它绕过镜像、第一步就卡死(见 #46)。

作者实测在带镜像加速的软路由(iStoreOS)上一把过。

## 升级

### 预构建镜像的一键更新与回退

在「设置 → 系统与更新」选择「立即更新」，或开启「每天自动更新」。更新助手先备份 PostgreSQL，再按发布标签拉取 Web 镜像。拉取期间旧版继续服务。助手会暂停新任务，等已有任务结束后才切换。无法确认空闲、备份失败或拉取失败时，旧容器保持运行。

切换时助手会保留原容器，检查新容器的 `/app/data` 卷、`/app/BUILD_COMMIT` 和 `/api/health`。检查失败会直接重启原容器，无需重新下载。切换中断时，助手重启后会按 `updater-state` 卷内的记录恢复。通过检查后才删除原容器。**回退只恢复 Web 容器，不会覆盖数据库或数据卷。** 跨版本迁移前请另行备份。

- 数据库备份位于 `updater-backups` 卷的 `/backups/pre-update-*.sql.gz`，保留最近 5 份。可用 `docker compose -f docker-compose.image.yml cp updater:/backups ./backups` 导出。备份含敏感凭据，请加密离机保存。
- 更新期间不要同时在面板重建容器或清理卷。手动恢复时先在助手的 `/state/status.json` 核对原容器 ID、原名和备份名。确认替换容器已停止并释放原名，再将备份容器改回原名并启动。助手确认原镜像、数据卷和健康检查后即可再次更新。
- 网页只替换 `web`，不会改面板中的 YAML。若要固定版本，请关闭自动更新并同步面板里的标签。手动重建时先确认所选标签，保留原项目名和命名卷。若发布说明要求升级助手，单独拉取并重建 `updater`。

```bash
docker compose -f docker-compose.image.yml pull updater
docker compose -f docker-compose.image.yml up -d --no-deps updater
```

维护者可通过 [Docker 镜像发布工作流](../.github/workflows/docker-image.yml) 发布两个架构的镜像。推送有效日期标签会自动构建。手动运行时，填写现有标签可重建其精确提交，留空只发布 `sha-<完整提交号>`。仅最新有效发布标签可在两个镜像验证通过后更新 `latest`，手动运行可取消 `push_latest`。GHCR 使用内置 `GITHUB_TOKEN`。首次发布后请确认两个包允许公开拉取。仅同时设置 `DOCKERHUB_USERNAME` 和 `DOCKERHUB_TOKEN` 时才同步发布到该 Docker Hub 账号。

### 源码部署的命令行升级

```bash
./scripts/deploy.sh
```

`scripts/deploy.sh` 会 `git pull` → 重建 `web` → `up -d` → **验证跑起来的容器确实是刚拉取的 commit**(读容器内 `BUILD_COMMIT` 和 `HEAD` 比对,不一致直接报错退出)。等价于 `docker compose up -d --build`,但多了那道**自校验**,并且不用 `--no-cache`。

> **为什么要自校验?** 升级最阴的失败是**静默回退**:`git pull` 之后容器仍在跑**旧代码**,而所有常规信号都在骗你——宿主 `git rev-parse HEAD` 显示的是新 commit(和容器里实际跑的代码无关),盯镜像 hash 也没用(`--no-cache` 重建每次 hash 都不同,纯粹是构建不确定性)。#88–#98 就是这样连续五次「部署成功」实则一整天跑旧代码。所以真正的护栏不是缓存技巧,而是**一道检查**:把镜像构建时刻的 commit 盖进 `BUILD_COMMIT`,部署后比对运行容器的 `BUILD_COMMIT` 是否等于 `HEAD`,不等就报错——无论病根是构建缓存、`git pull` 空转、还是容器没被重建,都会当场暴露而非静默溜过。
>
> `deploy.sh` 顺带传 `GIT_SHA=$(git rev-parse HEAD)` 作构建参数,Dockerfile 用它在 `COPY . .` 前触发缓存失效(ARG 在**首次使用**时 cache-miss,连带其后各层重建),每换 commit 强制重传源码 + 重建,而慢的 `npm ci` 依赖层仍走缓存。**不必 `--no-cache`**(那会把依赖层也丢掉,慢几分钟)。装了 buildx / 用内置 BuildKit 的宿主本就内容寻址、`COPY` 可靠,这层主要是给用**经典构建器**(`DOCKER_BUILDKIT=0` 或很老的 Docker)的自部署者兜底;两种构建器下都正确无副作用。
>
> 手动等价执行 + 校验（注意 `deploy.sh` 不会擅自把分离 HEAD 切回 `main`；若此前停在某个发布标签的 detached HEAD 上，请先显式切回你正在跟踪的分支，或传入 `MEDIARY_DEPLOY_BRANCH=<分支名>`）：
> ```bash
> # 确保当前处于目标跟踪分支（而非 detached HEAD）：
> git symbolic-ref --short HEAD
> git pull --ff-only
> GIT_SHA=$(git rev-parse HEAD) docker compose up -d --build
> # 核对容器真在跑新代码（应等于上面的 HEAD）：
> docker compose exec web cat BUILD_COMMIT
> ```

### 源码部署的网页一键更新

设置 → 系统与更新会列出新的发布版本，自托管实例上有「立即更新」。

新装的实例直接就有。从还没有更新助手的旧版本升级上来的，要先手动升级一次，更新助手容器才会起来。在部署目录运行：

```bash
./scripts/deploy.sh
```

一次更新会等正在跑的任务结束，把数据库备份到 `backups/pre-update-*.sql.gz`（只留最近 5 份），然后构建新版本——这段时间旧版本继续服务。构建好了先暂停开始新任务（已经排队的会留到新版本再跑），等正在跑的任务结束再替换，网页大约有一分钟打不开。接着检查新版本，没通过就自动回到旧版本；更新助手中途被重启，也会在重新启动后自动回到旧版本。

它不会覆盖你改过的已跟踪文件。配置写在 `.env`。

设置 → 系统与更新里还有「每天自动更新」，默认关。打开后选一个整点（北京时间），到点若有新发布版本就自动更新一次；有获取任务在进行时会等它结束，和手动点「立即更新」一样。同一个发布版本连续两次没更新成功，就不再自动重试，直到你手动点一次「立即更新」。

从 GitHub 下载新版本时，设了 `.env` 里的 `HTTPS_PROXY` / `HTTP_PROXY` 就走它——和应用其余出站请求（TMDB 等）同一个代理；没设就直连。改了 `.env` 要在部署目录运行 `docker compose up -d` 才会生效。

只有更新助手容器挂 Docker socket。它不映射任何端口，只接受「更新到这个发布标签」，令牌只有 web 容器能读。更新助手不会更新自己：一键更新只替换 web 容器。某个版本如果改了 `updater/`，发布说明会写明，那时在部署目录运行 `docker compose up -d --build updater`；运行 `./scripts/deploy.sh` 时它也会一并重建。

## 备份与恢复（pgdata）

### 主库凭据和密钥

新版首次启动时自动加密主库已有的网盘登录态、115 兼容副本和敏感设置，保留原登录状态。后续写入和后台续期都使用 AES-256-GCM。迁移完成后的 `pg_dump` 和更新助手备份只含这些字段的密文，仍有片库、账号、聊天等私密数据，请加密保管整份备份。**首次升级前生成的自动备份、旧快照和旧版数据库文件可能仍含明文**，升级不会改写这些文件。旧版程序无法读取新密文，回退时请配套恢复升级前的备份。

- Docker / NAS 默认把主库密钥放在 `mediary-data` 卷的 `/app/data/.vault-keys/`，与 `pgdata` 和 `updater-backups` 分开。请单独加密备份整个密钥目录。恢复后保持 Web 进程的 UID 所有权、目录权限 `0700` 和文件权限 `0600`。使用模型中心或多端同步时还需保留 `.model-center-keys/` 和 `.sync-keys/`。
- 桌面版使用 Electron 安全存储托管主库密钥。请保留应用数据目录中的 `.sync-keys/` 及对应的系统钥匙串或 Windows 用户凭据。单独复制 `mediary.db` 无法在另一台机器解密。
- 如需将主库密钥放在所有数据卷之外，在**首次启动新版前**给 `web` 容器设置 `MEDIARY_MASTER_KEY_FILE`，指向单独只读挂载的密钥文件。也可只设置 `MEDIARY_MASTER_KEY`，但容器环境变量会向有权查看容器配置的人暴露。二者只设一个。密钥为随机 32 字节，文本格式支持 64 位十六进制、标准 Base64 或无填充 Base64URL。可用 `openssl rand -hex 32` 生成。多个 Web 实例连接同一主库时必须使用同一把密钥。

在恢复数据库后、启动 Web 前，先恢复原来的密钥。密钥丢失或不匹配时程序会拒绝打开凭据。不要删除库中的密钥标记，也不要用新随机值替换旧密钥。若从默认文件迁移到外部托管，须将原密钥文件中的 **32 个二进制字节**转换为上述文本格式，验证可恢复后再移除原文件。

### 从 1.x 升级与回退

2.0 首次启动时会在改表前锁定旧表，把当前 PostgreSQL schema 的快照写入数据卷的 `/app/data/backups/pre-v2-*.snapshot.json.gz`，保留最近 5 份。备份失败会中止启动，请检查卷权限、空间及旧表结构。全新安装和已升级的库跳过此步骤。仅在已有可恢复的独立备份时，才考虑用 `MEDIA_TRACK_V2_MIGRATION_BACKUP=0` 显式跳过。快照含账号、网盘凭据等敏感信息，压缩和校验不能替代加密保管。

旧版影片可以照常管理与播放（Docker 网页端开启「启用私人影院直连」即可播放）。需要自动追更时，可在「设置 → 网盘与片源 → 片源 → 影院连接器」重新连接仍在运行的旧搜索服务，或接入新连接器。旧网页会话需要重新登录。

**回退会覆盖目标库中升级以来的改动。** 先另存当前数据库及数据卷，停止所有写入者，保留 PostgreSQL 和 2.0 的 Web 镜像。以下命令使用该镜像内的脚本，第一条恢复命令只校验文件。

```bash
docker compose stop web
docker compose run --rm --no-deps web node scripts/restore-v2-snapshot.mjs --latest --dry-run
docker compose run --rm --no-deps web node scripts/restore-v2-snapshot.mjs --latest
```

可用 `--file /app/data/backups/<文件名>` 指定快照。默认恢复到快照中的 schema，`--schema <名称>` 可指定另一已存在的目标 schema。恢复成功后再启动匹配的 1.x 版本。再次启动 2.0 会重新升级。此快照只含数据库表，字幕文件、同步密钥和远程访问身份仍需单独备份。

### 数据卷与日常备份

使用 Tailscale 时请加密备份同一数据卷中的 `/app/data/tailnet/`，包括节点密钥及启用状态。不要共享、提交到仓库或同时在多台主机使用这份身份。迁移前先停止旧主机。仅恢复数据库不会恢复私网设备身份。

使用 OpenTunnel 时还需备份 `mediary-data` 卷中完整的 `/app/data/remote-access/`。这里包含地址、路由和私钥，数据库备份不包含它们。请加密保管，迁移前关闭旧主机，在新主机首次启动前恢复原目录权限和内容。不要同时运行同一份身份。重建容器可沿用原地址，丢失身份文件后无法保证恢复原地址。

自托管时 Postgres 数据在 compose 卷 `pgdata` 里，是媒体库/追踪状态的唯一真相。建议定期备份：

```bash
# 在仓库根目录
./scripts/pg-backup.sh ./backups
# → backups/mediatrack-YYYYMMDD-HHMMSS.sql.gz
```

恢复（`pg-backup.sh` 使用标准 `pg_dump` 不含 `--clean`；恢复前先用 `gzip -t` 校验备份文件完整无损，再停 `web`、重建空白 `mediatrack` 库并在单事务 + `ON_ERROR_STOP=1` 下完整导入，全部成功后才重新启动 `web`）：

```bash
FILE="backups/mediatrack-YYYYMMDD-HHMMSS.sql.gz"
gzip -t "$FILE" \
  && docker compose stop web \
  && docker compose exec -T postgres dropdb -U mediatrack --if-exists mediatrack \
  && docker compose exec -T postgres createdb -U mediatrack mediatrack \
  && (gunzip -c "$FILE" | docker compose exec -T postgres psql --single-transaction -v ON_ERROR_STOP=1 -U mediatrack -d mediatrack) \
  && docker compose start web
```

也可直接备份 Docker 卷目录（停库后拷贝），但逻辑备份（pg_dump）更便携。

### 定时备份（host crontab 示例）

在部署机用户 crontab 里加一行即可（路径改成你的仓库目录）：

```cron
# 每天 03:30 备份 pgdata；保留最近 14 天
# 若要固定北京时间，在 crontab 顶部加: TZ=Asia/Shanghai
30 3 * * * cd /path/to/mediary-scout && ./scripts/pg-backup.sh ./backups >>./backups/cron.log 2>&1
0 4 * * * find /path/to/mediary-scout/backups -name 'mediatrack-*.sql.gz' -mtime +14 -delete
```

把 `backups/` 目录同步到机外（对象存储 / NAS / 另一台机器）再算真正有备份。

