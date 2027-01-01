// apps/bridge/src/collab-contract.mjs · 协同契约纯函数校验与状态机/角色矩阵查询
// 口径：
//   · 契约本体求值位在 ontology/collab-contract.json；本件只做纯函数校验与闭集查询，不抛未捕获异常。
//   · 非法类型 / 缺键 / 集合不符均返回 { ok:false, errors:[非空字符串] }，不抛异常。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_PATH = path.resolve(HERE, '../../../ontology/collab-contract.json');

const EXPECTED_ROLES = ['delegator', 'assignee', 'verifier', 'org_member'];
const EXPECTED_OFFER_STATES = ['offered', 'accepted', 'delivered', 'closed', 'rejected_final', 'expired', 'cancelled'];
const EXPECTED_SUBTASK_STATES = ['open', 'assigned', 'working', 'delivered', 'accepted', 'rejected', 'cancelled'];
const OFFER_ACTIONS = ['accept', 'submit_result', 'accept_result', 'reject_result'];
const SUBTASK_ACTIONS = ['assign', 'start', 'deliver', 'accept_sub', 'reject_sub'];
const EXPECTED_ACTIONS = [...OFFER_ACTIONS, ...SUBTASK_ACTIONS];
const EXPECTED_REASON_CODES = ['TESTS_FAIL', 'REVIEW_FAIL', 'DOC_DRIFT', 'SCOPE_OUT', 'WIRING_UNREG', 'ONTO_CONFLICT', 'NEED_PROOF', 'SIGNER_REJECTED'];
const EXPECTED_PAYLOAD_FIELDS = ['delegation_id', 'issuer_org_id', 'grantee_agent_id', 'domain_id', 'allowed_actions', 'object_types', 'budget_total', 'max_risk_band', 'max_depth', 'depth', 'parent_delegation_id', 'issued_at', 'expires_at'];

let cachedContract = null;

/** 读默认（或显式指定）契约 JSON 并解析为对象 */
export function loadCollabContract(pathOverride) {
  const file = typeof pathOverride === 'string' && pathOverride ? pathOverride : DEFAULT_CONTRACT_PATH;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function defaultContract() {
  if (cachedContract === null) cachedContract = loadCollabContract();
  return cachedContract;
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function setEquals(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sa = new Set(a);
  return b.length === sa.size && b.every((x) => sa.has(x));
}

/**
 * 校验契约对象闭集与结构。
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateCollabContract(doc) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return { ok: false, errors: ['契约须为普通对象（非 null、非数组）'] };
  }

  if (doc.contract_version !== '1') errors.push('contract_version 须为 "1"');
  if (!setEquals(doc.roles, EXPECTED_ROLES)) errors.push(`roles 集合须恰为 ${EXPECTED_ROLES.join('/')}`);
  if (!setEquals(doc.offer_states, EXPECTED_OFFER_STATES)) errors.push('offer_states 集合与闭集不符');
  if (!setEquals(doc.subtask_states, EXPECTED_SUBTASK_STATES)) errors.push('subtask_states 集合与闭集不符');
  if (doc.terminal_on_round_exceeded !== 'rejected_final') errors.push('terminal_on_round_exceeded 须为 "rejected_final"');
  if (doc.subtask_initial_state !== 'assigned') errors.push('subtask_initial_state 须为 "assigned"');

  const offerTransitions = doc.offer_transitions;
  if (!isPlainObject(offerTransitions)) {
    errors.push('offer_transitions 须为普通对象');
  } else {
    const keys = Object.keys(offerTransitions);
    if (!setEquals(keys, OFFER_ACTIONS)) errors.push(`offer_transitions 键集合须恰为 ${OFFER_ACTIONS.join('/')}`);
    for (const action of OFFER_ACTIONS) {
      const t = offerTransitions[action];
      if (!isPlainObject(t)) {
        errors.push(`offer_transitions.${action} 须为普通对象`);
        continue;
      }
      if (!Array.isArray(t.from) || t.from.length === 0 || !t.from.every((s) => EXPECTED_OFFER_STATES.includes(s))) {
        errors.push(`offer_transitions.${action}.from 须为 offer_states 非空子集`);
      }
      if (!EXPECTED_OFFER_STATES.includes(t.to)) errors.push(`offer_transitions.${action}.to 须属于 offer_states`);
      if (!Array.isArray(t.roles) || t.roles.length === 0 || !t.roles.every((r) => EXPECTED_ROLES.includes(r))) {
        errors.push(`offer_transitions.${action}.roles 须为非空角色子集`);
      }
    }
  }

  const subtaskTransitions = doc.subtask_transitions;
  if (!isPlainObject(subtaskTransitions)) {
    errors.push('subtask_transitions 须为普通对象');
  } else {
    const keys = Object.keys(subtaskTransitions);
    if (!setEquals(keys, SUBTASK_ACTIONS)) errors.push(`subtask_transitions 键集合须恰为 ${SUBTASK_ACTIONS.join('/')}`);
    for (const action of SUBTASK_ACTIONS) {
      const t = subtaskTransitions[action];
      if (!isPlainObject(t)) {
        errors.push(`subtask_transitions.${action} 须为普通对象`);
        continue;
      }
      if (!Array.isArray(t.from) || t.from.length === 0 || !t.from.every((s) => EXPECTED_SUBTASK_STATES.includes(s))) {
        errors.push(`subtask_transitions.${action}.from 须为 subtask_states 非空子集`);
      }
      if (!EXPECTED_SUBTASK_STATES.includes(t.to)) errors.push(`subtask_transitions.${action}.to 须属于 subtask_states`);
    }
  }

  const roleActions = doc.role_actions;
  if (!isPlainObject(roleActions)) {
    errors.push('role_actions 须为普通对象');
  } else {
    const keys = Object.keys(roleActions);
    if (!setEquals(keys, EXPECTED_ACTIONS)) errors.push(`role_actions 键集合须恰为 ${EXPECTED_ACTIONS.join('/')}`);
    for (const action of EXPECTED_ACTIONS) {
      const roles = roleActions[action];
      if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => EXPECTED_ROLES.includes(r))) {
        errors.push(`role_actions.${action} 须为非空角色子集`);
      }
    }
  }

  if (!Array.isArray(doc.reason_codes) || doc.reason_codes.length !== EXPECTED_REASON_CODES.length || !setEquals(doc.reason_codes, EXPECTED_REASON_CODES)) {
    errors.push('reason_codes 须为长度恰 8 且集合恰为闭集的数组');
  }
  if (!Array.isArray(doc.delegation_payload_fields) || doc.delegation_payload_fields.length !== EXPECTED_PAYLOAD_FIELDS.length || !setEquals(doc.delegation_payload_fields, EXPECTED_PAYLOAD_FIELDS)) {
    errors.push('delegation_payload_fields 须为长度恰 13 且集合恰为 13 字段名的数组');
  }

  return { ok: errors.length === 0, errors };
}

/** 状态机转移查询：kind ∈ offer/subtask；action 键存在且 fromState 在 from 数组内返 true */
export function canTransition(kind, fromState, action) {
  const contract = defaultContract();
  const table = kind === 'offer' ? contract.offer_transitions : kind === 'subtask' ? contract.subtask_transitions : null;
  if (!table || typeof action !== 'string') return false;
  const t = table[action];
  if (!isPlainObject(t) || !Array.isArray(t.from)) return false;
  return t.from.includes(fromState);
}

/** 角色-动作矩阵查询：role_actions[action] 数组含 role 返 true */
export function canActorDo(role, action) {
  const contract = defaultContract();
  const roles = contract.role_actions?.[action];
  return Array.isArray(roles) && roles.includes(role);
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function artifactHasControlChar(uri) {
  for (const ch of String(uri)) {
    const cp = ch.codePointAt(0);
    if (cp < 32 || cp === 127) return true;
  }
  return false;
}

/** 产物清单校验：空数组合法；每项须为普通对象，kind/uri/sha256/size_bytes 形状合规 */
export function validateArtifacts(artifacts) {
  const errors = [];
  if (!Array.isArray(artifacts)) return { ok: false, errors: ['artifacts 须为数组'] };

  artifacts.forEach((a, i) => {
    const where = `artifacts[${i}]`;
    if (!isPlainObject(a)) {
      errors.push(`${where} 须为普通非 null 非数组对象`);
      return;
    }
    if (typeof a.kind !== 'string' || a.kind.length < 1 || a.kind.length > 32) {
      errors.push(`${where}.kind 须为 1..32 字字符串`);
    }
    if (typeof a.uri !== 'string' || a.uri.length < 1 || a.uri.length > 500 || artifactHasControlChar(a.uri)) {
      errors.push(`${where}.uri 须为 1..500 字且不含控制字符的字符串`);
    }
    if (typeof a.sha256 !== 'string' || !SHA256_RE.test(a.sha256)) {
      errors.push(`${where}.sha256 须为 64 位小写十六进制串`);
    }
    if (!Number.isSafeInteger(a.size_bytes) || a.size_bytes < 0) {
      errors.push(`${where}.size_bytes 须为 ≥0 安全整数`);
    }
  });

  return { ok: errors.length === 0, errors };
}

/** 验收规格校验：checks 1..20 条非空 ≤200 字串，max_rounds 1..5 整数 */
export function validateAcceptanceSpec(spec) {
  const errors = [];
  if (!isPlainObject(spec)) return { ok: false, errors: ['spec 须为普通非 null 非数组对象'] };

  if (!Array.isArray(spec.checks) || spec.checks.length < 1 || spec.checks.length > 20) {
    errors.push('checks 须为长度 1..20 的数组');
  } else {
    spec.checks.forEach((c, i) => {
      if (typeof c !== 'string' || c.trim().length === 0 || c.trim().length > 200) {
        errors.push(`checks[${i}] 须为去空白后非空且 ≤200 字的字符串`);
      }
    });
  }
  if (!Number.isInteger(spec.max_rounds) || spec.max_rounds < 1 || spec.max_rounds > 5) {
    errors.push('max_rounds 须为 1..5 整数');
  }

  return { ok: errors.length === 0, errors };
}
