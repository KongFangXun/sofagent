#!/usr/bin/env bash
# station-sync.sh —— 生产 /opt/sofagent 跟随 GitHub origin/main（乙方案：GitHub 为唯一真源）
# 来源：容器仓 TOOLS/sync · 0232 §二裁定入仓
#
# 用法（root）：
#   station-sync.sh status     只读：本地 HEAD / origin/main / 是否落后 / 工作树是否干净
#   station-sync.sh apply      拉取 origin/main → 快进到 origin/main → 门禁 → 通过则重启受影响服务，失败回滚
#   station-sync.sh rollback   回到上一个 deploy 快照（sync-state.json 里记的 prevHead）
#
# 设计红线：
#   · 只允许 fast-forward（--ff-only）；本地有未提交改动或分叉一律拒绝，不自动丢改动
#   · 门禁不过 = 回滚到拉取前 HEAD + 不重启 + 告警（fail-closed）
#   · 不碰 .sofagent/ .dsh/ 等运行时数据目录；不碰 /etc/sofagent/env
#   · 每次动作写 /var/lib/sofagent/station-sync/sync-state.json 一行 JSON 日志（追加）
#   · 退出码：0 成功 / 2 无需更新 / 3 拒绝（脏树或非 ff）/ 4 门禁红 / 5 服务重启失败
set -euo pipefail

REPO="${STATION_SYNC_REPO:-/opt/sofagent}"
BRANCH="${STATION_SYNC_BRANCH:-main}"
REMOTE="${STATION_SYNC_REMOTE:-origin}"
STATE_DIR="${STATION_SYNC_STATE:-/var/lib/sofagent/station-sync}"
STATE="$STATE_DIR/sync-state.json"
LOG="$STATE_DIR/sync.log"
GATE_TIMEOUT="${STATION_SYNC_GATE_TIMEOUT:-300}"
# 门禁命令：空格分隔，按数组跑，不走 shell 拼接
GATE_CMD="${STATION_SYNC_GATE:-npm test}"
# 受影响服务：重启这些（空格分隔）；显式设为空串则不重启（用 ${VAR-} 区分未设/空）
RESTART_SERVICES="${STATION_SYNC_RESTART-sofagent-console station-ledger-bridge dsh-feishu-forward sofagent-model-gateway}"
# 告警 webhook（可选；为空只写日志）
ALERT_URL="${STATION_SYNC_ALERT_URL:-}"

mkdir -p "$STATE_DIR" 2>/dev/null || true
# STATE 若被传成目录（误配），自动落到其下 sync-state.json，不炸
[ -d "$STATE" ] && STATE="$STATE/sync-state.json"
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG" >&2; }
state_write() { # key value —— 追加一行 JSON
  local k="$1" v="$2"
  printf '{"ts":"%s","event":"%s","detail":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$k" "${v:-null}" >> "$STATE"
}
alert() {
  local msg="$1"
  log "ALERT: $msg"
  [ -n "$ALERT_URL" ] || return 0
  curl -sS -m 10 -X POST "$ALERT_URL" -H 'content-type: application/json' \
    -d "{\"text\":\"station-sync: $(printf '%s' "$msg" | sed 's/"/\\"/g')\"}" >/dev/null 2>&1 || true
}

G=(git -c safe.directory=* -C "$REPO")

head_sha()    { "${G[@]}" rev-parse HEAD; }
remote_sha()  { local s; s="$("${G[@]}" rev-parse --verify -q "$REMOTE/$BRANCH" 2>/dev/null || true)"; case "$s" in *[!0-9a-f]*|'') echo '';; *) echo "$s";; esac; }
is_dirty()    { [ -n "$("${G[@]}" status --porcelain --untracked-files=no 2>/dev/null)" ]; }

cmd_status() {
  echo "repo      : $REPO"
  echo "branch    : $("${G[@]}" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
  echo "HEAD      : $(head_sha)"
  echo "remote    : $REMOTE/$BRANCH"
  "${G[@]}" fetch -q "$REMOTE" "$BRANCH" 2>&1 | tail -1 || true
  local r; r="$(remote_sha)"
  echo "origin    : ${r:-<none>}"
  if [ -z "$r" ] || [ "${#r}" -lt 40 ]; then echo "state     : NO_REMOTE_REF"; exit 2; fi
  if is_dirty; then echo "worktree  : DIRTY"; else echo "worktree  : clean"; fi
  local behind ahead
  behind="$("${G[@]}" rev-list --count "HEAD..$r" 2>/dev/null || echo '?')"
  ahead="$("${G[@]}" rev-list --count "$r..HEAD" 2>/dev/null || echo '?')"
  echo "behind    : $behind   ahead: $ahead"
  if [ "$behind" = 0 ] && [ "$ahead" = 0 ]; then echo "state     : UP_TO_DATE"
  elif [ "$ahead" != 0 ] && [ "$behind" != 0 ]; then echo "state     : DIVERGED"
  elif [ "$ahead" != 0 ] && [ "$behind" = 0 ]; then echo "state     : AHEAD_LOCAL_ONLY"
  else echo "state     : BEHIND"; fi
}

run_gate() {
  log "gate: $GATE_CMD (timeout ${GATE_TIMEOUT}s)"
  local rc=0
  local -a TO=()
  # timeout：Linux coreutils 自带；macOS 无则用 perl 兜底（服务器是 Linux，本机测试才需要）
  if command -v timeout >/dev/null 2>&1; then TO=(timeout "$GATE_TIMEOUT"); else TO=(perl -e 'alarm shift; exec @ARGV' "$GATE_TIMEOUT"); fi
  ( cd "$REPO" && read -r -a GATE_ARR <<<"$GATE_CMD" && "${TO[@]}" "${GATE_ARR[@]}" ) >>"$LOG" 2>&1 && rc=0 || rc=$?
  log "gate rc=$rc"
  return $rc
}

restart_services() {
  local svc rc=0
  [ -n "$RESTART_SERVICES" ] || { log "restart: (none)"; return 0; }
  for svc in $RESTART_SERVICES; do
    if ! systemctl list-unit-files "$svc.service" >/dev/null 2>&1; then
      log "restart: $svc skipped (unit not found)"; continue
    fi
    log "restart: $svc"
    if ! systemctl restart "$svc" >>"$LOG" 2>&1; then rc=5; alert "restart failed: $svc"; fi
  done
  return $rc
}

cmd_apply() {
  local before after r rc
  before="$(head_sha)"
  "${G[@]}" fetch -q "$REMOTE" "$BRANCH" || { alert "fetch failed"; exit 3; }
  r="$(remote_sha)"; [ -n "$r" ] || { alert "no $REMOTE/$BRANCH ref"; exit 3; }
  if is_dirty; then
    alert "worktree dirty, refuse to sync (see $LOG)"; "${G[@]}" status --porcelain --untracked-files=no | head -20 >>"$LOG" || true
    state_write refused '{"reason":"dirty"}'; exit 3
  fi
  if [ "$before" = "$r" ]; then log "already at $r"; state_write noop "{\"head\":\"$r\"}"; exit 2; fi
  # 只允许 ff；分叉一律拒绝（人工介入）
  if ! "${G[@]}" merge-base --is-ancestor "$before" "$r"; then
    alert "diverged: HEAD $before is not ancestor of $r; manual merge required"
    state_write refused "{\"reason\":\"diverged\",\"head\":\"$before\",\"remote\":\"$r\"}"; exit 3
  fi
  log "ff: ${before:0:12} -> ${r:0:12}"
  "${G[@]}" merge --ff-only "$r" >>"$LOG" 2>&1 || { alert "ff-only failed"; exit 3; }
  after="$(head_sha)"
  state_write ff "{\"from\":\"$before\",\"to\":\"$after\"}"
  if run_gate; then
    rc=0; restart_services || rc=$?
    # 六仓裸镜像预热（PR 模式 prepare 依赖）：随 sync 周期刷新 /srv/sofa-mirrors 对象，
    # 防 main 推进后 prepare 全量 HTTPS fetch 超时。失败只记日志不阻断 sync（prepare 有 5 次重试兜底）。
    # Warm six bare mirrors after sync so prepare never does a cold full fetch (see mirror-warm.sh).
    if [ -x "${STATION_MIRROR_WARM:-/opt/sofagent/apps/channel-dsh/station/deploy/mirror-warm.sh}" ]; then
      "${STATION_MIRROR_WARM:-/opt/sofagent/apps/channel-dsh/station/deploy/mirror-warm.sh}" apply >>"$LOG" 2>&1 \
        || log "mirror-warm: partial/failed (see $LOG), sync continues"
    fi
    state_write applied "{\"head\":\"$after\",\"prev\":\"$before\",\"restart_rc\":$rc}"
    log "APPLIED $after (prev $before)"
    exit $rc
  else
    log "gate red -> rollback to $before"
    "${G[@]}" reset -q --hard "$before" >>"$LOG" 2>&1 || true
    state_write rolled_back "{\"from\":\"$after\",\"to\":\"$before\"}"
    alert "gate red on $after, rolled back to $before"
    exit 4
  fi
}

cmd_rollback() {
  local prev rc
  prev="$(tail -50 "$STATE" 2>/dev/null | grep '"applied"' | tail -1 | sed -n 's/.*"prev":"\([0-9a-f]*\)".*/\1/p')"
  [ -n "$prev" ] || { log "no prev head recorded"; exit 3; }
  log "rollback -> $prev"
  "${G[@]}" reset -q --hard "$prev" >>"$LOG" 2>&1
  rc=0; restart_services || rc=$?
  state_write rollback "{\"to\":\"$prev\",\"restart_rc\":$rc}"
  exit $rc
}

case "${1:-}" in
  status)   cmd_status ;;
  apply)    cmd_apply ;;
  rollback) cmd_rollback ;;
  *) echo "usage: $0 status|apply|rollback" >&2; exit 1 ;;
esac
