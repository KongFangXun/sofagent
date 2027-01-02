# Station 自举切换手册（DF1）：从静态副本到仓内脚本

本文教「怎么把生产 station 的同步入口从 `/opt/station/` 静态副本切到主仓 `apps/channel-dsh/station/deploy/`」。
装什么、每件干什么见 `deploy/README.md` §1；切换后生产读数与存档路径见容器仓 `TOOLS/sync/SYNC.md` §4。

## 1. 定位与切换前提

- **目标**：`/opt/station/` 下的静态副本不再是生产入口，timer 直接调仓内脚本；脚本改动随 `git pull` 下发，不再走 scp。
- **前提**：`/opt/sofagent` 已是 origin/main 的干净检出，且 `station-sync.timer` 已在跑（否则仓内新脚本到不了生产）。
- **生产 unit 怎么指**：
  - `/etc/systemd/system/station-sync.service` = 仓内 `station-sync.service` 的拷贝
    （`ExecStart=/opt/sofagent/apps/channel-dsh/station/deploy/station-sync.sh apply`）
  - `/etc/systemd/system/station-sync.service.d/10-env.conf`（生产实测字节）：

```ini
[Service]
Environment="STATION_SYNC_REPO=/opt/sofagent"
Environment="STATION_SYNC_GATE=/opt/sofagent/apps/channel-dsh/station/deploy/sync-gate.sh"
Environment="STATION_SYNC_RESTART=sofagent-console station-ledger-bridge dsh-feishu-forward"
```

三个值**都带外层双引号**——systemd `Environment=` 单行多值不加引号会在第一个空格截断（已踩过）。

## 2. 切换步骤

顺序不能反，否则 daemon-reload 后 ExecStart 指到旧路径。

1. 确认仓内新 `station-sync.service` 已随 timer 下发到 `/opt/sofagent/apps/channel-dsh/station/deploy/`
   （`ls -la` + `git -C /opt/sofagent log -1`）
2. 存档旧 unit（bootstrap 脚本会自动做；手工走则
   `systemctl cat station-sync.service > /var/backups/station/station-sync.service.pre-<tag>`）
3. `cp /opt/sofagent/apps/channel-dsh/station/deploy/station-sync.service /etc/systemd/system/station-sync.service`
4. 改 drop-in `STATION_SYNC_GATE` 指仓内 `sync-gate.sh`
5. `systemctl daemon-reload`
6. 手动跑一轮 `systemctl start station-sync.service`，核 `journalctl -u station-sync.service -n 20`：
   `gate:` 行必须是 `/opt/sofagent/...` 路径、`gate rc=0`、`already at <sha>` 或 `APPLIED`。
   **日志里不再出现 `/opt/station/` 才算切成功。**

一键（含存档，覆盖第 1–5 步）：`bash /opt/sofagent/apps/channel-dsh/station/deploy/station-bootstrap.sh`
（新机直接跑；已有机幂等；写前自动存档旧 unit）。第 6 步验证仍需人工执行。

## 3. 验证与失败形态

- `already at` 短路发生在 gate 之前——origin/main 没新 commit 时手动跑不出 `gate:` 行，
  「新路径 gate rc=0」要等下一次真实 ff 才可测。**这不是失败**，是门禁还没被真实触发。
- 切换后日志仍出现 `/opt/station/`：unit 没重拷或没 daemon-reload，回第 3/5 步。
- `STATION_SYNC_RESTART` 只重启了一个服务：drop-in 值没加引号，被空格截断，回 §1 第三条。

## 4. MCP 网关切主仓（DF1 同批）

**为什么**：`/opt/sofagent-mcp-gateway/` 曾是 2026-12-31 手工拷贝，非 git；比主仓 `apps/mcp/` 少 4 个协同工具、
`ports.mjs` 缺 `gate_route` 透传和 `artifacts_json` 列。切到主仓后随 ff 自动跟进，消除分叉。
该目录已于 2027-01-02 归档删除（`/var/backups/sofagent-mcp-gateway-<ts>.tgz`）。

步骤：

1. `bash /opt/sofagent/apps/channel-dsh/station/deploy/install-mcp-http.sh`（幂等；写前自动备份旧 unit）
2. `systemctl daemon-reload`
3. `systemctl restart sofagent-mcp-http`

unit 只改两行：`WorkingDirectory=/opt/sofagent/apps/mcp`、
`ExecStart=/usr/local/bin/node /opt/sofagent/apps/mcp/http-server.mjs`。
用户 `sofagent-mcp`、`ProtectSystem=strict` + `ProtectHome=true` 不变——`/opt` 不受 `ProtectHome` 影响。

验证：

```bash
systemctl is-active sofagent-mcp-http                        # active
ss -ltnp | grep 13094                                       # LISTEN 127.0.0.1:13094
pid=$(systemctl show -p MainPID --value sofagent-mcp-http)
readlink /proc/$pid/cwd                                      # /opt/sofagent/apps/mcp
journalctl -u sofagent-mcp-http -n 10                        # {"ok":true,"host":"127.0.0.1","port":13094}
```

**不要用 curl 打 `POST /mcp`**——网关没有静态 token，每条请求要调用方自己的 t3 scoped Bearer，
运维手上没有可用 token。数工具的方法（走 `createShell().handle`）见容器仓 `TOOLS/sync/SYNC.md` §4。

## 5. 回滚

sync unit（取最新存档覆盖，drop-in GATE 改回 `/opt/station/sync-gate.sh`）：

```bash
cp "$(ls -t /var/backups/station/station-sync.service.pre-bootstrap.* | head -1)" \
   /etc/systemd/system/station-sync.service
```

MCP unit：

```bash
cp "$(ls -t /var/backups/station/sofagent-mcp-http.service.* | head -1)" \
   /etc/systemd/system/sofagent-mcp-http.service
systemctl daemon-reload && systemctl restart sofagent-mcp-http
```

`/opt/station/` 下旧脚本**暂留**作兜底，DF2 稳定后删。

## 6. 模板映射

| 本文步骤 | 脚本/单元 | 住址 |
|---|---|---|
| §2 一键 | `station-bootstrap.sh` | `apps/channel-dsh/station/deploy/` |
| §2 第 3 步 | `station-sync.service` | 同上 |
| §4 | `install-mcp-http.sh` | 同上 |
| 门禁 | `sync-gate.sh` | 同上，由 drop-in `STATION_SYNC_GATE` 指定 |
