// health.mjs · 健康探针聚合与最近验收日志解析 / Health aggregation and acceptance report reader
// systemd 仅白名单 unit + is-active 并行探针（≤1.5s，带短缓存）；缺 systemctl 标 not-measured。
// DSH 只测回环 TCP 端口可达（标 port_reachable，不假称应用健康）；绝不执行验收脚本或任意命令。

import fs from 'node:fs';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { isLoopbackHost, isLoopbackHttpUrl, isLoopbackLangfuseUrl } from './config.mjs';
import { redactValue, shortStr } from './http.mjs';
import { withReadDb } from './queries.mjs';

const UNITS = Object.freeze(['dsh-superagent', 'station-ledger-bridge', 'sofagent-console', 'station-egress-gate']);
const PROBE_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 3000;
let cachedProbes = { at: 0, value: null };

function isActiveUnit(unit) {
  return new Promise((resolve) => {
    execFile('systemctl', ['is-active', unit], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (err, stdout) => {
      const out = String(stdout || '').trim().split('\n')[0] || '';
      if (err && (err.code === 'ENOENT' || /ENOENT|not found/i.test(String(err.message)))) {
        resolve({ unit, status: 'not-measured', reason: 'systemctl_unavailable' });
        return;
      }
      const known = ['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading'];
      resolve({ unit, status: known.includes(out) ? out : (err ? 'not-measured' : 'unknown') });
    });
  });
}

function tcpReachable(host, port) {
  return new Promise((resolve) => {
    if (!isLoopbackHost(host)) { resolve(false); return; }
    let done = false;
    let sock;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock?.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    try {
      sock = net.createConnection({ host, port, timeout: 1200 });
      sock.on('connect', () => finish(true));
      sock.on('timeout', () => finish(false));
      sock.on('error', () => finish(false));
    } catch { finish(false); }
  });
}

async function httpProbe(rawUrl) {
  if (!isLoopbackHttpUrl(rawUrl)) return { status: 'not-measured', reason: 'non_loopback_url_refused' };
  try {
    const res = await fetch(rawUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) {
      return { status: 'not-measured', reason: 'redirect_refused', http_status: res.status };
    }
    // 收到非 3xx HTTP 响应说明端口有服务应答；仅 2xx 记 healthy / Only 2xx marked healthy
    return { status: 'http_responded', http_status: res.status, healthy: res.status >= 200 && res.status < 300 };
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { status: 'unreachable', reason: timeout ? 'timeout' : 'connect_failed' };
  }
}

function probeDb(file) {
  let mtime = null;
  try { mtime = fs.statSync(file).mtime.toISOString(); } catch { mtime = null; }
  const r = withReadDb(file, () => true);
  return r.available ? { available: true, source_mtime: mtime } : { available: false, reason: r.reason, source_mtime: mtime };
}

let probesInflight = null;

async function runProbesCached(config) {
  const cacheKey = [config.egressProbeUrl, config.agentHttpHealthUrl, config.langfuseUrl, config.dshProbeHost, config.dshProbePort].join('|');
  if (cachedProbes.value && cachedProbes.key === cacheKey && Date.now() - cachedProbes.at < CACHE_TTL_MS) return cachedProbes.value;
  if (probesInflight && probesInflight.key === cacheKey) return probesInflight.promise;
  const dshPort = Number(config.dshProbePort);
  let langfuseHealthUrl = '';
  try {
    if (isLoopbackLangfuseUrl(config.langfuseUrl)) langfuseHealthUrl = new URL('/api/public/health', config.langfuseUrl).toString();
  } catch { langfuseHealthUrl = ''; }
  const settled = (p, fallback) => p.catch(() => fallback);
  const promise = Promise.all([
    settled(Promise.all(UNITS.map(isActiveUnit)), UNITS.map((u) => ({ unit: u, status: 'not-measured' }))),
    settled(tcpReachable(config.dshProbeHost, dshPort), false),
    settled(httpProbe(config.egressProbeUrl), { status: 'not-measured' }),
    settled(httpProbe(config.agentHttpHealthUrl), { status: 'not-measured' }),
    settled(langfuseHealthUrl ? httpProbe(langfuseHealthUrl) : Promise.resolve({ status: 'unavailable', reason: 'langfuse_url_not_loopback_http' }), { status: 'unavailable' }),
  ]).then(([systemd, dshTcp, egressHttp, agentHttp, langfuseHttp]) => {
    const value = { systemd, dshTcp, egressHttp, agentHttp, langfuseHttp };
    cachedProbes = { key: cacheKey, at: Date.now(), value };
    if (probesInflight?.promise === promise) probesInflight = null;
    return value;
  });
  probesInflight = { key: cacheKey, promise };
  return promise;
}

export async function getHealth(config, actor) {
  const { systemd, dshTcp, egressHttp, agentHttp, langfuseHttp } = await runProbesCached(config);
  const databases = { console: probeDb(config.consoleDb), dsh: probeDb(config.dshDb), s1a: probeDb(config.s1aDb) };
  const coreOk = databases.console.available && databases.dsh.available;
  const failUnits = Array.isArray(systemd) ? systemd.filter((s) => s.status === 'inactive' || s.status === 'failed') : [];
  return {
    status: coreOk && failUnits.length === 0 ? 'ok' : 'degraded',
    viewer: { role: actor.role, actor_id: actor.actorId, can_approve_l1: actor.capabilities.approve_l1, read_only: true },
    databases,
    systemd: Array.isArray(systemd) ? systemd : UNITS.map((u) => ({ unit: u, status: 'not-measured' })),
    endpoints: {
      dsh: { port_reachable: Boolean(dshTcp), status: dshTcp ? 'port_reachable' : 'unreachable', note: 'tcp_port_probe_only_not_app_health' },
      egress_gate: { ...egressHttp },
      agent_http: { ...agentHttp },
      langfuse: { ...langfuseHttp },
    },
  };
}

function readTailText(file, maxBytes) {
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  const st = fs.statSync(file);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, n).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function readVersionInfo(file) {
  try {
    if (!file || !fs.existsSync(file)) return { available: false, fields: {} };
    const text = readTailText(file, 256 * 1024) || '';
    const fields = {};
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const eq = s.indexOf('=');
      if (eq > 0) fields[s.slice(0, eq).trim()] = s.slice(eq + 1).trim().slice(0, 200);
    }
    return { available: true, fields: redactValue(fields, 200) };
  } catch {
    return { available: false, fields: {} };
  }
}

const STATUS_MAP = {
  '真实通过': 'pass', '部分通过': 'partial', 'not-measured': 'not-measured', FAIL: 'fail', '基线已记': 'baseline',
};

export function getLatestAcceptance(config) {
  const version = readVersionInfo(config.versionFile);
  let text;
  try { text = readTailText(config.acceptanceLogFile, 2 * 1024 * 1024); } catch { text = null; }
  if (text === null) return { available: false, reason: 'acceptance_log_missing', version, items: [], summary: null };
  const byId = new Map();
  let summaryRaw = null;
  for (const line of text.split('\n')) {
    const parts = line.split('|').map((s) => s.trim());
    if (parts[0] === 'SUMMARY') {
      summaryRaw = line.trim();
      continue;
    }
    if (/^A-(0[1-9]|1[0-7])$/.test(parts[0] || '') && parts.length >= 2) {
      const rawStatus = parts[1];
      byId.set(parts[0], {
        id: parts[0],
        status: STATUS_MAP[rawStatus] || 'unknown',
        raw_status: shortStr(rawStatus, 40) || 'unknown',
        detail: shortStr(parts.slice(2).join(' | ') || '', 300) || '',
      });
    }
  }
  const items = [];
  for (let i = 1; i <= 17; i += 1) {
    const id = 'A-' + String(i).padStart(2, '0');
    items.push(byId.get(id) || { id, status: 'not-measured', raw_status: 'not-measured', detail: 'not_reported_in_log' });
  }
  return {
    available: true,
    items,
    summary: summaryRaw ? shortStr(summaryRaw, 300) : null,
    reported_count: byId.size,
    version,
  };
}
