# 十四表骨架

签什么：写 `schema.sql` 前先定十四张表的主键与落点，再落 SQL；列定义以 `schema.sql` 为准，本件只占位，不复制列。
依据：`AGENTS.md` 硬线（目录各有职责）；四条必拒判据见 §4。
谁签：填表人落骨架，验收者按 §4 核四条必拒。

## 1. 用法

1. 把 §2 空表复制进 `schema.sql` 草稿，表名与主键不得改。
2. 列从 `apps/db/schema.sql` 逐列抄，抄一条勾一条。
3. 先写约束再写列：`UNIQUE` · `CHECK` 是判据，不是可选项。
4. 定游标：`PRAGMA user_version`，与 S1A 同名同法，一份迁移一步。
5. 落 `migrate` 与 `doctor` 后，用 `doctor` 对账，报十四张才算建成。

## 2. 骨架（空表）

| 表 | 主键 | 落什么 | 归属 |
|---|---|---|---|
| `domain` | `domain_id` | 域 | 主仓 |
| `org_node` | `org_id` | 组织快照（钉钉副本，不含 role） | 副本 |
| `role_grant` | (`org_id`, `domain_id`, `role`) | 谁在哪个域有什么权 | 主仓，不被 sync 覆盖 |
| `bot_binding` | `binding_id` | 某个人名下的哪个 bot | 主仓 |
| `session_link` | `dsh_session_id` | 会话绑到谁 | 主仓 |
| `task_link` | `dsh_session_id` | 会话与 S1A 任务的 1:1 | 主仓 |
| `seal_link` | `dsh_session_id` | seal 账本的 `seq` 区间 | 主仓 |
| `object_state` | `object_ref` | 件在谁手上、第几版（CAS 唯一落点） | 主仓 |
| `handoff_record` | `receipt_id` | 每次交接，含 `version_before` / `version_after` | 主仓本体 |
| `approval` | `approval_id` | 每次签字，含 `evidence_digest` | 主仓本体 |
| `identity` | (`im_source`, `im_userid`) | IM 身份 → 组织节点映射 | 主仓 |
| `nonce` | `nonce` | 一次性编号（卡片协议） | 主仓 |
| `reason_count` | (`domain_id`, `reason_code`) | 拒因计数（重启后仍在） | 主仓 |
| `memory_candidate` | `candidate_id` | 记忆候选（挂出处，提出即清零） | 主仓 |

**示例**：`handoff_record` 一行写成 `<receipt_id> · <object_ref> · <version_before> → <version_after>`；两个版本号必须在同一事务里比对，差一即回滚。

约束占位（照 `apps/db/schema.sql` 填）：

```sql
bot_binding:    UNIQUE(domain_id, bot_id)
                CHECK (status='draft' OR owner_org_id IS NOT NULL)
task_link:      UNIQUE(task_id)
object_state:   CHECK (version >= 0)
handoff_record: UNIQUE(seq) · UNIQUE(object_ref, version_before)
                CHECK (version_after = version_before + 1)
approval:       UNIQUE(target_kind, target_id, version_before, kind)
```

## 3. 反例

- 把 role 写进 `org_node`：下次同步就覆盖，越权查不出来。
- 只建八表：缺 `object_state` 没 CAS 落点；缺 `role_grant` 挡不住冒签；缺 `approval` 分不开待签与待改。
- 用视图代替 `org_node` 快照：视图跟源库一起漂，历史判定无法复现。
- 在 `apps/` 里放 `.md` 讲表：该目录判不出类型，`check-docs` 直接判不合格。

## 4. 内核四件怎么判

`apps/bridge/src/lib.mjs` 的 `getObject` · `handoff` · `sign` · `rejectApproval` 按本节判，四条必拒各有一条 L1 用例盯着。

- 交接（含退回）走 `handoff`；仅「通过并收口」走 `sign`。
- `handoff(reject)` 同事务多写一件：把该 task 的未决 `approval` 标 `reject`。
- `sign(accept)` 同事务两件：写 `approval.outcome` 与推进 `object_state`。
- CAS 顺序限定：先核调用方角色与域闸（bot 在册 · viewer 只读 · 域匹配），再比 `version`（CAS），最后比动作 · 持有者 · 去向。
- `from_kind` / `from_ref` 只从运行时 ctx 取，模型填的一律丢弃。

必拒四条，每条当场读出错误码与是否可重试：

| # | 情形 | 期望读数 |
|---|---|---|
| 1 | 传入版本 ≠ `object_state.version` | `STATE_CONFLICT`，`retryable=true`，带当前 holder |
| 2 | 版本已旧且去向也不合法 | 仍报 `STATE_CONFLICT`：CAS 先于业务校验 |
| 3 | 签字时版本已过期，或该版本已签过 | `STATE_CONFLICT`，同事务回滚 |
| 4 | `domain_id` 与对象不符 | 读 · 签 `DOMAIN_MISMATCH`；写 `handoff` 为 `PERMISSION_DENIED`（HTTP 面跨域 `object_ref` 走 404 `ANCHOR_NOT_FOUND`）；均不落账 |

退回另有一条硬约束：`verdict=reject` 时 `to` 只能是 `prev`，指定具体人报 `INVALID_ARG`。
