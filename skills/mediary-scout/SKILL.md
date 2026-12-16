---
name: mediary-scout
description: >-
  通过用户自托管的 Mediary HTTP API 找片、获取、查库存/缺集与进度、改配置或触发巡检。
  Use for app-managed movie, TV or anime acquisition, library, activity, settings and patrol on desktop or Docker.
---

# Mediary — Agent 操作面

从运行 agent 的电脑读取 `~/.mediary/agent.json`（0600）；不要打印 token。桌面版成功启动后自动写入；Docker 需设置 `MEDIA_TRACK_AGENT_TOKEN` 并按仓库 `docs/agent-api.md` 创建发现文件。连接被拒绝时先检查实例是否运行、`baseUrl` 是否可达。

```bash
BASE=$(jq -er .baseUrl ~/.mediary/agent.json)
TOKEN=$(jq -er .token ~/.mediary/agent.json)
curl -sS -H "Authorization: Bearer $TOKEN" "$BASE/api/agent/config"
```

所有请求带同一 Bearer 头；有 JSON body 时加 `Content-Type: application/json`。端点前缀均为 `/api/agent/`。

| 用户意图 | 调用 |
|---|---|
| 查配置、网盘与连接器 | `GET config`；`storages` 和 `connectors` 只读，绑定、启停和改凭据在设置页操作 |
| 改偏好、巡检时间或服务 | `PUT config`，只传改动，例如 `{"qualityPreference":"high"}`。不回写 GET 全量或脱敏值；只在用户明确提供新值时写秘密字段 |
| 只查有没有资源 | `POST discovery`，例如 `{"operation":"search","keyword":"示例剧"}`。用 `GET discovery` 查看可用来源。不派单。接入和验收使用 mediary-sources |
| 找片并获取 | `POST acquire`，例如 `{"query":"进击的巨人","type":"tv"}`。唯一精确匹配会直接尝试入队，**不是只读搜索** |
| 查库存、已播缺集 | `GET library`，可指定 `?storageId=…` |
| 查进度 | `GET activity`，看 `active` 与 `recent`；入队不等于已下完 |
| 手动巡检 | `POST patrol`，无 body |

**`acquire` 返回 409 时先看响应体**：有 `candidates` 就列标题、年份、类型给用户选，再带所选 **`tmdbId` 和 `type`** 重发，保留原季号与目标盘。若为 `{error,message}`，则是入队前置条件不满足：`no_connector_configured` 要用户配置片源；`drive_channel_mismatch` 要匹配片源通道和网盘。不要重搜片名或擅自指定搜索服务。其余错误、字段与响应见 [`references/api.md`](references/api.md)。
