/**
 * apps/console/src/edge-http.mjs · RP27-P3 边界写口（POST /v1/subtask、POST /v1/seal/event、POST /v1/approval/:id/notify）
 * 口径（第 2 轮按 S3 裁定返修）：
 *   · 只收 t3（t1/t2 一律 403）；scope 由 server.mjs t3RequiredScope 映射：subtask=collab:write、seal/event=seal:write、approval notify=handoff:write、hold 读=task:read；
 *   · 归属只从 token claims 取（org=claims.org_id、域集合=token 的 role_grant 域 myDomains）；请求体自报归属字段或未知键一律 400；
 *   · POST /v1/subtask（I-1/I-3）：先判协同总开关 STATION_COLLAB_ENABLED（≠1 → 403，同 /v1/collab/*），缺表幂等 ensureCollabSchema（新库不 500）；
 *     复用 bridge/collab-subtask.mjs spawnSubtask（不复制实现、不改 station/*）；必须带 parent_collab_id（存在、同域、调用方=父单 creator_org_id，否则 404/403），
 *     父单已终态 409；depth 0（不收 parent_subtask_id）；根对象须存在且属 body.domain_id（跨域与不存在同 404）；受托 agent 经 resolveTargetAgent 在册校验；
 *     budget ≤ 50 / ttl ≤ 1800000 / spec ≤ 8KB 服务端硬闸；spawn + collab_event（actor_org_id=claims.org_id）同事务落库 → 子单可经 /v1/collab/decide accept_sub/reject_sub；
 *   · POST /v1/seal/event（S-1）：服务端代写封链（复用 station/seal-event.mjs recordSealEvent → execFile SOFAGENT_SEAL_BIN record），
 *     复现封链契约 {surface:'delegate',action:'record',subject,verdict,detail:JSON字符串,taskId}；detail 必填，subject/verdict/detail 键闭集；
 *     detail 键闭集含可选 instance（实例归属标识：缺省省略；出现须字符串且 ≤64 字符、字符集见 bridge/src/instance-id.mjs 单源，非法 400 INVALID_ARG）；
 *     归属双重：① taskId 须命中 task_link 且域 ∈ myDomains；② task_link.task_id → s1a tasks.owner 须等于 claims.org_id（非 owner 与不存在同 404）；
 *     上线前须核存量 tasks.owner 为 org 形状（历史 bot:<id> 形状 owner 会落 404，C-11 见 handbook 注）；
 *   · POST /v1/approval/:id/notify（I-2）：镜像 /v1/card 发卡前置门——① 域（缺/跨域 403 DOMAIN_MISMATCH）② 调用方该域现役 signer/admin（viewer 403）
 *     ③ 待签是本人（否则 404）；已决 409 retryable:false；每 approval 60s 冷却（进程内 Map；RP-27 架构是单中心 Console——多个 DSH 执行节点连同一 Console，进程内冷却即全局共享；多 Console 副本不属本批，409 retryable:true；
 *     C-7 先占位 sendAt 再 await sendCard、失败回滚，并发同 approval 只发 1 张）；chat_id 省略 → 缺省发本人、显式 null/非 oc_ → 400（C-9 对齐 /v1/card）；
 *     收件人=本人 signer 的 feishu 映射或合法 oc_ 群（sendCard 内探群，p2p 403 CHAT_NOT_ALLOWED）；复用 sendCard；不签 t1、不调 /v1/card；
 *   · RP-30 P2 持久幂等：seal/event 与 approval notify 仅在请求显式给 `request_id` 时落 `edge_idem` 表按 (scope, request_id) 去重（重放回首次结果；失败删占位可重试；在飞占位未过期回 409 retryable:true）；无 `request_id` 不查表/不写表、不承诺幂等；错误码只用既有 ERR/ERROR-CODES 闭集（不新增键）；不打印 token 与请求体；seal 失败映射 500 INTERNAL。
 *   · RP27-P5 F-1 挂起单状态读口 GET /v1/hold/:id（只读、只收 t3、scope task:read——RP27-P6 G-1：只读任务/工单视图用 task:read，不再复用写向 handoff:write）；
 *     归属闸：挂起单域 ∈ myDomains，且调用方 org 是本单相关方（requester_org_id 或 s1a tasks.owner）；
 *     不存在/他域/非相关方同 404 ANCHOR_NOT_FOUND（不泄露存在性）；只回最小集 { hold_id, state }（不回 consume_token / 快照 / 卡号）；
 *     不写库不改态（状态推进仍只走飞书人审回调）。
 *   · RP27-P5 F-3：notify 冷却回滚 CAS——仅当占位仍是本次写入值才回滚（超 60s 被新请求重新占位时不误删/不覆盖新占位）。
 */
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'; import { DatabaseSync } from 'node:sqlite';
import { spawnSubtask } from '../../bridge/src/collab-subtask.mjs';
import { resolveTargetAgent } from '../../bridge/src/collab-actor.mjs';
import { ensureCollabSchema, collabEnabled } from '../../bridge/src/collab-schema.mjs';
import { recordSealEvent } from '../../channel-dsh/station/seal-event.mjs';
import { sendCard, resolveFeishuReceive } from '../../channel-feishu/src/card.mjs';
import { getApproval } from './queries.mjs';
import { INSTANCE_ID_RE as INSTANCE_RE } from '../../bridge/src/instance-id.mjs';
import { resolveS1aHome } from './s1a-homes.mjs';

/** 与 apps/channel-dsh/station/subtask-spawner.mjs SPLIT_LIMITS 同值（服务端硬闸；station 脚本不改） */
export const EDGE_SPLIT_LIMITS = Object.freeze({ maxBudget: 50, maxTtlMs: 1800000, maxSpecBytes: 8192 });
export const SEAL_SUBJECTS = Object.freeze(['handoff_dispatched', 'gate_decision', 'handoff_submitted']);
export const SEAL_VERDICTS = Object.freeze(['pass', 'fail', 'warn', 'blocked']);
/** 每 approval 通知冷却（I-2）：进程内 Map；RP-27 架构为单中心 Console（多 DSH 节点连同一 Console）→ 进程内即全局共享；多 Console 副本不属本批（handbook 已注明） */
export const NOTIFY_COOLDOWN_MS = 60_000;
const notifyCooldown = new Map();
const COLLAB_TERMINAL = ['closed', 'rejected_final', 'expired', 'cancelled'];
const SEAL_DETAIL_KEYS = Object.freeze(['ticket_id', 'task_id', 'to', 'suggestedCode', 'blockReason', 'approvalHash', 'instance']);
/** detail.instance 实例归属标识（正则单源见 ../../bridge/src/instance-id.mjs，R1-07）：可选，缺省省略 */
const SELF_CLAIM_KEYS = Object.freeze([
  'actor', 'owner', 'org_id', 'owner_org_id', 'tenant_id', 'tenantId', 'domain', 'domain_id', 'agent_id',
  'from_kind', 'from_ref', 'signer', 'signer_org_id', 'now', 'org', 'receive_id', 'receive_id_type', 'creator_org_id',
]);
const SUBTASK_KEYS = new Set(['parent_collab_id', 'root_object_ref', 'domain_id', 'assignee_agent_id', 'spec', 'budget_limit', 'ttl_ms', 'request_id']);
const SEAL_BODY_KEYS = new Set(['subject', 'verdict', 'detail', 'taskId', 'request_id']);
const NOTIFY_KEYS = new Set(['chat_id', 'request_id']);

/** RP-30 P2 中心侧持久幂等：scope 闭集；键 (scope, request_id)；无 request_id 不查表不写表 */
const IDEM_SCOPE_SEAL = 'seal_event';
const IDEM_SCOPE_NOTIFY = 'approval_notify';
/** 在飞占位有效期：result_json 为空且距今 <120s 视为在飞；≥120s 视为过期占位，回收后按首调执行一次 */
const IDEM_IN_FLIGHT_TTL_MS = 120_000;
/** 未来时刻容忍偏移：created_at 超前当前时刻超过 60s 视为异常占位（坏时间戳/时钟回拨），回收后按首调执行一次，不得把坑占死 */
const IDEM_FUTURE_TOLERANCE_MS = 60_000;

/** 幂等指纹用 canonical JSON：键名递归排序后再序列化，消除 detail 键序不同导致的假冲突（值不同仍判不等） */
function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, k) => { acc[k] = canonicalJson(value[k]); return acc; }, {});
  }
  return value;
}

/** 缺表幂等建表（与 ensureCollabSchema 同风格；新库/未迁移库不 500） */
function ensureEdgeIdem(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS edge_idem (
    scope TEXT NOT NULL,
    request_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result_json TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (scope, request_id)
  )`);
}

/**
 * 幂等占位获取：返回 { mode, row }
 *  · first    本请求新占位（已插入），交首调路径执行副作用并回写 result_json
 *  · saved    占位已带 result_json → 重放，回首次结果
 *  · conflict 同 request_id 指纹不一致 → 409 retryable:false
 *  · inflight 占位在飞（未过期）→ 409 retryable:true
 *  · expired 占位过期（≥TTL）→ 已删除并重插占位，按首调路径执行一次
 */
function idemAcquire(db, scope, requestId, fingerprint) {
  ensureEdgeIdem(db);
  const inserted = db
    .prepare('INSERT OR IGNORE INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run(scope, requestId, fingerprint, new Date().toISOString()).changes === 1;
  if (inserted) return { mode: 'first', row: null };
  const row = db.prepare('SELECT fingerprint, result_json, created_at FROM edge_idem WHERE scope = ? AND request_id = ?').get(scope, requestId);
  if (!row) return { mode: 'first', row: null };
  if (row.fingerprint !== fingerprint) return { mode: 'conflict', row };
  if (row.result_json) return { mode: 'saved', row };
  const createdAt = Date.parse(row.created_at);
  // 时间戳不可解析视同过期占位；可解析但 age 为负（未来时刻）超容忍偏移 → 异常占位，同样回收重插
  const age = Number.isFinite(createdAt) ? Date.now() - createdAt : IDEM_IN_FLIGHT_TTL_MS;
  if (age < -IDEM_FUTURE_TOLERANCE_MS) {
    db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run(scope, requestId);
    db.prepare('INSERT OR IGNORE INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
      .run(scope, requestId, fingerprint, new Date().toISOString());
    return { mode: 'first', row };
  }
  if (age < IDEM_IN_FLIGHT_TTL_MS) return { mode: 'inflight', row };
  db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run(scope, requestId);
  db.prepare('INSERT OR IGNORE INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run(scope, requestId, fingerprint, new Date().toISOString());
  return { mode: 'first', row };
}

/** 首调失败（异常或既有 !ok 分支）：删除占位，失败不占幂等坑、可重试 */
function idemReleaseFail(db, scope, requestId) {
  db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run(scope, requestId);
}

/** 首调成功：回写首次结果（重放直接回此 result_json） */
function idemCommit(db, scope, requestId, resultBody) {
  db.prepare('UPDATE edge_idem SET result_json = ? WHERE scope = ? AND request_id = ?').run(JSON.stringify(resultBody), scope, requestId);
}
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CHAT_RE = /^oc_[A-Za-z0-9_-]{1,125}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

/** 审批卡通知路由正本（server.mjs t3 scope 映射与本模块分派同用） */
export function isApprovalNotifyRoute(route) {
  return /^\/v1\/approval\/[^/]+\/notify$/.test(route);
}

/** F-1 挂起单状态读口路由正本（server.mjs t3 scope 映射与本模块分派同用）：GET /v1/hold/:id */
export function isHoldReadRoute(route) {
  return /^\/v1\/hold\/[^/]+$/.test(route);
}

/** 请求体字段闸：只收白名单键；自报归属字段与未知键一律 400（不静默忽略） */
function badKeys(body, allowed) {
  const extra = Object.keys(body).filter((k) => !allowed.has(k));
  if (!extra.length) return null;
  const claimed = extra.filter((k) => SELF_CLAIM_KEYS.includes(k));
  return claimed.length
    ? `请求体不得自报归属字段（${claimed.join(', ')}）：归属由服务端按 token claims 与对象域解析`
    : `请求体含未知字段：${extra.join(', ')}`;
}

/** RP27-P6 G-5：s1a.db 只读连接按 (文件, dev:ino) 复用（此前每请求新开一次）；文件被替换/异常即关旧重开，语义不变 */
let _ownerConn = null; // { file, key, db }
function closeTaskOwnerConn() {
  if (!_ownerConn) return;
  try { _ownerConn.db.close(); } catch { /* 已关闭 */ }
  _ownerConn = null;
}
function taskOwnerConn(file) {
  const st = fs.statSync(file); const key = `${st.dev}:${st.ino}`;
  if (_ownerConn && _ownerConn.file === file && _ownerConn.key === key) return _ownerConn.db;
  closeTaskOwnerConn();
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 3000'); } catch (e) { try { db.close(); } catch { /* 已关闭 */ } throw e; }
  _ownerConn = { file, key, db };
  return db;
}
/** 只读查 s1a tasks.owner（busy_timeout=3000；缺库/缺表 → row:null；异常 → ok:false 交调用方 500） */
function readTaskOwner(s1aHome, taskId) {
  const file = path.join(s1aHome, 's1a.db');
  if (!fs.existsSync(file)) { if (_ownerConn && _ownerConn.file === file) closeTaskOwnerConn(); return { ok: true, row: null }; }
  try {
    return { ok: true, row: taskOwnerConn(file).prepare('SELECT owner FROM tasks WHERE id = ?').get(taskId) ?? null };
  } catch (e) {
    const msg = String(e?.message || '');
    if (/no such table:\s*tasks/i.test(msg)) return { ok: true, row: null };
    closeTaskOwnerConn();
    console.error(`edge-http readTaskOwner 失败: ${msg.slice(0, 200)}`);
    return { ok: false };
  }
}

/**
 * 边界写口统一入口（server.mjs 在鉴权 / t3 scope 闸之后调用）。命中返回 true（已写回响应），否则 false。
 * ctx: { req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, db, ontology, s1aHome, s1aHomes }
 */
export async function handleEdgeRoute(ctx) {
  const { req, res, route, who, claims, myDomains, readJson, json, fail, failJsonRead, db, ontology } = ctx;
  const isSub = req.method === 'POST' && route === '/v1/subtask';
  const isSeal = req.method === 'POST' && route === '/v1/seal/event';
  const isNotify = req.method === 'POST' && isApprovalNotifyRoute(route);
  const isHoldRead = req.method === 'GET' && isHoldReadRoute(route);
  if (!isSub && !isSeal && !isNotify && !isHoldRead) return false;
  const refuse = (code, message, extra) => { fail(res, code, message, extra); return true; };
  if (who.tokenKind !== 't3') return refuse('PERMISSION_DENIED', '边界写口只接受 t3 scoped token（scope collab:write / seal:write / handoff:write / task:read）');
  const orgId = claims.org_id;
  // ── F-1 GET /v1/hold/:id：只读挂起单状态（scope task:read；不含请求体，不写库不改态）──
  if (isHoldRead) {
    let hid;
    try { hid = decodeURIComponent(route.slice('/v1/hold/'.length)); } catch { return refuse('INVALID_ARG', 'hold_id 的百分号编码不合法'); }
    if (!ID_RE.test(hid)) return refuse('INVALID_ARG', 'hold_id 不合法');
    let row = null;
    try {
      row = db.prepare('SELECT hold_id, state, domain_id, requester_org_id, task_id FROM collab_gate_hold WHERE hold_id = ?').get(hid) ?? null;
    } catch (e) {
      const msg = String(e?.message || '');
      if (!/no such table:\s*collab_gate_hold/i.test(msg)) { console.error(`edge-http hold 读失败: ${msg.slice(0, 200)}`); return refuse('INTERNAL', '内部错误'); }
    }
    // 归属闸（缺任一即与不存在同 404 ANCHOR_NOT_FOUND，不凭 403/404 枚举）：
    //   ① 挂起单域 ∈ myDomains（与 GET /v1/approval/:id、GET /v1/object/:ref 同域口径）；
    //   ② 调用方 org 须为本单相关方：requester_org_id = claims.org_id（挂起创建方），或 s1a tasks.owner = claims.org_id
    //      （挂起由 bot 面 handoff 创建时 requester=bot owner org，读回用的是本任务归属 org 的令牌——真实部署即此形）。
    if (!row || !myDomains.has(row.domain_id)) return refuse('ANCHOR_NOT_FOUND', '人审单不存在');
    if (row.requester_org_id !== orgId) {
      const s1aHome = resolveS1aHome(row.domain_id, ctx);
      const own = readTaskOwner(s1aHome, row.task_id);
      if (!own.ok) return refuse('INTERNAL', '内部错误');
      if (!own.row || own.row.owner !== orgId) return refuse('ANCHOR_NOT_FOUND', '人审单不存在');
    }
    // 只回最小集：状态推进只由飞书人审回调（decideGateHold）落库，本口不返回 consume_token / 快照 / 卡号
    json(res, 200, { ok: true, hold: { hold_id: row.hold_id, state: row.state } });
    return true;
  }
  let body;
  try { body = await readJson(req); } catch (e) { failJsonRead(res, e); return true; }
  // request_id 可选：给了须非空字符串，否则 400；显式给定时按持久幂等处理（edge_idem 表），省略则不查表/不写表、不承诺幂等
  const badReqId = () => (body.request_id !== undefined && !nonEmpty(body.request_id) ? 'request_id 须为非空字符串（可选；显式给定时按持久幂等处理）' : null);

  // ── POST /v1/subtask：派生子单（scope collab:write；总开关 + 父协同单归属 + 硬闸）──
  if (isSub) {
    // I-1：与 /v1/collab/* 同总开关（缺省关）；缺表幂等建表（新库不 500）
    if (!collabEnabled()) return refuse('PERMISSION_DENIED', '协同接口未开启（STATION_COLLAB_ENABLED≠1）');
    const bad = badKeys(body, SUBTASK_KEYS) || badReqId(); if (bad) return refuse('INVALID_ARG', bad);
    if (!nonEmpty(body.parent_collab_id)) return refuse('INVALID_ARG', 'parent_collab_id 必填（子单须挂父协同单方可验收）');
    if (body.parent_subtask_id !== undefined && body.parent_subtask_id !== null) return refuse('INVALID_ARG', '本轮只支持 depth 0 子单（不接受 parent_subtask_id）');
    for (const k of ['root_object_ref', 'domain_id', 'assignee_agent_id']) if (!nonEmpty(body[k])) return refuse('INVALID_ARG', `${k} 须为非空字符串`);
    if (!myDomains.has(body.domain_id)) return refuse('DOMAIN_MISMATCH', '该域不在你的授权范围');
    if (!Number.isSafeInteger(body.budget_limit) || body.budget_limit < 0 || body.budget_limit > EDGE_SPLIT_LIMITS.maxBudget) return refuse('INVALID_ARG', `budget_limit 须为 0..${EDGE_SPLIT_LIMITS.maxBudget} 的安全整数`);
    if (!Number.isSafeInteger(body.ttl_ms) || body.ttl_ms < 0 || body.ttl_ms > EDGE_SPLIT_LIMITS.maxTtlMs) return refuse('INVALID_ARG', `ttl_ms 须为 0..${EDGE_SPLIT_LIMITS.maxTtlMs} 的安全整数`);
    const spec = body.spec === undefined ? {} : body.spec;
    if (!isPlainObj(spec)) return refuse('INVALID_ARG', 'spec 须为 JSON 对象');
    if (Buffer.byteLength(JSON.stringify(spec), 'utf8') > EDGE_SPLIT_LIMITS.maxSpecBytes) return refuse('INVALID_ARG', 'spec 过大');
    if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='subtask_order'").get()) ensureCollabSchema(db);
    // I-3：父协同单须存在、同域（他域/不存在同 404，不泄露），且调用方 org = 父单 creator_org_id（预算归属方；单内有人「有权」派生）
    const parent = db.prepare('SELECT collab_id, domain_id, creator_org_id, state FROM collab_order WHERE collab_id = ?').get(body.parent_collab_id);
    if (!parent || parent.domain_id !== body.domain_id) return refuse('ANCHOR_NOT_FOUND', '父协同单不存在');
    if (parent.creator_org_id !== orgId) return refuse('PERMISSION_DENIED', '仅父协同单创建方组织可派生子单');
    if (COLLAB_TERMINAL.includes(parent.state)) {
      json(res, 409, { ok: false, error: { code: 'STATE_CONFLICT', message: '父协同单已终态，不可再派生子单', retryable: false } });
      return true;
    }
    // 根对象须存在且属于 body.domain_id（他域与不存在同 404，不泄露存在性）
    const obj = db.prepare('SELECT domain_id FROM object_state WHERE object_ref = ?').get(body.root_object_ref);
    if (!obj || obj.domain_id !== body.domain_id) return refuse('ANCHOR_NOT_FOUND', '根对象不存在');
    const target = resolveTargetAgent(db, { to_agent: body.assignee_agent_id, domain_id: body.domain_id });
    if (!target.ok) return refuse(target.code === 'INVALID_ARG' ? 'INVALID_ARG' : 'DOWNSTREAM_NOT_FOUND', target.message || '目标 Agent 不在册或域不匹配');
    // spawn 与 collab_event（actor_org_id=claims.org_id，创建方归属落库；不落 spec 正文）同事务，避免半写
    let r;
    db.exec('BEGIN IMMEDIATE');
    try {
      r = spawnSubtask(db, {
        parent_collab_id: body.parent_collab_id, parent_subtask_id: null,
        root_object_ref: body.root_object_ref, domain_id: body.domain_id,
        assignee_agent_id: body.assignee_agent_id, spec, budget_limit: body.budget_limit, ttl_ms: body.ttl_ms,
      }, { owner_org_id: orgId, agent_id: null, now: Date.now() });
      if (r.ok) {
        db.prepare(
          `INSERT INTO collab_event (event_id, ref_kind, ref_id, actor_agent_id, actor_org_id, delegation_id, action, sign_mode, on_behalf_of_org_id, detail_json, ts)
           VALUES (?, 'subtask', ?, NULL, ?, NULL, 'spawn', 'auto_rule', NULL, ?, ?)`
        ).run(crypto.randomUUID(), r.subtask_id, orgId, JSON.stringify({ parent_collab_id: body.parent_collab_id, root_object_ref: body.root_object_ref, assignee_agent_id: body.assignee_agent_id, budget_limit: body.budget_limit }), new Date().toISOString());
      }
      db.exec(r.ok ? 'COMMIT' : 'ROLLBACK');
    } catch (e) { try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ } throw e; }
    if (!r.ok) return refuse(r.code || 'INVALID_ARG', r.reason || '子单派生失败');
    json(res, 200, { ok: true, subtask_id: r.subtask_id, state: r.state, depth: r.depth, version: r.version, parent_collab_id: body.parent_collab_id });
    return true;
  }

  // ── POST /v1/seal/event：服务端代写封链（scope seal:write；契约固定 surface/action，subject/verdict/detail 闭集，归属=域内会话锚 + 任务 owner org）──
  if (isSeal) {
    const bad = badKeys(body, SEAL_BODY_KEYS) || badReqId(); if (bad) return refuse('INVALID_ARG', bad);
    if (typeof body.subject !== 'string' || !SEAL_SUBJECTS.includes(body.subject)) return refuse('INVALID_ARG', `subject 须为闭集之一（${SEAL_SUBJECTS.join(' / ')}）`);
    const verdict = body.verdict === undefined ? 'pass' : body.verdict;
    if (typeof verdict !== 'string' || !SEAL_VERDICTS.includes(verdict)) return refuse('INVALID_ARG', `verdict 须为闭集之一（${SEAL_VERDICTS.join(' / ')}）`);
    if (typeof body.taskId !== 'string' || !ID_RE.test(body.taskId)) return refuse('INVALID_ARG', 'taskId 须为会话锚（dsh_session_id）');
    // S-1：detail 必填（不得省略绕过 detail↔会话锚互证）
    if (body.detail === undefined) return refuse('INVALID_ARG', 'detail 必填（封链契约键之一：只放 id / hash / 码）');
    const detail = body.detail;
    if (!isPlainObj(detail)) return refuse('INVALID_ARG', 'detail 须为 JSON 对象');
    const extraKeys = Object.keys(detail).filter((k) => !SEAL_DETAIL_KEYS.includes(k));
    if (extraKeys.length) return refuse('INVALID_ARG', `detail 只收 id / hash / 码 / 实例标识（${SEAL_DETAIL_KEYS.join(' / ')}），拒绝键：${extraKeys.join(', ')}`);
    for (const [k, v] of Object.entries(detail)) {
      if (k === 'instance') {
        if (typeof v !== 'string' || !INSTANCE_RE.test(v)) return refuse('INVALID_ARG', 'detail.instance 须为 ≤64 字符的实例标识（A-Za-z0-9 / . _ -）');
        continue;
      }
      if (typeof v !== 'string' || v.length > 200 || CTRL_RE.test(v)) return refuse('INVALID_ARG', `detail.${k} 须为 ≤200 字符的字符串（不含控制字符）`);
    }
    if (Buffer.byteLength(JSON.stringify(detail), 'utf8') > 1024) return refuse('INVALID_ARG', 'detail 过大');
    // 会话锚归属：task_link 行须在调用方域集合内（跨域与不存在同 404）；detail 与锚互证防张冠李戴
    const link = db.prepare('SELECT domain_id, task_id FROM task_link WHERE dsh_session_id = ?').get(body.taskId);
    if (!link || !myDomains.has(link.domain_id)) return refuse('ANCHOR_NOT_FOUND', '会话锚不存在');
    if (body.taskId !== `worker-${detail.ticket_id ?? ''}`) return refuse('INVALID_ARG', 'detail.ticket_id 缺失或与 taskId 不符');
    if (detail.task_id !== link.task_id) return refuse('INVALID_ARG', 'detail.task_id 缺失或与会话锚不符');
    // S-1：归属收窄到任务 owner org（task_link.task_id → s1a tasks.owner）；非 owner 与不存在同 404（不泄露）
    const s1aHome = resolveS1aHome(link.domain_id, ctx);
    const own = readTaskOwner(s1aHome, link.task_id);
    if (!own.ok) return refuse('INTERNAL', '内部错误');
    if (!own.row || own.row.owner !== orgId) return refuse('ANCHOR_NOT_FOUND', '会话锚不存在');
    // RP-30 P2 持久幂等（仅显式 request_id）：既有全部校验之后、副作用之前；指纹 = subject|verdict|taskId|detail
    const sealReqId = nonEmpty(body.request_id) ? body.request_id : null;
    let sealResult = null; let sealReplayed = false;
    if (sealReqId) {
      const fp = crypto.createHash('sha256').update(`${body.subject}|${verdict}|${body.taskId}|${JSON.stringify(canonicalJson(detail))}`).digest('hex');
      const acq = idemAcquire(db, IDEM_SCOPE_SEAL, sealReqId, fp);
      if (acq.mode === 'conflict') return refuse('STATE_CONFLICT', 'request_id 复用：同一封链请求键对应不同内容（指纹不一致）', { retryable: false });
      if (acq.mode === 'inflight') return refuse('STATE_CONFLICT', '同请求封链进行中（幂等占位未过期），稍后重试', { retryable: true });
      if (acq.mode === 'saved') { sealResult = JSON.parse(acq.row.result_json); sealReplayed = true; }
    }
    if (!sealResult) {
      let sealed;
      try {
        sealed = await recordSealEvent({ subject: body.subject, verdict, taskId: body.taskId, detail });
      } catch (e) {
        if (sealReqId) idemReleaseFail(db, IDEM_SCOPE_SEAL, sealReqId);
        throw e;
      }
      if (!sealed.ok) {
        if (sealReqId) idemReleaseFail(db, IDEM_SCOPE_SEAL, sealReqId);
        console.error(`edge-http seal 写入失败: ${sealed.code}`);
        return refuse('INTERNAL', sealed.code === 'SEAL_UNAVAILABLE' ? 'seal 链不可用（服务端未配置）' : 'seal 链写入失败');
      }
      sealResult = { ok: true, seq: sealed.seq };
      if (sealReqId) idemCommit(db, IDEM_SCOPE_SEAL, sealReqId, sealResult);
    }
    json(res, 200, sealReplayed ? { ...sealResult, replayed: true } : sealResult);
    return true;
  }

  // ── POST /v1/approval/:id/notify：服务端代发审批卡（scope handoff:write；镜像 /v1/card 前置门 + 60s 冷却）──
  const bad = badKeys(body, NOTIFY_KEYS) || badReqId(); if (bad) return refuse('INVALID_ARG', bad);
  let id;
  try { id = decodeURIComponent(route.slice('/v1/approval/'.length, -'/notify'.length)); } catch { return refuse('INVALID_ARG', 'approval_id 的百分号编码不合法'); }
  if (!ID_RE.test(id)) return refuse('INVALID_ARG', 'approval_id 不合法');
  const hasChat = body.chat_id !== undefined; // C-9 对齐 /v1/card：显式 null（非字符串）→ 400；省略 → 缺省发本人 receiver
  if (hasChat && (typeof body.chat_id !== 'string' || !CHAT_RE.test(body.chat_id))) return refuse('INVALID_ARG', 'chat_id 须为 oc_ 开头的群聊 chat_id（≤128 字符）');
  // I-2 ① 域闸（同 /v1/card）：不存在或跨域同回 403 DOMAIN_MISMATCH，不凭 403/404 枚举
  const ap = getApproval(db, id);
  if (!ap || !myDomains.has(ap.domain_id)) return refuse('DOMAIN_MISMATCH', '签字请求不在本域');
  // I-2 ② 角色闸（同 /v1/card）：调用方须该域现役 signer/admin（viewer 一律 403，先于「是不是本人」）
  const grant = db.prepare("SELECT role FROM role_grant WHERE org_id = ? AND domain_id = ? AND role IN ('signer','admin') AND revoked_at IS NULL").get(orgId, ap.domain_id);
  if (!grant) { console.error(`无签核授权: ${orgId} / ${ap.domain_id}`); return refuse('PERMISSION_DENIED', '该域无签核授权'); }
  // I-2 ③ 待签是本人（同 /v1/card）：他人待签 404
  if (ap.signer_org_id !== orgId) { console.error(`签字请求不存在: ${id}`); return refuse('ANCHOR_NOT_FOUND', '签字请求不存在'); }
  if (ap.outcome !== null) {
    console.error(`审批已终结: ${id} outcome=${ap.outcome}`);
    json(res, 409, { ok: false, error: { code: 'STATE_CONFLICT', message: '审批已终结，不再发审批卡', retryable: false } });
    return true;
  }
  // I-2 ④ 每 approval 60s 冷却（进程内 Map；单中心 Console 架构下多 DSH 节点共用同一 Console 进程即共享；多 Console 副本不属本批，handbook 已注明）；失败不占冷却
  // C-7 原子化：先占位（记 sendAt）再 await sendCard，失败回滚占位；并发同 approval 只有 1 个越过占位、只发 1 张
  // RP-30 P2 持久幂等（仅显式 request_id）：幂等判定在冷却之前——重放越过冷却回同一 message_id；无 request_id 行为逐字不变（冷却 409 照旧）
  const notifyReqId = nonEmpty(body.request_id) ? body.request_id : null;
  let notifyResult = null; let notifyReplayed = false; let recv = null;
  if (notifyReqId) {
    recv = hasChat ? { receive_id: body.chat_id, receive_id_type: 'chat_id' } : resolveFeishuReceive(db, ap.signer_org_id, ap.domain_id);
    if (!recv) { console.error(`identity 无 feishu 映射: ${orgId}`); return refuse('ANCHOR_NOT_FOUND', 'identity 无 feishu 映射'); }
    const fp = crypto.createHash('sha256').update(`${id}|${recv.receive_id_type}:${recv.receive_id}|${orgId}`).digest('hex');
    const acq = idemAcquire(db, IDEM_SCOPE_NOTIFY, notifyReqId, fp);
    if (acq.mode === 'conflict') return refuse('STATE_CONFLICT', 'request_id 复用：同一通知请求键对应不同接收人/审批单（指纹不一致）', { retryable: false });
    if (acq.mode === 'inflight') return refuse('STATE_CONFLICT', '同请求通知进行中（幂等占位未过期），稍后重试', { retryable: true });
    if (acq.mode === 'saved') { notifyResult = JSON.parse(acq.row.result_json); notifyReplayed = true; }
  }
  const nowMs = Date.now(); const prevCool = notifyCooldown.get(id);
  if (!notifyReplayed && prevCool !== undefined && nowMs - prevCool < NOTIFY_COOLDOWN_MS) {
    json(res, 409, { ok: false, error: { code: 'STATE_CONFLICT', message: `审批卡通知冷却中（同一 approval ${NOTIFY_COOLDOWN_MS / 1000}s 至多一次）`, retryable: true } });
    return true;
  }
  if (!recv) recv = hasChat ? { receive_id: body.chat_id, receive_id_type: 'chat_id' } : resolveFeishuReceive(db, ap.signer_org_id, ap.domain_id);
  if (!recv) { console.error(`identity 无 feishu 映射: ${orgId}`); return refuse('ANCHOR_NOT_FOUND', 'identity 无 feishu 映射'); }
  let sent = null;
  if (!notifyResult) {
    notifyCooldown.set(id, nowMs);
    // F-3 回滚 CAS：仅当占位仍是本次写入的值才回滚——若占位已过 60s 被新请求重新占位（值不同），旧请求失败/异常不误删、不覆盖新占位
    const rollbackCool = () => {
      if (notifyCooldown.get(id) !== nowMs) return;
      if (prevCool === undefined) notifyCooldown.delete(id); else notifyCooldown.set(id, prevCool);
    };
    try {
      sent = await sendCard({ db, ontology, approval: ap, receive_id: recv.receive_id, receive_id_type: recv.receive_id_type });
    } catch (e) { rollbackCool(); if (notifyReqId) idemReleaseFail(db, IDEM_SCOPE_NOTIFY, notifyReqId); throw e; }
    if (!sent.ok) {
      rollbackCool();
      if (notifyReqId) idemReleaseFail(db, IDEM_SCOPE_NOTIFY, notifyReqId);
      const code = sent.code === 'FEISHU_NOT_CONFIGURED' || sent.code === 'CHAT_NOT_ALLOWED' ? sent.code : 'INTERNAL';
      if (code === 'INTERNAL') console.error(`edge-http notify 发卡失败: ${sent.code || ''}`);
      return refuse(code, code === 'INTERNAL' ? '发卡失败' : (sent.message || code));
    }
    notifyResult = { ok: true, message_id: sent.message_id ?? null };
    if (notifyReqId) idemCommit(db, IDEM_SCOPE_NOTIFY, notifyReqId, notifyResult);
  }
  if (notifyCooldown.size > 500) for (const [k, t] of notifyCooldown) if (nowMs - t >= NOTIFY_COOLDOWN_MS) notifyCooldown.delete(k);
  json(res, 200, notifyReplayed ? { ...notifyResult, replayed: true } : notifyResult);
  return true;
}
