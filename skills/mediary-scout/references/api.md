# Mediary Scout Agent API & Remote MCP — 完整文档

本机或远程 Mediary Scout（自托管媒体获取 agent）的接口参考，涵盖 **Remote MCP（`POST /api/mcp`）**、**Static Bearer Token 认证**、**`mcp:admin` 三态门禁** 与 **Agent REST API（`/api/agent/*`）**。

> 与 `SKILL.md` 和 `docs/agent-api.md` 同仓同版本。接口变更应同步更新本文件。

---

## 一、认证与发现

### 1. 发现文件（`~/.mediary/agent.json`）

桌面 app boot 成功后写入 `~/.mediary/agent.json`（权限 `0600`）；Docker 实例可手动创建同格式文件：

```json
{
  "baseUrl": "http://127.0.0.1:<port>",
  "mcpUrl": "http://127.0.0.1:<port>/api/mcp",
  "token": "<64位hex>",
  "version": "<app version>"
}
```

- 退出 app **不**删除此文件；遇 `connection refused` 说明进程未启动。
- **stdio 桥接脚本**：`scripts/mediary-scout-mcp-stdio.mjs` 每次处理 JSON-RPC 消息时动态读取 `MEDIARY_MCP_URL` / `MEDIARY_AGENT_TOKEN` 或 `~/.mediary/agent.json`（未显式写 `mcpUrl` 时自动从 `baseUrl` 推导），无需重启客户端即可跟随桌面版端口变化。

### 2. Static Bearer Token 认证

- 请求头：`Authorization: Bearer <token>`（`MEDIA_TRACK_AGENT_TOKEN` env 优先，否则读取设置页生成的 `app_settings["agent_api_token"]`）。
- 服务端使用 SHA-256 + `crypto.timingSafeEqual` 常量时间比较，直接以站主账号（`getOwnerAccountId()`）身份放行。

### 3. `401` / `404` / `403` 语义

| 状态码 | 触发条件 | 响应特征 |
|---|---|---|
| `404` | 未配置 Static Bearer Token（端点隐身） | 端点不可用 |
| `401` | 未带或无效 Bearer | `WWW-Authenticate: Bearer` |
| `403` | `Origin` 非同源且不在 `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` / demo 模式写操作 | 拒绝访问 |

### 4. `mcp:admin` 三态门禁

高危管理能力受 `app_settings["mcp_admin_mode"]`（与 `mcp_admin_until`）控制：

- `off`（默认）：拒绝并在 `tools/list` 中隐藏 `admin_manage_endpoints` 与 `admin_destructive_action`，直接调用返回 `ADMIN_DISABLED`。
- `timed`：开启 15 分钟限时窗口，超时自动失效回 `off`。
- `on`：常开模式。

安全约束：
- **禁止空秘钥换 URL（`URL_SWAP_REQUIRES_NEW_SECRET`）**：修改已存有密钥的 `llm.baseURL`、`prowlarr.baseURL`、`jev.baseUrl` 或媒体服务器 URL 时，必须同时传入新明文密钥或显式清空旧密钥。
- **二次覆写确认（`OVERWRITE_CONFIRMATION_REQUIRED`）**：修改或清空已有服务配置需传 `overwriteExisting: true` 与 `confirm: true`。
- **破坏性操作确认（`CONFIRMATION_REQUIRED`）**：解绑网盘、取消追更、重置 Virtual Emby Token、Docker 更新均需传 `confirm: true`。

---

## 二、Remote MCP 协议与传输（`POST /api/mcp`）

- **传输方式**：无状态 Streamable HTTP（JSON-first）。
  - `POST /api/mcp`：请求返回 `200 application/json`；通知（`notifications/initialized`、`notifications/cancelled`）返回 `202 Accepted` 空响应体；请求体上限 `128 KiB`（超限返回 `413`）。
  - `GET /api/mcp`、`DELETE /api/mcp`：返回 `405 Method Not Allowed`（`Allow: POST, OPTIONS`）。
  - 协议版本协商：`2025-11-25`、`2025-06-18`、`2025-03-26`（省略 `MCP-Protocol-Version` 默认按 `2025-03-26` 处理）。
- **Next.js Proxy 放行**：`/api/mcp` 与 `/api/mcp/*` 已加入 `apps/web/proxy.ts` 白名单，远程请求与多用户模式下不会被重定向到 `/login`；`/api/mcp-unrelated` 等非 MCP 路径仍受 `/login` 门禁保护。
- **Resources & Prompts**：
  - Resources：`mediary://library/summary`、`mediary://activity/recent`、`mediary://config/current`、`mediary://title/{mediaType}/{tmdbId}`。
  - Prompts：`find-and-acquire(query?, mediaType?)`、`report-bad-resource(title?, issue?)`、`troubleshoot-download(runId?, title?)`。

### MCP 工具清单（19 个）

当 `mcp:admin` 为 `off` 时，`tools/list` 仅返回前 17 个工具；2 个高危管理工具会隐藏，直接调用返回 `ADMIN_DISABLED`。

| 权限级别 | 工具名 | 核心参数 / 作用 |
|---|---|---|
| 只读 | `search_media` | `query`, `mediaType?`, `storageId?`, `limit?`；TMDB 搜片与入库状态 |
| 只读 | `list_library` | `storageId?`, `filter?`, `query?`, `limit?`；追踪列表与缺集统计 |
| 只读 | `inspect_title` | `tmdbId`, `mediaType`, `storageId?`；分季分集、各盘副本、换源线程、字幕与记忆 |
| 只读 | `search_subtitles` | `source: 'assrt' \| 'local'`；在线搜射手网或列本地外挂字幕 |
| 只读 | `get_activity` | `runId?`, `limit?`；活动队列、通知或单次运行诊断（含 `foreign_work_detected`） |
| 只读 | `get_system_status` | 无参；系统健康、网盘状态、Virtual Emby、更新状态与 `mcp:admin` 状态 |
| 只读 | `get_config_and_memory` | `scope?: 'global' \| 'title'`, `tmdbId?`, `mediaType?`；脱敏配置与记忆 |
| 安全写入 | `acquire_media` | `mode: 'auto'\|'movie'\|'season'\|'remaining'\|'series'\|'reserve'` 等；入队获取或预约 |
| 安全写入 | `import_foreign_work` | `workflowRunId`, `providerFileIds`, `movieTitle`, `movieYear?`, `storageId?`；导入跨作品文件 |
| 安全写入 | `request_replacement` | `tmdbId`, `mediaType`, `message`, `episodeTags?`；提交对话式换源（保留旧文件） |
| 安全写入 | `manage_replacement` | `action: 'edit'\|'withdraw'\|'process_now'\|'keep_as_is'\|'restore'`；管理换源请求 |
| 安全写入 | `install_subtitle` | `source: 'assrt' \| 'text'`, `tmdbId`, `mediaType`；安装 assrt 或内联 UTF-8/Base64 字幕 |
| 安全写入 | `run_workflow_action` | `action: 'patrol_now' \| 'retry_run'`, `runId?`；全量巡检或重试失败运行 |
| 安全写入 | `update_preferences` | 改画质/选源/语言/巡检时间/并发，或执行安全维护 `action`（测速、排序、刷新、检查/自动更新等） |
| 媒体破坏性 | `cancel_run` | `runId`；取消排队任务（初始入库取消会移除追踪；换源取消恢复待巡检） |
| 媒体破坏性 | `delete_subtitle` | `subtitleId`（`lsub_<hex>`）；删除本地外挂字幕文件与记录 |
| 媒体破坏性 | `delete_agent_memory` | `scope: 'global' \| 'title'`, `name`；删除指定记忆条目 |
| `mcp:admin` | `admin_manage_endpoints` | 修改/清空端点与密钥；强制 `MASKED_SECRET_REJECTED`、`URL_SWAP_REQUIRES_NEW_SECRET`、`OVERWRITE_CONFIRMATION_REQUIRED` |
| `mcp:admin` | `admin_destructive_action` | `action: 'untrack_title'\|'unbind_drive'\|'regenerate_virtual_emby_token'\|'start_docker_update'`，需 `confirm: true` |

### MCP 结构化错误码（`structuredContent.code`）

常见错误码包括：`VALIDATION_ERROR`、`AMBIGUOUS_MATCH`、`NOT_FOUND`、`NOT_TRACKED`、`DEMO_READ_ONLY`、`DRIVE_FROZEN`、`LLM_NOT_CONFIGURED`、`ASSRT_NOT_CONFIGURED`、`MESSAGE_ALREADY_CLAIMED`、`REPLACE_IN_FLIGHT`、`IN_FLIGHT_CONFLICT`、`NOT_CANCELLABLE`、`NOT_RETRIABLE`、`UNSUPPORTED_IN_DESKTOP`、`ADMIN_DISABLED`、`MASKED_SECRET_REJECTED`、`URL_SWAP_REQUIRES_NEW_SECRET`、`OVERWRITE_CONFIRMATION_REQUIRED`、`CONFIRMATION_REQUIRED`、`INTERNAL_ERROR`。

---

## 三、Agent REST API 端点（`/api/agent/*`）

### 错误码总表

| 状态码 | 触发条件 | 响应要点 | agent 应对 |
|---|---|---|---|
| `404` | 未配置 agent token（端点隐身） | 端点不可用 | 提示启动桌面 app、在设置页生成或配置 `MEDIA_TRACK_AGENT_TOKEN` |
| `404` | `acquire` TMDB 无匹配 | 无 `candidates`、无 `matched` | 建议换关键词或补 `type` |
| `401` | token 错误或缺失 | `WWW-Authenticate: Bearer` | 核对 `~/.mediary/agent.json` 与服务端 token |
| `409` | `acquire` 多个高分候选 | `{ "candidates": [top5] }` | 列候选给用户挑，带 `tmdbId` 重发。**绝不瞎猜** |
| `403` | demo 模式 | 全端点拒绝 | 告知用户当前为只读 demo |
| `400` | 校验失败 / 回写 `***` | 具体字段与原因 | 修正 body 后重试；含 `***` 的值禁止回写 |

---

### `GET /api/agent/config`

导出配置 JSON，秘密字段脱敏。

```bash
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/config"
```

### `PUT /api/agent/config`

部分更新配置：body 传哪些字段就改哪些字段；拒绝包含 `***` 的脱敏占位值，不接受 `storages`。

### `POST /api/agent/acquire`

服务端 TMDB 搜索 → 打分选最佳匹配 → 与 UI 同路入队。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `query` | string | 是 | 片名关键词 |
| `type` | `"tv"` / `"movie"` / `null` | 否 | 缺省由服务端判断 |
| `season` | number / `null` | 否 | 剧集季号 |
| `storageId` | `"cs_…"` / `null` | 否 | 缺省用 primary drive |
| `tmdbId` | number / `null` | 否 | 消歧重发时带上用户所选候选的 tmdbId |

### `POST /api/agent/patrol`

手动触发一次全量巡检（`runScheduledType3({ force: true })`）。

### `GET /api/agent/library`

返回追踪的剧/影列表及缺集状态，支持可选 `?storageId=cs_…`。

### `GET /api/agent/activity`

返回队列中 / 运行中任务及最近完成通知摘要，支持可选 `?limit=20`。
