'use strict';

/**
 * 安全信封只读适配（RP-17 M5 · D9）。
 *
 * 本模块是主仓（bridge）对 s1a 回流闸门安全信封的只读形状闸：
 *  - 信封由 Gate（s1a inbound）生成，主仓只校验形状、不生成业务答案 / 结论；
 *  - 不扩 handoff_record 既有列、不改前序判定语义；信封仅作 nullable 响应字段随回执返回；
 *  - 契约正本：RP-17 M5 契约 §2（与 s1a egress-gate/envelope.js 同构）。
 *
 * 校验 fail-closed：非法信封（缺键 / 类型错 / 含禁含业务字段 / 越界键）一律拒绝，
 * 调用方（lib.handoff）不得把它落进事务或交付面。
 */

/** 信封允许键闭集（CONTRACT §2.1） */
const ENVELOPE_KEYS = new Set([
  'version', 'trace_id', 'tenant', 'verdict', 'safety_class',
  'safe_text', 'refs', 'source', 'seal',
]);

/** 禁含业务答案 / 结论 / 推理字段（CONTRACT §2.2） */
const FORBIDDEN_KEYS = new Set([
  'answer', 'decision', 'conclusion', 'reply', 'reasoning', 'explanation',
  'business_summary', 'action_item', 'follow_up',
]);

const VERDICTS = new Set(['pass', 'blocked']);
const SAFETY_CLASSES = new Set(['clean', 'redacted', 'rejected']);

/**
 * 形状闸。返回 `{ ok:boolean, reason:string }`；reason 固定文案，不回显信封正文。
 * @param {unknown} env
 * @returns {{ ok:boolean, reason:string }}
 */
export function validateEnvelope(env) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    return { ok: false, reason: 'envelope 须为普通对象' };
  }
  for (const key of Object.keys(env)) {
    if (!ENVELOPE_KEYS.has(key)) return { ok: false, reason: `envelope 越界键：${key}` };
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: `envelope 禁含业务答案字段：${key}` };
  }
  if (!Number.isInteger(env.version) || env.version !== 1) {
    return { ok: false, reason: 'envelope.version 须为 1' };
  }
  if (typeof env.trace_id !== 'string' || env.trace_id.trim() === '') {
    return { ok: false, reason: 'envelope.trace_id 须为非空字符串' };
  }
  if (typeof env.tenant !== 'string' || env.tenant.trim() === '') {
    return { ok: false, reason: 'envelope.tenant 须为非空字符串' };
  }
  if (!VERDICTS.has(env.verdict)) return { ok: false, reason: `envelope.verdict 取值非法：${String(env.verdict)}` };
  if (!SAFETY_CLASSES.has(env.safety_class)) {
    return { ok: false, reason: `envelope.safety_class 取值非法：${String(env.safety_class)}` };
  }
  if (env.safe_text !== null && typeof env.safe_text !== 'string') {
    return { ok: false, reason: 'envelope.safe_text 须为字符串或 null' };
  }
  if (env.refs === null || typeof env.refs !== 'object' || Array.isArray(env.refs)) {
    return { ok: false, reason: 'envelope.refs 须为对象' };
  }
  if (env.refs.object_ref !== null && typeof env.refs.object_ref !== 'string') {
    return { ok: false, reason: 'envelope.refs.object_ref 须为字符串或 null' };
  }
  if (typeof env.refs.source !== 'string' || env.refs.source.trim() === '') {
    return { ok: false, reason: 'envelope.refs.source 须为非空字符串' };
  }
  if (env.source !== 'gate-inbound') return { ok: false, reason: 'envelope.source 须为 gate-inbound' };
  if (env.seal === null || typeof env.seal !== 'object' || Array.isArray(env.seal)) {
    return { ok: false, reason: 'envelope.seal 须为对象' };
  }
  if (typeof env.seal.recorded !== 'boolean') return { ok: false, reason: 'envelope.seal.recorded 须为布尔' };
  if (typeof env.seal.code !== 'string') return { ok: false, reason: 'envelope.seal.code 须为字符串' };
  if (env.seal.seq !== null && typeof env.seal.seq !== 'number') {
    return { ok: false, reason: 'envelope.seal.seq 须为数字或 null' };
  }
  return { ok: true, reason: '' };
}

export { ENVELOPE_KEYS, FORBIDDEN_KEYS };
