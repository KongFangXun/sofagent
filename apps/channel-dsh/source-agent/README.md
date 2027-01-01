# agent-http · 外部 Agent 入站 Source 插件

本目录装外部 Agent 调用 Team Bot 的 DSH 原生 Source 插件：在本机回环 `127.0.0.1` 起 HTTP 服务，
把已认证请求转为原生 `Trigger` 调 `SourceContext.receive`，进入 DSH Intake、Policy 与工单管线。

- 定位：替代「往四仓建对象/handoff」的假派活（不驱动 DSH worker），也替代跨机器人代发消息（`human=false` 过不了 `machineGate`）。
- 路径与导出：`index.mjs` 导出 `apply`/`inject`/`name`、`buildTrigger`/`parseBody`/`createTokenAuth` 与 `startAgentHttpServer`。
- 安全硬线：只绑 `127.0.0.1`（传其他 `host` 直接拒启动）；每枚令牌固定绑定一个 `actorId`；错令牌 401 且绝不调 `receive`。

## 1. 接口契约

| 方法路径 | 认证 | 成功响应 | 失败码 | 说明 |
| --- | --- | --- | --- | --- |
| `GET /healthz` | 无需 | 200 `{ok:true}` | 无 | 存活探针 |
| `POST /trigger` | Bearer | 200 `ok:true` | 401/403/400/413/415/502 | 派活建原生 Trigger |

请求体 JSON 字段：`text`（1–4000 字，必填）、`request_id`（1–80 字符唯一幂等键，必填）、
`title`（≤120 字，可选）、`context_note`（≤1000 字，可选）。请求体上限 32KB，仅收 `application/json`。

- `actor_id` 若携带必须与令牌绑定的 `actorId` 相同，否则返回 403 `ACTOR_MISMATCH`；未授权返回 401 `{ok:false, code:'UNAUTHORIZED'}`。
- 成功返回 `{ ok:true, triggerId, ticketId:null, accepted:true, actorId, duplicate:false }`。`receive` 同步只返回
  `stored | duplicate | filtered`（建票在后续异步 Eval 产生），故同步 `ticketId` 为 `null`；进度查 `/orchestrator/api/tickets` 或四账桥。
- 幂等：同 `actorId` 同 `request_id` 重复提交（含并发与重启后，落 `SourceContext.state` KV）返回 200 `duplicate:true` 与原
  `triggerId`，不重复 `receive`。`receive` 返回 `filtered` 时回 400、抛错时回 502，不谎称成功。

## 2. 配置方法与挂载路径

把 `index.mjs` 放到 DSH 可读路径（如 `/opt/sofagent-plugins/source-agent/index.mjs`），在 profile 的 `cordis.patch.yml` 挂载：

```yaml
- insert:
    - id: agent-http-source
      name: /opt/sofagent-plugins/source-agent/index.mjs
      config:
        port: 13091
        tokens:
          - actorId: workbuddy-prod
            tokenEnv: AGENT_HTTP_TOKEN_WORKBUDDY
          - actorId: codex-prod
            tokenEnv: AGENT_HTTP_TOKEN_CODEX
```

- 令牌优先 `tokenEnv`（读 DSH 进程 env，不落 sqlite）；`token` 直传（≥16 字符）仅供本地测试，短于 16 字符拒认。
- settings `tokens` 非空时覆盖 patch 值；实例 `enabled:false` 拒全部请求。改 `port` 须重载，改 `tokens` 即时生效。
- 生命周期：`ctx.effect` disposer 自动 `close()` server 并注销 kind；监听失败记 `ctx.logger.error` 且 `agentHttp` 健康项置 error。
- `zod` 解析：优先 `import('zod')`，失败依次试 `AGENT_HTTP_ZOD_PATH`、profile 与 `/opt/dsh-superagent` 下的 `zod`。

`policy.sources['agent-http']` 白名单写法（面板 policy 或 `PUT /orchestrator/api/settings/policy`，带当前 `revision`）：

```json
{
  "rules": [
    { "id": "impl", "name": "实现类派活", "enabled": true, "instruction": "允许明确实现任务" }
  ],
  "sources": {
    "agent-http": {
      "allowed": [
        { "id": "workbuddy-prod", "name": "WorkBuddy 生产" },
        { "id": "codex-prod" }
      ]
    }
  }
}
```

准入原理：插件 `Trigger` 带 `actor={source:'agent-http', id:actorId}`、`human:true`、`addressed:'mention'`。上游 `policy.gate`
在 `allowed` 命中 `actorId` 且 `addressed` 非空时判 `strength:'explicit'`，不受 `eval.mode=observe` 对 inferred 的拦截。
`allowed[].id` 必须与 `tokens[].actorId` 一致；未列入者走 admission 默认（`ignore`）。

## 3. 外部 Agent 怎么用（WorkBuddy / Codex / 豆包工作）

插件只绑回环：同机 Agent 直连 `http://127.0.0.1:13091`；其他机器的 Agent（员工 Mac 上的 WorkBuddy / Codex / 豆包工作）
须经 SSH 隧道或内网回环转发网关访问，不要改绑 `0.0.0.0`：

```bash
ssh -N -L 13091:127.0.0.1:13091 <ssh-user>@<server>
```

为每个 Agent 分配独立令牌（注入环境变量）并把它对应 `actorId` 加进 `allowed`。每次新任务生成新 `request_id`（如 UUID），重试复用原值：

```bash
curl -sS -X POST http://127.0.0.1:13091/trigger \
  -H "Authorization: Bearer $AGENT_HTTP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"把 apps/foo 的 README 错别字改掉","request_id":"wb-20261230-0001","title":"改错别字"}'
```

客户端调用要点（WorkBuddy 自定义工具/脚本、Codex `exec` 或包装脚本、豆包工作流 HTTP 节点同用这一套）：

1. 密钥注入：令牌写调用方环境变量 `AGENT_HTTP_TOKEN`（勿写进提示词、仓库文件或日志）；一枚令牌只代表本 Agent 身份。
2. 派活与核对：断言 HTTP 200 且 `body.ok === true` 并记录 `triggerId`；收到 `duplicate:true` 说明早已受理，不要换 `request_id` 重发。
3. 排错：401 查 DSH 进程 env 与 `tokens`；403 去掉不一致的 `actor_id`；502 看 DSH 是否正在关闭；存活看 `GET /healthz`。
4. 进度与审批边界：凭 `triggerId` 查 `/orchestrator/api/tickets` 与 `/orchestrator/api/state`（或四账桥同步结果）。
   外部 Agent 只派活与查询，不要借用人工 token 调 MCP `sign`/`reject` 代签审批；审批须由有权人本人签署。

## 4. 本地测试入口

本仓根目录运行 `node --test apps/channel-dsh/test/agent-source.test.mjs`（本机无 zod 时设 `AGENT_HTTP_ZOD_PATH` 指向 zod 包目录）。
测试覆盖鉴权、防冒名、幂等、回环绑定、32KB 上限与 `threadContext` 契约。
