# sofagent 安装指南（六仓 · 中）

从零到 Console 可访问的完整路径：前置核对 → 六仓拉取 → 五步安装 → 接 DSH → 接飞书 → 接 WorkBuddy 等 agent → 验收命令。
英文对照版：[install-guide.en.md](install-guide.en.md)（段号 ①–⑦ 逐段对应）。

## 1. 前置

| 项 | 要求 | 核对命令 |
|---|---|---|
| Node | >= 22（`sofagent-s1a` 的 `better-sqlite3` 须原生编译；`sofagent-seal` 自身 `engines` 标 `>=24`，build 只用 devDeps，Node 22 实测可过） | `node -v` |
| git | 任意近期版本，可访问 `github.com` | `git --version` |
| npm | 随 Node 自带；只有 `sofagent-seal` 与 `sofagent-s1a` 两仓用到 | `npm -v` |
| DSH 宿主 | **可选**。只影响第 ④ 段；不接 DSH 时四账、Console、MCP 壳、CLI 与飞书审批卡独立可跑 | — |
| 飞书应用 | **可选**。只影响第 ⑤ 段；需要 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | — |

六仓远端为空仓时 `scripts/setup-family.mjs` 仍建目录但无 commit，并打「远端空仓」提示；本地已有克隆照常用，不受影响；发版 push 后在各仓 `git pull` 即全。<!-- 发版 push
后更新此句 -->

六仓须**平铺在同一父目录**（`FAMILY.md §1` 布局纪律：不嵌套，跨仓相对路径依赖此结构）：

```text
<父目录>/
├── sofagent/            产品主仓（Console + 治理内核，兼门面）—— 零 npm 依赖，无需 install
├── sofagent-s1a/        S1A 产品本体：任务账本、触发面、门控层 —— npm install（1 个原生依赖）
├── sofagent-seal/       SEAL 签章层：拦 + 记 —— npm install && npm run build
├── sofagent-s1m/        判定件发布 —— 纯文件仓，无需动作
├── sofagent-ratchet/    循环治理协议 —— 纯文件仓，无需动作
└── sofagent-fdeing/     方法论与判据基准 —— 纯文件仓，无需动作
```

## 2. 六仓拉取

两条路任选其一。

**路 A · 脚本（推荐）**——在主仓根执行，六仓 clone 到主仓父目录（平铺），并对 seal / s1a 做 install / build：

```sh
node scripts/setup-family.mjs                 # 全量：clone + install + build
node scripts/setup-family.mjs --dry-run       # 只打印将执行的命令，不落盘
node scripts/setup-family.mjs --skip-build    # 只 clone，不 install / build
```

行为口径：已 clone 的仓只 `git fetch --all` 不重 clone（幂等）；某仓 clone 失败打 `[skip] <仓名>: <原因>` 继续下一仓，不中断；
`--root <dir>` 改目标父目录（缺省即主仓父目录）、`--owner <owner>` 改 GitHub owner（缺省 `KongFangXun`）。
末行形如 `setup-family 完成：clone <n>/6 · fetch <m> · skip <k> · build ok <j>/2 · 失败 <f>`（`--dry-run` 时 build 段标「未执行」）；退出码
`--dry-run` 恒 0（只打印命令、不落盘、不 clone），否则 0 当且仅当主仓就位（首次 clone 成功或幂等重跑 fetch 成功均算）。

**路 B · 手敲**——六行 `git clone` 与 build 顺序见 [install-quickstart.md](install-quickstart.md)。

## 3. 五步安装

口径与 [README_CN.md §2](../README_CN.md) Quickstart 一致，只是把 seal build 与 `SOFAGENT_SEAL_BIN` 显式写全。

```sh
# 1) 构建 seal（唯一有 build 的仓）
cd sofagent-seal && npm install --no-audit --no-fund && npm run build      # 期望末行无 error，dist/cli.js 生成

# 2) 导出 seal 入口（绝对路径）
export SOFAGENT_SEAL_BIN="$PWD/dist/cli.js"                                  # 指向上一步生成的 dist/cli.js

# 3) 回主仓，签发 token 密钥（主仓零 npm 依赖、无 lockfile，不跑 npm install / npm ci——直接 npm ci 报 EUSAGE）
cd ../sofagent && export SOFAGENT_TOKEN_SECRET="$(openssl rand -hex 32)"     # 不设则 up 拒起；事后补设不 backfill

# 4) 建演示库
npm run seed                                                                 # 期望生成 .sofagent/console.db

# 5) 起 Console
npm run up                                                                   # 期望监听 127.0.0.1:8787；Ctrl-C 停
```

`SOFAGENT_SEAL_CWD` 是 seal 子进程工作目录（缺省随启动 shell cwd，不存在时自动创建）；账本落在 `<SOFAGENT_SEAL_CWD>/.seal/trail.jsonl`。
不设 `SOFAGENT_SEAL_BIN` 时，带会话锚单签字可能回 200 但 `seal.written:false`（漏链），下次 `up` 因 `accept-no-seal` 链漂移拒起——此时重跑
`npm run seed` 重建演示库（同目录 `export.json` 也会一并覆盖）。

另开一个终端，用同一个 secret 签 token 并读待办：

```sh
export SOFAGENT_TOKEN_SECRET="<与第 3 步相同的值>"
TOKEN="$(node apps/bridge/src/identity.mjs issue --db .sofagent/console.db --source manual --userid u1)"
curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'   # 期望返回 JSON 数组
```

## 4. 接 DSH

接 DSH 后即为 Team Bot。涉及主仓**两件**：

- `plugin/cordis-plugin-sofagent-main/`——Cordis 工具集转发插件（seam `non-seam:tool-set`，`cordis.patch.yml` 以 `- insert:` 挂载
  `sofagent-main`），只转发 MCP 5 工具。
- `apps/channel-dsh/source-agent/`——agent-http 派活面（`index.mjs`，默认端口 `13091`），部署到 DSH 可读的独立插件目录。

四步挂载（部署 → 解析 `zod` → `cordis.patch.yml` insert → 重载并核 `GET /healthz` 返回 `ok:true`）与 `.strict()` 两键约束（`port` /
`tokens`，不得写 `host`）正本在
[handbook/air-station-dsh-config.md §3](air-station-dsh-config.md#3-dsh-源码约定与-cordis-挂载步骤)，此处不复制。

## 5. 接飞书

- 密钥只从环境变量取：`FEISHU_APP_ID` / `FEISHU_APP_SECRET`，不写配置文件、不进仓。
- 挂不挂飞书面由启动开关决定：`npm run up -- --feishu`（不带则不挂；四账与 Console 照常）。
- 审批签署与退回只由本人点击飞书带 nonce 审批卡完成；MCP 壳与 Cordis 插件均不含 `sign` / `reject`。
- 签章落点：`<SOFAGENT_SEAL_CWD>/.seal/trail.jsonl`（未设时即启动 shell cwd）；`SOFAGENT_SEAL_BIN` 必设，否则飞书卡签字回 `seal.written:false`。

## 6. 接 WorkBuddy 等 agent（不依赖 DSH）

不经 DSH，任意 MCP 客户端可直接接主仓 MCP 面：WorkBuddy / Codex 走一键脚本 `apps/mcp/setup-client.mjs`（合并幂等、自动备份、写后握手自检、不打印令牌），
其他客户端走网关或本机 stdio。参数约束、WorkBuddy「信任」手动步骤、令牌签发与排查见
[handbook/mcp-client-onboarding.md §4](mcp-client-onboarding.md#4-方式二一键脚本配置-workbuddy-与-codex)（一键脚本）与同文 §3 / §5（网关 /
stdio）。

## 7. 验收命令

在主仓根执行（`npm test` 须先设 `SOFAGENT_SEAL_BIN` 与 `SOFAGENT_FDEING_EXPORT`；
后者缺省回落邻仓 `sofagent-fdeing` 里的 `tools/export.mjs`，邻仓默认构建件已就位时可不设）：

| 命令 | 期望 |
|---|---|
| `npm test` | 汇总行 `20/20 绿` |
| 同上（`node --test` 区） | `# pass 123` 且 `# fail 0`；rc=0 |
| `npm run doctor -- --db .sofagent/console.db` | `表数：14 / 期望 14`（十四张表齐）；`判决：OK`；rc=0 |
| `curl -s -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8787/v1/todo?org=u1'` | 返回 JSON（`up` 在跑、token 由第 ③ 段签发） |
