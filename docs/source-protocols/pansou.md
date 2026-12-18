# PanSou 协议兼容

仅适用于用户已有、指定或独立选定的服务。直接连接原服务根地址。无需编写适配器，不修改原服务代码，不加按片名过滤或改写总数的代理。

- **设置页**　在「网盘与片源 → 片源」选择「PanSou」。地址包含协议和端口。匿名服务省略认证，启用认证时可用密钥或账号密码。手动接入的来源留在本机。
- **编程助手**　通过技能的 `install` 或 `POST /api/agent/sources` 接入，指定 `kind: "pansou"`。顶层 `accessKey` 传裸 Bearer 令牌，或用 `panSouAccount` 传 `username` 和 `password`，二者互斥。只有实际补缺时，首次安装在顶层用 `"scope":"tested"`，在 `test.channels` 中指定这一次要增加且确认命中的通道。更新保留原范围。
- **验收**　巡影读取 `/api/health`，验证认证，对 `/api/search` 的异步结果有限复查。已命中目标且有截断等警告时，首次安装可以保存。遇到 `saved: true`、`verified: false`，先回读 `doctor`，看 `check.media.status` 和 `matched`。如果是部分结果，保留并说明，不改响应来消除警告。实测单源后补做日常合并查询。
- **排障**　查看 `check.diagnostics` 中的 `pluginCount`、`channelCount`、`tgReachable`，字段缺失表示未知。加载数量不代表实际命中。配置故障修复后用同一安装 ID 和版本执行 `recheck`，不得通过修改数据、重装或扩大通道来清除旧告警。
