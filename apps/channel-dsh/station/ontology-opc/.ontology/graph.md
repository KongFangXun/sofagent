# OPC 六仓研发业务图

节点为四类研发与治理对象，边为归属、约束与兼容关系，状态取主仓统一五态。

## 1. 最小决策网

本图只回答一个问题：一张研发交付件如何在对象、批次与判据约束下进入待签或退回上一环。

## 2. 元素行表

| 类 | 内容 | 指回 |
|---|---|---|
| 节点 | tech-dev | objects#对象候选表/tech-dev |
| 节点 | dev-task | objects#对象候选表/dev-task |
| 节点 | release-batch | objects#对象候选表/release-batch |
| 节点 | rule-change | objects#对象候选表/rule-change |
| 边 | dev-task → release-batch（归属批次） | objects#关系表/归属批次 |
| 边 | rule-change → dev-task（判据约束） | objects#关系表/判据约束 |
| 边 | tech-dev → dev-task（类型兼容） | objects#关系表/类型兼容 |
| 状态 | tech-dev 在 assigned 待改派后交付 | objects#状态表/tech-dev·assigned |
| 状态 | dev-task 在 pending_sign 待签 | objects#状态表/dev-task·pending_sign |
| 状态 | release-batch 在 pending_sign 待签 | objects#状态表/release-batch·pending_sign |
| 状态 | rule-change 在 closed 已生效 | objects#状态表/rule-change·closed |
| 规则 | 迭代送审 when | actions#动作表/迭代送审·when |
| 规则 | 批次送审 when | actions#动作表/批次送审·when |
| 规则 | 判据送审 when | actions#动作表/判据送审·when |
| 动作 | 迭代送审 | actions#动作表/迭代送审 |
| 动作 | 迭代退回 | actions#动作表/迭代退回 |
| 动作 | 批次签收 | actions#动作表/批次签收 |
