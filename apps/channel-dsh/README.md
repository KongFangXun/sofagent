# channel-dsh · DSH 宿主旁路转发与四账桥接

本目录是主仓与 DSH super agent 之间的旁路适配包，负责旁路转发飞书回调与同步四账，不修改 DSH 任何文件。

## 1. 定位

- `src/forward.mjs`：把 lark-cli 事件总线的两类飞书事件旁路 POST 到主仓 `POST /feishu/host-event`——只转「我认
`<domain>/<ref> <nonce>`」文本与卡片按钮点击；凭据只读 env `SOFAGENT_HOST_TOKEN`。DSH 停了它重启，它停了 DSH 照跑。
- 转发器 bus 目录只读 env `LARK_BUS_DIR`（无缺省值：路径含部署方 lark-cli 配置目录与 App ID，属现场事实不进仓）；未设则心跳
  不读 `bus.pid` / `bus.log`（仍探 `event status`，少一层日志兜底），也不按 `bus.pid` 回落 TERM。
- `src/ledger-bridge.mjs`：四账桥接守护，只读轮询 DSH `orchestrator.sqlite` 把 ticket 同步进四账；对 DSH 零侵入，对主仓不裸
INSERT。

## 2. 入口与上手

- 飞书旁路入口：`node apps/channel-dsh/src/forward.mjs`（部署用 systemd 单元 `dsh-feishu-forward.service`）。
- 四账桥接入口：`node apps/channel-dsh/src/ledger-bridge.mjs --daemon`（部署用 `station-ledger-bridge.service`，
可用 `--once` 跑单轮自检）。
- 运行测试：`node --test apps/channel-dsh/test/ledger-bridge.test.mjs`。

## 3. 四账映射与写口边界

- 会话锚：`dsh_session_id = worker-<ticket.id>`，由主仓 `handoff` 写入 `task_link`（一票一锚，重试 Assignment 锚不漂）。
- 身份桥：`ticket.mandate.actor{source,id}` 查主仓 `identity`（含退役列与闭集；个人微信 `wechat` 不在闭集天然拒办）。未命中拒办；命中但无
`signer/admin` 授权（如观察者）不建主仓任务，不 fallback 代建。
- 产物指针：`object_ref` 取 `execution.directory`（被他票占用时加票号短缀防撞）；`tasks.result` 写 `execution_directory` /
`pr` / `summary` 三键（PR 取 `follows[].thread`）。
- 写出口纪律：s1a `tasks` 只经 s1a `task-writer.js`（`createTask` / `transition` / `setResult`）；主仓
`object_state` / `handoff_record` / `task_link` / `approval` 只经 `createObject` / `handoff`（含 CAS、
本体动作与 `ports.gate.check` 门控）。
- 门控 task 现象：主仓 `ports.mjs` 的 `gate` cli 档会按 `idempotency_key = ctx.task_id` 自动 `s1a task ensure`
一条门控执行 task，与桥建的 `owner = org_id` 业务 task 并存属正常设计。
- 不代签：报告完成后 `submit` 起未决 `approval`（`outcome = null`）等人真签，由主仓 `sign` 落 seal 链；首次同步已结束的存量票不
`submit`（不造历史未决待签）；人停落 s1a `cancelled`。
