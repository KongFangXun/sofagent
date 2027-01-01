// apps/bridge/src/collab-reconcile.mjs · 协同主单只读双账对拍（RP-28 P3）
// 口径（执行书 §2 P3 / §6）：
//   · 纯只读 SELECT：不开事务、不写库、不抛未捕获异常；任何异常回 { ok:false, code:'INTERNAL' }；
//   · ACL 同 getCollabOrder：ctx.owner_org_id / domain_id 须为非空字符串，否则 PERMISSION_DENIED；
//     collab_id 须为非空字符串，否则 INVALID_ARG；行不存在或调用方 org 既非 creator_org_id 也非
//     assignee_org_id → NOT_FOUND（单据不存在，同形防探测）；
//   · 投影常量 ORDER_FIELDS（25 键）/ EVENT_FIELDS（11 键）；行键缺省统一 null；
//   · digest = sha256(canonicalJson(...))：对象键按 UTF-16 码元序排序、数组保序、无多余空白；
//   · consistent = event_count ≥ 1 且 event_count === version。

import crypto from 'node:crypto';

/** 订单账投影固定 25 键（缺省统一 null，不回数据库多余列） */
const ORDER_FIELDS = Object.freeze([
  'collab_id', 'object_ref', 'domain_id', 'offer_type', 'request_id', 'from_agent_id',
  'to_agent_id', 'to_capability', 'creator_org_id', 'assignee_org_id', 'verifier_agent_id',
  'state', 'title', 'summary', 'spec_json', 'result_artifacts_json', 'delegation_id',
  'round', 'max_rounds', 'deadline_at', 'budget_total', 'budget_used', 'version',
  'created_at', 'updated_at',
]);

/** 事件账投影固定 11 键（缺省统一 null） */
const EVENT_FIELDS = Object.freeze([
  'event_id', 'ref_kind', 'ref_id', 'actor_agent_id', 'actor_org_id', 'delegation_id',
  'action', 'sign_mode', 'on_behalf_of_org_id', 'detail_json', 'ts',
]);

function fail(code, reason) {
  return { ok: false, code, reason };
}

/** 规范 JSON：对象键按 UTF-16 码元序排序、数组保序、无多余空白；undefined 不出现于投影后对象 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** sha256 摘要：`sha256:` + 64 位小写十六进制 */
function digestOf(value) {
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')}`;
}

function project(row, fields) {
  const out = {};
  for (const k of fields) out[k] = row[k] === undefined || row[k] === null ? null : row[k];
  return out;
}

/**
 * 只读对拍：回订单账 / 事件账摘要与一致性判定，不写库。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} arg { collab_id }
 * @param {object} ctx { owner_org_id, domain_id }
 * @returns {object} ok 回执或失败回执（code/reason）
 */
export function reconcileCollabOrder(db, { collab_id } = {}, ctx) {
  try {
    if (!ctx || typeof ctx !== 'object') return fail('PERMISSION_DENIED', '缺少调用方身份');
    if (typeof ctx.owner_org_id !== 'string' || ctx.owner_org_id.trim() === '') {
      return fail('PERMISSION_DENIED', '调用方归属组织为空');
    }
    if (typeof ctx.domain_id !== 'string' || ctx.domain_id.trim() === '') {
      return fail('PERMISSION_DENIED', '调用方域为空');
    }
    // 形状闸：缺键/空串/非字符串回 INVALID_ARG，不把 undefined 绑进 SQLite 占位符
    if (typeof collab_id !== 'string' || collab_id.trim() === '') {
      return fail('INVALID_ARG', 'collab_id 须为非空字符串');
    }

    const row = db.prepare('SELECT * FROM collab_order WHERE collab_id = ?').get(collab_id);
    if (!row) return fail('NOT_FOUND', '单据不存在');
    if (row.creator_org_id !== ctx.owner_org_id && row.assignee_org_id !== ctx.owner_org_id) {
      return fail('NOT_FOUND', '单据不存在');
    }

    const eventCols = EVENT_FIELDS.join(', ');
    const eventRows = db
      .prepare(
        `SELECT ${eventCols} FROM collab_event WHERE ref_kind = 'offer' AND ref_id = ? ORDER BY ts ASC, event_id ASC`
      )
      .all(collab_id);

    const order = project(row, ORDER_FIELDS);
    const events = eventRows.map((e) => project(e, EVENT_FIELDS));

    const orderDigest = digestOf(order);
    const eventDigest = digestOf(events);
    const digest = digestOf({ order, events });
    const consistent = events.length >= 1 && events.length === order.version;

    return {
      ok: true,
      collab_id: row.collab_id,
      viewer_org_id: ctx.owner_org_id,
      viewer_role: row.creator_org_id === ctx.owner_org_id ? 'creator' : 'assignee',
      state: order.state,
      version: order.version,
      event_count: events.length,
      order_digest: orderDigest,
      event_digest: eventDigest,
      digest,
      consistent,
    };
  } catch (e) {
    return fail('INTERNAL', '对拍读取失败');
  }
}
