# deploy/ · 生产同步脚本

部署层归属：`station-sync.sh` 操作的是 `/opt/sofagent` 自己、跑的是 sofagent 自己的测试、
重启的是 sofagent 自己的 unit，故随产品入仓。容器仓 `TOOLS/sync/` 只留手册，不再放脚本本体。

## 1. 十二件用途

| 文件 | 用途 |
|---|---|
| `station-sync.sh` | 生产 `/opt/sofagent` 跟随 `origin/main`：`status` / `apply`（fetch → ff-only → 门禁 → 重启）/ `rollback`；脏树或分叉拒绝、门禁红回滚 |
| `station-sync.service` | systemd oneshot 单元，`ExecStart` 指仓内 `station-sync.sh apply`，`SuccessExitStatus=0 2` |
| `station-sync.timer` | 每 2 min 触发一次 `station-sync.service`，`Persistent=false` 不堆积 |
| `sync-gate.sh` | 门禁：服务级 preflight + 三关键单测，root 下可跑；仓路径由 `STATION_SYNC_REPO` 指定 |
| `install-mcp-http.sh` | 幂等安装 MCP HTTP 网关 unit，指主仓 `apps/mcp/`；写前备份旧 unit，不自动 restart |
| `station-bootstrap.sh` | 新机/灾备重建：一次装好 sync unit + drop-in + timer + daemon-reload + enable；幂等 |
| `dsh-superagent-guard.sh` | 每小时巡检守卫（`dsh-superagent-guard.timer` 调）：读 `orchestrator/api/state` 判 runtime，非 ready 则 restart；尊重 `manually-stopped` marker；退出码 0 健康 / 1 需拉起 / 2 组件错 |
| `gate-profiles.json` | ledger-bridge 硬门禁 profile（`STATION_GATE_PROFILE_PATH`）：各仓匹配路径 + 自测命令，每票重读 |
| `daily-fresh-eyes-trigger.py` | 每日 03:00 fresh-eyes review 开单（DSH schedule 调）：读本目录 prompt 文件，POST 到 agent-http `/trigger` |
| `daily-fresh-eyes-prompt.txt` | fresh-eyes 票的 prompt 正文：六仓审查 → 施工 → 复核 → 汇总 → 留存推送五步 |
| `daily-report-save.py` | 日报归档：stdin 正文写 `/var/lib/sofagent/daily-reports/<日期>-<时分>.txt` 并覆盖 `last-daily-report.txt` |
| `daily-report-push.sh` | 日报推飞书群：`report-push.mjs --text-file`，默认读 `/var/lib/sofagent/daily-reports/last-daily-report.txt` |

## 2. 怎么用

- **新机 / 灾备**：跑 `deploy/station-bootstrap.sh`，再按 `handbook/station-bootstrap.md` §2 第 6 步人工验证。
- **已切 DF1 的生产机**：只看 `station-sync.sh status` 与 `journalctl -u station-sync -n 20`；`apply` 由 timer 自动跑。
- **MCP 网关 unit**：跑 `deploy/install-mcp-http.sh`，再 `daemon-reload` + `restart sofagent-mcp-http`。

## 3. 去哪看

| 要知道什么 | 看哪 |
|---|---|
| 切换步骤、失败形态、回滚、模板映射 | `handbook/station-bootstrap.md` |
| drop-in 环境变量、日常运维、切换后生产读数与存档路径 | 容器仓 `TOOLS/sync/SYNC.md` |

## 4. 变更登记

| 件 | 来源 | sha256 前 16 位（入仓时） |
|---|---|---|
| `station-sync.sh` | 容器仓 `TOOLS/sync/station-sync.sh`，仅文件头加一行来源注释 | `2ac9c71a84d5ecd3`（源件） |
| `station-sync.service` | 容器仓 `TOOLS/sync/`，入仓时字节一致 `ee882fe547f3cf43`；DF1 改 `ExecStart` 指仓内路径，已非字节一致 | — |
| `station-sync.timer` | 容器仓 `TOOLS/sync/`，字节一致 | `46b7f2b8138dcc10` |
| `sync-gate.sh` | 生产 `/opt/station/sync-gate.sh` 静态副本，仅 `cd` 改为 `STATION_SYNC_REPO` 变量 | `e8086bec2418ab0b`（源件） |
| `dsh-superagent-guard.sh` | 生产 `/opt/station/dsh-superagent-guard.sh`，入仓时字节一致 | `11ce38bec3dbb16b` |
| `gate-profiles.json` | 生产 `/opt/station/gate-profiles.json`，入仓时字节一致 | `f722ba0306dbab74` |
| `daily-fresh-eyes-trigger.py` | 生产 `/opt/station/daily-fresh-eyes-trigger.py`，仅 `PROMPT` 路径改指本目录 | `5c191769219d069a`（源件） |
| `daily-fresh-eyes-prompt.txt` | 生产 `/opt/station/daily-fresh-eyes-prompt.txt`，第 5 步路径改指本目录与 `/var/lib/sofagent/daily-reports/` | `b26558702ce3788d`（源件） |
| `daily-report-save.py` | 生产 `/opt/station/daily-report-save.py`，写入目录改 `/var/lib/sofagent/daily-reports/`(首行自动加日报时间) | `7a7eeb08c20a2ba8`（源件） |
| `daily-report-push.sh` | 生产 `/opt/station/daily-report-push.sh`，默认读路径改 `/var/lib/sofagent/daily-reports/` | `8d7a434c4266b78f`（源件） |
