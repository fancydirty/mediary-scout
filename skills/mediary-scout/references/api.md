# Mediary Agent API

路径前缀 `/api/agent/`。连接方法见 [SKILL.md](../SKILL.md)。使用实例的 owner Bearer token，不接受账户选择参数。网盘绑定、连接器管理、取消追踪和重试均无对应 agent 端点。

## `GET config` / `PUT config`

GET 返回脱敏配置。PUT 只传要改的字段，成功返回 `{updated, config}`（实际更新字段名和重读后的配置）。

| 字段 | 值与约束 |
|---|---|
| `qualityPreference` | `high` 或 `medium`，不是 `4K` / `1080p` |
| `selectionPreference` / `preferredLanguage` | 选源要求文本 / 首选语言字符串 |
| `dailySweepTime` | 首个追更时间，`HH:MM`（北京时间）。修改后保留其他时段并重新排序，时段重复返回 400 |
| `llm` / `prowlarr` | `llm.{baseURL,modelId,apiKey}`；`prowlarr.{baseURL,apiKey}`。切换服务 origin 时旧密钥不会沿用 |
| `tmdbApiKey` / `push` | TMDB 密钥；`push` 支持 `bark`、`serverchan`、`wecom`、`webhook` |
| `storages` **只读** | 条目为 `{id,brand,name}`，不含网盘凭据 |
| `connectors` **只读** | 条目含 `id`、`baseUrl`、`enabled`、`manifest.capabilities`（`media` / `subtitles`）、`hasToken`，可含 `lastHealth`。去主机的「设置 → 网盘与片源 → 资源来源」管理 |

不要把 GET 结果当 PUT 模板。秘密字段的非空值显示为 `***` 或 `***` 加末四位；PUT 拒绝含 `***` 的秘密值。仅在用户明确提供新值时写入。遇 `400 {error,field}` 按字段修正；多字段写入不是整体事务，重试前先 GET 确认。

## `GET discovery` / `POST discovery`

只读检索支持独立令牌。先 GET 查看来源和通道，再 POST `{"operation":"search","keyword":"示例剧"}`，按需附 `mediaContext` 和顶层 `episode`。只在 `empty` 时说明已查无命中。`failed`、`skipped`、`partial` 保留失败或未查完的事实。`found` 只代表候选。若 `nextOffset` 非空，携带 `snapshotId` 和新的 `offset` 继续查。具体见 mediary-sources 的查源与验收说明。

## `POST acquire`

片名与 TMDB 匹配后尝试入队。提供非空 `query` 或数字 `tmdbId`；传 ID 会跳过搜索。`type` 为 `movie` 或 `tv`（按 ID 获取时默认 `tv`）；`season` 为季号（默认 1）；`storageId` 可从 `config.storages[].id` 选择，不传则按盘优先级取可用盘。

| HTTP / 响应 | 如何处理 |
|---|---|
| 200 `{status,matched,message,…}` | `requested`：已入队或已有任务；`already_tracked`：已在追踪；`unsupported`：按 `message` 告知无法获取。不要把 200 当已落盘 |
| 404 `status: "not_found"` | TMDB 没有符合片名及类型的结果；换关键词或检查 `type` |
| 409 `status: "ambiguous"` | 结果中没有唯一精确同名（标题或原名）匹配。列出 `candidates`（最多 5 个）的 `title/year/type/tmdbId`，请用户选；带所选 `tmdbId` **与 `type`** 重发，保留 `season/storageId` |
| 409 `{error,message}` | 入队预检失败，按下表修复后再试；不是 TMDB 歧义 |

| 预检 `error` | 下一步 |
|---|---|
| `no_connector_configured` | 请用户在设置中接入可搜片源的连接器；已配置地址和密钥的 Prowlarr 也可提供磁力通道 |
| `all_connectors_disabled` | 启用兼容目标网盘的片源连接器 |
| `subtitle_only_connector` | 已启用的连接器只供字幕，需另接片源 |
| `drive_channel_mismatch` | 搜索源与网盘没有共同通道；选支持对应分享链的源，或选支持该通道的盘 |
| `drive_unavailable` | 刷新网盘列表，检查目标盘是否可用，必要时重新绑定 |

## 片库、进度、巡检

- `GET library[?storageId=…]` → `{count,items}`。每项含 `title, tmdbId, type, year, seasonNumber, status, totalEpisodes, obtainedCount, missingAired, connectedStorageId`；`missingAired` 只列已播未得集号。
- `GET activity[?limit=20]` → `{active,recent}`。`active` 为用户可见的活跃任务，`recent` 为近期通知而非已完成任务列表；`limit` 只限制通知（默认 20，上限 100）。
- `POST patrol`（无需 body）→ `{outcomes,…}`。立即巡检跳过定时限制。返回 `skipped: "not_primary"` 说明本机没有执行资格，`skipped: "update_in_progress"` 表示正在更新。

## 通用错误

- `404 {"error":"not found"}`：token 未配置，整个 API 隐身；与 `acquire` 的 `status: "not_found"` 不同。
- `401`：Bearer 头缺失或 token 不匹配。重新读取发现文件；Docker 检查实例与文件的 token 是否一致，不要回显密钥。
- `403`：demo 禁止写操作。观影设备和备机只能修改 `qualityPreference`、`selectionPreference` 和 `preferredLanguage`，请求包含主机管理字段时整批拒绝。
- `400`：检查 JSON、配置字段或获取参数（`query` 和 `tmdbId` 不能同时缺失）。
