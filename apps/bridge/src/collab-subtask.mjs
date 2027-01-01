// apps/bridge/src/collab-subtask.mjs · 子任务协同（subtask_order 状态机 / CAS / 服务端硬限 / 产物校验 / 父单汇总回收）
// 口径（执行书 §3.3 `collab-subtask.mjs` 行、§3.1 `subtask_order` DDL、§3.2 错码、§3.6 子代理回收路径）：
//   · 初态直接落 `assigned`；状态机 `open→assigned→working→delivered→accepted|rejected`，
//     `accepted`/`rejected`/`cancelled` 为终态；CAS 按 `expected_version` 条件推进，每次成功转移 version+1。
//   · 服务端硬限：深度 ≤ maxDepth、同一父协同单下活跃子单 < maxActivePerParent、TTL ≤ maxTtlMs、
//     子单预算不超父单剩余预算；超限一律回 `{ok:false, code:...}`，不抛未捕获异常。
//   · `deliver` 产物走契约 `validateArtifacts` 校验且须非空数组；过期子单由 `transitionSubtask`
//     先拒写并落 `cancelled`。本模块只读 `subtask_order` 与父 `collab_order`，不写事件流。

import crypto from 'node:crypto';

import { canTransition, validateArtifacts } from './collab-contract.mjs';

/** 子任务服务端硬限（冻结；口径执行书 §3.3 行） */
export const SUBTASK_LIMITS = Object.freeze({
  maxDepth: 2,
  maxActivePerParent: 8,
  maxTtlMs: 1800000,
});

/** 终态集合：终态子单拒绝一切后续转移 */
const TERMINAL_STATES = new Set(['accepted', 'rejected', 'cancelled']);
/** 非终态（活跃）集合：并发硬限与父单交付门禁据此计数 */
const ACTIVE_STATES = Object.freeze(['open', 'assigned', 'working', 'delivered']);
/** 允许的子单动作闭集（与契约 `subtask_transitions` 键集一致） */
const SUBTASK_ACTIONS = Object.freeze(['assign', 'start', 'deliver', 'accept_sub', 'reject_sub']);

const ACTION_TO_STATE = Object.freeze({
  assign: 'assigned',
  start: 'working',
  deliver: 'delivered',
  accept_sub: 'accepted',
  reject_sub: 'rejected',
});

/** 取当前毫秒：`ctx.now` 显式提供时优先（测试与回放用），否则 `Date.now()` */
function nowMs(ctx) {
  return typeof ctx?.now === 'number' && Number.isFinite(ctx.now) ? ctx.now : Date.now();
}

/** 行记录转视图：JSON 列解析为对象，供服务端内部只读查询返回 */
function rowToView(row) {
  if (!row) return null;
  return {
    subtask_id: row.subtask_id,
    parent_collab_id: row.parent_collab_id,
    parent_subtask_id: row.parent_subtask_id,
    root_object_ref: row.root_object_ref,
    domain_id: row.domain_id,
    depth: row.depth,
    assignee_agent_id: row.assignee_agent_id,
    dsh_session_id: row.dsh_session_id,
    state: row.state,
    spec: row.spec_json ? JSON.parse(row.spec_json) : null,
    result_artifacts: row.result_artifacts_json ? JSON.parse(row.result_artifacts_json) : [],
    budget_limit: row.budget_limit,
    used_budget: row.used_budget,
    deadline_at: row.deadline_at,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * 派发子任务。创建即写 `state='assigned'`；`depth` 沿父子单链 +1（父根为 0）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} input `parent_collab_id`/`root_object_ref`/`assignee_agent_id`/`spec`/`budget_limit`/`ttl_ms`/`domain_id`/`parent_subtask_id`/`dsh_session_id`
 * @param {object} ctx `{ agent_id, owner_org_id, now? }`（服务端或测试显式构造，不从 body 展开）
 * @returns {{ok:boolean, code?:string, reason?:string, subtask_id?:string, state?:string, depth?:number, version?:number}}
 */
export function spawnSubtask(db, input, ctx) {
  const req = input || {};
  const c = ctx || {};

  for (const key of ['assignee_agent_id', 'root_object_ref', 'domain_id']) {
    if (!nonEmptyString(req[key])) return { ok: false, code: 'INVALID_ARG', reason: `${key} 必填且须为非空字符串` };
  }
  const assigneeAgentId = req.assignee_agent_id;
  const rootObjectRef = req.root_object_ref;
  const domainId = req.domain_id;
  const parentCollabId = nonEmptyString(req.parent_collab_id) ? req.parent_collab_id : null;
  const parentSubtaskId = nonEmptyString(req.parent_subtask_id) ? req.parent_subtask_id : null;

  const spec = req.spec && typeof req.spec === 'object' && !Array.isArray(req.spec) ? req.spec : {};

  if (!Number.isSafeInteger(req.budget_limit) || req.budget_limit < 0) {
    return { ok: false, code: 'INVALID_ARG', reason: 'budget_limit 须为 ≥0 安全整数' };
  }
  if (!Number.isSafeInteger(req.ttl_ms) || req.ttl_ms < 0) {
    return { ok: false, code: 'INVALID_ARG', reason: 'ttl_ms 须为 ≥0 安全整数' };
  }
  const budgetLimit = req.budget_limit;
  const ttlMs = req.ttl_ms;

  // 父子单（嵌套子任务链）：depth = 父.depth + 1；无父子单则为根（depth 0）
  let parentRow = null;
  if (parentSubtaskId) {
    parentRow = db.prepare('SELECT * FROM subtask_order WHERE subtask_id = ?').get(parentSubtaskId);
    if (!parentRow) return { ok: false, code: 'NOT_FOUND', reason: '父子单不存在' };
  }
  const depth = parentRow ? parentRow.depth + 1 : 0;
  if (depth > SUBTASK_LIMITS.maxDepth) {
    return { ok: false, code: 'STATE_CONFLICT', reason: `深度超出 maxDepth=${SUBTASK_LIMITS.maxDepth}` };
  }

  // 并发硬限：同一 parent_collab_id 下非终态子单数 < maxActivePerParent
  let activeCount = 0;
  if (parentCollabId) {
    const r = db
      .prepare(`SELECT COUNT(*) AS n FROM subtask_order WHERE parent_collab_id = ? AND state IN (${ACTIVE_STATES.map(() => '?').join(',')})`)
      .get(parentCollabId, ...ACTIVE_STATES);
    activeCount = r.n;
  }
  if (activeCount >= SUBTASK_LIMITS.maxActivePerParent) {
    return { ok: false, code: 'STATE_CONFLICT', reason: `活跃子单达上限 maxActivePerParent=${SUBTASK_LIMITS.maxActivePerParent}` };
  }

  if (ttlMs > SUBTASK_LIMITS.maxTtlMs) {
    return { ok: false, code: 'STATE_CONFLICT', reason: `ttl_ms 超 maxTtlMs=${SUBTASK_LIMITS.maxTtlMs}` };
  }

  // 预算硬限：子单 budget_limit 不得超父单剩余预算（父子单链优先，其次父协同单）
  let parentRemaining = null;
  if (parentRow) {
    parentRemaining = parentRow.budget_limit - parentRow.used_budget;
  } else if (parentCollabId) {
    const parent = db.prepare('SELECT budget_total, budget_used FROM collab_order WHERE collab_id = ?').get(parentCollabId);
    if (!parent) return { ok: false, code: 'NOT_FOUND', reason: '父协同单不存在' };
    parentRemaining = parent.budget_total - parent.budget_used;
  }
  if (parentRemaining !== null && budgetLimit > parentRemaining) {
    return { ok: false, code: 'PERMISSION_DENIED', reason: 'delegation budget exceeded' };
  }

  const now = nowMs(c);
  const subtaskId = 'st_' + crypto.randomUUID().replace(/-/g, '');
  const nowIso = new Date(now).toISOString();
  const deadlineIso = new Date(now + ttlMs).toISOString();

  db.prepare(
    `INSERT INTO subtask_order
      (subtask_id, parent_collab_id, parent_subtask_id, root_object_ref, domain_id, depth,
       assignee_agent_id, dsh_session_id, state, spec_json, result_artifacts_json,
       budget_limit, used_budget, deadline_at, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, NULL, ?, 0, ?, 1, ?, ?)`
  ).run(
    subtaskId,
    parentCollabId,
    parentSubtaskId,
    rootObjectRef,
    domainId,
    depth,
    assigneeAgentId,
    nonEmptyString(req.dsh_session_id) ? req.dsh_session_id : null,
    JSON.stringify(spec),
    budgetLimit,
    deadlineIso,
    nowIso,
    nowIso
  );

  return { ok: true, subtask_id: subtaskId, state: 'assigned', depth, version: 1 };
}

/**
 * 推进子单状态。CAS：`expected_version` 不符或非法转移回 `STATE_CONFLICT`；
 * `start`/`deliver` 限受托子代理本人；`accept_sub`/`reject_sub` 限父单创建方组织或指定验收人。
 * @param {object} arg `{ subtask_id, action, expected_version, result_artifacts, note }`
 */
export function transitionSubtask(db, arg, ctx) {
  const a = arg || {};
  const c = ctx || {};
  const { subtask_id: subtaskId, action, expected_version: expectedVersion, result_artifacts: resultArtifacts, note } = a;

  if (!nonEmptyString(subtaskId)) return { ok: false, code: 'INVALID_ARG', reason: 'subtask_id 必填' };
  if (!SUBTASK_ACTIONS.includes(action)) return { ok: false, code: 'INVALID_ARG', reason: `非法 action=${action}` };

  const row = db.prepare('SELECT * FROM subtask_order WHERE subtask_id = ?').get(subtaskId);
  if (!row) return { ok: false, code: 'NOT_FOUND', reason: '子单不存在' };

  const now = nowMs(c);

  // 过期：非终态且当前毫秒 > deadline_at → 先拒写并落 cancelled（回 STATE_CONFLICT）
  if (!TERMINAL_STATES.has(row.state) && now > Date.parse(row.deadline_at)) {
    db
      .prepare(`UPDATE subtask_order SET state = 'cancelled', version = version + 1, updated_at = ? WHERE subtask_id = ?`)
      .run(new Date(now).toISOString(), subtaskId);
    return { ok: false, code: 'STATE_CONFLICT', reason: '子单已过期，状态置 cancelled' };
  }

  if (TERMINAL_STATES.has(row.state)) {
    return { ok: false, code: 'STATE_CONFLICT', reason: '子单已终态，拒绝再转移' };
  }

  if (!Number.isInteger(expectedVersion) || expectedVersion !== row.version) {
    return { ok: false, code: 'STATE_CONFLICT', reason: 'expected_version 与当前版本不符（CAS 冲突）' };
  }

  if (!canTransition('subtask', row.state, action)) {
    return { ok: false, code: 'STATE_CONFLICT', reason: `非法转移 ${row.state} --${action}-->` };
  }

  // 归属与角色校验
  if (action === 'start' || action === 'deliver') {
    if (c.agent_id !== row.assignee_agent_id) {
      return { ok: false, code: 'PERMISSION_DENIED', reason: '仅受托子代理本人可 start/deliver' };
    }
  } else if (action === 'accept_sub' || action === 'reject_sub') {
    let parent = null;
    if (row.parent_collab_id) {
      parent = db.prepare('SELECT creator_org_id, verifier_agent_id FROM collab_order WHERE collab_id = ?').get(row.parent_collab_id);
    }
    const allowedByOrg = Boolean(parent && nonEmptyString(c.owner_org_id) && parent.creator_org_id === c.owner_org_id);
    const allowedByVerifier = Boolean(parent && nonEmptyString(parent.verifier_agent_id) && c.agent_id === parent.verifier_agent_id);
    if (!allowedByOrg && !allowedByVerifier) {
      return { ok: false, code: 'PERMISSION_DENIED', reason: '仅父单创建方组织成员或指定验收人可 accept_sub/reject_sub' };
    }
  }

  // deliver 产物校验：非空数组且过契约校验
  let artifactsJson = row.result_artifacts_json;
  if (action === 'deliver') {
    if (!Array.isArray(resultArtifacts) || resultArtifacts.length === 0) {
      return { ok: false, code: 'INVALID_ARG', reason: 'deliver 产物须为非空数组' };
    }
    const v = validateArtifacts(resultArtifacts);
    if (!v.ok) return { ok: false, code: 'INVALID_ARG', reason: v.errors.join('; ') };
    artifactsJson = JSON.stringify(resultArtifacts);
  }

  const toState = ACTION_TO_STATE[action];
  db
    .prepare(`UPDATE subtask_order SET state = ?, result_artifacts_json = ?, version = version + 1, updated_at = ? WHERE subtask_id = ?`)
    .run(toState, artifactsJson, new Date(now).toISOString(), subtaskId);

  const updated = db.prepare('SELECT * FROM subtask_order WHERE subtask_id = ?').get(subtaskId);
  return { ok: true, subtask_id: subtaskId, state: toState, version: updated.version, note: note ?? null };
}

/**
 * 服务端内部只读查询：按 `root_object_ref` / `parent_collab_id` 过滤，返回视图数组。
 * 不对子代理单独开查询路由；两键可同时给，均不给则返回全部。
 */
export function listSubtasks(db, { root_object_ref: rootObjectRef, parent_collab_id: parentCollabId } = {}) {
  const where = [];
  const params = [];
  if (nonEmptyString(rootObjectRef)) {
    where.push('root_object_ref = ?');
    params.push(rootObjectRef);
  }
  if (nonEmptyString(parentCollabId)) {
    where.push('parent_collab_id = ?');
    params.push(parentCollabId);
  }
  const sql =
    'SELECT * FROM subtask_order' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at ASC, subtask_id ASC';
  return db.prepare(sql).all(...params).map(rowToView);
}

/** 汇总回收：合并指定 `root_object_ref` 下所有 `state='accepted'` 子单的产物清单（去重保留顺序由调用方定） */
export function collectAcceptedArtifacts(db, { root_object_ref: rootObjectRef } = {}) {
  if (!nonEmptyString(rootObjectRef)) return [];
  const rows = db
    .prepare(`SELECT result_artifacts_json FROM subtask_order WHERE root_object_ref = ? AND state = 'accepted'`)
    .all(rootObjectRef);
  const out = [];
  for (const r of rows) {
    if (!r.result_artifacts_json) continue;
    const arr = JSON.parse(r.result_artifacts_json);
    if (Array.isArray(arr)) out.push(...arr);
  }
  return out;
}
