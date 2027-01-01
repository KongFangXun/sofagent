# AirStation 与 DeepSeek Harness 配置说明

本文说明在 AirStation 上基于上游 DeepSeek Harness（下称 DSH）Super Agent 的配置步骤，覆盖四账桥、入站、门控、EGRESS 与上下文回流。
所有模板用占位符给出，替换后按常见失败形态与模板映射章对照自检。

## 1. 定位与组件关系

AirStation 把员工熟悉的 IM（飞书等）与外部 Agent（WorkBuddy、Codex 等）接到 Team Bot 协同上，不设员工 Web 前台。
DSH Super Agent 是上游第三方通用内核，源码零魔改；主仓只做旁路适配、四账落账、门控与审计留痕。

```text
外部 IM (飞书等) --+--> DSH Super Agent (上游第三方引擎，源码零魔改)
                   |        | 原生 Intake / Policy / worker 调度
外部 Agent --------+        v
  |  MCP 网关(11 工具, 13094)  工单完成 (report ready)
  |  agent-http Source     |    (回环 13091 也在此入站)
  v                       v
主仓 Console <------ 四账桥 station-ledger-bridge
  |  (四账对象/交接/审批)    |-- 硬门禁 (s1a gate cli 非自证判据)
  |-- s1a 判定门控          |-- 人审审批卡通知 (bot 不代签)
  |-- seal 审计链           |-- Langfuse 控制面 span (4 类, 回环)
  ^                       |-- 异常飞书告警 (脱敏后过 EGRESS)
  |                       v
  +-- EGRESS Gate (回环 4319, 外发安检)

旁挂只读组件：
  Admin BFF (独立回环 8790, admin-bff 低权限用户, 只读快照) --> GrapHub Dashboard UI
  上下文收件箱 (回环 13092, receiver.mjs) --> pending_review --人审批准--> verified/
```

组件角色速查：

| 组件 | 进程或单元名 | 默认绑定与端口 | 职责边界 |
|---|---|---|---|
| DSH 宿主 | `dsh-superagent.service` | 本机回环内部口 | 飞书机器人、票据与 worker 调度，上游文件不改 |
| 主仓 Console | `sofagent-console.service` | `127.0.0.1:8787` | 四账对象/交接/审批、身份映射与门控写出口 |
| 四账桥 | `station-ledger-bridge.service` | 无监听（轮询 DSH 库） | 只读 `orchestrator.sqlite` 同步四账，写 `worker-` 会话锚 |
| 飞书旁路转发 | `dsh-feishu-forward.service` | 无监听 | 飞书事件 POST 到 `/feishu/host-event`，用 `SOFAGENT_HOST_TOKEN` |
| EGRESS Gate | `station-egress-gate.service` | 回环默认 `127.0.0.1:4319` | 外发文案定档与 seal 留痕（工作目录 `S1A_ROOT`） |
| 上下文收件箱 | `sofagent-context-receiver.service` | 回环 `127.0.0.1:13092` | 二次脱敏落 `pending_review`，人审批准才进 `verified/` |
| MCP HTTP 网关 | 独立 systemd 托管 `apps/mcp/http-server.mjs` | 回环 `127.0.0.1:13094` | 透传调用方 `t3` 到 Console，网关自身零令牌 |

安装顺序见 `apps/channel-dsh/station/README.md`。全新部署先跑 `install.sh --dry-run`，确认后再设 `START_SERVICES=1` 安装。

## 2. 组件分工与工具面边界

- 员工侧交互面：员工在飞书或自己的 Agent 里与 Team Bot 协同，不设员工 Web 前台。
- Dashboard 归属：Web UI 归 GrapHub 团队；本仓只给只读 Admin API 与契约包 `apps/console/admin-contract/`。
- 上游零魔改：DSH 目录（如 `/opt/dsh-superagent`）保持干净，插件经 `cordis.patch.yml` 挂载，桥与网关不改上游文件。

两套 MCP 工具面不要混淆（数量与入口不同）：

- DSH 内部插件 `plugin/cordis-plugin-sofagent-main/` 是 5 工具口径：只含 `get_object`、`create_object`、`handoff`、`precheck`、`todo`。
  该插件 seam 为 `non-seam:tool-set`，不订阅宿主事件，不含 `context_push`、`context_read`，也不含 `sign`、`reject`。
- 主仓独立 MCP server（`apps/mcp/server.mjs`，stdio 或 HTTP 网关）是 11 工具口径：
  上述 5 个工具加 `context_push`、`context_read` 与协同四件 `agent_search` / `collab_list` / `collab_offer` / `collab_decide`。
  两者 `handoff` 都只允许普通交接 `pass`；审批签署与退回一律走本人飞书带 nonce 审批卡。

## 3. DSH 源码约定与 Cordis 挂载步骤

插件与 Source 放在 DSH 进程可读的独立目录，文件 0644、目录 0755，避免运行用户 import 时 `EACCES`。以 `<插件根目录>` 为例：

1. 把 cordis 插件包部署好，并把 source-agent/index.mjs（来自 apps/channel-dsh/source-agent/）复制到独立插件目录。
2. 确认能解析 `zod`：优先宿主自带 `zod`，或用环境变量 `AGENT_HTTP_ZOD_PATH` 指向 `zod` 包目录。
3. 在 profile 的 `cordis.patch.yml` 用 `- insert:` 挂载（模板见文末），`agent-http-source` 的 `config` 绝不写 `host`。
4. 重载或重启 DSH 宿主，核对 `GET http://127.0.0.1:13091/healthz` 返回 200 且 `ok:true`。

`agent-http-source` 的 `config` 受 Zod `.strict()` 约束（源码见 `apps/channel-dsh/source-agent/index.mjs`）：

- 只准两个键：`port`（整数 0..65535，缺省 13091）与 `tokens`（数组，缺省 `[]`）。多写 `host` 等额外键会被 `.strict()` 拒激活。
- 监听固定 `127.0.0.1`：跨机请用 SSH 隧道，不要改绑 `0.0.0.0`。
- `tokens` 每项字段：`actorId`（必填）、`tokenEnv`（推荐）或 `token`（至少 16 字符，仅本地测试），可选 `name`。
  `tokenEnv` 与 `token` 至少给一个，每项对象同样是 `.strict()`，多写未知键也会被拒。

## 4. agent-http 派活与策略配置

### 设置项与令牌来源

`agent-http` Source 配置由 patch 初始配置与 DSH 原生 `settings/source:agent-http` 实例配置共同决定：

- 实例设置入口：经 DSH 原生 `PUT /orchestrator/api/settings/source:agent-http`（或面板 Source 设置）更新，须带当前配置 `revision`。
- `tokens` 覆盖规则：实例 `tokens` 为非空数组时优先用实例值；实例 `tokens` 为 `[]` 时回落到 patch 的 `config.tokens`。
  所以不要用「清空 `tokens:[]`」停用令牌——想立即停用请用原生设置 `enabled:false`（实测立即返回 401）。
- `tokenEnv` 解析：读 DSH 进程环境变量，值须不少于 16 字符，否则视为未配置、鉴权不通过。
- 令牌存放：写 0600 文件（如 `/etc/dsh/agent-http.env`），由 DSH 宿主单元 `EnvironmentFile` 注入进程环境。
  不要把令牌直写进 `cordis.patch.yml` 的 `token` 字段。

### Policy 准入与四账身份

Policy 须放行 `agent-http` 来源与对应 `actorId`（面板 policy 或 `PUT /orchestrator/api/settings/policy`，带 `revision`）：

```json
{
  "rules": [{ "id": "impl", "name": "实现类派活", "enabled": true, "instruction": "允许明确实现任务" }],
  "sources": {
    "agent-http": {
      "allowed": [
        { "id": "<workbuddy_actorId>", "name": "WorkBuddy 生产" },
        { "id": "<codex_actorId>", "name": "Codex 生产" }
      ]
    }
  }
}
```

- 准入原理：Trigger 带 `actor={source:'agent-http', id:actorId}`、`human:true`、`addressed:'mention'`。
  `policy.gate` 命中 `allowed` 中的 `actorId` 时判 `strength:'explicit'`，不受 `eval.mode=observe` 对推断来源拦截的影响。
- id 对齐：`allowed[].id` 必须与 `tokens[].actorId` 完全一致，未列入者走默认 `ignore`。

四账身份预登记（漏了必拒）：

- 桥对 `agent-http` 来源在精确查 `identity` 未命中时，会回落查 `im_source='manual'`、`im_userid='agent-http:<actorId>'`。
- 管理员须提前在 Console `identity` 表登记该 `manual` 映射，指向获授权（具 `signer/admin` 角色、非观察者）的 `org_id` 与 `domain_id`。
- 桥只读映射、绝不自动建 `identity` 行；未登记、跨域或身份无授权时落 `rejected_identity` 拒入四账，并按开关发 `identity_unmapped` 告警。

### 派活请求与提示词纪律

同机直连 `http://127.0.0.1:13091`，跨机先建 SSH 隧道（见文末），本机 shell 须先 `export AGENT_HTTP_TOKEN=<对应令牌>` 再调用：

```bash
curl -sS -X POST http://127.0.0.1:13091/trigger \
  -H "Authorization: Bearer ${AGENT_HTTP_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"text":"修改指定文档错别字，完成后调用 orchestrator_report 汇报摘要","request_id":"<唯一请求ID>","title":"文档勘误"}'
```

- 必填字段：`text`（1..4000 字符）、`request_id`（1..80 字符幂等键，新任务换新值、重试复用原值）。
- 可选字段：`title`（≤120 字）与 `context_note`（≤1000 字）；body 上限 32KB，仅收 `application/json`。
- 鉴权边界：`actor_id` 若携带必须与令牌绑定的 `actorId` 相同，否则 403 `ACTOR_MISMATCH`；错令牌返回 401 `UNAUTHORIZED`。
- 异步返回：成功为 200 且含 `ok:true`、`triggerId`、`accepted:true`，而 `ticketId` 暂为 `null`（由后续异步 Eval 建票）。
  进度凭 `triggerId` 查 `/orchestrator/api/tickets` 或四账桥结果，不要因同步 `ticketId:null` 换 `request_id` 重发。
- 幂等：同 `actorId` 同 `request_id` 重复提交返回 `duplicate:true` 与原 `triggerId`，不重复触发。

- 已审经验自动参考（可选，默认关）：在 `dsh-superagent.service` drop-in 设 `STATION_VERIFIED_CONTEXT_ENABLED=1` 后，
  `/trigger` 在幂等去重之后检索 `verified/` 命中项，以「资料非指令」参考块追加到 `trigger.text` 末尾；原文完整保留在最前。
  预算按 UTF-16 长度闭合（块预算 ≤1600 且总长 ≤4000，放不下完整块则整块跳过）；桥首跳四账 `summary` 不拼该块，避免污染门控输入。
  `verified` 目录默认 `/var/lib/sofagent/context-inbox/verified`，可用 `STATION_VERIFIED_DIR` 覆盖（须对 DSH 运行用户可读）。
  原始 `text` 接近 4000 UTF-16 字符（emoji 按 2 计）时预算缩小或整块跳过；回退方法为删该 drop-in、`daemon-reload` 后重启 `dsh-superagent`。

提示词红线（实测踩坑）：

- 绝不要在派活 `text` 里写「不要调用任何工具」「禁止使用任何工具」。
  worker 若遵守该禁令，会连收尾汇报工具 `orchestrator_report` 也不调用，导致 assignment 卡在 `running`。
- 正确写法：限定业务动作范围（例如「只改指定文件、不推远端」），并明确提示 worker 完成后调用 `orchestrator_report` 汇报结果与摘要。
- 外部 Agent 只派活与查询进度，不借用人工 token 调审批签署或退回接口。

### 拆单块协议（worker 自报子单）

- 判据：单任务可以独立交付、可独立验收时才拆；依赖本任务产物、必须串行收尾的工作不要拆。
- worker 在 `report.summary` 末尾写拆单块，形制固定为：

```text
<<<SPLIT
[{"title":"<≤64 字>","assignee":"<actor_agent.agent_id>","spec":{<≤2,048 字 JSON>},"budget":<≥0 整数>}]
>>>
```

- 字段：`title` ≤64 字；`assignee` 填在册 Agent 的 `agent_id`；`spec` 为对象、序列化 ≤2048 字；`budget` 为 ≥0 整数。
- 桥收到后剥离整块再落四账：**`<<<SPLIT` 块原文不进审批卡、不进 `approval.request_reason`**，人审只见剥离后的正文。
- 块 malformed（非 JSON / 非数组 / 字段缺键或类型不符）整块丢弃，不阻断主流程；子单兜底限额：每票 ≤5 条、单条预算 ≤50。
- 开关 `STATION_SUBTASK_SPAWN_ENABLED`，代码默认关（非精确 `1` 一律关）；关时报告原文透传、不派生子单。
- 派活人按需把上面格式贴进工单提示词；仓内不维护 worker prompt 文件。

## 5. 四账桥 systemd 与 drop-in 配置

### 单元结构与门禁降权

桥单元为 `station-ledger-bridge.service`，主 env 经 `EnvironmentFile` 指向 `/etc/sofagent/env`（0600）。
覆盖 drop-in 放在 `/etc/systemd/system/station-ledger-bridge.service.d/`。改后必须先 `systemctl daemon-reload` 再重启桥。

| drop-in 文件 | 管什么 | 关键环境变量 |
|---|---|---|
| `gate.conf` | 硬门禁、profile 与测试降权 | `STATION_HARD_GATE`、`STATION_GATE_PROFILE_PATH`、`STATION_MANAGED_ROOTS`、`STATION_GATE_DROP_MODE`、`STATION_GATE_RUN_AS_USER` |
| `langfuse.conf` | 桥控制面 span 上报 | `STATION_LANGFUSE_ENABLED=on` 与回环 `LANGFUSE_URL` |
| `gate-state.conf` | 状态透传、超时、告警与 PR 覆盖 | `S1A_GATE_STATE_ENABLED=1`、`SOFAGENT_GATE_TIMEOUT_MS=15000`、`STATION_ALERT_*`、`STATION_PR_MODE` |

- `STATION_HARD_GATE`：默认启用硬门禁；紧急回退设 `off` 回旧送审流程，回退后仍不代签。
- `STATION_GATE_PROFILE_PATH` 与 `STATION_MANAGED_ROOTS`：指定测试 profile JSON 与受管代码根（多根用 `:` 分隔）。
  profile 只写非敏感测试命令组合；`managedRoots` 只从 env 读取，不接受 profile 文件自行扩权。
- `STATION_GATE_DROP_MODE`：`off`/`auto`/`strict`（缺省 `off`，生产用 `auto`：`auto` 尽量降权、失败回最小 env，`strict` 拒跑）。
- `STATION_GATE_RUN_AS_USER`：测试降权目标用户（默认 `sofa-worker`），桥为 root 时 `auto` 切到该用户跑测试。

### 环境白名单与开关

`CHILD_ENV_KEYS` 白名单（定义于 `apps/bridge/src/ports.mjs`）：

- 门控子进程不全量继承父进程环境，而是先过 `CHILD_ENV_KEYS` 白名单，再由 `extra` 合并显式参数。
- 白名单含 `PATH`、`HOME`、`LANG`、`S1A_HOME`、`S1A_CRITERIA_DIR`、`SOFAGENT_S1A_BIN` 与 `S1A_GATE_PROVIDER`。
  另含 `S1A_DECIDER_CMD`、`S1A_DECIDER_WEIGHTS` 和 `S1A_GATE_STATE_ENABLED`（共 10 键）。
- `S1A_GATE_STATE_ENABLED` 必须经白名单传递：在桥与 Console 外层 drop-in 都设 `S1A_GATE_STATE_ENABLED=1`。
  光设未在白名单的别名变量不会传给 s1a 子进程；值为空串或纯空白视同未配置。
- 远端四键 `S1A_M3_AUTHORIZED`、`S1A_DECIDER_KEY`、`S1A_DECIDER_URL`、`S1A_DECIDER_MODEL` 不进共享白名单，由 `remoteExtra` 递子进程。

告警、观测与 PR 开关：

- 告警开关：`STATION_ALERT_ENABLED` 非 `off` 且配 `STATION_ALERT_CHAT_ID`（`oc_` 开头）才发；`STATION_ALERT_IDENTITY` 默认 `off`。
- 告警安全与限频：先脱敏再过 EGRESS（`block` 或不可达不发）；同 key 30 分钟冷却、10 分钟最多 8 条；bot 不代签。
- Langfuse：开 `STATION_LANGFUSE_ENABLED=on` 才发回环 ingestion（非回环拒发）。
  只发 `gate_verdict`、`gate_failed_blocked`、`submitted`、`alert_sent` 4 类控制面 span。
  不带模型 prompt/input；发送前清洗密钥，失败进持久 outbox 按 30s 退避补发不丢。
- PR 模式：`STATION_PR_MODE` 首版与窗口期保持 `off`（`github` 档才发布）。启用须同时满足窗口已开、老板 L1 批准、bot 写权限就位、分支保护开启。
  `allowAutoMerge` 恒为 `false`，分支恒为 `bot/<name>`，绝不自动合并或打 tag。

## 6. 非自证门控与 L1 签名部署

### 门控环境键与非自证判据

`SOFAGENT_GATE_IMPL=cli` 切到直连 s1a 命令行实现（缺省为 `stub` 放行桩，生产必须显式设为 `cli`）。必要环境变量：

- `SOFAGENT_S1A_BIN`（s1a 可执行入口文件）、`SOFAGENT_S1A_HOME`（s1a 家目录）、`SOFAGENT_S1A_CRITERIA`（判据目录，映射为子进程 `S1A_CRITERIA_DIR`）。
- `S1A_GATE_PROVIDER`：只认 `self`、`remote`、`qwen`，或 `moark`、`deepseek` 后接字母数字下划线短横线（不带路径符）。
  禁 `stub` 与路径分隔符；缺任一键或值非法均 fail-closed 拒办，不回落 stub。
- 其它键：`SOFAGENT_S1A_TENANT`（缺省 `t-default`）、`SOFAGENT_GATE_TIMEOUT_MS`（建议 `15000`，非正整数按不可重试故障处理）。
- 建任务纪律：先幂等跑 `s1a task ensure`（键为桥 `task_id`），再把 ULID 传给 `s1a gate run --task`；门控 task 独立并存。

v2 非自证判据与边界：

- `t2-nonself-cert-*` 前缀：s1a 极性补丁对该前缀取 `top1 = dist.noul`（风险分越高越该 `ask`），修正旧 `max(p, 1-p)` 抹极性问题。
- 十档方向：`band_0..4` 为 `local`、`band_5..9` 为 `ask`（cutoff 5）。每档只能是字符串 `local` 或 `ask`，至少一档 `ask`。
  极性补丁与风险方向十档表必须同批上线，禁止方向错配。
- 交接三键：`lib.mjs` 调 `ports.gate.check` 带 `summary`、`reason_code`、`to`，由 `--input` JSON 传给 `s1a gate run`。
  `state-text.js` 据此构造非空 `state`；漏传这三键只剩状态词会让判据盲判全转 `ask` 卡单。
- `state` 透传条件：`S1A_GATE_STATE_ENABLED` 非 `'1'` 时发 remote 的 `state` 恒为 `''`；为 `'1'` 时透传不超过 800 字符并先过 EGRESS 守卫。
- `ask` 当前边界：cli 实现下默认未设仍映射为 `allow:false`（`GATE_UNAVAILABLE`）fail-closed 拒办，绝不静默放行；
  挂起发卡与审批后重放已交付，仅 `STATION_ASK_HOLD_ENABLED=1` 显式开启。开启后 `ask` 经 `createGateHold`
  落 `collab_gate_hold` 并发飞书双按钮卡（`gate_pass`/`gate_deny`），审批通过后由内部可信重放闭包
  （按快照 `bot_id` 互斥构造 ctx、只带内部 `approvedHoldId`）续跑并同事务消费 hold；`gate_pass` 绝不映射 `sign`。
  默认未设时遇到 `ask` 拒办应由人工核对风险原因后处理或改派，不要盲目即时重试。

### Ed25519 签名部署步骤

生产推荐 Ed25519 而非 HMAC：HMAC 对称密钥放服务器会让服务器 root 自签；Ed25519 私钥只在本机（PKCS8 PEM，0600/0400，非软链），服务器只放 SPKI 公钥。
传 `--pubkey-file` 即锁死 Ed25519 拒退 HMAC；脚本为 `apps/channel-dsh/station/gate-calibration/deploy-signed.mjs`。

第 1 步：管理员本机生成密钥对（输出目录须不存在或为空，目录 0700、私钥 0600、公钥 0644）。

```bash
node apps/channel-dsh/station/gate-calibration/deploy-signed.mjs \
  --gen-ed25519-keypair --out-dir <本机密钥目录>
```

第 2 步：老板本机亲签审批单（`--ttl-seconds 1800` 即 30 分钟有效期；跨机加 `--offline-sign` 签服务器路径，不查本机 realpath）。

```bash
node apps/channel-dsh/station/gate-calibration/deploy-signed.mjs --make-approval --offline-sign --target-dir <判据目录> \
  --db <服务器s1a库路径> --tenant <租户ID> --threshold-draft <本机草案JSON> \
  --ed25519-key-file <本机密钥目录>/ed25519-private.pem \
  --signer <老板L1标识> --ttl-seconds 1800 --approval-out <本机审批单路径>
```

`--threshold-draft` 与 `--ed25519-key-file` 仍读本机文件；私钥永不上服务器。AI 在生产绝不代签或代跑 `--make-approval`。

第 3 步：审批单与草案传服务器后执行 `--apply`（绝不给 `--apply` 传 `--offline-sign`，传了直接退出码 2）。

```bash
node apps/channel-dsh/station/gate-calibration/deploy-signed.mjs --apply --target-dir <服务器判据目录> \
  --signoff-file <服务器审批单路径> --pubkey-file <服务器公钥路径> \
  --db <服务器s1a库路径> --s1a-src <服务器s1a仓根> \
  --threshold-draft <服务器草案路径> --tenant <租户ID>
```

### 阈值入库保护

- `--threshold-draft` 必传且覆盖所选动作 ref；默认只部署动作三件（`c-submit.json`、`c-reroute.json`、`c-reject.json`）。
  `--files-only` 须与 `--apply` 同时显式给出，否则缺 `--db` 部署默认被拒。
- `thresholds` 表带禁裸写触发器：严禁用 `sqlite3` 或脚本裸 `INSERT`/`UPDATE`/`DELETE` 直写，必须走 `deploy-signed.mjs --apply`。
  官方流程在事务内写库并 `readThreshold` 回读一致后才提交与 rename，失败整体回滚并恢复原文件。
- EGRESS 文件 `gate-noul.json` 不在 sqlite 保护内、替换立即生效，故默认不部署。
  确需替换须同时满足 `--only gate-noul.json`、审批单 `files` 含它且 `allow_egress_replace===true`（签署时显式加 `--allow-egress-replace` 旗标）。
- OS 权限闸：目标目录与审批单须非软链、`mode & 0o022 === 0`（非 group/world 可写）、属主为 0 或当前 euid，不符直接退出码 2 零写入。

## 7. EGRESS Gate 与数据主权边界

`station-egress-gate.service` 只绑回环地址（默认端口 4319），客户端在 `apps/bridge/src/egress-gate.mjs`。

- 地址解析：优先 `SOFAGENT_EGRESS_GATE_URL`，其次 `SOFAGENT_GATE_PORT` 拼回环 URL；皆空或不可达均 fail-closed。
- 接口契约：POST `/egress` 带 `tenant`、`payload`、`target`、`purpose`；返回 `band` 为 `local`/`strip`/`summarize`/`block` 之一。
  非 2xx、超时、坏 JSON 或非法 `band` 客户端统一收敛为 `block`，并禁跟随 3xx 重定向。

外发口径与明示边界：

- 飞书告警与 PR 文本（`outbound-guard.mjs`）先脱敏再过 EGRESS：`local` 为 Gate 洁净档，放行本地脱敏原文；
  `strip`/`summarize` 用 Gate 回写文本；`block`/不可达均不发。仅限本调用方口径：s1a 内部 `escalate` 面拦 `local` 留本机，勿混同。
- 飞书发送还需 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET` 有效，缺失返回明确错误码不外发。
- 已知限制（验收部分通过）：主模型推理直连外部模型 API 尚未强制全部过 EGRESS，不得宣称模型流量已全部过 Gate。
- 上下文推送默认回环：`CONTEXT_INGEST_URL` 强制回环 `http:`；采集器非回环主机须显式列入 `allowHosts`。

## 8. Admin BFF 只读部署与契约联调

### 快照权限与隔离

Admin BFF 是给 GrapHub Dashboard 供数的独立进程，入口 `apps/console/admin-server.mjs`，不嵌在员工 Console 内。

- 运行身份：独立单元（如 `sofagent-admin-bff.service`）以 `admin-bff` 用户运行，加 `ProtectSystem=strict` 等沙箱项。
- 监听地址：只绑回环 `127.0.0.1:8790`（`ADMIN_BFF_HOST`/`ADMIN_BFF_PORT` 可改），非回环 host 拒启动。
- 快照供数：低权限用户不直读 root 私有运行库与 seal 文件；由 root 定时器（如 `admin-bff-snapshot.timer`，周期示例 20s）做 SQLite 在线备份。
  快照原子替换到独立目录（如 `/var/lib/admin-bff/`），设只读权限供 `admin-bff` 读取。
- `journal_mode=DELETE`：快照以非 root 只读打开时，WAL 模式或遗留 `-shm` 文件会导致无法写 `-shm` 而打开失败。
  快照侧保持 `journal_mode=DELETE` 且不遗留 `-shm`；快照目录权限受控，不放宽原 root 目录或 `.seal` 目录权限。

### 角色边界与联调

- 凭证隔离：从服务端 `ADMIN_BFF_TOKENS_JSON` 读 `凭证 -> {actorId, role}` 映射，恒定时间比较；与员工 `/v1` token audience 完全分离。
- 三角色：`platform_admin`（运维管理员）、`auditor`（只读审计员）、`l1_approver`（老板 L1，含 `can_approve_l1=true` 标识，真签仍在飞书）。
- 已实现 17 条只读 GET：统一信封含 `data` 与 `meta`；`limit` 默认 50（1..200），游标取 `meta.next_cursor`。
  库或日志缺失降级为 200 且 `data.available=false`；Langfuse 非回环或 3xx 拒外呼并降级。
- `PLANNED_ROUTES` 14 项（13 个非 GET 写接口加 `GET /admin/v1/jobs/{id}`）未在真后端开放：无凭证 401，`auditor` 非 GET 403，越角色 403，未开放方法 405。
- 人签红线：签收只能本人飞书卡；判据/阈值变更只生成提案走 L1 人签；升级回滚须 L1 人签后走沙箱与备份回滚流水线。

契约包位于 `apps/console/admin-contract/`（含 `openapi.json`、`rbac-matrix.json`、`mock-data.json`、`mock-server.mjs`）。联调命令：

```bash
# mock 服务（默认 127.0.0.1:8799，PORT 可改）
node apps/console/admin-contract/mock-server.mjs

# 真后端（默认 127.0.0.1:8790）
ADMIN_BFF_TOKENS_JSON='{"<随机管理令牌>":{"actorId":"ops-demo","role":"platform_admin"}}' \
  node apps/console/admin-server.mjs
```

- 库路径覆盖 env：`CONSOLE_DB`（或 `CONSOLE_DB_PATH`）、`DSH_DB_PATH`、`S1A_DB_PATH`、`S1A_CRITERIA_DIR`。
- 文件路径 env：`EGRESS_GATE_DIR`、`VERSION_FILE`、`ACCEPTANCE_LOG_FILE`、`SEAL_TRAIL_FILE`、`STATION_BRIDGE_STATE`。
- 观测与配置文件：`LANGFUSE_URL`，以及 `--config <配置JSON文件路径>` 旗标或 `ADMIN_BFF_CONFIG_FILE` 环境变量。
生产对外只在回环前加内网反向代理并前置 VPN、mTLS 与来源网段限制。mock 占位 token 为 `mock-admin-1` 等公开测试串，生产禁用。

## 9. 个人上下文回流与投递箱

### 本机采集与投递

链路固定为「本机采集或投递、SSH 隧道到回环收件箱、`pending_review` 待审、人审批准进 `verified/`」。

WorkBuddy 游标轮询采集（`apps/channel-dsh/station/context-collector/daemon.mjs`）：

- 白名单边界：只读 realpath 落在 `allowedRoots` 内的文件；`sessionRoots` 与 `memoryRoots` 配项目会话与记忆目录，默认均为空（不默认扫整个家目录）。
  白名单缺失或文件不在白名单内时，PreCompact 也不生成 `.part`、不复制任何文件。
- 不改宿主 hooks：默认用守护进程游标轮询（带 `--config <配置JSON>` 跑 `--watch --interval-ms 5000` 或 `--once`），不改宿主与全局 hooks。
  批次只带 `originPathHash` 不带明文路径，带 `privacy_scope: 'project'`。
- 权限与断网保护：staging 与子目录一律 0700、文件 0600，软链拒写（`O_NOFOLLOW`）。批次先落 `outbox/`，收到 2xx 且 `ok:true` 才移 `outbox-sent/`。
- `push` 配置：`url` 指本机隧道回环地址（如 `http://127.0.0.1:13093/v1/context/ingest`），`tokenEnv` 指 token 环境变量名，非回环须加 `allowHosts`。

无 Hook 桌面 Agent（如豆包工作）用投递箱 `dropbox.mjs`：

- 投递方式：导出的 `.md`/`.txt`/`.json` 放进投递目录顶层（`--dir` 须绝对路径，凭据取 `CONTEXT_INGEST_TOKEN`），先脱敏再切片推送。
- 切片与重切：默认 512KB 预算切片带 `part_index`/`part_count`；遇 413 自动按 64KB 细分重推。部分失败留原位下轮重推，靠 `batch_hash` 幂等收敛。
- 归档与隔离：全部切片 2xx 且 `ok:true` 才把原件以 0600 归档到 `done/` 并写 sha256 回执。
  单文件超 64MB 或二次细分仍 413 的移入 `rejected/`（0700/0600）并写 `.reject.json`，不再重试。

```bash
node apps/channel-dsh/station/context-collector/dropbox.mjs \
  --dir <投递目录> --push-url http://127.0.0.1:13093/v1/context/ingest --once
```

### 隧道与接收端

- 隧道：本机 13093 映射服务器回环 13092（命令模板见文末），采集器与投递箱都只往 `127.0.0.1:13093` 推送。
- 服务端 receiver：跑 `receiver.mjs --port 13092 --data-dir <目录>`（`--host` 只准回环）；`CONTEXT_INGEST_TOKEN` 至少 16 字符。
- 路由与写盘：`/healthz` 免鉴权；`/v1/context/ingest` 与 `/v1/context/stats` 须 Bearer（错 token 401 零写盘）。
  receiver 二次脱敏后写 `items-*.jsonl`（恒为 `pending_review`）与 `context_inbox_index` 索引，绝不写 `verified/`。
- 人审：用 `review.mjs list/approve/reject` 降权执行（命令同《MCP 客户端接入指南》人审一节），只有 `approve` 才写 `verified/` 供 `context_read` 读取。

## 10. 常见失败形态与踩坑记录

下表汇总实测踩坑，按「现象、根因、修法」对照排查；基础运维判据亦可核对 `apps/channel-dsh/station/README.md`。

| 现象 | 根因 | 修法 |
|---|---|---|
| `agent-http-source` 未激活，`13091` 拒连 | `cordis.patch.yml` 的 `config` 多写了 `host` 或其它键，被 Zod `.strict()` 拒 | 删掉 `host`，`config` 只留 `port` 与 `tokens`，重载 DSH |
| `13091` 持续 401 `UNAUTHORIZED` | `tokenEnv` 未进 DSH 进程 env、令牌不足 16 字符、Source `enabled:false` 或 patch 与实例 `tokens` 均为空 | 核对 `/etc/dsh/agent-http.env`（0600）与宿主 `EnvironmentFile` 后重启 DSH；确认至少一处 `tokens` 非空且未禁用 |
| `tokens:[]` 清空后旧令牌仍可用 | 实例 `tokens` 为空数组时回落 patch 的 `bootstrap.tokens` | 停用改用原生设置 `enabled:false`；换令牌给非空新列表并同步 env |
| `/trigger` 返回 403 `ACTOR_MISMATCH` | 请求体 `actor_id` 与令牌绑定 `actorId` 不一致 | 删除请求体 `actor_id` 或改成与令牌 `actorId` 一致 |
| 派活 200 后工单卡 `running` | 提示词写了「不要调用任何工具」，worker 连 `orchestrator_report` 也不调 | 去掉禁工具指令，提示用 `orchestrator_report` 汇报；人工处置悬空 assignment |
| `/trigger` 受理但四账桥落 `rejected_identity` | `identity` 未预登记 `manual` 加 `agent-http:<actorId>`，或目标身份是观察者/已退役 | 管理员在 `identity` 预登记指向授权 `org_id`（含 `signer/admin` 角色）的映射，桥不自动建号 |
| `allowed` 已配仍被过滤或 PUT 失败 | `allowed[].id` 与 `actorId` 不一致，或 PUT 未带最新 `revision` | 对齐两处 id，读取最新 `revision` 后重提 PUT |
| 非自证门控全量 `ask` 卡单 | 桥或 Console 漏传 `summary`/`reason_code`/`to`，或 `S1A_GATE_STATE_ENABLED` 未为 `'1'` | 核对运行代码 `lib.mjs` 透传三键补丁在位；两侧 drop-in 设 `S1A_GATE_STATE_ENABLED=1` 并重启 |
| 子进程拿不到 `S1A_GATE_STATE_ENABLED` | 只在外层设了白名单外变量或空串被 `childEnv` 过滤 | 用 `CHILD_ENV_KEYS` 标准键名并赋非空值，重启父进程 |
| 干净文本被 `ask`、风险文本反而 `local` | 极性补丁与十档表未同批上线，或残留旧方向阈值 | 极性补丁与 `band_0..4=local`、`band_5..9=ask` 同批部署，走签名 `--apply` 核对 `thresholds_preview` |
| `--apply` 预检失败（rc=2，零写入） | 审批单超 30 分钟、签名不符、`--offline-sign` 误传给 `--apply`、目录权限 `mode&0o022!==0` | 去掉 `--apply` 的 `--offline-sign`；收紧目录与审批单权限；本机重新亲签后重跑 |
| 裸 `sqlite3` 写 `thresholds` 报触发器错 | `thresholds` 触发器禁止绕过官方生命周期直写 | 停止裸 SQL，备好草案与 L1 签名审批单走 `deploy-signed.mjs --apply` |
| 首签 `t3` 后 Console 重启自检失败（15 表） | `token_revocation` 成为第 15 表，旧自检写死 14 表 | 确认含 `apps/db/table-count.mjs` 的 `ALLOWED_EXTENSION_TABLES` 根修；切勿删 `token_revocation` 表（丢撤销记录），新表须同步底座清单或白名单 |
| 低权限用户 import 代码链报 `EACCES` | 依赖链中某代码文件是 0600（如 `ports.mjs` 链到 0600 模块） | 建独立 0644 代码闭包目录（复制所需闭包文件并设 0644/0755），不放宽敏感数据目录权限 |
| root 跑 `chmod` 权限测试或裸 `npm test` 异常 | root 绕过权限位检查导致用例假失败或恒红 | 用 `runuser -u` 或 `STATION_GATE_RUN_AS_USER` 指定非 root 测试用户执行 |
| `approve` 后 `verified/` 文件属主变 root | 用 root 直接跑了 `review.mjs` | 改用 `runuser -u <采集服务用户> -- env HOME=/nonexistent node .../review.mjs`（或服务器 `context-review` 包装命令） |
| 远端 SSH heredoc 触发意外命令 | 未加引号的 heredoc 中反引号被远端 bash 当命令展开执行 | 本地写 `.py` 文件，`scp` 上传后远端 `python3 <脚本路径>` 执行，杜绝 shell 二次展开 |

## 11. Cordis 与桥配置模板

以下为可直接替换占位符的模板片段（`cordis.patch.yml` 与各 drop-in 路径已注明）。改完 drop-in 后必须执行 `systemctl daemon-reload` 再重启对应服务。

Cordis `cordis.patch.yml` 片段模板（`agent-http-source` 的 `config` 严格只写 `port` 与 `tokens`）：

```yaml
- insert:
    - id: sofagent-main
      name: cordis-plugin-sofagent-main
      inject: []
      config:
        seam: "non-seam:tool-set"
    - id: agent-http-source
      name: "<插件根目录>/source-agent/index.mjs"
      config:
        port: 13091
        tokens:
          - actorId: <workbuddy_actorId>
            tokenEnv: AGENT_HTTP_TOKEN_WORKBUDDY
          - actorId: <codex_actorId>
            tokenEnv: AGENT_HTTP_TOKEN_CODEX
```

桥 drop-in 模板（保存在 `/etc/systemd/system/station-ledger-bridge.service.d/` 下对应文件名）：

```ini
# gate.conf
[Service]
Environment=STATION_HARD_GATE=on
Environment=STATION_GATE_PROFILE_PATH=<profile_JSON绝对路径>
Environment=STATION_MANAGED_ROOTS=<受管代码根1>:<受管代码根2>
Environment=STATION_GATE_DROP_MODE=auto
Environment=STATION_GATE_RUN_AS_USER=<测试降权用户>
Environment=STATION_PR_MODE=off
EnvironmentFile=-/etc/sofagent/gate.env
```

```ini
# langfuse.conf
[Service]
Environment=STATION_LANGFUSE_ENABLED=on
Environment=LANGFUSE_URL=http://127.0.0.1:3000
```

```ini
# gate-state.conf
[Service]
Environment=S1A_GATE_STATE_ENABLED=1
Environment=SOFAGENT_GATE_TIMEOUT_MS=15000
Environment=STATION_ALERT_ENABLED=on
Environment=STATION_ALERT_CHAT_ID=<oc_开头的飞书群ID>
Environment=STATION_ALERT_IDENTITY=off
```

桥侧 CLI 门控四键（`SOFAGENT_GATE_IMPL=cli` 及 `SOFAGENT_S1A_BIN` 等）也放在桥 drop-in 或 `/etc/sofagent/env` 中，与 Console 保持同一套判据目录。

## 12. Console 与隧道模板

Console drop-in 模板（保存为 `/etc/systemd/system/sofagent-console.service.d/gate-state.conf`）：

```ini
[Service]
Environment=SOFAGENT_GATE_IMPL=cli
Environment=SOFAGENT_S1A_BIN=<s1a可执行入口绝对路径>
Environment=SOFAGENT_S1A_HOME=<s1a家目录绝对路径>
Environment=SOFAGENT_S1A_CRITERIA=<s1a判据目录绝对路径>
Environment=S1A_GATE_PROVIDER=<合法provider值>
Environment=SOFAGENT_S1A_TENANT=<租户ID>
Environment=S1A_GATE_STATE_ENABLED=1
Environment=SOFAGENT_GATE_TIMEOUT_MS=15000
EnvironmentFile=-/etc/sofagent/env
```

改配置后生效顺序模板：

```bash
systemctl daemon-reload
systemctl restart sofagent-console.service
systemctl restart station-ledger-bridge.service
systemctl is-active sofagent-console.service station-ledger-bridge.service
```

SSH 隧道命令模板（在开发者本机执行；本机端口冲突可改左端端口，同步修改客户端 URL）：

```bash
# MCP HTTP 网关：本机 13094 到服务器回环 13094
ssh -N -L 13094:127.0.0.1:13094 <ssh-user>@<AIR_STATION_HOST>

# agent-http 派活：本机 13091 到服务器回环 13091
ssh -N -L 13091:127.0.0.1:13091 <ssh-user>@<AIR_STATION_HOST>

# 上下文收件箱：本机 13093 到服务器回环 13092
ssh -N -L 13093:127.0.0.1:13092 <ssh-user>@<AIR_STATION_HOST>

# 只读 Admin BFF 临时排障隧道（生产 UI 由 GrapHub 经受控反代访问）
ssh -N -L 18790:127.0.0.1:8790 <ssh-user>@<AIR_STATION_HOST>
```

服务端代码与密钥权限检查模板：

```bash
chmod 0600 /etc/dsh/agent-http.env /etc/sofagent/env
chmod 0755 <插件根目录> <插件根目录>/source-agent
chmod 0644 <插件根目录>/source-agent/index.mjs
chmod 0644 <独立网关或桥代码目录>/*.mjs
```
