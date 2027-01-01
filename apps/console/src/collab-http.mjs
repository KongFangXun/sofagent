// apps/console/src/collab-http.mjs · 协同五路由 Console HTTP 接线（RP-25 C5 · RP-28 P3）
// 口径（执行书 §3.6）：
//   · 只挂载 5 条业务路由：GET /v1/collab/agents · GET /v1/collab/orders ·
//     POST /v1/collab/orders · POST /v1/collab/decide · GET /v1/collab/reconcile
//     （子任务统一走 decide 分流，不另开子任务路由；reconcile 只读、scope collab:read，无副作用）；
//   · 总开关 STATION_COLLAB_ENABLED ≠ '1' 一律 PERMISSION_DENIED；首次使用幂等 ensureCollabSchema；
//   · 归属组织 / agent_id / 域只由服务端按 token claims 解析，外部 body 的身份键（org_id/owner_org_id/
//     creator_org_id/assignee_org_id/domain_id）一律丢弃，不进 ctx；
//   · ctx.deps 五键为 1 参闭包预绑定当前 db 句柄；createGateHold 预绑定装配层传入的 gateDeps4；
//   · 未命中 5 条路由返回 false，交给 server.mjs 既有路由 / 404。

import { ensureCollabSchema, collabEnabled } from '../../bridge/src/collab-schema.mjs';
import { principalFromClaims, searchAgents, resolveTargetAgent } from '../../bridge/src/collab-actor.mjs';
import {
  listCollabOrders,
  createCollabOffer,
  decideCollabOffer,
} from '../../bridge/src/collab-offer.mjs';
import { reconcileCollabOrder } from '../../bridge/src/collab-reconcile.mjs';
import { transitionSubtask, listSubtasks, collectAcceptedArtifacts } from '../../bridge/src/collab-subtask.mjs';
import { verifyDelegation, consumeDelegationInTx } from '../../bridge/src/collab-delegation.mjs';
import { createGateHold } from '../../bridge/src/gate-hold.mjs';

/** 路由 → 所需 t3 scope 白名单（闭集；不在表内的 /v1/collab/* 杂路由不放行） */
const SCOPE_BY_ROUTE = Object.freeze({
  'GET /v1/collab/agents': 'agent:read',
  'GET /v1/collab/orders': 'collab:read',
  'POST /v1/collab/orders': 'collab:write',
  'POST /v1/collab/decide': 'collab:write',
  'GET /v1/collab/reconcile': 'collab:read',
});

const OFFER_ACTIONS = new Set(['accept', 'submit_result', 'accept_result', 'reject_result']);
const SUBTASK_ACTIONS = new Set(['assign', 'start', 'deliver', 'accept_sub', 'reject_sub']);
/** 外部 body 允许透传的键；身份归属键显式丢弃，不信任调用方自填 */
const OFFER_BODY_KEYS = Object.freeze([
  'to_agent', 'title', 'summary', 'acceptance_spec', 'required_artifacts',
  'budget_total', 'deadline_at', 'delegation_id', 'request_id',
  'to_capability', 'verifier_agent_id', 'object_ref',
]);
const DECIDE_BODY_KEYS = Object.freeze([
  'collab_id', 'subtask_id', 'action', 'subtask_action', 'expected_version',
  'artifacts', 'reason_code', 'note',
]);

/**
 * D-02 裁定（所有者授权决议 r2）：协同 `accept_result` 动作定性 local 最低风险档，
 * 风险档固定为 0，由服务端常量提供；绝不从 HTTP body / claims 读取风险档。
 */
const COLLAB_ACCEPT_RISK_BAND = 0;

function pick(body, keys) {
  const out = {};
  for (const k of keys) {
    const v = body?.[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/** 由 claims 解析调用方所在域：agent: 前缀查 actor_agent，其余查 identity 映射；查不到回 null */
function callerDomain(db, claims) {
  const userId = typeof claims?.im_userid === 'string' ? claims.im_userid : '';
  if (userId.startsWith('agent:')) {
    const row = db
      .prepare('SELECT domain_id FROM actor_agent WHERE agent_id = ?')
      .get(userId.slice('agent:'.length));
    return row?.domain_id ?? null;
  }
  const row = db
    .prepare('SELECT domain_id FROM identity WHERE im_source = ? AND im_userid = ?')
    .get(claims?.im_source ?? null, userId);
  return row?.domain_id ?? null;
}

/** 桥接回执 → HTTP 失败出口；挂起回执（pending:true）按 200 业务回执原样回传 */
function replyBridgeResult(res, fail, r) {
  if (r?.ok === true) return false; // 调用方自行 json 200
  if (r?.pending === true) return false; // 人审挂起回执：200 原样回传
  const code = r?.code ?? 'INTERNAL';
  const message = r?.reason ?? r?.message ?? '协同处理未通过';
  fail(res, code, message);
  return true; // 失败已写响应：调用方短路；ok/pending 仍返 false 由调用方写 200
}

/**
 * 协同路由处理器。命中 5 条闭集路由返回 true（已写响应）；未命中返回 false。
 * @param {object} opts
 * @param {import('node:http').IncomingMessage} opts.req
 * @param {import('node:http').ServerResponse} opts.res
 * @param {string} opts.route
 * @param {object} opts.who 鉴权主体（含 tokenKind）
 * @param {object} opts.claims
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {URL} opts.url
 * @param {Function} opts.readJson
 * @param {Function} opts.json
 * @param {Function} opts.fail
 * @param {Function} opts.failJsonRead
 * @param {object} opts.gateDeps4 挂起单 deps 四键（sendHoldCard/patchHoldCard/replayHandoff/now）
 */
export async function handleCollabRoute({
  req, res, route, who, claims, db, url, readJson, json, fail, failJsonRead, gateDeps4,
}) {
  const scopeKey = `${req.method} ${route}`;
  const requiredScope = SCOPE_BY_ROUTE[scopeKey];
  if (!requiredScope) return false;

  // 总开关：代码默认关，仅 STATION_COLLAB_ENABLED=1 开放
  if (!collabEnabled()) {
    fail(res, 'PERMISSION_DENIED', '协同接口未开启（STATION_COLLAB_ENABLED≠1）');
    return true;
  }
  ensureCollabSchema(db);

  // 双保险：t3 scope 白名单（server.mjs t3 分支已过一道，这里再核一次）
  if (!Array.isArray(claims.scope) || !claims.scope.includes(requiredScope)) {
    fail(res, 'PERMISSION_DENIED', 'token 无此协同路由的 scope 授权');
    return true;
  }

  const principal = principalFromClaims(db, claims);
  if (!principal.ok) {
    fail(res, 'PERMISSION_DENIED', principal.message ?? '调用方身份未通过在册与归属核查');
    return true;
  }
  const domainId = callerDomain(db, claims);
  if (!domainId) {
    fail(res, 'PERMISSION_DENIED', '调用方所属域未登记');
    return true;
  }

  const deps = {
    verifyDelegation: (a) => verifyDelegation(db, a),
    consumeDelegationInTx: (a) => consumeDelegationInTx(db, a),
    createGateHold: (a) => createGateHold(db, a, gateDeps4),
    collectAcceptedArtifacts: (a) => collectAcceptedArtifacts(db, a),
    listSubtasks: (a) => listSubtasks(db, a),
  };
  const ctx = {
    owner_org_id: principal.owner_org_id,
    agent_id: principal.agent_id,
    domain_id: domainId,
    risk_band: COLLAB_ACCEPT_RISK_BAND,
    deps,
  };

  // ── GET /v1/collab/agents：名册检索（只读）─────────────────────────
  if (req.method === 'GET' && route === '/v1/collab/agents') {
    const limitRaw = Number(url.searchParams.get('limit'));
    const r = searchAgents(
      db,
      {
        query: url.searchParams.get('query') ?? undefined,
        capability: url.searchParams.get('capability') ?? undefined,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined,
      },
      ctx,
    );
    if (replyBridgeResult(res, fail, r)) return true;
    json(res, 200, { ok: true, items: r.items });
    return true;
  }

  // ── GET /v1/collab/orders：当事方协同主单（只读）───────────────────
  if (req.method === 'GET' && route === '/v1/collab/orders') {
    const num = (k) => {
      const v = Number(url.searchParams.get(k));
      return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
    };
    const r = listCollabOrders(
      db,
      { state: url.searchParams.get('state') ?? undefined, limit: num('limit'), offset: num('offset') },
      ctx,
    );
    if (replyBridgeResult(res, fail, r)) return true;
    json(res, 200, { ok: true, items: r.items });
    return true;
  }

  // ── GET /v1/collab/reconcile：双账对拍（只读、无副作用）──────────────
  if (req.method === 'GET' && route === '/v1/collab/reconcile') {
    const raw = url.searchParams.get('collab_id');
    const r = reconcileCollabOrder(db, { collab_id: raw ?? '' }, ctx);
    if (replyBridgeResult(res, fail, r)) return true;
    json(res, 200, r);
    return true;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    failJsonRead(res, e);
    return true;
  }

  // ── POST /v1/collab/orders：发起协同要约 ──────────────────────────
  if (req.method === 'POST' && route === '/v1/collab/orders') {
    const input = pick(body, OFFER_BODY_KEYS);
    if (!nonEmptyString(input.to_agent)) {
      fail(res, 'INVALID_ARG', 'to_agent 须为非空字符串');
      return true;
    }
    // D-03 裁定：目标 Agent 由 C1 resolveTargetAgent 核 active 且域匹配；他域 / 不在册一律
    // DOWNSTREAM_NOT_FOUND 不建单。ctx.domain_id 与调用方同域（目标即同域在册 Agent）。
    const target = resolveTargetAgent(db, { to_agent: input.to_agent, domain_id: domainId });
    if (!target.ok) {
      fail(res, 'DOWNSTREAM_NOT_FOUND', target.message ?? '目标 Agent 不在册或域不匹配');
      return true;
    }
    ctx.domain_id = target.domain_id;
    input.to_agent_id = target.agent_id;
    input.assignee_org_id = target.owner_org_id;
    delete input.to_agent;
    const r = createCollabOffer(db, input, ctx);
    if (replyBridgeResult(res, fail, r)) return true;
    json(res, 200, { ok: true, collab_id: r.collab_id, duplicate: r.duplicate === true, order: r.order });
    return true;
  }

  // ── POST /v1/collab/decide：主单 / 子任务统一分流 ─────────────────
  if (req.method === 'POST' && route === '/v1/collab/decide') {
    const a = pick(body, DECIDE_BODY_KEYS);
    const hasSubtask = nonEmptyString(a.subtask_id);
    const hasOffer = nonEmptyString(a.collab_id);

    if (hasSubtask && (hasOffer || nonEmptyString(a.action))) {
      fail(res, 'INVALID_ARG', '子任务分支不得同时传 collab_id 或 action');
      return true;
    }
    if (!hasSubtask && !hasOffer) {
      fail(res, 'INVALID_ARG', 'collab_id 与 subtask_id 至少给其一');
      return true;
    }

    if (hasSubtask) {
      if (!SUBTASK_ACTIONS.has(a.subtask_action)) {
        fail(res, 'INVALID_ARG', `subtask_action 须为 ${[...SUBTASK_ACTIONS].join('/')}`);
        return true;
      }
      const r = transitionSubtask(
        db,
        {
          subtask_id: a.subtask_id,
          action: a.subtask_action,
          expected_version: a.expected_version,
          result_artifacts: a.artifacts,
          note: a.note,
        },
        ctx,
      );
      if (replyBridgeResult(res, fail, r)) return true;
      json(res, 200, { ok: true, subtask_id: r.subtask_id, state: r.state, version: r.version, note: r.note });
      return true;
    }

    if (!OFFER_ACTIONS.has(a.action)) {
      fail(res, 'INVALID_ARG', `action 须为 ${[...OFFER_ACTIONS].join('/')}`);
      return true;
    }
    // D-02 裁定：Agent 调用方 accept_result 的委托深度由服务端按订单实查 delegation_grant.depth，
    // 不信任 body 自报深度；查不到不注入（C4 缺省 0 兜底）。
    if (a.action === 'accept_result' && principal.agent_id != null) {
      const depthRow = db
        .prepare(
          'SELECT g.depth AS depth FROM collab_order o JOIN delegation_grant g ON g.delegation_id = o.delegation_id WHERE o.collab_id = ?'
        )
        .get(a.collab_id);
      if (depthRow && Number.isInteger(depthRow.depth)) {
        ctx.delegation_depth = depthRow.depth;
      }
    }
    const r = await decideCollabOffer(
      db,
      {
        collab_id: a.collab_id,
        action: a.action,
        expected_version: a.expected_version,
        artifacts: a.artifacts,
        reason_code: a.reason_code,
        note: a.note,
      },
      ctx,
    );
    if (replyBridgeResult(res, fail, r)) return true;
    json(res, 200, {
      ok: true,
      order: r.order,
      sign_mode: r.sign_mode,
      pending: r.pending === true,
      hold_id: r.hold_id ?? null,
      state: r.state ?? null,
      reason: r.reason ?? null,
    });
    return true;
  }

  return false;
}
