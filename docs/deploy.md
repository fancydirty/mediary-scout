# Deploy Mediary Scout

Mediary Scout 有两种部署方式:

| | 桌面版(macOS / Windows) | Docker Compose (服务器) |
|---|---|---|
| 适合 | 自己用,不想折腾 Docker | NAS / 软路由 / VPS / 闲置 PC |
| 数据层 | SQLite(本地文件) | Postgres |
| 部署 | 下载 DMG / EXE 安装 | `docker compose up -d` |
| 下载 | [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases) | 本指南下方 |

**桌面版**:去 [Releases](https://github.com/fancydirty/mediary-scout/releases) 下载 `.dmg` 或 `.exe`,打开安装,启动后在设置里配网盘和 AI 模型即可,有新版本时应用会提示你下载。详见 [README → 安装](../README.md#安装)。

**Docker 版**:继续往下看。

---

> **English summary.** `docker compose up -d` starts the web app, Postgres, and the update helper. Open `http://<host>:3000` and connect a personal drive in Settings. For optional automated tracking, configure your own resource connector. For remote access, enable **OpenTunnel** from your LAN in **设置 → 播放 → 远程访问** or use a private mesh such as Tailscale. Keep `:3000` off the public internet.

一行命令启动 Web、Postgres 和更新助手。本指南覆盖部署、网盘连接、远程访问、升级和备份。

## 目录
- [让 AI agent 帮你部署](#让-ai-agent-帮你部署)
- [选择你的宿主](#选择你的宿主)
- [Compose 快速开始](#compose-快速开始)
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
   - OpenTunnel（公网 HTTPS 地址，需在家里主动开启，支持四盘直连）
   - Tailscale（私网访问，设备直连或走私人中继时支持六盘）
3. **要连接哪块网盘？** 可选夸克、UC、115、光鸭、123 或天翼。要使用自动追踪，再配置用户自己的资源连接器。

## 可选——一句话问,都不需要就跳过
4. 这些可选项有想现在配的吗?都不需要就回「跳过」:
   - 通知推送(Bark / Server酱 / 企业微信 / webhook)
   - 自己的 TMDB key(不配默认走作者代理,开箱即用)
   - 用户自己的资源连接器和字幕服务
   - 国内构建加速(registry mirror + npm 镜像)

## 然后执行
- `git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout`
- 国内构建加速(首次 `up` **之前**):按本文「国内构建加速」一节配镜像加速——Linux(软路由 / NAS 上直接装的 Docker)改 `/etc/docker/daemon.json`,Docker Desktop(macOS / Windows)在它自己的设置里改;npm 镜像用 `docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`
- `docker compose up -d`(首次构建要几分钟)
- 单用户单实例：局域网内免密访问。若经 Nginx / Caddy / Traefik / FRP 等自建反代暴露，**必须在反代层启用前置鉴权**。
- 选 OpenTunnel 时，由用户在可信局域网的「设置 → 播放 → 远程访问」开启。不要代用户在聊天里传密码、二维码或登录链接。
- 选择 Tailscale 时，由用户从局域网「设置 → 播放 → Tailscale 私网」完成授权。观看设备需连接同一私网。不要代替用户在聊天里传授权链接、登录码或设备凭据。
- 打开 `http://<主机>:3000`,带用户走设置页(网盘 / AI 模型 / 可选项)
- 确认跑起来,报出网址,并告诉用户:以后在「设置 → 更新与安全」里一键更新(也可以打开每天自动更新);命令行升级用 `./scripts/deploy.sh`
````

## 选择你的宿主

任何能跑 Docker 的常开机器都行。挑一个:

- **NAS(群晖 / 威联通 / unRAID)** —— 最推荐(常开、省电)。群晖用 Container Manager、威联通用 Container Station、unRAID 用 Community Apps 的 Compose Manager 插件,把本仓库 `docker-compose.yml` 贴进去起即可。`pgdata` 卷落在阵列/SSD 上。
- **软路由(iStoreOS 等)** —— 作者实测在带镜像加速的 iStoreOS 上一把过。用 Docker 插件或 ssh 跑 compose;软路由存储小,`pgdata` 指到外挂盘。
- **闲置 PC / Linux 主机** —— 装 Docker + Compose 插件,`git clone` 后 `docker compose up -d`。睡眠会停巡检,建议设为常开。
- **VPS** —— 跑得动;115/夸克转存走网盘服务端,VPS 带宽不影响转存速度,只要能连上网盘 API 即可。⚠️ VPS 在公网,务必看[安全](#安全)。

下面的 compose 步骤在以上任何宿主都一样。

## Compose 快速开始

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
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

1. 在 **设置 → 网盘与片源** 连接网盘。115、夸克、UC、天翼、123、光鸭均支持扫码登录。
2. 导入已有媒体，用 TMDB 元数据整理片库。默认不启用资源搜索，仍可管理和播放已有媒体。

### 连接已有影院

1. 在现有电脑或容器打开 **设置 → 设备与同步 → 邀请其他设备**。确认每块盘使用共享登录还是仅本机登录，创建同步组，妥善保存 `MS1-` 恢复密钥。已有同步组可直接点「邀请新设备」。
2. 新电脑或容器选「连接已有影院」。可用已配对手机的 **设置 → 设备与同步 → 连接新电脑** 扫码，核对两边数字一致后确认，主机需要在线。也可以选择「使用邀请码」。已有片库的设备从设置中加入，先确认合并范围和网盘登录方式。
3. 新设备默认用于观看、续播和下单。手机只能加入已有影院。每个影院最多 5 台设备。倍速、字幕大小、连播和原始聊天留在本机。片库、观看进度、影伴记忆、已授权的网盘登录和公网模型配置会加密同步。邀请码也是恢复密钥，只交给自己的设备。

**主机与备机**　在主机的「设备与同步」中点另一台电脑或容器旁的「管理」，可允许它在主机离线时接手。有对应网盘、可用片源和执行条件时，备机才会接单。内网片源留在原宿主，无法访问时订单会等待。备机不会因此获得管理权。主机恢复后，已完成的追更时段不会重跑。

**更换主机**　等当前任务结束，在原主机上选「管理 → 移交主机」。新主机沿用追更时间，内网片源和消息通道需在新主机连接。原主机已无法恢复时，在已加入的电脑或容器打开「原主机无法恢复」，用保存的密钥确认接管。

### 组成 / 端口

| 服务 | 镜像 | 说明 |
|---|---|---|
| `web` | 本仓库 `Dockerfile` | Next.js + 进程内 worker(`instrumentation.ts` 自启),`:3000` |
| `postgres` | `postgres:16-alpine` | 持久卷 `pgdata`;表首次查询自建,无需迁移 |
| `updater` | `updater/Dockerfile` | 网页更新助手 |

### 覆盖配置

`docker-compose.yml` 已设好数据库连接和运行适配器。额外配置放在仓库根目录的 `.env`，参照 `.env.example`；可以不创建此文件。

## 光鸭云盘(GuangYaPan)连接

光鸭云盘(迅雷旗下,2026 年上线)和 115、123 一样走两条路:

- 支持转存有权访问的光鸭分享和网盘自身的离线导入能力。其他网盘的分享链接不能直接转存到光鸭。

光鸭现已支持在设置页直接扫码登录，也可以手动粘贴 **`access_token` + `refresh_token`**（不是 cookie）。`access_token` 约 2 小时过期，`refresh_token` 会在过期时自动续期，续期后的新 token 自动写回该盘，无需你手动重粘。

### 1. 在设置页粘 token

**设置 → 网盘与片源 → 添加或重新登录网盘 → 选「光鸭云盘」标签页**。最省事:把下面 Console 打印出来的内容(打印的两段、或它复制到剪贴板的 JSON,都行)整段粘到**第一个框**,再点框下方的 **「识别并拆分 token」**,两个框会自动填好;确认无误后点「连接光鸭」。(也可以仍按老办法手动把两个值分别粘进两个框。)连接时会用 token 校验登录态、并在你盘里建好 `Mediary Scout/{Movies,TV,Anime}` 分类目录。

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

- **连接**:设置 → 网盘与片源 → 添加或重新登录网盘 → 选「天翼云盘」→ 用天翼云盘 App 扫码。扫码不便时点开「手动粘 SSON cookie」:浏览器登录 [cloud.189.cn](https://cloud.189.cn) 后,从开发者工具 → Application → Cookies 里复制 `SSON` 的值粘入。
- 会话由系统自动续期;显示「掉线」时重新扫码绑定同一账号即可恢复,追踪数据不丢。

## 123网盘连接

123网盘是第五个支持的品牌,和 115 一样两条路:**转存分享**(`123pan.com/s/…` 分享链;免费账号即可转存——转存是服务端秒传复制,不消耗提取流量)和**磁力**(走 123 自己的离线下载)。

- **连接**:设置 → 网盘与片源 → 添加或重新登录网盘 → 选「123网盘」→ 用 123网盘 App 扫码(登录约 **90 天**有效)。扫码不便时点开「手动粘 token」:浏览器登录 [123pan.com](https://www.123pan.com) 网页版后,开发者工具 → Application → Local Storage 里找 `eyJ…` 开头的登录 token 整段粘入。
- token 到期后显示「掉线」,重新扫码即恢复。

## 可选自动追踪

在 2.0 开发分支，绑定网盘后可以让 Cue 主动找片、交办获取。没有合适候选时可用 [Exa 免密联网补查](web-research.md)，会向 Exa 发送搜索词及所选公开网页地址。要关闭该功能，在部署环境中设 `MEDIA_TRACK_EXA_MCP=0` 并重建容器。

定时追更仍需接入自己的片源。在影院主机的「设置 → 网盘与片源」复制指令，让编程助手配置并验证搜索服务。也可以连接已有兼容服务或导入 HTTP JSON 定义。详见[来源接入、实测与 Agent Skill](sources.md)。

如果旧版 Compose 同时部署了自己的搜索服务，请先保留原容器和配置。2.0 不会自动读取旧版捆绑搜索源的配置。确认迁移前不要清理孤立容器。

## 可选增强

- **自己的 TMDB key**(设置 → 网盘与片源 → 高级设置):直连你自己的额度,调不通自动回退作者代理。
- **出站代理**(`.env` 设 `HTTP_PROXY` / `HTTPS_PROXY`):墙内想用**自己的 TMDB token / 额度**时用得到。TMDB 的 API 主机(`api.themoviedb.org`)在国内常被单独墙(官网能开 ≠ API 能通),直连不到你的 token 就用不上。给容器配一个能穿透的代理即可让全部出站请求(TMDB、外部搜索服务等)走它:在仓库根 `.env` 里写 `HTTP_PROXY=http://172.17.0.1:7890` 和 `HTTPS_PROXY=http://172.17.0.1:7890`(`172.17.0.1` 是 Docker 默认网关,指向宿主机;端口换成你宿主上代理软件的实际端口,如 Clash 的 7890),再 `docker compose up -d`。`NO_PROXY` 可排除内网地址。**不设代理时行为不变**——TMDB token 留空走作者内置代理依旧开箱即用,这条只为「墙内 + 想用自己 token」准备。
  - **内置代理也连不上时同样用此法**(#83 实例,现已缓解):内置 TMDB 代理曾托管在 `*.workers.dev` 域名下,该域名在部分国内网络/运营商下会被整域阻断——症状是搜索报 `All N TMDB access(es) failed: TimeoutError`(N 为通道数,未配 token 时为 1)。**现默认代理已换自定义域名 `tmdb-proxy.mediaryscout.app`,绝大多数国内网络可直连**;若你的网络连它也阻断,再按上面配 `HTTP_PROXY` / `HTTPS_PROXY` 让容器出站走代理。
  - **WSL2 部署注意**(#83 踩坑实录):容器内的 `127.0.0.1` 指容器自身,填 Windows 宿主上的代理要用 WSL2 虚拟网卡的宿主 IP;且 Windows 防火墙常拦截来自 WSL2 虚拟网卡的入站连接(即使代理软件开了「允许局域网连接」),需要放行防火墙或在 WSL2 内起一层转发(监听 0.0.0.0 转发到 127.0.0.1:代理端口),容器再指向 WSL2 自身 IP。
- **AI 模型与字幕**：可配置 OpenAI 兼容模型接口；字幕服务也可按需单独启用。

## 从你的设备访问

局域网内用浏览器打开 `http://<主机局域网IP>:3000`。如配置过 `WEB_PORT`，请填写实际端口。**不要把这个端口映射到公网**。

### OpenTunnel 公网访问

Docker 主机默认关闭公网入口。在可信局域网中用主机 IP 打开 **设置 → 播放 → 远程访问**，打开开关并确认。主机会通过 [OpenTunnel](https://github.com/anomalyco/opentunnel) 建立一个 HTTPS 地址，无需注册账号、配置域名或开放路由器端口。主机需要保持在线，域名、中继服务和证书续期依赖第三方服务。

- **浏览器**　原有访问密码继续有效。首次开启时如果没有密码，巡影会自动生成一个，只显示一次。也可在局域网点「扫码登录」，用自己的手机扫码并确认。二维码和登录链接只能使用一次，关闭弹窗或两分钟后失效，请勿转发。
- **设备管理**　网页登录可保留 30 天。在局域网打开「已登录的浏览器」可单独撤销。关闭远程访问会断开隧道并撤销这些浏览器的授权，保留隧道身份与地址供下次开启。已经取得网盘直链的播放器可能继续播放到直链过期。
- **播放器**　在同一页的「私人影院直连服务」选择「公网」，复制地址、用户名和访问密钥。公网支持 115、123、光鸭和天翼直连。夸克与 UC 需要家庭局域网、Tailscale 设备直连或私人中继。详见[虚拟 Emby](virtual-emby.md)。

在 `.env` 设置 `MEDIA_TRACK_LAN_ORIGIN=http://<局域网IP>:<端口>` 可指定播放器使用的内网地址。只允许局域网访问的安装可用 `MEDIA_TRACK_REMOTE_ACCESS=0` 停用该功能。若希望以后恢复功能时仍然关闭，先在设置页关掉开关。修改环境变量后需重建 Web 容器。

### Tailscale 私有组网

Docker 版内置 [tsnet](https://tailscale.com/docs/features/tsnet)，巡影在私网里是独立设备。默认关闭。无需给 NAS 另装 Tailscale，也无需开放公网端口、挂载 TUN 或给容器特权。

1. 在家里用主机的局域网 IP 打开 **设置 → 播放 → Tailscale 私网**。打开开关，点击 **前往 Tailscale 授权**。确认设备名和所属网络。如果网络需要管理员审批，在设备管理页批准这台新设备。
2. 在手机、电脑或电视上登录 Tailscale，连接同一个私网。打开巡影显示的私网地址。网页用访问密码登录，也能在局域网点 **扫码登录**，用自己的手机扫描并确认。登录码仅一次有效，两分钟后过期。公网与私网的浏览器授权可分别撤销。
3. 第三方播放器使用 **私人影院直连服务 → 服务器地址 → Tailscale**。复制显示的完整地址，使用页面上的用户名和访问密钥。请勿把网页登录地址或登录码当成服务器密码。

默认地址是 `http://100.x.y.z`（80 端口），仅在私网内监听。HTTP 本身不提供 TLS，设备间的连接由 Tailscale 的 WireGuard 加密。打开地址前先确认设备已连上 Tailscale。iPhone 可在 [VPN On Demand](https://tailscale.com/docs/features/client/ios-vpn-on-demand) 里设置离家自动连接，其他 VPN 可能影响自动连接。

如果播放器要求 HTTPS，或主机设置了 `MEDIA_TRACK_COOKIE_SECURE=1`，请在 Tailscale 管理台允许 MagicDNS 和 HTTPS，再在巡影 **连接说明** 中选择 **使用 HTTPS 域名**（443 端口）。签发证书会将该设备域名永久写入公开的证书透明度日志，服务仍只在私网内开放。切换地址后更新播放器地址并重新登录浏览器。

- 115、123、光鸭、天翼由网盘直接向播放器发送视频。夸克、UC 通过家庭主机串流，受家庭上行带宽影响。
- [设备直连、Peer Relay 和公共 DERP](https://tailscale.com/docs/reference/connection-types) 会随网络变化。巡影按当前设备判断路径。设备直连、私网设备中继或可确认的自建中继可用六盘。公共中继和路径未确认时仅开放四盘直连。播放途中退回公共中继会停止主机代理的视频。恢复直连后可重新播放。
- 主机可在 **Tailscale 私网** 查看最近一次访问的连接方式。各观看设备的实际路径可能不同。关闭开关会断开节点并撤销私网浏览器登录，保留本机设备身份，便于重新开启。要从网络移除设备，请在 Tailscale 管理台操作。
- 可用 `MEDIA_TRACK_TAILNET=0` 停用此功能。原宿主机自行组网的地址和端口不经过内置节点，无法提供上述路径判断。请勿将局域网端口或外部反代直接开放给不受信任的用户。

### 自建反代与原有 Cloudflare 入口

普通反代（Nginx、Caddy、Traefik、FRP、NAS 网关等）直连 Web 端口时，巡影无法单凭域名识别外网用户。请在反代层启用前置鉴权，或改用上方的访问方式。

原有 Cloudflare Tunnel 可继续使用。应先在局域网打开 **设置 → 更新与安全 → 访问密码** 完成设密，确保入站请求带有 Cloudflare 代理头，或使用 Cloudflare Access。切换到 OpenTunnel 不会自动删除原有隧道。如果原连接器还承担其他服务，可在确认新地址可用后，仅为这个实例设置 `MEDIA_TRACK_RETIRE_CF_WEB=1` 并重建 Web 容器。巡影会对带 Cloudflare 标记的请求返回 404，包括虚拟 Emby。移除该变量并重建即可恢复。

## 安全

- 局域网访问始终免密，请限制能访问主机端口的设备。关闭路由器上的端口映射、DMZ 和 UPnP 自动打洞。公网 VPS 应限制宿主监听地址，例如 `127.0.0.1:3000:3000`。
- 内置 OpenTunnel 有独立的远程鉴权入口。请勿用外部隧道工具直接转发局域网端口。
- 只连接你有权访问的网盘及服务。

## 忘记访问密码怎么办

本项目不发邮件，无需配 SMTP。如果在局域网内，直接打开「设置 → 更新与安全 → 访问密码」即可修改密码。清除密码前请先在「播放」中关闭 OpenTunnel 和 Tailscale。如果只能通过宿主机终端操作，可在部署目录里重设访问密码（请求从 `web` 容器内部带同源 `Origin` 发出，按局域网对待，重设后所有外网会话自动失效）：

```bash
printf '新密码: '; stty -echo; IFS= read -r PW; stty echo; echo
printf '%s' "$PW" | docker compose exec -T web node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{const r=await fetch("http://127.0.0.1:3000/api/auth/password",{method:"POST",headers:{"content-type":"application/json","origin":"http://127.0.0.1:3000"},body:JSON.stringify({password:s})});console.log(r.status,await r.text());process.exit(r.ok?0:1)})'
unset PW
```

## 国内构建加速(Docker Hub 常年不稳定)

内置 Tailscale 由独立 Go 构建阶段编译，运行镜像只带可执行文件。若 `go mod download` 无法访问默认模块代理，可在部署目录的 `.env` 用 `GOPROXY` 指定自己信任的 Go 模块镜像后重新构建。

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

```bash
./scripts/deploy.sh
```

`scripts/deploy.sh` 会 `git pull` → 重建 `web` → `up -d` → **验证跑起来的容器确实是刚拉取的 commit**(读容器内 `BUILD_COMMIT` 和 `HEAD` 比对,不一致直接报错退出)。等价于 `docker compose up -d --build`,但多了那道**自校验**,并且不用 `--no-cache`。

> **为什么要自校验?** 升级最阴的失败是**静默回退**:`git pull` 之后容器仍在跑**旧代码**,而所有常规信号都在骗你——宿主 `git rev-parse HEAD` 显示的是新 commit(和容器里实际跑的代码无关),盯镜像 hash 也没用(`--no-cache` 重建每次 hash 都不同,纯粹是构建不确定性)。#88–#98 就是这样连续五次「部署成功」实则一整天跑旧代码。所以真正的护栏不是缓存技巧,而是**一道检查**:把镜像构建时刻的 commit 盖进 `BUILD_COMMIT`,部署后比对运行容器的 `BUILD_COMMIT` 是否等于 `HEAD`,不等就报错——无论病根是构建缓存、`git pull` 空转、还是容器没被重建,都会当场暴露而非静默溜过。
>
> `deploy.sh` 顺带传 `GIT_SHA=$(git rev-parse HEAD)` 作构建参数,Dockerfile 用它在 `COPY . .` 前触发缓存失效(ARG 在**首次使用**时 cache-miss,连带其后各层重建),每换 commit 强制重传源码 + 重建,而慢的 `npm ci` 依赖层仍走缓存。**不必 `--no-cache`**(那会把依赖层也丢掉,慢几分钟)。装了 buildx / 用内置 BuildKit 的宿主本就内容寻址、`COPY` 可靠,这层主要是给用**经典构建器**(`DOCKER_BUILDKIT=0` 或很老的 Docker)的自部署者兜底;两种构建器下都正确无副作用。
>
> 手动等价执行 + 校验:
> ```bash
> # 一键更新后部署目录停在发布标签上,pull 需要一个分支(deploy.sh 自己也会先做这一步):
> git checkout main
> git pull --ff-only
> GIT_SHA=$(git rev-parse HEAD) docker compose up -d --build
> # 核对容器真在跑新代码(应等于上面的 HEAD):
> docker compose exec web cat BUILD_COMMIT
> ```

### 在网页里一键更新

设置 → 更新与安全会列出新的发布版本，自托管实例上有「立即更新」。

新装的实例直接就有。从还没有更新助手的旧版本升级上来的，要先手动升级一次，更新助手容器才会起来。在部署目录运行：

```bash
./scripts/deploy.sh
```

一次更新会等正在跑的任务结束，把数据库备份到 `backups/pre-update-*.sql.gz`（只留最近 5 份），然后构建新版本——这段时间旧版本继续服务。构建好了先暂停开始新任务（已经排队的会留到新版本再跑），等正在跑的任务结束再替换，网页大约有一分钟打不开。接着检查新版本，没通过就自动回到旧版本；更新助手中途被重启，也会在重新启动后自动回到旧版本。

它不会覆盖你改过的已跟踪文件。配置写在 `.env`。

设置 → 更新与安全里还有「每天自动更新」，默认关。打开后选一个整点（北京时间），到点若有新发布版本就自动更新一次；有获取任务在进行时会等它结束，和手动点「立即更新」一样。同一个发布版本连续两次没更新成功，就不再自动重试，直到你手动点一次「立即更新」。

从 GitHub 下载新版本时，设了 `.env` 里的 `HTTPS_PROXY` / `HTTP_PROXY` 就走它——和应用其余出站请求（TMDB 等）同一个代理；没设就直连。改了 `.env` 要在部署目录运行 `docker compose up -d` 才会生效。

只有更新助手容器挂 Docker socket。它不映射任何端口，只接受「更新到这个发布标签」，令牌只有 web 容器能读。更新助手不会更新自己：一键更新只替换 web 容器。某个版本如果改了 `updater/`，发布说明会写明，那时在部署目录运行 `docker compose up -d --build updater`；运行 `./scripts/deploy.sh` 时它也会一并重建。

## 备份与恢复（pgdata）

使用 Tailscale 时请加密备份同一数据卷中的 `/app/data/tailnet/`，包括节点密钥及启用状态。不要共享、提交到仓库或同时在多台主机使用这份身份。迁移前先停止旧主机。仅恢复数据库不会恢复私网设备身份。

使用 OpenTunnel 时还需备份 `mediary-data` 卷中完整的 `/app/data/remote-access/`。这里包含地址、路由和私钥，数据库备份不包含它们。请加密保管，迁移前关闭旧主机，在新主机首次启动前恢复原目录权限和内容。不要同时运行同一份身份。重建容器可沿用原地址，丢失身份文件后无法保证恢复原地址。

自托管时 Postgres 数据在 compose 卷 `pgdata` 里，是媒体库/追踪状态的唯一真相。建议定期备份：

```bash
# 在仓库根目录
./scripts/pg-backup.sh ./backups
# → backups/mediatrack-YYYYMMDD-HHMMSS.sql.gz
```

恢复（会覆盖当前库内容，先停写入/worker）：

```bash
gunzip -c backups/mediatrack-YYYYMMDD-HHMMSS.sql.gz \
  | docker compose exec -T postgres psql -U mediatrack -d mediatrack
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

