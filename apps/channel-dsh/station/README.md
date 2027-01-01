# Station 部署与运维手册

定位：本目录含安装、密钥、四账、护栏、OPC 门禁与退回资产；三件套 install.sh、acceptance.sh、本手册。末行固定 SUMMARY，未崩溃退出码恒 0。

## 1. 进程清单

| 组件 | 形态 | 职责与默认绑定 | 默认端口 |
|---|---|---|---|
| DSH superagent 宿主 | systemd `dsh-superagent` | 飞书机器人、票据与 worker 调度（不改上游文件） | 本机回环内部口 |
| 主仓 console | systemd `sofagent-console` | `apps/cli/main.mjs up --feishu`（端口 `CONSOLE_PORT`）；协同四路由开关 `STATION_COLLAB_ENABLED=1` | `127.0.0.1:8787` |
| 四账桥 | systemd `station-ledger-bridge` | 只读 DSH 库同步四账，写 `worker-` 会话锚 | 无监听 |
| 飞书转发 | systemd `dsh-feishu-forward` | lark wss 事件旁路 POST 到 console | 无监听 |
| EGRESS Gate | systemd `station-egress-gate` | s1a 外发安检与 seal 留痕（工作目录 `S1A_ROOT`） | `127.0.0.1:4319` |
| Langfuse | Docker 6 容器 | web、worker、ClickHouse、Postgres、Redis、MinIO | 仅 `127.0.0.1:3000` |
| 巡检守卫 | `dsh-superagent-guard.timer` | 定时健康巡检与故障拉起（脚本在 `STATION_DIR`） | 定时器触发 |

## 2. 硬件与部署顺序

| 部署形态 | CPU | 内存建议 | 说明 |
|---|---|---|---|
| 纯 CPU 标准 v1（含自托管 Langfuse） | 8 vCPU | ≥16GB | 模型推理走外部 API，本机无需显卡 |
| 纯 CPU 低配单机（8GB） | 4 vCPU | 8GB | 启用 Langfuse `mem_limit` 与 50m×3 日志滚动，Swap ≥2GB |
| 本地模型 / GPU 可选扩展 | 16 vCPU | ≥32GB + GPU 显存 ≥16GB | 本地跑判决/向量/小模型时需要，v1 默认 `local_gpu: null` |

全新部署先 --dry-run 再正式跑 install.sh；升级调 bash acceptance.sh 比对 SUMMARY。Ubuntu、Node ≥22、Docker、python3，拒覆盖 symlink。
1. `START_SERVICES=0` 只装文件并 enable guard timer；`=1` 才起业务与 Langfuse；unit `ExecStart` 对齐生产入口且查存在。
2. ENV_FILE（/etc/sofagent/env，0600）含 S1A_DECIDER_KEY、STATION_TENANT_MODE=org、TICKET_BASELINE=8；回填 LANGFUSE_DIR/.env 空位。
3. 核对密钥后 `START_SERVICES=1` 并跑验收；`compatibility.json` 配豁免，`station-backend.yml` 只写 `key_env`。

| 密钥 env 名 | 用途与存放位置 |
|---|---|
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 飞书自建应用凭据（env 文件与 DSH 配置） |
| `GLM_API_KEY` / `S1A_DECIDER_KEY` | 主模型与判决模型 API 凭据 |
| `SOFAGENT_HOST_TOKEN` / `SOFAGENT_TOKEN_SECRET` / `SEAL_HMAC_KEY` | console 令牌、签名密钥与 seal 链 HMAC |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | 遥测凭据；`LANGFUSE_MIGRATION_V4_WRITE_MODE` 保持 `dual`；转发器 `LARK_BUS_DIR` 可选，不设则心跳不读 `bus.pid` / `bus.log` |

## 3. 四账映射、身份闭集、多租户与 EGRESS Gate

| 四账对象 | 写入规则与边界 |
|---|---|
| 会话锚 `task_link` | `dsh_session_id = worker-<ticket.id>`，由桥经主仓接口写入；重试 Assignment 锚不漂移 |
| 任务账 s1a `tasks` | 只经 s1a `task-writer`（`createTask` / `transition` / `setResult`），不裸 INSERT |
| 对象/交接/审批 | 只经主仓 `createObject` / `handoff` / `sign`，带 CAS 与门控 |
| 签字与落链 | `submit` 只建未决 `approval`（`outcome=null`）等真人点卡；`sign` 后才写 `seal_link` 并入 seal 链 |

- 不代签原则：桥与脚本永不代替真人调 `sign`；历史已结束票首次同步不补 `submit`；人工停落 `cancelled`。
- 身份闭集：票据 `mandate.actor` 须在 `identity` 表且具 `signer/admin` 授权，观察者或闭集外拒办（`IDENTITY_NOT_MAPPED`）。
- 微信映射：预登记 manual + `wechat:<actor.id>` 指向授权 `org_id`；桥不写 identity；退役/跨域拒办，wecom 不与 wechat 混用或走 wechat: 回落。
- 多租户：`STATION_TENANT_MODE=org`（按 `org_id`）或 `fixed`（回落 `STATION_TENANT_ID`/`t-default`），按 owner+幂等键防重。
- EGRESS 卡片三态：洁净 `band=local` 放行；`block`/不可达 fail-closed。告警与 PR 文本放行 `local`（脱敏原文）/`strip`/`summarize`（Gate 文本）。

## 4. Langfuse 护栏、观测上报、巡检守卫与人工停

Langfuse 仅绑 127.0.0.1:3000（隧道 ssh -N -L 13000:127.0.0.1:3000 ops@<server-ip>）；桥经 langfuse-bridge.mjs 上报。
- 能力边界：桥只发 4 类控制面 span，不发模型 GENERATION、不带 prompt/input；白名单（JSON id→过期时间，TTL≤24h、禁 *、默认关，逗号格式弃用）与 egressBody 仅库层预留未接线。
- 桥 span：gate_verdict、gate_failed_blocked、submitted、alert_sent（tag station-bridge），带 ticket_id 与 session_id。
- 开关与幂等：仅 STATION_LANGFUSE_ENABLED=on 发回环 ingestion，非回环拒发、发送前清洗密钥；失败进持久 outbox，退避 30s 补发不丢。
- 会话 trace：模型 turn N trace 由 DSH 侧 dsh-langfuse 独立产生（includeGenerationInput:false，只采新 turn 不回填历史），与桥开关无关。
- 硬限与守卫：ClickHouse 1536m、web/worker 各 640m；守卫 timer 无 manually-stopped marker 且非 active 才拉起（恢复前先删 marker）。

## 5. 常见故障排查与验收参数

| 现象 | 机制根因 | 对策 |
|---|---|---|
| `NODE_MODULE_VERSION` 错 | `better-sqlite3` 按旧 Node ABI 编译 | s1a 与主仓分别 `npm rebuild better-sqlite3` |
| 飞书 wss 收不到事件 | wss 自带鉴权，Encrypt Key 仅供 HTTP 解密 | 保持 lark wss；确认双 `event_key` ready |
| 微信拒办 `IDENTITY_NOT_MAPPED` | 未登记 `wechat:` 映射或退役、跨域 | 核对 `identity` 预登记指向授权 `org_id` |
| `ssh` 脚本中途退出 / `pkill` 误杀 | 远端吞 stdin / 命令行含匹配串 | `scp` 后 `< /dev/null` 跑；停 systemd 或排除 `$$` |
| 卡片 schema 错 / `verifyDirectory` helper 报错 | 2.0 不能 patch V1 / 自定义 credential | 只用 2.0 patch 2.0；清 `.git/config` 自定义项 |
| `git fetch` GnuTLS 错或钉 IP 超时 | 不重试 / 静态 pin 失效 | `/etc/hosts` 钉稳定 IP；测 TCP 443 失效删行回退 DNS |

env：ENV_FILE、CONSOLE/S1A/DSH_DB、SEAL_CWD/CLI、VERSION_FILE、EGRESS_URL、LANGFUSE_URL/DIR 等；SKIP_LIVE_GATE_TEST=1 跳活测。
判据：A-16 写唯一探针轮询读回（≤20s）且桥进程 `STATION_LANGFUSE_ENABLED=on` 才真实通过，缺 key 或未开桥上报判 FAIL；其余判据不变，FAIL 也出 SUMMARY 退出 0。

## 6. OPC 本体、硬门禁 v2 与退回资产工具

本体在 `station/ontology-opc/`；类型不采信 ticket 的 `object_type`，仅认标题前缀或受信 `STATION_OBJECT_TYPE`（四类型内），默认 `dev-task`。
八码闭集：TESTS_FAIL/REVIEW_FAIL/DOC_DRIFT/SCOPE_OUT/WIRING_UNREG/ONTO_CONFLICT/NEED_PROOF/SIGNER_REJECTED（卡片兜底）。
| 对象类型 | 标题前缀 | 硬门禁（`STATION_HARD_GATE=off` 回退旧送审） |
|---|---|---|
| dev-task / tech-dev | 默认 `dev-task` | L0 必跑 + `moduleTests` 映射测试，未映射或改配置依赖回落全量；`.txt/.csv/.svg` 不算纯文档，图片须魔数匹配 |
| release-batch | `[发版]`/`[Release]` | 不免检：`release_full` 跑全量加全仓自包含扫描；缺真实测试命令 fail-closed |
| rule-change | `[判据]`/`[规则]` | 只认受信 `ontologyDir`/受管 `dir` 跑 `check-ontology` 加 L0（忽略 ticket 目录欺骗），红或缺目标 fail-closed |

- 纯文档（仅 `.md` 与魔数匹配图片）跑 `docs_static_l0`（summary 写 `未跑代码测试`）。L0 含自包含/密钥（含 PGP）/冲突标记/根 README 状态词/版本防自改。
- `gateTouched` 标记改动门禁或被执行测试文件并提示重点审；测后工作区状态行与内容哈希双对比不一致（含预脏文件改写）即使 rc=0 也 fail。
- 子进程最小 env 白名单不泄宿主密钥；profile 命令限 node（`--test` 与脚本路径）、`npm test`、`git diff --check`、`python3` 脚本及 `--selftest` 等。
- 降权：`STATION_GATE_DROP_MODE`（off/auto/strict）与 `STATION_GATE_RUN_AS_USER`（默认 sofa-worker）；strict 拒跑，auto 回退最小 env。
- 硬门禁不过不送审、不代签：可 retry 票最多重派 2 次，不可 retry 转 `blocked`；缓存按报告指纹加 `gateCheckedHeadSha` 绑定 HEAD，HEAD 变必重判；游标损坏备份重建。
- 退回资产 reject-assets.mjs（不打印 token、不代退回）：stats 只读、label 只写小库、propose 默认零写、reject 以 signer 调回环接口。

## 7. 六仓 PR 闭环与异常告警（本目录怎么用）

- 六仓与分支：六仓全名集合 `SOFA_REPOS`；binding 或标题标签定仓（冲突拒）；分支恒 `bot/<name>`（末段为执行名）。
- prepare 与守卫：workspace-git.mjs 建裸镜像与 worktree，本地 config 闭集白名单，git 子进程禁 fsmonitor/hooks；gh-guard 按解码段校验与输出。
- 档位 1 纪律：bot 只推 `bot/<name>` 提 PR 由老板审合；`allowAutoMerge` 恒 `false`，不自动合并/建仓/打 tag；`STATION_PR_MODE` 默认 `off`。
- 窗口与推送闸：门禁扫提交对象树不扫工作区、索引隐藏位拒过；push 钉死已扫描 headSha，扫密钥（含 PGP）与 commit message 未过零 push。
- 告警：`STATION_ALERT_ENABLED` 非 `off` 且 `STATION_ALERT_CHAT_ID`（`oc_` 前缀）才发；脱敏过 EGRESS，`block`/不可达不发，30 分钟冷却、10 分钟限 8 条。
- 扩展手册：DSH 与门控见 `../../../handbook/air-station-dsh-config.md`，MCP 接入见 `../../../handbook/mcp-client-onboarding.md`。
