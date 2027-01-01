// apps/bridge/src/collab-delegation.mjs · Ed25519 授权单验签入库 / 只读校验 / 事务内预算扣减（RP25-C1）
// 口径（执行书 §3.3 / §3.4）：
//   · 载荷 13 字段固定顺序；JSON.stringify 得 UTF-8 字节做 Ed25519 签名/验签；
//   · acceptSignedDelegation 只验签与写 delegation_grant，不执行业务动作；
//   · consumeDelegationInTx 在调用方已开的事务内做原子条件 UPDATE，自身不开/提交事务；
//   · 失败回 { ok:false, code, reason? }，不抛未捕获异常。

import crypto from 'node:crypto';
import fs from 'node:fs';

/** 授权单载荷字段固定顺序（与 collab-contract.json delegation_payload_fields 集合一致） */
export const DELEGATION_PAYLOAD_FIELDS = Object.freeze([
  'delegation_id',
  'issuer_org_id',
  'grantee_agent_id',
  'domain_id',
  'allowed_actions',
  'object_types',
  'budget_total',
  'max_risk_band',
  'max_depth',
  'depth',
  'parent_delegation_id',
  'issued_at',
  'expires_at',
]);

const MAX_BAND = 9;
const MAX_SPEND_DAYS = 30 * 86400 * 1000;

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function codeList(v) {
  if (!Array.isArray(v) || v.length === 0) return null;
  if (!v.every((x) => nonEmptyString(x) && x.length <= 64)) return null;
  return [...new Set(v)];
}

/** 载荷字段约束校验；返 { ok, errors }，errors 为非空字符串数组 */
function validatePayload(payload) {
  const errors = [];
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload 须为普通对象'] };
  }
  const keys = Object.keys(payload);
  if (keys.length !== DELEGATION_PAYLOAD_FIELDS.length) {
    errors.push(`载荷须恰含 ${DELEGATION_PAYLOAD_FIELDS.length} 个字段`);
  }
  for (const f of DELEGATION_PAYLOAD_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(payload, f)) errors.push(`缺字段 ${f}`);
  }
  if (!nonEmptyString(payload.delegation_id)) errors.push('delegation_id 须为非空字符串');
  if (!nonEmptyString(payload.issuer_org_id)) errors.push('issuer_org_id 须为非空字符串');
  if (!nonEmptyString(payload.grantee_agent_id)) errors.push('grantee_agent_id 须为非空字符串');
  if (!nonEmptyString(payload.domain_id)) errors.push('domain_id 须为非空字符串');
  if (!codeList(payload.allowed_actions)) errors.push('allowed_actions 须为非空字符串数组（元素 ≤64 字）');
  if (!codeList(payload.object_types)) errors.push('object_types 须为非空字符串数组（元素 ≤64 字）');
  if (!Number.isSafeInteger(payload.budget_total) || payload.budget_total < 0) errors.push('budget_total 须为 ≥0 安全整数');
  if (!Number.isInteger(payload.max_risk_band) || payload.max_risk_band < 0 || payload.max_risk_band > MAX_BAND) {
    errors.push('max_risk_band 须为 0..9 整数');
  }
  if (!Number.isInteger(payload.max_depth) || payload.max_depth < 0) errors.push('max_depth 须为 ≥0 整数');
  if (!Number.isInteger(payload.depth) || payload.depth < 0) errors.push('depth 须为 ≥0 整数');
  if (payload.parent_delegation_id !== null && !nonEmptyString(payload.parent_delegation_id)) {
    errors.push('parent_delegation_id 须为字符串或 null');
  }
  const issuedMs = Date.parse(payload.issued_at);
  const expiresMs = Date.parse(payload.expires_at);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    errors.push('issued_at / expires_at 须为 ISO 时间字符串');
  } else {
    if (!(expiresMs > issuedMs)) errors.push('expires_at 须晚于 issued_at');
    if (expiresMs - issuedMs > MAX_SPEND_DAYS) errors.push('授权有效期不得超过 30 天');
  }
  return { ok: errors.length === 0, errors };
}

/** 按固定字段顺序重建载荷对象（保证序列化键序与签名口径一致） */
function orderedPayload(payload) {
  const out = {};
  for (const f of DELEGATION_PAYLOAD_FIELDS) out[f] = payload[f];
  return out;
}

/** 从 env.STATION_DELEGATION_PUBKEY_FILE 读 PEM 公钥；缺失文件/未配置返 null（调用方 fail-closed） */
export function loadDelegationPublicKey(env = process.env) {
  const file = env?.STATION_DELEGATION_PUBKEY_FILE;
  if (!nonEmptyString(file)) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function verifySignature(payloadObj, signatureB64, publicKeyPem) {
  const data = Buffer.from(JSON.stringify(orderedPayload(payloadObj)), 'utf8');
  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: publicKeyPem, format: 'pem' });
  } catch {
    return false;
  }
  const sigBuffer = Buffer.from(String(signatureB64 ?? ''), 'base64');
  if (sigBuffer.length === 0) return false;
  try {
    return crypto.verify(null, data, publicKey, sigBuffer);
  } catch {
    return false;
  }
}

function subset(childList, parentList) {
  return childList.every((x) => parentList.includes(x));
}

/**
 * 验签并落库一张授权单。opts 必含 { publicKeyPem, actor_org_id }。
 * 只验签与写 delegation_grant，不执行业务动作。
 */
export function acceptSignedDelegation(db, { payload, signature } = {}, opts = {}) {
  const { publicKeyPem, actor_org_id } = opts;
  if (!nonEmptyString(publicKeyPem)) return fail('INVALID_ARG', 'opts.publicKeyPem 为必填');
  if (!nonEmptyString(actor_org_id)) return fail('INVALID_ARG', 'opts.actor_org_id 为必填');
  let payloadObj = payload;
  if (typeof payload === 'string') {
    try {
      payloadObj = JSON.parse(payload);
    } catch {
      return fail('INVALID_ARG', 'payload 不是合法 JSON');
    }
  }
  const check = validatePayload(payloadObj);
  if (!check.ok) return fail('INVALID_ARG', check.errors.join('；'));
  if (Date.parse(payloadObj.expires_at) <= Date.now()) {
    return fail('PERMISSION_DENIED', '授权单已过期');
  }

  if (!verifySignature(payloadObj, signature, publicKeyPem)) {
    return fail('PERMISSION_DENIED', '授权单验签失败');
  }

  const now = Date.now();
  const parentId = payloadObj.parent_delegation_id;
  if (parentId !== null) {
    const parent = db.prepare('SELECT * FROM delegation_grant WHERE delegation_id = ?').get(parentId);
    if (!parent || parent.status !== 'active' || Date.parse(parent.expires_at) <= now) {
      return fail('PERMISSION_DENIED', '父授权单不存在、已撤销或已过期');
    }
    if (payloadObj.depth !== parent.depth + 1 || payloadObj.depth > parent.max_depth) {
      return fail('PERMISSION_DENIED', '转委托深度越界');
    }
    if (!subset(payloadObj.allowed_actions, JSON.parse(parent.allowed_actions_json))) {
      return fail('PERMISSION_DENIED', '转委托动作超出父单范围');
    }
    if (!subset(payloadObj.object_types, JSON.parse(parent.object_types_json))) {
      return fail('PERMISSION_DENIED', '转委托对象类型超出父单范围');
    }
    if (payloadObj.budget_total > parent.budget_total - parent.budget_used) {
      return fail('PERMISSION_DENIED', '转委托预算超出父单剩余额度');
    }
    if (payloadObj.max_risk_band > parent.max_risk_band) {
      return fail('PERMISSION_DENIED', '转委托风险档超出父单上限');
    }
  } else if (payloadObj.depth !== 0) {
    return fail('INVALID_ARG', 'root 授权单 depth 须为 0');
  }

  const payloadStr = JSON.stringify(orderedPayload(payloadObj));
  const digest = crypto.createHash('sha256').update(payloadStr, 'utf8').digest('hex');
  const actionJson = JSON.stringify(codeList(payloadObj.allowed_actions));
  const typeJson = JSON.stringify(codeList(payloadObj.object_types));

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO delegation_grant
         (delegation_id, issuer_org_id, grantee_agent_id, domain_id, allowed_actions_json, object_types_json,
          budget_total, budget_used, max_risk_band, max_depth, depth, parent_delegation_id, expires_at,
          status, payload_digest, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'active', ?, ?)`
    ).run(
      payloadObj.delegation_id,
      payloadObj.issuer_org_id,
      payloadObj.grantee_agent_id,
      payloadObj.domain_id,
      actionJson,
      typeJson,
      payloadObj.budget_total,
      payloadObj.max_risk_band,
      payloadObj.max_depth,
      payloadObj.depth,
      parentId,
      payloadObj.expires_at,
      digest,
      String(signature)
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    if (e?.message?.includes('UNIQUE')) return fail('STATE_CONFLICT', 'delegation_id 已存在');
    return fail('INTERNAL', '授权单落库失败');
  }
  return { ok: true, delegation_id: payloadObj.delegation_id };
}

function rowStillUsable(row, now) {
  if (!row) return { ok: false, code: 'NOT_FOUND', reason: '授权单不存在' };
  if (row.status !== 'active') return { ok: false, code: 'STATE_CONFLICT', reason: `授权单状态 ${row.status}` };
  if (Date.parse(row.expires_at) <= now) return { ok: false, code: 'STATE_CONFLICT', reason: '授权单已过期' };
  return { ok: true };
}

/** 只读校验：不扣预算、不改行状态。 */
export function verifyDelegation(db, { delegation_id: delegationId, grantee_agent_id: granteeId, action_id: actionId, object_type: objectType, cost_units: costUnits, risk_band: riskBand, depth } = {}) {
  if (!nonEmptyString(delegationId)) return fail('INVALID_ARG', 'delegation_id 须为非空字符串');
  const row = db.prepare('SELECT * FROM delegation_grant WHERE delegation_id = ?').get(delegationId);
  const alive = rowStillUsable(row, Date.now());
  if (!alive.ok) return fail(alive.code, '授权单不可用', { reason: alive.reason });
  if (nonEmptyString(granteeId) && row.grantee_agent_id !== granteeId) {
    return fail('PERMISSION_DENIED', '受托 Agent 与授权单不符');
  }
  const actions = JSON.parse(row.allowed_actions_json);
  const types = JSON.parse(row.object_types_json);
  if (nonEmptyString(actionId) && !actions.includes(actionId)) return fail('PERMISSION_DENIED', '动作不在授权范围内');
  if (nonEmptyString(objectType) && !types.includes(objectType)) return fail('PERMISSION_DENIED', '对象类型不在授权范围内');
  if (Number.isSafeInteger(costUnits) && costUnits > row.budget_total - row.budget_used) {
    return fail('PERMISSION_DENIED', '预算不足', { reason: 'delegation budget exceeded' });
  }
  if (Number.isInteger(riskBand) && riskBand > row.max_risk_band) return fail('PERMISSION_DENIED', '风险档超出授权上限');
  if (Number.isInteger(depth) && depth > row.max_depth) return fail('PERMISSION_DENIED', '深度超出授权上限');
  return { ok: true, delegation_id: row.delegation_id };
}

/**
 * 事务内原子条件扣减预算；调用方须已开 BEGIN IMMEDIATE，本函数不开/提交事务。
 */
export function consumeDelegationInTx(db, { delegation_id: delegationId, grantee_agent_id: granteeId, action_id: actionId, object_type: objectType, cost_units: costUnits, risk_band: riskBand, depth } = {}) {
  if (!nonEmptyString(delegationId)) return fail('INVALID_ARG', 'delegation_id 须为非空字符串');
  if (!Number.isSafeInteger(costUnits) || costUnits < 0) return fail('INVALID_ARG', 'cost_units 须为 ≥0 安全整数');
  const row = db.prepare('SELECT * FROM delegation_grant WHERE delegation_id = ?').get(delegationId);
  const alive = rowStillUsable(row, Date.now());
  if (!alive.ok) return fail(alive.code, '授权单不可用', { reason: alive.reason });
  if (nonEmptyString(granteeId) && row.grantee_agent_id !== granteeId) {
    return fail('PERMISSION_DENIED', '受托 Agent 与授权单不符');
  }
  const actions = JSON.parse(row.allowed_actions_json);
  const types = JSON.parse(row.object_types_json);
  if (nonEmptyString(actionId) && !actions.includes(actionId)) return fail('PERMISSION_DENIED', '动作不在授权范围内');
  if (nonEmptyString(objectType) && !types.includes(objectType)) return fail('PERMISSION_DENIED', '对象类型不在授权范围内');
  if (Number.isInteger(riskBand) && riskBand > row.max_risk_band) return fail('PERMISSION_DENIED', '风险档超出授权上限');
  if (Number.isInteger(depth) && depth > row.max_depth) return fail('PERMISSION_DENIED', '深度超出授权上限');

  const res = db
    .prepare(
      `UPDATE delegation_grant
         SET budget_used = budget_used + ?
       WHERE delegation_id = ? AND status = 'active'
         AND budget_used + ? <= budget_total`
    )
    .run(costUnits, delegationId, costUnits);
  if (res.changes === 1) {
    const after = db.prepare('SELECT budget_used FROM delegation_grant WHERE delegation_id = ?').get(delegationId);
    return { ok: true, delegation_id: delegationId, budget_used: after.budget_used };
  }
  return fail('PERMISSION_DENIED', '预算不足', { reason: 'delegation budget exceeded' });
}

/** 撤销一张 active 授权单（幂等语义：仅 active 可转 revoked）。 */
export function revokeDelegation(db, { delegation_id: delegationId } = {}, ctx = {}) {
  if (!nonEmptyString(delegationId)) return fail('INVALID_ARG', 'delegation_id 须为非空字符串');
  const row = db.prepare('SELECT status FROM delegation_grant WHERE delegation_id = ?').get(delegationId);
  if (!row) return fail('NOT_FOUND', '授权单不存在');
  if (row.status !== 'active') return fail('STATE_CONFLICT', `授权单状态 ${row.status}，不可撤销`);
  db.prepare("UPDATE delegation_grant SET status = 'revoked' WHERE delegation_id = ? AND status = 'active'").run(delegationId);
  return { ok: true, delegation_id: delegationId };
}

/** 按受托 Agent 列出授权单（按签发时间倒序）。 */
export function listDelegations(db, { agent_id: agentId } = {}, ctx = {}) {
  if (!nonEmptyString(agentId)) return fail('INVALID_ARG', 'agent_id 须为非空字符串');
  const rows = db
    .prepare('SELECT * FROM delegation_grant WHERE grantee_agent_id = ? ORDER BY expires_at DESC, delegation_id ASC')
    .all(agentId);
  const items = rows.map((r) => ({
    delegation_id: r.delegation_id,
    issuer_org_id: r.issuer_org_id,
    grantee_agent_id: r.grantee_agent_id,
    domain_id: r.domain_id,
    allowed_actions: JSON.parse(r.allowed_actions_json),
    object_types: JSON.parse(r.object_types_json),
    budget_total: r.budget_total,
    budget_used: r.budget_used,
    max_risk_band: r.max_risk_band,
    max_depth: r.max_depth,
    depth: r.depth,
    parent_delegation_id: r.parent_delegation_id,
    expires_at: r.expires_at,
    status: r.status,
  }));
  return { ok: true, items };
}
