// apps/bridge/src/gate-hold.mjs · W-GATE 人审挂起单：状态机、一次性 nonce、CAS 消费与回调派发
//
// 状态机：pending --gate_pass--> approved --重放消费--> consumed
//                  --gate_deny--> rejected；发卡失败/超时 --> expired。
// 依赖注入（deps 固定 4 键）：sendHoldCard / patchHoldCard / replayHandoff / now。
// 顶层禁 import lib.mjs（避免与 lib.mjs → gate-hold.mjs 成环）；身份角色只读 identity.mjs 导出的 rolesOf 纯查询；其余只准读 collab-schema 与 card.mjs 纯函数。

import { randomBytes } from 'node:crypto';

import { ensureCollabSchema } from './collab-schema.mjs';
import { rolesOf } from './identity.mjs';

/** 挂起单默认有效期：1 小时（人审未决超时按过期重放，不挂死单） */
const HOLD_TTL_MS = 3600_000;

/** createGateHold 入参精确 13 键（与执行书 §3.3 / §3.5 挂起片段逐字一致） */
const HOLD_INPUT_KEYS = Object.freeze([
  'object_ref',
  'action_id',
  'to',
  'to_ref',
  'verdict',
  'summary',
  'reason_code',
  'expected_version',
  'task_id',
  'domain_id',
  'requester_org_id',
  'bot_id',
  'gate',
]);

function newId(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function newConsumeToken() {
  return `ct_${randomBytes(16).toString('hex')}`;
}

/** 门控回执是否显式 ask：只认 `gate_route === 'ask'`，文案伪造的「转人等待」不算 */
export function isAskDefer(gate) {
  return Boolean(gate && gate.gate_route === 'ask');
}

/** 读挂起单行；不存在返 null（只读，不抛） */
export function getGateHold(db, { hold_id }) {
  return db.prepare('SELECT * FROM collab_gate_hold WHERE hold_id = ?').get(hold_id) ?? null;
}

/** 快照落库前裁剪为 13 键（防调用方夹带额外键进快照） */
function snapshotOf(input) {
  return Object.fromEntries(HOLD_INPUT_KEYS.map((k) => [k, input?.[k] ?? null]));
}

/** 人审发卡信封（两按钮：同意放行 / 拒绝退回）；value 由回调侧按 hold_id + consume_token 回传 */
function holdCardEnvelope(hold, snapshot) {
  return {
    action: 'gate',
    hold_id: hold.hold_id,
    consume_token: hold.consume_token,
    display: {
      object_ref: snapshot.object_ref,
      action_id: snapshot.action_id,
      summary: snapshot.summary,
      actions: [
        { action: 'gate_pass', label: '同意放行' },
        { action: 'gate_deny', label: '拒绝退回' },
      ],
    },
  };
}

/**
 * 建挂起单。deps: { sendHoldCard, patchHoldCard, replayHandoff, now }。
 * sendHoldCard 非 ok（或异常）把本单置 expired，不挂空单；成功返回 state='pending'。
 */
export async function createGateHold(db, input, deps) {
  ensureCollabSchema(db);
  const required = ['object_ref', 'action_id', 'to_ref', 'summary', 'task_id', 'domain_id', 'requester_org_id'];
  for (const k of required) {
    if (input?.[k] === undefined || input?.[k] === null || input?.[k] === '') {
      return { ok: false, code: 'INVALID_ARG', reason: `createGateHold 缺必填字段：${k}` };
    }
  }
  const nowMs = typeof deps?.now === 'function' ? deps.now() : Date.now();
  const hold_id = newId('hold');
  const consume_token = newConsumeToken();
  const snapshot = snapshotOf(input);
  const created_at = new Date(nowMs).toISOString();
  const expires_at = new Date(nowMs + HOLD_TTL_MS).toISOString();
  const hold = {
    hold_id,
    object_ref: input.object_ref,
    action_id: input.action_id,
    to_ref: input.to_ref,
    domain_id: input.domain_id,
    task_id: input.task_id,
    summary: input.summary,
    reason_code: input.reason_code ?? null,
    expected_version: input.expected_version,
    requester_org_id: input.requester_org_id,
    bot_id: input.bot_id ?? null,
    state: 'pending',
    consume_token,
    card_message_id: null,
    created_at,
    expires_at,
  };
  db.prepare(
    `INSERT INTO collab_gate_hold (hold_id, object_ref, action_id, to_ref, domain_id, task_id, summary,
         reason_code, expected_version, requester_org_id, hold_snapshot_json, state, consume_token,
         created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    hold_id,
    hold.object_ref,
    hold.action_id,
    hold.to_ref,
    hold.domain_id,
    hold.task_id,
    hold.summary,
    hold.reason_code,
    hold.expected_version,
    hold.requester_org_id,
    JSON.stringify(snapshot),
    'pending',
    consume_token,
    created_at,
    expires_at
  );

  let sent;
  try {
    sent = await deps.sendHoldCard({ hold, card: holdCardEnvelope(hold, snapshot) });
  } catch (e) {
    db.prepare("UPDATE collab_gate_hold SET state = 'expired' WHERE hold_id = ? AND state = 'pending'").run(hold_id);
    return { ok: false, hold_id, state: 'expired', reason: 'sendHoldCard 异常，挂起单已作废' };
  }
  if (!sent || sent.ok !== true) {
    db.prepare("UPDATE collab_gate_hold SET state = 'expired' WHERE hold_id = ? AND state = 'pending'").run(hold_id);
    return { ok: false, hold_id, state: 'expired', reason: 'sendHoldCard 未成功，挂起单已作废' };
  }
  const messageId = typeof sent.message_id === 'string' && sent.message_id ? sent.message_id : null;
  if (messageId) {
    db.prepare('UPDATE collab_gate_hold SET card_message_id = ? WHERE hold_id = ?').run(messageId, hold_id);
    hold.card_message_id = messageId;
  }
  return { ok: true, hold_id, state: 'pending', hold };
}

/** 写人审审计事件（ref_kind='hold'，sign_mode='human_gate'） */
function writeCollabEvent(db, { hold, action, reason_code, nowMs, actorOrgId }) {
  const event_id = newId('evt');
  db.prepare(
    `INSERT INTO collab_event (event_id, ref_kind, ref_id, actor_agent_id, actor_org_id, delegation_id,
         action, sign_mode, on_behalf_of_org_id, detail_json, ts)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    event_id,
    'hold',
    hold.hold_id,
    null,
    actorOrgId ?? null,
    null,
    action,
    'human_gate',
    null,
    JSON.stringify({ reason_code: reason_code ?? null, object_ref: hold.object_ref, action_id: hold.action_id }),
    new Date(nowMs).toISOString()
  );
}

/**
 * 人审决定落库。decision ∈ 'gate_pass' | 'gate_deny'。
 * gate_pass 仅 pending→approved 首击调一次 replayHandoff；approved/consumed 重击返 already 不重放。
 * gate_deny 条件 UPDATE 置 rejected，changes=1 才写 collab_event 并 PATCH 卡（changes=0 不重复副作用）。
 */
export async function decideGateHold(db, { hold_id, consume_token, decision, reason_code, actor_org_id }, deps) {
  const row = getGateHold(db, { hold_id });
  if (!row) return { ok: false, code: 'NOT_FOUND', message: '人审单不存在', state: null, hold: null };
  if (row.state === 'approved' || row.state === 'consumed') {
    // 幂等重击：已决/已消费，不再重放、不再 PATCH
    return { ok: true, already: true, state: row.state, hold_id, hold: row };
  }
  if (row.state !== 'pending') {
    return { ok: false, code: 'STATE_CONFLICT', message: `人审单当前态 ${row.state} 不可决`, state: row.state, hold: row };
  }
  const nowMs = typeof deps?.now === 'function' ? deps.now() : Date.now();
  const decided_at = new Date(nowMs).toISOString();

  if (decision === 'gate_pass') {
    // decided_by 记决定人身份（actor_org_id）；gate_pass 不覆写拒因码 reason_code 列
    const upd = db
      .prepare(
        `UPDATE collab_gate_hold SET state = 'approved', decided_at = ?, decided_by = ?
           WHERE hold_id = ? AND consume_token = ? AND state = 'pending' AND expires_at > ?`
      )
      .run(decided_at, actor_org_id ?? null, hold_id, consume_token, new Date(nowMs).toISOString());
    if (upd.changes !== 1) {
      const fresh = getGateHold(db, { hold_id });
      if (fresh && (fresh.state === 'approved' || fresh.state === 'consumed')) {
        return { ok: true, already: true, state: fresh.state, hold_id, hold: fresh };
      }
      return { ok: false, code: 'STATE_CONFLICT', message: '人审单已过期或并发已决', state: fresh?.state ?? row.state, hold: fresh ?? row };
    }
    const fresh = getGateHold(db, { hold_id });
    const snapshot = JSON.parse(fresh.hold_snapshot_json);
    // 首击成功才调一次重放；重放业务结果原样带回
    const replay = await deps.replayHandoff(snapshot, { approvedHoldId: hold_id });
    return { ok: true, state: 'approved', hold_id, replay, hold: fresh };
  }

  // gate_deny：条件 UPDATE 置 rejected；changes=0 直接返回当前态，不重复写事件 / PATCH。
  // decided_by 记决定人身份（actor_org_id）；非空拒因码写回 reason_code 列，空值不覆写。
  const denyReason = typeof reason_code === 'string' && reason_code ? reason_code : null;
  const upd = denyReason
    ? db
        .prepare(
          `UPDATE collab_gate_hold SET state = 'rejected', decided_at = ?, decided_by = ?, reason_code = ?
             WHERE hold_id = ? AND consume_token = ? AND state = 'pending' AND expires_at > ?`
        )
        .run(decided_at, actor_org_id ?? null, denyReason, hold_id, consume_token, new Date(nowMs).toISOString())
    : db
        .prepare(
          `UPDATE collab_gate_hold SET state = 'rejected', decided_at = ?, decided_by = ?
             WHERE hold_id = ? AND consume_token = ? AND state = 'pending' AND expires_at > ?`
        )
        .run(decided_at, actor_org_id ?? null, hold_id, consume_token, new Date(nowMs).toISOString());
  if (upd.changes !== 1) {
    const fresh = getGateHold(db, { hold_id });
    return { ok: false, code: 'STATE_CONFLICT', message: '人审单已过期或并发已决', state: fresh?.state ?? row.state, hold: fresh ?? row };
  }
  const fresh = getGateHold(db, { hold_id });
  writeCollabEvent(db, { hold: fresh, action: 'gate_deny', reason_code, nowMs, actorOrgId: actor_org_id });
  if (typeof deps?.patchHoldCard === 'function') {
    const { toFeishuCardDone } = await import('../../channel-feishu/src/card.mjs');
    const snapshot = JSON.parse(fresh.hold_snapshot_json);
    await deps.patchHoldCard({
      message_id: fresh.card_message_id,
      card: toFeishuCardDone({
        object_ref: snapshot.object_ref,
        version: snapshot.expected_version,
        outcome: 'reject',
        by: fresh.requester_org_id,
        title: snapshot.summary,
      }),
    });
  }
  return { ok: true, state: 'rejected', hold_id, hold: fresh };
}

/**
 * 重放事务内同步消费人审单（自身不开/提交事务）。
 * 核对 state='approved' 且快照四键一致；CAS 置 consumed，changes=1 返 {ok:true}，否则 STATE_CONFLICT。
 */
export function consumeApprovedHoldInTx(db, { hold_id, snapshot_check, nowMs }) {
  const row = db.prepare('SELECT * FROM collab_gate_hold WHERE hold_id = ?').get(hold_id);
  if (!row || row.state !== 'approved') return { ok: false, code: 'STATE_CONFLICT' };
  let snap;
  try {
    snap = JSON.parse(row.hold_snapshot_json);
  } catch {
    return { ok: false, code: 'STATE_CONFLICT' };
  }
  const same =
    snap.object_ref === snapshot_check.object_ref &&
    snap.action_id === snapshot_check.action_id &&
    snap.to_ref === snapshot_check.to_ref &&
    snap.expected_version === snapshot_check.expected_version;
  if (!same) return { ok: false, code: 'STATE_CONFLICT' };
  const upd = db
    .prepare("UPDATE collab_gate_hold SET state = 'consumed', consumed_at = ? WHERE hold_id = ? AND state = 'approved'")
    .run(new Date(nowMs ?? Date.now()).toISOString(), hold_id);
  if (upd.changes !== 1) return { ok: false, code: 'STATE_CONFLICT' };
  return { ok: true };
}

/**
 * 回调派发入口（C5 以闭包注入 onGateHoldDecision）。
 * ev: { db, ontology, org_id, myDomains, value, now, message_id }。
 * 返回 { status, ok, code, message, extra:{ hold_id, state } }；不抛未捕获异常。
 */
export async function handleGateHoldDecision(ev, deps) {
  const { db, org_id, myDomains, value, now } = ev ?? {};
  const hold_id = value?.hold_id;
  const consume_token = value?.consume_token;
  if (typeof hold_id !== 'string' || !hold_id || typeof consume_token !== 'string' || !consume_token) {
    return { status: 400, ok: false, code: 'INVALID_ARG', message: '人审单标识缺失（hold_id / consume_token）', extra: { hold_id: hold_id ?? null, state: null } };
  }
  const row = getGateHold(db, { hold_id });
  if (!row) {
    return { status: 404, ok: false, code: 'NOT_FOUND', message: '人审单不存在', extra: { hold_id, state: null } };
  }
  if (!myDomains?.has(row.domain_id)) {
    return { status: 403, ok: false, code: 'DOMAIN_MISMATCH', message: '该域不在你的授权范围', extra: { hold_id, state: row.state } };
  }
  const roleSet = rolesOf(db, org_id, row.domain_id);
  if (!roleSet.has('signer') && !roleSet.has('admin')) {
    return { status: 403, ok: false, code: 'PERMISSION_DENIED', message: '需 signer 或 admin 角色才能处理人审单', extra: { hold_id, state: row.state } };
  }
  const r = await decideGateHold(
    db,
    { hold_id, consume_token, decision: value.action, reason_code: null, actor_org_id: org_id ?? null },
    deps
  );
  const status = r.ok ? 200 : (r.code === 'NOT_FOUND' ? 404 : 409);
  return {
    status,
    ok: r.ok,
    code: r.ok ? 'GATE_DECISION_OK' : r.code,
    message: r.ok ? '人审决定已受理' : (r.message ?? '人审处理未通过'),
    extra: { hold_id, state: r.hold?.state ?? row.state },
  };
}
