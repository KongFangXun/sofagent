# CONTRIBUTING

谁能提什么、走哪条渠道、多久响应。

## 1. 反馈三类

| 类型 | 例 | 走哪 |
|---|---|---|
| 行为与读数 | 某条 `/v1` 路由的输出与 `AGENTS.md` §7 不符、`npm test` 末行读数对不上 | issue 标题写 `behaviour/<件名>`，附命令与末行读数 |
| 文档与导航 | 两版 `README` 照做跑不通、家族表与 `FAMILY.md` 仓名不一致 | issue 标题写 `docs/<件名>`，附原文与机械闸输出 |
| 仓规与许可 | `AGENTS.md` 红线硬线、`LICENSE` 与 `PATENTS` 条款疑问 | issue 标题写 `repo`，附条款原文 |

安全问题走 `SECURITY.md`，不进本仓三类反馈。

## 2. 采用版本与响应

采用版本：随本仓 v1.0.0 发布。响应人是本仓维护者（联系人），托管启用后走 issue；时限 3 / 10 个工作日。

## 3. 本地差异

- 本仓是产品主仓兼门面：`FAMILY.md` 是家族命名唯一源，改它按 `AGENTS.md` §4 走所有者批。
- `apps/` 外不装实现；文档改动只动 `ontology/` · `templates/` · `skill/` · `handbook/` · `changelog/` 与仓根两版 `README`。
- 四条硬线以 `AGENTS.md` §3 为正本，本件不复述。

## 4. 提交前自查

```sh
npm test                                    # 期望末行 20/20 绿 且 rc=0（缺邻仓前置则对应件未判并退 3）
npm run doctor -- --db .sofagent/console.db # 期望表数 14
```
