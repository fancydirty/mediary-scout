# Privacy Policy

## 隐私政策

Last updated: 2027-01-02

最后更新:2027-01-02

## In one sentence

## 一句话版本

Mediary Connect touches only the minimum data needed to let you open your own instance from outside your network. Your media content, drive credentials, and LLM keys **always stay on your own machine** — this service is technically unable to reach them.

Mediary Connect 只经手「让你从外网打开自己实例」所必需的最少数据。你的媒体内容、网盘凭据、LLM 密钥**始终只在你自己的机器上**,本服务在技术上就接触不到。

## What we collect

## 我们收集什么

- **Email address** — your sole account identifier, used for login (magic link), payment receipts, and expiry reminders.
- **Payment info** — Waffo.com Limited handles your WeChat Pay credentials; we **never receive or store** them. We store only the order number, Waffo payment ID, amount, status, and timestamps needed to confirm payment, deliver access, and process refunds.
- **Service config** — the slug you chose, tunnel identifier, and provisioning/suspension times.
- **Runtime metadata** — tunnel connection status (online/offline) and basic HTTP metadata in access logs (produced at the Cloudflare edge).

- **邮箱地址**:你的唯一账号标识,用于登录(魔法链接)、付款收据与到期提醒。
- **付款信息**:Waffo.com Limited 处理你的微信支付凭据,我们**不会接收或保存**这些凭据。我们仅保存确认付款、发放权益与处理退款所需的订单号、Waffo 付款 ID、金额、状态和时间。
- **服务配置**:你选择的域名前缀(slug)、隧道标识、开通/停用时间。
- **运行元数据**:隧道连接状态(在线/离线)、访问日志中的基础 HTTP 元数据(由 Cloudflare 边缘产生)。

## What we explicitly do not collect

## 我们明确不收集什么

- Any media content, file listings, or watch history from your instance;
- Your drive cookies or any 115 / Quark / 123 / Tianyi credentials;
- Your LLM API keys or conversation content;
- Business data transmitted through the tunnel — tunnel traffic passes end-to-end through Cloudflare, and our control plane is **not in the data path**.

- 你实例中的任何媒体内容、文件列表、观看记录;
- 你的网盘 Cookie、115/夸克/123/天翼等任何凭据;
- 你的 LLM API 密钥与对话内容;
- 经隧道传输的业务数据 —— 隧道流量端到端经过 Cloudflare,我们的控制面**不在数据路径上**。

## Optional anonymous diagnostics in Mediary Scout

## Mediary Scout 应用内的可选匿名诊断

In the Mediary Scout desktop and self-hosted app, anonymous diagnostics (`pulse.mediaryscout.app`) is **OFF by default** and can also be locked off via `MEDIARY_TELEMETRY_DISABLED=1`. No anonymous installation UUID is generated or sent unless you explicitly opt in, and you can inspect the exact JSON payload in the app before turning it on.

在 Mediary Scout 桌面版与自部署版应用内,匿名诊断与体验改进(`pulse.mediaryscout.app`)**默认关闭**,也可通过环境变量 `MEDIARY_TELEMETRY_DISABLED=1` 锁定关闭。在你主动开启前不会生成或发送任何匿名安装 UUID,你随时可以在应用内点击「查看将发送的数据」完整预览实时 JSON 内容。

- **Strict allowlist only** — when opted in, your instance sends at most a periodic snapshot of app version, OS/architecture enum, connected drive brand names (no account UIDs), feature toggle booleans, coarse library size buckets, and sanitized subsystem error-code counts.
- **Zero personal or media data** — client IP addresses are never stored in the diagnostics database, and payloads never include media titles, filenames, paths, URLs, cookies, API keys, or Cue chat messages.
- **Immediate opt-out & 90-day retention** — turning the switch off immediately deletes the local anonymous installation UUID (`installId`), and aggregate daily records on `pulse.mediaryscout.app` are automatically pruned after 90 days.

- **严格白名单字段**:仅在主动开启后,实例才会定期发送应用版本号、操作系统与架构枚举、已连接网盘品牌枚举(不含任何账号 UID)、功能开关布尔值、片库规模粗粒度分桶以及脱敏子系统错误码计数。
- **零个人身份与媒体信息**:诊断数据库绝不存储客户端 IP 地址,数据包绝不包含任何片名、文件名、路径、网址、Cookie、API 密钥或影伴对话文本。
- **随时关闭即删与 90 天自动清理**:关闭开关会立即删除本机匿名安装标识(`installId`),且 `pulse.mediaryscout.app` 上的每日聚合快照在保留 90 天后自动清理删除。

## Where data lives

## 数据存在哪里

Account, service config, and the minimum payment records described above are stored in Cloudflare D1. Waffo.com Limited processes payment data as the merchant of record, and email is sent via Resend. Each provider processes data under its own privacy policy.

账号、服务配置及上述最少付款记录存储在 Cloudflare D1(数据库)。Waffo.com Limited 作为记录商户处理支付数据,邮件经 Resend 发送。以上服务商均在其各自隐私政策下处理数据。

## Data retention

## 数据保留

- Account and slug records: kept long-term (a slug is never released to others — that is part of the product promise).
- After the 7-day grace period ends, the tunnel and its DNS record are reclaimed immediately to free capacity; account and slug records are kept so you can return and renew anytime.
- You may email us at any time to delete your account and related data, except records we or Waffo must retain under applicable law.

- 账号与 slug 记录:长期保留(slug 永不释放给他人,这是产品承诺的一部分)。
- 7 天宽限期满后,隧道与其解析记录**立即回收**以释放配额;账号与 slug 记录保留,以便你随时回来续期。
- 你可以随时发邮件要求删除账号及相关数据,但我方或 Waffo 依法必须保留的记录除外。

## Cookies

## Cookie

This site uses a single session cookie (login state) and no tracking or advertising cookies.

本站只使用一个会话 Cookie(登录态),不使用任何跟踪或广告 Cookie。

## Contact

## 联系

For any data-related request, see the Contact page.

数据相关的任何请求,见「联系我们」页面。
