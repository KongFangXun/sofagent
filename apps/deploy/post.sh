#!/bin/sh
# apps/deploy/post.sh: runs on the server after rsync has pushed the source tree.
#
# Usage: /opt/sofagent-post.sh <version> <expect_files> <dest>
#   version        short sha of the source repo HEAD, recorded into DEPLOY_VERSION
#   expect_files   expected count of tracked files (= source files + DEPLOY_VERSION; export.json is gitignored, stays untracked)
#   dest           absolute path of the deployment directory (passed in, never defaulted)
#
# Optional env:
#   SOFAGENT_DEPLOY_SERVICE  systemd unit to restart (default: sofagent-console)
#
# Exit codes: 0 ok, 1 check failed, 2 usage error
#
# Why the runtime excludes live in .git/info/exclude instead of .gitignore:
#   rsync overwrites the repo .gitignore with the source copy on every deploy,
#   which would drop .seal/ .fdeing/ from the ignore set and let git add -A
#   swallow the seal ledger into the repo. .git/info/exclude survives rsync.
set -eu

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <version> <expect_files> <dest>" >&2
  exit 2
fi

SERVICE=${SOFAGENT_DEPLOY_SERVICE:-sofagent-console}

VERSION="$1"
EXPECT="$2"
DEST="$3"

case "$DEST" in
  /*) : ;;
  *)
    echo "[post] FAIL dest must be absolute: $DEST" >&2
    exit 1
    ;;
esac
if [ ! -d "$DEST" ]; then
  echo "[post] FAIL dest does not exist: $DEST" >&2
  exit 1
fi

case "$EXPECT" in
  ''|*[!0-9]*)
    echo "[post] FAIL expect_files must be a non-negative integer: $EXPECT" >&2
    exit 2
    ;;
esac

# 允许前导零：纯字符串去前导零（全零归一为 0），再按字符串长度与字典序判 int64 上限
LC_ALL=C
export LC_ALL=C
EXPECT_NORM=$(printf '%s\n' "$EXPECT" | sed 's/^0*//')
if [ -z "$EXPECT_NORM" ]; then
  EXPECT_NORM=0
fi
if [ "${#EXPECT_NORM}" -gt 19 ]; then
  echo "[post] FAIL expect_files exceeds int64 max: $EXPECT" >&2
  exit 2
fi
  # shellcheck disable=SC2071  # 定长 19 位纯数字串按字典序比上界：bash -gt 算术在接近 2^63 时会溢出回绕
if [ "${#EXPECT_NORM}" -eq 19 ] && [ "$EXPECT_NORM" \> "9223372036854775807" ]; then
  echo "[post] FAIL expect_files exceeds int64 max: $EXPECT" >&2
  exit 2
fi

BACKUP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/post-deploy-bak.XXXXXX") || exit 1
HAD_DEP=0
HAD_INDEX=0
if [ -f "$DEST/DEPLOY_VERSION" ]; then
  cp "$DEST/DEPLOY_VERSION" "$BACKUP_DIR/DEPLOY_VERSION"
  HAD_DEP=1
fi
if [ -f "$DEST/.git/index" ]; then
  cp "$DEST/.git/index" "$BACKUP_DIR/index"
  HAD_INDEX=1
fi
DEPLOY_DONE=0
restore_on_fail() {
  _rc=$?
  if [ "$_rc" -ne 0 ] && [ "$DEPLOY_DONE" -ne 1 ]; then
    if [ "$HAD_DEP" -eq 1 ]; then
      cp "$BACKUP_DIR/DEPLOY_VERSION" "$DEST/DEPLOY_VERSION" || true
    else
      rm -f "$DEST/DEPLOY_VERSION"
    fi
    if [ "$HAD_INDEX" -eq 1 ]; then
      cp "$BACKUP_DIR/index" "$DEST/.git/index" || true
    else
      rm -f "$DEST/.git/index"
    fi
  fi
  rm -rf "$BACKUP_DIR"
}
trap restore_on_fail EXIT
trap 'exit 1' HUP INT TERM

chown -R root:root "$DEST"
echo "$VERSION" > "$DEST/DEPLOY_VERSION"
cd "$DEST"

printf '.sofagent/\n.seal/\nnode_modules/\n.DS_Store\n.fdeing/\n.ratchet-*\n.workbuddy/\n' > .git/info/exclude
git rm -r --cached .seal >/dev/null 2>&1 || true
git rm -r --cached .fdeing >/dev/null 2>&1 || true
git rm -r --cached .workbuddy >/dev/null 2>&1 || true
# 循环治理工作间目录（顶层与嵌套）一律不入跟踪集：已跟踪的走私件在此清掉
git rm -r --cached -- '.ratchet-*' '*/.ratchet-*' >/dev/null 2>&1 || true

# 先 git add -A 并核对跟踪集，通过后才 commit，失败不留坏 commit
git add -A
# 已跟踪件不得含 .ratchet-*（顶层或嵌套）：exclude 只管未跟踪件，已 add 的要在这里拦
ratchet_bad=$(git ls-files -- '.ratchet-*' '*/.ratchet-*')
if [ -n "$ratchet_bad" ]; then
  echo "[post] FAIL tracked .ratchet-* files:" >&2
  printf '%s\n' "$ratchet_bad" >&2
  exit 1
fi

n=$(git ls-files | wc -l | tr -d ' ')
if [ "$n" != "$EXPECT_NORM" ]; then
  echo "[post] FAIL files=$n expected=$EXPECT" >&2
  echo "[post] hint: too many means rsync exclude missed a directory; too few means a source file was not transferred (gitignored runtime files like fixtures/export.json are not counted)" >&2
  exit 1
fi

if git diff --cached --quiet; then
  echo "[post] no change, skip commit"
else
  git -c user.email=deploy@local -c user.name=deploy commit -qm "deploy $VERSION"
  echo "[post] committed: $(git log --oneline -1)"
fi

systemctl restart "$SERVICE" || { echo "[post] FAIL systemctl restart $SERVICE" >&2; exit 1; }
sleep 3
systemctl is-active "$SERVICE" || { echo "[post] FAIL systemctl is-active $SERVICE" >&2; exit 1; }
DEPLOY_DONE=1
echo "[post] OK version=$VERSION files=$n"
