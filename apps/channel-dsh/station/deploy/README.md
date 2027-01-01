# deploy/ · 生产同步脚本（承 DECISIONS 0232 §二）

部署层归属改判：`station-sync.sh` 操作的是 `/opt/sofagent` 自己、跑的是 sofagent 自己的测试、重启的是 sofagent 自己的 unit，故随产品入仓。容器仓 `TOOLS/sync/` 只留手册，不再放脚本本体。

## 六件用途

| 文件 | 用途 |
|---|---|
| `station-sync.sh` | 生产 `/opt/sofagent` 跟随 `origin/main`：`status` / `apply`（fetch → ff-only → 门禁 → 重启）/ `rollback`；脏树或分叉拒绝、门禁红回滚 |
| `station-sync.service` | systemd oneshot 单元，`ExecStart` 指仓内 `station-sync.sh apply`（自举，见下节），`SuccessExitStatus=0 2` |
| `station-sync.timer` | 每 2 min 触发一次 `station-sync.service`，`Persistent=false` 不堆积 |
| `sync-gate.sh` | 门禁：服务级 preflight + 三关键单测（bridge-http-hold / outbound-guard / chat-ticket），root 下可跑；仓路径由 `STATION_SYNC_REPO` 指定 |
| `install-mcp-http.sh` | 幂等安装 MCP HTTP 网关 unit，`WorkingDirectory`/`ExecStart` 指主仓 `apps/mcp/`；写前备份旧 unit，不自动 restart |
| `station-bootstrap.sh` | 新机/灾备重建：一次装好 sync unit + drop-in + timer + daemon-reload + enable；幂等 |

## 自举切换（E2，DF1）

**状态：已切换**（2027-01-02 05:01 CST）。生产 unit `ExecStart` 指仓内，drop-in GATE 指仓内 `sync-gate.sh`，存档 `/var/backups/station/station-sync.service.pre-bootstrap.<ts>`。

**目标**：`/opt/station/` 下的静态副本不再是生产入口，timer 直接调仓内脚本；脚本改动随 `git pull` 下发，不再走 scp。

**生产 unit 怎么指**：

- `/etc/systemd/system/station-sync.service` = 本目录 `station-sync.service` 的拷贝（`ExecStart=/opt/sofagent/apps/channel-dsh/station/deploy/station-sync.sh apply`）
- `/etc/systemd/system/station-sync.service.d/10-env.conf`（生产实测字节）：

```
[Service]
Environment="STATION_SYNC_REPO=/opt/sofagent"
Environment="STATION_SYNC_GATE=/opt/sofagent/apps/channel-dsh/station/deploy/sync-gate.sh"
Environment="STATION_SYNC_RESTART=sofagent-console station-ledger-bridge dsh-feishu-forward"
```

  三个值**都带外层双引号**——systemd `Environment=` 单行多值（或值含空格）不加引号会在第一个空格截断（已踩过）。

**切换顺序**（顺序不能反，否则 daemon-reload 后 ExecStart 指到旧路径）：

1. 确认仓内新 `station-sync.service` 已随 timer 下发到 `/opt/sofagent/apps/channel-dsh/station/deploy/`（`ls -la` + `git -C /opt/sofagent log -1`）
2. 存档旧 unit（bootstrap 脚本会自动做；手工走则 `systemctl cat station-sync.service > /var/backups/station/station-sync.service.pre-<tag>`）
3. `cp /opt/sofagent/apps/channel-dsh/station/deploy/station-sync.service /etc/systemd/system/station-sync.service`
4. 改 drop-in `STATION_SYNC_GATE` 指仓内 `sync-gate.sh`
5. `systemctl daemon-reload`
6. 手动跑一轮 `systemctl start station-sync.service`，核 `journalctl -u station-sync.service -n 20`：`gate:` 行必须是 `/opt/sofagent/...` 路径、`gate rc=0`、`already at <sha>` 或 `APPLIED`。**日志里不再出现 `/opt/station/` 才算切成功。**

一键（含存档，覆盖第 1–5 步）：`bash /opt/sofagent/apps/channel-dsh/station/deploy/station-bootstrap.sh`（新机直接跑这个；已有机跑也不会重复写，幂等；写前自动把旧 unit 存档到 `/var/backups/station/station-sync.service.pre-bootstrap.<ts>`）。第 6 步验证仍需人工执行。

**注意**：`already at` 短路发生在 gate 之前——若 origin/main 没新 commit，手动跑一轮**不会出现 `gate:` 行**，此时「新路径 gate rc=0」不可测，要等下一次真实 ff。

**回滚**：取最新存档覆盖回去——`cp "$(ls -t /var/backups/station/station-sync.service.pre-bootstrap.* | head -1)" /etc/systemd/system/station-sync.service`，再把 drop-in `STATION_SYNC_GATE` 改回 `/opt/station/sync-gate.sh`，`daemon-reload`。`/opt/station/` 下旧脚本**暂留**作兜底，DF2 稳定后删。

## MCP 网关切主仓（DF1）

**状态：已切换**（2027-01-02 05:01 CST）。`WorkingDirectory=/opt/sofagent/apps/mcp`，tools/list 实测 11（含 4 协同），存档 `/var/backups/station/sofagent-mcp-http.service.<ts>`。

**为什么**：`/opt/sofagent-mcp-gateway/` 是 2026-12-31 手工拷贝，非 git。与主仓 `apps/mcp/` 对比：`server.mjs` 少 4 个协同工具（`agent_search` / `collab_list` / `collab_offer` / `collab_decide`，主仓版 import `./collab-tools.mjs`），`ports.mjs` 缺 `gate_route` 透传和 `artifacts_json` 列。切到主仓后随 station-sync ff 自动跟进，消除分叉。

**怎么切**：

1. `bash /opt/sofagent/apps/channel-dsh/station/deploy/install-mcp-http.sh`（幂等；写前自动备份旧 unit 到 `/var/backups/station/sofagent-mcp-http.service.<ts>`）
2. `systemctl daemon-reload`
3. `systemctl restart sofagent-mcp-http`

unit 只改两行：`WorkingDirectory=/opt/sofagent/apps/mcp`、`ExecStart=/usr/local/bin/node /opt/sofagent/apps/mcp/http-server.mjs`。用户 `sofagent-mcp`、`ProtectSystem=strict` + `ProtectHome=true` 不变——`/opt` 不受 `ProtectHome` 影响，MCP 只读代码不需写。

**验证**：

```bash
systemctl is-active sofagent-mcp-http                        # active
ss -ltnp | grep 13094                                       # LISTEN 127.0.0.1:13094
readlink /proc/$(systemctl show -p MainPID --value sofagent-mcp-http)/cwd   # /opt/sofagent/apps/mcp
journalctl -u sofagent-mcp-http -n 10                        # {"ok":true,"host":"127.0.0.1","port":13094}
```

数工具（**运维可直接用**，与网关走同一条 `createShell().handle` 分发代码）：

```bash
cd /opt/sofagent/apps/mcp && node --input-type=module -e '
import { createShell } from "./server.mjs";
const { handle } = createShell({ preInitialized: true, env: { base: "http://127.0.0.1:8787", token: "probe", timeoutMs: 1000 } });
const r = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
console.log(r.result.tools.length, r.result.tools.map(t => t.name).join(" "));'
# 11 get_object create_object handoff precheck todo context_push context_read agent_search collab_list collab_offer collab_decide
```

**不要用 curl 打 `POST /mcp`**——网关没有静态 token，每条请求要调用方自己的 t3 scoped Bearer（`http-server.mjs` 拒 t1/t2/匿名），运维手上没有可用 token，curl 路不可直接用。`/etc/sofagent/` 下也**不存在** MCP token 配置。

**回滚**：`cp "$(ls -t /var/backups/station/sofagent-mcp-http.service.* | head -1)" /etc/systemd/system/sofagent-mcp-http.service && systemctl daemon-reload && systemctl restart sofagent-mcp-http`。

## 当前状态（必读）

实测读数（2027-01-02 05:01 CST，DF1 切换后）：

- `/opt/sofagent` HEAD=`301b048`，`deploy/` 7 件，工作树 clean。
- sync unit：`ExecStart` → `/opt/sofagent/apps/channel-dsh/station/deploy/station-sync.sh apply`；drop-in GATE → 仓内 `sync-gate.sh`；`STATION_SYNC_RESTART` 三服务齐全未截断。timer `active` / `enabled`。
- MCP unit：`WorkingDirectory=/opt/sofagent/apps/mcp`，进程 cwd 实测同路径，`127.0.0.1:13094` LISTEN，tools/list = 11。
- 四服务全 `active`：`sofagent-console` / `station-ledger-bridge` / `dsh-feishu-forward` / `sofagent-mcp-http`。
- 存档：`/var/backups/station/station-sync.service.pre-bootstrap.20270102T050101_2705447`（412B，旧 ExecStart=/opt/station/）、`/var/backups/station/sofagent-mcp-http.service.20270102T050122_2706857`（589B，旧 WorkingDirectory=/opt/sofagent-mcp-gateway）。
- `sofagent-backup-*` 两目录已 mv 到 `/var/backups/station/old-repo-backups/`（mv 不 rm，可回溯）。`/opt/` 下其余 `dsh-backup-*` / `station-backup-*` / `seal-backup-*` 不在 DF1 范围，未动。
- `/opt/station/station-sync.sh`、`sync-gate.sh` **暂留**作回滚兜底，DF2 稳定后删。
- `/opt/sofagent-mcp-gateway/`（132K）现为死目录，无 unit 引用，**待 DF1 收口后删**。

**已知未闭合**：`gate rc=0` 走仓内路径的首次实测**待下一次真实 ff**——切换时 origin/main 已是最新，手动跑一轮 `already at` 在 gate 前短路，没有 `gate:` 行。下次 ff 后核 `journalctl -u station-sync -n 20` 出现 `gate: /opt/sofagent/apps/channel-dsh/station/deploy/sync-gate.sh` + `gate rc=0` 即闭合。

- `station-sync.service` 是 `/etc/systemd/system/` 的**源**，但 systemd 不读仓内文件——改 `ExecStart` 后要重新 `cp` + `daemon-reload`。

## 运维手册

切换步骤、drop-in 环境变量（`STATION_SYNC_GATE` / `STATION_SYNC_RESTART` / `STATION_SYNC_ALERT_URL`）、验收读数、回滚：见容器仓 `TOOLS/sync/SYNC.md`。

## 变更登记

| 件 | 来源 | sha256 前 16 位（入仓时） |
|---|---|---|
| `station-sync.sh` | 容器仓 `TOOLS/sync/station-sync.sh`，仅文件头加一行来源注释 | `2ac9c71a84d5ecd3`（源件） |
| `station-sync.service` | 容器仓 `TOOLS/sync/`，入仓时字节一致 `ee882fe547f3cf43`；DF1（`009aa5e`）改 `ExecStart` 指仓内路径，已非字节一致 | — |
| `station-sync.timer` | 容器仓 `TOOLS/sync/`，字节一致 | `46b7f2b8138dcc10` |
| `sync-gate.sh` | 生产 `/opt/station/sync-gate.sh` 静态副本，仅 `cd` 改为 `STATION_SYNC_REPO` 变量 | `e8086bec2418ab0b`（源件） |
