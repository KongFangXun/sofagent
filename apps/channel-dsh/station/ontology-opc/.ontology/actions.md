# OPC 六仓研发本体动作件

本件定义四类对象共用的四类业务动作（改道、送审、退回、签收），`when` 文案与现生产运行时导出逐字一致以保持 `rule_digest` 连续。
运行时编译产物的四个共享动作 `object_id` 为空，对四类对象同时生效。

## 1. 用法

每条动作声明准入条件 `when` 与裸状态效果；硬门禁命令检查由桥在 `submit` 前真实执行，不过门不调本表的送审动作。

## 2. 动作表

| 动作 | 作用对象 | when | 效果（改什么并写回哪） | 谁有权批 | 出错谁兜 |
|---|---|---|---|---|---|
| 技术改道 | tech-dev | 工单 category_mismatch=True 时改派到三线 | tech-dev状态改为assigned | 持 signer 或 admin 授权的发起人 | 主仓 CAS 与门控拒办回滚 |
| 技术送审 | tech-dev | 处理完成且发票齐全时提交签字 | tech-dev状态改为pending_sign | 本体登记的验收组织持有人 | 硬门禁不过不发起送审 |
| 技术退回 | tech-dev | 判据不成立或缺件时退回上一环 | tech-dev状态改为assigned | 当前待签签字人本人 | 拒因码越闭集即拒并回滚 |
| 技术签收 | tech-dev | 签字人确认结论 | tech-dev状态改为closed | 持 signer 或 admin 授权的签字人本人 | 自签自或版本过期拒办回滚 |
| 迭代改道 | dev-task | 工单 category_mismatch=True 时改派到三线 | dev-task状态改为assigned | 持 signer 或 admin 授权的发起人 | 主仓 CAS 与门控拒办回滚 |
| 迭代送审 | dev-task | 处理完成且发票齐全时提交签字 | dev-task状态改为pending_sign | 本体登记的验收组织持有人 | 硬门禁不过不发起送审 |
| 迭代退回 | dev-task | 判据不成立或缺件时退回上一环 | dev-task状态改为assigned | 当前待签签字人本人 | 拒因码越闭集即拒并回滚 |
| 迭代签收 | dev-task | 签字人确认结论 | dev-task状态改为closed | 持 signer 或 admin 授权的签字人本人 | 自签自或版本过期拒办回滚 |
| 批次改道 | release-batch | 工单 category_mismatch=True 时改派到三线 | release-batch状态改为assigned | 持 signer 或 admin 授权的发起人 | 主仓 CAS 与门控拒办回滚 |
| 批次送审 | release-batch | 处理完成且发票齐全时提交签字 | release-batch状态改为pending_sign | 本体登记的验收组织持有人 | 发版硬门禁 fail-closed 拦截 |
| 批次退回 | release-batch | 判据不成立或缺件时退回上一环 | release-batch状态改为assigned | 当前待签签字人本人 | 拒因码越闭集即拒并回滚 |
| 批次签收 | release-batch | 签字人确认结论 | release-batch状态改为closed | 持 signer 或 admin 授权的签字人本人 | 自签自或版本过期拒办回滚 |
| 判据改道 | rule-change | 工单 category_mismatch=True 时改派到三线 | rule-change状态改为assigned | 持 signer 或 admin 授权的发起人 | 主仓 CAS 与门控拒办回滚 |
| 判据送审 | rule-change | 处理完成且发票齐全时提交签字 | rule-change状态改为pending_sign | 本体登记的验收组织持有人 | 本体校验不过 fail-closed 拦截 |
| 判据退回 | rule-change | 判据不成立或缺件时退回上一环 | rule-change状态改为assigned | 当前待签签字人本人 | 拒因码越闭集即拒并回滚 |
| 判据签收 | rule-change | 签字人确认结论 | rule-change状态改为closed | 持 signer 或 admin 授权的签字人本人 | 自签自或版本过期拒办回滚 |

## 3. 全局约束

| 约束 | 管什么 | 怎么执行 |
|---|---|---|
| 送审前硬门禁 | 代码测试、发版检查与本体七门校验 | 桥真实执行命令；fail 时不 submit、不发审批卡，按游标指纹限次重派或转 blocked |
| CAS 先于动作 | expected_version 必须等于当前对象版本 | 由主仓 `handoff` 内核统一校验，版本不符整步回滚 |
| 退回闭集 | reason_code 必须在本体 `reject_reasons` 八码闭集内 | 内核 `reasonCodeProblem` fail-closed；`SIGNER_REJECTED` 仅作卡片快捷兜底 |

## 4. 反例

- 报告自称测试全过但目录无测试配置：`release-batch` 仍判 fail 拦截，绝不编造 pass。
- 纯问答只读票目录无改动：标 `skipped_readonly` 并如实写「只读任务免代码门禁」，不写成测试通过。
- 桥自动代老板退回：禁止；`reject` 只由人经官方 `/v1/reject` 或卡片按钮触发。
