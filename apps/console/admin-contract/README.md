# Admin BFF 契约包对接说明

本目录装的是给 GrapHub Dashboard 团队并行开发用的自包含契约、RBAC 矩阵和零依赖 mock 数据，下面说明怎么用。
职责分界：Dashboard Web UI 由 GrapHub 开发与开源维护；本侧提供 `/admin/v1/*` 管理 API、RBAC 权限与生效链安全。
铁律：Dashboard 绝不直接修改判据或阈值使其生效，一律只生成提案并走老板 L1 飞书人签。

## 1. 路径与文件入口

- `openapi.json`：OpenAPI 3.0.3 契约正本；每个 operation 带 `x-implementation-status` 与 `x-roles`。
- `rbac-matrix.json`：三角色权限矩阵、真后端写方法状态码规则与 R1/R2/R3 人签红线定义。
- `mock-data.json`：覆盖全部已实现端点与任务查询的种子假数据，不包含真实密钥。
- `mock-server.mjs`：零 npm 依赖本地 mock，按 OpenAPI 路径模板匹配参数、分页并演示 RBAC 拦截。
- 真后端入口：仓库内 `apps/console/admin-server.mjs`，底层模块位于 `apps/console/src/admin/`。

## 2. 本地联调命令

启动 mock 服务（默认 `127.0.0.1:8799`，环境变量 `PORT` 可改端口）：

```bash
node apps/console/admin-contract/mock-server.mjs
```

启动真后端（默认 `127.0.0.1:8790`，仅允许回环 host，非回环启动参数直接拒启动）：

```bash
ADMIN_BFF_TOKENS_JSON='{"local-admin-demo":{"actorId":"ops-demo","role":"platform_admin"}}' node apps/console/admin-server.mjs
```

真后端路径与库位置通过环境变量覆盖：`CONSOLE_DB` 或 `CONSOLE_DB_PATH`、`DSH_DB_PATH`、`S1A_DB_PATH`、
`S1A_CRITERIA_DIR`、`EGRESS_GATE_DIR`、`VERSION_FILE`、`ACCEPTANCE_LOG_FILE`、`SEAL_TRAIL_FILE`、
`STATION_BRIDGE_STATE`、`LANGFUSE_URL`。`--config <json>` 或 `ADMIN_BFF_CONFIG_FILE` 也可传配置文件。
`SIGTERM` 与 `SIGINT` 会触发优雅关闭并释放 SQLite 只读连接；底层库不存在时对应区块返回 `available:false` 降级。

## 3. 鉴权与三角色权限

管理端与员工 `/v1` 凭证 audience 完全分离，所有 `/admin/v1/*` 请求都必须带 `Authorization: Bearer ...`。
真后端从服务端环境变量 `ADMIN_BFF_TOKENS_JSON` 读取 `凭证 -> { actorId, role }` 映射，恒定时间比较，绝不回显或记日志。

- `platform_admin`（运维管理员）：读全部只读接口；未来可执行运维操作与发起提案，但不能代替老板 L1 人签。
- `auditor`（只读审计员）：可读全部只读接口；请求任何 planned 写或变更操作返回 `403 FORBIDDEN`。
- `l1_approver`（老板 L1）：可读全部只读接口，UI 能力标识含 `can_approve_l1=true`，真实人签仍在飞书完成。

Mock 使用公开本地占位串 `mock-admin-1`（管理员）、`mock-audit-1`（审计员）、`mock-l1-1`（老板 L1）。
加请求头 `x-mock-role: auditor` 可在有效 Bearer 之上演示角色覆盖；写操作请带长度 8 至 128 的 `Idempotency-Key`。

## 4. 已实现与 planned 状态码约定

本批真后端已实现 17 条只读 GET：健康、最近验收、票据列表与详情、对象/审批/交接、判例/判据/阈值、
身份/授权/bot、seal 尾部状态与事件、Langfuse 摘要与 trace 元数据列表。全部返回统一成功信封：

- 成功：`{ ok: true, data: ..., meta: { request_id, server_time, ...分页字段 } }`。
- 失败：`{ ok: false, error: { code, message, retryable, request_id } }`。
- 分页：查询参数 `limit` 默认 50、范围 1 至 200；`cursor` 使用上一页 `meta.next_cursor`，非法值返回 400。
- 降级：SQLite 文件或表缺失、验收日志缺失返回 HTTP 200 且 `data.available=false` 附 `reason`；Langfuse 不可达或非回环 URL 同样走该降级，拒绝非回环外呼。

`planned` 接口（写操作与 `GET /admin/v1/jobs/{id}` 轮询）只出现在契约与 mock 中，方便 UI 画提案和任务进度页。
非 GET 统一规则：`auditor` 对任意非 GET 先返 `403 FORBIDDEN`（先于路由匹配）；其余角色越出 `x-roles` 返 403，其余未开放方法返 405。
已知查询参数（`limit`/`cursor`/`state`/`task_id`/`ticket_id`）重复传值或路径参数含畸形 `%` 编码统一返回 `400 INVALID_ARGUMENT`。
Mock 对允许角色的 planned 非 GET 请求返回 `202`（缺 `Idempotency-Key` 或必填 `base_revision` 返 400），`data.effective` 恒为 `false`。

## 5. 红线语义与生产部署建议

- R1（业务签收）：只能由真人签字人在飞书签名卡完成，Dashboard 和 bot 永不代签；催签接口只发卡提醒。
- R2（判据/阈值/门控变更）：`POST /admin/v1/gates/changes` 仅生成版本化提案，必须老板 L1 飞书人签后才可进入生效链。
- R3（生产升级/回滚）：需老板 L1 人签后走带沙箱验证与备份自动回滚的升级流水线；Dashboard 只发起提案并轮询 job。
- 请求体按需携带 `base_revision` 做乐观并发校验，所有变更重试依赖 `Idempotency-Key` 防重。

生产部署时真后端只监听回环端口，对外通过内网 nginx 反向代理暴露，前置 VPN 与 mTLS 客户端证书校验，并限制来源网段。
回环 HTTP URL 统一口径为 `http:` 且主机名属于 `127.0.0.1`、`localhost`、`[::1]`，适用于 Langfuse 与全部 HTTP 健康探活。
所有出站 HTTP 请求均禁跟随 3xx：Langfuse 遇 3xx 返回 `available:false, reason:'langfuse_redirect_refused'`，健康探针标 `redirect_refused`。
所有文本输出在截断前经统一内嵌秘密清洗（Bearer/Basic、KV 口令、PEM 私钥、常见令牌前缀与 JWT 整段打码），任何接口不回传秘密原文。
`LANGFUSE_PUBLIC_KEY` 与 `LANGFUSE_SECRET_KEY` 只从服务端环境读取；健康数据附带各 SQLite 源文件 `source_mtime` 供新鲜度展示。

验收日志与 `VERSION` 文件只读解析，seal 审计只读 `trail.jsonl` 尾部切片，后端永不执行验收脚本、不写审计链、不读取 HMAC 密钥。
