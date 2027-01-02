/**
 * console-http-client.mjs · 桥经中心 Console HTTP 口（t3 受限令牌）的读/写客户端（RP27-P1）
 * 纪律：基址只许回环（同 apps/mcp/forward.mjs isLoopbackBase，非回环 fail-closed 抛错）；凭据只走 Bearer t3：
 * org 面 SOFAGENT_T3_TOKEN（create/reroute/读侧），bot owner org 面 SOFAGENT_T3_BOT_TOKEN（submit 等 bot 侧动作）
 * ——C-5：**不再回落 org 令牌**；asBot:true 且未配 bot 令牌 → 回明确错 { ok:false, error:{ code:'BOT_TOKEN_MISSING' } }（不发请求）。
 * 不打印、不进错误文本；超时：普通读口 10s（DEFAULT_TIMEOUT_MS），任务口（task）/边界写口（seal/notify/subtask）20s
 * （TASK_TIMEOUT_MS，C-3：长锁下中心 task 写口可阻塞 10–12s）；只对网络错/超时/5xx 重试且只重试幂等请求
 * （GET，或带 request_id 的 POST；服务端按 request_id 重放成功回执），4xx 不重试；写口回执归一成 lib 形状，
 * 读口缺行 404→null（identity 跨域回 { external_domain:true } 标记），其余失败抛脱敏 ConsoleHttpError。
 * RP27-P2 任务写/读口：createTask / transitionTask / setResult → POST /v1/task、/v1/task/:id/transition、/v1/task/:id/result；
 * getTask → GET /v1/task/:id（404→null）。request_id 仅可选追踪字段（不承诺幂等/不重放）：给了须非空字符串并随
 * x-request-id + body.request_id 同行（同一次调用内重试复用同键）；缺省不发追踪头且该 POST 不重试；只发服务端可验字段。
 * RP27-P3 边界写口：spawnSubtask / sealEvent / notifyApproval / listCollabOrders；前三个为**单发不重试**（attempts=1，
 * retry:false，即使给了 request_id 也不重试：服务端无请求级重放，重试会重复派生/重复上链/重复发卡）。
 * RP27-P5 F-1 挂起单状态读口：getHold → GET /v1/hold/:id（scope task:read，RP27-P6 G-1；404→null；只读，经 readRow 同形制）。
 * RP28-P1 本体版本指纹读口：getOntologyMeta → GET /v1/ontology/meta（scope object:read；只读，回 { digest, digest_alg, object_ids, updated_at }；
 *   非 2xx/不可达抛脱敏 ConsoleHttpError，字段缺失回 null 交桥 fail-closed）。
 * RP28-P4：可选 tokenProvider 每请求取票（桥 HTTP-on 自动续期）；缺省无 provider 行为不变。
 */
export const DEFAULT_TIMEOUT_MS = 10_000;
// C-3：任务口（createTask/transitionTask/setResult/getTask）与边界写口（spawnSubtask/sealEvent/notifyApproval）单次超时 20s
// （长锁下中心 task 写口可阻塞 10–12s，10s 会先在客户端超时；普通读口仍 10s）
export const TASK_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_ATTEMPTS = 2; // 首调 + 1 次幂等重试
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const trackingId = (v) => (v === undefined || v === null ? null : (typeof v === 'string' && v.trim() !== '' ? v.trim() : false));
const badTrackingId = (m) => ({ ok: false, error: { code: 'INVALID_ARG', message: `${m} 的 request_id 须为非空字符串（可选追踪字段，不承诺幂等）`, retryable: false } });

export class ConsoleHttpError extends Error {
  constructor(code, message, status = 0, retryable = false) {
    super(message);
    this.name = 'ConsoleHttpError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

/** 基址是否本机回环（fail-closed：坏 URL / 非 http(s) / userinfo / 非回环主机名一律 false） */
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

/** 非回环基址直接抛错（不发起任何请求） */
export function assertLoopbackBase(base) {
  if (!isLoopbackBase(base)) {
    throw new ConsoleHttpError('API_BASE_NOT_LOOPBACK', 'fail-closed：SOFAGENT_API_BASE 只许本机回环（127.0.0.1 / localhost / ::1）');
  }
}

/**
 * 脱敏：把 t3 令牌原文与 t3.* 形态一律抹掉（不泄露到任何错误文本）。
 * N3 脱敏边界（不改行为）：精确票值替换 + `t3.<seg>.<seg>` 正则掩三段；**不覆盖** URL 编码（`t3%2E...`）、
 * 整票 base64、单段 base64 残留。契约前提：错误路径不把票据写入 URL、日志或告警正文；出现上述编码形态须在生成侧拦截。
 */
export function scrubToken(text, token = '') {
  let s = String(text ?? '');
  if (token) s = s.split(token).join('[REDACTED]');
  return s.replace(/t3\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, 't3.[REDACTED]');
}

/**
 * 建客户端。opts: { env?, baseUrl?, token?, botToken?, fetch?, timeoutMs?, maxAttempts? }
 * 双令牌：token=org 面（SOFAGENT_T3_TOKEN）；botToken=bot owner org 面（SOFAGENT_T3_BOT_TOKEN，**不回落 token**），
 * 仅 handoff({},{asBot:true}) 用；缺 bot 令牌时 asBot 调用回 { ok:false, error:{ code:'BOT_TOKEN_MISSING' } }（C-5）。
 * 缺 base / 非回环 base / 缺 token 均在构造时抛错（fail-closed）。
 */
export function createConsoleHttpClient(opts = {}) {
  const env = opts.env || process.env;
  const rawBase = opts.baseUrl !== undefined ? opts.baseUrl : env.SOFAGENT_API_BASE;
  const base = typeof rawBase === 'string' ? rawBase.trim() : '';
  if (!base) throw new ConsoleHttpError('API_BASE_MISSING', '缺少 SOFAGENT_API_BASE（fail-closed）');
  assertLoopbackBase(base);
  const origin = new URL(base).origin;
  // RP28-P4：可选 tokenProvider（{ async get(kind) }）每请求取票；缺省为 null，行为逐字不变
  const tokenProvider = opts.tokenProvider && typeof opts.tokenProvider === 'object' ? opts.tokenProvider : null;
  const token = String(opts.token !== undefined ? opts.token : (env.SOFAGENT_T3_TOKEN ?? '')).trim();
  // 有 provider 时允许静态 token 为空（票由 envFile/provider 供）；无 provider 时保持构造即抛 T3_TOKEN_MISSING
  if (!tokenProvider && !token) throw new ConsoleHttpError('T3_TOKEN_MISSING', '缺少 t3 令牌（SOFAGENT_T3_TOKEN，fail-closed）');
  // C-5：bot 令牌独立取值（不回落 org 令牌）；缺失由 handoff({},{asBot:true}) 显式回 BOT_TOKEN_MISSING
  const botToken = String(opts.botToken !== undefined ? opts.botToken : (env.SOFAGENT_T3_BOT_TOKEN ?? '')).trim();
  // RP28-P4 R1-6：脱敏集合含静态票与 provider 解析出的新票值（不只靠 t3.* 正则兜底）；
  // 边界同 scrubToken：只掩精确 secret 与 t3.* 三段形态，编码/base64/单段残留不在本集合内（见 N3 注）
  const secretSet = new Set([token, botToken].filter(Boolean));
  const scrubAll = (text) => {
    let out = String(text ?? '');
    for (const secret of secretSet) out = scrubToken(out, secret);
    // N8：secretSet 为空（provider 尚未取票 / 无静态票）时 `t3.*` 三段正则兜底也必须无条件跑，不得随循环跳过
    out = scrubToken(out, '');
    return out;
  };
  const fetchImpl = opts.fetch || globalThis.fetch;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxAttempts = Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0 ? opts.maxAttempts : DEFAULT_MAX_ATTEMPTS;

  const urlFor = (path, query) => {
    const u = new URL(path, origin);
    if (u.origin !== origin || !isLoopbackBase(u.origin)) {
      throw new ConsoleHttpError('API_BASE_NOT_LOOPBACK', 'fail-closed：请求目标偏离回环基址');
    }
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return u;
  };

  /** RP28-P4：provider 模式按 kind 取票；空 → org 抛 T3_TOKEN_MISSING / bot 抛 BOT_TOKEN_MISSING；provider 抛错原样上抛（fail-closed） */
  const resolveAuthKind = async (kind) => {
    const v = String(await tokenProvider.get(kind) ?? '').trim();
    if (!v) {
      if (kind === 'bot') throw new ConsoleHttpError('BOT_TOKEN_MISSING', 'asBot 动作须配 SOFAGENT_T3_BOT_TOKEN（bot owner org 的 t3 令牌，不回落 SOFAGENT_T3_TOKEN）');
      throw new ConsoleHttpError('T3_TOKEN_MISSING', '缺少 t3 令牌（SOFAGENT_T3_TOKEN，fail-closed）');
    }
    secretSet.add(v);
    return v;
  };

  /** 发一次（含幂等重试）；返回 { status, ok, json }；不可达/超时重试耗尽抛 ConsoleHttpError。retry:false → 单发不重试（attempts=1）；timeoutMs 缺省取配置超时（任务/边界口传 TASK_TIMEOUT_MS） */
  const send = async (method, path, { query, body, idempotencyKey, auth, authKind = 'org', retry = true, timeoutMs: callTimeoutMs = timeoutMs } = {}) => {
    const canRetry = retry !== false && (method === 'GET' || Boolean(idempotencyKey));
    // N4：调用方已显式传入 auth（如 asBot 预先探空后取回的 bot 票）→ 复用，不再二次 get；provider 未取票时才按 authKind 现取
    const resolvedAuth = tokenProvider && !auth ? await resolveAuthKind(authKind) : (auth ?? token);
    const headers = { authorization: `Bearer ${resolvedAuth}`, accept: 'application/json' };
    if (idempotencyKey) headers['x-request-id'] = String(idempotencyKey);
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const target = urlFor(path, query);
    let lastStatus = 0;
    let lastJson = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let res;
      let text;
      try {
        res = await fetchImpl(target, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(callTimeoutMs) });
        text = await res.text();
      } catch {
        if (canRetry && attempt < maxAttempts) continue;
        throw new ConsoleHttpError('CONSOLE_HTTP_UNAVAILABLE', 'Console HTTP 不可达 / 超时（fail-closed）', 0, true);
      }
      if (res.status >= 300 && res.status < 400) {
        throw new ConsoleHttpError('CONSOLE_HTTP_REDIRECT', 'Console HTTP 返回重定向，拒绝跟随', res.status, false);
      }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      lastStatus = res.status;
      lastJson = json;
      if (res.status >= 500 && canRetry && attempt < maxAttempts) continue;
      return { status: res.status, ok: res.status >= 200 && res.status < 300, json };
    }
    return { status: lastStatus, ok: false, json: lastJson };
  };

  const errorOf = (r) => {
    const e = r.json && typeof r.json === 'object' && r.json.error && typeof r.json.error === 'object' ? r.json.error : null;
    if (e) {
      return { code: scrubAll(String(e.code || (r.status >= 500 ? 'CONSOLE_HTTP_UNAVAILABLE' : `HTTP_${r.status}`))), message: scrubAll(String(e.message ?? '')), retryable: Boolean(e.retryable), status: r.status };
    }
    if (r.status >= 500) return { code: 'CONSOLE_HTTP_UNAVAILABLE', message: 'Console HTTP 5xx', retryable: true, status: r.status };
    return { code: `HTTP_${r.status}`, message: 'Console HTTP 非 2xx', retryable: false, status: r.status };
  };

  /** 写口回执 → lib 形状；瞬时失败也归一成 { ok:false, error }（不抛、不泄令牌；透传 status 供调用方区分真 HTTP 403 与 status:0 本地取票错） */
  const asLib = async (fn) => {
    try {
      const r = await fn();
      if (r.ok && r.json && r.json.ok === true) return r.json;
      return { ok: false, error: errorOf(r) };
    } catch (e) {
      if (e instanceof ConsoleHttpError) return { ok: false, error: { code: e.code, message: scrubAll(e.message), retryable: Boolean(e.retryable), status: Number.isInteger(e.status) ? e.status : 0 } };
      throw new ConsoleHttpError('CONSOLE_HTTP_UNAVAILABLE', 'Console HTTP 调用失败', 0, true);
    }
  };

  /** 读口非 2xx 统一出口：抛脱敏 ConsoleHttpError；2xx 回 json */
  const mustOk = (r) => {
    if (!r.ok || !r.json || r.json.ok !== true) {
      const e = errorOf(r);
      throw new ConsoleHttpError(e.code, e.message, r.status, e.retryable);
    }
    return r.json;
  };
  /** 读口：404 → null；其余非 2xx / 不可达抛脱敏 ConsoleHttpError */
  const readRow = async (path, query, key) => {
    const r = await send('GET', path, { query });
    if (r.status === 404) return null;
    return mustOk(r)[key] ?? null;
  };

  return {
    createObject(args = {}) {
      const requestId = String(args.request_id || `create:${args.object_ref ?? ''}`);
      const body = { object_ref: args.object_ref, domain_id: args.domain_id, object_type: args.object_type, summary: args.summary, request_id: requestId };
      return asLib(async () => send('POST', '/v1/object', { body, idempotencyKey: requestId }));
    },
    handoff(args = {}, opts = {}) {
      const requestId = String(args.request_id || `handoff:${args.object_ref ?? ''}:${args.action_id ?? ''}:${args.expected_version ?? ''}:${args.task_id ?? ''}`);
      const body = { request_id: requestId };
      for (const k of ['object_ref', 'action_id', 'to', 'verdict', 'summary', 'expected_version', 'task_id', 'dsh_session_id', 'reason_code']) {
        if (args[k] !== undefined) body[k] = args[k];
      }
      // asBot:true → 走 bot owner org 令牌（submit 等 bot 侧动作）；缺省 org 令牌（create/reroute）
      // C-5：asBot:true 且未配 bot 令牌 → 明确错 BOT_TOKEN_MISSING（不静默回落 org 令牌、不发请求）
      if (tokenProvider) {
        if (opts?.asBot === true) {
          return asLib(async () => {
            const bot = await tokenProvider.get('bot');
            if (!String(bot ?? '').trim()) {
              throw new ConsoleHttpError('BOT_TOKEN_MISSING', 'asBot 动作须配 SOFAGENT_T3_BOT_TOKEN（bot owner org 的 t3 令牌，不回落 SOFAGENT_T3_TOKEN）');
            }
            // N8：取回的 bot 新票入脱敏集合（与 resolveAuthKind 对称），错误体回显时精确抹掉
            secretSet.add(String(bot).trim());
            // N4：探空取回的 bot 票透传给 send，复用同一值，不再二次 get('bot')
            return send('POST', '/v1/handoff', { body, idempotencyKey: requestId, auth: bot });
          });
        }
        return asLib(async () => send('POST', '/v1/handoff', { body, idempotencyKey: requestId }));
      }
      if (opts?.asBot === true && !botToken) {
        return asLib(async () => { throw new ConsoleHttpError('BOT_TOKEN_MISSING', 'asBot 动作须配 SOFAGENT_T3_BOT_TOKEN（bot owner org 的 t3 令牌，不回落 SOFAGENT_T3_TOKEN）'); });
      }
      const auth = opts?.asBot === true ? botToken : token;
      return asLib(async () => send('POST', '/v1/handoff', { body, idempotencyKey: requestId, auth }));
    },
    getObject(ref) {
      return asLib(async () => send('GET', `/v1/object/${encodeURIComponent(String(ref))}`));
    },
    async getObjectView(ref) {
      const r = await send('GET', `/v1/object/${encodeURIComponent(String(ref))}`);
      return r.status === 404 ? null : mustOk(r);
    },
    async readIdentity({ source, userid, domain } = {}) {
      const r = await send('GET', '/v1/identity/lookup', { query: { source, userid, domain } });
      if (r.status === 404) {
        // 跨域精确行：服务端只回 external_domain 标记（不带行内容），交桥按基线「跨域不回落 manual」拒办
        const e = r.json?.error;
        return e?.external_domain === true ? { external_domain: true, retired: e.retired === true } : null;
      }
      return mustOk(r).identity ?? null;
    },
    async readRoleGrant({ org, domain } = {}) {
      const roles = mustOk(await send('GET', '/v1/role-grant', { query: { org, domain } })).roles;
      return Array.isArray(roles) ? roles : [];
    },
    readOrgNode(id) {
      return readRow(`/v1/org-node/${encodeURIComponent(String(id))}`, null, 'org_node');
    },
    readTaskLink(sessionId) {
      return readRow(`/v1/task-link/${encodeURIComponent(String(sessionId))}`, null, 'task_link');
    },
    readApproval(idOrQuery) {
      if (typeof idOrQuery === 'string') return readRow(`/v1/approval/${encodeURIComponent(idOrQuery)}`, null, 'approval');
      const q = idOrQuery || {};
      const query = { target_id: q.target_id };
      if (q.pendingOnly) query.pending = '1';
      return readRow('/v1/approval/-', query, 'approval');
    },
    // ── RP27-P2 任务写口（同 createObject/handoff 形制：asLib 归一；request_id 可选追踪，不带则无 x-request-id 且该 POST 不重试）──
    createTask(args = {}) {
      const rid = trackingId(args.request_id);
      if (rid === false) return badTrackingId('createTask');
      const body = { idempotency_key: args.idempotency_key, domain: args.domain, trigger_id: args.trigger_id, payload_digest: args.payload_digest, acceptance_when: args.acceptance_when };
      if (rid) body.request_id = rid;
      return asLib(() => send('POST', '/v1/task', { body, idempotencyKey: rid || undefined, timeoutMs: TASK_TIMEOUT_MS }));
    },
    transitionTask(taskId, toStatus, opts = {}) {
      const rid = trackingId(opts.request_id);
      if (rid === false) return badTrackingId('transitionTask');
      const body = { to: toStatus };
      if (rid) body.request_id = rid;
      if (opts.reason !== undefined && opts.reason !== null) body.reason = String(opts.reason);
      return asLib(() => send('POST', `/v1/task/${encodeURIComponent(String(taskId))}/transition`, { body, idempotencyKey: rid || undefined, timeoutMs: TASK_TIMEOUT_MS }));
    },
    setResult(taskId, result, opts = {}) {
      const rid = trackingId(opts.request_id);
      if (rid === false) return badTrackingId('setResult');
      const body = rid ? { request_id: rid, result } : { result };
      return asLib(() => send('POST', `/v1/task/${encodeURIComponent(String(taskId))}/result`, { body, idempotencyKey: rid || undefined, timeoutMs: TASK_TIMEOUT_MS }));
    },
    // ── RP27-P2 任务读口：GET /v1/task/:id（scope task:read，RP27-P6 G-1；404→null，其余非 2xx 抛脱敏 ConsoleHttpError；超时同任务口 20s）──
    async getTask(taskId) {
      const r = await send('GET', `/v1/task/${encodeURIComponent(String(taskId))}`, { timeoutMs: TASK_TIMEOUT_MS });
      if (r.status === 404) return null;
      return mustOk(r).task ?? null;
    },
    // ── RP27-P3 边界写口（asLib 归一；**单发不重试 attempts=1**：retry:false，即使给了 request_id 也不重试——
    //    服务端无请求级重放，重试会重复派生/重复上链/重复发卡；request_id 仅作追踪头 x-request-id + body.request_id）──
    spawnSubtask(args = {}) {
      const rid = trackingId(args.request_id);
      if (rid === false) return badTrackingId('spawnSubtask');
      const body = { parent_collab_id: args.parent_collab_id, root_object_ref: args.root_object_ref, domain_id: args.domain_id, assignee_agent_id: args.assignee_agent_id, spec: args.spec, budget_limit: args.budget_limit, ttl_ms: args.ttl_ms };
      if (rid) body.request_id = rid;
      return asLib(() => send('POST', '/v1/subtask', { body, idempotencyKey: rid || undefined, retry: false, timeoutMs: TASK_TIMEOUT_MS }));
    },
    sealEvent(args = {}) {
      const rid = trackingId(args.request_id);
      if (rid === false) return badTrackingId('sealEvent');
      const body = { subject: args.subject, verdict: args.verdict, detail: args.detail, taskId: args.taskId };
      if (rid) body.request_id = rid;
      return asLib(() => send('POST', '/v1/seal/event', { body, idempotencyKey: rid || undefined, retry: false, timeoutMs: TASK_TIMEOUT_MS }));
    },
    notifyApproval(args = {}) {
      const rid = trackingId(args.request_id);
      if (rid === false) return badTrackingId('notifyApproval');
      const body = {};
      // C-9：对齐 /v1/card——chat_id 省略 → 服务端缺省发本人；显式 null → 原样透传交服务端 400 INVALID_ARG（不静默当缺省）
      if (args.chat_id !== undefined) body.chat_id = args.chat_id;
      if (rid) body.request_id = rid;
      return asLib(() => send('POST', `/v1/approval/${encodeURIComponent(String(args.approval_id ?? ''))}/notify`, { body, idempotencyKey: rid || undefined, retry: false, timeoutMs: TASK_TIMEOUT_MS }));
    },
    // ── RP27-P5 F-1 挂起单状态读口：GET /v1/hold/:id（scope task:read，RP27-P6 G-1；只回 { hold_id, state }；404→null，其余非 2xx 抛脱敏 ConsoleHttpError）──
    getHold(holdId) {
      return readRow(`/v1/hold/${encodeURIComponent(String(holdId ?? ''))}`, null, 'hold');
    },
    // ── RP28-P1 本体版本指纹读口：GET /v1/ontology/meta（scope object:read；只读）→ { digest, digest_alg, object_ids, updated_at } ──
    // 非 2xx / 不可达抛脱敏 ConsoleHttpError（401/403/5xx 一律不得当「一致」）；字段缺失回 null，交桥按不一致 fail-closed
    async getOntologyMeta() {
      const j = mustOk(await send('GET', '/v1/ontology/meta'));
      return {
        digest: typeof j.digest === 'string' ? j.digest : null,
        digest_alg: typeof j.digest_alg === 'string' ? j.digest_alg : null,
        object_ids: Array.isArray(j.object_ids) ? j.object_ids : null,
        updated_at: typeof j.updated_at === 'string' ? j.updated_at : null,
      };
    },
    // ── RP27-P3 父协同单发现（GET /v1/collab/orders，scope collab:read + STATION_COLLAB_ENABLED=1）：供桥给子单找同对象父单 ──
    // 可选 { limit, offset }（服务端 clampLimit 上限 50；C-8 桥用 limit:50 防默认 20 截断漏掉可用父单）
    async listCollabOrders(opts = {}) {
      const query = {};
      for (const k of ['limit', 'offset']) if (opts?.[k] !== undefined && opts[k] !== null) query[k] = opts[k];
      const items = mustOk(await send('GET', '/v1/collab/orders', { query: Object.keys(query).length ? query : undefined })).items;
      return Array.isArray(items) ? items : [];
    },
  };
}
