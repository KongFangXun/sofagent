#!/usr/bin/env bash
# mirror-warm.sh —— 六仓裸镜像预热（防 prepare 全量 HTTPS fetch 超时）
# 背景：/etc/hosts 钉 20.6.7.17 tcp443 已死，空裸镜像全量 HTTPS fetch 必超时（45s×5）；
#       ssh 22 经此 IP 通。对象预热后 prepare 的 HTTPS 增量 fetch 0.8–1.6s。
# 原理：prepare 隔离 env 无凭据，不能 fetch；本脚本以 root 凭据经 ssh 预热对象，
#       prepare 只需做本地 refs 对齐（秒级）。
# 用法（root）：mirror-warm.sh [status|apply]
#   status  只读：六仓 refs/heads/main vs GitHub main
#   apply   ssh fetch 六仓裸镜像（五仓 deploy key，s1m 专属 key）
# 退出码：0 全过 / 1 部分失败 / 2 全败
set -uo pipefail

MIRROR_ROOT="${MIRROR_ROOT:-/srv/sofa-mirrors}"
OWNER="${GITHUB_OWNER:-KongFangXun}"
LOG_TAG="mirror-warm"

# 五公共仓用 deploy key；s1m private 仓用专属 key（deploy key 一把只能绑一仓）
DEPLOY_KEY="/root/.ssh/id_ed25519_github_deploy"
S1M_KEY="/root/.ssh/id_ed25519_s1m"
REPOS="sofagent sofagent-s1a sofagent-seal sofagent-s1m sofagent-ratchet sofagent-fdeing"

key_for() { [ "$1" = "sofagent-s1m" ] && echo "$S1M_KEY" || echo "$DEPLOY_KEY"; }

run_git() { git -c safe.directory=* -c core.hooksPath=/dev/null "$@"; }

cmd_status() {
  local fail=0
  for repo in $REPOS; do
    local mirror="$MIRROR_ROOT/$repo.git"
    if [ ! -d "$mirror" ]; then
      echo "$repo MIRROR_MISSING"
      fail=$((fail + 1)); continue
    fi
    local local_sha remote_sha
    local_sha="$(run_git -C "$mirror" rev-parse --short refs/heads/main 2>/dev/null || echo none)"
    remote_sha="$(timeout 15 git -c "core.sshCommand=ssh -i $(key_for "$repo") -o IdentitiesOnly=yes" ls-remote "git@github.com:$OWNER/$repo.git" refs/heads/main 2>/dev/null | cut -c1-7)"
    if [ -z "$remote_sha" ]; then
      echo "$repo local=$local_sha remote=UNREACHABLE"
      fail=$((fail + 1))
    elif [ "$local_sha" = "$remote_sha" ]; then
      echo "$repo local=$local_sha remote=$remote_sha OK"
    else
      echo "$repo local=$local_sha remote=$remote_sha BEHIND"
    fi
  done
  return $fail
}

cmd_apply() {
  local fail=0 total=0
  for repo in $REPOS; do
    total=$((total + 1))
    local mirror="$MIRROR_ROOT/$repo.git"
    local key
    key="$(key_for "$repo")"
    if [ ! -d "$mirror" ]; then
      echo "[$LOG_TAG] $repo MIRROR_MISSING (run: git init --bare $mirror)"
      fail=$((fail + 1)); continue
    fi
    if [ ! -f "$key" ]; then
      echo "[$LOG_TAG] $repo KEY_MISSING $key"
      fail=$((fail + 1)); continue
    fi
    local t0 t1 rc
    t0=$(date +%s)
    if timeout 120 git -c safe.directory=* -c core.hooksPath=/dev/null \
      -c "core.sshCommand=ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
      -C "$mirror" fetch --prune "git@github.com:$OWNER/$repo.git" "+refs/heads/main:refs/heads/main" 2>&1 | tail -1; then
      rc=0
    else
      rc=$?
    fi
    t1=$(date +%s)
    if [ $rc -eq 0 ]; then
      echo "[$LOG_TAG] $repo OK $((t1 - t0))s main=$(run_git -C "$mirror" rev-parse --short refs/heads/main)"
    else
      echo "[$LOG_TAG] $repo FETCH_FAILED rc=$rc $((t1 - t0))s"
      fail=$((fail + 1))
    fi
  done
  echo "[$LOG_TAG] done $((total - fail))/$total ok"
  [ $fail -eq 0 ] && return 0
  [ $fail -eq $total ] && return 2
  return 1
}

case "${1:-}" in
  status) cmd_status ;;
  apply)  cmd_apply ;;
  *) echo "usage: $0 status|apply" >&2; exit 1 ;;
esac
