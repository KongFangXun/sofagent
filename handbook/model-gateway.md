# 模型网关（model-gateway）部署与配置说明

本文说明主仓 `apps/model-gateway/` 回环网关的部署、provider 配置、脱敏与审计口径。

## 1. 定位与组件

网关是 DSH 主模型与 s1a 门控判定件调用的统一出域点，只监听回环 `127.0.0.1:13099`。

| 件 | 职责 |
|---|---|
| `server.mjs` | HTTP 服务入口，路由、限流、装配审计 |
| `providers.mjs` | provider 适配层，三种 kind 闭集 |
| `redact.mjs` | 请求消息脱敏，占位保留语义槽位 |
| `limit.mjs` | rpm 滑动窗与并发限流闸 |
| `audit.mjs` | Langfuse span 与 seal record 两处审计 |
| `config.schema.json` | 配置 JSON Schema 与闭集约束 |

本地 provider 与云端 provider 走同一代理路径、同一脱敏限流审计；按部署方配置切换。

## 2. 部署步骤

1. 在 station 安装目录放置 `apps/model-gateway/` 整目录与配置文件 `/etc/sofagent/model-gateway.json`。
2. 由 `install.sh` 生成 `sofagent-model-gateway.service`，`DynamicUser=yes` 以低权身份运行。
3. 环境变量写入 `/etc/sofagent/env`：`SOFAGENT_MODEL_GATEWAY_URL` 指向回环网关。
4. 云端 key 经 `apiKeyEnv` 指定的变量名注入，不写进配置文件。
5. 启动服务后用 A-09 验收行核对网关 active 且回环地址已配置。

## 3. Provider 配置

配置文件形状见 `config.schema.json`：`default` 必填且须在 `providers` 内。

`fallback` 可选，须在 `providers` 内且不等于 `default`。

| 字段 | 说明 |
|---|---|
| `kind` | `openai-compat` · `local-s1m` · `local-http` 三值闭集 |
| `protocol` | `openai`（默认，OpenAI 形，请求体重写 `{model, messages}`，非流式回包取 `choices[0].message.content`；入站 `stream:true` 时上行带 `stream:true` 并原样转发上游 SSE 事件流）· `systemone`（System One 形，请求体透传 `{model, state, questions}`，回包 `answers` 等正文字段透传）；缺省按 `openai` |
| `baseUrl` | provider 端点地址 |
| `model` | 下发给 provider 的模型名 |
| `apiKeyEnv` | 云端 provider 的 key 环境变量名，不存值 |
| `rateLimit.rpm` | 60s 滑动窗最大请求数，正整数 |
| `rateLimit.concurrency` | 在途并发上限，正整数 |

`openai-compat` 缺 key 或环境变量为空时抛 `PROVIDER_KEY_MISSING`。

`local-s1m` 与 `local-http` 不带鉴权头。

指向 System One 上游（如 `https://ai.gitee.com/v1/systemone`）的 provider 须显式 `"protocol": "systemone"`；
缺省 `openai` 会把 System One 体重写成 `{model, messages}`，上游回 400「缺少必填字段 questions」。

路由规则：`POST /v1/<provider-id>` 的首段若在 `providers` 内则命中该 provider，否则回退 `default`。

`openai` 形上行体只带白名单键：`messages`（脱敏后）、`tools`、`tool_choice`、`tool_stream`、
`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`stream_options`、
`frequency_penalty`、`presence_penalty`；其余入参键不进上行体。

非流式回包在既有信封（`provider/model/content/usage/redacted`）之外，原样带出上游
`message`（含 `tool_calls`、`role`）、`finish_reason` 与 `choices` 数组，不剥离工具调用结构。

入站 `stream:true` 时网关不缓冲整包：上游 `data: {...}` 行与 `data: [DONE]` 按行原样转发，
流末 `usage`（`chunk.usage` 或 `choice.usage`）采集进审计；客户端断开即中止上游请求。
流式分支同样经过限流、脱敏与两处审计落点，审计面仍不落 prompt/completion 正文。

## 4. 脱敏规则来源

出网副本先过 `redact.mjs`，入参不改；规则逐字复制、不新造，亦不跨仓 import s1a 模块。

- 密钥类规则复制自 `outbound-guard.mjs:73-81`：`[REDACTED_KEY]` · `[REDACTED_TOKEN]` · `[REDACTED]`。
- 五类 PII 正则复制自 s1a `src/gate/sanitize/types.js:11-17`。
- 占位词：身份证 `[ID]` · 案号 `[CASE]` · 邮箱 `[EMAIL]` · 银行卡 `[CARD]` · 手机号 `[PHONE]`。
- 赋值类触发词：`secret` · `token` · `password` · `api[-_]?key`，覆盖 `apiKey` / `api-key` / `api_key` / `apikey` 变体。

脱敏槽位为 `messages[].content` 及 `tool_calls` / `function_call` 整键深度遍历，其它键原样；
二次脱敏计数为 0，数组/对象递归遍历，number/null 等非文本值原样保留。
脱敏只作用于文本：`tool_calls.arguments` 字符串内的占位替换不改动括号/引号结构，替换后仍为合法 JSON。
`systemone` 形额外对 `state` / `questions` 内任意字符串字段深度脱敏（同规则遍历嵌套对象与数组）。

## 5. 审计两处落点

每次代理调用落两处审计，均不记 prompt 与 completion 正文。

1. Langfuse `GENERATION` span：直 POST `<LANGFUSE_BASE_URL>/api/public/ingestion`，不经 `buildBridgeSpans`。
2. span 只带 `name` · `model` · `usage` · `metadata.trace_id/provider/redacted`，无正文字段。
3. seal `record --event`：契约键闭集 `surface` · `action` · `subject` · `verdict` · `detail`。
4. `detail` 为 `{ provider, model, prompt_tokens, completion_tokens, redacted, trace_id }` 的 JSON 串。

`LANGFUSE_BASE_URL` 或缺 `SOFAGENT_SEAL_BIN` 时对应落点跳过并告警，不阻断代理主流程。

## 6. A-09 验收口径

A-09 认定主推理与门控判定出域 100% 经网关：服务 active 且 `SOFAGENT_MODEL_GATEWAY_URL` 非空。

`ss -tnp` 核 DSH 与 s1a 进程无直连外网 443；检出直连 443 回 FAIL。

网关关（服务非 active 或地址空）时 A-09 回「部分通过」。

## 7. 失败形态与错法

| 失败形态 | 处置 |
|---|---|
| 配置非法（kind 闭集外 / default 缺省 / fallback 重复） | 拒启，退出码 2，先修配置文件 |
| 云端 provider 缺 key | 补 `apiKeyEnv` 对应环境变量，勿把 key 写进配置文件 |
| 限流超限 | 回 429 带 `Retry-After` 整数秒，客户端退避重试 |
| provider 不可达或 5xx 且配了 fallback | 降级到 fallback；未配 fallback 回 503 |
| provider 回 4xx（429/401 等） | 透传同状态码，不降级 fallback；429 原样带上游 Retry-After |
| provider 回包非 JSON | 回 502，先核 provider 端点与回包形状 |
| 上游流式中段断流 / 客户端中止 | 中继收口并中止上游，不再改状态码；审计按已采集 usage 落链 |

反例：不要写明文 key，不要把 prompt 正文塞进审计 `detail`，不要绑 `0.0.0.0`。

## 8. 回滚

回滚时先停 `sofagent-model-gateway.service`，把 DSH 与 s1a 端点指回改前直连配置。

网关目录与配置随版本替换，不留旁路出域点。
