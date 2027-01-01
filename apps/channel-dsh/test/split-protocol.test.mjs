// split-protocol.test.mjs · SPLIT 块纯函数契约（RP-26 K-09，映射 §3.8 ①–⑤）
import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSplit } from '../src/split-protocol.mjs';

const SPLIT = (items) => `<<<SPLIT\n${JSON.stringify(items)}\n>>>`;
const GOOD = { title: '独立子任务', assignee: 'a1', spec: { checks: ['do x'] }, budget: 10 };

test('① 有块：剥离后 body 不含 <<<SPLIT，splits.length 与条目数一致', () => {
  const summary = '主任务已完成。\n' + SPLIT([GOOD, { ...GOOD, title: '第二条' }]);
  const r = extractSplit(summary);
  assert.equal(r.body, '主任务已完成。');
  assert.equal(r.body.includes('<<<SPLIT'), false);
  assert.equal(r.body.includes('>>>'), false);
  assert.equal(r.splits.length, 2);
});

test('② 无块：body === summary 逐字相等，splits 为空', () => {
  const summary = '普通汇报，没有拆单块。';
  const r = extractSplit(summary);
  assert.equal(r.body, summary);
  assert.equal(r.splits.length, 0);
});

test('③ malformed（非 JSON）：splits=[]，body 保留剥块后的正文', () => {
  const summary = '正文保留。\n<<<SPLIT\n{not-json\n>>>';
  const r = extractSplit(summary);
  assert.equal(r.splits.length, 0);
  assert.equal(r.body, '正文保留。');
});

test('④ 标题 >64 字 / budget 负数 / spec 非对象：均整块丢弃', () => {
  const overTitle = { ...GOOD, title: '长'.repeat(65) };
  const negBudget = { ...GOOD, budget: -1 };
  const arraySpec = { ...GOOD, spec: ['x'] };
  for (const bad of [overTitle, negBudget, arraySpec]) {
    const r = extractSplit('正文。\n' + SPLIT([GOOD, bad]));
    assert.equal(r.splits.length, 0, `应整块丢弃：${JSON.stringify(bad).slice(0, 40)}`);
    assert.equal(r.body, '正文。');
  }
});

test('⑤ spec 序列化 >2048 字：整块丢弃', () => {
  const huge = { ...GOOD, spec: { big: 'x'.repeat(2048) } };
  const r = extractSplit('正文。\n' + SPLIT([huge]));
  assert.equal(r.splits.length, 0);
  assert.equal(r.body, '正文。');
});

test('非字符串输入：原样返回，splits 为空', () => {
  assert.deepEqual(extractSplit(null), { body: null, splits: [] });
  assert.deepEqual(extractSplit(42), { body: 42, splits: [] });
  assert.deepEqual(extractSplit({ a: 1 }), { body: { a: 1 }, splits: [] });
});

test('无闭标记：body = summary 原文不动，splits 为空', () => {
  const summary = '正文。\n<<<SPLIT\n[{"title":"x","assignee":"a1","spec":{},"budget":1}]';
  const r = extractSplit(summary);
  assert.equal(r.body, summary);
  assert.equal(r.splits.length, 0);
});

test('多处块：只认第一个，其余块原样留在 body', () => {
  const second = '<<<SPLIT\n[{"title":"第二条","assignee":"a2","spec":{},"budget":2}]\n>>>';
  const summary = '正文。\n' + SPLIT([GOOD]) + '\n' + second;
  const r = extractSplit(summary);
  assert.equal(r.splits.length, 1);
  assert.equal(r.body.includes('<<<SPLIT'), true);
  assert.equal(r.body.includes('a2'), true);
});

test('规范化条目只保留 title/assignee/spec/budget 四键', () => {
  const raw = { ...GOOD, extra: 'x', spec: { k: 1 } };
  const r = extractSplit('正文。\n' + SPLIT([raw]));
  assert.deepEqual(r.splits[0], { title: '独立子任务', assignee: 'a1', spec: { k: 1 }, budget: 10 });
});

test('非数组 JSON（对象/字符串/数字）：整块丢弃', () => {
  for (const v of [{}, 'x', 5, true]) {
    const r = extractSplit('正文。\n<<<SPLIT\n' + JSON.stringify(v) + '\n>>>');
    assert.equal(r.splits.length, 0);
    assert.equal(r.body, '正文。');
  }
});
