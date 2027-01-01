import test from 'node:test';
import assert from 'node:assert/strict';
const { isLedgerCardValue } = await import('../src/forward.mjs');

test('isLedgerCardValue: 主仓信封带非空 nonce 放行转发', () => {
  assert.equal(isLedgerCardValue({ action: 'sign', nonce: 'nc_abc123', params: {} }), true);
});

test('isLedgerCardValue: 无 nonce 的演示卡 / DSH 原生 action 按钮一律不转发', () => {
  assert.equal(isLedgerCardValue({ source: 'superagent', action: 'approve', ticket: '8562' }), false);
  assert.equal(isLedgerCardValue({ action: 'approve' }), false);
  assert.equal(isLedgerCardValue({ action: 'sign', nonce: '   ' }), false);
});

test('isLedgerCardValue: 非法类型 / null 安全返回 false', () => {
  assert.equal(isLedgerCardValue(null), false);
  assert.equal(isLedgerCardValue('nc_abc'), false);
  assert.equal(isLedgerCardValue(undefined), false);
});
