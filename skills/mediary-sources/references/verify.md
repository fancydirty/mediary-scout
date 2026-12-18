# 查源与验收

## 逐盘实查

按 [SKILL.md](../SKILL.md) 确认主机。有配对票据时，每次都传 `--ticket "$T"`。从桌面复制的任务把每条命令中的 `--ticket "$T"` 换成 `--desktop`，明确指定环境中的管理员时换成 `--admin`。安装前查已有来源，安装后重新运行 `doctor`，按返回的安装 ID、修订号和启用状态回读。

```sh
node scripts/setup.mjs doctor --ticket "$T"
node scripts/setup.mjs verify --ticket "$T" < verify.json
node scripts/setup.mjs search --ticket "$T" --candidates < search.json
```

- `verify.json` 用 `{"sourceId":"实际安装 ID","keyword":"实际片名","channels":["quark"]}`，只检验单个来源与单个通道（未连盘时也可探测）。媒体必须指明通道，`target_required` 表示尚未验证目标盘；字幕单源省略通道，核实 `check.subtitles.search` 与 `fetch` 都为 `found`。
- **验收必须补跑合并 `search`（不带 `sourceIds`）**：单源 `verify` 或带 `sourceIds` 的 `search` 只验证原安装本身，无法代替日常合并查源。在相同目标通道与真实代表作品上，用 `{"keyword":"实际片名","channels":["quark"]}`（省略 `sourceIds`）运行 `search --candidates`，核对日常启用来源合并后的结果；仅排障隔离单源时再加 `sourceIds`（数组）。搜索受当前可用网盘限制，默认只给摘要，`--candidates` 返回脱敏标题、通道和来源 ID。
- 自行选用真实且获准的代表片目；未限定类型时分别覆盖电影、剧集和动画。先试中文片名，再按需补原名、年份或季集，分开说明中文直查与别名补查。结合作品语义与上下文核实身份，排除同名、错季、无关项，不凭关键词字面或条数下结论；不要为通过验收硬编码片目或造返回。
- 核对和汇报必须分清六件事：**服务**（安装与探活状态）、**实际网盘**（真实命中的通道，分享与磁力分开）、**可用候选**（确认匹配目标作品的脱敏候选）、**只查到部分**（`partial`/`truncated`，保留已确认候选，不得报查全）、**缺口**（`skipped`/`failed`、未覆盖网盘或未验证范围）与**已查无命中**（`empty`）。**只有该查询涉及的每个适用来源都已完整查过、无 `skipped`/`failed`/`partial` 时，才能说已查无命中（未命中）。**
- 媒体验证返回 `verified: true` 还须核对 `check.media.matched` 与实际候选；命中不证明链接仍有效、能转存或可播。接入阶段不发获取订单、不写网盘。重启后复查时，配对会随巡影主机进程重启失效，先重新取得授权。
- 已有来源覆盖不足时，先核对已接入服务可用的通道，再按[自主调研与选型](research.md)寻找互补上游。用同一组作品对照补源前后去重后新增的正确作品和网盘覆盖。

### 修复后复查

修复已有来源时，按 `doctor` 返回的原安装 `id` 和 `revision`，用实际命中过的片名复查。以下是容器配对示例，桌面改用 `--desktop`。只有获准管理片源时才可执行。

```sh
node scripts/setup.mjs recheck --ticket "$T" < recheck.json
node scripts/setup.mjs doctor --ticket "$T"
```

`recheck.json` 的格式为 `{"id":"安装 ID","rev":1,"test":{"keyword":"实际片名","channels":["115"]}}`。巡影沿用已保存的地址、凭据和定义，自行检查并更新检测状态。不要传密钥，不要重装。确认原来源仍启用、`lastProbe` 不再异常、`lastQuery` 与本次复查一致；随后在相同目标通道与真实代表作品上补跑不带 `sourceIds` 的合并 `search --candidates`，确认日常合并查源恢复正常。如果复查失败或只有部分结果，按下表处理。不经 `install` 注册的固定磁力索引来源没有此安装记录，须按对应版本的[原生协议兼容参考](deploy.md#按需核对原生协议兼容)单独验证。

### 结果和排障

| 现象 | 处理 |
|---|---|
| `saved: true`，`verified: false` | 保留安装 ID。检查通道、启用状态及分项回执，按原 ID 复测，不再新增一份 |
| `partial` 或 `truncated` | 如实保留已查到的结果，不能声称查全。支持异步聚合的原生来源已在单次请求内等候有限轮次，不要并发重搜 |
| `empty` | 每个适用来源均已完整查过且本次无命中。核实关键词和通道，换一部已知有记录的作品对照 |
| `skipped` 或 `failed` | 查看 `reason` 和 `missing`。分别核对登录状态、授权、查询条件、主机网络和接口格式 |
| 来源可访问但少结果 | 核实该服务实际启用的数据源/通道配置、网络连通性及 `check.diagnostics` 返回的诊断字段（缺字段表示未知）；若是已选定或已安装的原生兼容服务，核对对应版本[协议兼容参考](deploy.md#按需核对原生协议兼容)中的诊断项说明 |
| 401、403、404、410 | 检查目标、权限与会话。票据流程用 `status` 核对，过期后从原主机重新发起，不切换到另一台机器 |
| 409 或 429 | 409 先核实是否有其他配对、版本冲突或快照变化。安装、验证与设置页的探测共用每分钟五次额度，429 等窗口恢复再试 |

`setup.mjs` 对验证未完成、查询不完整或失败返回非零。读它的 JSON 再判断，别将退出码当作安装状态。一次查询已有明确结论就停止，临时故障修正原因后再有限重试。带票据结束时用 `node scripts/setup.mjs finish --ticket "$T"`。

## 只读接口

已用配对票据或桌面指令时，查候选和验收沿用上面的 `setup.mjs` 和原目标参数。下列 [discover.mjs](../scripts/discover.mjs) 使用独立授权，只读不安装，不接收 `--ticket`。

主机提供 `/api/agent/discovery`。所有调用都带 Bearer 令牌。优先用单独的 `MEDIA_TRACK_DISCOVERY_TOKEN`，地址和令牌由已授权的本机环境提供。不要向用户索取完整的配置转储。

以下命令在 Skill 目录运行，要求 Node.js 22.13 以上。设置 `MEDIARY_BASE_URL` 为巡影根地址，`MEDIA_TRACK_DISCOVERY_TOKEN` 为对应的只读令牌。已明确授权使用桌面版管理凭据时，运行 `node scripts/discover.mjs --local-agent list` 或将 `list` 换成其他只读命令，从本机 `~/.mediary/agent.json` 成对读取地址和令牌。它拥有更多权限，工具只调用查源路径。不要单独替换文件中的地址或将管理凭据交给第三方。

```sh
node scripts/discover.mjs list
node scripts/discover.mjs validate < assets/archive.mediary.json
printf '%s' '{"keyword":"合成短片","mediaContext":{"mediaType":"tv","tmdbId":42,"season":1},"episode":3}' | node scripts/discover.mjs search
```

| 命令 | 请求 |
|---|---|
| `list` | GET。返回本机可用通道、来源的安装 ID、声明和启用状态 |
| `validate` | POST，`operation=validate`。标准输入是原始定义或数组。主机离线验证格式与样例，不会访问上游或安装 |
| `search` | POST，`operation=search`。标准输入是含 `keyword` 的 JSON 对象。支持 `mediaContext`、`episode`、`channels`、`sourceIds`、`offset`、`limit`、`snapshotId` |
| `verify` | POST，`operation=verify`。标准输入为 `{"sourceId":"实际的安装 ID","keyword":"合成短片"}`。也能指定 `mediaContext`、`episode`、`channels` |
| `trace RUN_ID` | GET，`?runId=…`。读取已存在的转存尝试和实际保留数，不创建任务 |

直接发 HTTP 时，将操作名放进顶层 `operation`，校验的对象放进 `definition`。请求体是 JSON。搜索和验证使用主机的安装 ID，不能传服务地址或密钥。验证指定来源无需先连盘。搜索取已登录、未冻结的盘与来源支持通道的交集。磁力对应 115、光鸭或 123。观影设备、备机、被移出设备和演示站不开放此接口。

根据实际作品填写条件。电影可用 `{"keyword":"合成短片","mediaContext":{"mediaType":"movie","tmdbId":42}}`，不带季和集。剧集和动画查单集需要同时提供 `mediaContext.season` 和顶层 `episode`。主机上给用户的命令也要按这些条件核对。

按 `searches` 中的来源、`reason`、`missing`、`count`、`received` 判断完成度。未查 `skipped`、失败 `failed`、部分 `partial` 都不能断言没有资源。仅 `empty` 是适用来源已完整查询且没有命中。`found` 返回候选，不保证作品匹配或可以播放。重复项的 `origins` 可以有多个来源，不能当成多次入库。文件实际保留数 `kept` 未记录时为 `null`。

搜索每页默认 100、上限 200。若 `nextOffset` 不为 null，保留原条件并将其填入下一次的 `offset`，附上首次的 `snapshotId`。会再次查询服务，409 表示结果改变，不要拼接两份快照。查询也可能消耗用户自有服务配额，遵循用户的授权。

工具对 HTTP 错误、查询失败、跳过或不完整返回非零状态，仍会打印已取得的结构化结果。验证时正文未取得样本也返回非零。验证通过的空结果只能证明查询路径和空结果契约，不能证明实际会返回可用候选。没有样例时 `samplesPassed: 0` 只说明格式符合。

## 独立连接器的本机验收

先按接口文档模拟上游。只用合成记录和临时测试密钥，在环回地址启动上游和待测连接器。模拟上游要核对每次请求的路径、请求头、字段、值类型和调用次数。不要和连接器共用映射表。让错误的认证头或通道代号在测试中实际失败一次，再恢复正确实现。

以下是声明单一媒体通道的例子。把请求和预期换成自己的用例，保存为 `cases.json`。有必需的编号、季或集时一起提供。

支持分页时，模拟至少两个分组，各自有独立游标。让某组第一页没有目标，第二页才出现合成标题「第二页样片」。`includesTitle` 检查该样例真的进入结果，重复第一页凑够条数也会失败。再让后一页超时，核对保留的条目和不完整状态。没有分页的服务可以省掉这两例。最后用真实服务的同一查询对照各组，确认尾页的候选可通过巡影查到。

另用中文片名「蓝色灯塔」查两条不同的合成记录。第一条是「蓝色灯塔的幕后」，第二条只写原名「The Blue Beacon」。连接器需要保留两条，让影伴判断哪条是正片。不能因标题里没有查询词而漏掉第二条，也不要把查询词拼进原始标题。

```json
[
  {"request":{"keyword":"测试命中","channels":["115"]},"expect":{"status":"ok","counts":{"115":2}}},
  {"request":{"keyword":"测试翻页","channels":["115"]},"expect":{"status":"ok","counts":{"115":2},"includesTitle":"第二页样片"}},
  {"request":{"keyword":"测试翻页中断","channels":["115"]},"expect":{"status":"degraded","reason":"timeout","counts":{"115":1}}},
  {"request":{"keyword":"蓝色灯塔","channels":["115"]},"expect":{"status":"ok","counts":{"115":2},"includesTitle":"The Blue Beacon"}},
  {"request":{"keyword":"测试空结果","channels":["115"]},"expect":{"status":"ok","counts":{}}},
  {"request":{"keyword":"测试上游异常","channels":["115"]},"expect":{"status":"fault","reason":"upstream","counts":{}}}
]
```

```sh
MEDIARY_TEST_URL=http://127.0.0.1:8787 node scripts/check-connector.mjs < cases.json
```

从 Skill 根目录运行。测试地址仅限 `127.0.0.1` 或 `[::1]` 的 HTTP 端口。密钥从环境变量 `MEDIARY_TEST_TOKEN` 读取。每次最多 24 题。每个声明的媒体通道都需要一次已知命中，媒体查询还需空结果与故障两种用例。未列入 `counts` 的通道应返回 0 行。部分结果用 `degraded` 加 `reason` 和各通道有效行数。

声明 `text-v1` 时在同一数组中加入字幕用例。字幕专用服务只用下面这组。第一条检查已知正文，第二条模拟上游先给索引、取件时才返回错误页，后两条分别核对空结果和故障。

```json
[
  {"target":"subtitles","request":{"keyword":"测试字幕"},"expect":{"status":"ok","count":1,"firstTitle":"字幕","textIncludes":"海风吹过"}},
  {"target":"subtitles","request":{"keyword":"错误页"},"expect":{"status":"ok","count":1,"rejectFile":true}},
  {"target":"subtitles","request":{"keyword":"测试空结果"},"expect":{"status":"ok","count":0}},
  {"target":"subtitles","request":{"keyword":"测试异常"},"expect":{"status":"fault","reason":"upstream","count":0}}
]
```

字幕查询不带 `channels`。用可选的 `firstTitle` 核对上游给第一份字幕的原始说明，脚本会用它的 `ref` 取回正文并核对合成片段。`rejectFile` 可选，用于预期正文端点返回 HTTP 404、410、422 或 502 的用例。退出码非零时修复后重跑。用交付说明里的原命令在干净目录再跑一次。脚本核对传输和结果，具体分享地址、字幕格式仍由巡影主机实测，作品匹配与授权另行确认。

如果上游在搜索时就提供正文，把第二条用例的预期改为 `{"status":"fault","reason":"protocol","count":0}`。另测错页排在有效记录前的情况，预期为 `degraded`，数量只算好文件，核对第一份可用正文。

## 搭建本地对照

给上游建只含合成数据的本地测试替身。先记录请求，再核对实际响应与副作用。验收题应随上游文档变化。

| 输入或上游行为 | 应看到 |
|---|---|
| 片名含中文、空格、加号、`&`，另带季集 | 服务实际读到相同字段、数值和类型。缺少必填条件时零次上游调用 |
| 命中两行，同一个规范资源有两个供应方 | 合并后保留所有来源、有效提取码和互补元数据 |
| 真实空数组、HTTP 200 的业务失败、未知字段名 | 分别为已查无命中、故障、格式故障 |
| 有效行和坏行混合、翻页中断 | 保留可用行，标记部分完成，不报告完整零命中 |
| 声明仅某一通道，或调用方只请求部分通道 | 不返回范围外候选。没有适用上游不发请求 |
| 字幕能搜到但返回 HTML，或 ref 不存在 | 正文验证失败，不落文件，不冒充已安装可用字幕 |
| 改字段或更改协议版本 | 用原验收先复现失败，修映射或服务后换一批合成输入复测 |
| 另一台干净实例 | 只复制定义或独立服务的程序与说明，另配地址、密钥，再做查询与失败测试 |

想验证查询没有触发获取时，对比前后的任务、片库、连接设置和上游请求。只读接口不能主动创建一笔入库来测追溯。没有已有订单就写明没有验证真实落盘。
