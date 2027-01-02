# 架构速览

巡影 2.0 由**影院主机**（NAS Docker 或 Mac / Windows 桌面端）、可选的**加密同步服务（Mediary Sync）**与**跨平台观影端**（Mac / Windows 原生 `mpv`、Android 手机、Android TV 电视及第三方虚拟 Emby 播放器）组成：

```mermaid
flowchart LR
    subgraph Host["影院主机（Docker / 桌面端）"]
        UI["Web / 桌面界面<br/>(Next.js 16)"] -->|入队| DB["PostgreSQL / SQLite<br/>片库 + 进度 + 任务队列"]
        DB --> WK["进程内 Worker & 获取 Agent"]
        WK -->|查源 / 字幕| SRC["自有连接器 / 搜索服务"]
        WK -->|转存与读回核实| DR["七大网盘 API<br/>115 / 夸克 / UC / 光鸭 / 123 / 天翼 / PikPak"]
        CRON["单主定时巡检"] -->|按季自动补缺集| DB
    end

    Host <-->|AES-256-GCM 密文同步| SYNC["Mediary Sync<br/>(元数据 / 进度 / 字幕 / 共享授权)"]
    CLIENTS["观影设备<br/>Mac & Win mpv · Android · Android TV"] <-->|"拉取密文快照与进度 / 手机及桌面下单"| SYNC
    CLIENTS -->|本机解析或本机可撤销代理拉流| CDN["网盘官方 CDN"]
    EMBY["网页播放 / Infuse / 爆米花 / VidHub"] -->|"虚拟 Emby (/emby)"| Host
```

- **Agent 寻源与确定性读盘验证**：手机、桌面观影端与网页界面只提交订单意图（电视端仅同步播放进度），由唯一影院主机的进程内 Worker 驱动获取 Agent 执行寻源与选版（主动获取支持自有来源与公开网页补查，定时巡检使用已配置的自有来源），工作流确定性核查余量、执行转存，并在写入后读回网盘真实目录状态核实验收；任务状态落在 **PostgreSQL**（Docker）或 **SQLite**（桌面端），重启后按真实状态续跑。
- **零公网中转的端侧播放路径**：Android 手机与 Android TV 在本机解析直链直接向网盘 CDN 拉流；Mac / Windows 桌面端通过私有 IPC 驱动独立原生 `mpv`（单机或主机态下 115、123、光鸭、天翼、PikPak 走 302 直连、夸克与 UC 走本机代理；观影端与备机态下七盘统一走本机 `127.0.0.1` 可撤销 Range 代理，收到撤权即刻断流）；Docker 主机的内置虚拟 Emby 支撑网页播放与外部 Emby 客户端（五盘 302 直连，夸克、UC 仅限局域网与经验证的 Tailscale 私网零缓冲分片代理）。
- **分区隐私与加密同步**：单机版无需注册同步账号（影视元数据默认走内置 `tmdb-proxy.mediaryscout.app` 代理，也可配置自有 TMDB 令牌）。开启多端同步后，片库、进度、首选共享字幕、Cue 偏好记忆、逐盘明确设为「组内共用」的网盘登录以及分配给 Cue 且已保存的公网 HTTPS 模型配置经端侧加密同步；设为「仅本机登录」的网盘、本机/内网模型、私网连接器及 Cue 原始聊天记录始终留在本机。
