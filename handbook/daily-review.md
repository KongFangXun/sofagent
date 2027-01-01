# 常驻任务：用 DSH Schedule 做每日 fresh-eyes review

把「每天定时开一票 → 独立审查 → 修复 → 复核 → 报告」接成常驻任务。调度用 DSH 宿主自带的 Schedule，开票走主仓既有的 agent-http `/trigger`，不新增调度器代码。

## 1. 适用

- 适用：每日一次、单轮上限的审查类任务（fresh-eyes review、文档巡检等），要四账 + 硬门禁 + 人签闭环。
- 不适用：需要持续循环的任务——单轮封顶、复核失败即停并交人裁，禁止自动开第二轮。
- 前置：DSH superagent profile 已挂 `@deepseek-ai/dsh-schedule` 与 `tool-schedule`（宿主默认含）；
  agent-http source 已启用（见 `air-station-dsh-config.md` §4）。

## 2. 步骤

1. 写工单提示词：范围（审哪些仓或目录）、角色流程（fresh-eyes 审查 → 施工修复 → fresh-eyes 复核一次 → 汇总）、
   硬上限（每天一票、审查上下文上限、不做第二轮、不 push 不 merge 不代签）、报告格式（标题 / 摘要 / 正文）。
2. 写开单脚本：从 agent-http 令牌环境文件取 token，`POST http://127.0.0.1:13091/trigger`，
   `request_id` 按日期幂等（如 `daily-fresh-eyes-YYYY-MM-DD`），body 带 `text` / `title` / `request_id`。
3. 建 DSH Schedule：`daily` 规则（本地时刻 + IANA 时区，如 `03:00:00` + `Asia/Shanghai`），目标 `new`（每次投递新建会话），prompt 只写「执行开单脚本并原样回复输出」。
4. 报告双路：审批卡（门禁过、送审后发，需人签）；无签字日报走 `apps/channel-dsh/station/report-push.mjs`
   （复用脱敏 + EGRESS 文本通道，群 ID 取自 `STATION_REPORT_CHAT_ID`；超 1500 字自动按换行切块逐条发，回执见 `chunks`/`messageIds`）。
5. 留存：报告按时间戳归档（如 `<REPORT_DIR>/daily-reports/<YYYY-MM-DD-HHMM>.txt`），最新一份另存，供按日 / 第 N 份查询取回。
6. 首跑后按 Langfuse 的 trace 用量再定 token 上限，不凭估算写死阈值。

## 3. 失败形态

| 现象 | 根因 | 修法 |
|---|---|---|
| 定时点无票 | Schedule 未加载或 prompt 未执行 | 查宿主日志与 schedule 存储；prompt 只留一条命令并原样回显 |
| 票建了但只回一句 | 提示词被当成闲聊（无交付物） | 提示词写明交付物与「完成后调用 orchestrator_report」；纯闲聊票由 K-14 分流 |
| 一轮跑成多轮烧 token | 提示词没有轮次硬上限 | 写明审查上下文上限、复核一次封顶、失败即停 |
| 报告没到飞书 | 群 ID 未配或 EGRESS 拦截 | 配 `STATION_REPORT_CHAT_ID`（`oc_` 开头）；查 `report-push.mjs` 回执的 `code` |

## 4. 模板

- 团队技能模板（`daily-report`）：`templates/daily-report-skill.md`（占位符替换后经 superagent prompts 配置写入，不落仓内运行态）。
- 工单提示词骨架：见 §2 步骤 1 的四段（范围 / 流程 / 硬上限 / 报告格式）。

## 5. 边界

- 不自研调度器：定时归 DSH Schedule，开票归既有 `/trigger`，主仓只做四账、门禁、审批与报告通道。
- 不改 DSH 源码：技能经引擎 prompts 配置写入；schedule 存宿主存储。
- 实例配置（群 ID、站点路径、令牌文件）不进开源仓，只留站点侧文档。
