#!/usr/bin/env bash
set -euo pipefail
set -a; . /etc/sofagent/env; set +a
F="${1:-/var/lib/sofagent/daily-reports/last-daily-report.txt}"
exec node /opt/sofagent/apps/channel-dsh/station/report-push.mjs --text-file "$F"
