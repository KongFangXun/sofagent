<p align="center">
  <img src="./sofagent.png" alt="sofagent logo" width="120" />
</p>

# sofagent

组织图上的 bot 作业系统：每单业务在图上走，走到谁那里卡住、谁签的字，一屏看得见。[English](README.md)

## 1. 定位

sofagent 家族的产品主仓：Console + 治理内核（四账、审批、审计），兼家族门面，管命名、红线与导航。
围绕 S1A 产品本体，消费 S1M 判定件，落 SEAL 签章。只做五件：读外部、认身份、发起交接、落账、呈现。
Console 给组织看 bot 队伍的作业面：在跑什么、卡在哪、谁该签字、花了多少、干得好不好。给谁用：在组织图上跑 bot 作业的团队与 agent。

DSH（DeepSeek Harness Super Agent）是第一宿主，也是唯一带四账回流的宿主。任一 MCP 客户端直连 `127.0.0.1:13094/mcp`
（`handbook/mcp-client-onboarding.md`）；不接 DSH 时四账、Console、MCP 壳、CLI 与飞书审批卡独立可跑。
其他宿主的回流桥不在本仓范围，按 `apps/channel-dsh/` 自行实现。

## 2. 怎么跑
> 完整安装（六仓 clone、接 DSH / 飞书 / 其他 agent）见 [handbook/install-guide.md](handbook/install-guide.md)。

在仓根执行，需要 Node >= 22：

```sh
export SOFAGENT_TOKEN_SECRET="$(openssl rand -hex 32)"
export SOFAGENT_SEAL_BIN="<path-to-sofagent-seal>/dist/cli.js"
npm run seed
npm run up
```

`npm run up` 在前台起 Console，监听 `127.0.0.1:8787`（`--port <n>` 可改）；Ctrl-C 停。
先把 `<path-to-sofagent-seal>` 换成本机 `sofagent-seal` 构建目录（先在其目录跑 `npm run build`）。
账本路径与 `accept-no-seal` 恢复见 [handbook/install-guide.md](handbook/install-guide.md) §3。默认形态：`ticket` 夹具本体，门控 `stub`，
派发 `mock`（未接真 DSH）；运行时本体导出用 `--ontology <路径>` 指定（样例 `tech-dev`/`legacy`）。接真 DSH（成 Team Bot）：
见 [handbook/air-station-dsh-config.md](handbook/air-station-dsh-config.md)。

换一个终端，用同一个 secret 签 token 并读待办：

```sh
export SOFAGENT_TOKEN_SECRET="<与上面相同的值>"
TOKEN="$(node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1)"
curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'
```

- `npm test`——全量回归（CLI 二十件串跑 `20/20 绿` + 其余套件）；须先设 `SOFAGENT_SEAL_BIN` 与 `SOFAGENT_FDEING_EXPORT`，缺前置未判退 `3`。
  `npm run doctor -- --db .sofagent/console.db`——检查十四张表。
- MCP 客户端与 DSH 接入：[handbook/mcp-client-onboarding.md](handbook/mcp-client-onboarding.md) ·
  [handbook/air-station-dsh-config.md](handbook/air-station-dsh-config.md)。协议与演示夹具：[`AGENTS.md`](AGENTS.md)。

## 3. 家族位

| 仓 | 角色 | 入口 |
|---|---|---|
| `sofagent` | 产品主仓（Console + 治理内核）兼门面 | [GitHub](https://github.com/KongFangXun/sofagent) |
| `sofagent-s1a` | S1A 产品本体：任务账本、触发面、门控层 | [GitHub](https://github.com/KongFangXun/sofagent-s1a) |
| `sofagent-seal` | SEAL 签章层：拦 + 记 | [GitHub](https://github.com/KongFangXun/sofagent-seal) |
| `sofagent-s1m` | 判定件发布 | [GitHub](https://github.com/KongFangXun/sofagent-s1m) |
| `sofagent-ratchet` | 循环治理协议 | [GitHub](https://github.com/KongFangXun/sofagent-ratchet) |
| `sofagent-fdeing` | 方法论与判据基准 | [GitHub](https://github.com/KongFangXun/sofagent-fdeing) |

S1A = S1M + SEAL；FDEing 是方法论，RATCHET 是驱动者，均非加数。仓名与边界以 [`FAMILY.md`](FAMILY.md) 为准。

## 4. 下一步

- 第一次进仓，或代理入口：从 [`AGENTS.md`](AGENTS.md) 开始。
- 找一个能力：在 [`FAMILY.md`](FAMILY.md) 找归属仓。
- 版本说明：[`changelog/v1/v1.0.0.md`](changelog/v1/v1.0.0.md)。安全报告：[`SECURITY.md`](SECURITY.md)。
  贡献指南：[`CONTRIBUTING.md`](CONTRIBUTING.md)。行为准则：[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
- 实操与排坑手册：[skill/sofagent/SKILL.md](skill/sofagent/SKILL.md)；空白模板：[templates/README.md](templates/README.md)。

MITNC-1.1 许可（源码开放，非 OSI 开源），见 `LICENSE` 与 `PATENTS`。
