// apps/bridge/src/collab-offer.mjs · 协同主单据（collab_order）全生命周期状态机
// 口径（执行书 §3.3 collab-offer 行 / §3.1 DDL / §3.2 错码 / §3.3 ACL 段）：
//   · 跨包 5 个依赖函数一律从 ctx.deps 1 参闭包读取，本件顶层只 import node:* 与 C0 契约模块；
//   · 归属组织只由服务端按 ctx.owner_org_id 计算，外部 body 的 org_id/creator_org_id 等一律不读；
//   · 未达终态的状态推进在 decideCollabOffer 自身单事务内完成；人审挂起分支在事务外调 createGateHold，
//     返回挂起回执且不推进已落库状态；不抛未捕获异常。

import crypto from 'node:crypto';

import {
  canTransition,
  canActorDo,
  validateArtifacts,
  validateAcceptanceSpec,
  loadCollabContract,
} from './collab-contract.mjs';

const DEP_KEYS = Object.freeze([
  'verifyDelegation',
  'consumeDelegationInTx',
  'createGateHold',
  'collectAcceptedArtifacts',
  'listSubtasks',
]);

const OFFER_ACTIONS = Object.freeze(['accept', 'submit_result', 'accept_result', 'reject_result']);

/** 子单非终态集合（执行书 §3.3）：仍在流转的子单未清前父单不得交付 */
const NON_TERMINAL_SUBTASKS = Object.freeze(['open', 'assigned', 'working', 'delivered']);

const ASSIGNEE_ACTIONS = Object.freeze(['accept', 'submit_result']);
const CREATOR_ACTIONS = Object.freeze(['accept_result', 'reject_result']);

function fail(code, reason) {
  return { ok: false, code, reason };
}

/** 校验 ctx 基础身份键；owner_org_id / domain_id 非空字符串，否则 PERMISSION_DENIED */
function baseCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return fail('PERMISSION_DENIED', '缺少调用方身份');
  if (typeof ctx.owner_org_id !== 'string' || ctx.owner_org_id.trim() === '') {
    return fail('PERMISSION_DENIED', '调用方归属组织为空');
  }
  if (typeof ctx.domain_id !== 'string' || ctx.domain_id.trim() === '') {
    return fail('PERMISSION_DENIED', '调用方域为空');
  }
  return { ok: true };
}

/** 校验 ctx.deps 五个 1 参闭包均已装配；缺一返回 GATE_UNAVAILABLE */
function fullCtx(ctx) {
  const base = baseCtx(ctx);
  if (!base.ok) return base;
  if (!ctx.deps || typeof ctx.deps !== 'object') {
    return fail('GATE_UNAVAILABLE', '协同依赖未装配');
  }
  for (const key of DEP_KEYS) {
    if (typeof ctx.deps[key] !== 'function') {
      return fail('GATE_UNAVAILABLE', '协同依赖未装配');
    }
  }
  return { ok: true };
}

function nowIso() {
  return new Date().toISOString();
}

/** 严格 ISO 时间校验：字符串形态守卫 + Date.parse 可解析（执行书 §3.6 deadline_at 为 ISO 时间） */
function isIsoTime(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return false;
  return !Number.isNaN(Date.parse(v));
}

function insertEvent(db, row, action, signMode, detail) {
  const event = {
    event_id: crypto.randomUUID(),
    ref_kind: 'offer',
    ref_id: row.collab_id,
    actor_agent_id: row.__ctxAgentId ?? null,
    actor_org_id: row.__ctxOwnerOrg ?? null,
    delegation_id: row.delegation_id ?? null,
    action,
    sign_mode: signMode,
    on_behalf_of_org_id: null,
    detail_json: JSON.stringify(detail ?? {}),
    ts: nowIso(),
  };
  db.prepare(
    `INSERT INTO collab_event
      (event_id, ref_kind, ref_id, actor_agent_id, actor_org_id, delegation_id, action,
       sign_mode, on_behalf_of_org_id, detail_json, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.event_id, event.ref_kind, event.ref_id, event.actor_agent_id, event.actor_org_id,
    event.delegation_id, event.action, event.sign_mode, event.on_behalf_of_org_id,
    event.detail_json, event.ts,
  );
  return event;
}

function readOrder(db, collabId) {
  return db.prepare('SELECT * FROM collab_order WHERE collab_id = ?').get(collabId);
}

function clampLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const int = Math.floor(n);
  if (int < 1) return 1;
  if (int > 50) return 50;
  return int;
}

function clampOffset(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const int = Math.floor(n);
  return int < 0 ? 0 : int;
}

/**
 * 创建协同要约（幂等：同 (domain_id, request_id) 返回原单 duplicate:true）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} input 服务端解析后的入参（to_agent_id/assignee_org_id 已由服务端解析）
 * @param {object} ctx { owner_org_id, agent_id, domain_id, deps }
 */
export function createCollabOffer(db, input, ctx) {
  const base = fullCtx(ctx);
  if (!base.ok) return base;
  if (!input || typeof input !== 'object') return fail('INVALID_ARG', '入参须为对象');

  const requestId = input.request_id;
  if (typeof requestId !== 'string' || requestId.trim().length < 8 || requestId.trim().length > 128) {
    return fail('INVALID_ARG', 'request_id 须为 8..128 字符字符串');
  }
  const toAgentId = input.to_agent_id;
  if (typeof toAgentId !== 'string' || toAgentId.trim() === '') {
    return fail('INVALID_ARG', 'to_agent_id 不能为空');
  }
  const assigneeOrgId = input.assignee_org_id;
  if (typeof assigneeOrgId !== 'string' || assigneeOrgId.trim() === '') {
    return fail('INVALID_ARG', 'assignee_org_id 不能为空');
  }
  const title = input.title;
  if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > 200) {
    return fail('INVALID_ARG', 'title 须为 1..200 字字符串');
  }
  const summary = input.summary;
  if (typeof summary !== 'string' || summary.trim().length < 1 || summary.trim().length > 500) {
    return fail('INVALID_ARG', 'summary 须为 1..500 字字符串');
  }
  // acceptance_spec 归一化：普通对象缺省 max_rounds=3（执行书 §3.6：1..5 默认 3）；非对象原样交校验器报错
  const rawSpec = input.acceptance_spec;
  const normSpec =
    rawSpec !== null && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
      ? { ...rawSpec, max_rounds: rawSpec.max_rounds ?? 3 }
      : rawSpec;
  const specCheck = validateAcceptanceSpec(normSpec);
  if (!specCheck.ok) return fail('INVALID_ARG', specCheck.errors.join('；'));
  const artifactsCheck = validateArtifacts(input.required_artifacts ?? []);
  if (!artifactsCheck.ok) return fail('INVALID_ARG', artifactsCheck.errors.join('；'));
  if (!Number.isSafeInteger(input.budget_total) || input.budget_total < 0) {
    return fail('INVALID_ARG', 'budget_total 须为 ≥0 安全整数');
  }
  if (!isIsoTime(input.deadline_at)) {
    return fail('INVALID_ARG', 'deadline_at 须为 ISO 时间');
  }
  if (typeof input.delegation_id !== 'string' || input.delegation_id.trim() === '') {
    return fail('INVALID_ARG', 'delegation_id 不能为空');
  }
  if (ctx.agent_id !== null && ctx.agent_id !== undefined && toAgentId === ctx.agent_id) {
    return fail('SELF_APPROVAL', '同一 Agent 不可自批自办');
  }

  const existing = db
    .prepare('SELECT * FROM collab_order WHERE domain_id = ? AND request_id = ?')
    .get(ctx.domain_id, requestId);
  if (existing) {
    return { ok: true, collab_id: existing.collab_id, duplicate: true, order: existing };
  }

  const collabId = crypto.randomUUID();
  const now = nowIso();
  const row = {
    collab_id: collabId,
    object_ref: typeof input.object_ref === 'string' && input.object_ref.trim() !== '' ? input.object_ref : null,
    domain_id: ctx.domain_id,
    offer_type: 'collab_offer',
    request_id: requestId,
    from_agent_id: ctx.agent_id ?? null,
    to_agent_id: toAgentId,
    to_capability: typeof input.to_capability === 'string' && input.to_capability.trim() !== '' ? input.to_capability : null,
    creator_org_id: ctx.owner_org_id,
    assignee_org_id: assigneeOrgId,
    verifier_agent_id:
      typeof input.verifier_agent_id === 'string' && input.verifier_agent_id.trim() !== ''
        ? input.verifier_agent_id
        : null,
    state: 'offered',
    title: title.trim(),
    summary: summary.trim(),
    spec_json: JSON.stringify({
      acceptance_spec: normSpec,
      required_artifacts: input.required_artifacts ?? [],
    }),
    result_artifacts_json: null,
    delegation_id: input.delegation_id,
    round: 1,
    max_rounds: normSpec.max_rounds,
    deadline_at: input.deadline_at,
    budget_total: input.budget_total,
    budget_used: 0,
    version: 1,
    created_at: now,
    updated_at: now,
  };

  db.prepare(
    `INSERT INTO collab_order
      (collab_id, object_ref, domain_id, offer_type, request_id, from_agent_id, to_agent_id,
       to_capability, creator_org_id, assignee_org_id, verifier_agent_id, state, title, summary,
       spec_json, result_artifacts_json, delegation_id, round, max_rounds, deadline_at,
       budget_total, budget_used, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.collab_id, row.object_ref, row.domain_id, row.offer_type, row.request_id, row.from_agent_id,
    row.to_agent_id, row.to_capability, row.creator_org_id, row.assignee_org_id, row.verifier_agent_id,
    row.state, row.title, row.summary, row.spec_json, row.result_artifacts_json, row.delegation_id,
    row.round, row.max_rounds, row.deadline_at, row.budget_total, row.budget_used, row.version,
    row.created_at, row.updated_at,
  );

  insertEvent(db, { ...row, __ctxAgentId: ctx.agent_id ?? null, __ctxOwnerOrg: ctx.owner_org_id }, 'create', 'auto_rule', {
    request_id: requestId,
  });

  return { ok: true, collab_id: collabId, duplicate: false, order: readOrder(db, collabId) };
}

/** 按当事方 ACL 列出协同主单（只回当前调用方归属组织为发起方或受托方的单） */
export function listCollabOrders(db, { state, limit, offset } = {}, ctx) {
  const base = baseCtx(ctx);
  if (!base.ok) return base;

  const where = ['domain_id = ?', '(creator_org_id = ? OR assignee_org_id = ?)'];
  const params = [ctx.domain_id, ctx.owner_org_id, ctx.owner_org_id];
  if (typeof state === 'string' && state.trim() !== '') {
    where.push('state = ?');
    params.push(state);
  }
  const limitN = clampLimit(limit, 20);
  const offsetN = clampOffset(offset, 0);
  params.push(limitN, offsetN);

  const rows = db
    .prepare(
      `SELECT * FROM collab_order
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, collab_id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...params);
  return { ok: true, items: rows };
}

/** 读取单条协同主单；非当事方与不存在同形 NOT_FOUND（防探测） */
export function getCollabOrder(db, { collab_id } = {}, ctx) {
  const base = baseCtx(ctx);
  if (!base.ok) return base;
  // 形状闸：缺键/空串/非字符串回 INVALID_ARG，不把 undefined 绑进 SQLite 占位符；null 仍按 NOT_FOUND 处理
  if (collab_id !== null && (typeof collab_id !== 'string' || collab_id.trim() === '')) {
    return fail('INVALID_ARG', 'collab_id 须为非空字符串');
  }
  const row = readOrder(db, collab_id);
  if (!row) return fail('NOT_FOUND', '单据不存在');
  if (row.creator_org_id !== ctx.owner_org_id && row.assignee_org_id !== ctx.owner_org_id) {
    return fail('NOT_FOUND', '单据不存在');
  }
  return { ok: true, order: row };
}

/** 判定调用方在本单上的角色；不满足角色/身份约束返回 null（ACL 已在调用方判 PERMISSION_DENIED） */
function resolveRole(row, action, ctx) {
  if (ASSIGNEE_ACTIONS.includes(action)) {
    if (ctx.owner_org_id !== row.assignee_org_id) return null;
    if (row.to_agent_id && ctx.agent_id !== null && ctx.agent_id !== undefined) {
      if (ctx.agent_id !== row.to_agent_id) return null;
    }
    return 'assignee';
  }
  if (CREATOR_ACTIONS.includes(action)) {
    if (ctx.owner_org_id !== row.creator_org_id) return null;
    if (row.verifier_agent_id && ctx.agent_id !== null && ctx.agent_id !== undefined) {
      if (ctx.agent_id !== row.verifier_agent_id) return null;
    }
    return row.verifier_agent_id && ctx.agent_id === row.verifier_agent_id ? 'verifier' : 'delegator';
  }
  return null;
}

function buildGateHoldInput(row, action, reasonCode, ctx, gateReason) {
  return {
    object_ref: row.object_ref || row.collab_id,
    action_id: action,
    to: row.to_agent_id,
    to_ref: row.to_agent_id,
    verdict: 'pass',
    summary: row.title,
    reason_code: reasonCode ?? null,
    expected_version: row.version,
    task_id: row.collab_id,
    domain_id: row.domain_id,
    requester_org_id: ctx.owner_org_id,
    bot_id: ctx.bot_id ?? null,
    gate: { allow: false, gate_route: 'ask', code: 'PERMISSION_DENIED', reason: gateReason },
  };
}

/**
 * 状态机推进：accept / submit_result / accept_result / reject_result。
 * Agent 身份的 accept_result 先只读验权，再在本函数单事务内原子扣预算；
 * 预算不足/越界/风险档超 → 事务外调 createGateHold 挂起，不推进落库状态。
 */
export async function decideCollabOffer(db, { collab_id, action, expected_version, artifacts, reason_code, note } = {}, ctx) {
  const full = fullCtx(ctx);
  if (!full.ok) return full;

  if (!OFFER_ACTIONS.includes(action)) {
    return fail('INVALID_ARG', `action 须为 ${OFFER_ACTIONS.join('/')}`);
  }
  // 形状闸：缺键/空串/非字符串回 INVALID_ARG，不把 undefined 绑进 SQLite 占位符；null 仍按 NOT_FOUND 处理
  if (collab_id !== null && (typeof collab_id !== 'string' || collab_id.trim() === '')) {
    return fail('INVALID_ARG', 'collab_id 须为非空字符串');
  }
  const row = readOrder(db, collab_id);
  if (!row) return fail('NOT_FOUND', '单据不存在');
  if (row.creator_org_id !== ctx.owner_org_id && row.assignee_org_id !== ctx.owner_org_id) {
    return fail('NOT_FOUND', '单据不存在');
  }

  const role = resolveRole(row, action, ctx);
  if (!role || !canActorDo(role, action)) {
    return fail('PERMISSION_DENIED', '当前身份不可执行该动作');
  }
  if (!canTransition('offer', row.state, action)) {
    return fail('STATE_CONFLICT', `状态 ${row.state} 不可执行 ${action}`);
  }
  if (expected_version !== row.version) {
    return fail('STATE_CONFLICT', '版本号不一致，单据已被并发修改');
  }

  // 动作级入参校验
  let storedArtifacts = null;
  if (action === 'submit_result') {
    const artCheck = validateArtifacts(artifacts);
    if (!artCheck.ok) return fail('INVALID_ARG', artCheck.errors.join('；'));
    if (!Array.isArray(artifacts) || artifacts.length < 1) {
      return fail('INVALID_ARG', 'submit_result 须带至少一件产物');
    }
    const subtasks = ctx.deps.listSubtasks({ parent_collab_id: row.collab_id });
    const pending = Array.isArray(subtasks)
      ? subtasks.some((s) => s && NON_TERMINAL_SUBTASKS.includes(s.state))
      : false;
    if (pending) return fail('STATE_CONFLICT', '存在未终态子单，父单不可交付');
    // 已 accepted 子单产物仅做跨查；最终交付物以本次提交的 artifacts 入参为准
    ctx.deps.collectAcceptedArtifacts({ root_object_ref: row.object_ref || row.collab_id });
    storedArtifacts = artifacts;
  }
  if (action === 'reject_result') {
    const contract = loadCollabContract();
    if (!Array.isArray(contract.reason_codes) || !contract.reason_codes.includes(reason_code)) {
      return fail('INVALID_ARG', 'reason_code 不在协同契约闭集内');
    }
  }

  // 目标状态与轮次
  let nextState;
  let nextRound = row.round;
  if (action === 'accept') {
    nextState = 'accepted';
  } else if (action === 'submit_result') {
    nextState = 'delivered';
  } else if (action === 'reject_result') {
    if (row.round < row.max_rounds) {
      nextState = 'accepted';
      nextRound = row.round + 1;
    } else {
      nextState = 'rejected_final';
    }
  } else {
    nextState = 'closed';
  }

  // accept_result 分流：人类直接 human_card；Agent 先只读验权，再在本单事务内原子扣预算，
  // 预算不足/越界/风险档超 → 事务外调 createGateHold 挂起，不推进落库状态。
  let signMode = 'auto_rule';
  let agentDelegationArg = null;
  if (action === 'accept_result' && ctx.agent_id !== null && ctx.agent_id !== undefined) {
    // 门控风险档/委托深度由装配层按真实值经 ctx.risk_band / ctx.delegation_depth 传入，未声明按 0
    const riskBand = Number.isInteger(ctx?.risk_band) ? ctx.risk_band : 0;
    const depth = Number.isInteger(ctx?.delegation_depth) ? ctx.delegation_depth : 0;
    agentDelegationArg = {
      delegation_id: row.delegation_id,
      grantee_agent_id: ctx.agent_id,
      action_id: action,
      object_type: 'collab_offer',
      cost_units: 1,
      risk_band: riskBand,
      depth,
    };
    const verify = ctx.deps.verifyDelegation(agentDelegationArg);
    if (!verify || verify.ok !== true) {
      const holdReceipt = await ctx.deps.createGateHold(
        buildGateHoldInput(row, action, reason_code, ctx, verify?.reason || 'delegation budget exceeded'),
      );
      return {
        ok: false,
        pending: true,
        hold_id: holdReceipt?.hold_id ?? null,
        state: holdReceipt?.state ?? 'pending',
        reason: '授权校验未通过，已转人审挂起',
      };
    }
    signMode = 'delegated_policy';
  } else if (action === 'accept_result') {
    signMode = 'human_card';
  }

  // 状态推进与（Agent 路径）预算扣减在同一 BEGIN IMMEDIATE 事务内完成
  db.exec('BEGIN IMMEDIATE');
  try {
    if (agentDelegationArg) {
      const consumed = ctx.deps.consumeDelegationInTx(agentDelegationArg);
      if (!consumed || consumed.ok !== true) {
        db.exec('ROLLBACK');
        const holdReceipt = await ctx.deps.createGateHold(
          buildGateHoldInput(row, action, reason_code, ctx, consumed?.reason || 'delegation budget exceeded'),
        );
        return {
          ok: false,
          pending: true,
          hold_id: holdReceipt?.hold_id ?? null,
          state: holdReceipt?.state ?? 'pending',
          reason: '授权预算不足或越界，已转人审挂起',
        };
      }
    }
    db.prepare(
      `UPDATE collab_order
         SET state = ?, round = ?, result_artifacts_json = ?, version = ?, updated_at = ?
       WHERE collab_id = ? AND version = ?`,
    ).run(
      nextState, nextRound, storedArtifacts ? JSON.stringify(storedArtifacts) : row.result_artifacts_json,
      row.version + 1, nowIso(), row.collab_id, row.version,
    );
    insertEvent(
      db,
      { ...row, __ctxAgentId: ctx.agent_id ?? null, __ctxOwnerOrg: ctx.owner_org_id },
      action,
      signMode,
      { note: note ?? null, artifacts: storedArtifacts ? storedArtifacts.length : 0 },
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return { ok: true, order: readOrder(db, row.collab_id), sign_mode: signMode };
}
