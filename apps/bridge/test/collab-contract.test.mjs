// apps/bridge/test/collab-contract.test.mjs · 协同契约闭集、状态机、角色矩阵与产物/规格校验
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  loadCollabContract,
  validateCollabContract,
  canTransition,
  canActorDo,
  validateArtifacts,
  validateAcceptanceSpec,
} from '../src/collab-contract.mjs';

const clone = () => structuredClone(loadCollabContract());

test('1. 默认契约本体校验通过：ok 且 errors 为空', () => {
  const r = validateCollabContract(loadCollabContract());
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
});

test('2. offer 状态机：offered --accept--> accepted 可转，delivered --accept--> 不可转', () => {
  assert.equal(canTransition('offer', 'offered', 'accept'), true);
  assert.equal(canTransition('offer', 'delivered', 'accept'), false);
});

test('3. subtask 状态机：assigned --start--> working 可转，open --start--> 不可转', () => {
  assert.equal(canTransition('subtask', 'assigned', 'start'), true);
  assert.equal(canTransition('subtask', 'open', 'start'), false);
});

test('4. 角色矩阵：assignee 不可 accept_result，delegator 可，org_member 不可 accept', () => {
  assert.equal(canActorDo('assignee', 'accept_result'), false);
  assert.equal(canActorDo('delegator', 'accept_result'), true);
  assert.equal(canActorDo('org_member', 'accept'), false);
});

test('5. 合法副本校验通过；subtask_transitions.start.to 改为 bogus_state 后校验失败（子任务查 to 闭集、不查 roles）', () => {
  const doc = clone();
  assert.equal(validateCollabContract(doc).ok, true);
  doc.subtask_transitions.start.to = 'bogus_state';
  assert.equal(validateCollabContract(doc).ok, false);
});

test('6. reason_codes 追加 BOGUS_CODE 成为长度 9 数组后校验失败', () => {
  const doc = clone();
  doc.reason_codes.push('BOGUS_CODE');
  assert.equal(validateCollabContract(doc).ok, false);
});

test('7. reason_codes 把 TESTS_FAIL 替换为 BOGUS_CODE（仍长度 8 但集合不同）后校验失败', () => {
  const doc = clone();
  const idx = doc.reason_codes.indexOf('TESTS_FAIL');
  doc.reason_codes[idx] = 'BOGUS_CODE';
  assert.equal(validateCollabContract(doc).ok, false);
});

test('8. delegation_payload_fields 删 budget_total（长度 12）失败；替换为 bogus_field（长度仍 13）失败', () => {
  const doc = clone();
  doc.delegation_payload_fields = doc.delegation_payload_fields.filter((f) => f !== 'budget_total');
  assert.equal(validateCollabContract(doc).ok, false);

  const doc2 = clone();
  const idx = doc2.delegation_payload_fields.indexOf('budget_total');
  doc2.delegation_payload_fields[idx] = 'bogus_field';
  assert.equal(validateCollabContract(doc2).ok, false);
});

test('9. validateArtifacts：合法数组与空数组合法；sha256 非法、uri 含换行、size_bytes 为负、整体传 {} 均失败', () => {
  const legal = [{ kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: 10 }];
  assert.equal(validateArtifacts(legal).ok, true);
  assert.equal(validateArtifacts([]).ok, true);

  assert.equal(validateArtifacts([{ kind: 'file', uri: 'src/a.mjs', sha256: 'zz', size_bytes: 10 }]).ok, false);
  assert.equal(validateArtifacts([{ kind: 'file', uri: 'src/a\n.mjs', sha256: 'a'.repeat(64), size_bytes: 10 }]).ok, false);
  assert.equal(validateArtifacts([{ kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: -1 }]).ok, false);
  assert.equal(validateArtifacts({}).ok, false);
});

test('10. validateAcceptanceSpec：合法规格通过；max_rounds 0 / 6、checks 空数组均失败', () => {
  assert.equal(validateAcceptanceSpec({ checks: ['测试通过'], max_rounds: 3 }).ok, true);
  assert.equal(validateAcceptanceSpec({ checks: ['测试通过'], max_rounds: 0 }).ok, false);
  assert.equal(validateAcceptanceSpec({ checks: ['测试通过'], max_rounds: 6 }).ok, false);
  assert.equal(validateAcceptanceSpec({ checks: [], max_rounds: 3 }).ok, false);
});

test('11. validateCollabContract(null) 与 ({}) 不抛异常且返回 ok:false、errors 非空', () => {
  for (const bad of [null, {}]) {
    let r;
    assert.doesNotThrow(() => { r = validateCollabContract(bad); });
    assert.equal(r.ok, false);
    assert.ok(r.errors.length >= 1);
  }
});

test('12. 非法 kind 与非法角色查询均返 false', () => {
  assert.equal(canTransition('bogus_kind', 'offered', 'accept'), false);
  assert.equal(canActorDo('bogus_role', 'accept'), false);
});
