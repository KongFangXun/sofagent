#!/bin/sh
# apps/deploy/deploy.sh: push the sofagent source tree to a target server, then run the post step there.
#
# Two files, two sides:
#   apps/deploy/deploy.sh  runs on the controller machine: resolve version, rsync push, invoke post
#   apps/deploy/post.sh    runs on the server ($POST_PATH): chown, DEPLOY_VERSION, git commit, verify, restart
#
# Required env:
#   SOFAGENT_DEPLOY_HOST       SSH target (e.g. root@<host>); fails closed (exit 2) when unset
# Optional env:
#   SOFAGENT_DEPLOY_REPO       local repo root (default: two levels above this script)
#   SOFAGENT_DEPLOY_DEST       remote deployment directory (default: /opt/sofagent)
#   SOFAGENT_DEPLOY_POST_PATH  remote post-step script path (default: /opt/sofagent-post.sh)
#   SOFAGENT_DEPLOY_RETRY_MAX  max retry attempts for transfer/read steps (default: 3)
#   SOFAGENT_DEPLOY_RETRY_PAUSE seconds between retries (default: 60)
#
# Four pitfalls encoded here:
#   1. exclude list must be complete (a missed .fdeing once pushed local scratch into the repo)
#   2. no --delete (export.json is a gitignored runtime file; deleting it breaks ontology load)
#   3. rsync carries the source uid over, git then reports dubious ownership -> chown -R root:root
#   4. tracked file count = source files + 1 (DEPLOY_VERSION only; fixtures/export.json is gitignored and stays untracked)
#
# Retry policy: only transfer and read-only network steps are retried. The post step is
# deliberately NOT retried because it mutates state (commit, restart); it is idempotent if rerun.
#
# Usage: SOFAGENT_DEPLOY_HOST=root@<host> sh apps/deploy/deploy.sh [--push-post]
#   --push-post   copy apps/deploy/post.sh to $POST_PATH before deploying, chmod +x, verify sha256
# Exit:  0 ok, 1 post-step or hash failure, 2 usage/config error, 255 transport

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=${SOFAGENT_DEPLOY_REPO:-$(cd "$HERE/../.." && pwd)}
HOST=${SOFAGENT_DEPLOY_HOST:-}
DEST=${SOFAGENT_DEPLOY_DEST:-/opt/sofagent}
POST_PATH=${SOFAGENT_DEPLOY_POST_PATH:-/opt/sofagent-post.sh}
POST_SRC="$HERE/post.sh"

RETRY_MAX=${SOFAGENT_DEPLOY_RETRY_MAX:-3}
RETRY_PAUSE=${SOFAGENT_DEPLOY_RETRY_PAUSE:-60}

SSH="ssh -o ConnectTimeout=15 -o BatchMode=yes"

retry() {
  attempt=0
  while [ "$attempt" -lt "$RETRY_MAX" ]; do
    if "$@"; then
      return 0
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -lt "$RETRY_MAX" ]; then
      echo "[deploy] retry $attempt/$RETRY_MAX in ${RETRY_PAUSE}s: $*" >&2
      sleep "$RETRY_PAUSE"
    fi
  done
  echo "[deploy] FAIL after $RETRY_MAX attempts: $*" >&2
  return 1
}

PUSH_POST=0
for arg in "$@"; do
  case "$arg" in
    --push-post) PUSH_POST=1 ;;
    -h|--help)
      echo "usage: SOFAGENT_DEPLOY_HOST=root@<host> sh $0 [--push-post]"
      exit 0
      ;;
    *)
      echo "usage: SOFAGENT_DEPLOY_HOST=root@<host> sh $0 [--push-post]" >&2
      exit 2
      ;;
  esac
done

if [ -z "$HOST" ]; then
  echo "[deploy] FAIL SOFAGENT_DEPLOY_HOST is required (e.g. SOFAGENT_DEPLOY_HOST=root@<host>)" >&2
  exit 2
fi

case "$DEST" in
  /*) : ;;
  *)
    echo "[deploy] FAIL SOFAGENT_DEPLOY_DEST must be absolute: $DEST" >&2
    exit 2
    ;;
esac

if [ ! -d "$REPO/.git" ]; then
  echo "[deploy] FAIL repo is not a git clone: $REPO" >&2
  exit 2
fi

VERSION=$(cd "$REPO" && git rev-parse --short HEAD)
SRC_FILES=$(cd "$REPO" && git ls-tree -r "$VERSION" --name-only | wc -l | tr -d ' ')
EXPECT=$((SRC_FILES + 1))

echo "[deploy] version=$VERSION src_files=$SRC_FILES expect_files=$EXPECT retry_max=$RETRY_MAX pause=${RETRY_PAUSE}s"

# 远端命令串里的路径必须转义后再插值（R1-05）：裸插值下 `DEST='/opt/x;echo INJECTED'` 会变成命令分隔符注入，
# 含空格则参数撕裂（`chmod +x /opt/post step.sh` 双参）。printf '%q' 给出单参 shell 转义。
Q_DEST=$(printf '%q' "$DEST")
Q_POST=$(printf '%q' "$POST_PATH")
Q_VERSION=$(printf '%q' "$VERSION")
Q_EXPECT=$(printf '%q' "$EXPECT")

# 本地 sha256：shasum 缺席回落 openssl dgst -sha256；两者都不可用则 fail-closed（退 1）。
local_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -c1-64
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}' | cut -c1-64
  else
    echo "[deploy] FAIL neither shasum nor openssl is available to hash $1" >&2
    return 1
  fi
}

# 0) optional: refresh the post step on the server first.
if [ "$PUSH_POST" -eq 1 ]; then
  if [ ! -f "$POST_SRC" ]; then
    echo "[deploy] FAIL post script missing: $POST_SRC" >&2
    exit 1
  fi
  echo "[deploy] push post step $POST_SRC -> $HOST:$POST_PATH"
  retry scp -o ConnectTimeout=15 -o BatchMode=yes "$POST_SRC" "$HOST:$POST_PATH"
  retry $SSH "$HOST" "chmod +x $Q_POST"

  local_sum=$(local_sha256 "$POST_SRC") || exit 1
  remote_sum=$(retry $SSH "$HOST" "sha256sum $Q_POST | cut -c1-64")
  if [ "$local_sum" != "$remote_sum" ]; then
    echo "[deploy] FAIL post step hash mismatch" >&2
    echo "[deploy] local=$local_sum remote=$remote_sum" >&2
    exit 1
  fi
  echo "[deploy] post step hash ok $local_sum"
fi

# 1) rsync: full exclude list, no --delete
retry rsync -az \
  --exclude='.git' \
  --exclude='.workbuddy' \
  --exclude='.sofagent' \
  --exclude='.seal' \
  --exclude='node_modules' \
  --exclude='.DS_Store' \
  --exclude='.fdeing*' \
  --exclude='.ratchet-*' \
  -e "$SSH" \
  "$REPO/" "$HOST:$DEST/"

echo "[deploy] rsync done"

# 2)~6) post step on the server; dest is passed in so it has exactly one definition.
# 路径经 printf '%q' 转义后再插值（R1-05）：远端 shell 收到的是单参，不被 ; / 空格 撕裂或注入。
$SSH "$HOST" "$Q_POST $Q_VERSION $Q_EXPECT $Q_DEST"
