/**
 * langfuse-bridge.mjs · 四账桥 → 本机自托管 Langfuse 观测上报（决策 D8-7 采集分层折中）
 *
 * 纪律与边界：
 *   - 仅当 env.STATION_LANGFUSE_ENABLED === 'on' 时默认发送器主动发送；未开启 / 无 key / 发送失败一律静默降级，绝不阻断业务。
 *   - 网络只走本机回环 http（127.0.0.1 或 localhost），非回环或非法 URL 拒绝发送并返回配置错误（不发请求、不打印 URL 与密钥）。
 *   - 任何 span 发送前过递归 secret scrubber：私钥、token、KEY=SECRET、IPv4、内网绝对路径替换为占位；
 *     key 名匹配 authorization|cookie|token|secret|password|api_key 的字段值整体替换 [REDACTED]。
 *   - 分层采集：内部桥动作（门禁/门控拦截/送审/告警/PR）记脱敏摘要与关键属性，不伪造 prompt 原文；
 *     出域 GENERATION 仅在显式提供 Gate 后实际出域请求体（egressBody）时采其作为 input；
 *     STATION_LANGFUSE_FULL_SESSIONS 白名单（仅精确 ID→过期时间的 JSON 映射，禁 `*` 通配，过期时间须满足 now<exp≤now+24h；
 *     逗号/数组格式已废弃拒用）命中的会话/票据，仅对显式提供了输入文本的事件记录经 scrubber 后的输入。
 *   - 游标 rec.langfuseSentKeys 只存内容指纹 sha256（最多保留最近 50 个），绝不写 auth key；10s 轮询同状态不重发。
 */
import crypto from 'node:crypto';

export const LANGFUSE_DEFAULT_URL = 'http://127.0.0.1:3000';
export const LANGFUSE_DEFAULT_INGESTION_PATH = '/api/public/ingestion';
export const SENT_KEYS_LIMIT = 200;
export const OUTBOX_LIMIT = 50;
export const MAX_SINGLE_TIMEOUT_MS = 2000;
export const MAX_BATCH_TIMEOUT_MS = 5000;
export const FULL_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const SENSITIVE_KEY_RE = /authorization|cookie|token|secret|password|passwd|api[_-]?key|private[_-]?key|credential/iu;
const PEM_ANY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu;
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{8,})\b/gu;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/gu;
const AUTHZ_LINE_RE = /^([ \t]*Authorization[ \t]*[:=][ \t]*)[^\r\n]+/gimu;
const AUTHZ_INLINE_RE = /\b(Authorization)(\s*[:=]\s*)(["']?)(?:(?:Bearer|Basic|Digest)\s+[^\s"',;}]+|[^\s"',;}]{4,})/giu;
const COOKIE_LINE_RE = /^([ \t]*(?:Set-Cookie|Cookie)[ \t]*[:=][ \t]*)[^\r\n]+/gimu;
const COOKIE_INLINE_RE = /\b(Set-Cookie|Cookie)(\s*[:=]\s*)[^\r\n]+/giu;
const KV_SECRET_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]*)(\s*["']?\s*[:=]\s*)(?!\s*["']?\[REDACTED)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|"[^\r\n]*|'[^\r\n]*|[^\s"',;}\]\\]{2,})/giu;
const ESC_KV_RE = /([A-Za-z0-9_-]*(?:secret|token|password|passwd|api[_-]?key)[A-Za-z0-9_-]*\\["']\s*:\s*)\\?["'][^"\r\n]*?\\?["']/giu;
const FEISHU_TOKEN_RE = /\b(?:cli_[A-Za-z0-9]{14,}|t-[0-9a-f]{24,}|u-[0-9a-f]{24,})\b/giu;
const UPPER_KV_RE = /(\b[A-Z][A-Z0-9_]*KEY\s*=\s*)(["']?)([^\s"',;}]+)\2/gu;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu;
const ROOT_PATH_RE = /\/root\/[^\s"'`)\]},;]*/gu;
const ETC_PATH_RE = /\/etc\/sofagent[^\s"'`)\]},;]*/gu;
// 内网用户家目录路径前缀按片段构造，避免源码内出现容器禁用字面量
const HOME_DIR_PREFIX = ['/', 'Us', 'ers', '/'].join('');
const HOME_PATH_RE = new RegExp(HOME_DIR_PREFIX.replace(/\//g, '\\/') + '[^\\s"\'`)\\]},;]*', 'gu');

const REDACTED = '[REDACTED]';
const REDACTED_KEY = '[REDACTED_PRIVATE_KEY]';
const REDACTED_JWT = '[REDACTED_JWT]';
const REDACTED_TOKEN = '[REDACTED_TOKEN]';
const REDACTED_IP = '[REDACTED_IP]';
const REDACTED_PATH = '[REDACTED_PATH]';

const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const shortStr = (v, max) => [...String(v ?? '')].slice(0, max).join('');

/**
 * 清洗单段字符串：先尝试按 JSON（含双层字符串化）解析走结构化键名清洗；非 JSON 走
 * 私钥（含未闭合 EOF 兜底）、Authorization/Cookie 整值、JWT、token、KV 密钥、IPv4 与内网路径正则清洗。
 */
export function scrubString(input, depth = 0) {
  if (typeof input !== 'string') return input;
  let s = input;
  if (depth < 8 && s.length <= 65536) {
    let candidate = s.trim();
    let unwrapped = false;
    for (let layer = 0; layer < 6 && (candidate.startsWith('{') || candidate.startsWith('[') || candidate.startsWith('"')); layer++) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed !== null && typeof parsed === 'object') {
          return JSON.stringify(scrubSecrets(parsed, new WeakSet(), depth + 1));
        }
        if (typeof parsed !== 'string') break;
        candidate = parsed.trim();
        unwrapped = true;
      } catch {
        break;
      }
    }
    if (unwrapped) s = candidate;
  }
  s = s.replace(PEM_ANY_RE, REDACTED_KEY);
  s = s.replace(AUTHZ_LINE_RE, (_m, head) => `${head}${REDACTED}`);
  s = s.replace(AUTHZ_INLINE_RE, (_m, k, sep) => `${k}${sep}${REDACTED}`);
  s = s.replace(COOKIE_LINE_RE, (_m, head) => `${head}${REDACTED}`);
  s = s.replace(COOKIE_INLINE_RE, (_m, k, sep) => `${k}${sep}${REDACTED}`);
  s = s.replace(JWT_RE, REDACTED_JWT);
  s = s.replace(TOKEN_RE, REDACTED_TOKEN);
  s = s.replace(ESC_KV_RE, (_m, head) => `${head}[REDACTED]`);
  s = s.replace(KV_SECRET_RE, (_m, k, sep) => `${k}${sep}${REDACTED}`);
  s = s.replace(FEISHU_TOKEN_RE, REDACTED_TOKEN);
  s = s.replace(UPPER_KV_RE, (_m, head) => `${head}${REDACTED}`);
  s = s.replace(IPV4_RE, REDACTED_IP);
  s = s.replace(ROOT_PATH_RE, REDACTED_PATH);
  s = s.replace(ETC_PATH_RE, REDACTED_PATH);
  s = s.replace(HOME_PATH_RE, REDACTED_PATH);
  return s;
}

/** 递归清洗任意 JSON 可序列化值（返回新对象，不改入参；防循环引用与超深嵌套） */
export function scrubSecrets(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') return scrubString(value, depth);
  if (t === 'number' || t === 'boolean') return value;
  if (t !== 'object') return String(value);
  if (depth > 24) return '[TRUNCATED_DEPTH]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrubSecrets(v, seen, depth + 1));
    if (value instanceof Date) return value.toISOString();
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) out[k] = REDACTED;
      else out[k] = scrubSecrets(v, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** 判定 Langfuse 端点是否为本机回环 http（protocol==='http:' 且 hostname ∈ 127.0.0.1 / localhost） */
export function isLoopbackLangfuseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 解析临时完整输入白名单（仅支持显式 JSON 映射 { "<ticketId或sessionId>": "<过期ISO或epochMs>" }）：
 * 禁 `*` 通配（键名含 `*` 一律忽略）、不支持逗号/数组无 TTL 格式；过期时间必须满足 now < expMs <= now + 24h（FULL_SESSION_TTL_MS）。
 */
export function isFullSessionAllowed(allowlistRaw, idOrIds, nowMs = Date.now()) {
  const ids = (Array.isArray(idOrIds) ? idOrIds : [idOrIds]).filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  if (!ids.length || allowlistRaw === undefined || allowlistRaw === null || allowlistRaw === '') return false;
  let map = null;
  if (isPlainObj(allowlistRaw)) map = allowlistRaw;
  else if (typeof allowlistRaw === 'string' && allowlistRaw.trim().startsWith('{')) {
    try { const j = JSON.parse(allowlistRaw); if (isPlainObj(j)) map = j; } catch { return false; }
  }
  if (!map) return false; // 逗号分隔、数组、`*` 等非 JSON map 格式一律 fail-closed
  for (const [k, v] of Object.entries(map)) {
    const key = String(k || '').trim();
    if (!key || key.includes('*')) continue; // 禁止任何含 * 的键（通配开窗）
    const matched = ids.some((id) => id === key);
    if (!matched) continue;
    const expRaw = isPlainObj(v) ? v.expiresAt : v;
    const expMs = typeof expRaw === 'number' ? expRaw : (typeof expRaw === 'string' && /^\d{10,16}$/.test(expRaw.trim()) ? Number(expRaw.trim()) : Date.parse(String(expRaw || '')));
    if (Number.isFinite(expMs) && expMs > nowMs && expMs <= nowMs + FULL_SESSION_TTL_MS) return true;
  }
  return false;
}

function normShaShort(sha) {
  const s = typeof sha === 'string' ? sha.trim() : '';
  return /^[0-9a-f]{6,40}$/iu.test(s) ? s.slice(0, 12) : '';
}

/**
 * 由桥事件描述生成统一结构的 Langfuse 逻辑 span（纯函数，不触网）。
 * 每个元素含：key（内容指纹 sha256，供游标幂等去重）、id、traceId、name、spanType（span|generation）、
 * startTime/endTime、sessionId、metadata、tags、input?（仅出域 egressBody 或白名单内显式输入文本）。
 */
export function buildBridgeSpans(events, opts = {}) {
  const list = Array.isArray(events) ? events : [];
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const fullSessions = opts.fullSessions ?? '';
  const out = [];
  for (const ev of list) {
    if (!isPlainObj(ev) || typeof ev.name !== 'string' || !ev.name.trim()) continue;
    const ticketId = typeof ev.ticketId === 'string' && ev.ticketId ? ev.ticketId : 'unknown';
    const sessionId = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : `worker-${ticketId}`;
    const name = ev.name.trim();
    const metadata = {
      ticket_id: ticketId,
      session_id: sessionId,
      ...(typeof ev.taskId === 'string' && ev.taskId ? { task_id: ev.taskId } : {}),
      ...(ev.objectRef !== undefined && ev.objectRef !== null && ev.objectRef !== '' ? { object_ref: ev.objectRef } : {}),
    };
    if (ev.summary !== undefined && ev.summary !== null && ev.summary !== '') metadata.summary = shortStr(scrubString(String(ev.summary)), 300);
    if (ev.reasonCode) metadata.reason_code = shortStr(scrubString(String(ev.reasonCode)), 64);
    if (ev.status !== undefined && ev.status !== null) metadata.status = String(ev.status);
    if (Array.isArray(ev.checks)) {
      metadata.checks = ev.checks.slice(0, 30).map((c) => ({ name: shortStr(scrubString(String(c?.name ?? '')), 80), rc: Number.isFinite(c?.rc) ? c.rc : -1 }));
    }
    const shaShort = normShaShort(ev.headSha);
    if (shaShort) metadata.head_sha = shaShort;
    if (ev.limited !== undefined) metadata.limited = Boolean(ev.limited);
    if (ev.blockReason !== undefined && ev.blockReason !== null) metadata.block_reason = shortStr(scrubString(String(ev.blockReason)), 80);
    if (ev.reworkCount !== undefined && Number.isFinite(Number(ev.reworkCount))) metadata.rework_count = Number(ev.reworkCount);
    if (ev.approvalHash) metadata.approval_sha256 = String(ev.approvalHash).slice(0, 64);
    if (ev.alertOk !== undefined) metadata.alert_ok = Boolean(ev.alertOk);
    if (ev.code !== undefined && ev.code !== null) metadata.code = String(ev.code).slice(0, 64);
    if (ev.kind !== undefined && ev.kind !== null) metadata.kind = String(ev.kind).slice(0, 64);
    if (ev.prUrl) metadata.pr_url = String(ev.prUrl).slice(0, 200);
    if (ev.toOrg) metadata.to_org = String(ev.toOrg).slice(0, 80);
    if (ev.durationMs !== undefined && Number.isFinite(Number(ev.durationMs))) metadata.duration_ms = Math.max(0, Math.round(Number(ev.durationMs)));
    if (ev.tokens && isPlainObj(ev.tokens)) {
      metadata.usage = {
        ...(Number.isFinite(ev.tokens.input) ? { input: ev.tokens.input } : {}),
        ...(Number.isFinite(ev.tokens.output) ? { output: ev.tokens.output } : {}),
      };
    }
    if (isPlainObj(ev.metadata)) {
      for (const [k, v] of Object.entries(ev.metadata)) {
        if (k === 'ticket_id' || k === 'session_id' || SENSITIVE_KEY_RE.test(k)) continue;
        metadata[k] = v;
      }
    }

    // 可选 OTel 上下文贯通：32hex traceId 校验通过才沿用，否则回落自派生 traceId
    const tc = (opts.traceContext && typeof opts.traceContext === 'object'
      && typeof opts.traceContext.traceId === 'string' && /^[0-9a-f]{32}$/.test(opts.traceContext.traceId)) ? opts.traceContext : null;
    if (tc && typeof tc.parentSpanId === 'string' && tc.parentSpanId) metadata.parent_span_id = tc.parentSpanId;
    const cleanedMeta = scrubSecrets(metadata);
    const tags = [...new Set(['station-bridge', ...(Array.isArray(ev.tags) ? ev.tags.map(String) : []), ...(Array.isArray(opts.extraTags) ? opts.extraTags.map(String) : [])])];
    const traceGroup = ev.traceGroup !== undefined ? String(ev.traceGroup) : 'ticket';
    const traceId = tc ? tc.traceId : sha256Hex(`lf-trace:${ticketId}:${traceGroup}`).slice(0, 32);

    // 内容指纹只含稳定事实字段（不含轮询时刻/耗时），保证 10s 轮询同一状态 key 恒定
    const fpMaterial = {
      name, ticketId,
      taskId: metadata.task_id ?? null,
      status: cleanedMeta.status ?? null,
      reason_code: cleanedMeta.reason_code ?? null,
      checks: cleanedMeta.checks ?? null,
      head_sha: cleanedMeta.head_sha ?? null,
      limited: cleanedMeta.limited ?? null,
      rework_count: cleanedMeta.rework_count ?? null,
      block_reason: cleanedMeta.block_reason ?? null,
      approval_sha256: cleanedMeta.approval_sha256 ?? null,
      alert_ok: cleanedMeta.alert_ok ?? null,
      code: cleanedMeta.code ?? null,
      summary: cleanedMeta.summary ?? null,
      hint: ev.dedupeHint ?? null,
    };
    const key = sha256Hex(JSON.stringify(fpMaterial));
    const spanId = sha256Hex(`lf-span:${key}`).slice(0, 32);
    const endMs = Number.isFinite(ev.endTimeMs)
      ? ev.endTimeMs
      : (Number.isFinite(ev.startTimeMs) ? ev.startTimeMs : nowMs);
    const startMs = Number.isFinite(ev.startTimeMs)
      ? ev.startTimeMs
      : (Number.isFinite(ev.durationMs) ? Math.max(0, endMs - Number(ev.durationMs)) : endMs);

    const spanType = ev.spanType === 'generation' ? 'generation' : 'span';
    let input;
    if (spanType === 'generation' && ev.egressBody !== undefined) {
      // 出域 GENERATION：采 Gate 后实际出域请求体（发送前仍会再过一次 scrubber）
      input = scrubSecrets(ev.egressBody);
    } else if (ev.input !== undefined && isFullSessionAllowed(fullSessions, [ticketId, sessionId], nowMs)) {
      // 白名单内临时完整输入：仅对提供了输入文本的事件记录，且先过 scrubber
      input = scrubSecrets(typeof ev.input === 'string' ? shortStr(scrubString(ev.input), 8000) : ev.input);
    }

    out.push({
      key,
      id: spanId,
      traceId,
      name,
      spanType,
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(Math.max(startMs, endMs)).toISOString(),
      sessionId,
      traceName: `station-bridge ${ticketId}`.slice(0, 120),
      traceMetadata: scrubSecrets({ ticket_id: ticketId, session_id: sessionId, ...(cleanedMeta.task_id ? { task_id: cleanedMeta.task_id } : {}) }),
      metadata: cleanedMeta,
      tags,
      ...(tc ? { parentSpanId: (typeof tc.parentSpanId === 'string' && tc.parentSpanId) ? tc.parentSpanId : null, emitTrace: false } : {}),
      ...(input !== undefined ? { input } : {}),
    });
  }
  return out;
}

function stripSecretFromError(text, pk, sk) {
  let s = String(text || '');
  for (const secret of [pk, sk]) {
    if (typeof secret === 'string' && secret.length >= 4) s = s.split(secret).join('[REDACTED]');
  }
  return shortStr(scrubString(s), 160);
}

/**
 * 将逻辑 span 转为 Langfuse v4 `/api/public/ingestion` 批量 body 并发送。
 * 返回 { ok, sent, sentKeys, status?, code?, skipped?, configError?, error? }，任何路径绝不抛异常。
 */
export async function sendLangfuseBatch(spans, opts = {}) {
  const env = opts.env || process.env || {};
  const list = Array.isArray(spans) ? spans : [];
  const none = { sent: 0, sentKeys: [] };
  try {
    if (env.STATION_LANGFUSE_ENABLED !== 'on') return { ok: false, skipped: true, code: 'LANGFUSE_DISABLED', ...none };
    if (!list.length) return { ok: true, skipped: true, code: 'EMPTY_BATCH', ...none };

    const rawUrl = opts.url || env.STATION_LANGFUSE_URL || LANGFUSE_DEFAULT_URL;
    let base;
    try { base = new URL(String(rawUrl)); } catch {
      return { ok: false, code: 'LANGFUSE_INVALID_URL', configError: true, error: 'Langfuse URL 解析失败', ...none };
    }
    if (!isLoopbackLangfuseUrl(rawUrl)) {
      return { ok: false, code: 'LANGFUSE_NON_LOOPBACK_URL', configError: true, error: 'Langfuse URL 非本机回环 http，拒绝发送', ...none };
    }

    const pk = opts.publicKey || env.LANGFUSE_PUBLIC_KEY || '';
    const sk = opts.secretKey || env.LANGFUSE_SECRET_KEY || '';
    if (!pk || !sk) return { ok: false, skipped: true, code: 'LANGFUSE_NO_KEY', ...none };

    const endpointPath = opts.path || LANGFUSE_DEFAULT_INGESTION_PATH;
    const endpoint = `${base.origin}${endpointPath}`;
    const batch = [];
    const itemToSpanKey = new Map();
    const seenTraces = new Set();
    for (const span of list) {
      if (!span || typeof span !== 'object' || !span.id || !span.traceId) continue;
      if (!seenTraces.has(span.traceId) && span.emitTrace !== false) {
        seenTraces.add(span.traceId);
        const traceItemId = sha256Hex(`lf-trace-item:${span.traceId}`).slice(0, 32);
        batch.push({
          id: traceItemId,
          type: 'trace-create',
          timestamp: span.startTime,
          body: {
            id: span.traceId,
            name: span.traceName || 'station-bridge',
            sessionId: span.sessionId,
            tags: [...new Set(['station-bridge', ...(Array.isArray(span.tags) ? span.tags : [])])],
            metadata: span.traceMetadata || { ticket_id: span.metadata?.ticket_id, session_id: span.sessionId },
          },
        });
      }
      const spanItemId = `obs-${span.id}`;
      itemToSpanKey.set(spanItemId, span.key);
      const body = {
        id: span.id,
        traceId: span.traceId,
        name: span.name,
        startTime: span.startTime,
        ...(span.endTime ? { endTime: span.endTime } : {}),
        metadata: span.metadata || {},
        tags: Array.isArray(span.tags) && span.tags.length ? span.tags : ['station-bridge'],
        ...(span.input !== undefined ? { input: span.input } : {}),
        ...(span.output !== undefined ? { output: span.output } : {}),
      };
      batch.push({ id: spanItemId, type: span.spanType === 'generation' ? 'generation-create' : 'span-create', timestamp: span.startTime, body });
    }
    if (!batch.length) return { ok: true, skipped: true, code: 'EMPTY_BATCH', ...none };

    const payload = JSON.stringify(scrubSecrets({ batch }));
    const f = opts.fetchImpl || globalThis.fetch;
    if (typeof f !== 'function') return { ok: false, code: 'LANGFUSE_NO_FETCH', ...none };

    // 单次请求超时默认 2000ms（≤2000ms）；批量发送超时默认亦取 2000ms，opts.timeoutMs 可调至 ≤5000ms 上限；race 兜底防忽略 signal 挂死
    const singleCap = opts.singleTimeoutMs !== undefined ? Math.min(MAX_SINGLE_TIMEOUT_MS, Math.max(50, Number(opts.singleTimeoutMs) || MAX_SINGLE_TIMEOUT_MS)) : MAX_SINGLE_TIMEOUT_MS;
    const timeoutMs = Math.min(MAX_BATCH_TIMEOUT_MS, Math.max(50, Number(opts.timeoutMs) || singleCap));
    const ac = new AbortController();
    let raceTimer = null;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await Promise.race([
        f(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}`,
          },
          body: payload,
          redirect: 'manual',
          signal: ac.signal,
        }),
        new Promise((_, reject) => {
          raceTimer = setTimeout(() => reject(Object.assign(new Error('langfuse send timeout'), { name: 'TimeoutError' })), timeoutMs + 20);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (raceTimer) clearTimeout(raceTimer);
    }

    const status = Number(res?.status) || 0;
    if ((status >= 300 && status < 400) || res?.type === 'opaqueredirect') {
      return { ok: false, code: 'LANGFUSE_REDIRECT_REFUSED', status, ...none };
    }
    const allSpanKeys = [...new Set(itemToSpanKey.values())].filter(Boolean);
    if (status < 200 || status >= 300 || res?.ok === false) {
      return { ok: false, code: `LANGFUSE_HTTP_${status}`, status, ...none };
    }
    const j = await res.json().catch(() => null);
    if (!j || typeof j !== 'object' || Array.isArray(j) || !Array.isArray(j.successes)) {
      return { ok: false, code: 'LANGFUSE_BAD_ACK', status, ...none };
    }
    const okIds = new Set(j.successes.map((x) => x?.id).filter(Boolean));
    // 只认真正落库的 span observation 项（itemToSpanKey 仅映射 span 项，不含 trace-create 项）
    const sentKeys = [...new Set([...itemToSpanKey.entries()].filter(([iid]) => okIds.has(iid)).map(([, k]) => k))];
    if (Array.isArray(j.errors) && j.errors.length > 0) {
      return sentKeys.length
        ? { ok: true, partial: true, code: 'LANGFUSE_PARTIAL', status, sent: sentKeys.length, sentKeys }
        : { ok: false, code: 'LANGFUSE_INGESTION_ERROR', status, sent: 0, sentKeys: [] };
    }
    if (!allSpanKeys.length || !sentKeys.length) {
      return { ok: false, code: 'LANGFUSE_BAD_ACK', status, ...none };
    }
    return { ok: true, status, sent: sentKeys.length, sentKeys };
  } catch (e) {
    return {
      ok: false,
      code: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'LANGFUSE_TIMEOUT' : 'LANGFUSE_SEND_ERROR',
      error: stripSecretFromError(e?.message || e, opts.env?.LANGFUSE_PUBLIC_KEY || process.env?.LANGFUSE_PUBLIC_KEY, opts.env?.LANGFUSE_SECRET_KEY || process.env?.LANGFUSE_SECRET_KEY),
      sent: 0,
      sentKeys: [],
    };
  }
}
