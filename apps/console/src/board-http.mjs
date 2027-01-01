/**
 * apps/console/src/board-http.mjs · RP28-P2 协同板三表 HTTP 口（announce / notes / tasks + 原子认领）
 * 口径（执行书 §2 P2 / §6.3 / §6.5）：
 *   · 只挂载 8 条闭集路由：GET/POST /v1/board/announce · GET/POST /v1/board/notes ·
 *     GET/POST /v1/board/tasks · POST /v1/board/tasks/:id/claim · POST /v1/board/tasks/:id/done；
 *     此表之外的 /v1/board/* 不放行（未命中返回 false，交 server.mjs 既有 404）；
 *   · 总开关 STATION_COLLAB_ENABLED ≠ '1' 一律 403 PERMISSION_DENIED（在 scope 核之前，与 collab-http 同序）；
 *   · 归属只从 token claims 取：org_id=claims.org_id，actor=`org:<org_id>`；域集合=token 的 role_grant 域 myDomains；
 *     请求体出现自报归属键（actor/owner/org_id/tenant_id/tenantId/owner_org_id/from_kind/from_ref）或任何未知键 → 400 INVALID_ARG；
 *   · 认领单事务 BEGIN IMMEDIATE + 条件 UPDATE（CAS）：并发抢领恰 1 个成功；SQLITE_BUSY/锁冲突 → 503 STATE_CONFLICT retryable:true；
 *   · 越权=不存在（域不符 / 非认领者同回 404 NOT_FOUND）；错误码只用既有闭集（INVALID_ARG/PERMISSION_DENIED/DOMAIN_MISMATCH/NOT_FOUND/STATE_CONFLICT/INTERNAL，不新增键）。
 */
import crypto from 'node:crypto';
import { collabEnabled } from '../../bridge/src/collab-schema.mjs';

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
// 口径对齐 task 口 / server.mjs 审批闸：只拒 U+0000 NUL 字节（其余控制字符不拒收），固定文案不回显内容
const hasNul = (v) => typeof v === 'string' && /\u0000/.test(v);
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const TITLE_MAX = 120;
const BODY_MAX = 4000;
const LEASE_MS = 300000; // 认领租约 5 分钟（常量，无请求参数）
const LIST_LIMIT = 50;
const BUSY_RE = /SQLITE_BUSY|database is locked|database table is locked|SQLITE_LOCKED/i;
const isBusyErr = (e) => BUSY_RE.test(String(e?.message || '')) || BUSY_RE.test(String(e?.code || ''));

// 归属字段只由服务端按 token claims 解析：请求体出现这些键（或任何未知键）一律 400，不静默忽略
const SELF_CLAIM_KEYS = ['actor', 'owner', 'org_id', 'tenant_id', 'tenantId', 'owner_org_id', 'from_kind', 'from_ref'];
const ANNOUNCE_KEYS = new Set(['domain', 'title', 'body']);
const NOTES_KEYS = new Set(['domain', 'body']);
const TASK_KEYS = new Set(['domain', 'title', 'body']);

const READ_ROUTES = new Set([
  'GET /v1/board/announce',
  'GET /v1/board/notes',
  'GET /v1/board/tasks',
]);
const WRITE_ROUTES = new Set([
  'POST /v1/board/announce',
  'POST /v1/board/notes',
  'POST /v1/board/tasks',
]);
const CLAIM_RE = /^\/v1\/board\/tasks\/([^/]+)\/claim$/;
const DONE_RE = /^\/v1\/board\/tasks\/([^/]+)\/done$/;

/** 路由 → 所需 t3 scope 白名单（闭集；不在表内的 /v1/board/* 杂路由不放行）；未命中返回 null */
function requiredScope(method, route) {
  const key = `${method} ${route}`;
  if (READ_ROUTES.has(key)) return 'board:read';
  if (WRITE_ROUTES.has(key)) return 'board:write';
  if (CLAIM_RE.test(route) || DONE_RE.test(route)) return 'board:write';
  return null;
}

/** 任务 id 规范化：decodeURIComponent 后过字符集闸（`abc%30` 与 `abc0` 归一同 id；非法返回 null → 400） */
function normalizeId(raw) {
  let id;
  try { id = decodeURIComponent(raw); } catch { return null; }
  return TASK_ID_RE.test(id) ? id : null;
}

/** 请求体字段闸：只收白名单键；自报归属字段与未知键一律 400；返回 null 即放行 */
function badKeys(body, allowed) {
  const extra = Object.keys(body).filter((k) => !allowed.has(k));
  if (!extra.length) return null;
  const selfClaimed = extra.filter((k) => SELF_CLAIM_KEYS.includes(k));
  return selfClaimed.length
    ? `请求体不得自报归属字段（${selfClaimed.join(', ')}）：owner / tenant / actor 由服务端按 token claims 解析`
    : `请求体含未知字段：${extra.join(', ')}`;
}

/** 域闸：非空字符串且 ∈ myDomains；返回 { code, message } 或 null */
function checkDomain(body, myDomains) {
  if (!nonEmpty(body.domain)) return { code: 'INVALID_ARG', message: 'domain 须为非空字符串' };
  if (!myDomains.has(body.domain)) return { code: 'DOMAIN_MISMATCH', message: '该域不在你的授权范围' };
  return null;
}

const announceShape = (r) => ({
  id: r.id, domain_id: r.domain_id, org_id: r.org_id, actor: r.actor, title: r.title, body: r.body, created_at: r.created_at,
});
const notesShape = (r) => ({
  id: r.id, domain_id: r.domain_id, org_id: r.org_id, actor: r.actor, body: r.body, created_at: r.created_at,
});
const taskShape = (r) => ({
  id: r.id, domain_id: r.domain_id, org_id: r.org_id, actor: r.actor, title: r.title, body: r.body, state: r.state,
  claimed_by: r.claimed_by, claimed_at: r.claimed_at, lease_until: r.lease_until, attempts: r.attempts,
  created_at: r.created_at, updated_at: r.updated_at,
});

/** 域过滤 WHERE：仅 myDomains 内；给了 domain 再精确等于 */
function domainWhere(myDomains, askedDomain) {
  const domains = askedDomain ? [askedDomain] : [...myDomains];
  return {
    sql: `WHERE domain_id IN (${domains.map(() => '?').join(',')})`,
    params: domains,
  };
}

/**
 * 协同板路由处理器。命中 8 条闭集路由返回 true（已写响应）；未命中返回 false。
 * @param {object} ctx
 * @param {import('node:http').IncomingMessage} ctx.req
 * @param {import('node:http').ServerResponse} ctx.res
 * @param {string} ctx.route
 * @param {object} ctx.who 鉴权主体（含 tokenKind）
 * @param {object} ctx.claims
 * @param {import('node:sqlite').DatabaseSync} ctx.db
 * @param {Set<string>} ctx.myDomains token 的 role_grant 域集合
 * @param {URL} ctx.url
 * @param {Function} ctx.readJson
 * @param {Function} ctx.json
 * @param {Function} ctx.fail
 * @param {Function} ctx.failJsonRead
 */
export async function handleBoardRoute({
  req, res, route, who, claims, db, myDomains, url, readJson, json, fail, failJsonRead,
}) {
  const required = requiredScope(req.method, route);
  if (!required) return false;

  const refuse = (code, message, extra) => { fail(res, code, message, extra); return true; };
  // 忙/锁冲突统一出口：503 + retryable:true；复用闭集码 STATE_CONFLICT（并发冲突语义），不回 500
  const busy = () => {
    json(res, 503, { ok: false, error: { code: 'STATE_CONFLICT', message: '板存储繁忙（并发写锁），请稍后重试', retryable: true } });
    return true;
  };

  // 总开关：代码默认关，仅 STATION_COLLAB_ENABLED=1 开放（先于 scope 核，与 collab-http 同序）
  if (!collabEnabled()) {
    fail(res, 'PERMISSION_DENIED', '协同接口未开启（STATION_COLLAB_ENABLED≠1）');
    return true;
  }
  // 双保险：t3 scope 白名单（server.mjs t3 分支已过一道，这里再核一次）
  if (who.tokenKind !== 't3') return refuse('PERMISSION_DENIED', '板接口只接受 t3');
  if (!Array.isArray(claims.scope) || !claims.scope.includes(required)) {
    fail(res, 'PERMISSION_DENIED', 'token 无此板接口的 scope 授权');
    return true;
  }

  const orgId = claims.org_id;
  const actor = `org:${orgId}`; // 归属口径：远程写 actor 一律取 token claims 的 org
  const isRead = req.method === 'GET';

  // ── GET /v1/board/announce · GET /v1/board/notes · GET /v1/board/tasks：域内只读列表 ──
  if (isRead && READ_ROUTES.has(`${req.method} ${route}`)) {
    // 空域短路：token 无任何授权域时不查库、不拼 `IN ()`，直接返空列表（写口仍按 DOMAIN_MISMATCH 拒，既有行为不变）
    if (myDomains.size === 0) {
      json(res, 200, { ok: true, items: [] });
      return true;
    }
    const asked = url.searchParams.get('domain');
    if (asked !== null && !myDomains.has(asked)) return refuse('DOMAIN_MISMATCH', '该域不在你的授权范围');
    const table = route === '/v1/board/announce' ? 'swarm_announce' : route === '/v1/board/notes' ? 'swarm_notes' : 'swarm_tasks';
    const { sql, params } = domainWhere(myDomains, asked);
    const rows = db
      .prepare(`SELECT * FROM ${table} ${sql} ORDER BY created_at DESC, id DESC LIMIT ${LIST_LIMIT}`)
      .all(...params);
    const shape = table === 'swarm_announce' ? announceShape : table === 'swarm_notes' ? notesShape : taskShape;
    json(res, 200, { ok: true, items: rows.map(shape) });
    return true;
  }

  // 其余写口先读请求体（64KB 上限；空体当 {}）
  let body;
  try {
    body = await readJson(req, 64 * 1024);
  } catch (e) {
    failJsonRead(res, e);
    return true;
  }

  // ── POST /v1/board/announce ──────────────────────────────────────
  if (route === '/v1/board/announce') {
    const bad = badKeys(body, ANNOUNCE_KEYS);
    if (bad) return refuse('INVALID_ARG', bad);
    const dom = checkDomain(body, myDomains);
    if (dom) return refuse(dom.code, dom.message);
    if (!nonEmpty(body.title)) return refuse('INVALID_ARG', 'title 须为非空字符串');
    if (hasNul(body.title)) return refuse('INVALID_ARG', 'title 含 NUL 字节（U+0000）');
    if ([...body.title].length > TITLE_MAX) return refuse('INVALID_ARG', `title 长度须 ≤${TITLE_MAX} 码点`);
    if (!nonEmpty(body.body)) return refuse('INVALID_ARG', 'body 须为非空字符串');
    if (hasNul(body.body)) return refuse('INVALID_ARG', 'body 含 NUL 字节（U+0000）');
    if ([...body.body].length > BODY_MAX) return refuse('INVALID_ARG', `body 长度须 ≤${BODY_MAX} 码点`);
    const now = new Date().toISOString();
    const id = `ann-${crypto.randomUUID()}`;
    try {
      db.prepare('INSERT INTO swarm_announce (id, domain_id, org_id, actor, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, body.domain, orgId, actor, body.title, body.body, now);
    } catch (e) {
      if (isBusyErr(e)) return busy();
      console.error(`board-http announce 写入失败: ${String(e?.message || e).slice(0, 300)}`);
      return refuse('INTERNAL', '内部错误');
    }
    const row = db.prepare('SELECT * FROM swarm_announce WHERE id = ?').get(id);
    json(res, 200, { ok: true, item: announceShape(row) });
    return true;
  }

  // ── POST /v1/board/notes ────────────────────────────────────────
  if (route === '/v1/board/notes') {
    const bad = badKeys(body, NOTES_KEYS);
    if (bad) return refuse('INVALID_ARG', bad);
    const dom = checkDomain(body, myDomains);
    if (dom) return refuse(dom.code, dom.message);
    if (!nonEmpty(body.body)) return refuse('INVALID_ARG', 'body 须为非空字符串');
    if (hasNul(body.body)) return refuse('INVALID_ARG', 'body 含 NUL 字节（U+0000）');
    if ([...body.body].length > BODY_MAX) return refuse('INVALID_ARG', `body 长度须 ≤${BODY_MAX} 码点`);
    const now = new Date().toISOString();
    const id = `note-${crypto.randomUUID()}`;
    try {
      db.prepare('INSERT INTO swarm_notes (id, domain_id, org_id, actor, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, body.domain, orgId, actor, body.body, now);
    } catch (e) {
      if (isBusyErr(e)) return busy();
      console.error(`board-http notes 写入失败: ${String(e?.message || e).slice(0, 300)}`);
      return refuse('INTERNAL', '内部错误');
    }
    const row = db.prepare('SELECT * FROM swarm_notes WHERE id = ?').get(id);
    json(res, 200, { ok: true, item: notesShape(row) });
    return true;
  }

  // ── POST /v1/board/tasks ───────────────────────────────────────
  if (route === '/v1/board/tasks') {
    const bad = badKeys(body, TASK_KEYS);
    if (bad) return refuse('INVALID_ARG', bad);
    const dom = checkDomain(body, myDomains);
    if (dom) return refuse(dom.code, dom.message);
    if (!nonEmpty(body.title)) return refuse('INVALID_ARG', 'title 须为非空字符串');
    if (hasNul(body.title)) return refuse('INVALID_ARG', 'title 含 NUL 字节（U+0000）');
    if ([...body.title].length > TITLE_MAX) return refuse('INVALID_ARG', `title 长度须 ≤${TITLE_MAX} 码点`);
    if (body.body !== undefined && body.body !== null) {
      if (typeof body.body !== 'string') return refuse('INVALID_ARG', 'body 须为字符串');
      if (hasNul(body.body)) return refuse('INVALID_ARG', 'body 含 NUL 字节（U+0000）');
      if ([...body.body].length > BODY_MAX) return refuse('INVALID_ARG', `body 长度须 ≤${BODY_MAX} 码点`);
    }
    const now = new Date().toISOString();
    const id = `task-${crypto.randomUUID()}`;
    const taskBody = typeof body.body === 'string' ? body.body : '';
    try {
      db.prepare(
        `INSERT INTO swarm_tasks (id, domain_id, org_id, actor, title, body, state, claimed_by, claimed_at, lease_until, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, 0, ?, ?)`,
      ).run(id, body.domain, orgId, actor, body.title, taskBody, now, now);
    } catch (e) {
      if (isBusyErr(e)) return busy();
      console.error(`board-http tasks 写入失败: ${String(e?.message || e).slice(0, 300)}`);
      return refuse('INTERNAL', '内部错误');
    }
    const row = db.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(id);
    json(res, 200, { ok: true, task: taskShape(row) });
    return true;
  }

  // ── POST /v1/board/tasks/:id/claim：单事务 BEGIN IMMEDIATE + 条件 UPDATE（CAS 原子认领） ──
  const claimMatch = CLAIM_RE.exec(route);
  if (claimMatch) {
    if (Object.keys(body).length) return refuse('INVALID_ARG', '认领请求体须为空对象');
    const taskId = normalizeId(claimMatch[1]);
    if (!taskId) return refuse('INVALID_ARG', '任务 id 不合法');
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(taskId);
      if (!row || !myDomains.has(row.domain_id)) {
        db.exec('ROLLBACK');
        return refuse('NOT_FOUND', '任务不存在');
      }
      if (row.state !== 'queued') {
        db.exec('ROLLBACK');
        return refuse('STATE_CONFLICT', '任务已被认领或状态已变', { retryable: false });
      }
      const now = new Date().toISOString();
      const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
      const info = db.prepare(
        `UPDATE swarm_tasks SET state='claimed', claimed_by=?, claimed_at=?, lease_until=?, attempts=attempts+1, updated_at=?
         WHERE id=? AND state='queued'`,
      ).run(actor, now, leaseUntil, now, taskId);
      if (info.changes !== 1) {
        db.exec('ROLLBACK');
        return refuse('STATE_CONFLICT', '任务已被认领或状态已变', { retryable: false });
      }
      db.exec('COMMIT');
      const fresh = db.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(taskId);
      json(res, 200, { ok: true, task: taskShape(fresh) });
      return true;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      if (isBusyErr(e)) return busy();
      console.error(`board-http claim 失败: ${String(e?.message || e).slice(0, 300)}`);
      return refuse('INTERNAL', '内部错误');
    }
  }

  // ── POST /v1/board/tasks/:id/done：认领者收口（未认领 / 已完成 / 他人认领 → 409/404） ──
  const doneMatch = DONE_RE.exec(route);
  if (doneMatch) {
    if (Object.keys(body).length) return refuse('INVALID_ARG', '完成请求体须为空对象');
    const taskId = normalizeId(doneMatch[1]);
    if (!taskId) return refuse('INVALID_ARG', '任务 id 不合法');
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(taskId);
      if (!row || !myDomains.has(row.domain_id)) {
        db.exec('ROLLBACK');
        return refuse('NOT_FOUND', '任务不存在');
      }
      if (row.state === 'queued') {
        db.exec('ROLLBACK');
        return refuse('STATE_CONFLICT', '未认领任务不可完成', { retryable: false });
      }
      if (row.state === 'done') {
        db.exec('ROLLBACK');
        return refuse('STATE_CONFLICT', '任务已完成', { retryable: false });
      }
      if (row.claimed_by !== actor) {
        db.exec('ROLLBACK');
        return refuse('NOT_FOUND', '任务不存在');
      }
      const now = new Date().toISOString();
      const info = db.prepare(
        `UPDATE swarm_tasks SET state='done', updated_at=? WHERE id=? AND state='claimed' AND claimed_by=?`,
      ).run(now, taskId, actor);
      if (info.changes !== 1) {
        db.exec('ROLLBACK');
        return refuse('STATE_CONFLICT', '任务已被认领或状态已变', { retryable: false });
      }
      db.exec('COMMIT');
      const fresh = db.prepare('SELECT * FROM swarm_tasks WHERE id = ?').get(taskId);
      json(res, 200, { ok: true, task: taskShape(fresh) });
      return true;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      if (isBusyErr(e)) return busy();
      console.error(`board-http done 失败: ${String(e?.message || e).slice(0, 300)}`);
      return refuse('INTERNAL', '内部错误');
    }
  }

  return false;
}
