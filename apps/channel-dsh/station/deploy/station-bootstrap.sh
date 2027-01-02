#!/usr/bin/env bash
# station-bootstrap.sh —— 新机 / 灾备重建：一次装好 station-sync unit + timer（幂等）
#
# 前提：/opt/sofagent 已 clone 到 origin/main（任意 sha 都行，timer 起来后自己 ff）。
# 本脚本做的事（与手工切换步骤 1–5 等价，含存档）：
#   0. 已有旧 unit 则存档到 /var/backups/station/station-sync.service.pre-bootstrap.<ts>
#   1. 仓内 station-sync.service 拷到 /etc/systemd/system/
#   2. 写 drop-in 10-env.conf（REPO / GATE / RESTART 三行 Environment）
#   3. 仓内 station-sync.timer 拷到 /etc/systemd/system/
#   4. daemon-reload → enable --now timer
#
# 不做：不碰 /opt/sofagent 工作树、不碰 .dsh/、不碰 /etc/sofagent/env、不 start sync service
#      （首次 sync 由 timer 在 OnBootSec 后触发，或人工 systemctl start）
#
# 用法（root）：bash /opt/sofagent/apps/channel-dsh/station/deploy/station-bootstrap.sh
set -euo pipefail

REPO="${STATION_SYNC_REPO:-/opt/sofagent}"
DEPLOY="$REPO/apps/channel-dsh/station/deploy"
ETC=/etc/systemd/system
DROPIN="$ETC/station-sync.service.d/10-env.conf"
BACKUP=/var/backups/station
TS="$(date +%Y%m%dT%H%M%S)_$$"

[ "$(id -u)" -ne 0 ] && { echo "ERROR: must run as root" >&2; exit 1; }
[ -f "$DEPLOY/station-sync.sh" ] || { echo "ERROR: $DEPLOY/station-sync.sh missing" >&2; exit 1; }
[ -f "$DEPLOY/sync-gate.sh" ]     || { echo "ERROR: $DEPLOY/sync-gate.sh missing" >&2; exit 1; }
[ -f "$DEPLOY/station-sync.service" ] || { echo "ERROR: $DEPLOY/station-sync.service missing" >&2; exit 1; }
[ -f "$DEPLOY/station-sync.timer" ]    || { echo "ERROR: $DEPLOY/station-sync.timer missing" >&2; exit 1; }

mkdir -p "$ETC/station-sync.service.d"

# 存档先行：已有旧 unit 才拷；新机没有则跳过
if [ -f "$ETC/station-sync.service" ]; then
  mkdir -p "$BACKUP"
  cp -p "$ETC/station-sync.service" "$BACKUP/station-sync.service.pre-bootstrap.$TS"
  echo "backup: $BACKUP/station-sync.service.pre-bootstrap.$TS"
else
  echo "note: $ETC/station-sync.service not present; no backup taken"
fi

echo "[1/4] install station-sync.service"
install -m 644 "$DEPLOY/station-sync.service" "$ETC/station-sync.service"

echo "[2/4] write drop-in $DROPIN"
# REPO / RESTART 值必须带双引号：systemd Environment= 单行多值（或值含空格）不加引号会在第一个空格截断（已踩过）
cat > "$DROPIN" <<EOF
[Service]
Environment="STATION_SYNC_REPO=$REPO"
Environment="STATION_SYNC_GATE=$DEPLOY/sync-gate.sh"
Environment="STATION_SYNC_RESTART=sofagent-console station-ledger-bridge dsh-feishu-forward sofagent-model-gateway"
EOF
chmod 644 "$DROPIN"

echo "[3/4] install station-sync.timer"
install -m 644 "$DEPLOY/station-sync.timer" "$ETC/station-sync.timer"

echo "[4/4] daemon-reload + enable timer"
systemctl daemon-reload
systemctl enable --now station-sync.timer

echo "done. check: systemctl list-timers station-sync.timer"
