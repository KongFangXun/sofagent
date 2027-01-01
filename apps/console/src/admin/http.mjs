// http.mjs · HTTP 信封、错误、分页与通用脱敏工具 / Envelopes, errors, pagination, redaction helpers

export class HttpError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/** 深度字符串清洗（输出兜底防线，不截断普通字段）/ Deep string-value scrub before JSON serialization */
function scrubDeep(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > 12) return '[DEPTH_LIMIT]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeep(v, depth + 1, seen);
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(scrubDeep(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

export function sendOk(res, data, meta = {}, extraMeta = {}) {
  sendJson(res, 200, {
    ok: true,
    data,
    meta: {
      request_id: meta.requestId,
      server_time: new Date().toISOString(),
      ...extraMeta,
    },
  });
}

export function sendError(res, err, requestId, fallbackStatus = 500) {
  const status = err instanceof HttpError ? err.status : fallbackStatus;
  const body = {
    ok: false,
    error: {
      code: err instanceof HttpError ? err.code : 'INTERNAL_ERROR',
      message: err instanceof HttpError ? err.message : 'Internal admin API error',
      retryable: err instanceof HttpError ? err.retryable : false,
      request_id: requestId,
    },
  };
  sendJson(res, status, body);
}

/** 排空写请求体但不解析执行，防止 socket 挂起 / Drain request body without executing anything */
export function drainBody(req) {
  req.resume();
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

export function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

export function decodeCursor(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'cursor must be a valid base64url offset cursor');
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'cursor payload is not valid JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)
    || Object.keys(obj).join(',') !== 'offset'
    || !Number.isInteger(obj.offset) || obj.offset < 0 || obj.offset > 100000000) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'cursor offset is out of range');
  }
  return obj.offset;
}

const KNOWN_QUERY_KEYS = Object.freeze(['limit', 'cursor', 'state', 'task_id', 'ticket_id']);

/** 已知 query 参数禁止重复传值 / Reject repeated values for every known query parameter */
export function assertSingleQueryValues(searchParams) {
  for (const key of KNOWN_QUERY_KEYS) {
    if (searchParams.getAll(key).length > 1) {
      throw new HttpError(400, 'INVALID_ARGUMENT', `query parameter ${key} must appear at most once`);
    }
  }
}

export function parsePagination(searchParams) {
  const limits = searchParams.getAll('limit');
  if (limits.length > 1) throw new HttpError(400, 'INVALID_ARGUMENT', 'limit must appear at most once');
  let limit = DEFAULT_LIMIT;
  if (limits.length === 1) {
    const raw = limits[0];
    if (!/^\d+$/.test(raw)) throw new HttpError(400, 'INVALID_ARGUMENT', 'limit must be an integer between 1 and 200');
    limit = Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new HttpError(400, 'INVALID_ARGUMENT', 'limit must be between 1 and 200');
    }
  }
  const cursors = searchParams.getAll('cursor');
  if (cursors.length > 1) throw new HttpError(400, 'INVALID_ARGUMENT', 'cursor must appear at most once');
  const offset = cursors.length === 1 ? decodeCursor(cursors[0]) : 0;
  return { limit, offset };
}

export function pageMeta(limit, offset, returnedCount, hasMore) {
  return {
    limit,
    next_cursor: hasMore ? encodeCursor(offset + returnedCount) : null,
    has_more: hasMore,
  };
}

export function slicePage(items, limit, offset) {
  const page = items.slice(offset, offset + limit);
  return { page, metaPage: pageMeta(limit, offset, page.length, offset + limit < items.length) };
}

const SAFE_BOOLEAN_KEYS = new Set(['has_signoff', 'signoff_present']);
const SENSITIVE_WORD_RE = /(?:^|_)(?:token|secret|password|passwd|api_?key|private_?key|signing_?key|signoff|hmac_?sig|credential)(?:$|_)/i;
const SENSITIVE_SUFFIX_RE = /(?:token|secret|password|key)$/i;

function isSensitiveKey(k) {
  if (SAFE_BOOLEAN_KEYS.has(k)) return false;
  return SENSITIVE_WORD_RE.test(k) || SENSITIVE_SUFFIX_RE.test(k);
}

// 字符串内嵌秘密规则（先清洗再截断）/ Embedded secret patterns; always run before length truncation
const SCRUB_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
  [/((?:["'])?\b(?:password|passwd|token|secret|api[_-]?key|private[_-]?key|credential)(?:["'])?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}\]]+)/gi, '$1"[REDACTED]"'],
  [/\bglpat-[A-Za-z0-9]{16,}/g, '[REDACTED_GL_TOKEN]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/g, '[REDACTED_GH_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/g, '[REDACTED_GH_TOKEN]'],
  [/\bhf_[A-Za-z0-9]{10,}/g, '[REDACTED_HF_TOKEN]'],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_SK_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED_JWT]'],
  [/\bcli_[A-Za-z0-9]{14,}/g, '[REDACTED_APP_ID]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_ACCESS_KEY]'],
  [/Authorization\s*[:=]\s*("[^"]*"|'[^']*'|(?:Bearer|Basic|Digest)\s+[^\s"',;}\]]+|[^\s"',;}\]]+)/gi, '[REDACTED_AUTH_HEADER]'],
  [/Cookie\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"',;}]+)/gi, '[REDACTED_COOKIE_HEADER]'],
  [/\b(?:Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '[REDACTED_SCHEME_CRED]'],
];

export function scrubText(s) {
  if (s === null || s === undefined) return '';
  let out = typeof s === 'string' ? s : String(s);
  for (const [re, replacement] of SCRUB_RULES) {
    re.lastIndex = 0;
    out = out.replace(re, replacement);
  }
  return out;
}

export function shortStr(value, max = 200) {
  if (value === null || value === undefined) return null;
  return scrubText(String(value)).slice(0, max);
}

/**
 * 通用递归脱敏：剔除 token/secret/key/signoff 等敏感字段，字符串先 scrubText 再截断。
 * Recursive sanitizer stripping secret-bearing keys and scrubbing string values before truncation.
 */
export function redactValue(value, maxStr = 500, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return scrubText(value).slice(0, maxStr);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value).slice(0, maxStr);
  if (depth > 8) return '[DEPTH_LIMIT]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactValue(v, maxStr, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) continue;
      out[k] = redactValue(v, maxStr, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
