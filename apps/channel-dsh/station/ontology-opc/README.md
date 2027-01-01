# OPC 六仓研发本体包

本目录装什么：面向 SOFA 六仓研发、发版与判据变更的 OPC 本体正本表、官方正本导出与主仓运行时 `export.json`。
怎么用：经主仓 `loadOntology` 加载运行时 `export.json` 供 console 与四账桥使用；正本表改动后用 `build-runtime.mjs` 确定性再生成。

## 1. 文件组成与目录归类

| 路径 | 作用 | 消费方 |
|---|---|---|
| `.ontology/`（六件 md） | 人读表格正本（README、objects、actions、bots、graph、verify） | `check-ontology.mjs` 与 `export.mjs` |
| `build-runtime.mjs` | 确定性编译脚本：调官方导出并生成运行时件，支持 `--out`、`--canonical-out`、`--check` | 施工与防漂移单测 |
| `canonical-export.json` | 官方 `sofagent-fdeing/tools/export.mjs` 原样导出的正本快照（固定 `--now`） | 留痕核对 `meta.source_digest` |
| `export.json` | 主仓运行时契约（`object_id` / `actions[]` / `transitions[]` / `reject_reasons`） | 主仓 `loadOntology` |

- 正本表放 `.ontology/` 隐藏子目录的原因：主仓 `STANDARD/docs-types.mjs` 的 `typeOf` 只认仓根 `ontology/` 或 `templates/` 前缀为 C2；
  嵌套目录下的非 README `.md` 会判「未归类」并触发 `check-docs` 检查命中，而文档收集器 `collect` 跳过点目录。
- 外层 `export.json` 由 `build-runtime.mjs` 生成：官方 `export.mjs` 的 `objects` 与 `source_digest` 叠加运行时共享动作参数与八码拒因；
  脚本内临时 `--state-dir` 与临时导出文件均放 `mktemp` 目录并在 `finally` 精确删除；固定 `--now 2026-12-30T00:00:00Z` 保证逐字节可复现。
- 共享动作 `object_id` 缺省为 `null`，对四个对象同时生效；`when` 与现生产逐字相同以保持 `rule_digest` 稳定。

## 2. 对象类型与标题前缀

| object_id | 业务含义 | 触发方式 |
|---|---|---|
| `dev-task` | 研发迭代任务（默认新票类型） | 标题无特殊前缀的新票 |
| `release-batch` | 版本发布批次（强制门禁不免检） | 标题以 `[发版]` 或 `[Release]`（不分大小写）开头 |
| `rule-change` | 判据与规则变更提案 | 标题以 `[判据]` 或 `[规则]` 开头，或 `reject-assets propose --create-draft` 建草稿 |
| `tech-dev` | 存量兼容类型 | 既有对象与旧 `rec.objectRef` 不动；规则同 `dev-task` |

四类对象共用状态集合 `["misrouted","draft","assigned","pending_sign","closed"]`，动作 ID 保持 `reroute`、`submit`、`reject`、`approve`：
`submit` 去向 `orgs=["u1","u2"]` 与生产一致、`from_states=["assigned","draft"]`；`reroute` 的 `from_states=["misrouted","draft"]`。
`reject` 去向空、`sign:false`、`from_states=["pending_sign"]`；`submit` 与 `reroute` 不含该状态，退回唯一命中 `reject`。
`approve` 为 `sign:true` 只能走 `sign`。

上游已知边界：内核 `lib.mjs` 的 `rejectApproval` 以 `a.to?.bots`/`a.to?.orgs` 判去向空，而归一化后的动作只有 `to_bots`/`to_orgs`，
故非签字动作在该判据下均视为去向空，`pending_sign` 下靠前序 `submit`/`reroute` 不含该状态保证唯一命中 `reject`。
`assigned` 状态含在 `submit.from_states` 内，存在匹配到 `submit` 的歧义，因此本本体收窄 `reject` 只在 `pending_sign` 退回，
桥自身也不在非 `pending_sign` 状态调用退回动作。

## 3. 校验与再生成

```bash
node apps/channel-dsh/station/ontology-opc/build-runtime.mjs
node apps/channel-dsh/station/ontology-opc/build-runtime.mjs --check
R="$PWD/apps/channel-dsh/station/ontology-opc/.ontology"
node <fdeing>/tools/check-ontology.mjs --root "$R" --state-dir "$(mktemp -d)"
```

`build-runtime.mjs` 不传路径参数时写本目录 `export.json` 与 `canonical-export.json`；传 `--out` 时只写指定路径（`--canonical-out` 另指定正本快照路径）。
`--check` 只比对不写盘，任一文件漂移退出码为 1。

## 4. 八个退回原因码（`reject_reasons` 闭集）

| code | 中文说明 | 典型来源 |
|---|---|---|
| `TESTS_FAIL` | 测试未通过 | 代码硬门禁 rc≠0 |
| `REVIEW_FAIL` | 代码审查未通过 | 评审退回 |
| `DOC_DRIFT` | 文档与实现漂移 | 文档一致性核对 |
| `SCOPE_OUT` | 超出任务范围 | 越范围改动退回 |
| `WIRING_UNREG` | 接线未注册或未挂载 | 端口/路由/插件未接 |
| `ONTO_CONFLICT` | 本体或规则冲突 | `rule-change` 七门未过 |
| `NEED_PROOF` | 缺少可复核证据 | 缺目标参数或证据 |
| `SIGNER_REJECTED` | 签字人拒绝（通用/未细分） | 飞书卡片「拒绝」按钮固定码 |

卡片按钮依赖 `SIGNER_REJECTED` 在闭集内；细分原因由 `reject-assets.mjs reject --code ...` 或事后 `label` 补标沉淀。
