#!/usr/bin/env bash
# install-mcp-http.sh —— 幂等安装 MCP HTTP 网关 unit，指向主仓 /opt/sofagent/apps/mcp
#
# 背景：生产 /opt/sofagent-mcp-gateway/ 曾是 2026-12-31 手工拷贝，非 git，与主仓分叉
#      （server.mjs 少 4 个协同工具：agent_search / collab_list / collab_offer / collab_decide）。
#      本脚本把 unit 切到主仓路径，消除分叉；之后随 station-sync ff 自动跟进。
#      该死目录已于 2027-01-02 归档删除（/var/backups/sofagent-mcp-gateway-<ts>.tgz）。
#
# 行为：
#   - 幂等：内容一致则不重写（no-op）
#   - 写前备份旧 unit 到 /var/backups/station/sofagent-mcp-http.service.<ts>
#   - 不 daemon-reload、不 restart —— 由人执行（见 README「MCP 网关切主仓」）
#   - 只改 WorkingDirectory / ExecStart 两行，其余与原 unit 字节一致
#
# 用法（root，生产）：bash /opt/sofagent/apps/channel-dsh/station/deploy/install-mcp-http.sh
set -euo pipefail

UNIT_PATH=/etc/systemd/system/sofagent-mcp-http.service
BACKUP_DIR=/var/backups/station
# 加 pid：同秒连跑不覆盖前一份备份
TS="$(date +%Y%m%dT%H%M%S)_$$"

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: must run as root" >&2
  exit 1
fi

# 主仓入口必须存在且 sofagent-mcp 可读；不满足就停手（不硬绕）
ENTRY=/opt/sofagent/apps/mcp/http-server.mjs
[ -f "$ENTRY" ] || { echo "ERROR: $ENTRY missing" >&2; exit 1; }
if ! sudo -u sofagent-mcp test -r "$ENTRY"; then
  echo "ERROR: sofagent-mcp cannot read $ENTRY" >&2
  exit 1
fi

NEW_UNIT="$(cat <<'EOF'
[Unit]
Description=SOFA MCP Streamable HTTP Gateway (loopback, t3 per-request bearer)
After=network.target sofagent-console.service

[Service]
Type=simple
User=sofagent-mcp
Group=sofagent-mcp
WorkingDirectory=/opt/sofagent/apps/mcp
Environment=SOFAGENT_API_BASE=http://127.0.0.1:8787
Environment=MCP_HTTP_PORT=13094
ExecStart=/usr/local/bin/node /opt/sofagent/apps/mcp/http-server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
CapabilityBoundingSet=
AmbientCapabilities=

[Install]
WantedBy=multi-user.target
EOF
)"

# 幂等：一致则退出
if [ -f "$UNIT_PATH" ] && [ "$(cat "$UNIT_PATH")" = "$NEW_UNIT" ]; then
  echo "no-op: $UNIT_PATH already points at main repo"
  exit 0
fi

# 备份先行
mkdir -p "$BACKUP_DIR"
if [ -f "$UNIT_PATH" ]; then
  cp -p "$UNIT_PATH" "$BACKUP_DIR/sofagent-mcp-http.service.$TS"
  echo "backup: $BACKUP_DIR/sofagent-mcp-http.service.$TS"
else
  echo "note: $UNIT_PATH did not exist; no backup taken"
fi

printf '%s\n' "$NEW_UNIT" > "$UNIT_PATH"
chmod 644 "$UNIT_PATH"
echo "wrote: $UNIT_PATH"
echo "next: systemctl daemon-reload && systemctl restart sofagent-mcp-http"
