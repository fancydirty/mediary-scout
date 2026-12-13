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

> **English summary.** `docker compose up -d` starts the web app, Postgres, and the update helper. Open `http://<host>:3000` and connect a personal drive in Settings. For optional automated tracking, configure your own resource connector. Use a private mesh such as **Tailscale** for remote access; don't expose `:3000` directly to the internet.

一行命令启动 Web、Postgres 和更新助手。本指南覆盖部署、网盘连接、私有远程访问、升级和备份。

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
   - Tailscale(私有 mesh——家用推荐,无需公网 IP、自动加密)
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
- 单用户单实例：局域网内免密访问。远程访问优先推荐 Tailscale 私有组网；若经 Nginx / Caddy / Traefik / FRP 等非 Cloudflare 自建反代暴露，**必须在反代层启用前置鉴权（如 Basic Auth / Authelia / Authentik）**，切勿仅依赖内置访问密码（内置访问密码仅识别 Cloudflare 代理头）。
- Tailscale：按本文「从你的设备访问」在宿主与终端设备加入同一 tailnet，通过私有 IP 访问，不要把 `:3000` 裸挂公网。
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

天翼云盘(中国电信)是第四个支持的品牌,走**转存分享**路径(`cloud.189.cn/t/…` 分享链,与夸克同模型;无磁力/离线 API,Prowlarr 不适用)。

- **连接**:设置 → 网盘与片源 → 添加或重新登录网盘 → 选「天翼云盘」→ 用天翼云盘 App 扫码。扫码不便时点开「手动粘 SSON cookie」:浏览器登录 [cloud.189.cn](https://cloud.189.cn) 后,从开发者工具 → Application → Cookies 里复制 `SSON` 的值粘入。
- 会话由系统自动续期;显示「掉线」时重新扫码绑定同一账号即可恢复,追踪数据不丢。

## 123网盘连接

123网盘是第五个支持的品牌,和 115 一样两条路:**转存分享**(`123pan.com/s/…` 分享链;免费账号即可转存——转存是服务端秒传复制,不消耗提取流量)和**磁力**(走 123 自己的离线下载)。

- **连接**:设置 → 网盘与片源 → 添加或重新登录网盘 → 选「123网盘」→ 用 123网盘 App 扫码(登录约 **90 天**有效)。扫码不便时点开「手动粘 token」:浏览器登录 [123pan.com](https://www.123pan.com) 网页版后,开发者工具 → Application → Local Storage 里找 `eyJ…` 开头的登录 token 整段粘入。
- token 到期后显示「掉线」,重新扫码即恢复。

## 可选自动追踪

在主机的「设置 → 网盘与片源 → 资源连接器」添加兼容 Mediary Connector 协议的服务地址和可选访问密钥，也可单独配置 Prowlarr。没有配置适用的搜索源时不会发起资源搜索。

从旧版 Compose 部署升级时，请在替换 Compose 文件后运行 `docker compose up -d --remove-orphans`，启动新版并清理已移除的旧服务容器。

## 可选增强

- **自己的 TMDB key**(设置 → 网盘与片源 → 高级设置):直连你自己的额度,调不通自动回退作者代理。
- **出站代理**(`.env` 设 `HTTP_PROXY` / `HTTPS_PROXY`):墙内想用**自己的 TMDB token / 额度**时用得到。TMDB 的 API 主机(`api.themoviedb.org`)在国内常被单独墙(官网能开 ≠ API 能通),直连不到你的 token 就用不上。给容器配一个能穿透的代理即可让全部出站请求(TMDB / Prowlarr)走它:在仓库根 `.env` 里写 `HTTP_PROXY=http://172.17.0.1:7890` 和 `HTTPS_PROXY=http://172.17.0.1:7890`(`172.17.0.1` 是 Docker 默认网关,指向宿主机;端口换成你宿主上代理软件的实际端口,如 Clash 的 7890),再 `docker compose up -d`。`NO_PROXY` 可排除内网地址。**不设代理时行为不变**——TMDB token 留空走作者内置代理依旧开箱即用,这条只为「墙内 + 想用自己 token」准备。
  - **内置代理也连不上时同样用此法**(#83 实例,现已缓解):内置 TMDB 代理曾托管在 `*.workers.dev` 域名下,该域名在部分国内网络/运营商下会被整域阻断——症状是搜索报 `All N TMDB access(es) failed: TimeoutError`(N 为通道数,未配 token 时为 1)。**现默认代理已换自定义域名 `tmdb-proxy.mediaryscout.app`,绝大多数国内网络可直连**;若你的网络连它也阻断,再按上面配 `HTTP_PROXY` / `HTTPS_PROXY` 让容器出站走代理。
  - **WSL2 部署注意**(#83 踩坑实录):容器内的 `127.0.0.1` 指容器自身,填 Windows 宿主上的代理要用 WSL2 虚拟网卡的宿主 IP;且 Windows 防火墙常拦截来自 WSL2 虚拟网卡的入站连接(即使代理软件开了「允许局域网连接」),需要放行防火墙或在 WSL2 内起一层转发(监听 0.0.0.0 转发到 127.0.0.1:代理端口),容器再指向 WSL2 自身 IP。
- **AI 模型与字幕**：可配置 OpenAI 兼容模型接口；字幕服务也可按需单独启用。

## 从你的设备访问

默认 web 只监听宿主的 `:3000`（局域网内手机 / 电视浏览器直接开 `http://<宿主局域网IP>:3000` 即可）。想在外网（手机流量、出门在外）也能安全访问，推荐使用私有组网工具——**不需要公网 IP，也绝不要把 `:3000` 裸暴露到公网**。

### 推荐方式：Tailscale（私有 mesh，家用首选）

最简单也最安全。把宿主和你的手机 / 电脑 / 电视都加入同一个 Tailscale 网络（tailnet），设备之间用稳定私有 IP 互访，不经公网、自动端到端加密。

1. 宿主装并登录：`curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`（NAS 多有现成套件/插件）。
2. 手机 / 电脑 / 电视装 Tailscale app，登同一账号。
3. 任意设备开 `http://<宿主的-tailscale-IP>:3000`（或起个 MagicDNS 名字）。

家人也想用：把他们的设备加进你的 tailnet（或用 Tailscale 分享）即可，无需开放任何公网端口。

### 进阶：自有反代 / 门禁边界说明

> 说明：官方不再提供或推荐通过公网 CDN 隧道暴露 Web / 承载视频流（避免 CDN 条款限制与公网攻击面）。如果你自行通过反代或网关暴露实例，务必认清鉴权边界，切勿裸挂 `:3000`：

1. **非 Cloudflare 自建反代（Nginx / Caddy / Traefik / FRP / NAS 反代等）**：**绝不可单独依赖应用内置的「访问密码」**——内置访问密码当前仅在请求携带 Cloudflare 代理头（`cf-ray` / `cdn-loop` / `cf-connecting-ip`）时触发，普通反代发来的请求不会被判作外网请求。此类部署**必须**在反代层配置前置鉴权（如 Basic Auth / Authelia / Authentik / 私有 VPN），或改用上方的 Tailscale。
2. **仅当入站链路确实经过 Cloudflare 代理头时**：先在**局域网**里打开 `http://<主机IP>:<端口>/login`（或进入「设置 → 更新与安全 → 访问密码」，端口默认 3000，改过 `WEB_PORT` 就用那个）设置访问密码。第一次设置只能在局域网完成，防止外网访客抢先设密；设好后局域网直连 `:3000` 免登录，经 Cloudflare 代理头进入的外网请求需输入访问密码（会话保持 30 天）。
3. 务必确认路由器未对 `:3000` 做端口映射 / DMZ，且关闭 UPnP 自动打洞；如部署在有公网 IP 的 VPS 上，请将 compose 端口改为仅监听本机（`127.0.0.1:3000:3000`）。

## 安全

- 本项目是自部署软件，不托管影视内容。请只连接你有权访问的网盘及服务。
- 当前为单用户单实例设计：局域网内始终免密；「设置 → 更新与安全 → 访问密码」仅在经 Cloudflare 代理头（`cf-ray` / `cdn-loop` / `cf-connecting-ip`）进入的外网链路上生效。
- **别在公网裸暴露 `:3000`**。远程访问优先走上方的 **Tailscale（私有组网）**；若自行接入非 Cloudflare 反代域名，必须在反代层配置前置鉴权（如 Basic Auth / Authelia / Authentik），不可仅依赖内置访问密码。

## 忘记访问密码怎么办

本项目不发邮件，无需配 SMTP。如果在局域网内，直接打开「设置 → 更新与安全 → 访问密码」即可修改或清除密码；如果只能通过宿主机终端操作，可在部署目录里重设访问密码（请求从 `web` 容器内部带同源 `Origin` 发出，按局域网对待，重设后所有外网会话自动失效）：

```bash
printf '新密码: '; stty -echo; IFS= read -r PW; stty echo; echo
printf '%s' "$PW" | docker compose exec -T web node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{const r=await fetch("http://127.0.0.1:3000/api/auth/password",{method:"POST",headers:{"content-type":"application/json","origin":"http://127.0.0.1:3000"},body:JSON.stringify({password:s})});console.log(r.status,await r.text());process.exit(r.ok?0:1)})'
unset PW
```

## 国内构建加速(Docker Hub 常年不稳定)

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

