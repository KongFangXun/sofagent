# 错误码表

本件是 `apps/console/src/server.mjs` 的 `ERR` 表的文档正本，两处逐条对应、同改；用法：查某个 `code` 的 HTTP 状态与 `retryable`，`AGENTS.md` §7 只留指针。

| code | HTTP | retryable | 什么时候 |
|---|---|---|---|
| `UNAUTHENTICATED` | 401 | 否 | 缺 `Authorization: Bearer`（含只给 `X-Org-Id` 的旧调用） |
| `TOKEN_INVALID` | 401 | 否 | 格式不符、验签失败、payload 缺字段、org_id 与 identity 不符、期限超过 3600 秒、iat 在未来 60 秒以上 |
| `TOKEN_EXPIRED` | 401 | 否 | 超过 3600 秒 |
| `IDENTITY_NOT_MAPPED` | 401 | 否 | `identity` 表无映射、映射已退役，或对应 `org_node` 已退役（不自动建号）；`bot_binding` 无此 bot（不自动建号）。回执固定文案（「identity 表无映射（不自动建号）」/「identity 表已无映射」/「identity 无映射」/「bot_binding 无此 bot（不自动建号）」），不回显 im_source / im_userid / bot_id / domain_id 身份串（细节进日志，code 保留） |
| `TOKEN_SECRET_NOT_SET` | 500 | 否 | 环境变量 `SOFAGENT_TOKEN_SECRET` 未设置（不提供内置默认密钥） |
| `CONSENT_SIGN_KEY_MISSING` | 500 | 否 | 签发 consentToken 时 `CONTEXT_INGEST_TOKEN` 空/缺（fail-closed，不提供内置默认密钥）；receiver 侧 consent 四要件不符回 `401 CONSENT_MISMATCH`、`session_path` 越界回 `403 OUT_OF_SCOPE`（receiver 独立进程，不进本表） |
| `PERMISSION_DENIED` | 403 | 否 | 不在本人待签队列 / 只有 viewer 却发起交接 / 退回不在自己手上的件 / 动作不允许在当前状态执行 / bot 退役、未在册或凭据失效 / 对象不在当前域；板口 `/v1/board/*` 总开关 `STATION_COLLAB_ENABLED≠1`、票种非 t3 或 scope 不符（`board:read` / `board:write`）同回本码。回执按分支给固定文案（「该域无签核授权」/「该域无授权角色」/「只有只读授权，不得发起交接」/「只能读本人的待签队列」/「对象不在本域」/「bot 未在册」/「bot 凭据失效」/「bot 凭据已退役，不得签发凭据」/「bot 凭据已退役，不得发起交接」），不回显 org_id / domain_id / bot_id / actor ref / 状态号等内部 id（细节进服务端日志，code 保留） |
| `DOMAIN_MISMATCH` | 403 | 否 | 审批 / 卡片锚不在 token 那人的授权域内；板口写口域不符同回本码；`GET /v1/facts` 跨域只读同码（固定文案「该域不在你的授权范围」，不回显 org_id / 所问 domain_id）。内核直调（`lib.mjs`）跨域读对象 / 签字请求同码，固定文案「对象不在本域」/「签字请求不在本域」，不回显存储域 domain_id；HTTP `/v1/*` 的 `object_ref` 跨域与不存在同走 404 `ANCHOR_NOT_FOUND`，不泄露存在性。记录缺失与跨域件同回 403（`approval_id` 不透明、缺失时归属域不可考，不凭 403/404 配对枚举；同域缺失的 404 出口仅留内核直调 / 锚定失败段）。 |
| `CARD_MISMATCH` | 403 | 否 | 卡片 callback 的 `handleCard`：点击事件的 `open_message_id` 与发卡时回填到 nonce 行的 `message_id` 不符（改卡面零 PATCH；未回填的行一律零 PATCH） |
| `SELF_APPROVAL` | 403 | 否 | 签自己（含本人名下 bot）提交的单；或查不到该版本交接来源（fail-closed） |
| `INVALID_ARG` | 400 | 否 | 缺必填项、类型不对；板口 `title` / `body` 含 NUL 字节（U+0000）回本码（固定文案，不回显内容）；reject 缺 `reason_code`、sign 传了 reject；审批三路由 `approval_id` 形态闸：非字符串（数字 / 数组 / 对象 / 布尔 / null）或空白串 → 400「approval_id 须为非空字符串」，先于查库 / 域判定；gate 入参 `task_id` / `dsh_session_id` 以 `-` 开头的旗标形态 → 400「task_id 不得以 - 开头」/「dsh_session_id 不得以 - 开头」；已终结审批再签分版本两支：版本对齐已决库态（版本未推进）→ 400「该审批已终结」，正常签成后版本已推进再签 → 409 STATE_CONFLICT；记忆采纳判据行格式不符 → 400「判据行格式不符」；recordReason 阈值非正整数 → 400「threshold 须为正整数」；recordReason 入口重跑闭集闸：reason_code 形态不符 / 不在本体拒因闭集 → 400 固定文案（进程内直调同口径）。不回显原 id / outcome / reason_code / object_type 枚举值 / 判据行内容 / 阈值实得值（细节进日志） |
| `INVALID_JSON` | 400 | 否 | 请求体不是合法 JSON 对象 |
| `BODY_TOO_LARGE` | 413 | 否 | 请求体超过 64 KiB |
| `SPLIT_NOT_SUPPORTED` | 400 | 否 | `to` 传了数组（一次只能交给一个下游） |
| `ANCHOR_NOT_FOUND` | 404 | 否 | 对象、审批或 task 不存在（读与写同码）。回执固定文案（「签字请求不存在」/「域或审批不存在」/「域不存在」/「待签单查不到对应交接记录」/「identity 无 feishu 映射」/「出处不在库」/「候选不存在」），不回显 approvalId / domainId / 身份串等内部 id（细节进日志，code 保留） |
| `OBJECT_EXISTS` | 409 | 否 | 建单时 `object_ref` 已存在（同名不覆盖）；`registerAgent` 登记 actor：`agent_id` 主键冲突或同域同名（`domain_id`, `name`）撞名同回 409（两分支文案区分，retryable:false） |
| `DOWNSTREAM_NOT_FOUND` | 404 | 否 | `to` 不在动作的合法去向内 / 无上一条交接可退 |
| `NOT_FOUND` | 404 | 否 | 无此路由（含已迁走的 `/api/*`）；板口越权（域不符 / 非认领者）按不存在回本码 |
| `STATE_CONFLICT` | 409 | 是 | 版本过期或已被并发处理；板口 claim/done 状态冲突（已认领 / 已完成 / 未认领）回 409 `retryable:false`，忙 / 锁冲突回 503 `retryable:true`；带 `holder` 与当前 `version`，按新版本重试；会话已结束 / 会话不在当前域同码（固定文案「会话不在本域」，不回显会话所在域 domain_id）；记忆候选非 pending 已决同码（固定文案「候选已终结」，不回显 status 枚举） |
| `ONTOLOGY_NOT_SET` | 503 | 是 | 未加载本体（`npm run up` 缺省加载、正常不会触发；仅编程直调 `createConsoleServer({ ontology: null })` 或直跑 `server.mjs` 未传 `--ontology`）：`/v1/object` 与三个写接口无法判动作；RP-28 P1：`GET /v1/ontology/meta` 取不到本体版本指纹（本体未装或指纹不可得）同码，桥据此 fail-closed |
| `GATE_DENY` | 403 | 否 | 门控判定否决（S1A `verdict=veto` / `veto` 行）：审过了但不过，重试无用 |
| `GATE_UNAVAILABLE` | 503 | 是 | 门控不可达（未装 / 探测失败 / 超时 / 运行错误），fail-closed 拒办（不静默放行）。同码各分支 retryable 以回执 body 为准：表列为默认值；`ask→awaiting_human`、rc=2 `gate:` 错误行、rc=1/3 等非瞬时分支 `body.retryable=false`。reason 用固定文案（「s1a 运行错误（不可即时重试）」/「s1a 可执行件不存在」/「s1a 判定输出残缺（fail-closed，不可重试）」/「s1a 不可用（用法错按不可用处理）」/「cli 实现缺配置（s1a 命令行件 / 家目录 / 准则目录 / 判定件档未配置或非法/stub，不回落 stub）」），不透判定件 stdout 的 `gate:` 行等上游文本，也不回显 bin 路径 / 退出码 / env 键名（细节进日志） |
| `MEMORY_GATE_BLOCKED` | 403 | 否 | 记忆三闸未过（阈值 not-measured 时一律 fail-closed）· 回执带 `gates` 三段读数 |
| `FEISHU_KEY_NOT_SET` | 500 | 否 | 飞书回调未配 Encrypt Key（不内置默认密钥） |
| `FEISHU_NOT_CONFIGURED` | 503 | 否 | 发卡时缺 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`（不 mock 发送） |
| `CHAT_NOT_ALLOWED` | 403 | 否 | 发群卡时目标会话不是群（如 `p2p`）、bot 不在群内或探群失败（fail-closed，不发号） |
| `HOST_TOKEN_NOT_SET` | 503 | 否 | 环境变量 `SOFAGENT_HOST_TOKEN` 未设置（宿主转发路由不活） |
| `HOST_TOKEN_INVALID` | 401 | 否 | `X-Host-Token` 与 `SOFAGENT_HOST_TOKEN` 不符 |
| `INTERNAL` | 500 | 否 | 未归类的服务端异常 |

## 2. 回执与边界口径

上表为 29 条顶层错误码（`http-v1.mjs` 判据 7 按此表解析）。子回执内部码 `FEISHU_PATCH_FAILED` / `MEMORY_WRITE_FAILED` 只出现在回执体的子状态里，
不进顶层错误码表、不计入 29 条。

**任务口（`POST /v1/task*`、`GET /v1/task/:id`）状态码口径**：`STATE_CONFLICT` 在任务口有 503 与 409 两种 `retryable`——
并发写锁 / 只读连接 `busy_timeout` 后仍 `SQLITE_BUSY` 等瞬时忙回 **503 `STATE_CONFLICT` `retryable:true`**（可重试，不 500）；
s1a 状态机确定性拒（同态 / 已终态）回 **409 `STATE_CONFLICT` `retryable:false`**（重试无用）。
`GET /v1/task/:id` 与 `GET /v1/hold/:id`（scope `task:read`，只读专用）只回桥所需最小集：
任务视图 `id` / `tenant_id` / `status` / `result`（`owner` / `domain` 不回）；hold 只回 `hold_id` / `state`。

**`object_ref` 回执口径**：`对象不存在 / 已存在：${ref}`（`lib.mjs` 的 `createObject` 一处 `ANCHOR_NOT_FOUND` + 两处 `OBJECT_EXISTS`、
`getObject` 一处、`handoff` 一处、`sign` 三处 `ANCHOR_NOT_FOUND`——一处不回显内部 id，另两处分别回显 `task_id` / `object_ref`）。
回显的 `ref` 是调用方传入的单据标识（非内部主键），404/409 回执带回该 ref 便于调用方定位哪一件失败，判定为响应应给调用方的标识，保留原样；
内部 org_id / domain_id / bot_id / approvalId 等仍按上列各码固定文案化、细节进日志。

**会话 / 任务绑定标识回执口径**：`lib.mjs` `handoff` 内「会话已绑任务」回显 `task_id`、「会话已结束」回显 `dsh_session_id`、「task 已绑会话」回显 `dsh_session_id`；
`sign` 内「找不到 … 那一跳交接」回显 `ap.target_id`；`session.mjs`（`channel-feishu`）「会话已结束」回显 `sessionId`、
「会话已绑定另一个 task」回显 `bound.task_id`、
「task 已绑会话」回显 `owner.dsh_session_id`——这些是调用方持有的会话 / 任务 / 单据绑定标识（非库内秘密主键），与 `object_ref` 同族，
回执带回便于定位哪一绑失败，保留原样；bin 路径、退出码、旗标形态原 id、domain_id 等运行时内部细节不进回执，细节进日志。

**seal 校验回执口径**：seal 走 `record --event`（不再 `check --record`）；`SEAL_UNAVAILABLE` 分支 reason 固定「seal 记录未入链（不可用处理）」
（record rc≠0，含账本封存 rc=2）、超时「seal record 超时（入链状态未知）」（record 可能已写入链后才被杀，不写「未入链」）、
trail 读不出「seal trail 读取失败（record 前）」·「seal trail 读取失败（record 后，入链状态未知）」。

链状态以 `record --json` 回执的 `hmacSig` 为准：回执无签名（无钥降级链，`hmacSig` 为 `null`）时 `verified_chain` 落 `unverifiable`
并带 `degraded:true`，不以 trail header 的 `ok` 为准（`trail --verify` 对纯降级链也判 ok，它只验结构连续）。

后读按 seq + 事件 subject 双过滤，并发他签的记录不圈进本次区间；
seal 成功回执也不保留子进程退出码字段（原 `checked_code` 已摘除，退出码只进服务端日志）；
落链只写 seq_from / seq_to / verified_chain / degraded（1=无签名降级 · 0=有签名），其他内部细节不进 seal_link 与 HTTP 回执。

doctor 据 verified_chain × degraded 分 not-measured / drift，并以 approval 的 sign-accept 为本地锚复算（degraded 列自报不作数）；
事件 `detail` 带 approval_id / object_ref 等签字要素，是链上末条可追溯「签的是哪张单」的依据。
seal 未装 / 不可达的 not-measured 口径见各测试套件。

**预留未识别 route 形态（非本轮族）**：`escalate(no-op)` · `self_answer(no-op)` · `shadow trace failed (...)` 等未映射到已知族的 route 段，
一律按 `tainted` fail-closed（`GATE_UNAVAILABLE` · 不可重试）；是否独立成族归所有者裁，当前不进 `classifyRouteValue` 白名单。

**gate http 支回执口径**：code 只取受控枚举（`GATE_ALLOW` / `GATE_DENY` / `GATE_UNAVAILABLE`），reason 用固定文案
（「门控放行」/「门控判定否决（veto）」），不透上游自由文本；上游细节进服务端日志。上游 403 否决 → `GATE_DENY`（403 · 不可重试）；
3xx 与 4xx 除 429 → `GATE_UNAVAILABLE`（503 · 不可重试，reason「门控服务不可达」）；429 与 5xx → 同码（503 · 可重试，reason「门控服务不可达，请稍后重试」）；
超时、坏 JSON → 同码（503 · 可重试）；缺门控地址 → 同码（503 · 不可重试，reason「门控地址未配置（http 支缺门控服务地址）」）；env 键名进日志不回显。

**卡面译本与超时**：`GATE_UNAVAILABLE` 仅显式 `retryable:true` 译瞬时「审批检查服务暂时连不上，请稍后重试」；
`false` 与一切非布尔（null/'false'/0/undefined）按不可重试保守译「审批检查服务暂时连不上」（无重试暗示）。
`INTERNAL` 标不可重试，卡面译本「系统出了点问题」（无重试暗示）。
超时上限：http 与 cli 支读同一个 `SOFAGENT_GATE_TIMEOUT_MS`（http 缺省 2000ms、cli 缺省 5000ms）；
seal 支读 `SOFAGENT_SEAL_TIMEOUT_MS`（缺省 5000ms）。

**超时配置值域闸**：三支共用同一解析器；严格十进整数字面量（拒 hex `0x10`、指数 `1e3`、前导加号、两侧空白、前导零 `007`、0、负、超 32-bit signed 上界、Infinity、
NaN），合法值 ∈ `[1, 2147483647]`；非法值 fail-closed：http/cli → `GATE_UNAVAILABLE` · 不可重试「门控超时配置非法（须为正整数）」
，seal → `SEAL_UNAVAILABLE`「seal 超时配置非法（须为正整数）」；原值进日志、不回显配置串。

**token 时间戳保留口径**：`TOKEN_INVALID` 票内 `exp` / `iat` 秒数与 TTL 秒数属票龄自证功能字段（非内部秘密主键），按设计保留回显；不并入内部细节收口，
identity 映射 / 身份串仍按上列各码固定文案化。

**行宽边界**：本件表格行折行会破坏 markdown 表结构，超长表行保留为排版债；changelog 等历史变更记录与工作记忆件不受 CI 行宽闸约束，行宽闸只约束 `.mjs` 源码与 `AGENTS.md` 自
身。
