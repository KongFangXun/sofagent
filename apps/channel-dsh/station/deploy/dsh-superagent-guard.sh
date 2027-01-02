#!/usr/bin/env bash
# AIR Station 巡检守卫（systemd 口径）· 不改上游 scripts/dsh-superagent
# 退出码对齐上游：0 健康 / 1 需拉起 / 2 组件错 / 3 setup 待人
# 人工停尊重：/opt/dsh-superagent/.artifacts/control/profiles/<profile>/manually-stopped 存在则不动
set -u
PROFILE="${1:-superagent}"
UNIT="dsh-superagent.service"
LOG=/var/log/dsh-superagent.log
STATE_URL="http://127.0.0.1:13082/orchestrator/api/state"
MARKER="/opt/dsh-superagent/.artifacts/control/profiles/$PROFILE/manually-stopped"

health() {
  local token jar
  token=$(grep -oE "token=[A-Za-z0-9_-]+" "$LOG" 2>/dev/null | tail -1 | cut -d= -f2)
  [ -z "$token" ] && { echo '{"error":"no_token"}'; return 1; }
  jar=$(mktemp /tmp/dsh-guard-jar-XXXXXX)
  curl -s -m 5 -c "$jar" -o /dev/null "http://127.0.0.1:13082/?token=$token"
  curl -s -m 5 -b "$jar" -H "x-orchestrator-request: 1" "$STATE_URL"
  rm -f "$jar"
}

if [ -e "$MARKER" ]; then
  echo "{\"manually_stopped\":true,\"unit\":\"$UNIT\",\"action\":\"none\"}"
  exit 0
fi

active=$(systemctl is-active "$UNIT" 2>/dev/null || true)
if [ "$active" != "active" ]; then
  echo "{\"active\":\"$active\",\"action\":\"restart\"}"
  systemctl start "$UNIT"
  sleep 8
  active2=$(systemctl is-active "$UNIT" 2>/dev/null || true)
  echo "{\"after\":\"$active2\"}"
  [ "$active2" = "active" ] && exit 0 || exit 1
fi

state=$(health 2>/dev/null || echo '{"error":"unreachable"}')
runtime=$(echo "$state" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);console.log(j.health?.runtime?.state||j.error||'unknown');const e=Object.entries(j.health||{}).filter(([k,v])=>k!=='runtime'&&v.state==='error').map(([k])=>k);if(e.length)console.error('ERR:'+e.join(','));if(j.setup?.problem)console.error('SETUP:'+j.setup.problem)}catch(e){console.log('parse_error')}})")
case "$runtime" in
  ready|paused) 
    errs=$(echo "$state" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(Object.entries(j.health||{}).filter(([k,v])=>k!=='runtime'&&v.state==='error').length)})")
    [ "$errs" = "0" ] && { echo "{\"runtime\":\"$runtime\",\"action\":\"none\"}"; exit 0; } || { echo "{\"runtime\":\"$runtime\",\"part_errors\":$errs}"; exit 2; } ;;
  *) echo "{\"runtime\":\"$runtime\",\"action\":\"restart\"}"; systemctl restart "$UNIT"; sleep 10; exit 1 ;;
esac
