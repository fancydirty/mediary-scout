# Security Policy

Mediary Scout (`巡影`) is local-first, self-hosted private cinema software. Because instances manage personal cloud-drive sessions, API keys, and home-network playback endpoints, we treat credential isolation, outbound request safety, and binary integrity as first-class engineering invariants.

## Reporting a Vulnerability

**Do not open public GitHub issues, pull requests, or discussions for unpatched security vulnerabilities.**

1. **Primary Confidential Channel (Recommended)**: Submit a report via **[GitHub Private Vulnerability Reporting](https://github.com/fancydirty/mediary-scout/security/advisories/new)**.
2. **Fallback Email**: Send details to **`support@mediaryscout.app`** if you cannot access GitHub Security Advisories.

To help us reproduce and triage quickly, please include:
- The affected release tag or commit SHA.
- Your deployment target: **Desktop** (`macOS` / `Windows`), **Docker Compose** (`PostgreSQL` / `SQLite`), or **Android / Android TV**.
- Minimal step-by-step reproduction instructions, proof-of-concept payloads, and expected vs. observed security boundaries.

### Response & Disclosure Timeline

- **Acknowledgment**: within **48–72 hours** of receipt.
- **Triage & Remediation Plan**: severity assessment and target fix timeline within **7 days**.
- **Coordinated Disclosure**: once a fix is shipped across `main`, GHCR (`ghcr.io/fancydirty/mediary-scout`), and Cloudflare R2 (`updates.mediaryscout.app`), we publish a GitHub Security Advisory and credit the reporter (unless anonymity is requested).

## Supported Versions

| Version | Targets | Status |
|---|---|---|
| **`2.0` (`v2026.x` / `v2027.x`)** | Desktop (`macOS` / `Windows`), Android / Android TV, Docker (`ghcr.io/fancydirty/mediary-scout:latest`) | ✅ Supported |
| **`< 2.0` (`1.x` legacy)** | Legacy 1.x containers and builds | ❌ Unsupported (automatic snapshot upgrade to `2.0` is provided) |

## Security Architecture & In-Scope Surfaces

Security reports covering bypasses or flaws in any of the following `2.0` mechanisms are considered in scope:

- **SSRF & DNS Rebinding Defenses**: Outbound URL normalization, cloud-metadata/link-local IP blocking (`169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`, IPv4-mapped IPv6, and DNS reflector suffixes), public-only egress enforcement for external subtitle downloads versus authorized LAN/private-network support with network-class pinning (`public` vs. `private`) and self-port blocking for user-configured discovery connectors, Prowlarr, and Model Center custom LLM probes, strict redirect restrictions, and connection-time DNS resolution with IP-pinned sockets (`agent: false`) on direct transports (when an explicit outbound HTTP(S) proxy is configured, Model Center probes delegate connection establishment to that proxy with `redirect: "error"`) ([`packages/workflow/src/safe-external-url.ts`](packages/workflow/src/safe-external-url.ts), [`packages/workflow/src/discovery-endpoint.ts`](packages/workflow/src/discovery-endpoint.ts), [`packages/workflow/src/model-gate.ts`](packages/workflow/src/model-gate.ts)).
- **Credential Encryption at Rest & Secret Hygiene**: Field-level `AES-256-GCM` credential encryption at rest inside the primary database (`primary_vault:v1` via OS `safeStorage` on Desktop, `0600` owner-verified `.vault-keys` files on NAS/Docker, or `MEDIARY_MASTER_KEY` / `MEDIARY_MASTER_KEY_FILE` in [`apps/web/lib/sync/primary-vault.ts`](apps/web/lib/sync/primary-vault.ts) and [`apps/web/lib/sync/v2-protection.ts`](apps/web/lib/sync/v2-protection.ts)) covering all 7 cloud-drive sessions (115, Quark, UC, GuangYa, 123, Tianyi, PikPak) and selected sensitive settings (note: database files and SQL dumps are not encrypted as a whole and still contain private library, account, and chat data), independent Model Center & Sync v2 sealed boxes, deterministic connector secret-echo redaction ([`packages/workflow/src/discovery-credentials.ts`](packages/workflow/src/discovery-credentials.ts)), and notification/log sanitization.
- **Authentication & Request Boundaries**: Password-protected remote ingress, optional or environment-enforced LAN password gate (`MEDIA_TRACK_REQUIRE_LAN_AUTH=1`), trusted-ingress login throttling, `Sec-Fetch-Site` / `Origin` / `Referer` same-origin mutation checks ([`apps/web/lib/request-origin.ts`](apps/web/lib/request-origin.ts)), QR endpoint origin/auth gates, constant-time Bearer-authenticated Agent APIs ([`apps/web/lib/agent-api/auth.ts`](apps/web/lib/agent-api/auth.ts)), and constant-time `x-media-track-worker-secret` Worker endpoints ([`apps/web/lib/worker-api-guard.ts`](apps/web/lib/worker-api-guard.ts)).
- **Archive & Filesystem Safety**: Zero-dependency subtitle ZIP extraction with archive size, central-directory entry-count, per-file, and cumulative decompressed-byte (`maxOutputLength`) zip-bomb limits, CRC32 verification, and strict path-traversal rejection ([`packages/workflow/src/local-subtitles.ts`](packages/workflow/src/local-subtitles.ts)).
- **Desktop Runtime & Update Integrity**: Electron security fuses (`OnlyLoadAppFromAsar`, `EnableEmbeddedAsarIntegrityValidation`, and disabled `NODE_OPTIONS` / `EnableNodeOptionsEnvironmentVariable` and CLI inspect / `EnableNodeCliInspectArguments` flags in [`apps/desktop/after-pack.js`](apps/desktop/after-pack.js), with `RunAsNode` retained solely for the embedded Next.js server helper), SHA-256-verified `mpv` staging ([`apps/desktop/scripts/prepare-mpv.cjs`](apps/desktop/scripts/prepare-mpv.cjs)), macOS Developer ID signing + Apple Notarization + Stapling, SHA-256-verified staged automatic updates on macOS (`updates.mediaryscout.app/desktop/latest.json`), and manual installer downloads with published SHA-256 release checksums on Windows ([`apps/desktop/src/silent-update.ts`](apps/desktop/src/silent-update.ts)).
- **Multi-Device Sync & Default-OFF Diagnostics**: Mediary Sync v2 encrypted envelopes and host/viewer role boundaries (for shared PikPak accounts, single-use rotating refresh tokens are retained and refreshed exclusively by the Cinema Host in [`packages/workflow/src/sync/drive-credentials.ts`](packages/workflow/src/sync/drive-credentials.ts)); optional anonymous diagnostics (`pulse.mediaryscout.app`) is strictly **OFF by default**, never persists client IPs (used only transiently in Worker memory for rate limiting), excludes all media titles, file paths, and account identifiers/credentials (collecting only coarse usage/activation buckets and boolean flags after explicit opt-in), can be inspected in-app as live JSON before opt-in, deletes its local installation UUID immediately on opt-out (uploaded anonymous snapshots expire after 90 days), and can be hard-locked off via `MEDIARY_TELEMETRY_DISABLED=1`.

## Out of Scope & Licensing Note

### Out of Scope

- Upstream cloud-drive provider rate limits, API changes, or service outages.
- Third-party custom scraper or connector code authored and hosted externally by users.
- Self-hosted instances exposed directly to the public internet without configuring an instance access password.

### Licensing

- Repository source code is licensed under `0BSD` ([`LICENSE`](LICENSE)).
- Desktop installers bundle standalone `mpv` binaries distributed under their respective `GPL`/`LGPL` licenses (`Contents/Resources/bin/notices/` on macOS, `resources/bin/notices/` on Windows).

---

## 中文安全策略摘要（Chinese Summary）

- **私密上报主通道**：请优先通过 **[GitHub 私密漏洞上报（Private Vulnerability Reporting）](https://github.com/fancydirty/mediary-scout/security/advisories/new)** 提交安全漏洞。
- **备用上报邮箱**：如无法访问 GitHub 安全通告页面，请发送邮件至 **`support@mediaryscout.app`**，并附带受影响的版本标签或 Commit、部署形态（桌面端 macOS/Windows、Docker Compose PG/SQLite 或 Android/TV）及最小复现步骤。
- **切勿公开披露**：在补丁正式发布前，请**不要**通过公开 GitHub Issue、Pull Request 或 Discussion 披露未修复漏洞。
- **响应与修复时效**：我们承诺在 **48–72 小时**内确认收到报告，**7 天**内给出严重度分级与修复排期；补丁同步发布至 `main`、GHCR（`ghcr.io/fancydirty/mediary-scout`）与 Cloudflare R2（`updates.mediaryscout.app`）后进行协同披露与安全通告致谢。
- **受支持版本**：当前仅 **`2.0`（`v2026.x` / `v2027.x`）** 全平台受安全维护支持；**`< 2.0`（`1.x` 旧版）** 已停止维护（系统内置自动快照升级至 `2.0`）。
- **凭据字段级静态加密与脱敏**：主数据库默认启用字段级 `AES-256-GCM` 凭据静态加密（`primary_vault:v1`，依托系统 `safeStorage`、`0600` 权限 `.vault-keys` 或 `MEDIARY_MASTER_KEY`），覆盖七大网盘会话与指定敏感配置（注意：数据库文件与备份转储本身并非全库整盘加密，仍包含片库、账号与聊天数据，请妥善保护备份文件）；模型中心与 Sync v2 采用独立密封盒，并对自定义连接器回显密钥与日志通知执行确定性脱敏。
- **出站与运行时防线**：外部字幕下载强制仅允许公网地址，自定义连接器、Prowlarr 与模型中心支持经显式授权的内网端点并执行公/私网类别钉死与云元数据/链路本地地址拦截，直连传输采用连接时 DNS 解析校验与 IP 绑定套接字（配置出站代理时由代理建连并禁用重定向）；同时内置字幕 ZIP 压缩炸弹与路径穿越拦截、同源变更校验与登录限流，以及桌面端 Electron Fuses 完整性校验、macOS 公证签名与自动更新 DMG SHA-256 验签（Windows 采用手动打开安装包下载链接并附带发布页 SHA-256 校验值）。
- **多端同步与默认关闭的匿名诊断**：Mediary Sync v2 采用加密信封与主机/观影端角色边界（其中共享 PikPak 账号的一次性轮换刷新令牌仅保留在影院主机侧单点续期）；可选匿名诊断（`pulse.mediaryscout.app`）**默认严格关闭**，绝不持久化客户端 IP（仅在边缘内存瞬时限流），不包含任何影视片名、文件路径或账号标识/凭据（显式开启后仅上报粗粒度激活分桶与布尔状态），支持开启前预览实时 JSON、关闭即刻删除本地匿名安装 UUID（已上传匿名快照 90 天自动过期清理），也可通过 `MEDIARY_TELEMETRY_DISABLED=1` 彻底锁定关闭。
- **自部署安全建议**：将 Docker Web 实例通过反代或隧道暴露至公网前，请务必在设置中启用强实例访问密码；处于公司、宿舍或合租等共享局域网环境时，建议同时开启局域网密码门禁（或设置 `MEDIA_TRACK_REQUIRE_LAN_AUTH=1`），并妥善备份数据卷中的 `.vault-keys` 或 `MEDIARY_MASTER_KEY`。
