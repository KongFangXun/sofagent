# 个人上下文采集器（context-collector）

定位：本目录是个人 WorkBuddy 会话与项目 memory 的本地旁路采集包，归属 channel-dsh 宿主旁路适配族。
不改宿主文件、不碰判据定义、不进本体硬门禁；Mac 端不再常驻全量扫，只在用户显式把会话交给 Bot 时推送。

## 1. 家族位与隐私权限边界

- 六仓家族位：主仓 apps/channel-dsh/station 下的采集子包；消费方是 Team Bot 暂存接收口，与 MCP server 并列协同。
- 读取白名单：只读 realpath 落在 allowedRoots 内的文件；sessionRoots/memoryRoots 默认空，不默认扫家目录；批次只带路径哈希。
- PreCompact fail-closed：allowedRoots 缺失或会话文件不在 allowedRoots 内时，绝不生成 `.part`、不复制文件。
- 权限模型：stagingDir 及 `inbox/outbox/outbox-sent/done/cursors` 一律 `0700`；事件、`.part`、游标、批次与回执一律 `0600`。
- 防软链写入：stagingDir 或子目录是软链接即拒写；事件追加与文件写入用 `O_NOFOLLOW`，不跟随预置软链写入。
- Hook 纪律：只做本地追加与 PreCompact 尾部快照，零网络、零模型调用，异常只写一行 stderr 并 exit 0。

## 2. 文件与接口契约

| 文件 | 角色 | 说明 |
|---|---|---|
| `lib.mjs` | 纯函数核心 | 配置校验、白名单、消息抽取、脱敏、权限辅助等 |
| `hook.mjs` | Hook 入口 | 从 stdin 读 Hook JSON，写本地通知队列 |
| `daemon.mjs` | 采集 CLI | `--once` 补推；`push` 子命令显式推送（dry-run 预览）；已去 `--watch` 轮询 |
| `receiver.mjs` | 服务端收件箱 | 仅绑 127.0.0.1，Bearer 鉴权与 consent 四要件校验、二次脱敏 |
| `dropbox.mjs` | 通用投递箱 | 无 Hook 的 Agent 投递导出文本，成功后归档 `done/` |
| `review.mjs` | 本机人审工具 | list/approve/reject 批次；仅 approve 写 `verified/` 候选区 |
| `StationContextCollector.plist` | launchd 模板 | Mac 端手工安装；无 `KeepAlive`，启动跑一次 `push` |

- 批次 envelope 字段：batchId、source、sessionId、originPathHash、capturedAt、items、sourceEventKeys。
- 隐私标签：通过白名单的批次固定带 `privacy_scope: 'project'`。
- items 元素含 `role`、`kind`、`text`、`rawBytes`、`fingerprint`，可选 `toolName`。
- 脱敏范围：私钥、token、键值、转义与嵌套 JSON 键值、Cookie/Authorization 及内网路径。
- 幂等防重：游标按 `{ inode, offset, size }` 记录；inode 变化或文件缩小视为原地重写，从头重读。

## 3. 配置与上手步骤

1. 准备采集配置 JSON（路径均为白名单绝对路径，示例值按本机实际替换）：

```json
{
  "allowedRoots": ["/tmp/ctx-allowed/sessions", "/tmp/ctx-allowed/memory"],
  "sessionRoots": ["/tmp/ctx-allowed/sessions"],
  "memoryRoots": ["/tmp/ctx-allowed/memory"],
  "stagingDir": "/tmp/ctx-staging",
  "cursorPath": "/tmp/ctx-staging/cursors/collector-cursor.json",
  "maxChunkBytes": 2097152
}
```

2. 单次补推（旧 outbox 队列）：`node daemon.mjs --once --config <cfg.json>`。
3. 显式推送某会话：先 dry-run 预览条目与 digest，再凭 consentToken 真推（见第 4 节）。
4. 测试：仓根跑 `node --test apps/channel-dsh/test/collector-consent.test.mjs` 与
   `node --test apps/channel-dsh/test/context-collector.test.mjs`（临时伪造文件，不触网络/生产）。

## 4. 采集授权流程（consent 四要件）

1. 预览条目：`push --dry-run` 预览条目（字符数 + 脱敏首 80 字），末行 `DRY_RUN_DIGEST=<sha256>`。
2. 用户口头确认（显式闸）：把条目与 digest 给所有者看，未得口头确认不得进入下一步（不得跳过、不得代确认）。
3. 人签发凭证：t1 调 `POST /v1/context/consent`（体 `{sessionId, dryRunDigest}`），得 `consentToken`（15 分钟有效）；t2/t3 均 403。
4. 真推：`push --consent <consentToken>`，体顶层带 `consent_token` / `session_id` / `dry_run_digest`。
5. 校验四要件：token 有效、sessionId/digest 相等、未过期；不符 → `401 CONSENT_MISMATCH` 不落盘；越界 `session_path` → `403 OUT_OF_SCOPE`。

## 5. 推送配置与投递箱

- 可选 `push`：形如 `{ "url": "http://127.0.0.1:8787/push", "tokenEnv": "PUSH_TOKEN_ENV", "timeoutMs": 5000 }`。
- 仅允许 `http://`，非回环主机须显式列入 `push.allowHosts`。
- 批次先落 `stagingDir/outbox/` 防断网丢失；2xx 且回执 `ok:true` 才移入 `outbox-sent/`，失败保留下轮重试。
- 投递箱命令：`node dropbox.mjs --dir <目录> --push-url http://127.0.0.1:13093/v1/context/ingest --once`。
- 投递箱切片先整文脱敏再按字节预算细分；全分片 2xx 成功才归档 `done/`，部分失败留原位重推。

## 6. 服务端回环接收端与人审闭环

- 启动：`node receiver.mjs --port 13092 --data-dir <目录>`；`--host` 只准 127.0.0.1，`--token-env` 默认 `CONTEXT_INGEST_TOKEN`。
- 环境变量：`CONTEXT_INGEST_PORT`、`CONTEXT_INGEST_DATA_DIR`、`CONTEXT_INGEST_TOKEN`（≥16 字符）、`CONTEXT_SESSION_ROOTS`。
- `CONTEXT_SESSION_ROOTS` 为冒号分隔绝对路径，receiver 选项 `sessionRoots` 优先。
- 路由：`GET /healthz` 免鉴权；`/v1/context/ingest`（POST）与 `/v1/context/stats`（GET）须带有效 Bearer。
- 字段口径：`meta.role` 只取 `user/assistant/system/tool/memory/unknown`；详情行恒为 `pending_review`，不写 `verified/`。
- 人审：`review.mjs list --limit 20`；`approve --batch <hash> --reviewer boss` 才写 verified 件；`reject` 只置 `rejected`。
- `delete --id <16hex> --reviewer <name>`：追加 verified 墓碑并原位标记 `deleted:true`，不物理删行（原子 rename）。
- 铁律：下游经验检索只能消费 approve 后的 `verified/` 数据，绝不直接读取 `pending_review` 原始收件箱。

## 7. launchd 模板安装（Mac 端手工）

- `StationContextCollector.plist`：无 `KeepAlive`、`RunAtLoad=false`。
- `ProgramArguments` 恰 5 项：`[node, <collector>/code/daemon.mjs, push, --config, <collector>/config.json]`。
- 占位符安装时替换：`__NODE_BIN__`（本机 node 可执行文件绝对路径，模板不写死 `/usr/bin/node`）、
  `__COLLECTOR_DIR__`、`__CONTEXT_INGEST_TOKEN__`；复制到 `~/Library/LaunchAgents/` 后 `launchctl bootstrap`。
- 日志落在 `<collector>/logs/context-collector.push.{out,err}.log`，与本机其余三件 label 的 `logs/` 口径一致；
  `staging/` 只放采集队列状态（inbox/outbox/outbox-sent/done/cursors），不放诊断日志。
- 形态口径：该 label 仅作注册入口，`ProgramArguments` 不带 `--session` / `--consent`；kickstart 不携带会话上下文，
  真正的推送由 skill/CLI 直接调 `daemon.mjs push --session <id> --consent <token>`（见第 4 节）。
  若要 launchd 直驱会话推送，须另立设计（会话/凭证透传），不在本模板范围。
- 本模板是 Mac 端手工步骤，不进 `install.sh`（服务器脚本）；旧常驻 plist 的回收备份见发布计划。
