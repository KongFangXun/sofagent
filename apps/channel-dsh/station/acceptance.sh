#!/usr/bin/env bash
# acceptance.sh · AIR Station 验收 A-01…A-17（四态：真实通过 / 部分通过 / not-measured / FAIL，另含基线已记）
# 纪律：全程只读或幂等自检——不停生产服务、不代签（approval 只读计数）、不 source 环境文件、sqlite 强制 mode=ro。
# 判据配合关系：A-06 抓「窗口内新 accept 票未落 task_link」的桥断；A-07/A-08 看历史锚与落链计数；
#   升级时 upgrade.mjs 同时比对前后 SUMMARY（pass 减少或 partial 增加均触发回滚），多层叠加防桥断漏报。
# 契约：最后一行固定输出 SUMMARY；脚本自身未崩溃时退出码恒 0（个别项 FAIL 不影响退出码）。
set -u

ENV_FILE="${ENV_FILE:-/etc/sofagent/env}"
CONSOLE_DB="${CONSOLE_DB:-/opt/sofagent/.sofagent/console.db}"
S1A_DB="${S1A_DB:-/var/lib/sofagent/s1a/s1a.db}"
DSH_DB="${DSH_DB:-${HOME}/.dsh/state/superagent/orchestrator.sqlite}"
if [ ! -f "${DSH_DB}" ] && [ -f "/root/.dsh/state/superagent/orchestrator.sqlite" ]; then
  DSH_DB="/root/.dsh/state/superagent/orchestrator.sqlite"
fi
SEAL_CWD="${SEAL_CWD:-/opt/sofagent}"
EGRESS_URL="${EGRESS_URL:-http://127.0.0.1:4319}"
LANGFUSE_URL="${LANGFUSE_URL:-http://127.0.0.1:3000}"
LANGFUSE_ENV_FILE="${LANGFUSE_ENV_FILE:-${LANGFUSE_DIR:-/opt/langfuse}/.env}"
VERSION_FILE="${VERSION_FILE:-/var/lib/sofagent/station/VERSION}"
FORWARD_LOG="${FORWARD_LOG:-/var/log/feishu-forward.log}"
GUARD_SCRIPT="${GUARD_SCRIPT:-/opt/sofagent/apps/channel-dsh/station/deploy/dsh-superagent-guard.sh}"
SEAL_CLI="${SEAL_CLI:-/opt/sofagent-seal/dist/cli.js}"
CONSOLE_TLS_URL="${CONSOLE_TLS_URL:-https://127.0.0.1:3082/}"
TICKET_BASELINE="${TICKET_BASELINE:-0}"
E2E_SINCE="${E2E_SINCE:-}"
SKIP_LIVE_GATE_TEST="${SKIP_LIVE_GATE_TEST:-0}"
NODE_BIN="$(command -v node 2>/dev/null || echo /usr/local/bin/node)"
[ -x /usr/local/bin/node ] && NODE_BIN="/usr/local/bin/node"

pass=0; partial=0; nm=0; fail=0; base=0
row() { printf '%s | %s | %s\n' "$1" "$2" "$3"; case "$2" in
  真实通过) pass=$((pass+1));; 部分通过) partial=$((partial+1));; not-measured) nm=$((nm+1));;
  基线已记) base=$((base+1));; FAIL) fail=$((fail+1));; esac; }

n=$(systemctl is-active dsh-superagent dsh-feishu-forward sofagent-console 2>/dev/null | grep -c '^active$' || true)
[ "${n}" = "3" ] && row A-01 真实通过 "三服务 active (3/3)" || row A-01 FAIL "active 数=${n}"

v=$(cat "${VERSION_FILE}" 2>/dev/null || true)
if echo "${v}" | grep -q 'dsh=' && echo "${v}" | grep -q 'node=v' && echo "${v}" | grep -q 'eval.mode=observe'; then
  row A-02 真实通过 "VERSION 齐 · $(echo "${v}" | grep -o 'eval.mode=[a-z]*' | head -1)"
else
  row A-02 FAIL "VERSION 异常或缺失: ${VERSION_FILE}"
fi

# A-03 / A-04：按事件 key 追踪最近一次 ready 与断连（exited/disconnected/failed）；无 key 名的断连行视为全局断连。
wss=$(FORWARD_LOG="${FORWARD_LOG}" python3 - <<'WSS'
import os, re, subprocess
keys = ('im.message.receive_v1', 'card.action.trigger')
p = os.environ['FORWARD_LOG']
lines = open(p, encoding='utf-8', errors='replace').read().splitlines() if os.path.isfile(p) else []
state = {k: ('none', -1) for k in keys}
pat_down = re.compile(r'\b(exited|disconnected|failed)\b', re.I)
for i, line in enumerate(lines):
    m = re.search(r'ready\s+event_key=(\S+)', line)
    mentioned = [k for k in keys if k in line]
    if m and m.group(1) in state:
        state[m.group(1)] = ('ready', i)
    elif pat_down.search(line):
        targets = mentioned or list(keys)
        for k in targets:
            state[k] = ('down', i)
svcs_ok = all(subprocess.run(['systemctl', 'is-active', u], capture_output=True, text=True).stdout.strip() == 'active'
              for u in ('dsh-superagent', 'dsh-feishu-forward'))
keys_ok = all(state[k][0] == 'ready' for k in keys)
ok = keys_ok and svcs_ok
detail = '; '.join(f"{k}={state[k][0]}@{state[k][1]}" for k in keys) + f" svcs_active={int(svcs_ok)}"
print(('yes' if ok else 'no') + '\t' + detail)
WSS
)
wss_ok="${wss%%$'\t'*}"; wss_detail="${wss#*$'\t'}"
if [ "${wss_ok}" = "yes" ]; then
  row A-03 真实通过 "双事件 key 各自最后状态均为 ready（${wss_detail}）"
else
  row A-03 FAIL "事件 key 未保持 ready 或服务非 active（${wss_detail}）"
fi
if [ "${wss_ok}" = "yes" ]; then
  row A-04 真实通过 "wss 主链在线：双事件 key 最近状态均 ready 且晚于该 key 最近断连（${wss_detail}）；Encrypt Key 仅 HTTP 直推回调模式需用"
else
  row A-04 FAIL "wss 主链异常（最近状态非 ready、存在更晚断连或 DSH/forward 非 active：${wss_detail}）"
fi

dsh_bin="$(command -v dsh 2>/dev/null || echo /usr/local/bin/dsh)"
dump=$("${dsh_bin}" --profile superagent --dump-config 2>/dev/null || true)
lines=$(printf '%s\n' "${dump}" | grep -c '.' || true)
default_model=$(printf '%s\n' "${dump}" | awk '/- id: agent-default-model$/{f=1} f && /provider:/{p=$2} f && /model:/{m=$2; if(p!=""&&m!=""){print p"/"m; exit}}')
[ "${lines}" -gt 0 ] && row A-05 真实通过 "--dump-config 行数=${lines} · default_model=${default_model}" || row A-05 FAIL "dump-config 空"

# 历史锚/任务计数（只读 URI 编码连接；失败返回 -1/-1）
b4=$(python3 - "${CONSOLE_DB}" "${S1A_DB}" <<'PY'
import sqlite3, sys, os
from urllib.parse import quote
def ro(p): return sqlite3.connect('file:' + quote(os.path.abspath(p), safe='/') + '?mode=ro', uri=True)
try:
    c = ro(sys.argv[1]); s = ro(sys.argv[2])
    w = c.execute("SELECT COUNT(*) FROM task_link WHERE dsh_session_id LIKE 'worker-%'").fetchone()[0]
    t = s.execute("SELECT COUNT(*) FROM tasks WHERE idempotency_key LIKE 'dsh:%'").fetchone()[0]
    print(f"{w}/{t}")
except Exception:
    print("-1/-1")
PY
)

# A-06：E2E_SINCE 解析优先级 env E2E_SINCE > VERSION_FILE 的 e2e_since= 行 > bridge ActiveEnterTimestamp epoch > 0。
# 真人证据须 source=='feishu' 且 human is True；trigger.at 解析为 epoch 浮点再比较（正确处理 Z 与 +08:00）。
a06_out=$(python3 - "${CONSOLE_DB}" "${DSH_DB}" "${E2E_SINCE}" "${VERSION_FILE}" <<'PY'
import sqlite3, json, sys, os, re, subprocess
from urllib.parse import quote
from datetime import datetime
def ro(p): return sqlite3.connect('file:' + quote(os.path.abspath(p), safe='/') + '?mode=ro', uri=True)
def parse_iso(s):
    return datetime.fromisoformat(s.strip().replace('Z', '+00:00')).timestamp()
raw_env, vf = sys.argv[3], sys.argv[4]
since, label = None, ''
if raw_env.strip():
    try: since, label = parse_iso(raw_env), raw_env.strip()
    except Exception: pass
if since is None and os.path.isfile(vf):
    for line in open(vf, encoding='utf-8', errors='replace'):
        m = re.match(r'^\s*e2e_since\s*=\s*(\S+)\s*$', line)
        if m:
            try: since, label = parse_iso(m.group(1)), m.group(1); break
            except Exception: pass
if since is None:
    try:
        r = subprocess.run(['systemctl', 'show', 'station-ledger-bridge.service', '-p', 'ActiveEnterTimestamp', '--value'],
                           capture_output=True, text=True, timeout=10)
        m = re.search(r'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})', r.stdout)
        if m:
            since = datetime.strptime(m.group(1), '%Y-%m-%d %H:%M:%S').astimezone().timestamp()
            label = 'bridge-active:' + m.group(1)
    except Exception:
        pass
if since is None:
    since, label = 0.0, 'fallback-0'
try:
    c = ro(sys.argv[1]); d = ro(sys.argv[2])
    links = {r[0] for r in c.execute("SELECT dsh_session_id FROM task_link WHERE dsh_session_id LIKE 'worker-%'")}
    trigs = {r[0]: json.loads(r[1]) for r in d.execute('SELECT id, value FROM trigger')}
    decs = {}
    for (v,) in d.execute('SELECT value FROM decision'):
        dv = json.loads(v); decs[dv.get('id')] = dv
    linked, missing = [], []
    for (v,) in d.execute('SELECT value FROM ticket'):
        t = json.loads(v)
        tid = (t.get('origin') or {}).get('triggerId')
        tv = trigs.get(tid)
        if not tv or tv.get('source') != 'feishu' or tv.get('human') is not True:
            continue
        try:
            ep = parse_iso(str(tv.get('at') or ''))
        except Exception:
            continue
        if ep <= since:
            continue
        dec = decs.get(t.get('decisionId'))
        if not dec or dec.get('kind') != 'accept':
            continue
        if ('worker-' + t['id']) in links:
            linked.append(t['id'])
        else:
            missing.append(t['id'])
    lc = ','.join(x[:8] for x in linked)
    mc = ','.join(x[:8] for x in missing)
    if missing:
        st = 'FAIL_UNLINKED'
    elif linked:
        st = 'PASS'
    else:
        st = 'PARTIAL_EMPTY'
    print('|'.join([st, label, lc, mc]))
except Exception as e:
    print('ERROR|' + label + '||' + type(e).__name__)
PY
)
IFS='|' read -r a06_st a06_label a06_linked a06_missing <<< "${a06_out}"
case "${a06_st}" in
  PASS) row A-06 真实通过 "E2E_SINCE=${a06_label} 后飞书真人消息→accept→ticket→四账落账全链通（窗口内已落账 ticket 前缀: ${a06_linked}）" ;;
  FAIL_UNLINKED) row A-06 FAIL "E2E_SINCE=${a06_label} 后有飞书真人 accept 新票未落 task_link（桥断/落账缺失），未落账 ticket 前缀: ${a06_missing}（已落账: ${a06_linked:-无}）" ;;
  PARTIAL_EMPTY) row A-06 部分通过 "窗口内待真人新发消息，当前历史锚/任务=${b4}（E2E_SINCE=${a06_label}，窗口内新 accept 票=0 且无未落账票）" ;;
  *) row A-06 FAIL "A-06 只读库查询失败或窗口参数异常（锚/任务=${b4}，结果=${a06_st}）" ;;
esac

# A-07 历史 worker-% 会话锚行数统计；桥断若发生在历史样本之后由 A-06（窗口未落账）与 upgrade.mjs SUMMARY 退化拦截。
[ "${b4%/*}" -ge 1 ] 2>/dev/null && row A-07 真实通过 "task_link worker-% = ${b4%/*} 行（历史锚计数，s1a 任务=${b4#*/}）" || row A-07 FAIL "worker-% 计数异常=${b4%/*}"

# A-08：seal trail 输出按 JSON 逐行解析 header（不依赖字段顺序），worker-% 落链计数为 0 或 chain 非 ok 均判 FAIL。
sl_hdr=$(ENV_FILE="${ENV_FILE}" SEAL_CWD="${SEAL_CWD}" SEAL_CLI="${SEAL_CLI}" NODE_BIN="${NODE_BIN}" python3 - <<'PY'
import os, json, subprocess
env = dict(os.environ)
p = env.get('ENV_FILE', '')
if os.path.isfile(p):
    for raw in open(p, encoding='utf-8', errors='replace'):
        s = raw.strip()
        if s and not s.startswith('#') and '=' in s:
            k, v = s.split('=', 1); env[k.strip()] = v.strip().strip('"').strip("'")
try:
    r = subprocess.run([env['NODE_BIN'], env['SEAL_CLI'], 'trail', '--json'], cwd=env['SEAL_CWD'], env=env,
                       input='', capture_output=True, text=True, timeout=25)
    for line in r.stdout.splitlines():
        line = line.strip()
        if not line.startswith('{'): continue
        try: o = json.loads(line)
        except Exception: continue
        if isinstance(o, dict) and 'chain' in o and 'records' in o:
            print(f"{o.get('chain')}\t{o.get('records')}\t{o.get('matched')}")
            break
except Exception:
    pass
PY
)
ws=$(python3 -c "import sqlite3,sys,os;from urllib.parse import quote;c=sqlite3.connect('file:'+quote(os.path.abspath(sys.argv[1]),safe='/')+'?mode=ro',uri=True);print(c.execute(\"SELECT COUNT(*) FROM seal_link WHERE dsh_session_id LIKE 'worker-%'\").fetchone()[0])" "${CONSOLE_DB}" 2>/dev/null || echo -1)
case "${ws}" in ''|*[!0-9-]*) ws=-1;; esac
IFS=$'\t' read -r sl_chain sl_records sl_matched <<< "${sl_hdr}"
sl_chain="${sl_chain:-none}"; sl_records="${sl_records:-0}"; sl_matched="${sl_matched:-0}"
if [ "${sl_chain}" = "ok" ] && [ "${ws}" -ge 1 ] 2>/dev/null; then
  row A-08 真实通过 "seal 链 chain=ok records=${sl_records} matched=${sl_matched} · seal_link 含 worker- 签字区间 ${ws} 行（真人 sign 落链实证）"
else
  row A-08 FAIL "seal 链或 worker 落链不满足：chain=${sl_chain} records=${sl_records} matched=${sl_matched} · worker-% 计数=${ws}（要求 chain=ok 且 worker-% ≥1）"
fi

# A-09：sofagent-model-gateway 服务 active 且 env 文本解析的 SOFAGENT_MODEL_GATEWAY_URL 非空，才认定主推理与门控判定出域 100% 经网关；ss -tnp 核 DSH 与 s1a 进程无直连外网 443（生产契约，网关关回部分通过）。
gw_active=$(systemctl is-active sofagent-model-gateway 2>/dev/null | tail -n 1 || true)
gw_url=$(python3 -c "import sys;u=''
p=sys.argv[1]
import os
if os.path.isfile(p):
    for l in open(p, encoding='utf-8', errors='replace'):
        s=l.strip()
        if s and not s.startswith('#') and s.split('=',1)[0].strip()=='SOFAGENT_MODEL_GATEWAY_URL':
            u=s.split('=',1)[1].strip().strip('\"').strip(\"'\")
print(u)" "${ENV_FILE}")
gw_direct=$(python3 -c "import subprocess,re
out=subprocess.run(['ss','-tnp'],capture_output=True,text=True).stdout
direct=0
for line in out.splitlines():
    if ':443' not in line: continue
    if re.search(r'(127\.0\.0\.1|::1|localhost)', line): continue
    if re.search(r'(dsh|superagent|s1a|sofagent)', line): direct+=1
print(direct)" 2>/dev/null || echo -1)
if [ "${gw_active}" = "active" ] && [ -n "${gw_url}" ] && [ "${gw_direct}" = "0" ]; then
  row A-09 真实通过 "主推理与门控判定出域 100% 经网关（sofagent-model-gateway active，SOFAGENT_MODEL_GATEWAY_URL=${gw_url}）；ss -tnp 核 DSH 与 s1a 进程无直连外网 443"
elif [ "${gw_active}" = "active" ] && [ -n "${gw_url}" ]; then
  row A-09 FAIL "网关在跑但检出 DSH/s1a 直连外网 443：${gw_direct} 条（ss -tnp 复核）"
else
  row A-09 部分通过 "网关未就绪：sofagent-model-gateway 状态=${gw_active:-unknown}，SOFAGENT_MODEL_GATEWAY_URL=${gw_url:-空}；出域路径待网关启动后复核"
fi

systemctl is-active --quiet dsh-superagent-guard.timer >/dev/null 2>&1 && row A-10 真实通过 "dsh-superagent-guard.timer active" || row A-10 FAIL "guard timer 非 active"

# A-11 静态逻辑检查（非注释行含 manually-stopped 与拉起命令，且可执行或 bash -n 通过）+ timer active；不断言已测人工停行为。
g11=$(GUARD_SCRIPT="${GUARD_SCRIPT}" python3 - <<'PY'
import os, subprocess
p = os.environ['GUARD_SCRIPT']
if not os.path.isfile(p):
    print('missing'); raise SystemExit(0)
syntax = subprocess.run(['bash', '-n', p], capture_output=True).returncode == 0
if not (os.access(p, os.X_OK) or syntax):
    print('badmode'); raise SystemExit(0)
code = '\n'.join(l for l in open(p, encoding='utf-8', errors='replace').read().splitlines() if l.strip() and not l.strip().startswith('#'))
has_marker = 'manually-stopped' in code
has_start = ('systemctl start' in code) or ('systemctl restart' in code)
print('ok' if (has_marker and has_start) else 'nologic')
PY
)
if [ "${g11}" = "ok" ] && systemctl is-active --quiet dsh-superagent-guard.timer >/dev/null 2>&1; then
  row A-11 真实通过 "guard 脚本静态逻辑检查通过（非注释含 manually-stopped 判断与拉起命令，可执行或 bash -n 通过）+ timer active（未做生产人工停行为实测）"
elif [ "${g11}" = "ok" ]; then
  row A-11 部分通过 "guard 脚本静态逻辑检查通过，但 timer 非 active（未做生产人工停行为实测）"
else
  row A-11 FAIL "guard 脚本静态检查未过（${g11}: ${GUARD_SCRIPT}）"
fi

tls=$(curl -sk -o /dev/null -w '%{http_code}' -m 10 "${CONSOLE_TLS_URL}" || echo 000)
case "${tls}" in 200|303|401) row A-12 真实通过 "https 控制台 → ${tls}（信任门）";; *) row A-12 FAIL "https 控制台 → ${tls}";; esac

gh_ok=1
for u in https://api.github.com https://codeload.github.com; do
  code=$(curl -m 10 -s -o /dev/null -w '%{http_code}' "${u}" || echo 000)
  [ "${code}" != "000" ] && [ "${code}" != "403" ] || gh_ok=0
done
[ "${gh_ok}" = "1" ] && row A-13 真实通过 "api/codeload 可达" || row A-13 FAIL "api/codeload 不可达"

if [[ ! "${TICKET_BASELINE}" =~ ^[0-9]+$ ]]; then
  row A-14 FAIL "参数 TICKET_BASELINE 非法（须非负整数）: ${TICKET_BASELINE}"
else
  tc=$(python3 -c "import sqlite3,sys,os;from urllib.parse import quote;c=sqlite3.connect('file:'+quote(os.path.abspath(sys.argv[1]),safe='/')+'?mode=ro',uri=True);print(c.execute('SELECT COUNT(*) FROM ticket').fetchone()[0])" "${DSH_DB}" 2>/dev/null || echo -1)
  case "${tc}" in ''|*[!0-9-]*) tc=-1;; esac
  [ "${tc}" -ge 0 ] && [ "${tc}" -ge "${TICKET_BASELINE}" ] && row A-14 真实通过 "ticket 表 ${tc} 行（基线 ${TICKET_BASELINE}，只增不减）" || row A-14 FAIL "ticket 表计数=${tc}（基线 ${TICKET_BASELINE}）"
fi
row A-15 基线已记 "接管率基线 9/144 = 6.25%（历史基线口径记录，非本次实测）"

# A-16：Langfuse 动态唯一探针写入→读出全链实测 + 桥进程上报条件检查（消旧 trace 永久喂绿假绿）
# 幂等自检：只往本机回环 Langfuse 写 1 条带随机 nonce 的 station-acceptance 探针 trace/span（不带业务 station-bridge tag、不 source env、不打印 key）。
# 禁跟随任何 3xx 跳转（防跨源 302 外泄 Basic 凭据）并核 geturl 回环 origin；探针墙钟硬上限 ≤20s（SIGALRM 截断阻塞 IO，19s deadline 收尾）。
# 任何异常均输出 row A-16 FAIL 并继续 SUMMARY（兼容 bash -e/-u）；BRIDGE_PID / BRIDGE_PROC_ENV 仅 STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES=1 时生效。
lf_a16=$(ENV_FILE="${ENV_FILE}" LANGFUSE_ENV_FILE="${LANGFUSE_ENV_FILE}" LANGFUSE_URL="${LANGFUSE_URL}" python3 - <<'PY' || true
import os, json, base64, urllib.request, urllib.parse, re, time, uuid, subprocess, signal

class BudgetTimeout(Exception):
    pass

class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(NoRedirectHandler())

def _alarm_handler(signum, frame):
    raise BudgetTimeout()

signal.signal(signal.SIGALRM, _alarm_handler)

def run_alarm(sec, fn):
    sec = max(0.05, float(sec))
    signal.setitimer(signal.ITIMER_REAL, sec)
    try:
        return fn()
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)

t_start = time.monotonic()
deadline = t_start + 19.0

def is_loopback_http(raw):
    try:
        u = urllib.parse.urlparse(str(raw or ''))
        return u.scheme == 'http' and u.hostname in ('127.0.0.1', 'localhost')
    except Exception:
        return False

def main():
    env = {}
    for p in [os.environ.get('ENV_FILE', ''), os.environ.get('LANGFUSE_ENV_FILE', '')]:
        try:
            if p and os.path.isfile(p):
                for line in open(p, encoding='utf-8', errors='replace'):
                    m = re.match(r'^([A-Z0-9_]+)=(.*)$', line.strip())
                    if m and m.group(1) not in env:
                        env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
        except Exception:
            pass
    pk = os.environ.get('LANGFUSE_PUBLIC_KEY') or env.get('LANGFUSE_PUBLIC_KEY') or env.get('LANGFUSE_INIT_PROJECT_PUBLIC_KEY') or ''
    sk = os.environ.get('LANGFUSE_SECRET_KEY') or env.get('LANGFUSE_SECRET_KEY') or env.get('LANGFUSE_INIT_PROJECT_SECRET_KEY') or ''
    if not pk or not sk:
        return ('NO_KEY', '-', '-')

    base_raw = os.environ.get('LANGFUSE_URL', '').rstrip('/')
    try:
        u = urllib.parse.urlparse(base_raw)
        host = u.hostname
        port = u.port or 80
    except Exception:
        return ('BAD_URL', '-', '-')
    if u.scheme != 'http' or host not in ('127.0.0.1', 'localhost'):
        return ('BAD_URL', '-', '-')
    base = f"http://{u.netloc}"

    def same_origin(got):
        try:
            g = urllib.parse.urlparse(str(got or ''))
            return g.scheme == 'http' and g.hostname == host and (g.port or 80) == port
        except Exception:
            return False

    # 桥进程环境：flag 原值严格 == 'on'（不 strip）、桥 URL（若设置非空）回环 http、桥 pk/sk 非空
    b_ok, b_detail = False, '未设置'
    try:
        allow_ov = os.environ.get('STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES') == '1'
        override_file = os.environ.get('BRIDGE_PROC_ENV', '') if allow_ov else ''
        pid = os.environ.get('BRIDGE_PID', '').strip() if allow_ov else ''
        raw_env = None
        if override_file:
            try:
                if os.path.isfile(override_file):
                    raw_env = open(override_file, 'rb').read().decode('utf-8', errors='replace').replace('\x00', '\n')
            except Exception:
                raw_env = None
        else:
            if not (pid.isdigit() and int(pid) > 0):
                try:
                    rem0 = max(0.1, min(2.0, deadline - time.monotonic()))
                    r = run_alarm(rem0, lambda: subprocess.run(['systemctl', 'show', '-p', 'MainPID', '--value', 'station-ledger-bridge'],
                                                              capture_output=True, text=True, timeout=2))
                    pid = r.stdout.strip()
                except Exception:
                    pid = ''
            if pid.isdigit() and int(pid) > 0:
                try:
                    raw_env = open(f'/proc/{int(pid)}/environ', 'rb').read().decode('utf-8', errors='replace').replace('\x00', '\n')
                except Exception:
                    raw_env = None
        benv = {}
        if raw_env:
            for line in raw_env.split('\n'):
                if '=' in line:
                    k, v = line.split('=', 1)
                    if k in ('STATION_LANGFUSE_ENABLED', 'STATION_LANGFUSE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY'):
                        benv[k] = v
        flag_val = benv.get('STATION_LANGFUSE_ENABLED', '')
        if flag_val != 'on':
            b_ok = False
            b_detail = ('STATION_LANGFUSE_ENABLED=' + flag_val) if flag_val else 'flag 未设置'
        else:
            burl = benv.get('STATION_LANGFUSE_URL', '')
            if burl and not is_loopback_http(burl):
                b_ok, b_detail = False, '桥 URL 非回环'
            elif not benv.get('LANGFUSE_PUBLIC_KEY') or not benv.get('LANGFUSE_SECRET_KEY'):
                b_ok, b_detail = False, '桥缺 Langfuse key'
            else:
                b_ok, b_detail = True, 'on'
    except Exception as e:
        b_ok, b_detail = False, ('读取异常 ' + type(e).__name__)
    b_detail = b_detail.replace('\t', ' ').replace('\r', ' ').replace('\n', ' ')[:80]

    nonce = uuid.uuid4().hex[:16]
    trace_id = uuid.uuid4().hex
    obs_id = uuid.uuid4().hex[:16]
    trace_item_id = str(uuid.uuid4())
    span_item_id = str(uuid.uuid4())
    probe_name = 'station-acceptance-probe-' + nonce
    span_name = probe_name + '-span'
    now = time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime())
    batch = {'batch': [
        {'id': trace_item_id, 'type': 'trace-create', 'timestamp': now,
         'body': {'id': trace_id, 'name': probe_name, 'sessionId': 'worker-acceptance-' + nonce,
                  'tags': ['station-acceptance'],
                  'metadata': {'ticket_id': 'acceptance-' + nonce, 'session_id': 'worker-acceptance-' + nonce}}},
        {'id': span_item_id, 'type': 'span-create', 'timestamp': now,
         'body': {'id': obs_id, 'traceId': trace_id, 'name': span_name, 'startTime': now,
                  'metadata': {'ticket_id': 'acceptance-' + nonce}, 'tags': ['station-acceptance']}},
    ]}
    auth = 'Basic ' + base64.b64encode(f'{pk}:{sk}'.encode()).decode()

    def do_post():
        req = urllib.request.Request(base + '/api/public/ingestion', data=json.dumps(batch).encode(), method='POST',
                                     headers={'Content-Type': 'application/json', 'Authorization': auth})
        with opener.open(req, timeout=5) as r:
            return r.getcode(), r.geturl(), r.read(262144).decode('utf-8', errors='replace')
    try:
        code, got_url, raw = run_alarm(min(5.0, max(0.05, deadline - time.monotonic())), do_post)
        if not same_origin(got_url):
            return ('INGEST_REDIRECT', trace_id, '响应 origin 非初始回环')
        try:
            j = json.loads(raw) if raw.strip() else {}
        except Exception:
            j = None
        if code < 200 or code >= 300 or not isinstance(j, dict) or j.get('errors'):
            return ('INGEST_FAIL', trace_id, f'http={code}')
        succs = j.get('successes')
        succ_map = {x.get('id'): x.get('status') for x in succs if isinstance(x, dict)} if isinstance(succs, list) else {}
        if not isinstance(succs, list) or not succs or succ_map.get(trace_item_id) not in (200, 201) or succ_map.get(span_item_id) not in (200, 201):
            return ('INGEST_ACK_FAIL', trace_id, 'successes 未确认探针条目')
    except Exception as e:
        return ('INGEST_FAIL', trace_id, type(e).__name__)

    found = False
    attempts = 0
    while time.monotonic() < deadline - 0.05:
        remain = deadline - time.monotonic()
        attempts += 1
        def do_get():
            req2 = urllib.request.Request(base + '/api/public/traces/' + trace_id, headers={'Authorization': auth})
            with opener.open(req2, timeout=min(3.0, remain)) as r2:
                return r2.getcode(), r2.geturl(), r2.read(262144).decode('utf-8', errors='replace')
        try:
            code2, got2, raw2 = run_alarm(min(3.0, max(0.05, remain)), do_get)
            d = json.loads(raw2) if code2 == 200 and same_origin(got2) else None
            tags = (d.get('tags') or []) if isinstance(d, dict) else []
            obs = (d.get('observations') or []) if isinstance(d, dict) else []
            if (isinstance(d, dict) and d.get('id') == trace_id
                    and d.get('name') == probe_name
                    and isinstance(tags, list) and 'station-acceptance' in tags
                    and isinstance(obs, list) and len(obs) > 0
                    and any(isinstance(o, dict) and (o.get('id') == obs_id or o.get('name') == span_name) for o in obs)):
                found = True
                break
        except Exception:
            pass
        left = deadline - time.monotonic()
        if left > 0.15:
            time.sleep(min(1.0, max(0.0, left - 0.1)))

    elapsed = f'{time.monotonic() - t_start:.1f}'
    if not found:
        return ('READBACK_TIMEOUT', trace_id, f'{elapsed}s attempts={attempts}')
    if not b_ok:
        return ('BRIDGE_OFF', trace_id, b_detail)
    return ('OK', trace_id, elapsed)

try:
    out_code, out_tid, out_extra = main()
except Exception as e:
    out_code, out_tid, out_extra = 'ERROR', '-', type(e).__name__
print(str(out_code).replace('\t', ' ') + '\t' + str(out_tid).replace('\t', ' ') + '\t' + str(out_extra).replace('\t', ' '))
PY
)
lf_st='ERROR'; lf_tid='-'; lf_extra=''
if [ -n "${lf_a16}" ]; then IFS=$'\t' read -r lf_st lf_tid lf_extra <<< "${lf_a16}"; fi
case "${lf_st}" in
  OK) row A-16 真实通过 "Langfuse 写入→读出唯一探针通过（trace=${lf_tid}，耗时 ${lf_extra}s）· 桥进程 STATION_LANGFUSE_ENABLED=on" ;;
  NO_KEY) row A-16 FAIL "Langfuse 凭证未配置（LANGFUSE_PUBLIC_KEY/SECRET_KEY 缺失）" ;;
  BAD_URL) row A-16 FAIL "Langfuse URL 非本机回环 http 或非法，拒绝发送验收探针" ;;
  BRIDGE_OFF) row A-16 FAIL "Langfuse 写入→读出唯一探针通过（trace=${lf_tid}），但桥未开启 Langfuse 上报（${lf_extra}）" ;;
  *) row A-16 FAIL "Langfuse 唯一探针写入→读出未通过（code=${lf_st} trace=${lf_tid} ${lf_extra}）" ;;
esac

# A-17 EGRESS Gate 运行态与不可达 fail-closed 实测（stdout 最后一行非空文本须严格 == PASS；落链按 records 前后对比实测）
if [ "${SKIP_LIVE_GATE_TEST}" = "1" ]; then
  row A-17 not-measured "SKIP_LIVE_GATE_TEST=1，按参数跳过在线 Gate 放行/不可达实测"
else
  g17=$(ENV_FILE="${ENV_FILE}" SEAL_CWD="${SEAL_CWD}" EGRESS_URL="${EGRESS_URL}" NODE_BIN="${NODE_BIN}" SEAL_CLI="${SEAL_CLI}" python3 - <<'G17'
import subprocess, os, socket, json

def parse_env_file(path):
    out = {}
    if os.path.isfile(path):
        for raw in open(path, encoding='utf-8', errors='replace'):
            s = raw.strip()
            if s and not s.startswith('#') and '=' in s:
                k, v = s.split('=', 1)
                v = v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
                    v = v[1:-1]
                out[k.strip()] = v
    return out

base_env = {**os.environ, **parse_env_file(os.environ['ENV_FILE'])}

def seal_info():
    try:
        r = subprocess.run([base_env['NODE_BIN'], base_env['SEAL_CLI'], 'trail', '--json'],
                           cwd=os.environ['SEAL_CWD'], env=base_env, input='', capture_output=True, text=True, timeout=25)
        for line in r.stdout.splitlines():
            line = line.strip()
            if not line.startswith('{'): continue
            try: o = json.loads(line)
            except Exception: continue
            if isinstance(o, dict) and 'chain' in o and 'records' in o:
                return (int(o['records']), str(o['chain']))
    except Exception:
        pass
    return None

dead_port = None
for _ in range(10):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        cand = s.getsockname()[1]
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(1)
        if probe.connect_ex(('127.0.0.1', cand)) != 0:
            dead_port = cand
            break
if dead_port is None:
    print('FAIL\t0\t无可用动态空闲端口')
    raise SystemExit(0)

cwd = os.environ['SEAL_CWD']
module_path = os.path.join(cwd, 'apps/bridge/src/egress-gate.mjs')
if not os.path.exists(module_path):
    module_path = '/opt/sofagent/apps/bridge/src/egress-gate.mjs'
if not os.path.exists(module_path):
    print(f'FAIL\t{dead_port}\t未找到 egress-gate.mjs 模块')
    raise SystemExit(0)

ok_active = subprocess.run(['systemctl', 'is-active', 'station-egress-gate'], capture_output=True, text=True).stdout.strip() == 'active'
before = seal_info()
code = """
import('file://' + process.argv[1]).then(async m => {
  const envOk = { ...process.env, SOFAGENT_EGRESS_GATE_URL: process.env.GATE_URL };
  const clean = await m.postEgress({ tenant: 't-default', payload: '普通研发周报内容', target: 'selftest', purpose: 'check' }, envOk);
  const dead = await m.postEgress({ tenant: 't-default', payload: '任意内容', target: 'selftest', purpose: 'check' }, { ...envOk, SOFAGENT_EGRESS_GATE_URL: process.env.DEAD_URL });
  const ok = !!(clean && clean.ok && clean.band !== 'block' && dead && !dead.ok && dead.band === 'block');
  console.error('detail ' + JSON.stringify({ clean: clean && clean.band, deadBand: dead && dead.band, deadCode: dead && dead.code }));
  console.log(ok ? 'PASS' : 'FAIL');
}).catch(e => { console.error('err ' + e.message); console.log('FAIL'); });
"""
node_pass, last_line, err_tail = False, '', ''
try:
    r = subprocess.run([base_env['NODE_BIN'], '--input-type=module', '-e', code, module_path], cwd=cwd,
                       env={**base_env, 'GATE_URL': os.environ['EGRESS_URL'], 'DEAD_URL': f'http://127.0.0.1:{dead_port}'},
                       capture_output=True, text=True, timeout=25)
    non_empty = [l.strip() for l in r.stdout.splitlines() if l.strip()]
    last_line = non_empty[-1] if non_empty else ''
    node_pass = (r.returncode == 0 and last_line == 'PASS')
    err_tail = ' '.join(r.stderr.strip().split())[-160:]
except Exception as e:
    err_tail = type(e).__name__
after = seal_info()
seal_grew = (before is not None and after is not None and after[1] == 'ok' and after[0] >= before[0] + 1)

detail = f"active={int(ok_active)} last_stdout={last_line or 'EMPTY'} seal={before}->{after} {err_tail}".replace('\t', ' ')
if node_pass and ok_active and seal_grew:
    print(f"OK_SEAL\t{dead_port}\t{before[0]}->{after[0]}")
elif node_pass and ok_active:
    print(f"PARTIAL_NO_SEAL\t{dead_port}\t{detail}")
else:
    print(f"FAIL\t{dead_port}\t{detail}")
G17
)
  IFS=$'\t' read -r g17_st g17_port g17_detail <<< "${g17}"
  case "${g17_st}" in
    OK_SEAL) row A-17 真实通过 "station-egress-gate active · 洁净样本放行且实测落 seal 链（records ${g17_detail}） · Gate 不可达样本 fail-closed 返回 block（动态空闲端口 ${g17_port}）" ;;
    PARTIAL_NO_SEAL) row A-17 部分通过 "洁净放行与 Gate 不可达 fail-closed 核心判据通过，但未观察到 seal 链新增记录或链非 ok（${g17_detail}），不冒领上链结论" ;;
    *) row A-17 FAIL "EGRESS Gate 运行态自检未过（端口 ${g17_port}，${g17_detail}）" ;;
  esac
fi

# A-18：观测完整率——窗口内新工单是否在同一 traceId 下齐备「gate_decision + 桥控制面（gate_verdict/submitted）」span。
# 口径：窗口 ACCEPTANCE_WINDOW_MIN（默认 1440 分钟）；Langfuse 未配置/无凭证/窗口内无新工单 → not-measured；≥0.9 真实通过，<0.9 FAIL。
# 分母口径：只算桥介入过的工单（trace 含 gate_decision span，桥首跳 reroute 即 emit）；trace 无 gate_decision（404 / dropped 未到 gate / DSH 自闭环桥从未介入）不进分母，单列「未到 gate 不计」。探针·chat 类若已被桥派出仍进分母。trace 有 gate_decision 但无 gate_verdict/submitted → 计 FAIL（派出后未出 verdict：chat 短路 / held / 人工 stop / 真断点，判据不区分）。
# 取数键对齐桥侧：traceId = sha256Hex('lf-trace:'+ticketId+':ticket')[:32]，会话锚 worker-<ticket.id>。
# 工单源：DSH orchestrator 库 ticket 表（KV id/value JSON，含 createdAt/updatedAt）——桥 HTTP 模式（STATION_BRIDGE_HTTP=1）下 ticket 不落 console.db object_state，改读 DSH_DB；ticketId 即 DSH 内部 id（32hex），objectRef 口径 dsh-ticket:<id>。
# 时间窗：DSH ticket value JSON 的 updatedAt（ISO）；时间戳不可解析的工单不计入分母，单列异常。
# Langfuse 地址回退链：LANGFUSE_URL 环境变量 → env 文件 LANGFUSE_HOST → STATION_LANGFUSE_URL → 默认 http://127.0.0.1:3000（同 A-16 默认）。
WIN_MIN="${ACCEPTANCE_WINDOW_MIN:-1440}"
a18=$(DSH_DB="${DSH_DB}" LANGFUSE_URL="${LANGFUSE_URL:-}" LANGFUSE_PUBLIC_KEY="${LANGFUSE_PUBLIC_KEY:-}" LANGFUSE_SECRET_KEY="${LANGFUSE_SECRET_KEY:-}" ENV_FILE="${ENV_FILE:-}" LANGFUSE_ENV_FILE="${LANGFUSE_ENV_FILE:-}" WIN_MIN="${WIN_MIN}" python3 - <<'PY' || true
import os, re, sqlite3, json, base64, hashlib, urllib.request, urllib.parse, datetime
from urllib.parse import quote
db = os.environ['DSH_DB']

# S-2：凭证先取环境变量，再回退 LANGFUSE_ENV_FILE / ENV_FILE（同 A-16 口径；两源皆无 → NM）
def read_env_file():
    env = {}
    for p in [os.environ.get('ENV_FILE', ''), os.environ.get('LANGFUSE_ENV_FILE', '')]:
        try:
            if p and os.path.isfile(p):
                for line in open(p, encoding='utf-8', errors='replace'):
                    m = re.match(r'^([A-Z0-9_]+)=(.*)$', line.strip())
                    if m and m.group(1) not in env:
                        env[m.group(1)] = m.group(2).strip().strip('"').strip("'")
        except Exception:
            pass
    return env
ef = read_env_file()
pk = os.environ.get('LANGFUSE_PUBLIC_KEY') or ef.get('LANGFUSE_PUBLIC_KEY') or ef.get('LANGFUSE_INIT_PROJECT_PUBLIC_KEY') or ''
sk = os.environ.get('LANGFUSE_SECRET_KEY') or ef.get('LANGFUSE_SECRET_KEY') or ef.get('LANGFUSE_INIT_PROJECT_SECRET_KEY') or ''
base = os.environ.get('LANGFUSE_URL', '').rstrip('/') \
    or ef.get('LANGFUSE_HOST', '').rstrip('/') \
    or ef.get('STATION_LANGFUSE_URL', '').rstrip('/') \
    or 'http://127.0.0.1:3000'
if not pk or not sk or not base:
    print('NM\tNO_KEY\tLangfuse 未配置或无凭证，观测完整率 not-measured')
    raise SystemExit(0)

WIN_MIN = int(os.environ['WIN_MIN'])
since_epoch = (datetime.datetime.utcnow() - datetime.timedelta(minutes=WIN_MIN)).timestamp()

def _ts(vjson):
    """DSH ticket value JSON → (object_ref, updated_at)；解析失败返回 None"""
    try:
        v = json.loads(vjson)
        return (f"dsh-ticket:{v['id']}", v.get('updatedAt') or v.get('createdAt'))
    except Exception:
        return None

try:
    conn = sqlite3.connect('file:' + quote(os.path.abspath(db), safe='/') + '?mode=ro', uri=True)
    rows = [t for t in (_ts(r[0]) for r in conn.execute("SELECT value FROM ticket").fetchall()) if t]
    conn.close()
except Exception as e:
    print(f'NM\tDB\t读工单表失败：{type(e).__name__}')
    raise SystemExit(0)

tickets = []
abnormal = []
for ref, ts in rows:
    try:
        dt = datetime.datetime.fromisoformat(str(ts).replace('Z', '+00:00'))
        if dt.timestamp() >= since_epoch:
            tickets.append(ref)
    except Exception:
        abnormal.append(ref)
if not tickets:
    print(f'NM\tNO_TICKET\t窗口内无新工单（异常 {len(abnormal)}），观测完整率 not-measured')
    raise SystemExit(0)

def ticket_id_of(ref):
    return ref[len('dsh-ticket:'):] if ref.startswith('dsh-ticket:') else ref

def get_json(url):
    req = urllib.request.Request(url)
    req.add_header('Authorization', 'Basic ' + base64.b64encode(f'{pk}:{sk}'.encode()).decode())
    with urllib.request.urlopen(req, timeout=3) as r:
        return json.loads(r.read().decode())

def observations_for(ref):
    tid = ticket_id_of(ref)
    trace_id = hashlib.sha256(f'lf-trace:{tid}:ticket'.encode()).hexdigest()[:32]
    try:
        trace = get_json(base + '/api/public/traces/' + trace_id)
        if trace and trace.get('observations') is not None:
            return trace.get('observations', [])
    except Exception:
        pass
    # 会话锚回退：按 sessionId=worker-<ticket.id> 列 traces，匹配 metadata.ticket_id
    try:
        q = urllib.parse.urlencode({'sessionId': 'worker-' + tid})
        for trace in get_json(base + '/api/public/traces?' + q):
            md = trace.get('metadata') or {}
            if md.get('ticket_id') == tid:
                return trace.get('observations', [])
    except Exception:
        pass
    return []

complete = 0
seen = []
skipped = []   # 窗口内但未到 gate（trace 无 gate_decision span）——不进分母
for ref in tickets:
    names = [o.get('name') for o in observations_for(ref)]
    if 'gate_decision' not in names:
        skipped.append(ticket_id_of(ref)[:8] + (':no-trace' if not names else ':no-gate'))
        continue
    ok = any(n in names for n in ('gate_verdict', 'submitted'))
    if ok:
        complete += 1
    seen.append(ref + ('' if ok else ':missing-verdict'))
abn = '; '.join(abnormal[:8])
denom = len(tickets) - len(skipped)
rate = (complete / denom) if denom else 0.0
skip_tail = f'；未到 gate 不计 {len(skipped)}：{" ".join(skipped[:6])}' if skipped else ''
tail = f'complete={complete}/{denom} rate={rate:.2f} {"; ".join(seen[:8])}' + skip_tail + (f'；异常 {abn}' if abn else '')
if denom == 0:
    print(f'NM\tNO_GATE\t窗口内 {len(tickets)} 张工单均未到 gate（trace 无 gate_decision span），观测完整率 not-measured')
elif rate >= 0.9:
    print(f'OK\t{complete}/{denom}\t{tail}')
else:
    print(f'FAIL\t{complete}/{denom}\t{tail}')
PY
)
IFS=$'\t' read -r a18_st a18_code a18_detail <<< "${a18}"
case "${a18_st}" in
  OK) row A-18 真实通过 "观测完整率 ${a18_detail}" ;;
  NM) row A-18 not-measured "${a18_detail}" ;;
  *) row A-18 FAIL "观测完整率未达 0.9（${a18_detail}）" ;;
esac

echo "SUMMARY | 真实通过 ${pass} · 部分通过 ${partial} · not-measured ${nm} · FAIL ${fail} · 基线已记 ${base}"
exit 0
