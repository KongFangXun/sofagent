# MCP 客户端接入指南（开发者与各 Agent）

本文说明主仓独立 MCP 服务的工具边界、三种接入方式、受限令牌签发与人审纪律，供开发者与各 Agent 按步骤配置。文中模板均可直接替换占位符使用，遇到失败请按常见失败形态一章逐项排查。

## 1. 定位与工具边界

主仓独立 MCP 服务由 `apps/mcp/server.mjs` 提供 JSON-RPC 壳（协议版本 `2024-11-05`），经 `apps/mcp/forward.mjs` 纯转发到主仓 Console 回环 `/v1` 接口。
MCP 壳不直连数据库、不重写鉴权与域闸，身份只从调用方 Bearer token 的 claims 解析。

- 工具正本：前 5 件 schema 取自 `apps/bridge/src/ports.mjs`，`context_push` / `context_read` 取自 `apps/mcp/context-tools.mjs`，
  协同四件 `agent_search` / `collab_list` / `collab_offer` / `collab_decide` 取自 `apps/mcp/collab-tools.mjs`。
- 不代签铁律：MCP 服务不提供 `sign` 或 `reject` 审批工具；审批签署与退回只由本人点击飞书带 nonce 审批卡完成。
- 交接收窄：`handoff` 外发固定 `pass`，但调用方须显式传 `verdict:"pass"`（省略触发 required 闸 `-32602`，传非 `pass` 亦拒）。
- 纵深防线：转发层强制携带 `x-sofagent-mcp-forward: 1` 头，Console 对带此头或持 `t3` 令牌调用 `/v1/sign`、`/v1/reject` 一律返回 403，即便误配 `t1` 也签不掉。

| 工具名 | 一句话分工 | 所需 scope |
|---|---|---|
| `get_object` | 按 `object_ref` 读取对象当前状态与详情（只读） | `object:read` |
| `create_object` | 创建业务对象草稿（需 `object_ref`、`domain_id`、`object_type`） | `object:create` |
| `handoff` | 发起普通交接或提交（固定 `verdict=pass`，须带 `expected_version` 与 `task_id`） | `handoff:write` |
| `precheck` | 对对象指定动作做预检（不执行交接） | `precheck:read` |
| `todo` | 拉取当前 token 身份名下的待办列表 | `todo:read` |
| `context_push` | 把脱敏后的上下文或记忆文本推入待审收件箱（不直接进经验池） | `context:write` |
| `context_read` | 只读人已审批准落盘的 `verified/` 经验（支持分页与字面子串过滤） | `context:read` |
| `agent_search` | 检索在册且 active 的 Agent 名册（名称/编号子串、能力标签过滤） | `agent:read` |
| `collab_list` | 列出当前调用方作为发起方或受托方的协同主单（只读，不查子任务） | `collab:read` |
| `collab_offer` | 向指定在册 Agent 发起协同要约（归属组织只由服务端按 token 解析） | `collab:write` |
| `collab_decide` | 推进协同主单或子任务状态（主单/子任务标识二选一） | `collab:write` |

## 2. 三种接入方式与网关边界

多开发者、多 Agent 共用 AirStation 时首选方式一（远程 HTTP 网关）；本机单人临时调试才用方式三（stdio）。

| 接入方式 | 适用场景 | 客户端指向 | 令牌使用方式 |
|---|---|---|---|
| ① 远程 HTTP 网关 | 多人多 Agent 各自持票接入 | `http://127.0.0.1:13094/mcp`（跨机走隧道） | 每请求带自己的 `t3.` Bearer |
| ② 一键配置脚本 | WorkBuddy 或 Codex 首次写入与自检 | 调用脚本写客户端配置，底层走① | `--token-file` 或 `--token-env` |
| ③ 本机 stdio | 仅本机单用户本机调试 | `command: node` 跑 `apps/mcp/server.mjs` | 进程 env `SOFAGENT_MCP_TOKEN`（仅受限 `t3`） |

网关节点由 `apps/mcp/http-server.mjs` 提供，运维关键事实如下：

- 只绑定 `127.0.0.1`（代码硬编码拒绝其它 host）；端口取 `--port` 或 `MCP_HTTP_PORT`，缺省 `13094`。
- 后端 Console 地址取 `SOFAGENT_API_BASE`（缺省 `http://127.0.0.1:8787`），必须通过回环校验，否则网关拒绝启动。
- 网关环境零令牌：不在网关服务 env 中放任何 Bearer token 或 `SOFAGENT_TOKEN_SECRET`；每条 `POST /mcp` 按调用方 token 独立创建壳实例，并发请求之间令牌严格隔离。
- 协议形态：无状态 HTTP 网关，`GET /mcp` 返回 405，不支持批量 JSON 数组；`GET /healthz` 免鉴权返回 `{ "ok": true }`；单次 HTTP 请求体上限 1MB（超出返回 413）。

## 3. 方式一：远程 HTTP 网关接入步骤

跨机器访问时，先在开发者本机建立 SSH 本地端口转发，把远端回环端口映射到本机回环：

```bash
ssh -N -L 13094:127.0.0.1:13094 <ssh-user>@<AIR_STATION_HOST>
```

若本机 13094 已被占用，可换本机端口（例如 `-L 13095:127.0.0.1:13094`），后续所有 URL 同步改用本机实际映射端口。

1. 确认隧道存活（返回 200 且 `ok:true`）：

```bash
curl -sS http://127.0.0.1:13094/healthz
```

2. 管理员按第 6 章签发属于你的 `t3` scoped token，保存到权限为 0600 的本机文件（或本机环境变量），不要写进仓库或群聊。

3. 用 JSON-RPC `initialize` 与 `tools/list` 直连自检（只发回环请求）：

```bash
curl -sS -X POST http://127.0.0.1:13094/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json' \
  -H "Authorization: Bearer <你的_T3_令牌>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"check","version":"1.0"}}}'
```

网关鉴权先于读请求体：缺 `Authorization: Bearer` 头返回 401（`UNAUTHENTICATED`）。
令牌不是 `t3.` 前缀（例如 `t1` 或 `t2`）返回 403（`PERMISSION_DENIED`）。两者都在网关侧拒绝，不会转发到 Console。

## 4. 方式二：一键脚本配置 WorkBuddy 与 Codex

仓内脚本 `apps/mcp/setup-client.mjs` 会把 MCP 网关写入本机客户端配置，合并幂等、自动备份、写后自动握手自检，且全程不打印令牌。

```bash
node apps/mcp/setup-client.mjs --client workbuddy \
  --url http://127.0.0.1:13094/mcp --token-file <令牌文件路径>

node apps/mcp/setup-client.mjs --client codex \
  --url http://127.0.0.1:13094/mcp --token-env <令牌环境变量名>
```

- 参数约束：`--client` 只收 `workbuddy` 或 `codex`；`--token-file` 与 `--token-env` 必须且只能二选一；`--url` 缺省指向 13094。
- 明文参数硬禁：传 `--token` 或 `--token=` 直接报错退出（退出码 2），防泄漏；令牌须不少于 16 字符且不含空白。
- 可选参数：`--name`（默认 `sofagent-team-bot`，1..64 位字母数字下划线短横线）与 `--no-verify`（跳过写后握手自检）。
- 路径覆盖：`--config` 指定自定义配置文件路径；`--backup-dir` 指定备份目录（默认 `${HOME}/.sofagent-client-backups`）。
- 备份与权限：目标配置存在时，先写入 0700 备份目录并生成 0600 备份文件；目标配置经临时文件原子替换并固定为 0600。
- 合并不伤邻：WorkBuddy 深合并 `mcpServers`（原文件非法 JSON 时中止不改）；Codex 用词法状态机识别表头与字符串，仅替换本连接器块。
- WorkBuddy 默认写 `${HOME}/.workbuddy/mcp.json`：条目含 `type: "streamableHttp"`、`url`、`headers.Authorization` 与 30000ms 超时。
- Codex 默认写 `${HOME}/.codex/config.toml`：`[mcp_servers.<name>]` 下写 `url` 与 `http_headers`，配 `# >>>` 与 `# <<<` 标记块。

生效动作分客户端处理：

1. WorkBuddy：脚本回执成功（`ok:true`、`toolCount:11`）后，仍须本人打开 WorkBuddy 连接器管理界面，找到对应连接器手动点「信任」，未信任前会话不会加载该工具面。
2. Codex：写入后须重启 Codex 或新开会话才会重新读取 `config.toml`。

## 5. 方式三：本机 stdio 接入与自检

本机 stdio 适用于在 Console 同机运行单用户调试。入口命令为 `node apps/mcp/server.mjs`，客户端须注入两个环境变量：

- `SOFAGENT_API_BASE`：Console 回环基址，仅 `http:`/`https:` 且 hostname 为 `127.0.0.1`、`localhost` 或 `[::1]`。
  基址禁止带 userinfo（用户名密码），否则 `initialize` 即 fail-closed 报 `API_BASE_NOT_LOOPBACK`（`-32603`）。
- `SOFAGENT_MCP_TOKEN`：本机单用户的受限 `t3` token。严禁配老板 `t1` 或 bot `t2`。
  也严禁把 `SOFAGENT_TOKEN_SECRET` 配进客户端环境：MCP 客户端只需要受限票，不需要签发密钥。

stdio 配置片段模板（`args` 用本机仓内脚本绝对路径占位）：

```json
{
  "command": "node",
  "args": ["<主仓本地目录>/apps/mcp/server.mjs"],
  "env": {
    "SOFAGENT_API_BASE": "http://127.0.0.1:8787",
    "SOFAGENT_MCP_TOKEN": "<受限_T3_令牌>"
  }
}
```

stdio 壳按行接收 JSON-RPC：未先完成 `initialize` 就调业务方法返回 `-32002`；未知 method 返回 `-32601`。
无 `id` 通知一律不回包。若配置了非回环 `SOFAGENT_API_BASE`，握手直接返回 `-32603` 且不进入工具面。

## 6. 令牌签发、续期与吊销

`t3` token 用 `SOFAGENT_TOKEN_SECRET` 做 HMAC-SHA256 签名，签名密钥绝不外传。
签发、续期与管理员吊销都须在服务器受控 shell 执行，且该 shell 已设置 `SOFAGENT_TOKEN_SECRET`、`--db` 指向 Console 数据库。

签发前置条件：
- Console `identity` 表须已存在 `(im_source, im_userid)` 到 `org_id` 的在册映射，且对应 `identity` 行与 `org_node` 均未退役（`retired_at` 为空）。
- 未映射时签发直接 fail-closed 返回 `IDENTITY_NOT_MAPPED`（退出码 1），不自动建号；事后 token 在册校验同样每次查映射，映射退役后旧票立即失效。
- `scope` 闭集 15 项（与 `apps/bridge/src/identity.mjs` `ALLOWED_AGENT_SCOPES` 同源）：`object:read`、`object:create`、
  `handoff:write`、`precheck:read`、`todo:read`（前 5 项），`context:read`、`context:write`（上下文 2 项），`agent:read`、
  `collab:read`（含 `GET /v1/collab/reconcile` 只读双账对拍）、`collab:write`（协同 3 项），
  `task:write`（第 11 项：s1a 任务写口），`seal:write`（第 12 项：seal 事件写口），
  `task:read`（第 13 项：只读任务/工单视图），`board:read`（第 14 项：板读口），`board:write`（第 15 项：板写口，认领/收口）。
  闭集不含审批签署或退回权限；传闭集外 scope 或空数组判 `INVALID_ARG` 拒签。
- 只读任务/工单视图用 `task:read`（RP-27 P6）：`GET /v1/task/:id`、`GET /v1/hold/:id` 只认 `task:read`（只收 t3），不再复用写向 scope；旧票须重签。
- 协同板口（RP-28 P2）：`board:read`/`board:write` 只收 t3，`STATION_COLLAB_ENABLED=1` 控（off 403）；认领 `BEGIN IMMEDIATE` 条件更新。
- 双账对拍口（RP-28 P3）：`GET /v1/collab/reconcile?collab_id=`，t3 + `collab:read`（含此只读对拍），开关 off 403，当事方 ACL，只读。
- 远程桥 `STATION_BRIDGE_HTTP=1` 所需 scope：`object:read`、`object:create`、`handoff:write`、`todo:read`、`task:write`、
  `task:read`、`collab:read`、`collab:write`、`seal:write`、`board:read`、`board:write`（服务端须 `STATION_COLLAB_ENABLED=1`）；
  旧票缺任一项会被 403，须重签新票。
- 桥超时：普通读口 10s；任务口（`task`）与边界写口（`seal`/`notify`/`subtask`）单次 20s（长锁下中心写口可阻塞 10–12s）。
- 上线前核对：s1a `tasks.owner` 须为 org 形状（= token `claims.org_id`），否则 `POST /v1/seal/event` 归属闸不命中回 404。
- 桥双令牌（`STATION_BRIDGE_HTTP=1`）：`SOFAGENT_T3_TOKEN` = org 面（建单 / reroute / 读侧 / 任务口 / 边界口 / 挂起单读），
  `SOFAGENT_T3_BOT_TOKEN` = bot owner org 面（只用于 `submit` 等 `asBot:true` 动作）；两票各自签发、互不回落。
- 缺 `SOFAGENT_T3_BOT_TOKEN`（未设或空串）：`asBot` 动作不发请求，直接回 `BOT_TOKEN_MISSING`（`retryable:false`，不串用 org 票）。
- scope 按实际用途签：org 票 = 上列远程桥所需各项（含 `task:write`、`task:read`、`seal:write`、`handoff:write`、`todo:read`）；
  bot 票桥只用于 `POST /v1/handoff`，至少须 `handoff:write`（按需加 `task:write` 等，不必配 `seal:write`）；旧票缺所需 scope 一律 403，须重签。
- 人审挂起（`STATION_ASK_HOLD_ENABLED=1`）：桥经 `GET /v1/hold/:id`（scope `task:read`，只回 `hold_id` / `state`）读挂起单状态。
- 本体版本读口（RP-28 P1）：`GET /v1/ontology/meta`（t3+`object:read`）回 `{ digest, digest_alg, object_ids, updated_at }`。
- 桥 HTTP-on 每轮核本地 digest==中心；不等/不可核 fail-closed：stage `ontology_mismatch`、日志 `ONTOLOGY_DIGEST_MISMATCH`、不写不推进；off 不校验。
- 审批卡通知冷却口径（`POST /v1/approval/:id/notify`，RP-27）：每 approval 60s 冷却为 Console 进程内 Map。
  RP-27 部署架构是**单中心 Console**（多个 DSH 执行节点连同一 Console），进程内冷却即全局共享；多 Console 副本（横向扩容）不属本批，如需多副本须换外部共享存储（另行立项）。
- TTL 下限与默认值：缺省为 3600 秒，最短 60 秒。
- TTL 上限：纯 `context:read`/`context:write` 放宽到 30 天（2592000 秒）；混入其它 scope 上限为 3600 秒（显式超长 TTL 拒签，不自动截断）。
  长期纯上下文票必须在签发时显式传 `--ttl-seconds 2592000`；验签同样核对 `exp - iat` 不超上限，超长票一律不认。

签发命令（CLI 子命令为 `issue-scoped`）：

```bash
node apps/bridge/src/identity.mjs issue-scoped \
  --db <console.db 路径> --source manual --userid <在册身份ID> \
  --scope context:read,context:write --ttl-seconds 2592000
```

把标准输出（单行 `t3.` 开头的字符串）保存进 0600 权限文件，供 `--token-file` 读取。`--source` 也可用 `feishu` 等真实来源，但必须与 `identity` 表登记值完全一致。

续期与吊销纪律：

- 续期：持未过期 `t3` 调 `POST <Console 基址>/v1/token/refresh`，body 可带 `scope` 收窄（扩权返回 403），TTL 缺省沿用旧票时长与上限内值。
  换发成功立即吊销旧 `jti`，旧票再用即报 `PERMISSION_DENIED`；续期新票仍需满足纯上下文或混合 scope 的 TTL 上限。
- 本人自助吊销：持本人 `t3` 调 `POST /v1/token/revoke`（body 的 `jti` 省略或等于当前票 `jti`），只能撤当前这张票。
- 管理员吊销指定票：用 `revoke-scoped` 按 `jti` 精确吊销，写入 `token_revocation` 表（幂等）：

```bash
node apps/bridge/src/identity.mjs revoke-scoped \
  --db <console.db 路径> --jti <泄露票的UUID>
```

`token_revocation` 是允许存在的扩展表：`identity.mjs` 在签发或吊销时自动建表。
底座自检已把它列入 `apps/db/table-count.mjs` 的 `ALLOWED_EXTENSION_TABLES` 白名单，运维勿手工删除该表（删表会丢失吊销记录）。

## 7. 上下文回流、人审与配额口径

### 推送与读取去向

设计口径是「人加 Agent 用自己的模型积分整理，组织只收整理后的结果」：Agent 在本机用自己的订阅积分整理 context 或 memory。
整理好后通过 `context_push` 推给组织；主仓侧推送链路 0 模型调用，不扣调用方积分。

- 写入链路：`context_push` 先经 `redactSecrets` 脱敏，再 POST 到回环收件箱（凭据取服务端 `CONTEXT_INGEST_TOKEN`）。
- 收件箱地址：取 `CONTEXT_INGEST_URL`（缺省 `http://127.0.0.1:13092/v1/context/ingest`），强制回环 `http:` 与固定路径。
  未配置 `CONTEXT_INGEST_TOKEN` 或地址不合法时回 `GATE_UNAVAILABLE`。
- 只进待审：收件成功只落 `pending_review` 待审区，绝不直接写 `verified/`；相同 `request_id` 与同内容重推幂等去重（`duplicate:true`）。
- 只读已审：`context_read` 只扫描 `verified/` 下 `verified-items-YYYYMMDD.jsonl`（回执 `scope` 为 `verified_only`）。
  它绝不读待审详情文件 `items-*.jsonl`。
  批准前读不到，被 `reject` 的批次也永远读不到。
- 返回裁剪：读取出的每条 `text` 会再次脱敏并截断到 4000 字符，游标由回执 `next_cursor` 与 `has_more` 驱动。

`context_push` 入参（`additionalProperties: false`）：

| 参数 | 必填 | 约束 |
|---|---|---|
| `kind` | 是 | 枚举 `context` 或 `memory` |
| `request_id` | 是 | 8..128 位，字符集限字母数字与 `. _ : -`（字符集内无空格） |
| `text` | 是 | 非空字符串（去空白后长度大于 0），UTF-8 字节数不超过 262144（256KB） |
| `session_id` | 否 | 字符串，服务端另限不超过 128 字符且不含控制字符；缺省记为 `mcp-context` 或 `mcp-memory` |

`context_read` 入参（均可选）：

- `limit`：整数 1..100，缺省 20。
- `cursor`：非负整数偏移量的十进制字符串（小于 100000，1..6 位数字），首次可不传。
- `q`：不超过 200 字符的字面子串过滤（非正则），只对 `verified/` 文本做包含匹配。同名 query 参数重复传会被 Console 判 400。

### 配额与人审操作

配额与限流（进程内计数，服务重启后清零重新计算）：

- 推送限流分桶键为稳定身份 `org_id + im_userid`（不按 `jti` 分桶，防 refresh 换票绕过）。
- 次数与字节双上限：默认每 60 秒最多 30 次（`CONTEXT_PUSH_MAX_PER_MIN`），24 小时累计不超过 32MB（`CONTEXT_DAILY_PUSH_BYTES`）。
  检查与预扣同步完成（并发零超卖），下游收件箱未接收时自动回滚本次预扣。
- 续期限流：同一身份 `POST /v1/token/refresh` 默认每 60 秒最多 20 次，超限回 `GATE_UNAVAILABLE`（HTTP 503，`retryable: true`）。
- 配额超限或收件箱不可用时，MCP 回执 `isError: true`，错误码 `GATE_UNAVAILABLE` 且 `retryable: true`，应退避后重试而非换 `request_id` 重灌。

人审操作（在 AirStation 服务器本机执行，AI 不代老板批准真实业务上下文）：

- 若服务器已装降权包装命令 `context-review`，可按其包装用法执行；仓内正本工具为 `apps/channel-dsh/station/context-collector/review.mjs`。
- 必须降权为接收端运行用户执行，避免写出 root 属主文件导致后续审批失败；生产推荐命令形态如下：

```bash
runuser -u <采集服务用户> -- env HOME=/nonexistent \
  node <接收端代码目录>/review.mjs --data-dir <收件箱数据目录> list --limit 20

runuser -u <采集服务用户> -- env HOME=/nonexistent \
  node <接收端代码目录>/review.mjs --data-dir <收件箱数据目录> approve \
  --batch <批次哈希> --reviewer <审批人>

runuser -u <采集服务用户> -- env HOME=/nonexistent \
  node <接收端代码目录>/review.mjs --data-dir <收件箱数据目录> reject --batch <批次哈希>
```

`approve` 先把该批详情流式写入 `verified/verified-items-YYYYMMDD.jsonl`（目录 0700、文件 0600、fsync 落盘），再置索引为 `approved`。
重复 approve 幂等；`reject` 只置 `rejected` 不写 `verified/`，且已 `approved` 的批次不可改判。
批量批准可用 `--batches h1,h2`（`--limit` 范围 1..500，默认 20）。批准后才会对 `context_read` 可见。

## 8. 配置模板映射

日常接入首选第 4 章 `setup-client.mjs` 自动写入（幂等、备份、自检齐全）。以下模板用于理解生成结果或离线环境手工核对，所有 `<...>` 占位符须替换为本机真实值。

WorkBuddy `mcpServers` 片段模板（合并进 `${HOME}/.workbuddy/mcp.json` 顶层 `mcpServers` 字段，写入后仍需在连接器管理点「信任」）：

```json
{
  "mcpServers": {
    "sofagent-team-bot": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:13094/mcp",
      "headers": {
        "Authorization": "Bearer <你的_T3_令牌>"
      },
      "timeout": 30000
    }
  }
}
```

Codex `config.toml` 片段模板（脚本默认写 `http_headers` 直传 Authorization 头）：

```toml
[mcp_servers.sofagent-team-bot]
url = "http://127.0.0.1:13094/mcp"
http_headers = { "Authorization" = "Bearer <你的_T3_令牌>" }
```

也可把 `http_headers` 一行换成 Codex 原生 `bearer_token_env_var = "SOFAGENT_MCP_TOKEN"`（二选一即可）。
改环境变量方式时，须在启动 Codex 的 shell 中预先 export `SOFAGENT_MCP_TOKEN` 为本人受限 `t3` 票，不要把 `t1` 写进环境变量。跨机时 URL 端口须与隧道映射端口一致。

## 9. 常见失败形态与排查

下表按「现象、根因、修法」给出逐条排查入口。
业务调用失败回 `result.isError=true`（`_meta.data` 带 `httpStatus` 等字段）；壳前置参数闸拒绝则直接回 `error.code = -32602`。

| 现象 | 根因 | 修法 |
|---|---|---|
| 网关 HTTP 401 `UNAUTHENTICATED` | 缺 `Authorization: Bearer` 头，或格式不是 `Bearer <token>` | 检查配置 headers，补全 `Bearer ` 前缀 |
| 网关 HTTP 403 `PERMISSION_DENIED` | 传了 `t1` 或 `t2` 或伪造前缀，网关只收 `t3.` | 改用管理员签发的受限 `t3` 票 |
| 业务回执 401 `TOKEN_EXPIRED` 或 403 `PERMISSION_DENIED` | `t3` 已过期，或 refresh 后旧 `jti` 已撤、已被吊销 | 用未过期票调 `/v1/token/refresh` 或找管理员重签；勿复用旧票 |
| 业务回执 401 `IDENTITY_NOT_MAPPED` | `identity` 表无 `(im_source, im_userid)` 或身份/组织节点已退役 | 管理员在 Console 侧核对或重新登记在册映射，不自动建号 |
| 调用某工具回 403 `PERMISSION_DENIED` | token 的 scope 不含该工具所需权限（如只有 `context:write` 却调 `context_read`） | 确认该工具所需 scope，找管理员补签窄权限组合或新票 |
| 回执 `GATE_UNAVAILABLE` 且 `retryable: true` | 推送超 30 次/分钟或 32MB/日配额、收件箱未启动或不可达、续期超 20 次/分钟 | 退避后重试；确认服务器回环收件箱 13092 端口存活且两端 `CONTEXT_INGEST_TOKEN` 一致 |
| JSON-RPC `-32602` 报参数不合规 | `kind` 非枚举、`request_id` 长度或字符不符、`text` 为空或超 256KB、`limit` 越界 | 对照第 7 章参数表逐项修正；`request_id` 用合规字符且长度 8..128 |
| JSON-RPC `-32602` 报伪造身份字段 | arguments 传了 `actor_id`、`org_id`、`actor`、`user_id`、`bot_id` 等自报身份键或原型污染键 | 删除全部身份自报键；身份只从 token 解析，业务只传业务字段 |
| `handoff` 报 `-32602` | 缺必填参数（含 `verdict` 等 schema required 项）或 `verdict` 非 `pass` | 显式传 `verdict:"pass"` 并补齐必填项与非负整数 `expected_version`；退回请本人点飞书卡 |
| 工具不存在（`-32602` 未知工具） | 调了 `sign`、`reject` 或拼错工具名 | 对照第 1 章 11 个工具名；审批签署与退回只能本人走飞书审批卡 |
| WorkBuddy 配置已写入但工具列表为空或连不上 | ① 未在连接器管理点「信任」② 本机 SSH 隧道未启动致 `127.0.0.1:13094` 拒连 | 在 WorkBuddy 界面点「信任」；运行 `ssh -N -L ...` 并用 `curl http://127.0.0.1:13094/healthz` 验证 |
| Codex 配置写入后仍用旧工具面 | 旧会话仍缓存旧配置 | 重启 Codex 或新开会话 |
| 网关返回 413 `BODY_TOO_LARGE` | MCP 单次请求体超过 1MB | 拆分工具入参；推送文本本身另受 256KB 上限约束 |
| 脚本退出码 2 提示拒绝 `--token` | 用了 `--token` 或 `--token=` 明文旗标 | 改 `--token-file <路径>` 或先 export 环境变量再用 `--token-env <变量名>` |
| 脚本退出码 1 且 `configWritten: true` | 配置已写入，但写后自检连不上网关或 token 无效 | 先查隧道与网关进程，再核对 token 是否过期；确认后用 `--no-verify` 或重跑脚本（幂等） |
| stdio 握手 `-32603` `API_BASE_NOT_LOOPBACK` | `SOFAGENT_API_BASE` 指向非回环地址、带了 userinfo 或协议非 http/https | 改为 `http://127.0.0.1:<console端口>`；远程访问一律走隧道后指向本机回环 |
