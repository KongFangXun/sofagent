# 多实例接入与灰度手册（HTTP-on 桥）

本手册说明单台桥实例从离线基线到 HTTP-on 的前置自检、令牌重签、灰度步骤、回滚与第二实例接入；命令与自检键名与 `apps/channel-dsh/station/http-on-preflight.mjs` 一致。

## 1. 开 on 前置

开 `STATION_BRIDGE_HTTP=1` 之前，先跑只读预检脚本（不写文件、不发写请求、不真正开 on）：

```bash
node apps/channel-dsh/station/http-on-preflight.mjs
```

退出码 0 且十项全过才允许进入灰度；退出码 3 表示存在未过项，按 `checks` 逐项排查。预检十项键名：

- `env_file`、`t3_token`、`t3_bot_token`、`token_scopes`、`station_bridge_http`
- `env_keys`、`center_healthz`、`center_ontology_meta`、`local_ontology_meta`、`ontology_digest_match`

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

1. 预检十项全过（退出码 0）。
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
