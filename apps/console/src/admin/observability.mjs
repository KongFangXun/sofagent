// observability.mjs · Langfuse 回环观测摘要 / Loopback-only Langfuse trace summaries
// 统一降级策略：Langfuse 不可达或 URL 非回环时返回 HTTP 200 + ok:true + data.available:false + reason。
// Only trace metadata is returned (id/name/timestamp/sessionId/tags); prompt/input/output never returned.

import { isLoopbackHttpUrl, isLoopbackLangfuseUrl } from './config.mjs';
import { HttpError, shortStr } from './http.mjs';

const TIMEOUT_MS = 1500;

function basicAuthHeader(config) {
  if (!config.langfusePublicKey || !config.langfuseSecretKey) return null;
  const pair = `${config.langfusePublicKey}:${config.langfuseSecretKey}`;
  return 'Basic ' + Buffer.from(pair, 'utf8').toString('base64');
}

async function fetchTraces(config, params) {
  if (!isLoopbackLangfuseUrl(config.langfuseUrl)) {
    return { ok: false, reason: 'langfuse_url_must_be_loopback_http' };
  }
  const headers = {};
  const auth = basicAuthHeader(config);
  if (auth) headers.authorization = auth;
  const base = new URL(config.langfuseUrl);
  const url = new URL('/api/public/traces', base);
  url.searchParams.set('limit', '50');
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  // 双保险：发送前再次断言最终 URL 仍为回环 http / Re-assert loopback before dispatch
  if (!isLoopbackHttpUrl(url.toString())) {
    return { ok: false, reason: 'langfuse_url_must_be_loopback_http' };
  }
  try {
    const res = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) return { ok: false, reason: 'langfuse_redirect_refused' };
    if (!res.ok) return { ok: false, reason: 'langfuse_http_' + res.status };
    const body = await res.json();
    const list = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : []);
    return { ok: true, traces: list, reportedTotal: Number.isFinite(body?.meta?.totalItems) ? body.meta.totalItems : null };
  } catch (err) {
    const code = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'langfuse_timeout' : 'langfuse_unreachable';
    return { ok: false, reason: code };
  }
}

function briefTrace(t) {
  return {
    id: typeof t?.id === 'string' ? shortStr(t.id, 80) : null,
    name: typeof t?.name === 'string' ? shortStr(t.name, 200) : null,
    timestamp: typeof t?.timestamp === 'string' ? shortStr(t.timestamp, 64) : null,
    sessionId: typeof t?.sessionId === 'string' ? shortStr(t.sessionId, 160) : null,
    tags: Array.isArray(t?.tags) ? t.tags.filter((x) => typeof x === 'string').slice(0, 20).map((x) => shortStr(x, 80)) : [],
  };
}

function isProbeTrace(t) {
  const tags = Array.isArray(t?.tags) ? t.tags : [];
  const hay = (String(t?.name || '') + ' ' + String(t?.sessionId || '') + ' ' + tags.join(' ')).toLowerCase();
  return hay.includes('probe') || hay.includes('smoke-test') || hay.includes('healthcheck');
}

export async function getObservabilitySummary(config) {
  const r = await fetchTraces(config, { limit: 50 });
  if (!r.ok) return { available: false, reason: r.reason };
  const traces = r.traces;
  let turnCount = 0;
  let businessCount = 0;
  let probeCount = 0;
  for (const t of traces) {
    const name = String(t?.name || '');
    if (name === 'turn' || /(^|[\s_:/-])turn$/.test(name)) turnCount += 1;
    const tags = Array.isArray(t?.tags) ? t.tags : [];
    if (isProbeTrace(t)) probeCount += 1;
    else if (tags.includes('station-bridge')) businessCount += 1;
  }
  return {
    available: true,
    sample_window: 'latest_50_traces_sample_not_full_coverage',
    sample_size: traces.length,
    trace_count: traces.length,
    reported_total: r.reportedTotal,
    turn_trace_count: turnCount,
    station_bridge_business_count: businessCount,
    probe_trace_count: probeCount,
  };
}

export async function listObservabilityTraces(config, searchParams) {
  const ticketIds = searchParams.getAll('ticket_id');
  if (ticketIds.length > 1 || (ticketIds.length === 1 && (ticketIds[0].length < 1 || ticketIds[0].length > 128))) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'ticket_id length must be 1..128');
  }
  const ticketId = ticketIds[0] || null;
  const results = ticketId
    ? await Promise.all([
      fetchTraces(config, { limit: 50 }),
      fetchTraces(config, { sessionId: 'worker-' + ticketId }),
      fetchTraces(config, { name: 'station-bridge ' + ticketId }),
    ])
    : [await fetchTraces(config, { limit: 50 })];
  const okResults = results.filter((r) => r.ok);
  if (!okResults.length) {
    return { available: false, reason: results[0]?.reason || 'langfuse_unreachable', ticket_id: ticketId, items: [] };
  }
  const byId = new Map();
  for (const r of okResults) {
    for (const t of r.traces) {
      const b = briefTrace(t);
      if (!b.id) continue;
      if (ticketId) {
        const match = t?.name === `station-bridge ${ticketId}` || t?.sessionId === `worker-${ticketId}` || t?.sessionId === ticketId;
        if (!match) continue;
      }
      if (!byId.has(b.id)) byId.set(b.id, b);
    }
  }
  return {
    available: true,
    ticket_id: ticketId,
    sample_window: 'up_to_50_matching_trace_metadata_only',
    items: [...byId.values()].slice(0, 50),
  };
}
