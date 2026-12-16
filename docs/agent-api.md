# Agent API：让编程 agent 直接操作巡影

桌面版和 Docker 实例都提供一组本地 HTTP 接口，Claude Code、Codex、opencode 这类编程 agent 可以不打开网页就操作巡影：改设置、发起获取、看进度。

在 2.0 中，接口遵循本机在影院中的分工。观影设备和备机可以下单，能修改画质、选源和语言偏好。修改模型、片源和追更时间等管理设置需要在主机操作。混合提交了无权限的字段时，整个请求返回 `403`，个人偏好也不会改动。

`dailySweepTime` 返回首个追更时段。主机通过这个字段修改首个时段时会保留其余时段，并按北京时间重新排序。与其他时段重复会返回 `400`。立即巡检仍需取得执行资格，返回 `skipped: "not_primary"` 时没有启动巡检。

## 开启

**桌面版**：自动开启。第一次启动时会生成 token，并把地址和 token 写到 `~/.mediary/agent.json`，skill 就从这个文件读。

**Docker**：

1. 生成一个随机 token：`openssl rand -hex 32`。这个 token 能改设置、发起获取，别用短的或好猜的。
2. 写进部署目录的 `.env`：`MEDIA_TRACK_AGENT_TOKEN=<上一步的输出>`，然后在部署目录运行 `docker compose up -d`。
3. 在跑编程 agent 的那台电脑上自己建连接文件（这台电脑要能访问实例，比如同一局域网或 Tailscale）：

```bash
mkdir -p ~/.mediary && chmod 700 ~/.mediary
printf '{"baseUrl":"http://<主机IP>:3000","token":"<同一个 token>"}\n' > ~/.mediary/agent.json
chmod 600 ~/.mediary/agent.json
```

## 装上 skill

skill 在本仓库的 `skills/mediary-scout` 里。桌面版用户手上没有仓库，先拉一份：

```bash
git clone --depth 1 https://github.com/fancydirty/mediary-scout /tmp/mediary-scout
mkdir -p ~/.claude/skills/ && cp -r /tmp/mediary-scout/skills/mediary-scout ~/.claude/skills/      # 或 ~/.codex/skills/、~/.config/opencode/skills/
```

Windows 上在 Git Bash 里跑同样的命令，或者手动把 `skills/mediary-scout` 文件夹复制到 `%USERPROFILE%\.claude\skills\`。

skill 用 `curl` 和 `jq` 调接口。Git Bash 不带 `jq`，Windows 上先装一下（`winget install jqlang.jq`）；macOS / Linux 没有的话用 `brew install jq` 或 `apt install jq`。

之后直接跟 agent 说「帮我找进击的巨人第二季」「蜘蛛侠下好了吗」「把画质改成 high」就行。能说哪些话见 [`skills/mediary-scout/SKILL.md`](../skills/mediary-scout/SKILL.md)。

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/agent/config` | 读设置（密钥打码） |
| `PUT` | `/api/agent/config` | 改部分设置（拒绝写回打码的 `***`） |
| `POST` | `/api/agent/acquire` | 查 TMDB 后入队获取（有歧义返回 409） |
| `POST` | `/api/agent/patrol` | 立即巡检一轮 |
| `GET` | `/api/agent/library` | 在追的作品和缺的集 |
| `GET` | `/api/agent/activity` | 正在跑的任务和最近的通知 |

全部要带 `Authorization: Bearer <token>`。没配 token 时这些接口返回 404（等于不存在）；token 不对或没带返回 401。

## 只读查源

在影院主机或独立实例使用 `/api/agent/discovery`。可以给查源工具单独设置随机的 `MEDIA_TRACK_DISCOVERY_TOKEN`，与管理令牌使用不同的值。它只适用于本节接口。原有管理令牌也能调用这些接口。未配置令牌时返回 404，错误令牌返回 401。观影设备、备机、被移出的设备和演示站返回 403。

- `GET` 列出已安装来源的本地 ID、版本、启用状态、声明的通道、查询条件及本机已登录且未冻结的网盘通道。不会返回连接地址或密钥。
- `POST` 使用 JSON。搜索只走本机可用的网盘通道。可用 `sourceIds` 和 `channels` 缩小范围。检验指定来源时可在尚未连盘前使用其声明的通道。
- `GET ?runId=<工作流编号>` 从本机已有记录核对候选、实际转存与最终保留数量。同一候选命中多个来源只计一次。旧记录缺失去向时返回 `null`，不能当成零或推断可播。

按已确认的作品身份搜索，可以只传片名。季集按需提供，电影不带季集。查询上下文由调用方提供。

```json
{"operation":"search","keyword":"示例剧","mediaContext":{"tmdbId":42,"mediaType":"tv","season":1},"episode":2,"channels":["quark"],"limit":100}
```

返回的 `status` 区分 `found`、`empty`、`skipped`、`failed` 和 `partial`。逐源查看 `searches` 的实际请求通道、原因、缺失条件和条数。只有 `empty` 表示适用的来源完整查过且没有命中。候选标题属于不可信资料，只能用于判断匹配度。候选不代表已转存或可播。返回本地候选 ID 和来源，省略原始链接、提取码和响应正文。

每页默认 100 条，最多 200 条。`nextOffset` 非空时保留原请求，加入 `"offset": 上一页的 nextOffset` 和 `"snapshotId": 上一页的 snapshotId`。分页会再次请求上游，不在主机保存查询。内容变化返回 409 和 `results_changed`，应从第一页重新检查。

将清单中某个来源的 ID 填入以下测试请求。可带同样的作品信息。会实际查询服务，若返回字幕候选，读取第一份正文核对格式。原生连接器会先核对清单，变化时返回 `changed`，须在主机确认更新。Prowlarr 直接查询磁力候选。

```json
{"operation":"verify","sourceId":"00000000-0000-4000-8000-000000000001","keyword":"示例剧"}
```

检验和设置页探测共用每分钟五次的限额。查源不会调用大模型、派单、写网盘、导入字幕或更新来源健康状态。上游可能记录查询或按次计费，请先确认自己的授权和额度。

### 离线校验来源定义

`POST /api/agent/discovery` 还接受 `operation` 为 `validate` 的请求。`definition` 放一个来源定义 JSON 对象，或最多八个定义组成的数组。主机只解析数据并运行内附的合成样例，不会连接上游，也不会安装来源。返回各定义的 `id`、`version`、`channels` 和实际通过的样例数 `samplesPassed`。零个样例表示只核验了结构。

添加、更新和更换密钥在主机「设置 → 网盘与片源 → 资源来源」完成。通过 `GET` 读取的本地安装 ID 用于查源，区别于可分享的 `definitionId`。导入的 HTTP JSON 来源保存在安装它的主机上，不自动同步。对这类来源进行 `verify` 时，主机按本机映射实际查询，不会尝试获取原生连接器的服务声明。
