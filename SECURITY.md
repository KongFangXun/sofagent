# SECURITY

本仓 `apps/` 下全部子包（bridge/channel/channel-dsh/channel-feishu/cli/console/db/deploy/mcp/model-gateway）的安全策略。

## 1. 报告渠道

用 GitHub 私密漏洞报告，不要开公开 issue。入口：Security → Advisories → Report a vulnerability。
该功能须先在 Settings 启用；启用前本仓不接收漏洞报告。当前是否启用见仓库 Settings，本节不记录状态。

## 2. 响应时限

确认与评估分两档，时限按下表，均自报告提交时起算。本节只在 §1 的报告渠道启用后适用。

| 阶段 | 时限 |
|---|---|
| 确认收到 | 3 个工作日 |
| 初步评估 | 10 个工作日 |

## 3. 采用与差异

采用 GitHub 私密漏洞报告机制，无上游策略模板。
本地差异：只覆盖本仓 `apps/`；无发布制品。本仓不对外托管服务：`up` 起本地 Console HTTP（127.0.0.1），`--feishu` 开飞书回调面。首版无支持版本表，部署侧要求随正式支持版本补充。
联系人：本仓维护者，是唯一响应人；§1 渠道启用后经 GitHub 私密漏洞报告直达，无备用邮箱渠道。
