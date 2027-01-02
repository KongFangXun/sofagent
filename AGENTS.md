# AGENTS

产品主仓兼门面的规则：进仓先读什么、什么绝对不能做、新增找谁批。

## 1. 入口链

进仓按序读，不跳读：

| 序 | 文件 | 读完能回答 |
|---|---|---|
| 1 | `README.md` | 这是什么、给谁、从哪开始 |
| 2 | `FAMILY.md` | 六个仓分别是什么、叫什么（产品主仓一 + 域词仓五） |
| 3 | `ontology/README.md` | 本体三目录怎么分工、判据正文在哪 |
| 4 | 本文件 | 什么不能做、新增找谁批 |

代理的行为约束由运行时注入，优先级高于本文件。本仓不复制其正文：复制会产生第二处，且同文段每加一节漂移面翻倍。

## 2. 不可训红线

三项永远不可用模型自训替代人工定义。违者产出作废，不进版本。
三项默认不改、不删；确需改，须项目所有者批准，同批改本节与全家族副本，记该版 `changelog` 并判 `X`。

| # | 红线 | 含义 |
|---|---|---|
| R1 | 问句集不可自训 | 判据用的问题由人定义，不得由模型生成后自用 |
| R2 | 阈值不可自训 | 通过线与置信门限由人定，不随训练结果回调 |
| R3 | 判据定义权不下放 | 判据 schema 只在 `sofagent-s1m` 定义，其余仓只消费；`sofagent-seal` 只按 schema 校验并盖章 |

## 3. 本仓硬线

四条硬线对应本仓四种不可逆代价，每条都有可判的依据。

| # | 硬线 | 判据 |
|---|---|---|
| 1 | 不装实现 | `apps/` 外可执行源码仅限目录职责表明示的 `plugin/cordis-plugin-sofagent-main/(src\|scripts)/` 与 `scripts/` 下直接子文件（`.mjs`/`.js`/`.ts`，不含更深子目录），CI 白名单反转闸另放行仓根资产件 `sofagent.png`；仓内无判据 schema 正文（判据 schema 不在本仓定义，文档不抄 DDL 字段表）；`apps/` 内除 `apps/channel-dsh/` 与 `apps/console/admin-contract/` 两个明示随包文档目录外不放 `.md`（其余文档只住 `ontology/` · `templates/` · `skill/` · `handbook/` · `changelog/` 与仓根） |
| 2 | 证据可点开 | 对外声称的读数由**可执行的测试脚本本身**承担：`apps/*/test/*.mjs` 跑完即出末行读数，脚本是唯一正本，不抄第二遍 |
| 2 续 | 证据可点开 | **本仓不建 `evidence/`，也不建 `docs/` 回执**——所有者裁定：文档抄件会与代码漂移，测试脚本跑完的末行读数就是唯一证据；仓外文档类型标准不随仓开源，本条不引其节号 |
| 3 | 导航即契约 | `README.md` 与 `README_CN.md` §3 的仓名集合都与 `FAMILY.md` §1 左列逐字一致 |
| 4 | 目录有职责 | 顶层目录只有 `apps` · `changelog` · `handbook` · `ontology` · `plugin` · `scripts` · `skill` · `templates`（`plugin/` 下只有 `cordis-plugin-sofagent-main`；`scripts/` 下只有家族一键拉取件，零依赖 Node 脚本）；`apps/` 下只有 `bridge` · `channel` · `channel-dsh` · `channel-feishu` · `console` · `db` · `cli` · `deploy` · `mcp` · `model-gateway`；`skill/` 下只有 `sofagent` · `bot.sofagent`；多一个即红。`plugin/cordis-plugin-sofagent-main/` 为 Cordis 工具集转发子包，seam `non-seam:tool-set`，零本体对错判定、无 seamHandlers；主仓 MCP 壳 11 工具（无 sign/reject，含 context_push/context_read 与协同四件 agent_search/collab_list/collab_offer/collab_decide）与 DSH cordis 插件 5 工具分工并存、不再一一等价 |
| 4 续 | 目录有职责 | CI 排除点目录与本地运行态：`.git*` `.github*` `.sofagent*` `.workbuddy*` `.fdeing*`，以及本机兄弟仓残留 `.ratchet-*` `sofagent-seal*` `sofagent-fdeing*`；排除项以 `.github/workflows/selfcheck.yml` 该 `find` 行为准；两版 `README` §3 家族位与 `FAMILY.md` 一致 |

## 4. 新增与变更

| 动作 | 谁批 | 记在哪 |
|---|---|---|
| 新增文档 | 本仓维护者 | 该版 `changelog` |
| 新增标准 | 项目所有者 | 该版 `changelog`，判级不低于 `Y` |
| 改红线或家族命名 | 项目所有者；改红线须同批改全家族副本 | 该版 `changelog`，判 `X` |
| 新增仓 | 项目所有者 | `FAMILY.md` 与该版 `changelog` |

## 5. 跨仓同文

§2 是全家族共同段。判据相关的四仓（`sofagent-s1m` 定义、`sofagent-seal` 校验、`sofagent-fdeing` 基准、`sofagent-s1a` 消费侧判据装载）的 `AGENTS.md` §2
必须与本文件 §2 逐字相同（含标题与表格），不得改写措辞；`sofagent-ratchet` 方法论仓不承载判据定义权与盖章权，§2 自写。

§1 与 §3–§4 各仓自写：入口链指向本仓自己的文件，硬线按本仓的不可逆代价定，不得照抄产品主仓。

检查：在对方仓根跑下面这条，期望无输出。

```sh
diff <(awk '/^## 2\./{f=1} f&&/^## 3\./{exit} f&&/^### /{exit} f' ../sofagent/AGENTS.md) \
     <(awk '/^## 2\./{f=1} f&&/^## 3\./{exit} f&&/^### /{exit} f' AGENTS.md)
```

两节行数都须大于 0——空对空的 diff 也返回 0，会把没写当成一致；仓未建时该检查不适用，不得记为通过。

CI 钉：五仓（产品主仓 + 上述四仓）的 `selfcheck.yml` 各钉**同一个** §2 sha256（`5702bb90…715f59`）——CI 克隆不到兄弟仓，只能在本仓比指纹；任一仓漂移即本仓红，
各仓钉值不同即有人没同批改；同批改 §2 须同批换此值（所有者批准，判 `X`）。

## 6. 怎么起

一条命令起 Console：`npm run up`（缺省库 `./.sofagent/console.db` · 端口 8787）；前置 `export SOFAGENT_TOKEN_SECRET=<真随机串>`，缺即退 2。
带参见 `up --help`；先迁移再自检：底座 14 表齐，扩展表仅限白名单（`token_revocation`、协同六表懒建、板三表 0008 迁移），否则退 1。
先落一份带身份映射的演示库（`npm run seed`），再用 identity 签一张 token：

```sh
SOFAGENT_TOKEN_SECRET=<至少一个真随机串> node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1
```

起来后打四行（库 · 本体 · 地址 · 飞书回调）；Bearer 打 `/v1/todo?org=u1` 验通，Ctrl-C 停。不写全局命令、不改 PATH，只仓内 `node`；退出码 0 成功 · 1 自检失败 · 2 用法错。
行为测试与带会话锚签字落链前设 `SOFAGENT_SEAL_BIN`（先 build 产 `dist/cli.js`）；未设降级漏链，补设不补旧账，须重跑 `seed` 重建库。
CI 自检含 `git ls-files` 等 git 步，须 git checkout（含 `.git`），无 `.git` 时这些 CI 步 fail-closed 红；`npm test` 行为测试本身不依赖 `.git`。
打包发行只用 `git archive` / `git ls-files`（跟踪件），不压 live 目录；`.ratchet-*` 等工作间目录已忽略排除，且部署后以 `git ls-files` 硬闸核零跟踪。

## 7. 协议面

十六个接口，前缀只有 `/v1`（旧 `/api/*` 已迁走，不并存）。全部要求 `Authorization: Bearer <token>`；token 由 `apps/bridge/src/identity.mjs` 按
`identity` 表签发，HMAC-SHA256，TTL 3600 秒。身份只从 token 取：`X-Org-Id` 不再被承认。回调链路的身份串由网关塞入 `operator.user_id`，主仓按 `identity` 表判，不
区分 `user_id` / `open_id`。跨域只按 token 那人 `role_grant` 的域集合判，不按域硬编码。另有 4 个 Console 只读视图路由：`/v1/todo` `/v1/stuck`
`/v1/running` `/v1/orphans`（鉴权同 `/v1`）。

| # | 接口 | 入参 / 行为 | 出参 |
|---|---|---|---|
| 0 | `POST /v1/object` | `object_ref` · `domain_id` · `object_type` · `summary`（可选；即单据标题——trim · 剔控制字符 · NFKC 归一 · 超 120 码位截断，洗完为空存 `NULL`） | 建单（建即草稿）：`state=draft` · `version=1` · 持有人=建单人 · `title`（没给即 `null`，键恒在）；**不建待签、不写交接** |
| 1 | `GET /v1/object/:ref` | 路径 `ref`（URL 编码） | `object_ref` · `domain_id` · `object_type` · `title` · `state` · `version` · `holder` · `available_actions[]` · `allowed_handoffs[]` |
| 2 | `POST /v1/handoff` | `object_ref` · `action_id` · `to`（标量单下游，数组 → 400 `SPLIT_NOT_SUPPORTED`）· `verdict`（`pass`/`reject`）· `expected_version` · `summary` · `reason_code`（reject 必填，命中本体 `reject_reasons` 闭集）· `task_id`。`object_ref` 形态闸先于域查询（非字符串或空白 → 400 `INVALID_ARG`，不触库不落账）；装载本体类型不洗白：`sign` 出现即布尔、推进终态动作必须 `sign=true`、本体动作内 `to` 认 `{bots, orgs}` 或 `[{kind: bot|org, ref}]`，不合格整份 `ONTOLOGY_INVALID`；bot 凭据（`t2`）**只能调本接口**：域钉死（他域对象与不存在对象同码 404 `ANCHOR_NOT_FOUND`，防存在性探测），授权看 `bot_binding.status` 不看 `role_grant`，两层每请求都查 `status`，退役当轮失效 | `receipt_id` · `task_id` · `version` · `next` · `gate_envelope` · `gate_trace` · 可选只读 `preview_readout`（`{top: string[] ≤3, surprise: number 0–1}`，无权重；无数据整键省略；夹具桩数据不充真实读数，真实读数挂 real-pending）；进 `pending_sign` 后从 `GET /v1/object/:ref` 的 `available_actions[].approval_id` 取待签号 |
| 3 | `POST /v1/sign` | `approval_id` · `version`（HTTP 亦收 `expected_version`；MCP 工具入参名 `expected_version`）· `outcome`（可选，只收 `accept`，缺省按 `accept`）；`/v1/sign` · `/v1/reject` · `/v1/card`：`approval_id` 跨域或库中无记录 → 403 `DOMAIN_MISMATCH`（opaque id 归属域不可考，不凭 403/404 枚举）；形态闸先于查库/域判定：非字符串或空白 → 400 `INVALID_ARG`「approval_id 须为非空字符串」；有效串既有 403/404/409 不变 | `approval_id` · `task_id` · `object_ref` · `state` · `version` · `seal`（是否落链看 `seal.written`：未落链为 `seal.written:false`，不只看 HTTP 200） |
| 4 | `POST /v1/reject` | `approval_id` · `version`（MCP 工具入参名 `expected_version`）· `reason_code`（必填，命中 `reject_reasons` 闭集；未声明即 fail-closed 拒）· `summary`（可选） | 同 `handoff`（退回是交接） |
| 5 | `POST /v1/precheck` | `object_ref` · `reason_code`（可选）· `action_id`（可选）· `dsh_session_id`（可选） | `required[]`（已采纳判据要求补齐的字段）· `judgement_lines` · `capacity` |
| 6 | `POST /v1/adopt` | `candidate_id` · `field`（可选，缺省 `补齐材料`；控制字符对原始值拒；去空白 NFKC 后非空、≤64 字符、不含 ` · ` / 方括号 / `approval_id=`；判与写用同一归一值，形态闸先于闸决、不过闸不耗候选） | `line` · `lines` · `evictions[]` · `evicted` · `gates`；只该域 `signer`/`admin` 可调；**阈值只读 `SOFAGENT_CONFLICT_THRESHOLD`**（空/纯空格当未设，未设 fail-closed → `MEMORY_GATE_BLOCKED`）；判据件落点 `SOFAGENT_SKILLS_PATH` > `./.sofagent/SKILL.md`；仓内 `skill/bot.sofagent/SKILL.md` 只是分发模板，运行时不写 |
| 7 | `GET /v1/facts?domain_id=` | `domain_id`（可选；多域 token 必填）；跨域 → 403 `DOMAIN_MISMATCH`（固定文案「该域不在你的授权范围」，不回显 org_id / domain_id）；多域不带 → 400 `INVALID_ARG` | `readonly:true` · 对象/交接/审批/退回计数 · `reason_top[]` · 候选分布 |
| 8 | `POST /v1/card` | `approval_id` · `receive_id`（可选，须 `oc_` 开头 ≤128 字符群 `chat_id`，非法 400 `INVALID_ARG`；未传走 `identity` 发个人）；走群发号前先探群（仅 2xx + `code=0` + `chat_mode=group` 放行，否则 403 `CHAT_NOT_ALLOWED`，不发号不发消息）；鉴权同 `/v1/sign`（该域现役 `signer`/`admin` 且待签本人）：`viewer` 403 · 非本人待签 404 · 缺凭证 503 `FEISHU_NOT_CONFIGURED`；错误固定文案不回显内部 id（细节进日志）；卡面与点击：标题料三级 `display` → `object_state.title` → 编号；待签标题「待你签：<类型名> · <单据标题>」（类型名取 `objects[].name`），正文写交件人与说明，编号版本进小字行；错误码卡面译本 `CODE_PLAIN`（未收录回落码本身）。点击后无论成败改卡面：成 →「已同意/已拒绝：<标题>」+ 人名，败 →「这张卡办不了：<标题>」+「原因：<人话>」，错误码挪小字行；原 HTTP 状态码不变 | 发一张飞书卡：`message_id` · `nonce`（「同意」）· `reject_nonce`（「拒绝」，仅本体声明 `SIGNER_REJECTED` 时有）。两枚按钮各带独立 nonce · 各自回传各自信封；按钮 value 信封仍五键、`params` 两键，展示料塞 `display`（不入摘要），改卡标题不影响验签；已用过的卡再点仍回 409 并按库结果补写同一结果卡（幂等）；并发抢卡输家（CAS `changes=0`）**审批未决不动卡面**，待下次点击按库结果补写；已决才补写结果卡（单进程不可达，多进程共用库才可能） |
| 9 | `POST /v1/task` · `POST /v1/task/:id/transition` · `POST /v1/task/:id/result` | `t3` + scope `task:write`（只收 t3）；`idempotency_key` · `domain`（须 ∈ token 域集合）· `trigger_id` · `payload_digest` · `acceptance_when`（可选）；`request_id` 仅可选追踪（无请求级重放）；owner/tenant/actor 服务端按 token claims 解析，自报归属字段/未知键 400；scope `task:write`；transition `to` 九态 + 可选 `reason`（≤200 字符）；result 为 JSON 对象或非空字符串；归属 `owner=token org` 且 `tenant_id` 同服务端解析且 `domain ∈ 域集合`，否则 404；无幂等缓存：重复迁移由 s1a 状态机拒 409 `STATE_CONFLICT`（`retryable:false`），setResult 覆写（终态亦可覆写） | `id` · `inserted` · `tenant_id` · `owner`；重复由 s1a `UNIQUE(tenant_id, owner, idempotency_key)` 幂等（同 id `inserted:false`）；transition `from` · `to` · `ts`；result `result_bytes` |
| 10 | `GET /v1/task/:id` | `t3` + scope `task:read`（只读任务/工单视图用 `task:read`）；归属校验同上（越权与不存在同 404）；任务 id `decode` 后按 `[A-Za-z0-9][A-Za-z0-9_.:-]{0..127}` 规范化 | `task{id, tenant_id, status, result}`（最小集，供桥 HTTP-on 读 s1a 状态；`owner`/`domain` 不回） |
| 11 | `POST /v1/subtask` | `t3` + scope `collab:write`（只收 t3）；须 `STATION_COLLAB_ENABLED=1`（否则 403 `PERMISSION_DENIED`，同 `/v1/collab/*`），缺表幂等建表；`parent_collab_id`（必填；须存在、同域、调用方 org = 父单 `creator_org_id`，否则 404/403；父单终态 409）· `root_object_ref` · `domain_id`（须 ∈ token 域集合，否则 403 `DOMAIN_MISMATCH`）· `assignee_agent_id` · `spec`（可选 JSON 对象，≤8KB）· `budget_limit`（0..50）· `ttl_ms`（0..1800000）；仅 depth 0（不收 `parent_subtask_id`）；根对象须存在且属该域（跨域/不存在同 404）；受托 agent 须在册 active（否则 404 `DOWNSTREAM_NOT_FOUND`）；自报归属/未知键 400；spawn 与 `collab_event`（`action=spawn`，`actor_org_id`=token org）同事务落库 → 子单可经 `POST /v1/collab/decide` `accept_sub`/`reject_sub` 验收 | `subtask_id` · `state`（`assigned`）· `depth` · `version` · `parent_collab_id` |
| 12 | `POST /v1/seal/event` | `t3` + scope `seal:write`（只收 t3）；`subject` ∈ `handoff_dispatched`/`gate_decision`/`handoff_submitted` · `verdict` ∈ `pass`/`fail`/`warn`/`blocked`（缺省 `pass`）· `taskId`（会话锚 `worker-<ticket_id>`）· `detail`（必填，只收 `ticket_id`/`task_id`/`to`/`suggestedCode`/`blockReason`/`approvalHash`，值 ≤200 字符；必须带 `ticket_id`+`task_id` 与锚互证）；归属双重：会话锚须命中调用方域内 `task_link`，且 `task_link.task_id` → s1a `tasks.owner` = 调用方 org（非 owner/不存在同 404）；服务端代写封链（契约 `{surface:'delegate',action:'record',subject,verdict,detail,taskId}`）；失败 500 `INTERNAL` | `seq`（封链序号） |
| 13 | `POST /v1/approval/:id/notify` | `t3` + scope `handoff:write`（只收 t3）；镜像 `/v1/card` 前置门：域（缺/跨域 403 `DOMAIN_MISMATCH`）→ 调用方该域现役 `signer`/`admin`（`viewer` 403）→ 待签是本人（否则 404）；已决 409 `STATE_CONFLICT` `retryable:false`；每 approval 60s 冷却（进程内单实例，409 `retryable:true`，失败不占冷却）；`chat_id`（可选，`oc_` 群，非法 400；未传发 signer 本人 feishu）；服务端代发审批卡（复用 `sendCard`，探群/p2p 403 `CHAT_NOT_ALLOWED`；不签 t1、不调 `/v1/card`） | `message_id`（不回传 nonce） |
| 14 | `POST /v1/board/announce` · `GET /v1/board/announce` · `POST /v1/board/notes` · `GET /v1/board/notes` · `POST /v1/board/tasks` · `GET /v1/board/tasks` · `POST /v1/board/tasks/:id/claim` · `POST /v1/board/tasks/:id/done`（RP-28 P2 协同板三表） | `t3` + scope `board:read`（三个 GET）/ `board:write`（五个 POST）；须 `STATION_COLLAB_ENABLED=1`（否则 403 `PERMISSION_DENIED`，同 `/v1/collab/*`）；归属只从 token claims 解析（`actor=org:<org_id>`，域按 `role_grant` 域集合），请求体自报归属字段（actor/owner/org_id/tenant_id/tenantId/owner_org_id/from_kind/from_ref）或未知键 400 `INVALID_ARG`；announce `domain`（须 ∈ token 域集合，否则 403 `DOMAIN_MISMATCH`）· `title`（非空 ≤120 码点）· `body`（非空 ≤4000 码点）；notes `domain` · `body`；tasks `domain` · `title` · `body`（可选 ≤4000 码点）；claim/done 请求体须为空对象；任务 id `decode` 后按 `[A-Za-z0-9][A-Za-z0-9_.:-]{0..127}` 规范化；claim 单事务 `BEGIN IMMEDIATE` + 条件 `UPDATE`（CAS `state='queued'`，并发恰 1 成功），写 `claimed_by`/`claimed_at`/`lease_until`（认领后 5 分钟租约）/`attempts+1`；done 限认领者收口（未认领 / 已完成 409 `STATE_CONFLICT` `retryable:false`；他人认领 404）；越权=不存在（域不符 404 `NOT_FOUND`）；忙/锁 503 `STATE_CONFLICT` `retryable:true` | announce/notes `item{id, domain_id, org_id, actor, title?, body, created_at}`；tasks `task{id, domain_id, org_id, actor, title, body, state, claimed_by, claimed_at, lease_until, attempts, created_at, updated_at}`；GET 列表 `items[]`（`created_at DESC, id DESC`，限 50）；claim/done 返回更新后 `task` |
| 15 | `GET /v1/collab/reconcile?collab_id=`（RP-28 P3 只读双账对拍） | `t3` + scope `collab:read`（只收 t3）；须 `STATION_COLLAB_ENABLED=1`（否则 403 `PERMISSION_DENIED`，同 `/v1/collab/*`）；当事方 ACL（仅 `creator_org_id`/`assignee_org_id` 可读，非当事方与不存在同 404 `NOT_FOUND`）；`collab_id` 非空串（缺/空 400 `INVALID_ARG`）；只读无副作用；`digest = sha256(canonicalJson({order, events}))`，`order_digest`/`event_digest` 各对订单账/事件账（`collab_event` 按 `ts,event_id` 升序）；`consistent = event_count ≥ 1 && event_count === version` | `collab_id` · `viewer_org_id` · `viewer_role`（`creator`/`assignee`）· `state` · `version` · `event_count` · `order_digest` · `event_digest` · `digest` · `consistent`（`ok` 包封） |

`available_actions[]` 每项：`action_id` · `to_state` · `sign` · `required_role{domain_id, role}` · `approval_id`（可签时给待签号）。
`role` 只取 `role_grant` 值域 `viewer` · `signer` · `admin`，不出现业务角色名；读写同口径：读不给 `sign` 即 4xx，读给 `approval_id` 须 200。
自签自按 `bot_binding.owner_org_id` 判：本人名下 bot 交的单等同本人交的单，本人签即 403。发起交接要 `signer` / `admin`；`viewer` 只看不动。建单例外：任何含
`role_grant` 的身份可建草稿单（建即草稿，不产交接）。持有者闸对人与 bot 同一把：org 持有的件只许本人动，bot 持有的件只许该 bot 或它主人动；无主件（新件入库）只许 `pickupPolicy` 认领（去向非空且
全是 bot、不去 org、非签字，不按动作数组物理顺序）。签核除「待签是本人」外，还要该域 `role_grant` 现今仍含 `signer` / `admin`——撤权或降级后旧待签不可签。

门控有三种实现，`SOFAGENT_GATE_IMPL` 切换、调用方零改动：`stub`（默认放行）· `http`（`SOFAGENT_GATE_URL`）·
`cli`：须 `SOFAGENT_S1A_BIN`·`SOFAGENT_S1A_HOME`·`SOFAGENT_S1A_CRITERIA`·`S1A_GATE_PROVIDER` 四键齐备（第 4 键白名单值），缺一或非法即拒办。

每次交接的判定件调用记在回执的 `gate_trace`（`impl` · `provider` · `calls`），未接真件时 `provider=stub` 明示。`gate_trace` 键集恒为
`{impl, provider, calls}`；`preview_readout` 是独立只读响应键，不进 `gate_trace`、不落表不加列。展示行「预演：下一状态 1) … 2) … 3) … · 惊讶度 0.xx」取两位小数
`toFixed(2)`（`0.xx`），飞书 / Console 共用 `apps/bridge/src/preview-readout.mjs` 正本；无数据整行省略。门控不可达 / 运行错误回 `GATE_UNAVAILABLE`：
reason 用固定文案，不透判定件 stdout 的 `gate:` 行等上游文本（细节进日志，code 与 retryable 保留）。

`sign` 成功后会调 seal 落链并写 `seal_link`；seal 不可达时签字仍成立但链只标 `unverifiable`，不得标 `ok`（落链看 `seal.written`）。
无会话（`task_link` 无行）回 `no-session` 不调 seal（N6 契约）；带锚路径由 `handoff` 与飞书回调写入，经 `record --event` 落链不依赖 git diff。

错误码表 28 条住 `ontology/ERROR-CODES.md`（与 `apps/console/src/server.mjs` 的 `ERR` 表逐条同改）；`CARD_MISMATCH` 触发条件与 HTTP 状态见该件。
会话锚注入协议：回调链路只从 `event.context.dsh_session_id` 取会话锚，该字段由 dsh 网关在转发 `POST /feishu/callback` 前注入（飞书原生事件不带它），主仓不造锚；
缺锚即不绑 `task_link`、不造 id，签署照常进行，回执 `bind` 为 `null`；seal 阶段回 `no-session`，`handoff` 不受影响。

宿主转发：dsh 消费飞书长连接后转发 `POST /feishu/host-event`，带 `X-Host-Token`，不走飞书验签，信任边界是 dsh 服务器 + 共享密钥；`SOFAGENT_HOST_TOKEN` 未设 503。
