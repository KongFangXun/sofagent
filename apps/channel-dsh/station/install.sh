#!/usr/bin/env bash
# install.sh · AIR Station 参数化幂等安装脚本（默认面向本机 Ubuntu + systemd + Docker）
# 用法：bash install.sh [--dry-run]
#   --dry-run  只打印将执行的步骤与检查项，零系统写入（不建目录、不写文件、不动 systemd/docker）。
# 环境开关：START_SERVICES=0（默认）只安装文件与配置并启用 guard timer，不启动业务服务；
#           START_SERVICES=1 才 enable 业务 systemd 单元并 docker compose up -d（SKIP_SYSTEMCTL/SKIP_DOCKER_UP 仍可跳过）。
# 幂等约定：已存在的 env / Langfuse .env 不覆盖密钥；unit 与 compose 模板重复执行保持一致。
# 安全约定：拒绝覆盖符号链接目标或符号链接父目录；START_SERVICES=1 时 systemctl / docker compose 任一失败即非零退出。
set -u

DRY_RUN=0
for arg in "$@"; do
  case "${arg}" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) echo "用法: bash install.sh [--dry-run]"; exit 0 ;;
    *) echo "未知参数: ${arg}（仅支持 --dry-run）" >&2; exit 2 ;;
  esac
done

SOFAGENT_ROOT="${SOFAGENT_ROOT:-/opt/sofagent}"
STATION_DIR="${STATION_DIR:-/opt/station}"
ENV_FILE="${ENV_FILE:-/etc/sofagent/env}"
LANGFUSE_DIR="${LANGFUSE_DIR:-/opt/langfuse}"
DSH_HOME="${DSH_HOME:-${HOME}/.dsh}"
PROFILE="${PROFILE:-superagent}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
LANGFUSE_IMAGE_TAG="${LANGFUSE_IMAGE_TAG:-4.106.0}"
CLICKHOUSE_IMAGE="${CLICKHOUSE_IMAGE:-docker.io/clickhouse/clickhouse-server:26.3.62.3}"
POSTGRES_VERSION="${POSTGRES_VERSION:-17}"
EGRESS_PORT="${EGRESS_PORT:-4319}"
CONSOLE_PORT="${CONSOLE_PORT:-8787}"
S1A_ROOT="${S1A_ROOT:-/opt/sofagent-s1a}"
S1A_HOME="${S1A_HOME:-/var/lib/sofagent/s1a}"
GATE_ENV_FILE="${GATE_ENV_FILE:-/etc/sofagent/gate.env}"
DSH_CONTROL_DIR="${DSH_CONTROL_DIR:-/opt/dsh-superagent/.artifacts/control/profiles}"
START_SERVICES="${START_SERVICES:-0}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKIP_SYSTEMCTL="${SKIP_SYSTEMCTL:-0}"
SKIP_DOCKER_UP="${SKIP_DOCKER_UP:-0}"
SKIP_DEP_INSTALL="${SKIP_DEP_INSTALL:-0}"

say() { printf '%s\n' "$*"; }
plan() { if [ "${DRY_RUN}" = 1 ]; then say "[dry-run] $*"; else say "[exec] $*"; fi }
run() { if [ "${DRY_RUN}" = 1 ]; then say "[dry-run] $*"; else "$@"; fi }
assert_safe_target() {
  # 防符号链接跟随：目标本身为 symlink 或目标直接父目录为 symlink 时拒绝写入
  local target="$1" parent
  if [ -L "${target}" ]; then
    echo "错误：拒绝覆盖符号链接目标 ${target}" >&2
    exit 1
  fi
  parent="$(dirname "${target}")"
  if [ -L "${parent}" ]; then
    echo "错误：拒绝写入符号链接父目录 ${parent}（目标 ${target}）" >&2
    exit 1
  fi
}
emit() {
  # $1 = 目标文件路径；内容从 stdin 读入，dry-run 时直接丢弃不落盘
  local target="$1"
  if [ "${DRY_RUN}" = 1 ]; then
    cat >/dev/null
    say "[dry-run] 写入文件 ${target}"
  else
    assert_safe_target "${target}"
    mkdir -p "$(dirname "${target}")"
    cat > "${target}"
    say "已写入 ${target}"
  fi
}

say "=== AIR Station install.sh (dry-run=${DRY_RUN}) ==="
say "目标目录: SOFAGENT_ROOT=${SOFAGENT_ROOT} STATION_DIR=${STATION_DIR} LANGFUSE_DIR=${LANGFUSE_DIR} START_SERVICES=${START_SERVICES}"

# 1. Node 版本与 better-sqlite3 ABI 检查
NODE_BIN="$(command -v node 2>/dev/null || echo /usr/local/bin/node)"
if ! command -v "${NODE_BIN}" >/dev/null 2>&1; then
  if [ "${DRY_RUN}" = 1 ]; then
    say "[dry-run] 未检测到 node：实际执行将检查/安装 Node >= 22"
  else
    say "未检测到 node，请先安装 Node >= 22（建议 NodeSource 22.x LTS）后重跑" >&2
    exit 1
  fi
else
  node_ver="$("${NODE_BIN}" -p 'process.versions.node')"
  node_major="${node_ver%%.*}"
  say "检测到 Node v${node_ver}（major=${node_major}）"
  if [ "${node_major}" -lt 22 ] 2>/dev/null; then
    if [ "${DRY_RUN}" = 1 ]; then say "[dry-run] 警告：当前 Node < 22，正式部署前须升级至 >=22"; else say "Node 版本须 >=22" >&2; exit 1; fi
  fi
  if [ -d "${S1A_ROOT}" ] || [ -d "${SOFAGENT_ROOT}/node_modules/better-sqlite3" ]; then
    abi_dir="${S1A_ROOT}"
    [ -d "${S1A_ROOT}" ] || abi_dir="${SOFAGENT_ROOT}"
    if (cd "${abi_dir}" && "${NODE_BIN}" -e "require('better-sqlite3');" >/dev/null 2>&1); then
      say "better-sqlite3 ABI 校验通过（目录 ${abi_dir}）"
    else
      msg="better-sqlite3 原生模块 ABI 与当前 Node 不匹配：请执行 cd ${abi_dir} && npm rebuild better-sqlite3"
      if [ "${DRY_RUN}" = 1 ]; then say "[dry-run] 警告：${msg}"; else say "ERROR: ${msg}" >&2; exit 1; fi
    fi
  else
    say "未找到 s1a 目录（${S1A_ROOT}），跳过本机 ABI 实测；部署 s1a 后须执行 node -e \"require('better-sqlite3')\" 验证"
  fi
fi

# 2. 基础依赖与目录/env 骨架
if [ "${SKIP_DEP_INSTALL}" != "1" ] && [ "$(uname -s)" = "Linux" ] && [ "${DRY_RUN}" = 0 ]; then
  plan "apt-get update && apt-get install -y curl python3 docker-compose-plugin openssl（已装则幂等跳过）"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq curl python3 docker-compose-plugin openssl >/dev/null 2>&1 || say "提示：apt 依赖安装未全部完成，请手工确认 docker compose / curl / python3"
elif [ "${DRY_RUN}" = 1 ] && [ "${SKIP_DEP_INSTALL}" != "1" ]; then
  plan "检查并在缺失时安装依赖：curl、python3、docker compose 插件、openssl、Node>=22（--dry-run 不执行 apt）"
fi

run mkdir -p "${STATION_DIR}" "$(dirname "${ENV_FILE}")" "${LANGFUSE_DIR}" "${SOFAGENT_ROOT}/.sofagent" "${S1A_HOME}"
if [ "${DRY_RUN}" = 1 ]; then
  plan "设置目录权限与 ${ENV_FILE}（若不存在则生成骨架并 chmod 600）"
else
  chmod 700 "$(dirname "${ENV_FILE}")" 2>/dev/null || true
  if [ -L "${ENV_FILE}" ]; then assert_safe_target "${ENV_FILE}"; fi
  if [ ! -f "${ENV_FILE}" ]; then
    assert_safe_target "${ENV_FILE}"
    umask 077
    cat > "${ENV_FILE}" <<'EOF'
# AIR Station 环境变量骨架（chmod 600）——请部署方填入真实值后重启相关服务
SOFAGENT_HOST_URL=http://127.0.0.1:8787
SOFAGENT_HOST_TOKEN=__GENERATE_RANDOM__
SOFAGENT_TOKEN_SECRET=__GENERATE_RANDOM__
SEAL_HMAC_KEY=__GENERATE_RANDOM__
FEISHU_APP_ID=
FEISHU_APP_SECRET=
GLM_API_KEY=
S1A_DECIDER_KEY=
LANGFUSE_PUBLIC_KEY=
LANGFUSE_SECRET_KEY=
LANGFUSE_HOST=http://127.0.0.1:3000
SOFAGENT_EGRESS_GATE_URL=http://127.0.0.1:4319
SOFAGENT_EGRESS_GATE_TIMEOUT_MS=8000
STATION_TENANT_MODE=org
# 生产票据基线默认 8；全新空库机器可从 0 起（验收默认读 TICKET_BASELINE，也可用环境变量覆盖）
TICKET_BASELINE=8
# 指定桥复核人（留空按主仓默认授权身份策略）
STATION_BRIDGE_REVIEWER=
# 飞书转发器（dsh-feishu-forward）的 lark-cli 事件 bus 目录，形如 <lark-cli 配置目录>/events/<App ID>；可选，留空则心跳不读 bus.pid / bus.log
LARK_BUS_DIR=
EOF
    python3 - "${ENV_FILE}" <<'PY'
import sys, os, secrets
p = sys.argv[1]
if os.path.islink(p):
    sys.stderr.write('错误：拒绝写入符号链接 ' + p + '\n'); sys.exit(1)
txt = open(p).read()
while '__GENERATE_RANDOM__' in txt:
    txt = txt.replace('__GENERATE_RANDOM__', secrets.token_hex(24), 1)
open(p, 'w').write(txt)
PY
    say "已生成 ${ENV_FILE} 骨架（随机占位密钥，请按需替换）"
  fi
  chmod 600 "${ENV_FILE}"
fi

# 3. Langfuse docker compose 与资源护栏/日志上限生成
if [ "${DRY_RUN}" = 1 ]; then
  plan "生成 ${LANGFUSE_DIR}/.env（仅不存在时生成，含 LANGFUSE_INIT_* 初始化密钥，chmod 600）与 docker-compose.yml（mem_limit + 50m×3 日志滚动 + LANGFUSE_MIGRATION_V4_WRITE_MODE=dual）"
else
  if [ -L "${LANGFUSE_DIR}/.env" ]; then assert_safe_target "${LANGFUSE_DIR}/.env"; fi
  if [ ! -f "${LANGFUSE_DIR}/.env" ]; then
    assert_safe_target "${LANGFUSE_DIR}/.env"
    umask 077
    python3 - "${LANGFUSE_DIR}/.env" "${LANGFUSE_IMAGE_TAG}" <<'PY'
import sys, secrets
path, tag = sys.argv[1], sys.argv[2]
pg = secrets.token_hex(16); ch = secrets.token_hex(16); rd = secrets.token_hex(16); mn = secrets.token_hex(16)
next_s = secrets.token_hex(32); salt = secrets.token_hex(32); enc = secrets.token_hex(32)
pk = 'pk-lf-' + secrets.token_hex(12); sk = 'sk-lf-' + secrets.token_hex(16)
admin_pw = secrets.token_urlsafe(18)
open(path, 'w').write(f'''LANGFUSE_IMAGE_TAG={tag}
LANGFUSE_PORT=3000
NEXTAUTH_URL=http://localhost:3000
TELEMETRY_ENABLED=false
POSTGRES_USER=postgres
POSTGRES_PASSWORD={pg}
POSTGRES_DB=postgres
DATABASE_URL=postgresql://postgres:{pg}@postgres:5432/postgres
CLICKHOUSE_USER=clickhouse
CLICKHOUSE_PASSWORD={ch}
REDIS_AUTH={rd}
MINIO_ROOT_USER=minioadmin
MINIO_ROOT_PASSWORD={mn}
NEXTAUTH_SECRET={next_s}
SALT={salt}
ENCRYPTION_KEY={enc}
LANGFUSE_MIGRATION_V4_WRITE_MODE=dual
LANGFUSE_INIT_ORG_ID=air-station
LANGFUSE_INIT_ORG_NAME=AIR-Station
LANGFUSE_INIT_PROJECT_ID=air-station-prod
LANGFUSE_INIT_PROJECT_NAME=AIR-Station-Prod
LANGFUSE_INIT_PROJECT_PUBLIC_KEY={pk}
LANGFUSE_INIT_PROJECT_SECRET_KEY={sk}
LANGFUSE_INIT_USER_EMAIL=ops@station.local
LANGFUSE_INIT_USER_NAME=StationOps
LANGFUSE_INIT_USER_PASSWORD={admin_pw}
''')
PY
    say "已生成 ${LANGFUSE_DIR}/.env（新随机密钥，不回显明文）"
  fi
  chmod 600 "${LANGFUSE_DIR}/.env"
  # 自动把生成的 Langfuse 初始化公私钥回填到 ENV_FILE 空位（不覆盖非空值，全程不打印明文）
  assert_safe_target "${ENV_FILE}"
  python3 - "${LANGFUSE_DIR}/.env" "${ENV_FILE}" <<'PY'
import os, sys
lf_path, env_path = sys.argv[1], sys.argv[2]
if os.path.islink(env_path) or os.path.islink(lf_path):
    sys.stderr.write('错误：拒绝通过符号链接读写 env 文件\n'); sys.exit(1)
def parse(p):
    d = {}
    for line in open(p, encoding='utf-8'):
        s = line.strip()
        if s and not s.startswith('#') and '=' in s:
            k, v = s.split('=', 1)
            d[k.strip()] = v.strip().strip('"').strip("'")
    return d
def get_key(ls, key):
    for l in ls:
        s = l.strip()
        if s and not s.startswith('#') and '=' in s and s.split('=', 1)[0].strip() == key:
            return s.split('=', 1)[1].strip()
    return None
lf = parse(lf_path)
pk, sk = lf.get('LANGFUSE_INIT_PROJECT_PUBLIC_KEY', ''), lf.get('LANGFUSE_INIT_PROJECT_SECRET_KEY', '')
if not pk or not sk or not os.path.isfile(env_path):
    raise SystemExit(0)
lines = open(env_path, encoding='utf-8').read().splitlines()
changed = False
for key, val in (('LANGFUSE_PUBLIC_KEY', pk), ('LANGFUSE_SECRET_KEY', sk)):
    cur = get_key(lines, key)
    if cur is None or cur == '':
        replaced = False
        for i, l in enumerate(lines):
            s = l.strip()
            if s and not s.startswith('#') and '=' in s and s.split('=', 1)[0].strip() == key:
                lines[i] = f'{key}={val}'; replaced = True; break
        if not replaced:
            lines.append(f'{key}={val}')
        changed = True
if changed:
    tmp = env_path + '.tmp-write'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    os.chmod(tmp, 0o600)
    os.replace(tmp, env_path)
    os.chmod(env_path, 0o600)
    print('已自动回填 Langfuse 初始化公私钥到 ENV_FILE 空位（非空不覆盖，未回显明文）')
else:
    print('ENV_FILE 的 Langfuse 公私钥已非空，保留原值不覆盖')
PY
fi

emit "${LANGFUSE_DIR}/docker-compose.yml" <<'YAML'
services:
  langfuse-worker:
    image: docker.io/langfuse/langfuse-worker:${LANGFUSE_IMAGE_TAG:-4.106.0}
    restart: always
    mem_limit: 640m
    logging: &log-opts
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
    depends_on: &langfuse-depends-on
      postgres: { condition: service_healthy }
      minio: { condition: service_healthy }
      redis: { condition: service_healthy }
      clickhouse: { condition: service_healthy }
    environment: &langfuse-worker-env
      NEXTAUTH_URL: ${NEXTAUTH_URL:-http://localhost:3000}
      DATABASE_URL: ${DATABASE_URL:?set DATABASE_URL in .env}
      SALT: ${SALT:?set SALT in .env}
      ENCRYPTION_KEY: ${ENCRYPTION_KEY:?set ENCRYPTION_KEY in .env}
      TELEMETRY_ENABLED: ${TELEMETRY_ENABLED:-false}
      LANGFUSE_MIGRATION_V4_WRITE_MODE: ${LANGFUSE_MIGRATION_V4_WRITE_MODE:-dual}
      CLICKHOUSE_MIGRATION_URL: clickhouse://clickhouse:9000
      CLICKHOUSE_URL: http://clickhouse:8123
      CLICKHOUSE_USER: ${CLICKHOUSE_USER:-clickhouse}
      CLICKHOUSE_PASSWORD: ${CLICKHOUSE_PASSWORD:?}
      CLICKHOUSE_CLUSTER_ENABLED: "false"
      LANGFUSE_S3_EVENT_UPLOAD_BUCKET: langfuse
      LANGFUSE_S3_EVENT_UPLOAD_REGION: auto
      LANGFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID: ${MINIO_ROOT_USER:-minioadmin}
      LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD:?}
      LANGFUSE_S3_EVENT_UPLOAD_ENDPOINT: http://minio:9000
      LANGFUSE_S3_EVENT_UPLOAD_FORCE_PATH_STYLE: "true"
      LANGFUSE_S3_MEDIA_UPLOAD_BUCKET: langfuse
      LANGFUSE_S3_MEDIA_UPLOAD_REGION: auto
      LANGFUSE_S3_MEDIA_UPLOAD_ACCESS_KEY_ID: ${MINIO_ROOT_USER:-minioadmin}
      LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD:?}
      LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT: http://minio:9000
      LANGFUSE_S3_MEDIA_UPLOAD_FORCE_PATH_STYLE: "true"
      REDIS_HOST: redis
      REDIS_PORT: 6379
      REDIS_AUTH: ${REDIS_AUTH:?}

  langfuse-web:
    image: docker.io/langfuse/langfuse:${LANGFUSE_IMAGE_TAG:-4.106.0}
    restart: always
    mem_limit: 640m
    logging: *log-opts
    depends_on: *langfuse-depends-on
    ports:
      - "127.0.0.1:${LANGFUSE_PORT:-3000}:3000"
    environment:
      <<: *langfuse-worker-env
      NEXTAUTH_SECRET: ${NEXTAUTH_SECRET:?}
      LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT: http://localhost:9090
      LANGFUSE_S3_MEDIA_UPLOAD_INTERNAL_ENDPOINT: http://minio:9000
      LANGFUSE_INIT_ORG_ID: ${LANGFUSE_INIT_ORG_ID:-}
      LANGFUSE_INIT_ORG_NAME: ${LANGFUSE_INIT_ORG_NAME:-}
      LANGFUSE_INIT_PROJECT_ID: ${LANGFUSE_INIT_PROJECT_ID:-}
      LANGFUSE_INIT_PROJECT_NAME: ${LANGFUSE_INIT_PROJECT_NAME:-}
      LANGFUSE_INIT_PROJECT_PUBLIC_KEY: ${LANGFUSE_INIT_PROJECT_PUBLIC_KEY:-}
      LANGFUSE_INIT_PROJECT_SECRET_KEY: ${LANGFUSE_INIT_PROJECT_SECRET_KEY:-}
      LANGFUSE_INIT_USER_EMAIL: ${LANGFUSE_INIT_USER_EMAIL:-}
      LANGFUSE_INIT_USER_NAME: ${LANGFUSE_INIT_USER_NAME:-}
      LANGFUSE_INIT_USER_PASSWORD: ${LANGFUSE_INIT_USER_PASSWORD:-}

  clickhouse:
    image: docker.io/clickhouse/clickhouse-server:26.3.62.3
    restart: always
    user: "101:101"
    mem_limit: 1536m
    logging: *log-opts
    environment:
      CLICKHOUSE_DB: default
      CLICKHOUSE_USER: ${CLICKHOUSE_USER:-clickhouse}
      CLICKHOUSE_PASSWORD: ${CLICKHOUSE_PASSWORD:?}
    volumes:
      - langfuse_clickhouse_data:/var/lib/clickhouse
      - langfuse_clickhouse_logs:/var/log/clickhouse-server
    healthcheck:
      test: ["CMD", "wget", "--no-verbose", "--tries=1", "--spider", "http://localhost:8123/ping"]
      interval: 5s
      timeout: 5s
      retries: 10

  minio:
    image: cgr.dev/chainguard/minio
    restart: always
    mem_limit: 512m
    logging: *log-opts
    entrypoint: sh
    command: -c 'mkdir -p /data/langfuse && minio server --address ":9000" --console-address ":9001" /data'
    environment:
      MINIO_ROOT_USER: ${MINIO_ROOT_USER:-minioadmin}
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:?}
    volumes:
      - langfuse_minio_data:/data
    healthcheck:
      test: ["CMD", "mc", "ready", "local"]
      interval: 5s
      timeout: 5s
      retries: 10

  redis:
    image: docker.io/redis:7
    restart: always
    mem_limit: 256m
    logging: *log-opts
    command: ["redis-server", "--requirepass", "${REDIS_AUTH:?}", "--maxmemory-policy", "noeviction"]
    volumes:
      - langfuse_redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "-a", "${REDIS_AUTH:?}", "ping"]
      interval: 3s
      timeout: 5s
      retries: 10

  postgres:
    image: docker.io/postgres:${POSTGRES_VERSION:-17}
    restart: always
    mem_limit: 512m
    logging: *log-opts
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-postgres}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?}
      POSTGRES_DB: ${POSTGRES_DB:-postgres}
    volumes:
      - langfuse_postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 3s
      timeout: 3s
      retries: 10

volumes:
  langfuse_postgres_data:
  langfuse_clickhouse_data:
  langfuse_clickhouse_logs:
  langfuse_minio_data:
  langfuse_redis_data:
YAML

# 4. systemd 单元模板（console / bridge / forward / egress-gate，命令行对齐生产实际入口）
emit "${SYSTEMD_DIR}/sofagent-console.service" <<EOF
[Unit]
Description=Station Console (主仓门户与四账审批)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=HOME=/root
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${SOFAGENT_ROOT}
ExecStart=${NODE_BIN} apps/cli/main.mjs up --feishu --port ${CONSOLE_PORT} --ontology ${SOFAGENT_ROOT}/ontology/export.json
Restart=always
RestartSec=5
KillMode=control-group

[Install]
WantedBy=multi-user.target
EOF

emit "${SYSTEMD_DIR}/station-ledger-bridge.service" <<EOF
[Unit]
Description=Station Ledger Bridge (DSH ticket 四账桥)
After=sofagent-console.service dsh-superagent.service

[Service]
Type=simple
Environment=HOME=/root
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${SOFAGENT_ROOT}
ExecStart=${NODE_BIN} ${SOFAGENT_ROOT}/apps/channel-dsh/src/ledger-bridge.mjs --daemon
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

emit "${SYSTEMD_DIR}/dsh-feishu-forward.service" <<EOF
[Unit]
Description=DSH Feishu Forward (飞书回调旁路转发)
After=dsh-superagent.service

[Service]
Type=simple
Environment=HOME=/root
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${SOFAGENT_ROOT}
ExecStart=${NODE_BIN} ${SOFAGENT_ROOT}/apps/channel-dsh/src/forward.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

emit "${SYSTEMD_DIR}/station-egress-gate.service" <<EOF
[Unit]
Description=Station EGRESS Gate (s1a POST /egress, loopback only)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${S1A_ROOT}
EnvironmentFile=${ENV_FILE}
EnvironmentFile=-${GATE_ENV_FILE}
Environment=S1A_HOME=${S1A_HOME}
ExecStart=${NODE_BIN} -e "require('${S1A_ROOT}/src/gate/egress-gate/service').runServer(process.env).then(({port}) => console.log('station-egress-gate listening on 127.0.0.1:' + port)).catch((e) => { console.error('station-egress-gate failed:', e.message); process.exit(2); });"
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

emit "${SYSTEMD_DIR}/sofagent-model-gateway.service" <<EOF
[Unit]
Description=Sofagent Model Gateway (loopback 127.0.0.1:13099, model provider proxy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${SOFAGENT_ROOT}
ExecStart=${NODE_BIN} ${SOFAGENT_ROOT}/apps/model-gateway/server.mjs --config /etc/sofagent/model-gateway.json
Restart=always
RestartSec=5
KillMode=control-group

[Install]
WantedBy=multi-user.target
EOF

# 5. 巡检守卫脚本与 timer（尊重 manually-stopped marker）
emit "${STATION_DIR}/dsh-superagent-guard.sh" <<EOF
#!/usr/bin/env bash
set -u
PROFILE="\${1:-${PROFILE}}"
UNIT="dsh-superagent.service"
MARKER="${DSH_CONTROL_DIR}/\${PROFILE}/manually-stopped"
if [ -e "\${MARKER}" ]; then
  echo "{\\"manually_stopped\\":true,\\"unit\\":\\"\${UNIT}\\",\\"action\\":\\"none\\"}"
  exit 0
fi
active=\$(systemctl is-active "\${UNIT}" 2>/dev/null || true)
if [ "\${active}" != "active" ]; then
  echo "{\\"active\\":\\"\${active}\\",\\"action\\":\\"restart\\"}"
  systemctl start "\${UNIT}"
  exit 0
fi
echo "{\\"active\\":\\"\${active}\\",\\"action\\":\\"none\\"}"
EOF
if [ "${DRY_RUN}" = 1 ]; then plan "chmod +x ${STATION_DIR}/dsh-superagent-guard.sh"; else chmod +x "${STATION_DIR}/dsh-superagent-guard.sh"; fi
if [ -f "${SCRIPT_DIR}/acceptance.sh" ]; then
  emit "${STATION_DIR}/acceptance.sh" < "${SCRIPT_DIR}/acceptance.sh"
  if [ "${DRY_RUN}" = 1 ]; then plan "chmod +x ${STATION_DIR}/acceptance.sh"; else chmod +x "${STATION_DIR}/acceptance.sh"; fi
fi

emit "${SYSTEMD_DIR}/dsh-superagent-guard.service" <<EOF
[Unit]
Description=AIR Station hourly guard (respects manually-stopped marker)
After=dsh-superagent.service

[Service]
Type=oneshot
ExecStart=${STATION_DIR}/dsh-superagent-guard.sh ${PROFILE}
EOF

emit "${SYSTEMD_DIR}/dsh-superagent-guard.timer" <<EOF
[Unit]
Description=Run Station guard hourly

[Timer]
OnBootSec=5min
OnUnitActiveSec=1h
RandomizedDelaySec=120

[Install]
WantedBy=timers.target
EOF

# 6. profile compatibility.json 精确豁免提示与 station-backend.yml 生成
PROFILE_DIR="${DSH_HOME}/profiles/${PROFILE}"
if [ -d "${PROFILE_DIR}" ]; then
  if [ ! -f "${PROFILE_DIR}/compatibility.json" ]; then
    emit "${PROFILE_DIR}/compatibility.json" <<'JSON'
{
  "dsh-superagent@0.1.0": ["0.4.0-rc.1"],
  "dsh-superagent-wechat@0.1.0": ["0.4.0-rc.1"],
  "dsh-langfuse@0.2.0": ["0.4.0-rc.1"]
}
JSON
  fi
  say "compatibility.json 提示：宿主精确版本若升级（如 0.4.0-rc.1），须在 ${PROFILE_DIR}/compatibility.json 为插件声明精确豁免区间；禁止通配跳过校验。"
else
  say "profile 目录 ${PROFILE_DIR} 尚不存在：安装 dsh-superagent profile 后，请在 ${PROFILE_DIR}/compatibility.json 写入精确版本豁免（键为 插件名@精确版本，值为宿主精确版本数组）。"
fi

emit "${STATION_DIR}/station-backend.yml" <<EOF
llm:        { provider: zai-coding-cn, model: glm-5.4, key_env: GLM_API_KEY }
judgement:  { provider: moark, endpoint: https://ai.gitee.com/v1/systemone, model: Intern-Decision-4B, key_env: S1A_DECIDER_KEY }
embedding:  { provider: api }
local_gpu:  null
EOF

# 6.5 非 dry-run 校验 unit ExecStart 引用的本地入口脚本真实存在，不生成指向空气的服务文件
if [ "${DRY_RUN}" = 0 ]; then
  for entry in \
    "${SOFAGENT_ROOT}/apps/cli/main.mjs" \
    "${SOFAGENT_ROOT}/apps/channel-dsh/src/ledger-bridge.mjs" \
    "${SOFAGENT_ROOT}/apps/channel-dsh/src/forward.mjs" \
    "${STATION_DIR}/dsh-superagent-guard.sh"; do
    if [ ! -f "${entry}" ]; then
      say "ERROR: unit ExecStart 引用的本地入口脚本不存在: ${entry}（请先部署对应代码或确认 SOFAGENT_ROOT）" >&2
      exit 1
    fi
  done
fi

# 7. 生效与验收（启动类命令失败即报错并非零退出，不吞错）
if [ "${SKIP_SYSTEMCTL}" != "1" ]; then
  if [ "${DRY_RUN}" = 1 ]; then
    run systemctl daemon-reload
    run systemctl enable --now dsh-superagent-guard.timer
    if [ "${START_SERVICES}" = "1" ]; then
      run systemctl enable --now sofagent-console.service station-ledger-bridge.service dsh-feishu-forward.service station-egress-gate.service sofagent-model-gateway.service
    fi
  else
    if ! systemctl daemon-reload; then say "ERROR: systemctl daemon-reload 失败" >&2; exit 1; fi
    if ! systemctl enable --now dsh-superagent-guard.timer; then say "ERROR: 启用 dsh-superagent-guard.timer 失败" >&2; exit 1; fi
    if [ "${START_SERVICES}" = "1" ]; then
      if ! systemctl enable --now sofagent-console.service station-ledger-bridge.service dsh-feishu-forward.service station-egress-gate.service sofagent-model-gateway.service; then
        say "ERROR: 业务 systemd 服务 enable/start 失败（sofagent-console / station-ledger-bridge / dsh-feishu-forward / station-egress-gate / sofagent-model-gateway）" >&2
        exit 1
      fi
    fi
  fi
  if [ "${START_SERVICES}" != "1" ]; then
    say "START_SERVICES=0：仅 enable guard timer，不 enable 业务 systemd 服务（START_SERVICES=1 可启用）"
  fi
fi
if [ "${START_SERVICES}" = "1" ] && [ "${SKIP_DOCKER_UP}" != "1" ]; then
  if [ "${DRY_RUN}" = 1 ]; then
    say "[dry-run] (cd ${LANGFUSE_DIR} && docker compose config -q && docker compose up -d)"
  else
    if ! command -v docker >/dev/null 2>&1; then
      say "ERROR: START_SERVICES=1 需要 docker compose，但未检测到 docker 命令（可设 SKIP_DOCKER_UP=1 显式跳过）" >&2
      exit 1
    fi
    if ! (cd "${LANGFUSE_DIR}" && docker compose config -q); then
      say "ERROR: docker compose config -q 配置校验失败，已中止（不带着坏配置执行 up）" >&2
      exit 1
    fi
    if ! (cd "${LANGFUSE_DIR}" && docker compose up -d); then
      say "ERROR: docker compose up -d 启动失败，请查看 docker compose logs" >&2
      exit 1
    fi
  fi
elif [ "${DRY_RUN}" = 1 ]; then
  say "[dry-run] START_SERVICES=${START_SERVICES} 或 SKIP_DOCKER_UP=${SKIP_DOCKER_UP}：跳过 docker compose up -d（仅生成 compose 配置）"
fi
say "验收（填入真实密钥并启动业务服务后执行）：bash ${STATION_DIR}/acceptance.sh"

say "install.sh 成功完成（dry-run=${DRY_RUN}）。验收命令：bash ${STATION_DIR}/acceptance.sh（可用脚本所在仓库路径 apps/channel-dsh/station/acceptance.sh）。"
exit 0
