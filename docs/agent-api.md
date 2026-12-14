# Agent API 与 Remote MCP：连接巡影（Mediary Scout）

桌面版和 Docker 实例都提供两套面向个人 AI 助手与编程 agent 的接入面：

1. **Remote MCP（推荐，`POST /api/mcp`）**：标准 Streamable HTTP（JSON-first 无状态模式），支持 **Claude Code、Codex、OpenClaw、Claude Desktop、Meta Muse、xAI Grok Bot** 等支持 Bearer Token 或 stdio 桥接的客户端，覆盖搜索、入库、洗版对话、字幕管理、运行诊断、系统状态与配置读写。
2. **本地 Agent REST API（`/api/agent/*`）**：轻量 HTTP 接口，适合 `curl` / `jq` 脚本或简单 CLI 调用。

在多用户实例中，这两套接口始终绑定**站主账号**（`isOwner`）；「立即巡检」会巡检全部账号。非站主成员请使用网页端。

---

## 一、开启与发现

### 桌面版（自动开启）

- 首次启动会自动生成 32 字节随机 token，注入子进程 `MEDIA_TRACK_AGENT_TOKEN`，并在启动后写入 `~/.mediary/agent.json`（权限 `0600`）：

```json
{
  "baseUrl": "http://127.0.0.1:<port>",
  "token": "<64位hex>",
  "version": "<app version>"
}
```

- 桌面版每次重启端口可能变化。本地 stdio 客户端请使用仓库内的 [`scripts/mediary-scout-mcp-stdio.mjs`](../scripts/mediary-scout-mcp-stdio.mjs)，每次请求会动态重读 `~/.mediary/agent.json`（优先读 `mcpUrl`，缺省自动拼接 `${baseUrl}/api/mcp`）。

### Docker / NAS

Docker 实例固定端口（默认 `WEB_PORT=3000`），可配合 Cloudflare Tunnel / Mediary Connect 提供公网 HTTPS 地址 `https://<你的域名>/api/mcp`。

1. 生成随机 token：`openssl rand -hex 32`。
2. 写入部署目录 `.env`：`MEDIA_TRACK_AGENT_TOKEN=<上一步输出>`，然后执行 `docker compose up -d`（也可在网页 **设置 → Agent & MCP 接入** 卡片中生成或轮换，持久化在 DB）。
3. 若要在局域网另一台电脑使用本地 CLI / stdio 桥接，建好 `~/.mediary/agent.json`：

```bash
mkdir -p ~/.mediary && chmod 700 ~/.mediary
printf '{"baseUrl":"http://<主机IP>:3000","mcpUrl":"http://<主机IP>:3000/api/mcp","token":"<同一个 token>"}\n' > ~/.mediary/agent.json
chmod 600 ~/.mediary/agent.json
```

### 网页端管理面板（设置 → Agent & MCP 接入）

在网页端 **设置 → Agent & MCP 接入** 卡片中可直接管理以下能力：

- **MCP 端点 URL 一键复制**：自动识别 Mediary Connect 专属域名或当前访问 Origin，生成 `.../api/mcp`。
- **静态 Bearer Token 管理**：当未通过环境变量 `MEDIA_TRACK_AGENT_TOKEN` 托管时，可在网页端一键生成、轮换或清除持久化在 DB 中的令牌（环境变量优先于 DB 令牌）。
- **`mcp:admin` 三态门禁切换**：支持在 `关闭（默认）` / `临时开启 15 分钟` / `常开` 之间切换并查看剩余时间。

---

## 二、Remote MCP 认证与安全边界

- **Static Bearer Token**：请求头带 `Authorization: Bearer <token>`（服务端使用 SHA-256 + `timingSafeEqual` 常量时间校验）。
- **隐身与 CORS**：当未配置 token 时，`/api/mcp` 返回 `404`（隐身）；token 缺失或错误返回 `401`（`WWW-Authenticate: Bearer`）；带 `Origin` 头时仅允许同源或 `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` 白名单，否则返回 `403`，绝不返回 `*`。
- **传输约束**：`POST /api/mcp` 返回 `200 application/json`（通知返回 `202`），请求体上限 `128 KiB`（超限返回 `413`）；`GET` / `DELETE` 返回 `405`；协议版本支持 `2025-11-25`、`2025-06-18`、`2025-03-26`。

---

## 三、Admin 权限门禁（`mcp:admin` 三态开关）

为防止外部片名/字幕/搜索结果中的间接提示词注入（Prompt Injection）劫持高危操作，MCP 将高危管理能力拆出为独立门禁，默认关闭：

| 状态 | 行为 |
|---|---|
| `off`（默认） | 禁用并在 `tools/list` 中隐藏 `admin_manage_endpoints` 与 `admin_destructive_action`，直接调用返回 `ADMIN_DISABLED` |
| `timed` | 临时开启 **15 分钟**，到期自动恢复 `off` |
| `on` | 长期开启（仅建议在完全信任的私人客户端中使用） |

此外，`admin_manage_endpoints` 强制执行三条安全规则：
- 拒绝写入任何含 `***` 的脱敏占位符（`MASKED_SECRET_REJECTED`）。
- 修改已配置密钥的服务 URL（`llm.baseURL`、`prowlarr.baseURL`、`jev.baseUrl`、媒体服务器 URL）时，必须同时传入新密钥或显式清空密钥（`URL_SWAP_REQUIRES_NEW_SECRET`），防止偷换 `baseURL` 盗取原密钥。
- 修改或清空已有服务配置时，必须显式传 `overwriteExisting: true` 且 `confirm: true`（`OVERWRITE_CONFIRMATION_REQUIRED`）。
- `admin_destructive_action`（解绑网盘、取消追更、重置 Virtual Emby Token、触发 Docker 更新）必须显式传 `confirm: true`。

---

## 四、客户端接入指南

### 1. `stdio` 桥接脚本（推荐给桌面版与 stdio-only 客户端）

使用零依赖桥接脚本 `scripts/mediary-scout-mcp-stdio.mjs`，每次请求动态读取 `~/.mediary/agent.json` 中的 `mcpUrl`（或 `${baseUrl}/api/mcp`）与 `token`（也支持环境变量 `MEDIARY_MCP_URL` / `MEDIARY_AGENT_TOKEN` 覆盖）：

- **Claude Desktop / Claude Code**（`claude_desktop_config.json` 或 `.mcp.json`）：

```json
{
  "mcpServers": {
    "mediary-scout": {
      "command": "node",
      "args": ["/path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs"]
    }
  }
}
```

- **Claude Code CLI 一键添加**：

```bash
claude mcp add mediary-scout -- node /path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs
```

- **Codex CLI（`~/.codex/config.toml`）**：

```toml
[mcp_servers.mediary_scout]
command = "node"
args = ["/path/to/mediary-scout/scripts/mediary-scout-mcp-stdio.mjs"]
```

### 2. 直连 Streamable HTTP（Docker 固定端口或公网 HTTPS）

支持自定义 Bearer Header 的远程 MCP 客户端（如 **Meta Muse**、**xAI Grok Bot**、**Claude Code**、**Codex**、**OpenClaw**）可直接连接 `https://<你的域名>/api/mcp`（或 `http://<主机IP>:3000/api/mcp`）并附带：

```text
Authorization: Bearer <token>
```

---

## 五、安装 Skill（供不支持 MCP 或偏好 REST 的客户端使用）

skill 位于本仓库 `skills/mediary-scout`：

```bash
git clone --depth 1 https://github.com/fancydirty/mediary-scout /tmp/mediary-scout
mkdir -p ~/.claude/skills/ && cp -r /tmp/mediary-scout/skills/mediary-scout ~/.claude/skills/      # 或 ~/.codex/skills/、~/.config/opencode/skills/
```

Windows 上可在 Git Bash 运行相同命令，或复制 `skills/mediary-scout` 到 `%USERPROFILE%\.claude\skills\`。skill 内部脚本使用 `curl` 与 `jq`（Windows 可用 `winget install jqlang.jq` 安装）。

---

## 六、Agent REST 接口速查（`/api/agent/*`）

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/agent/config` | 读设置（密钥打码） |
| `PUT` | `/api/agent/config` | 改部分设置（拒绝写回打码的 `***`） |
| `POST` | `/api/agent/acquire` | 查 TMDB 后入队获取（有歧义返回 409） |
| `POST` | `/api/agent/patrol` | 立即巡检一轮 |
| `GET` | `/api/agent/library` | 在追的作品和缺的集 |
| `GET` | `/api/agent/activity` | 正在跑的任务和最近的通知 |

全部要带 `Authorization: Bearer <token>`。未配 token 时返回 404（隐身）；token 不对或缺失返回 401。详细协议与字段说明见 [`skills/mediary-scout/references/api.md`](../skills/mediary-scout/references/api.md)。

---

## 七、Remote MCP 工具、资源与提示词清单（19 Tools / 4 Resources / 3 Prompts）

### 1. 工具清单（Tools）

#### 只读工具（7 个）

| 工具名 | 说明 |
|---|---|
| `search_media` | 按片名、别名或自然语言描述搜索 TMDB，并附带库内追踪状态 |
| `list_library` | 列出追踪中的影视作品、各季进度、已播缺集数、待处理换源及已连网盘（支持 `filter`：`all` / `missing` / `airing` / `pending_replace` / `complete`） |
| `inspect_title` | 按 `tmdbId` 与 `mediaType` 查看作品详情（分季/分集、各盘副本、换源留言线程、已拒绝资源、本地字幕与作品记忆） |
| `search_subtitles` | 搜索字幕：`source='assrt'` 在线搜索射手网，`source='local'` 查看已安装的本地外挂字幕 |
| `get_activity` | 查看队列中/运行中任务、近期入库与通知；传入 `runId` 可查看单次运行诊断详情及 `foreign_work_detected` 发现 |
| `get_system_status` | 查看系统状态（部署模式、远程访问、网盘健康、脱敏媒体服务器配置、Virtual Emby、待处理提醒、更新状态、`mcp:admin` 状态） |
| `get_config_and_memory` | 读取脱敏后的用户配置/偏好，以及全局或单部作品的 agent 记忆 |

#### 安全写入工具（7 个）

| 工具名 | 说明 |
|---|---|
| `acquire_media` | 搜索/定位并入队获取电影、单季、剩余季、整部剧或未上映电影预约（`mode`：`auto` / `movie` / `season` / `remaining` / `series` / `reserve`） |
| `import_foreign_work` | 将工作流运行中发现并确认的跨作品文件（`foreign_work_detected`）按指定片名和年份目录导入入库 |
| `request_replacement` | 提交对话式换源/洗版请求（旧网盘文件会安全保留，需用户确认后手动清理） |
| `manage_replacement` | 管理换源请求：`edit`（改未认领留言）、`withdraw`（撤回）、`process_now`（立即洗版）、`keep_as_is`（保持现状）、`restore`（恢复待处理） |
| `install_subtitle` | 安装外挂字幕：`source='assrt'` 按 `candidateId` 下载安装，或 `source='text'` 上传 UTF-8 / Base64 字幕文件 |
| `run_workflow_action` | 立即触发全量巡检（`patrol_now`）或重试失败的运行（`retry_run`） |
| `update_preferences` | 修改安全偏好（画质、选源偏好、语言、每日巡检时间、巡检并发）或执行安全维护动作（记忆开关、网盘测速/排序、Virtual Emby 开关/回填、测试 LLM/推送/媒体库刷新、检查更新、自动更新、恢复免费 LLM） |

#### 媒体破坏性写入工具（3 个）

| 工具名 | 说明 |
|---|---|
| `cancel_run` | 取消排队中的工作流运行（取消初始获取任务会同时移除该作品追踪；取消换源任务会将留言恢复为待巡检） |
| `delete_subtitle` | 按 `subtitleId`（`lsub_<hex>`）删除已安装的本地外挂字幕文件与记录 |
| `delete_agent_memory` | 按精确 `name` 删除全局或单部作品的 agent 记忆条目 |

#### 高危管理工具（2 个，受 `mcp:admin` 门禁控制）

当 `mcp:admin` 为 `off` 时，这两个工具会从 `tools/list` 中隐藏，直接调用会返回 `ADMIN_DISABLED`：

| 工具名 | 说明 |
|---|---|
| `admin_manage_endpoints` | 修改或清空服务端点与密钥（LLM、PanSou、Prowlarr、Haisou、Jev、TMDB、assrt、Push、媒体服务器），强制校验脱敏回写、URL 替换防窃密及 `overwriteExisting + confirm` |
| `admin_destructive_action` | 执行高危破坏性操作：`untrack_title`、`unbind_drive`、`regenerate_virtual_emby_token`、`start_docker_update`（均需 `confirm: true`） |

### 2. 资源与提示词（Resources & Prompts）

- **Resources**：
  - `mediary://library/summary`（库概览与缺集汇总）
  - `mediary://activity/recent`（近期活动与通知）
  - `mediary://config/current`（当前脱敏配置）
  - `mediary://title/{mediaType}/{tmdbId}`（单部作品详情模板）
- **Prompts**：
  - `find-and-acquire`（参数：`query`、`mediaType`）
  - `report-bad-resource`（参数：`title`、`issue`）
  - `troubleshoot-download`（参数：`runId`、`title`）

---

## 八、环境变量速查

| 变量名 | 适用场景 | 作用 |
|---|---|---|
| `MEDIA_TRACK_AGENT_TOKEN` | Web / Docker / Desktop | 静态 Bearer Token（优先于 DB 内生成的令牌；Desktop 由主进程自动注入） |
| `MEDIA_TRACK_PUBLIC_BASE_URL` | Docker / 反向代理 | 显式指定公网基础 URL |
| `MEDIA_TRACK_TRUST_PROXY` | Docker / 非 CF 反向代理 | 设为 `1` 时信任代理转发头（`X-Forwarded-Host` / `X-Forwarded-Proto`） |
| `MEDIA_TRACK_MCP_ALLOWED_ORIGINS` | Web / Docker | 允许跨域访问 `/api/mcp` 的浏览器 `Origin` 白名单（逗号分隔） |
| `MEDIARY_AGENT_JSON` | `stdio` 桥接脚本 | 覆盖默认的 `~/.mediary/agent.json` 发现文件路径 |
| `MEDIARY_MCP_URL` / `MEDIARY_AGENT_TOKEN` | `stdio` 桥接脚本 | 直接通过环境变量覆盖桥接脚本使用的 MCP URL 与 Bearer Token |
