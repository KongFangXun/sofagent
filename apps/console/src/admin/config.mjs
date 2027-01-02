// config.mjs · Admin BFF 配置读取与校验 / Configuration loading and validation
// 只读 env 与可选 JSON 配置文件；不在源码中写死任何凭证。/ Reads env and optional JSON file; no embedded secrets.

import fs from 'node:fs';

export const ADMIN_ROLES = Object.freeze(['platform_admin', 'auditor', 'l1_approver']);

export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export const LOOPBACK_URL_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);

/** 统一回环 HTTP URL 判断（供 Langfuse 与所有健康探活共用）/ Shared loopback HTTP URL predicate */
export function isLoopbackHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && LOOPBACK_URL_HOSTNAMES.includes(u.hostname);
  } catch {
    return false;
  }
}

/** Langfuse 只准 http + 本机回环主机名，与健康探活使用同一口径 / Loopback-only Langfuse URL */
export function isLoopbackLangfuseUrl(raw) {
  return isLoopbackHttpUrl(raw);
}

function readConfigFile(file) {
  if (!file) return {};
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > 1024 * 1024) throw new Error('ADMIN_CONFIG_FILE_INVALID');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ADMIN_CONFIG_FILE_MUST_BE_OBJECT');
  }
  return parsed;
}

export function parseAdminTokens(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('ADMIN_TOKENS_MAP_INVALID');
  }
  const clean = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!key || typeof key !== 'string' || !val || typeof val !== 'object') {
      throw new Error('ADMIN_TOKENS_ENTRY_INVALID');
    }
    const actorId = val.actorId ?? val.actor_id;
    const role = val.role;
    if (typeof actorId !== 'string' || !actorId || !ADMIN_ROLES.includes(role)) {
      throw new Error('ADMIN_TOKENS_ACTOR_OR_ROLE_INVALID');
    }
    clean[key] = { actorId, role };
  }
  return clean;
}

function parsePort(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535 || (typeof value === 'string' && !/^\d+$/.test(value))) {
    throw new Error('ADMIN_PORT_INVALID');
  }
  return n;
}

const ENV_MAP = [
  ['consoleDb', ['CONSOLE_DB', 'CONSOLE_DB_PATH'], '/opt/sofagent/.sofagent/console.db'],
  ['dshDb', ['DSH_DB_PATH'], '/root/.dsh/state/superagent/orchestrator.sqlite'],
  ['s1aDb', ['S1A_DB_PATH'], '/var/lib/sofagent/s1a/s1a.db'],
  ['s1aCriteriaDir', ['S1A_CRITERIA_DIR'], '/var/lib/sofagent/s1a/criteria'],
  ['egressGateDir', ['EGRESS_GATE_DIR'], '/etc/sofagent/gate'],
  ['versionFile', ['VERSION_FILE'], '/var/lib/sofagent/station/VERSION'],
  ['acceptanceLogFile', ['ACCEPTANCE_LOG_FILE'], '/var/log/station/acceptance-latest.log'],
  ['sealTrailFile', ['SEAL_TRAIL_FILE'], '/opt/sofagent/.seal/trail.jsonl'],
  ['stationBridgeState', ['STATION_BRIDGE_STATE'], '/var/lib/sofagent/station-bridge/state.json'],
];

/**
 * 组装配置（优先级：overrides > env > configFile > 默认）/ Merge precedence: overrides > env > file > defaults
 * 非法 host / port 直接抛错拒启动；Langfuse 非回环保留标记供运行时拒绝外呼并降级。
 */
export function loadConfig({ env = process.env, overrides = {}, configFile, host, port } = {}) {
  const filePath = configFile || env.ADMIN_BFF_CONFIG_FILE || '';
  const fromFile = filePath ? readConfigFile(filePath) : {};
  const merged = { ...fromFile, ...overrides };
  const pickStr = (camel, names, dflt) => {
    if (typeof merged[camel] === 'string') return merged[camel];
    for (const n of names) if (typeof env[n] === 'string' && env[n] !== '') return env[n];
    const camelEnv = names.find((n) => env[n] !== undefined);
    return camelEnv ? env[camelEnv] : dflt;
  };

  const resolvedHost = host ?? pickStr('host', ['ADMIN_BFF_HOST'], '127.0.0.1');
  if (!isLoopbackHost(resolvedHost)) throw new Error('ADMIN_HOST_MUST_BE_LOOPBACK');
  const resolvedPort = parsePort(port ?? merged.port ?? env.ADMIN_BFF_PORT, 8790);

  const cfg = {
    host: resolvedHost,
    port: resolvedPort,
    langfuseUrl: String(pickStr('langfuseUrl', ['LANGFUSE_URL'], 'http://127.0.0.1:3000')),
    langfusePublicKey: String(pickStr('langfusePublicKey', ['LANGFUSE_PUBLIC_KEY'], '') || ''),
    langfuseSecretKey: String(pickStr('langfuseSecretKey', ['LANGFUSE_SECRET_KEY'], '') || ''),
    dshProbeHost: String(pickStr('dshProbeHost', ['DSH_PROBE_HOST'], '127.0.0.1')),
    dshProbePort: parsePort(pickStr('dshProbePort', ['DSH_PROBE_PORT', 'DSH_PORT'], '13082'), 13082),
    agentHttpHealthUrl: String(pickStr('agentHttpHealthUrl', ['AGENT_HTTP_HEALTH_URL'], 'http://127.0.0.1:13091/healthz')),
    egressProbeUrl: String(pickStr('egressProbeUrl', ['EGRESS_PROBE_URL'], 'http://127.0.0.1:4319/')),
    tokens: parseAdminTokens(overrides.tokens ?? env.ADMIN_BFF_TOKENS_JSON),
  };
  for (const [camel, names, dflt] of ENV_MAP) cfg[camel] = pickStr(camel, names, dflt);
  cfg.langfuseLoopbackOk = isLoopbackLangfuseUrl(cfg.langfuseUrl);
  return cfg;
}
