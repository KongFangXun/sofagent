# 多实例接入与灰度手册（HTTP-on 桥）

本手册说明单台桥实例从离线基线到 HTTP-on 的前置自检、令牌重签、灰度步骤、回滚与第二实例接入；命令与自检键名与 `apps/channel-dsh/station/http-on-preflight.mjs` 一致。

## 1. 开 on 前置

开 `STATION_BRIDGE_HTTP=1` 之前，先跑只读预检脚本（不写文件、不发写请求、不真正开 on）：

```bash
node apps/channel-dsh/station/http-on-preflight.mjs
```

退出码 0 且十三项全过才允许进入灰度；退出码 3 表示存在未过项，按 `checks` 逐项排查。预检十三项键名：

- `env_file`、`t3_token`、`t3_bot_token`、`token_scopes`、`station_bridge_http`
- `env_keys`、`center_healthz`、`center_ontology_meta`、`local_ontology_meta`、`ontology_digest_match`
- `instance_partition`、`s1a_homes`、`domain_isolation`（RP-30 多实例扩项，口径见第 7–12 节）

前置条件：

- 中心 Console 存活：`GET /healthz` 免鉴权回 `{ "ok": true }`；`GET /v1/ontology/meta` 可读 digest 与 `digest_alg`。
- 本地 ontology 文件与中心同 digest（`ontology_digest_match` 项为「一致」）。
- 协同/板口可用前提：服务端 `STATION_COLLAB_ENABLED=1`；未开则协同类接口 403。
- `env_keys` 项别名口径：`SOFAGENT_API_BASE` 必填；工作目录 `S1A_HOME` | `SOFAGENT_S1A_HOME` 二选一；
  seal 二进制 `SOFAGENT_SEAL_BIN` | `SEAL_BIN` 二选一；`FEISHU_*` 前缀键至少一项；
  env 文件路径由 `SOFAGENT_ENV_FILE` 指定，缺省 `/etc/sofagent/env`。
- 开 `STATION_BRIDGE_HTTP=1` 属 L1 人工签核；预检只读数 `station_bridge_http` 当前值，不参与全过判定，也不代为开启。

## 2. 重签令牌

桥双令牌各自签发、互不回落：`SOFAGENT_T3_TOKEN` 为 org 面，`SOFAGENT_T3_BOT_TOKEN` 为 bot owner org 面。

org 票所需 scope 共 9 项：

- `object:create`、`handoff:write`、`task:write`、`seal:write`、`task:read`
- `collab:read`、`collab:write`、`board:read`、`board:write`

其中 `board:read`、`board:write` 属 RP-28 P2 引入的最终口径；旧票缺 scope 会在调用对应接口时 403，须重签。

- 令牌写入 0600 权限的 env 文件（缺省 `/etc/sofagent/env`，可用 `SOFAGENT_ENV_FILE` 覆盖），不打印、不贴群聊、不进仓库。
- 重签后重跑预检，`t3_token`、`t3_bot_token`、`token_scopes` 三项须全过。
- 反例：把 bot 票填进 org 票位置，或两票互相回落；中心按票面鉴权仍会 403，预检不会替业务动作兜底。

## 3. 灰度步骤

1. 预检十三项全过（退出码 0）。
2. 单实例开 on：人工签核后置 `STATION_BRIDGE_HTTP=1`，观察首个工单的交接、任务落账与回执。
3. 单实例稳定后，再按同一步骤开第二实例；两实例连同一中心 Console、同一 ontology digest。

失败形态：中心 `/healthz` 非 200、meta 口 401/403、本地与中心 digest 不一致，预检均判未过；此时不要开 on。

## 4. 回滚

灰度异常时回退到 off 基线：关闭 `STATION_BRIDGE_HTTP`（回 off），不删库、不删数据；回滚后重跑预检，确认本地 ontology 与中心仍一致。

## 5. 第二实例接入

第二实例与第一实例的区别只在配置，不在流程：

- 连同一中心 Console（同一 `SOFAGENT_API_BASE`）、同一 ontology digest。
- 独立令牌（org 票、bot 票各自一套）、独立工作目录（`S1A_HOME` 等）。
- 两实例域名、令牌互不复用；不共享 env 文件里的凭据键值。

模板（env 文件片段，占位符由部署方替换，令牌值不写入仓库）：

```text
SOFAGENT_API_BASE=http://127.0.0.1:8787
SOFAGENT_T3_TOKEN=<org 面 t3 票>
SOFAGENT_T3_BOT_TOKEN=<bot 面 t3 票>
S1A_HOME=<实例独立工作目录>
SOFAGENT_SEAL_BIN=<seal 链二进制路径>
FEISHU_APP_ID=<飞书应用 ID>
```

## 6. t3 自动续期（桥 HTTP-on，RP28-P4）

- 触发：仅 `STATION_BRIDGE_HTTP=1` 且票剩余 < 300s 时，用当前票 `POST /v1/token/refresh` 换新票；scope 不扩、TTL ≤ 3600s、旧 jti 即撤。
- 双票独立：`SOFAGENT_T3_TOKEN` / `SOFAGENT_T3_BOT_TOKEN` 各自刷新，互不回落。
- 持久化与并发：文件锁单飞 + 同目录原子写回 env 文件（缺省 `/etc/sofagent/env`，可用 `SOFAGENT_ENV_FILE` 覆盖），0600，不打印票值。
- 模式与信号：provider 携带 `mode`（`file`/`snapshot`）与降级原因码 `degradedReason`。
- 降级观测：`snapshot` 或原因码非空时，桥侧去重上报一次 stderr（仅模式/原因码，不含票值/路径）；file 模式与 off 不打日志。
- 快照回落：文件不存在（ENOENT）回落 env 快照票，不刷新、不落盘；不可读（权限/IO/瞬态竞态，非 ENOENT）fail-closed 报错。
- 续期/校验码：`TOKEN_INVALID`、`T3_REFRESH_INVALID`、`T3_REFRESH_SCOPE_WIDENED`、`T3_REFRESH_EXPIRED`、`T3_REFRESH_TTL_EXCEEDED`。
- 落盘/锁码：`T3_REFRESH_BUSY`、`T3_REFRESH_PERSIST_FAILED`、`ENV_FILE_UNREADABLE`。
- 通用 client 码：`INVALID_ARG`、`T3_TOKEN_MISSING`、`BOT_TOKEN_MISSING`、`API_BASE_MISSING`、`CONSOLE_HTTP_REDIRECT`。
- 网络/基址码：`CONSOLE_HTTP_UNAVAILABLE`、`HTTP_<status>`、`API_BASE_NOT_LOOPBACK`，或服务端码（如 `PERMISSION_DENIED`）。
- 部署注意：envFile 应为常规 0600 文件，不宜挂 symlink（写回以 rename 替换链接本身、不写目标）；脱敏只掩精确票值与 `t3.*` 三段，URL 编码/base64/单段残留不在覆盖范围。
- off 不触发：零刷新、零票文件读写。
- 轮询预刷（RP28-P6）：daemon 每轮轮询（及 `--once`）在同步前对 org、bot 两票各做一次临期检查（`warmupT3Tokens`）；bot 票无需 asBot 流量也会在剩余 <300s 时被预刷。
- 预刷失败：每轮每票至多 1 行日志 `t3 预刷失败 kind=… code=…`（不含票值/路径/message）；轮询不中断、业务请求仍 fail-closed；off 零调用。

## 7. 实例标识与状态隔离（RP-30）

- 桥实例由 `STATION_BRIDGE_INSTANCE` 标识；合法字符集 / 长度正则单一真源在
  `apps/bridge/src/instance-id.mjs` 的 `INSTANCE_ID_RE`（1–64 字符，`A-Z a-z 0-9 . _ -`），非法值 fail-closed，不拼路径。
- 缺省空 = 遗留单实例模式：游标沿用共享缺省路径，行为与改前逐字一致；分区模式下
  两实例各有独立游标路径（`/var/lib/sofagent/station-bridge/state.<instanceId>.json`），不共享在办游标。
- 状态隔离：实例 ↔ 域一一对应（U-1）；非本域工单由桥侧跳过（`DOMAIN_NOT_MINE`，见第 11 节），不接走、不落账、不发卡。
- `DOMAIN_NOT_MINE` 跳过语义只在分区模式（`STATION_BRIDGE_INSTANCE` 非空）生效；遗留模式不过滤。
- 预检 `instance_partition`：未设/空 → 遗留 ok；已设则实例标识须合法且 `STATION_BRIDGE_DOMAIN` 非空，任一不满足判未过（detail 点名哪一项，不回显值）。

## 8. 多 home 配置（RP-30）

- `SOFAGENT_S1A_HOMES` 为 JSON 串，形状 `{"<domain_id>": "<绝对路径>", ...}`，域 → s1a home 目录；
  空映射（`{}` / 空 Map / `"{}"`）视为未配置，继续回落缺省 home。
- 非法配置 fail-closed：坏 JSON / 非对象 / 数组 / 空值 / 非字符串 / 控制字符 / NUL / 非绝对路径 / 重复域键
  一律抛错，不静默回落缺省 home（解析与校验见 `apps/console/src/s1a-homes.mjs` 的 `parseS1aHomes`）。
- 回落链（未命中映射时按序取首个非空者）：cfg `s1aHome` → env `SOFAGENT_S1A_HOME` → env `S1A_HOME`
  → 缺省 `/var/lib/sofagent/s1a`（`DEFAULT_S1A_HOME`）。
- 路径归一：`path.posix.normalize` + 去尾斜杠（根 `/` 保留）；候选 home 由 `candidateHomes` 按域排序去重后追加缺省 home，去重归一值。
- 预检 `s1a_homes`：未设/空/空映射 → 遗留单 home ok；已设则解析非法判未过（detail 记解析非法与错误类别，不含原值）；
  解析成功后逐项 `fs.statSync(home).isDirectory()`，非目录或不可读判未过（detail 点名域）。
- 预检 `domain_isolation`：`STATION_BRIDGE_DOMAIN` 未设 → 单域遗留 ok；已配多 home 须含本域，否则判未过「本域无专属 home 映射」；未配多 home 按遗留 ok。

## 9. 按域接入（RP-30）

- identity 主键为 `(domain_id, im_source, im_userid)`（迁移 0010 重建；`apps/db/migrations/0010_identity_pk_domain.sql`）。
  新库先跑迁移：`node apps/db/migrate.mjs --db <库>`。
- 签发带域令牌（scoped 令牌同用 `issue-scoped … [--scope <comma>] [--domain <domain_id>]`）；命令：

```bash
node apps/bridge/src/identity.mjs issue --db <库> \
  --source <feishu|wecom|dingtalk|manual> --userid <id> \
  --domain <domain_id>
```
- 跨域同账号例外（OD-04 已知限制）：多域同账号的飞书回调事件不带域，解析到多条同账号身份时 fail-closed 置空，不挑第一条；本批不做回调域透传。
- submit `to.orgs` 域内校验：提交去向的 org 必须在本域且在册；他域或不存在同形 `DOWNSTREAM_NOT_FOUND`，不泄露 org 在别域存在。
- 任务落库按工单归属域解析到对应 home（见第 8 节）；跨域读/写他域任务同形 404 `NOT_FOUND`，不凭 403/404 差异探测存在性。

## 10. 幂等键口径（RP-30 P2）

- 桥侧任务写口幂等键：分区模式 `dsh:<instance>:<domain>:<ticketId>`；遗留模式（instanceId 空串）逐字保持 `dsh:<ticketId>`。
- 封链 `request_id`：`seal:<idemKey>:<subject>:<sha256(detail 前 16 位)>`；同逻辑事件同键，重放不二次落链。
- 通知 `request_id`：`notify:<approvalId>:<chatId|self>`（省略群聊按本人 `self`）。
- 中心侧持久幂等表 `edge_idem`，主键 `(scope, request_id)`；scope 闭集：`seal_event` / `approval_notify`。
- 占位在飞有效期 120s（`IDEM_IN_FLIGHT_TTL_MS`），过期回收后按首调执行一次；指纹（subject/verdict/taskId/detail 或 审批单/接收人/调用方）不一致
  → 409 `STATE_CONFLICT`，`retryable:false`；在飞占位未过期 → 409 `STATE_CONFLICT`，`retryable:true`；
  重放回首次结果并带 `replayed:true`。
- 无 `request_id` 不查表、不写表，不承诺幂等；首调失败（异常或既有 `!ok`）删除占位，可重试。

## 11. 跨域拒因排查表（症状 → code → 去处）

| code | 含义 | 排查去处 |
|---|---|---|
| `DOMAIN_NOT_MINE` | 桥分区跳过：工单归属域非本实例域 | 核对工单域标记与 `STATION_BRIDGE_INSTANCE`/`STATION_BRIDGE_DOMAIN` 对应实例（第 7 节） |
| `IDENTITY_NOT_MAPPED` | 跨域 / 未登记 / 同账号歧义，身份解析不到本域行 | 查 identity 表本域行；多域同账号歧义按 OD-04 fail-closed（第 9 节） |
| `DOMAIN_MISMATCH` | 令牌域集合不含对象域（含通知/板口跨域） | 核对令牌 claims 域与对象域；跨域令牌不可用 |
| `DOWNSTREAM_NOT_FOUND` | `to.orgs` 不在本域或不在合法去向 | 查目标 org 是否本域在册；他 org 不泄露存在性（第 9 节） |
| `NOT_FOUND` | 任务不在候选 home 或非本人；跨域读写同形 404 | 按域核对 home 映射与任务 owner（第 8 节） |
| `ANCHOR_NOT_FOUND` | 审批 / 锚 / 收件人缺失（含无 feishu 映射） | 查 approval 行、会话锚 task_link、feishu identity 映射 |

## 12. 回滚步骤（RP-30）

1. 关多 home：移除 `SOFAGENT_S1A_HOMES`，回落单 home（cfg `s1aHome` → `SOFAGENT_S1A_HOME` → `S1A_HOME` → 缺省位）。
2. 回滚 identity PK：执行 `apps/db/migrations/0010_identity_pk_domain.rollback.sql`（整表重建回旧 PK `(im_source, im_userid)`）；
  前提：无跨域同 `(im_source, im_userid)` 重复行，否则撞旧 PK 整事务回滚。
3. 回滚实例分区：清空 `STATION_BRIDGE_INSTANCE`（与 `STATION_BRIDGE_DOMAIN`），回到遗留单实例游标口径。
- 回滚后重跑预检，确认十三项口径与本体 digest 一致；不删库、不删既有数据。
