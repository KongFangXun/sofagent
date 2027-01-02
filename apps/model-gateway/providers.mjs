'use strict';

/**
 * Provider 适配层：网关唯一外网 fetch 落点之一（另一处为 audit.mjs 审计落点）。
 * kind 闭集三值：openai-compat（Bearer 鉴权）· local-s1m · local-http（本地后端，不带 key）。
 * protocol 闭集二值：openai（默认，请求体重写 {model, messages}，回包取 choices[0].message.content）
 *  · systemone（请求体原样透传 {model, state, questions}，回包 answers.q0 等正文随 reply 回传）。
 */

const KNOWN_KINDS = new Set(['openai-compat', 'local-s1m', 'local-http']);
const KNOWN_PROTOCOLS = new Set(['openai', 'systemone']);
const DEFAULT_TIMEOUT_MS = 30_000;

/** openai 形上行请求体允许原样透传的白名单键（tools/采样参数/流式开关等）；其余入参键不进上行体 */
export const OPENAI_PASSTHROUGH_KEYS = [
  'tools', 'tool_choice', 'tool_stream', 'temperature', 'top_p',
  'max_tokens', 'max_completion_tokens', 'stop', 'stream_options',
  'frequency_penalty', 'presence_penalty',
];

/** 取协议形态；缺省默认 openai（向后兼容） */
export function protocolOf(provider) {
  return provider && provider.protocol === 'systemone' ? 'systemone' : 'openai';
}

/** 请求体是否为流式（openai 形；systemone 形不参与流式分支） */
export function isStreamRequest(body) {
  return !!(body && body.stream === true);
}

/** 校验 provider 配置；非法即 fail-closed 抛错 */
function validateProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new Error('provider 配置缺失，fail-closed');
  if (!KNOWN_KINDS.has(provider.kind)) {
    throw new Error(`provider kind 闭集外：${String(provider.kind)}，fail-closed`);
  }
  if (provider.protocol !== undefined && !KNOWN_PROTOCOLS.has(provider.protocol)) {
    throw new Error(`provider protocol 闭集外：${String(provider.protocol)}，fail-closed`);
  }
  if (typeof provider.baseUrl !== 'string' || provider.baseUrl.trim() === '') {
    throw new Error('provider baseUrl 缺失，fail-closed');
  }
  if (typeof provider.model !== 'string' || provider.model.trim() === '') {
    throw new Error('provider model 缺失，fail-closed');
  }
}

/** 组装上行请求体：openai 重写 {model, messages} + 白名单键透传；systemone 原样 {model, state, questions} */
function buildUpstreamBody(provider, body, stream) {
  if (protocolOf(provider) === 'systemone') {
    return { model: provider.model, state: body.state ?? '', questions: body.questions };
  }
  const out = { model: provider.model, messages: body.messages };
  if (stream) out.stream = true;
  for (const key of OPENAI_PASSTHROUGH_KEYS) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

/** usage 归一：优先取上游 usage，缺省回零；非对象回零 */
function normalizeUsage(parsed) {
  const usage = parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : {};
  return {
    prompt_tokens: Number(usage.prompt_tokens) || 0,
    completion_tokens: Number(usage.completion_tokens) || 0,
  };
}

/** 解析 provider 的 key 列表：apiKeyEnv 为 string 或 string[]；按序取 env 中非空值，去空去重；全空 fail-closed */
export function resolveApiKeys(provider, env) {
  if (provider.kind !== 'openai-compat') return [];
  const raw = provider.apiKeyEnv;
  const names = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
  const keys = [];
  for (const n of names) {
    const name = typeof n === 'string' ? n.trim() : '';
    if (!name) continue;
    const v = String(env[name] || '').trim();
    if (v && !keys.includes(v)) keys.push(v);
  }
  if (!keys.length) {
    throw Object.assign(new Error('provider 鉴权 key 缺失，fail-closed'), { code: 'PROVIDER_KEY_MISSING' });
  }
  return keys;
}

/** 装配鉴权头：openai-compat 走 Bearer（keys[keyIdx]）；非 openai-compat 不带鉴权头 */
function buildAuthHeaders(provider, keys, keyIdx = 0) {
  const headers = { 'content-type': 'application/json' };
  if (provider.kind === 'openai-compat') {
    headers.Authorization = `Bearer ${keys[keyIdx]}`;
  }
  return headers;
}

/** 上游 401/429 且还有下一把 key：换 key 重发；其余状态不换（4xx 透传 / 5xx 交 server 判降级） */
function shouldRotateKey(status, keyIdx, keyCount) {
  return (status === 401 || status === 429) && keyIdx + 1 < keyCount;
}

/** 上游 HTTP 非 2xx：分类为 http，附 status 与上游 Retry-After（若有），与非流式分支同口径 */
function classifyHttpError(res) {
  const status = res && typeof res.status === 'number' ? res.status : 0;
  const e = new Error(`provider 回包非 2xx：${String(status)}`);
  e.kind = 'http';
  e.status = status;
  const retryAfter = res && typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
  if (retryAfter) e.retryAfter = retryAfter;
  return e;
}

/**
 * callProvider(provider, body, { env, fetchImpl }) →
 * { protocol, usage, model, content, message?, finishReason?, choices?, reply? }。
 * openai：body { messages, tools?, tool_choice?, ... }；systemone：body { state, questions }。
 * openai 形态带回上游 choices 原结构（message 含 tool_calls 不剥离；finishReason/choices 原样）；
 * reply 仅 systemone 形态带回上游完整回包；usage 优先取上游，缺省回零。
 */
export async function callProvider(provider, body, { env = process.env, fetchImpl } = {}) {
  validateProvider(provider);
  const fetch = fetchImpl || globalThis.fetch;
  if (typeof fetch !== 'function') throw new Error('fetch 不可用，fail-closed');
  const protocol = protocolOf(provider);

  const keys = resolveApiKeys(provider, env);
  const upstreamBody = buildUpstreamBody(provider, body, false);

  const timeoutMs = Number(provider.timeoutMs) > 0 ? Number(provider.timeoutMs) : DEFAULT_TIMEOUT_MS;
  let res;
  const attempts = Math.max(1, keys.length); // 非 openai-compat 无鉴权 key，仍发 1 次
  for (let keyIdx = 0; keyIdx < attempts; keyIdx++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers: buildAuthHeaders(provider, keys, keyIdx),
        body: JSON.stringify(upstreamBody),
        signal: ac.signal,
        redirect: 'manual',
      });
    } catch (err) {
      // 网络错 / 超时 / 中止：分类为 unreachable（保留原 message）；换 key 无意义，直接抛
      const e = err instanceof Error ? err : new Error(String(err));
      e.kind = 'unreachable';
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (res && res.ok) break;
    if (res && !shouldRotateKey(res.status, keyIdx, keys.length)) break;
    // 换 key 前丢弃本包 body，释放连接
    try { await res.body?.cancel(); } catch { /* ignore */ }
  }
  if (!res || !res.ok) throw classifyHttpError(res);

  let parsed;
  try {
    parsed = await res.json();
  } catch {
    throw new Error('provider 回包非 JSON，fail-closed');
  }
  const base = { protocol, usage: normalizeUsage(parsed), model: provider.model };
  if (protocol === 'systemone') {
    // System One 形：不取 choices.content；完整回包随 reply 回传，由 server 层透传正文字段
    return { ...base, content: '', reply: parsed };
  }
  const choice = parsed?.choices?.[0];
  const message = choice && typeof choice.message === 'object' ? choice.message : undefined;
  const content = message && typeof message.content === 'string' ? message.content : '';
  return {
    ...base,
    content,
    ...(message ? { message } : {}),
    ...(choice?.finish_reason !== undefined ? { finishReason: choice.finish_reason } : {}),
    ...(Array.isArray(parsed?.choices) ? { choices: parsed.choices } : {}),
  };
}

/**
 * callProviderStream(provider, body, { env, fetchImpl, signal })
 * → { protocol, model, res, body, heartbeat, dispose }。
 * openai 流式专用：上行带 stream:true；上游 2xx 后原样回吐上游 SSE 响应体（web ReadableStream），
 * 由 server 层按行转发。heartbeat() 重置空闲看门狗（避免长流被首包超时中止）；dispose() 中止上游并清理监听。
 * signal 为客户端断开信号（外部 AbortSignal）；上游不可达/非 2xx 分类口径与 callProvider 一致。
 */
export async function callProviderStream(provider, body, { env = process.env, fetchImpl, signal } = {}) {
  validateProvider(provider);
  const fetch = fetchImpl || globalThis.fetch;
  if (typeof fetch !== 'function') throw new Error('fetch 不可用，fail-closed');
  const protocol = protocolOf(provider);

  const keys = resolveApiKeys(provider, env);
  const upstreamBody = buildUpstreamBody(provider, body, true);

  const timeoutMs = Number(provider.timeoutMs) > 0 ? Number(provider.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const cleanupSignal = () => {
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onExternalAbort);
  };
  let idleTimer;
  const heartbeat = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(), timeoutMs);
  };

  // 首响应头阶段逐 key 试：401/429 且有下一把即换 key 重发（body 尚未消费，安全）
  let res;
  let ac;
  let onExternalAbort;
  const attempts = Math.max(1, keys.length); // 非 openai-compat 无鉴权 key，仍发 1 次
  for (let keyIdx = 0; keyIdx < attempts; keyIdx++) {
    ac = new AbortController();
    onExternalAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    idleTimer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers: buildAuthHeaders(provider, keys, keyIdx),
        body: JSON.stringify(upstreamBody),
        signal: ac.signal,
        redirect: 'manual',
      });
    } catch (err) {
      clearTimeout(idleTimer);
      cleanupSignal();
      const e = err instanceof Error ? err : new Error(String(err));
      e.kind = 'unreachable';
      throw e;
    }
    if (res && res.ok) break;
    if (res && !shouldRotateKey(res.status, keyIdx, keys.length)) break;
    try { await res.body?.cancel(); } catch { /* ignore */ }
    clearTimeout(idleTimer);
    cleanupSignal();
  }
  if (!res || !res.ok) {
    clearTimeout(idleTimer);
    cleanupSignal();
    throw classifyHttpError(res);
  }

  return {
    protocol,
    model: provider.model,
    res,
    body: res.body,
    heartbeat,
    dispose() {
      clearTimeout(idleTimer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onExternalAbort);
      ac.abort();
    },
  };
}
