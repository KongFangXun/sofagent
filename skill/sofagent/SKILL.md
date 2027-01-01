---
name: sofagent
slug: sofagent
version: 1.0.0
displayName: sofagent 交接与签字
description: 在 sofagent 主仓给 bot 绑身份、发起或接收交接、结算一次人工签字，或排查「谁手上有这件、卡在第几步」时使用。
summary: 组织层 bot 交接与人工签字的流程 skill。
tags:
  - sofagent
  - agent-governance
  - handoff
  - approval
license: LicenseRef-MITNC-1.1
homepage: https://github.com/KongFangXun/sofagent
---

# sofagent 交接与签字

把一件活交给下一个 bot、退回上一环、或被要求「这个字是谁认的」时，按本件执行。
本件只给步骤与最小判据；十四表与字段级契约正本是 `apps/db/schema.sql`，占位形见 `templates/data-model.md`。
本件随本仓版本；入口是既有 `/v1` HTTP 端点，CLI 仅 `node apps/cli/main.mjs up`（起服务）。

## 1. 何时用

- 要起服务并把件交给下一环 → 第 2 节第 1–3 步。
- 要把活交给下一环，或退回上一环 → 第 2 节第 3–4 步。
- 要签字收口，或回答「这条签字能不能追到人」→ 第 2 节第 5 步与第 3 节。
- 不触发：只起服务不调接口（走 README Quickstart）；要改字段契约（先改 `schema.sql` 正本）。

## 2. 步骤

1. 认件：拿到 `object_ref` 与当前 `object_state.version`（`GET /v1/object/<ref>`）；版本取不到就不动手。
   ref 含 `#` 等 URL 保留字须编码（`ticket#847219` → `ticket%23847219`）。
2. 起服务前设 `SOFAGENT_SEAL_BIN` 指向邻仓 `sofagent-seal/dist/cli.js`：缺它签字回 `seal.written:false`，再 `up` 被自检判「链漂移」拒起。
3. 发起交接：`POST /v1/handoff`，体为
   `{ object_ref, action_id, to, verdict, expected_version, summary, task_id, reason_code? }`；
   `task_id` 取自 `task_link.task_id`（seed 库为 `01JTASK847219`）须填进 body——缺则 400；
   `from_kind/from_ref/domain_id` 由服务端按 token 注入，`session_link` 由本步按 `dsh_session_id` 自动写，不需手填。
   `verdict=reject` 时 `to` 只能是 `prev`，且 `reason_code` 须命中本体 `reject_reasons` 闭集（如 `MISSING_DOC`），否则拒。
   件在 bot 手上时须用 bot 凭据（签法见本节末段），人 token 回 403「件不在你手上」。
4. 退回：`verdict=reject` 时同批把该 task 的未决 `approval` 标 `reject`；不另建「待改」表。
5. 签字：`POST /v1/sign`（只处理 accept）写 `approval.outcome` 并把 `object_state` 推到 `closed`，两件同一事务。
6. 读状态：`GET /v1/object/<ref>` 回 state / version / holder / available_actions。

```sh
curl -s -H "Authorization: Bearer <token>" 'http://127.0.0.1:8787/v1/object/<ref>'
```

→ 200 回 `{ state, version, holder, available_actions }`；无 token 401 `UNAUTHENTICATED`。
读状态不比对版本；`expected_version` 过期的 409 `STATE_CONFLICT` 只在步骤 3 / 5 的写操作出。
人 token 由 `apps/bridge/src/identity.mjs issue --db <库> --source manual --userid <id>` 签；
bot token 改 `--source bot --userid <bot_id> --domain <域>`（均需 `npm run up` 同一个 `SOFAGENT_TOKEN_SECRET`）。

## 3. 最小判据

五条，每条都能当场读出数：

- 版本单调：每次交接 `object_state.version` 加一，不跳号、不回退。
- 双交接被拦：`handoff_record` 的 `UNIQUE(object_ref, version_before)` 命中即拒。
- 签字可追：`approval.evidence_digest` 是签字时呈现内容的 sha256，缺它签字作废。
- 规则可追：`handoff_record.rule_digest` 是当时 `action.when` 的 sha256，缺它判定不可复核。
- 入口在：`GET /v1/object/<ref>` 回 200 且 `version` 与第 1 步一致；`expected_version` 过期即拒。

## 4. 反例

- 只写 `approval` 不推 `object_state`：账上签了、件还停在待签，下一次交接撞唯一键。
- 退回时新建「待改」表：`handoff_record(reject)` 与 `holder` 已经表达，多一张表就多一处要对账。
- 用 `object_state.updated_at` 算等了多久：应取 `handoff_record.ts` 的差。
- 给 seal 的记录加字段：哈希链会整批判 `tampered`；跨系统只加映射表 `seal_link`。
- 把 `task_id` 留空等「服务端注入」：400 `INVALID_ARG`——它读的是 `body.task_id`，得自己从 `task_link` 取。
- description 写成标题「sofagent 方法论」：Agent 匹配场景，不会因主题相关就加载。

## 5. 下一步读哪里

`README.md §2 Quickstart`（起服务、签 token、读队列）· `AGENTS.md`（`/v1` 端点表与错误码）。
