#!/usr/bin/env bash
# station-sync 门禁：服务级预检 + 关键单测（不碰 fs 权限位/端口，root 下可跑）
# 全量 npm test 由 GitHub CI 在 push 时跑；这里只做「拉下来后能不能跑」的最小判据
set -o pipefail
cd "${STATION_SYNC_REPO:-/opt/sofagent}" || exit 1
node apps/channel-dsh/station/http-on-preflight.mjs >/dev/null 2>&1 || { echo "preflight FAIL"; exit 1; }
node --test apps/channel-dsh/test/bridge-http-hold.test.mjs apps/channel-dsh/test/outbound-guard.test.mjs apps/channel-dsh/test/chat-ticket.test.mjs 2>&1 | grep -q "ℹ fail 0" || { echo "unit FAIL"; exit 1; }
echo "gate OK"
