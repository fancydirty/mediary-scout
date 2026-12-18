# Mediary Connector Protocol v1

独立程序自己管理上游配置、索引、转换和缓存。巡影只知道用户提供的服务根地址、可选的 Bearer 密钥和公开契约。实现使用者声明需要的能力即可，不适配未知来源，不写入用户网盘。

## 端点

将下列路径追加到服务根地址，保留部署前缀。HTTP 200 直接返回 UTF-8 JSON，无重定向、包装层、压缩流或流式输出。POST 采用 `application/json`。启用访问控制时所有端点都验证 `Authorization: Bearer …`，拒绝访问用 401 或 403。不接受 URL 中的密钥。上游自己的令牌留在独立程序，不能转发巡影的密钥。

| 路径 | 请求方式 | 用途 | 主机上限 |
|---|---|---|---|
| `/manifest.json` | GET | 能力清单，必需 | 16 KiB，8 秒 |
| `/search` | POST | `media` 非空时提供 | 请求 4 KiB，响应 2 MiB，60 秒，500 条 |
| `/subtitles/search` | POST | 声明 `text-v1` 时提供 | 128 KiB，15 秒，30 条 |
| `/subtitles/fetch` | POST | 声明 `text-v1` 时提供 | 8 MiB，20 秒，正文 4 MiB |

### 能力清单

```json
{
  "protocol": "mediary-connector",
  "protocolVersion": 1,
  "id": "studio_index",
  "name": "工作室档案",
  "version": "1.0.0",
  "capabilities": {
    "media": ["115", "magnet"],
    "mediaQuery": { "types": ["tv", "anime"], "requires": ["season"], "episode": true },
    "subtitles": "none"
  }
}
```

- `id` 可选。最多 128 位字母、数字、下划线、连字符，以字母或数字开头。名称 1–64 字符。版本为有效 SemVer，最多 128 字符。
- `media` 是通道数组，字幕专用服务用 `[]`。通道为 `"115"`、`"quark"`、`"uc"`、`"guangya"`、`"123"`、`"tianyi"` 或 `"magnet"`。只写实际能提供的通道。`subtitles` 为 `"none"` 或 `"text-v1"`，与是否收费、是否需要密钥无关。
- `mediaQuery` 与 `subtitleQuery` 都可省略。`types` 限制作品类型，可选 `movie`、`tv`、`anime`。**支持只给片名时必须省略 `types`**。即使列全三类，主机也需要先知道作品类型和 TMDB 编号，只有片名的查询会被跳过。
- 用 `requires` 要求 `tmdbId`、`imdbId`、`year`、`season`、`episode` 中的字段。只有声明 `mediaQuery.episode: true` 或要求 `episode` 才会收到媒体查询的顶层集号。旧版媒体查询不带该字段。字幕查询默认接受顶层集号，可设 `subtitleQuery.episode: false` 关闭。
- 主机按用户的安装 ID 区分来源，不依赖显示名。清单可读只能证明协议声明可读，必须分别实测所声明的能力。

### 查询

下面的请求表示用户已核实的某剧第 2 季第 3 集。

```json
{"keyword":"合成短片","channels":["115","magnet"],"mediaContext":{"tmdbId":42,"imdbId":"tt0000042","mediaType":"tv","season":2,"year":2026},"episode":3}
```

`keyword` 是 1–256 字符的非空字符串。`channels` 可省略，表示按已声明通道查询。只查询所请求和已声明通道的交集。上下文可省略，存在时必须含正整数 `tmdbId` 和 `mediaType`。可选 `imdbId` 为 `tt` 加 7–12 位数字，`year` 是正整数，`season` 是非负整数。`episode` 为正整数、位于顶层，媒体查询带集号时须提供非电影上下文和季号。缺少集号不等于第一集。整季和多季查询不要擅自缩窄到单集。

### 查询结果

```json
{"status":"ok","results":[{"kind":"magnet","title":"合成短片","infoHash":"0000000000000000000000000000000000000000","sizeBytes":2048,"seeders":0,"upstream":"local"}]}
```

上例的全零哈希只作结构测试。返回 `results` 数组，每条都是直接的结构化记录，不能嵌套二次信封。

| 记录 | 必填项 | 可选项 |
|---|---|---|
| 分享 | `kind: "share"`、`title`、`brand`、`url` | `password` |
| 磁力 | `kind: "magnet"`、`title`、`infoHash` | `seeders` |
| 共同 | 非空标题 | `sizeBytes`、`postedAt`、`upstream` |

分享的 `brand` 必须是六种分享通道之一，链接必须是对应服务的规范分享地址，不能是短链、直链或中转页。提取码单独提供，不能与地址内的码冲突。哈希为 40 位十六进制或 32 位 Base32 BTIH，不带追踪参数。大小为字节，做种数和大小都是非负整数。来源可用短标识 `upstream` 区分，同一个链接来自两处时允许两行，主机负责合并。标识最长 64 位，字母或数字开头，后续还允许点、下划线和连字符。不得携带账号、链接或密钥。

### 空结果、部分结果和失败

先从真实响应、接口文档和客户端请求核实分页。聚合响应的各组可能有独立的 `hasMore` 和游标，按组携带原关键词、组标识与下一页游标，直到每组明确结束。每页只有其他盘的链接或空列表时也要检查是否还有下一页。验证最后一页的目标进入了合并结果，并检查重复游标、缺少游标、超时和限额。对照[本机翻页测试](verify.md#独立连接器的本机验收)。上游本身吞掉异常时，说明可观察范围。

```json
{"status":"ok","results":[]}
```

只有实际查询成功、正确取完结果、确认数组为空，才返回这一行。接口的 HTTP 200 不能替代上游业务状态校验。

- 查询不完整且仍有可用记录时返回 `{"status":"degraded","reason":"timeout","results":[…]}`。保留好行。遇到已知页数或条数上限用 `truncated`。如果需要显式结束标记，标记缺失属于协议故障。没有可用行时用 `fault`，已有好行时用 `degraded`，原因均为 `protocol`。
- 完全失败则返回 `{"status":"fault","reason":"protocol","results":[]}`。失败结果数组必须为空。缺少必需条件用 `unsupported_context`，无适用上游用 `no_source`，两种情况不发无效请求。
- `reason` 只允许 `upstream`、`timeout`、`rate_limited`、`auth`、`protocol`、`unsupported_context`、`no_source`、`truncated`。业务错误用 `upstream`，不合法 JSON、必要字段消失、非空数组全部无效用 `protocol`。不要把异常正文、堆栈或用户数据塞进原因。

### 文本字幕

`POST /subtitles/search` 使用同样的查询条件，不含 `channels`。沿用上面的三种状态和错误码。每条记录需要 `ref`、`title`、`lang`，可选 `releaseSite` 和数字 `voteScore`。用上游给每份字幕的说明或名称作为 `title`，保留同片不同版本的区别。

```json
{"status":"ok","results":[{"ref":"sample_1","title":"合成短片","lang":"zh"}]}
```

`ref` 限 1–128 位英文字母、数字、下划线、连字符。它是服务自己的短引用，不能接受用户填写的任意 URL 或文件路径。将引用绑定到已查到的合法结果，未知或过期引用拒绝读取。

如果上游搜索时已经给出正文，先校验文件名和内容，通过后再签发引用。非空结果中全是坏文件时返回 `fault/protocol`，好坏混合时只保留好文件，返回 `degraded/protocol`。不要让已知的错误页占用首条候选。若上游只给索引，正文要到取件时才能验证，取件失败时明确拒绝返回文件。

`POST /subtitles/fetch` 只接收 `{"ref":"sample_1"}`。直接返回下列对象，不套查询信封。

```json
{"filename":"sample.zh.srt","text":"1\n00:00:01,000 --> 00:00:03,000\n这是测试字幕。\n"}
```

文件名为单个安全文件名，最多 255 字符，支持 SRT、ASS、SSA、VTT。正文必须有对应格式的有效时间轴或事件，使用 UTF-8 文本。上游若给出压缩包或其他编码，由外部程序先有界解包、转换、校验。不能返回下载地址、HTML、Base64、二进制或空占位文本。查询命中还需验证正文。

## 服务边界

只向运维者配置并授权的上游请求。限制超时、页数、响应字节数和并发，取消后释放资源。共享样例不含真实资源。授权仅允许检索时，不要申请写盘权限、保存用户会话或替用户获取作品。按[验收步骤](verify.md)保留脱敏计数和失败类型。
