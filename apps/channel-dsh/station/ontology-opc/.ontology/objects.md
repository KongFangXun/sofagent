# OPC 六仓研发本体对象件

本件定义服务 SOFA 六仓研发、发版与判据变更的四类对象；`tech-dev` 为存量兼容对象，规则与 `dev-task` 一致。
机读表头与 `templates/objects.md` 逐字一致；状态名直接采用主仓运行时五态。

## 1. 用法

候选表定对象，属性表只列身份与决策两档，状态表覆盖四类对象的同一组五态，关系表声明跨对象约束。
硬门禁是否放行的证据在送审摘要与 s1a result.gate 中留痕，不在状态表另造门禁档位。

## 2. 对象候选表

| 候选名称 | 业务定义 | 真实实例 | 来源系统 | 状态与动作 | 负责人 |
|---|---|---|---|---|---|
| tech-dev | 存量技术开发任务（兼容既有对象类型） | `object_state` 中 `object_type='tech-dev'` 的一行 | 主仓对象账 | misrouted · draft · assigned · pending_sign · closed；改派、送审、退回、签收 | 域所有者 |
| dev-task | 研发迭代任务（日常开发、修复与优化） | 标题无特殊前缀的新研发票据对应 `object_state` 行 | 主仓对象账 | misrouted · draft · assigned · pending_sign · closed；改派、送审、退回、签收 | 域所有者 |
| release-batch | 版本发布批次（发版前全量门禁） | 标题以 `[发版]` 或 `[Release]` 开头的票据对应行 | 主仓对象账 | misrouted · draft · assigned · pending_sign · closed；批次改派、批次送审、批次退回、批次签收 | 发布负责人角色 |
| rule-change | 判据与规则变更提案（改门控判据或本体） | 标题以 `[判据]` 或 `[规则]` 开头或工具草稿对应行 | 主仓对象账 | misrouted · draft · assigned · pending_sign · closed；判据改派、判据送审、判据退回、判据签收 | 域所有者 |

## 3. 属性表

| 对象 | 属性名 | 类别 | 含义 | 来源与刷新 | 负责人 |
|---|---|---|---|---|---|
| tech-dev | object_ref | 身份 | 对象锚点，全局唯一 | 建单时写入 · 不变 | 域所有者 |
| dev-task | object_ref | 身份 | 研发任务锚点，全局唯一 | 建单时写入 · 不变 | 域所有者 |
| release-batch | object_ref | 身份 | 发版批次锚点，全局唯一 | 建单时写入 · 不变 | 发布负责人角色 |
| rule-change | object_ref | 身份 | 判据提案锚点，全局唯一 | 建单时写入 · 不变 | 域所有者 |
| dev-task | gate_status | 决策 | 最近一次送审硬门禁状态（pass/fail/skipped_readonly） | s1a result.gate · 每次门禁刷新 | 域所有者 |
| release-batch | gate_status | 决策 | 发版门禁状态，fail 时禁止送签 | s1a result.gate · 每次门禁刷新 | 发布负责人角色 |
| rule-change | gate_status | 决策 | 本体校验门禁状态，fail 时禁止送签 | s1a result.gate · 每次门禁刷新 | 域所有者 |
| tech-dev | gate_status | 决策 | 兼容对象的最近一次门禁状态 | s1a result.gate · 每次门禁刷新 | 域所有者 |

## 4. 系统绑定表

| 本体对象ID | 来源系统 | 取数端点 | 外部主键 | 字段映射 | 刷新方式 |
|---|---|---|---|---|---|
| main:tech-dev | 主仓对象账 | 查询 · `SELECT state,version FROM object_state WHERE object_ref=?` | object_ref | `state`→当前状态 · `version`→CAS 版本 | 拉 · 每次交接同事务写回 |
| main:dev-task | 主仓对象账 | 查询 · `SELECT state,version FROM object_state WHERE object_ref=?` | object_ref | `state`→当前状态 · `version`→CAS 版本 | 拉 · 每次交接同事务写回 |
| main:release-batch | 主仓对象账 | 查询 · `SELECT state,version FROM object_state WHERE object_ref=?` | object_ref | `state`→当前状态 · `version`→CAS 版本 | 拉 · 每次交接同事务写回 |
| main:rule-change | 主仓对象账 | 查询 · `SELECT state,version FROM object_state WHERE object_ref=?` | object_ref | `state`→当前状态 · `version`→CAS 版本 | 拉 · 每次交接同事务写回 |

## 5. 状态表

| 对象 | 状态 | 谁能改到这一状态 | 改完写回哪 | 能否回退 |
|---|---|---|---|---|
| tech-dev | misrouted | 初始态（入口分流标记） | 主仓 object_state | 可改派 |
| tech-dev | draft | 初始态（createObject 建单） | 主仓 object_state | 可改派或送审 |
| tech-dev | assigned | 改派或退回动作 | 主仓 object_state | 可送审或退回 |
| tech-dev | pending_sign | 送审动作 | 主仓 object_state | 可退回上一环 |
| tech-dev | closed | 签字人签收动作 | 主仓 object_state | 不可回退 |
| dev-task | misrouted | 初始态（入口分流标记） | 主仓 object_state | 可改派 |
| dev-task | draft | 初始态（createObject 建单） | 主仓 object_state | 可改派或送审 |
| dev-task | assigned | 改派或退回动作 | 主仓 object_state | 可送审或退回 |
| dev-task | pending_sign | 送审动作 | 主仓 object_state | 可退回上一环 |
| dev-task | closed | 签字人签收动作 | 主仓 object_state | 不可回退 |
| release-batch | misrouted | 初始态（入口分流标记） | 主仓 object_state | 可改派 |
| release-batch | draft | 初始态（createObject 建单） | 主仓 object_state | 可改派或送审 |
| release-batch | assigned | 改派或退回动作 | 主仓 object_state | 可送审或退回 |
| release-batch | pending_sign | 送审动作 | 主仓 object_state | 可退回上一环 |
| release-batch | closed | 签字人签收动作 | 主仓 object_state | 不可回退 |
| rule-change | misrouted | 初始态（入口分流标记） | 主仓 object_state | 可改派 |
| rule-change | draft | 初始态（createObject 建单） | 主仓 object_state | 可改派或送审 |
| rule-change | assigned | 改派或退回动作 | 主仓 object_state | 可送审或退回 |
| rule-change | pending_sign | 送审动作 | 主仓 object_state | 可退回上一环 |
| rule-change | closed | 签字人签收动作 | 主仓 object_state | 不可回退 |

## 6. 关系表

| 关系名 | 从 | 到 | 含义 | 是否双向可查 | 谁维护 |
|---|---|---|---|---|---|
| 归属批次 | dev-task | release-batch | 研发迭代任务归入发版批次统一验门禁 | 是 | 发布负责人角色 |
| 判据约束 | rule-change | dev-task | 判据提案签收生效后约束研发送审口径 | 是 | 域所有者 |
| 类型兼容 | tech-dev | dev-task | 存量 tech-dev 沿用 dev-task 同一组状态与门禁 | 否 | 域所有者 |
