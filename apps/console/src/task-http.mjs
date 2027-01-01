/**
 * apps/console/src/task-http.mjs · RP27-P2 s1a 任务写口/读口（POST /v1/task、POST /v1/task/:id/transition、POST /v1/task/:id/result、GET /v1/task/:id）
 * 唯一写出口复用 s1a task-writer.js（同 ledger-bridge.mjs:57 懒加载，S1A_WRITER_PATH 可覆盖；不复制实现/不改 s1a 仓）；
 * 身份只从 token 取（owner/tenant/actor 由 claims.org_id 推导，actor=`org:<org_id>`；自报归属字段或未知键 400）；只收 t3（写 task:write / 读 task:read，RP27-P6 G-1：只读任务/工单视图用 task:read）；
 * 越权=不存在（owner+tenant_id+domain 任一不符同回 404）；id decode 后过字符集闸（防 %30 别名）；查库异常（非缺失）500；
 * 无进程内幂等缓存/重放（S3 第 3 轮裁定）：request_id 仅可选追踪；重复写由 s1a 状态机拒 409 STATE_CONFLICT(retryable:false) 或安全同态；
 * 并发写（S3 第 4 轮裁定）：进程内写互斥 + 只读连接 busy_timeout=3000；SQLITE_BUSY/锁冲突 → 503 { code: STATE_CONFLICT, retryable:true }（绝不 500 retryable:false）；
 * 错误码只用既有 ERR/ERROR-CODES 闭集（不新增键）；env SOFAGENT_S1A_HOME 优先、回落 S1A_HOME；不打印 token 与请求体。
 */
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module'; import { DatabaseSync } from 'node:sqlite';
import { resolveS1aHome, candidateHomes } from './s1a-homes.mjs';
const require = createRequire(import.meta.url); const S1A_WRITER_FALLBACK = '/opt/sofagent-s1a/src/task-writer.js'; let _tw = null;
/** 懒加载 s1a task-writer（与 ledger-bridge.mjs:57 同款，路径读 env S1A_WRITER_PATH） */
function getTaskWriter() { if (!_tw) _tw = require(process.env.S1A_WRITER_PATH || S1A_WRITER_FALLBACK); return _tw; }
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''; const TASK_STATUSES = ['pending', 'running', 'awaiting_human', 'awaiting_decision', 'blocked', 'done', 'failed', 'cancelled', 'delegated'];
const STATUS_SET = new Set(TASK_STATUSES);
const MAX_REASON_CHARS = 200; // transition reason 上限（S3 第 3 轮裁定 5 条建议：setResult 覆写口径配套限制）
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/; // 规范化任务 id 字符集（decode 后校验，防 %30 等编码别名绕过）
// 归属字段只由服务端按 token claims 解析：请求体出现这些键（或任何未知键）一律 400，不静默忽略
const SELF_CLAIM_KEYS = ['actor', 'owner', 'org_id', 'tenant_id', 'tenantId', 'owner_org_id', 'from_kind', 'from_ref'];
const CREATE_KEYS = new Set(['request_id', 'idempotency_key', 'domain', 'trigger_id', 'payload_digest', 'acceptance_when']);
const TRANSITION_KEYS = new Set(['request_id', 'to', 'reason']); const RESULT_KEYS = new Set(['request_id', 'result']);
const ROUTE_RE = /^\/v1\/task\/([^/]+)\/(transition|result)$/; const GET_RE = /^\/v1\/task\/([^/]+)$/;
/** task 写口路由正本（server.mjs t3 scope 映射与分派同用）；读口 GET /v1/task/:id（scope task:read，只读任务/工单视图，桥 HTTP-on 读 s1a 状态用）
 *  C-4：读口只回桥所需最小集（id / tenant_id / status / result；owner / domain 仅服务端归属闸内部用，不回执） */
export function isTaskWriteRoute(route) { return route === '/v1/task' || ROUTE_RE.test(route); }
export function isTaskReadRoute(route) { return GET_RE.test(route); }
const BUSY_RE = /SQLITE_BUSY|database is locked|database table is locked|SQLITE_LOCKED/i;
const isBusyErr = (e) => BUSY_RE.test(String(e?.message || '')) || BUSY_RE.test(String(e?.code || ''));
let _writeChain = Promise.resolve();
/** task 写口串行化（进程内互斥；跨进程靠 s1a writer 自带 busy_timeout=5000）；仍 SQLITE_BUSY 小重试 1 次（50ms）后抛出交调用方映射 503 */
function taskWrite(fn) {
  const run = _writeChain.then(async () => { try { return fn(); } catch (e) { if (!isBusyErr(e)) throw e; await new Promise((r) => setTimeout(r, 50)); return fn(); } });
  _writeChain = run.then(() => {}, () => {}); return run;
}
/** s1a 库环境：S1A_HOME 取 createConsoleServer 注入的 s1aHome，缺省 SOFAGENT_S1A_HOME 优先、回落 S1A_HOME / 中心部署位 */
function s1aEnv(s1aHome) { const home = String(s1aHome || process.env.SOFAGENT_S1A_HOME || process.env.S1A_HOME || '/var/lib/sofagent/s1a').trim(); return { ...process.env, S1A_HOME: home }; }
/** 业务 task 的 tenant_id：只按 token 的 org 算（同桥 resolveTenantId 口径；不采信请求体） */
function resolveTenantId(orgId) {
  const e = process.env; const mode = String(e.STATION_TENANT_MODE ?? '').trim() || 'org';
  const fixed = nonEmpty(e.STATION_TENANT_ID) ? e.STATION_TENANT_ID.trim() : (nonEmpty(e.SOFAGENT_S1A_TENANT) ? e.SOFAGENT_S1A_TENANT.trim() : 't-default');
  return mode === 'org' && nonEmpty(orgId) ? orgId.trim() : fixed;
}
/** 任务 id 规范化：decodeURIComponent 后过字符集闸（`abc%30` 与 `abc0` 归一同 id；非法返回 null → 400） */
function normalizeTaskId(raw) { let id; try { id = decodeURIComponent(raw); } catch { return null; } return TASK_ID_RE.test(id) ? id : null; }
/** 只读查 s1a tasks（busy_timeout=3000）：缺库/缺表 → row:null(404)；SQLITE_BUSY/锁冲突 → busy:true(503 retryable:true)；其它 → ok:false(500) */
function readTaskRow(s1aHome, taskId) {
  const file = path.join(s1aHome, 's1a.db'); if (!fs.existsSync(file)) return { ok: true, row: null };
  let d = null;
  try {
    d = new DatabaseSync(file, { readOnly: true }); d.exec('PRAGMA busy_timeout = 3000');
    return { ok: true, row: d.prepare('SELECT id, tenant_id, owner, domain, status, result FROM tasks WHERE id = ?').get(taskId) ?? null };
  } catch (e) {
    if (isBusyErr(e)) return { ok: false, busy: true };
    const msg = String(e?.message || '');
    if (/no such table:\s*tasks/i.test(msg)) return { ok: true, row: null };
    console.error(`task-http readTaskRow 失败: ${msg.slice(0, 300)}`); return { ok: false };
  } finally { if (d) { try { d.close(); } catch { /* 已关闭 */ } } }
}
/** 归属闸：owner=token org + tenant_id=服务端解析租户 + domain ∈ myDomains；不满足与不存在同为 404 */
const ownsTask = (row, orgId, tenantId, myDomains) => Boolean(row && row.owner === orgId && row.tenant_id === tenantId && myDomains.has(row.domain));
/** 请求体字段闸：只收白名单键；自报归属字段（actor/owner/org_id/tenant_id…）与未知键一律 400 */
function badKeys(body, allowed) {
  const extra = Object.keys(body).filter((k) => !allowed.has(k)); if (!extra.length) return null;
  const selfClaimed = extra.filter((k) => SELF_CLAIM_KEYS.includes(k));
  return selfClaimed.length ? `请求体不得自报归属字段（${selfClaimed.join(', ')}）：owner / tenant / actor 由服务端按 token claims 解析` : `请求体含未知字段：${extra.join(', ')}`;
}
/** s1a task-writer 异常 → 既有 ERROR-CODES 闭集（[code, message, extra?]；未预期异常回 null 交调用方回 INTERNAL；busy 由调用方先拦） */
function mapTaskError(err, verb) {
  const msg = String(err?.message || ''); const conflict = { retryable: false };
  if (/^task not found\b/.test(msg)) return ['NOT_FOUND', 'task 不存在'];
  if (/^same status\b/.test(msg)) return ['STATE_CONFLICT', `任务已处于目标状态，无需${verb}`, conflict];
  if (err?.code === 'TERMINAL_STATUS' || /^terminal status\b/.test(msg)) return ['STATE_CONFLICT', `任务已终态，不可${verb}`, conflict];
  if (err?.code === 'TS_NOT_WRITABLE') return ['INVALID_ARG', '不接受调用方时间戳字段（ts）'];
  if (/CHECK constraint failed/i.test(msg)) return ['INVALID_ARG', '任务字段不合法（约束校验失败）'];
  return null;
}
/**
 * task 写口/读口统一入口（server.mjs 在鉴权 / t3 scope 闸之后调用）。命中 task 路由返回 true（已写回响应），否则 false。
 * ctx: { req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, s1aHome, s1aHomes }
 */
export async function handleTaskRoute(ctx) {
  const { req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, s1aHome, s1aHomes } = ctx;
  const isRead = req.method === 'GET' && isTaskReadRoute(route);
  if (!isRead && (req.method !== 'POST' || !isTaskWriteRoute(route))) return false;
  const refuse = (code, message, extra) => { fail(res, code, message, extra); return true; };
  // 忙/锁冲突统一出口（S3 第 4 轮裁定）：503 + retryable:true；复用闭集码 STATE_CONFLICT（并发冲突语义），不回 500
  const busy = () => { json(res, 503, { ok: false, error: { code: 'STATE_CONFLICT', message: 'task 存储繁忙（并发写锁），请稍后重试', retryable: true } }); return true; };
  const orgId = claims.org_id; const tenantId = resolveTenantId(orgId);
  // 按候选 home 搜任务：命中归属闸 → 用该 home 的 env；busy 立即 503；!ok → 500；全不中 → 404（与越权同形，不泄露）
  const locateTask = (taskId) => {
    for (const h of candidateHomes([...myDomains], { s1aHome, s1aHomes })) {
      const tr = readTaskRow(h, taskId);
      if (!tr.ok) return { busy: tr.busy === true, internal: true };
      if (tr.row && ownsTask(tr.row, orgId, tenantId, myDomains)) return { env: s1aEnv(h), row: tr.row };
    }
    return { notFound: true };
  };
  if (who.tokenKind !== 't3') return refuse('PERMISSION_DENIED', 'task 口只接受 t3 scoped token（scope task:write / task:read）');
  // ── GET /v1/task/:id：只读任务状态（scope task:read；owner/tenant/domain 不满足同回 404；忙 → 503 retryable:true）──
  if (isRead) {
    const readId = normalizeTaskId(GET_RE.exec(route)[1]); if (!readId) return refuse('INVALID_ARG', '任务 id 不合法');
    const loc = locateTask(readId);
    if (loc.busy) return busy();
    if (loc.internal) return refuse('INTERNAL', '内部错误');
    if (!loc.row) return refuse('NOT_FOUND', 'task 不存在');
    // C-4 裁剪返回：只给桥用到的键（getTask 读 status / tenant_id / result，id 作回显锚）；owner / domain 不回
    json(res, 200, { ok: true, task: { id: loc.row.id, tenant_id: loc.row.tenant_id, status: loc.row.status, result: loc.row.result } });
    return true;
  }
  let body;
  // 任务写口体积上限放宽到 256KB：result 载荷含报告摘要与门禁读数，长报告可超默认 64KB
  try { body = await readJson(req, 256 * 1024); } catch (e) { failJsonRead(res, e); return true; }
  const actor = `org:${orgId}`; // 归属口径：远程写 actor 一律取 token claims 的 org（bot 归属按 bot owner org 计）
  // request_id 仅可选追踪字段（不承诺幂等/不缓存/不重放）：给了须非空字符串，否则 400；不做任何查表/重放
  const badRequestId = () => (body.request_id !== undefined && !nonEmpty(body.request_id) ? 'request_id 须为非空字符串' : null);
  // ── POST /v1/task：建任务（owner / tenant / actor 服务端解析；重复由 s1a UNIQUE(tenant_id,owner,idempotency_key) 幂等）──
  if (route === '/v1/task') {
    const bad = badKeys(body, CREATE_KEYS) || badRequestId(); if (bad) return refuse('INVALID_ARG', bad);
    if (!nonEmpty(body.idempotency_key)) return refuse('INVALID_ARG', 'idempotency_key 须为非空字符串');
    if (!nonEmpty(body.domain)) return refuse('INVALID_ARG', 'domain 须为非空字符串'); if (!nonEmpty(body.trigger_id)) return refuse('INVALID_ARG', 'trigger_id 须为非空字符串');
    if (!nonEmpty(body.payload_digest)) return refuse('INVALID_ARG', 'payload_digest 须为非空字符串'); if (body.acceptance_when !== undefined && !nonEmpty(body.acceptance_when)) return refuse('INVALID_ARG', 'acceptance_when 须为非空字符串');
    if (!myDomains.has(body.domain)) return refuse('DOMAIN_MISMATCH', '该域不在你的授权范围');
    // P3-1：落点 home 按工单归属域解析（已过 myDomains 闸）；未映射域回落缺省 home
    const env = s1aEnv(resolveS1aHome(body.domain, { s1aHome, s1aHomes }));
    let r;
    try {
      r = await taskWrite(() => getTaskWriter().createTask({
        tenantId, owner: orgId, idempotencyKey: body.idempotency_key, domain: body.domain,
        triggerId: body.trigger_id, payloadDigest: body.payload_digest, acceptanceWhen: body.acceptance_when || 'manual', actor, env,
      }));
    } catch (e) {
      if (isBusyErr(e)) return busy();
      const mapped = mapTaskError(e, '建单'); if (mapped) return refuse(mapped[0], mapped[1], mapped[2]);
      console.error(`task-http createTask 失败: ${String(e?.message || e).slice(0, 300)}`); return refuse('INTERNAL', '内部错误');
    }
    if (!nonEmpty(r?.id)) return refuse('INTERNAL', '内部错误');
    json(res, 200, { ok: true, id: r.id, inserted: r.inserted === true, tenant_id: tenantId, owner: orgId }); return true;
  }
  // ── /v1/task/:id/(transition|result)：规范 id → 归属校验（越权=404）→ 调 s1a task-writer（无重放；串行 + 忙→503）──
  const m = ROUTE_RE.exec(route); const taskId = normalizeTaskId(m[1]); if (!taskId) return refuse('INVALID_ARG', '任务 id 不合法');
  if (m[2] === 'transition') {
    const bad = badKeys(body, TRANSITION_KEYS) || badRequestId(); if (bad) return refuse('INVALID_ARG', bad);
    if (typeof body.to !== 'string' || !STATUS_SET.has(body.to)) return refuse('INVALID_ARG', `to 须为九态之一（${TASK_STATUSES.join('/')}）`);
    if (body.reason !== undefined && body.reason !== null && !nonEmpty(body.reason)) return refuse('INVALID_ARG', 'reason 须为非空字符串');
    if (typeof body.reason === 'string' && body.reason.length > MAX_REASON_CHARS) return refuse('INVALID_ARG', `reason 长度须 ≤${MAX_REASON_CHARS} 字符`);
    if (typeof body.reason === 'string' && /\u0000/.test(body.reason)) return refuse('INVALID_ARG', 'reason 含 NUL 字节（U+0000）');
    const loc = locateTask(taskId);
    if (loc.busy) return busy();
    if (loc.internal) return refuse('INTERNAL', '内部错误');
    if (!loc.row) return refuse('NOT_FOUND', 'task 不存在');
    const env = loc.env;
    let r;
    try {
      r = await taskWrite(() => getTaskWriter().transition(taskId, body.to, { env, actor, reason: body.reason ?? undefined }));
    } catch (e) {
      if (isBusyErr(e)) return busy();
      const mapped = mapTaskError(e, '迁移'); if (mapped) return refuse(mapped[0], mapped[1], mapped[2]);
      console.error(`task-http transition 失败: ${String(e?.message || e).slice(0, 300)}`); return refuse('INTERNAL', '内部错误');
    }
    json(res, 200, { ok: true, id: r.id, from: r.from, to: r.to, ts: r.ts }); return true;
  }
  const bad = badKeys(body, RESULT_KEYS) || badRequestId(); if (bad) return refuse('INVALID_ARG', bad);
  const result = body.result; const isObj = result !== null && typeof result === 'object' && !Array.isArray(result);
  if (!isObj && !(typeof result === 'string' && result.trim() !== '')) return refuse('INVALID_ARG', 'result 须为 JSON 对象或非空字符串');
  const loc = locateTask(taskId);
  if (loc.busy) return busy();
  if (loc.internal) return refuse('INTERNAL', '内部错误');
  if (!loc.row) return refuse('NOT_FOUND', 'task 不存在');
  const env = loc.env;
  // setResult 为覆写语义（s1a result 非状态列）：已终态任务亦允许覆写（桥 history 重跑依赖同态覆写），限制见回执声明
  let written;
  try {
    written = await taskWrite(() => getTaskWriter().setResult(taskId, result, { env }));
  } catch (e) {
    if (isBusyErr(e)) return busy();
    const mapped = mapTaskError(e, '写结果'); if (mapped) return refuse(mapped[0], mapped[1], mapped[2]);
    console.error(`task-http setResult 失败: ${String(e?.message || e).slice(0, 300)}`); return refuse('INTERNAL', '内部错误');
  }
  json(res, 200, { ok: true, id: taskId, result_bytes: typeof written === 'string' ? Buffer.byteLength(written) : 0 }); return true;
}
