---
name: bot.sofagent
slug: bot-sofagent
version: 1.0.0
displayName: bot.sofagent 判据模板
description: 在 sofagent 主仓查看或维护 bot 采纳后判据的模板件时使用；运行时判据落 ./.sofagent/SKILL.md，本件只读、precheck 只读。
summary: bot 采纳后判据的模板件（只读）。
tags:
  - sofagent
  - bot
  - criteria
  - template
license: LicenseRef-MITNC-1.1
homepage: https://github.com/KongFangXun/sofagent
---

# bot.sofagent · 采纳写判据（M3 记忆闭环）

本文件是判据件的**模板**，随仓分发、只读：运行时判据落 `./.sofagent/SKILL.md`（或 `SOFAGENT_SKILLS_PATH` 指定路径），
只有核签人采纳才往运行时件加一行，机器只读它做 `precheck` 提示，从不写它；容量 ≤50 行，写满时淘汰最旧一条并把它退回候选池（不静默删）。
本件随本仓版本；入口是 `POST /v1/adopt`（采纳）与 `POST /v1/precheck`（只读提示）。

## 1. 何时用

- 要知道采纳后判据行长什么样（行格式、字段顺序、日期形态），照本件往运行时件加行。
- 要改模板本身（容量、行格式、淘汰口径）时，先读本件与 `AGENTS.md` 协议面。
- 不触发：要让一条候选真正落进运行时件（走 `POST /v1/adopt`，不经本件）；要机器写本件（从不写）。

## 2. 步骤

1. 定位运行时件：`SOFAGENT_SKILLS_PATH` 非空取它，否则 `./.sofagent/SKILL.md`（cwd 相对）；本模板不是运行时状态。
2. 核签人采纳：调 `POST /v1/adopt`，带 `candidate_id` 与可选 `field`（缺省「补齐材料」）。
3. 服务端按本件第 3 节行格式追加一行到运行时件；同 `reason_code` 已在 pending 则不重加。
4. 机器只读：`POST /v1/precheck` 带 `object_ref`（可选 `reason_code`）读运行时件，回 `required[]` 与 `capacity`，不写任何行。
5. 容量到 50 行：淘汰最旧一条退回候选池，回包 `evictions[]` 可追。

## 3. 最小判据

- 行格式逐字：`- [REASON_CODE] 须补 <字段/要求> · approval_id=<id> · <YYYY-MM-DD>`，一项不对机器读不出。
- 运行时件容量 ≤50 行；超出必出 `evicted`，不得静默删。
- 本模板逐字不变：任何运行时操作前后 sha256 一致（仓内回归逐字断言）。
- 采纳闸序：候选不存在先回 `ANCHOR_NOT_FOUND`；阈值只读 `SOFAGENT_CONFLICT_THRESHOLD`，未设 fail-closed 回 `MEMORY_GATE_BLOCKED`。
- `field` 不得含「 · 」、方括号、「approval_id=」、换行或控制字符，否则拒。
- 闸决拦即终结：`MEMORY_GATE_BLOCKED` 时候选 `status→rejected`，再 adopt 409 `STATE_CONFLICT`；阈值未设先设再调。

## 4. 反例

- 把本模板当运行时件直接加行：运行时读的是 `./.sofagent/SKILL.md`，本件改了对 precheck 无效。
- 手写一行漏 `approval_id=` 或日期用 `/` 分隔：机器按不合法行跳过，等于没采纳。
- 给 field 塞「 · 」或方括号：形态闸拒，不进闸决也不耗候选。

## 5. 采纳记录

<!-- 每行格式：- [REASON_CODE] 须补 <字段/要求> · approval_id=<id> · <YYYY-MM-DD> -->

## 6. 下一步读哪里

`README.md §2 Quickstart`（起服务与签 token）· `AGENTS.md` 协议面（`/v1/adopt` · `/v1/precheck` 入参与错误码）。
