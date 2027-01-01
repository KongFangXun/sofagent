# deploy/ · 生产同步脚本（承 DECISIONS 0232 §二）

部署层归属改判：`station-sync.sh` 操作的是 `/opt/sofagent` 自己、跑的是 sofagent 自己的测试、重启的是 sofagent 自己的 unit，故随产品入仓。容器仓 `TOOLS/sync/` 只留手册，不再放脚本本体。

## 四件用途

| 文件 | 用途 |
|---|---|
| `station-sync.sh` | 生产 `/opt/sofagent` 跟随 `origin/main`：`status` / `apply`（fetch → ff-only → 门禁 → 重启）/ `rollback`；脏树或分叉拒绝、门禁红回滚 |
| `station-sync.service` | systemd oneshot 单元，`ExecStart` 调 `station-sync.sh apply`，`SuccessExitStatus=0 2` |
| `station-sync.timer` | 每 2 min 触发一次 `station-sync.service`，`Persistent=false` 不堆积 |
| `sync-gate.sh` | 门禁：服务级 preflight + 三关键单测（bridge-http-hold / outbound-guard / chat-ticket），root 下可跑；仓路径由 `STATION_SYNC_REPO` 指定 |

## 当前状态（必读）

- **生产切换（E2）未做**。生产 `/opt/station/` 下的 `station-sync.sh` / `sync-gate.sh` 仍是 scp 过去的静态副本，**不是**从本目录自举。
- 切换前不要改本目录文件去"修生产"——改了生产不会跟着变，要改生产仍走 `TOOLS/sync/SYNC.md` §1.3 的 scp 步骤。
- 切换后：本目录随 `git pull` 下发，`ExecStart` 与 `STATION_SYNC_GATE` 改指仓内路径（E2 卡）。

## 运维手册

切换步骤、drop-in 环境变量（`STATION_SYNC_GATE` / `STATION_SYNC_RESTART` / `STATION_SYNC_ALERT_URL`）、验收读数、回滚：见容器仓 `TOOLS/sync/SYNC.md`。

## 变更登记

| 件 | 来源 | sha256 前 16 位（入仓时） |
|---|---|---|
| `station-sync.sh` | 容器仓 `TOOLS/sync/station-sync.sh`，仅文件头加一行来源注释 | `2ac9c71a84d5ecd3`（源件） |
| `station-sync.service` | 容器仓 `TOOLS/sync/`，字节一致 | `ee882fe547f3cf43` |
| `station-sync.timer` | 容器仓 `TOOLS/sync/`，字节一致 | `46b7f2b8138dcc10` |
| `sync-gate.sh` | 生产 `/opt/station/sync-gate.sh` 静态副本，仅 `cd` 改为 `STATION_SYNC_REPO` 变量 | `e8086bec2418ab0b`（源件） |
