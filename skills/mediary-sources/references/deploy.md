# 部署和接入

## 主机与授权

只在独立影院或影院主机配置来源。确认 Agent、巡影和待接入服务各运行在哪里。示例中的 `$HOST_ORIGIN`、`$T` 分别取本次交办的巡影根地址和配对票据。带票据时先按 [SKILL.md](../SKILL.md) 完成核对，始终用同一台 Agent 机器和用户。桌面将下方每条命令的 `--ticket "$T"` 换成 `--desktop`。明确指定环境中的管理员账号时换成 `--admin`。

- 同机桌面用 `~/.mediary/agent.json`，由巡影启动后生成。不要打印、改写、复制或把里面的令牌配给另一个地址。脚本先验证本机服务的身份，再发送凭据。若遇到 `desktop_unconfirmed`、`desktop_not_found` 或 `wrong_host`，确认同机巡影已打开、版本匹配，再用 `doctor --desktop` 复核。不要改用旧接口绕过验证。
- 若同时有桌面文件和管理员环境变量，未指定目标会返回 `ambiguous_target`。遵循本次指令的目标，不凭哪个服务能连通就切换过去。
- 容器配对在可信局域网使用浏览器原地址，不能改域名、端口或协议。只接受本机或受支持的私网 IP 根地址。核对窗口 10 分钟，批准后授权 30 分钟。短时授权仅限查源和片源管理，不能修改模型、读订单或管理 NAS。失效后需要从原影院重新发起。
- 配对只解决巡影访问。无权在 NAS 安装程序时，可复用已获准且主机能访问的常驻服务。确实缺权限才请主人授权在目标机器运行。不要悄悄改配 Agent 所在电脑的另一套影院。

示例使用 POSIX shell。PowerShell 中在当前进程用 `$env:MEDIARY_BASE_URL = $HOST_ORIGIN` 指定配对目标。需要输入 JSON 时，确保原生程序的管道使用 UTF-8，例如先在当前 PowerShell 会话执行 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`，再用 `Get-Content -Raw -Encoding utf8 ./verify.json | node scripts/setup.mjs verify --ticket "$T"`。

## 没有现成地址

1. 在授权的部署目录和本机服务中检查是否已有能复用的服务。保留旧容器、挂载和配置，尤其是升级留下的搜索服务；优先保留正常配置并尊重主动停用的来源。不要扫描局域网或清理孤立容器。
2. 缺少来源时，先按[自主调研与选型](research.md)查证不同上游，选定适合该主机的方案。
3. 核对可信版本及构建文件，勿盲跑第三方安装脚本。利用已有容器或原生运行环境独立部署，不改巡影源码；没有 Docker 时先找受支持的原生运行方式或已有宿主。需要新增系统组件或敏感权限再问，找不到可持续运行路径时说明具体缺口。
4. 以巡影主机的网络为准。桌面同机服务优先只监听环回。容器里的 `127.0.0.1` 指向该容器自身，共用私有网络时用服务名和容器内端口。服务对外查询会发送片名等信息，核对许可和配额。不要将服务公开、替换代理、绕过登录限制或使用来历不明的公共回落。
5. 让新服务独立运行，程序和配置留在持久目录。先检查当前权限下已有的托管方式。容器查挂载和重启策略，macOS 查用户 LaunchAgent，Windows 查当前用户登录启动，Linux 查 `systemctl --user` 和 `loginctl show-user "$USER" -p Linger`。在已授权范围内配置新服务，保留版本、启停和恢复方法。不要替用户重启电脑、改变系统权限或启用额外权限。
6. 核对实际监听范围，安全重启本次新建的服务后从巡影复查。仅用后台进程或 `nohup` 不能保证重启恢复。区分「退出助手继续运行」「登录后启动」「开机无需登录」。仅设好策略、无法实测整机重启时，说清这一点。

## 接入服务

先用 `doctor` 查已有安装。执行 `node scripts/setup.mjs install --ticket "$T" < install.json`，标准输入为单个 JSON 对象。媒体服务必须指定 `test.channels`，先按一个目标通道验收。指定多项时要全部命中。下例只说明格式，换成实际服务地址、已核实的测试片名和通道。`baseUrl` 用巡影能访问的上游服务根地址，保留部署前缀，不附加 API 路径、查询、凭据或片段。它和 `MEDIARY_BASE_URL` 是不同的服务。

```json
{"kind":"connector","baseUrl":"https://index.example.invalid","test":{"keyword":"替换为实际片名","channels":["quark"]}}
```

- **标准连接器** 的 `/manifest.json` 应符合 [Connector v1](connector-v1.md)。用 `kind: "connector"`，可选 `accessKey`。仅字幕服务的 `test` 省略 `channels`，提供能命中正文的查询。双能力服务需同时命中指定媒体通道并成功读取实际字幕正文。
- **HTTP JSON** 用 `kind: "http-json"`，将一份已验证的[定义](http-json.md)作为顶层 `definition` 对象传入，按定义决定是否提供 `accessKey`。用脚本安装要求实际命中，即使离线样例通过也不能用空查询完成安装。

### 按需核对原生协议兼容

仅当用户已经明确指定某个服务、巡影 `doctor` 清单中已有非通用协议的已装来源，或你完成[自主调研与选型](research.md)并明确选定了具体服务后，再按本次指南相同的提交号 `$REV` 读取官方仓库的技术兼容参考：

- `https://raw.githubusercontent.com/fancydirty/mediary-scout/$REV/docs/sources.md`（内置协议兼容章节）
- `https://raw.githubusercontent.com/fancydirty/mediary-scout/$REV/docs/agent-api.md`（内置原生协议参数章节）

核对巡影是否已内置该服务的原生接入、认证字段、诊断项或管理配置入口；若已原生兼容就直接复用，无需重复编写转换层。**尚未确定具体服务前，不要提前读取特定协议文档，也不要据此反推选型。**

有密钥时通过受限环境在本机构造标准输入，不把密钥写进命令参数、普通文件、日志、聊天或可分享定义。公网凭据仅用 HTTPS。缺少凭据时请主人在服务方登录或巡影设置里填写。巡影令牌、网盘 Cookie 和第三方服务凭据不能混用。

## 更新和撤回

`saved: true` 说明已保存。先[回读并逐盘实查](verify.md#逐盘实查)，即使同时出现 `verified: false` 也别重复安装。原服务更新时在安装输入顶层加入 `replace: {"id":"原安装 ID","rev":1}`，取最新 `sources[].id` 和 `revision`。首次添加省略 `replace`，更新保持原地址和类型，JSON 定义保持原 ID 且内容变更要升版本。凭据不变且服务与认证路径未变时省略密钥字段。更换地址不要自动沿用密钥。冲突时重新读取，失败时确认旧服务仍可用。

已明确交办启停时，用 `node scripts/setup.mjs disable --ticket "$T" < revision.json` 或将 `disable` 换成 `enable`。输入 `{"id":"原安装 ID","rev":1}`，每次按回读的实际版本填写。停用保留配置。来源定义可在主机设置里导出备份，回退时将核实过的旧内容升版本后再导入。明确授权移除才在主机设置里移除，独立服务的停止另行处理。

## 独立开发

单次 GET 或 POST JSON 且能直接读出数组和字段时，优先写[来源定义](http-json.md)。用独立响应运行 [check-mapping.mjs](../scripts/check-mapping.mjs)，核对认证头、参数方向、通道与字段，验证命中、空结果、故障和改版。多步、签名、翻页合并、外部索引或字幕用[独立连接器](connector-v1.md)，按[本机验收](verify.md#独立连接器的本机验收)跑真实进程与合成上游。

交付无凭据的定义、测试或独立程序和必要运行说明。修复先复现旧失败，再复查原用例与未改动的服务。没有巡影实例时只报告已验证的范围。公开求助仅整理脱敏复现，不包含私有地址、真实链接、账号、密钥或提取码。
