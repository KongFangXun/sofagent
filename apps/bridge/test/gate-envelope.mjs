// apps/bridge/test/gate-envelope.mjs · RP-17 M5 · D9 安全信封只读形状闸复验（零第三方依赖）
// 契约正本：RP-17 M5 契约 §2。覆盖：
//   · 合规信封通过；越界键 / 禁含业务答案字段 / 类型错 / 取值非法 一律拒绝（fail-closed）；
//   · 信封键闭集与业务答案字段集不相交；主仓不生成业务答案，只做形状适配。
// 跑法：node apps/bridge/test/gate-envelope.mjs  退出码 0 = 全绿

import assert from 'node:assert/strict';
import { validateEnvelope, ENVELOPE_KEYS, FORBIDDEN_KEYS } from '../src/gate-envelope.mjs';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

function goodEnvelope(over = {}) {
  return {
    version: 1,
    trace_id: 'gtrace-m5-main-0001',
    tenant: 'synthetic-tenant',
    verdict: 'pass',
    safety_class: 'clean',
    safe_text: '三条待办见占位记录。',
    refs: { object_ref: null, source: 'gate-inbound' },
    source: 'gate-inbound',
    seal: { recorded: true, code: 'ok', seq: 7 },
    ...over,
  };
}

check('合规信封 ⇒ validateEnvelope.ok=true', () => {
  assert.equal(validateEnvelope(goodEnvelope()).ok, true);
});

check('禁含业务答案字段（answer / decision / conclusion / reply）⇒ 拒绝', () => {
  for (const key of ['answer', 'decision', 'conclusion', 'reply', 'reasoning']) {
    const v = validateEnvelope(goodEnvelope({ [key]: '业务结论' }));
    assert.equal(v.ok, false, key);
    assert.ok(v.reason.includes(key));
  }
});

check('越界键 ⇒ 拒绝；闭集外键不进交付面', () => {
  const v = validateEnvelope(goodEnvelope({ extra_key: 1 }));
  assert.equal(v.ok, false);
  assert.ok(v.reason.includes('越界键'));
});

check('类型反例：safe_text 非字符串/null、refs 非对象、seal.recorded 非布尔 ⇒ 拒绝', () => {
  assert.equal(validateEnvelope(goodEnvelope({ safe_text: 42 })).ok, false);
  assert.equal(validateEnvelope(goodEnvelope({ refs: 'x' })).ok, false);
  assert.equal(validateEnvelope(goodEnvelope({ seal: { recorded: 'yes', code: 'ok', seq: null } })).ok, false);
  assert.equal(validateEnvelope(goodEnvelope({ refs: { object_ref: 7, source: 'gate-inbound' } })).ok, false);
});

check('取值非法：verdict / safety_class / source 闭集外 ⇒ 拒绝', () => {
  assert.equal(validateEnvelope(goodEnvelope({ verdict: 'decision' })).ok, false);
  assert.equal(validateEnvelope(goodEnvelope({ safety_class: 'leaked' })).ok, false);
  assert.equal(validateEnvelope(goodEnvelope({ source: 'worker' })).ok, false);
});

check('非对象入参（null / 数组 / 字符串 / 数字）⇒ 拒绝', () => {
  for (const bad of [null, [], 'env', 42, undefined]) {
    assert.equal(validateEnvelope(bad).ok, false, JSON.stringify(bad));
  }
});

check('键闭集与禁含字段集不相交（D9：信封不含业务答案位）', () => {
  for (const key of FORBIDDEN_KEYS) assert.ok(!ENVELOPE_KEYS.has(key), `闭集误含 ${key}`);
});

check('安全文本可为 null（无面向交付文本件）；seal.seq 可为 null', () => {
  const v = validateEnvelope(goodEnvelope({ safe_text: null, seal: { recorded: true, code: 'ok', seq: null } }));
  assert.equal(v.ok, true);
});

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
