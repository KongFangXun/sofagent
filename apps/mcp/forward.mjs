// apps/mcp/forward.mjs · /v1 HTTP 纯转发层（RP-18 M3）
// 口径定死：MCP 壳经 SOFAGENT_API_BASE + Bearer token 纯转发 /v1——
// 不 import lib.mjs / memory.mjs / identity.mjs 内核，不直连库表，不重写鉴权/域闸/形态闸/版本别名归一。
// 一致性由既有 HTTP 路由天然保证：鉴权、域闸、形态闸、跨域 404 出口、回包包装都在路由侧承担。
// 本层只做信封映射 + Bearer 注入 + 错误映射；码值不改写。
// 所有经本转发层发出的请求强制携带 x-sofagent-mcp-forward: 1 头，供后端识别 MCP 来路并拒绝直签/直退。
// env 可传 { base, token, timeoutMs }：支持按请求透传调用方自己的受限 t3 token（供远程网关复用），
// 不修改 process.env，保证并发请求之间 Bearer 相互隔离。stdio 模式只应配受限 t3 token，严禁塞老板 t1。
// 基址钉回环白名单（O5 口径，对齐 s1a egress-gate client）：SOFAGENT_API_BASE 只许本机回环
// （127.0.0.1 / localhost / ::1），协议只许 http:/https:；非回环 fail-closed，不发起请求；
// 对应 s1a E5 运行态出域点扫描登记（受控通道）。

const DEFAULT_TIMEOUT_MS = 10_000;

/** 转发层不可达 / 超时 / 非 JSON 回包的 fail-closed 出口（不补值、不推断） */
export class ForwardError extends Error {
  constructor(code, message, httpStatus, json) {
    super(message);
    this.name = 'ForwardError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.json = json;
  }
}

/** 启动 env：base 与 token 都只从环境变量读，缺省回落一律 fail-closed（不内置默认值） */
export function forwardEnv() {
  return {
    base: (process.env.SOFAGENT_API_BASE ?? '').replace(/\/+$/, ''),
    token: process.env.SOFAGENT_MCP_TOKEN ?? '',
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * 基址是否本机回环（O5 口径，对齐 s1a egress-gate client）：
 * 协议只许 http:/https:；hostname 只许 127.0.0.1 / localhost / [::1]；
 * 坏 URL、其它协议、userinfo（用户名/密码）一律判非回环（fail-closed）。
 * @param {string} base
 * @returns {boolean}
 */
export function isLoopbackBase(base) {
  let u;
  try {
    u = new URL(base);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  return LOOPBACK_HOSTS.has(u.hostname);
}

/** 非回环基址 → 抛 ForwardError（fail-closed：不发起请求）；回环通过则放行 */
export function assertLoopbackBase(base) {
  if (!isLoopbackBase(base)) {
    throw new ForwardError('API_BASE_NOT_LOOPBACK', 'fail-closed：SOFAGENT_API_BASE 只许本机回环（127.0.0.1 / localhost / ::1）', 0, null);
  }
}

/**
 * 转发一次 /v1 请求。
 * @param {{method:string, path:string, body?:object, query?:Record<string,string>}} req
 * @param {{base:string, token:string, timeoutMs?:number}} [env]
 * @returns {Promise<{httpStatus:number, json:any}>}
 * @throws {ForwardError} 不可达 / 超时 / 非 JSON 回包
 */
export async function forwardRequest({ method, path, body, query }, env = forwardEnv()) {
  // O5 回环白名单闸：非回环基址直接 fail-closed，不走到 fetch（空 base 沿用既有 127.0.0.1:0 回落）
  assertLoopbackBase(env.base || 'http://127.0.0.1:0');
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw new ForwardError('INVALID_PATH', 'path 须为以单个 / 开头的站内路径', 0, null);
  }
  const baseUrl = new URL(env.base || 'http://127.0.0.1:0');
  const url = new URL(path, baseUrl);
  if (url.origin !== baseUrl.origin || !isLoopbackBase(url.origin)) {
    throw new ForwardError('API_BASE_NOT_LOOPBACK', 'fail-closed：转发目标 origin 偏离回环基址', 0, null);
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  }
  const bearer = env.token !== undefined ? env.token : process.env.SOFAGENT_MCP_TOKEN ?? '';
  const headers = {
    authorization: `Bearer ${bearer}`,
    'x-sofagent-mcp-forward': '1',
  };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const timeoutMs = Number.isFinite(env.timeoutMs) && env.timeoutMs > 0 ? env.timeoutMs : DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let httpStatus;
  let text;
  try {
    const res = await fetch(url, { method, headers, body: payload, redirect: 'manual', signal: ctrl.signal });
    httpStatus = res.status;
    text = await res.text();
  } catch {
    throw new ForwardError('DOWNSTREAM_UNAVAILABLE', '下游不可达 / 超时（fail-closed）', 0, null);
  } finally {
    clearTimeout(timer);
  }

  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new ForwardError('INTERNAL', '下游回包不是合法 JSON（fail-closed）', httpStatus, null);
  }
  return { httpStatus, json };
}

/**
 * 从路由错误体抽 { code, message, retryable }。
 * 路由失败形状：{ ok:false, error:{ code, message, retryable, ... } }（lib fail 同形）。
 * 码值原样回传，不归一、不改写；缺省 INTERNAL 只作兜底。
 */
export function extractError(json) {
  const e = json?.error ?? json ?? {};
  return {
    code: typeof e.code === 'string' && e.code !== '' ? e.code : 'INTERNAL',
    message: typeof e.message === 'string' && e.message !== '' ? e.message : '内部错误',
    retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
  };
}
