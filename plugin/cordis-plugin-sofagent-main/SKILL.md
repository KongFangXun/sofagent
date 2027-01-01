---
name: cordis-plugin-sofagent-main
slug: cordis-plugin-sofagent-main
version: 1.0.0
displayName: sofagent 主仓插件
description: 主仓工具集转发插件：需要读取对象、创建对象、交接、预检或拉待办清单时加载。只转发 MCP 壳 5 个工具入口，不代判本体对错，不含审批签署与退回。
summary: 转发 sofagent 主仓 MCP 5 工具的 cordis 插件。
tags:
  - sofagent
  - cordis
  - plugin
  - mcp
license: LicenseRef-MITNC-1.1
homepage: https://github.com/KongFangXun/sofagent
---

# cordis-plugin-sofagent-main

主仓工具集转发（seam: non-seam:tool-set）：把宿主侧调用转到主仓 MCP 壳的 5 个工具入口，不做本体对错判定。

## 1. 何时用

- 需要读取对象、创建对象、发起交接、预检或取待办清单时使用。
- 边界：只转发请求与回执；本体是否通过由主仓各工具判据决定，本插件不解释、不改写结论。
- 审批签署与退回不经过本插件或 MCP：由本人点击飞书带 nonce 审批卡完成。

## 2. 步骤

1. 选定工具：`get_object` / `create_object` / `handoff` / `precheck` / `todo`。
   `handoff` 只转发提交/交接（`verdict` 固定 `pass`，非 `pass` 值由下游 `-32602` 拒绝），不支持退回审批与签收；退回审批请本人点击飞书审批卡。
2. 经插件入口调用对应工具，参数按主仓 `apps/mcp/server.mjs` 各工具入参 schema 透传。
3. 取回信封：`ok` 为成功；`code` 为退出分类；`result` 为下游回执正文；`reason` 为失败时的错误信息。

## 3. 最小判据

- 工具名必须在 5 个工具清单内；清单外入口（含 `sign` / `reject`）不进插件面。
- `handoff` 带非 `pass` 的 `verdict`（含 `reject`、大小写变体）时不放行退回，透传下游 `-32602` 拒绝信封。
- 下游返回错误信封时，信封 `ok=false` 并保留错误输出，不假绿。
- 下游不可达、超时或异常时，返回不可达错误信封并在日志标注「未审」。

## 4. 反例

- 不在插件内补充业务规则、改写下游结论或替本体下通过/不通过判断。
- 不把下游超时或不可达记为成功；不调用清单外的主仓命令。

## 5. 故障行为

下游不可达、超时或进程异常时：插件返回 `ok:false` 错误信封（`DOWNSTREAM_UNAVAILABLE` / `DOWNSTREAM_ERROR` / `JSONRPC_ERROR`）并记录可见日志「未审」；
不崩进程、不伪造成功结果。插件不替宿主做放行或拦截，宿主侧动作由宿主决定（本仓未测宿主行为）。

## 6. 下一步读哪里

- 主仓 `apps/mcp/server.mjs` 工具路由与入参 schema；`apps/bridge/src/ports.mjs` 各工具字段表。
