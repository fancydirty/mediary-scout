# Agent API：让编程 agent 直接操作巡影

桌面版和 Docker 实例都提供一组本地 HTTP 接口，Claude Code、Codex、opencode 这类编程 agent 可以不打开网页就操作巡影：改设置、发起获取、看进度。

在 2.0 中，接口遵循本机在影院中的分工。观影设备和备机可以下单，能修改画质、选源和语言偏好。修改模型、片源和追更时间等管理设置需要在主机操作。混合提交了无权限的字段时，整个请求返回 `403`，个人偏好也不会改动。

`dailySweepTime` 返回首个追更时段。主机通过这个字段修改首个时段时会保留其余时段，并按北京时间重新排序。与其他时段重复会返回 `400`。立即巡检仍需取得执行资格，返回 `skipped: "not_primary"` 时没有启动巡检。

## 开启

仅接入片源时优先使用[设置里的配置指令](sources.md)。容器站主可在本机或可信局域网 IP 地址发起一次限时配对，不要求先开启通用管理 API。桌面上的设置脚本使用 `--desktop`，用本机发现文件中的令牌完成随机挑战核验，再在同一连接上发送请求。切勿将发现文件、访问密钥或网盘凭据发送给模型。

如果只需要查候选、检验来源或校验定义，Docker 部署可只设置 `MEDIA_TRACK_DISCOVERY_TOKEN`。用 `openssl rand -hex 32` 单独生成随机值，在部署目录的 `.env` 中保存，运行 `docker compose up -d web` 使配置生效。在运行 Agent 的机器上给[查源工具](../skills/mediary-sources/references/verify.md)提供 `MEDIARY_BASE_URL` 和相同的只读令牌即可。它不需要管理令牌或管理配置文件。

以下步骤适用于需要修改配置或获取影片的 Agent。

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

只读检索、制作或接入来源用 [mediary-sources](../skills/mediary-sources/SKILL.md)。管理影院用 [mediary-scout](../skills/mediary-scout/SKILL.md)。复制所需目录到编程工具的技能目录。下面以安装来源接入 Skill 为例。

```bash
git clone --depth 1 --branch feat/mediary-2 https://github.com/fancydirty/mediary-scout /tmp/mediary-scout
mkdir -p ~/.claude/skills/ && cp -r /tmp/mediary-scout/skills/mediary-sources ~/.claude/skills/      # 或 ~/.codex/skills/、~/.config/opencode/skills/
```

Windows 上在 Git Bash 里跑同样的命令，或者手动把相应文件夹复制到 `%USERPROFILE%\.claude\skills\`。

`mediary-sources` 的命令只需要 Node.js 22.13 以上。`mediary-scout` 用 `curl` 和 `jq` 调接口。Git Bash 不带 `jq`，Windows 可用 `winget install jqlang.jq`，macOS 或 Linux 可用 `brew install jq` 或 `apt install jq`。

查源时可以说「查一下这部电影有哪些候选，不要获取」。装好管理 Skill 后也可以查库存、发起获取或调整偏好。

## 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| `POST` | `/api/agent/sources` | [片源接入与启停](#片源接入与启停)，要求管理或受限配置权限 |
| `GET` / `POST` | `/api/agent/source-setup` | 本机桌面身份核验或容器配对，使用官方设置脚本 |
| `GET` / `POST` | `/api/agent/discovery` | [只读查源](#只读查源)，支持独立令牌 |
| `GET` | `/api/agent/config` | 读设置（密钥打码） |
| `PUT` | `/api/agent/config` | 改部分设置（拒绝写回打码的 `***`） |
| `POST` | `/api/agent/acquire` | 查 TMDB 后入队获取（有歧义返回 409） |
| `POST` | `/api/agent/patrol` | 立即巡检一轮 |
| `GET` | `/api/agent/library` | 在追的作品和缺的集 |
| `GET` | `/api/agent/activity` | 正在跑的任务和最近的通知 |

除桌面身份挑战和容器配对握手外，请求需带 `Authorization: Bearer <token>`。未启用的管理接口返回 404，令牌缺失或不匹配返回 401。

## 只读查源

[来源接入 Skill](../skills/mediary-sources/SKILL.md) 提供独立的[只读命令](../skills/mediary-sources/references/verify.md)，可直接校验定义、检验接入与查询候选。[接入指南](sources.md) 说明用户如何添加、导出和更新。

在影院主机或独立实例使用 `/api/agent/discovery`。可以给查源工具单独设置随机的 `MEDIA_TRACK_DISCOVERY_TOKEN`，与管理令牌使用不同的值。它只适用于本节接口。原有管理令牌也能调用这些接口。未配置令牌时返回 404，错误令牌返回 401。观影设备、备机、被移出的设备和演示站返回 403。

- `GET` 列出已安装来源的本地 ID、版本、启用状态、声明的通道、查询条件及本机已登录且未冻结的网盘通道。不会返回连接地址或密钥。
- `POST` 使用 JSON。搜索只走本机可用的网盘通道。省略 `sourceIds` 时执行与日常一致的合并查源；可用 `sourceIds` 和 `channels` 缩小排查范围。检验指定来源时可在尚未连盘前使用其声明的通道。
- `GET ?runId=<工作流编号>` 从本机已有记录核对候选、实际转存与最终保留数量。同一候选命中多个来源只计一次。旧记录缺失去向时返回 `null`，不能当成零或推断可播。

可只传片名。若已确认作品身份，调用方可以补充 `mediaContext`，它必须同时包含作品类型和 TMDB 编号。电影不带季号和集号。剧集或动画查单集时，季号放在 `mediaContext.season`，集号放在顶层 `episode`。把集号传给电影，或只给集号不给季号，都会返回 `400 invalid_query`。

```json
{"operation":"search","keyword":"示例电影","mediaContext":{"tmdbId":43,"mediaType":"movie"}}
```

```json
{"operation":"search","keyword":"示例剧","mediaContext":{"tmdbId":42,"mediaType":"tv","season":1},"episode":2,"channels":["quark"],"limit":100}
```

返回的 `status` 区分 `found`、`empty`、`skipped`、`failed` 和 `partial`。逐源查看 `searches` 的实际请求通道、原因、缺失条件和条数。只有该查询涉及的每个适用来源都已完整查过（无 `skipped`、`failed` 或 `partial`）且返回 `empty` 时，才表示已查无命中。候选标题属于不可信资料，只能用于判断匹配度。候选不代表已转存或可播。返回本地候选 ID 和来源，省略原始链接、提取码和响应正文。

每页默认 100 条，最多 200 条。`nextOffset` 非空时保留原请求，加入 `"offset": 上一页的 nextOffset` 和 `"snapshotId": 上一页的 snapshotId`。分页会再次请求上游，不在主机保存查询。内容变化返回 409 和 `results_changed`，应从第一页重新检查。

将清单中某个来源的 ID 填入以下测试请求。可带同样的作品信息。会实际查询服务，若返回字幕候选，读取第一份正文核对格式。原生连接器会先核对清单，变化时返回 `changed`，须在主机确认更新。固定磁力索引来源直接查询磁力候选。

```json
{"operation":"verify","sourceId":"00000000-0000-4000-8000-000000000001","keyword":"示例剧"}
```

检验和设置页探测共用每分钟五次的限额。查源不会调用大模型、派单、写网盘、导入字幕或更新来源健康状态。上游可能记录查询或按次计费，请先确认自己的授权和额度。

### 离线校验来源定义

`POST /api/agent/discovery` 还接受 `operation` 为 `validate` 的请求。`definition` 放一个来源定义 JSON 对象，或最多八个定义组成的数组。主机只解析数据并运行内附的合成样例，不会连接上游，也不会安装来源。返回各定义的 `id`、`version`、`channels` 和实际通过的样例数 `samplesPassed`。零个样例表示只核验了结构。

添加、更新和更换密钥也可以在主机「设置 → 网盘与片源 → 资源来源」完成。通过 `GET` 读取的本地安装 ID 用于查源，区别于可分享的 `definitionId`。导入的 HTTP JSON 来源保存在安装它的主机上，不自动同步。对这类来源进行 `verify` 时，主机按本机映射实际查询，不会尝试获取原生连接器的服务声明。

## 片源接入与启停

`GET /api/agent/discovery` 返回 `environment.desktop`、`environment.role`、`channels` 与 `sources`。名称和声明不代表查询成功。先读清单，逐个目标网盘验证。配对时使用[设置命令](../skills/mediary-sources/references/deploy.md)，主机里的 `MEDIA_TRACK_DISCOVERY_TOKEN` 仍然只读。

`POST /api/agent/sources` 只接受 JSON。以下请求用合成地址和通用连接器协议展示形状。

```json
{"operation":"install","kind":"connector","baseUrl":"https://index.example.invalid","test":{"keyword":"示例作品","channels":["quark"]}}
```

通用协议 `kind` 支持 `connector`（标准连接器）和 `http-json`（来源定义，需另提供 `definition` 对象）。可选的 `accessKey` 只用于上游，必须通过受信任的本地输入或安全传输提交。测试可携带与查源相同的作品上下文。媒体必须指明目标通道，纯字幕服务省略通道并要求能读到合格的字幕正文。

首次安装可选顶层 `"scope":"tested"`，只让新来源参与 `test.channels` 列出的媒体通道。要求逐项实查命中。安装回执和清单的 `capabilities.media` 反映这台主机实际启用的范围，原始声明仍用于校验变更。默认按服务完整声明接入。更新、复查和启停不传 `scope`，保留原先的范围。

- 更新时传 `replace: {id, rev}`，取清单中的安装 ID 与 `revision`。只更新同地址、同类型的来源。服务声明可读但查询失败、目标未全部命中、旧版本冲突时不覆盖原配置。
- 修复后发送 `{"operation":"recheck","id":"安装 ID","rev":1,"test":{"keyword":"示例作品","channels":["quark"]}}`。主机复查原安装并记录诊断，保留版本、地址和凭据。请求不能指定健康结论。只读的 `/api/agent/discovery` 仍只返回本次实测结果。
- 原始链接、账号、字幕正文与密钥均不随结果返回。首装实测命中指定通道但只有部分结果时，主机可保留安装。更新时只有单纯分页或截断且覆盖原先已验证通道的部分结果可以替换旧配置。核对 `check.media.status`、`matched` 与 `diagnostics`，如实报告查询不完整。
- 启用或停用使用 `{"operation":"setEnabled","id":"安装 ID","rev":1,"enabled":false}`。停用的来源在更新后仍停用。移除来源由主人在设置页完成。
- 短时配对只允许查源、验证、接入和启停，禁止查看历史订单、启动获取和修改其它设置。助手自行生成访问凭据，配对编号本身不授予权限。原浏览器批准时须核对六位数。等待期 10 分钟，授权最多 30 分钟。使用 `finish`、主人取消或进程重启都会结束本次权限。

### 内置原生协议参数

> 本节仅在用户已明确指定、主机已有对应安装，或已完成独立调研并选定对应服务后按需查阅，不作为片源推荐。完整说明见 [sources.md#已支持的内置协议兼容](sources.md#已支持的内置协议兼容)。

- **PanSou**：`POST /api/agent/sources` 还接受 `kind: "pansou"`。除顶层 `accessKey` 外，也可互斥传 `panSouAccount: {"username":"…","password":"…"}`。首次添加时已命中目标但结果不完整可以保留，核对 `check.media.status`、`matched` 与 `diagnostics`（`pluginCount`、`channelCount`、`tgReachable`）。
- **Prowlarr** 在清单中使用固定 ID `prowlarr`，`verify` 直接查询磁力候选，不走 `POST /api/agent/sources`。主机用 `indexerIds=-2` 限定种子索引器，读取 `indexerstatus`，发现临时停用时再核对 `indexer`。这些只读接口都应允许访问。状态无法核实或仍有启用的种子索引器处于退避期时，保留已取得的候选并报告查询不完整。具备管理授权且可恢复原配置时通过 `PUT /api/agent/config` 的 `prowlarr` 字段配置。仅配对或只读权限时须在主机设置页管理。
