// apps/bridge/test/collab-offer.test.mjs · collab_order 状态机、双向发起、ACL、三档验收分流与审计
// 口径：node:test + node:sqlite 内存库；ctx.deps 五键以内联 mock 注入，无真实外连。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { ensureCollabSchema } from '../src/collab-schema.mjs';
import {
  createCollabOffer,
  listCollabOrders,
  getCollabOrder,
  decideCollabOffer,
} from '../src/collab-offer.mjs';

const ORG_A = 'org-a';
const ORG_B = 'org-b';
const ORG_C = 'org-c';
const AGENT_A = 'agentA';
const AGENT_B = 'agentB';
const AGENT_B2 = 'agentB2';
const AGENT_VERIFIER = 'verifier1';
const AGENT_X = 'agentX';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureCollabSchema(db);
  return db;
}

function makeDeps(over = {}) {
  return {
    verifyDelegation: () => ({ ok: true }),
    consumeDelegationInTx: () => ({ ok: true }),
    createGateHold: () => ({ ok: true, hold_id: 'hold-1', state: 'pending' }),
    collectAcceptedArtifacts: () => [],
    listSubtasks: () => [],
    ...over,
  };
}

function ctxFor({ org = ORG_A, agent_id = null, deps } = {}) {
  return { owner_org_id: org, agent_id, domain_id: 'd1', deps };
}

const artifact = () => ({ kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: 10 });

function offerInput(over = {}) {
  return {
    to_agent: AGENT_B,
    to_agent_id: AGENT_B,
    assignee_org_id: ORG_B,
    title: '协同任务',
    summary: '协同摘要',
    acceptance_spec: { checks: ['验收通过'], max_rounds: 3 },
    required_artifacts: [artifact()],
    budget_total: 10,
    deadline_at: '2027-01-31T00:00:00.000Z',
    delegation_id: 'dlg-1',
    request_id: 'req-0001',
    ...over,
  };
}

function eventsOf(db, collabId) {
  return db.prepare('SELECT * FROM collab_event WHERE ref_id = ? ORDER BY ts ASC').all(collabId);
}

test('1. 全生命周期正例：人类发起 → Agent 受托 accept/submit_result → 人类 accept_result 闭环 human_card', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  assert.equal(r.ok, true);
  const id = r.collab_id;

  const b = await decideCollabOffer(db, { collab_id: id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(b.ok, true);

  const d = await decideCollabOffer(
    db,
    { collab_id: id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  assert.equal(d.ok, true);

  const a = await decideCollabOffer(db, { collab_id: id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, deps }));
  assert.equal(a.ok, true);
  assert.equal(a.sign_mode, 'human_card');
  assert.equal(a.order.state, 'closed');

  const events = eventsOf(db, id);
  assert.ok(events.length >= 3);
  assert.equal(events.some((e) => e.sign_mode === 'human_card'), true);
});

test('2. 双向发起：B 组织向 A 组织发要约，归属快照列正确，Agent A 可接', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(
    db,
    offerInput({ to_agent: AGENT_A, to_agent_id: AGENT_A, assignee_org_id: ORG_A, request_id: 'req-0002' }),
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.order.creator_org_id, ORG_B);
  assert.equal(r.order.assignee_org_id, ORG_A);

  const b = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  assert.equal(b.ok, true);
  assert.equal(b.order.state, 'accepted');
});

test('3. listCollabOrders 只返回当事方：第三方组织不可见，当事方可见', () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  const outsider = listCollabOrders(db, {}, ctxFor({ org: ORG_C, deps }));
  assert.equal(outsider.ok, true);
  assert.equal(outsider.items.length, 0);
  const insider = listCollabOrders(db, {}, ctxFor({ org: ORG_A, deps }));
  assert.equal(insider.ok, true);
  assert.equal(insider.items.length, 1);
  assert.equal(insider.items[0].collab_id, r.collab_id);
});

test('4. getCollabOrder 非当事方 NOT_FOUND，当事方可读', () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  const outsider = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ org: ORG_C, deps }));
  assert.equal(outsider.ok, false);
  assert.equal(outsider.code, 'NOT_FOUND');
  const insider = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ org: ORG_A, deps }));
  assert.equal(insider.ok, true);
  assert.equal(insider.order.collab_id, r.collab_id);
});

test('5. 同 org 抢单被拒：to_agent_id 精确派给指定 Agent，同组织其它 Agent 不可代接', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  const other = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B2, deps }));
  assert.equal(other.ok, false);
  assert.equal(other.code, 'PERMISSION_DENIED');
  const owner = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(owner.ok, true);
});

test('6. verifier_agent_id 限制：同组织非核验 Agent 不可验收，指定核验 Agent 可验收', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(
    db,
    offerInput({ verifier_agent_id: AGENT_VERIFIER, request_id: 'req-0006' }),
    ctxFor({ deps }),
  );
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(
    db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  const other = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_X, deps }));
  assert.equal(other.ok, false);
  assert.equal(other.code, 'PERMISSION_DENIED');
  const verifier = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_VERIFIER, deps }));
  assert.equal(verifier.ok, true);
  assert.equal(verifier.sign_mode, 'delegated_policy');
});

test('7. SELF_APPROVAL：Agent 向自身发要约被拒', () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(
    db,
    offerInput({ to_agent: AGENT_A, to_agent_id: AGENT_A, request_id: 'req-0007' }),
    ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }),
  );
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SELF_APPROVAL');
});

test('8. 同 request_id 幂等：重复建单返回原单 duplicate:true，不重复建行', () => {
  const db = makeDb();
  const deps = makeDeps();
  const first = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  const second = createCollabOffer(db, offerInput(), ctxFor({ deps }));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.collab_id, first.collab_id);
  const rows = db.prepare('SELECT COUNT(*) AS n FROM collab_order').get();
  assert.equal(rows.n, 1);
});

test('9. submit_result 存在非终态子单被拒 STATE_CONFLICT', async () => {
  const db = makeDb();
  const deps = makeDeps({ listSubtasks: () => [{ state: 'working' }] });
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0009' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const d = await decideCollabOffer(
    db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  assert.equal(d.ok, false);
  assert.equal(d.code, 'STATE_CONFLICT');
});

test('10. artifacts 空数组或坏 sha256 被拒 INVALID_ARG', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0010' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const empty = await decideCollabOffer(
    db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_ARG');
  const bad = await decideCollabOffer(
    db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [{ kind: 'file', uri: 'src/b.mjs', sha256: 'zz', size_bytes: 1 }] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_ARG');
});

test('11. reject_result：reason_code 闭集校验、round 递增；round 达上限转 rejected_final', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0011a', acceptance_spec: { checks: ['c'], max_rounds: 3 } }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const badCode = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'reject_result', expected_version: 3, reason_code: 'BOGUS_CODE' }, ctxFor({ deps }));
  assert.equal(badCode.ok, false);
  assert.equal(badCode.code, 'INVALID_ARG');
  const rej = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'reject_result', expected_version: 3, reason_code: 'TESTS_FAIL' }, ctxFor({ deps }));
  assert.equal(rej.ok, true);
  assert.equal(rej.order.state, 'accepted');
  assert.equal(rej.order.round, 2);

  const r2 = createCollabOffer(db, offerInput({ request_id: 'req-0011b', acceptance_spec: { checks: ['c'], max_rounds: 1 } }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r2.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r2.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const final = await decideCollabOffer(db, { collab_id: r2.collab_id, action: 'reject_result', expected_version: 3, reason_code: 'REVIEW_FAIL' }, ctxFor({ deps }));
  assert.equal(final.ok, true);
  assert.equal(final.order.state, 'rejected_final');
});

test('12. accept_result Agent 路径 delegated_policy：verifyDelegation 与 consumeDelegationInTx 均被调用', async () => {
  const db = makeDb();
  const calls = { verify: 0, consume: 0 };
  const deps = makeDeps({
    verifyDelegation: () => { calls.verify += 1; return { ok: true }; },
    consumeDelegationInTx: () => { calls.consume += 1; return { ok: true }; },
  });
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0012' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const a = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  assert.equal(a.ok, true);
  assert.equal(a.sign_mode, 'delegated_policy');
  assert.equal(calls.verify, 1);
  assert.equal(calls.consume, 1);
});

test('13. 预算不足走 createGateHold 挂起：状态不推进，createGateHold 被调用', async () => {
  const db = makeDb();
  let holdCalled = 0;
  const deps = makeDeps({
    consumeDelegationInTx: () => ({ ok: false, reason: 'delegation budget exceeded' }),
    createGateHold: () => { holdCalled += 1; return { ok: true, hold_id: 'hold-9', state: 'pending' }; },
  });
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0013' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const a = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  assert.equal(a.ok, false);
  assert.equal(a.pending, true);
  assert.equal('code' in a, false);
  assert.equal(holdCalled, 1);
  const row = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ org: ORG_A, deps }));
  assert.equal(row.order.state, 'delivered');
});

test('14. 缺 ctx.deps 键回 GATE_UNAVAILABLE（create 与 decide 均校验）', async () => {
  const db = makeDb();
  const partial = { verifyDelegation: () => ({ ok: true }) };
  const r0 = createCollabOffer(db, offerInput({ request_id: 'req-0014' }), ctxFor({ deps: partial }));
  assert.equal(r0.ok, false);
  assert.equal(r0.code, 'GATE_UNAVAILABLE');

  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0014b' }), ctxFor({ deps }));
  assert.equal(r.ok, true);
  const d = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps: partial }));
  assert.equal(d.ok, false);
  assert.equal(d.code, 'GATE_UNAVAILABLE');
});

test('15. expected_version CAS 冲突回 STATE_CONFLICT', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0015' }), ctxFor({ deps }));
  const d = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 99 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(d.ok, false);
  assert.equal(d.code, 'STATE_CONFLICT');
});

test('16. collab_event 落行并区分 sign_mode：人类 human_card 与 Agent delegated_policy 各有事件行', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0016' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, deps }));
  const events = eventsOf(db, r.collab_id);
  assert.ok(events.length >= 3);
  assert.equal(events.some((e) => e.sign_mode === 'human_card'), true);

  const r2 = createCollabOffer(db, offerInput({ request_id: 'req-0016b' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r2.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r2.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db, { collab_id: r2.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  const events2 = eventsOf(db, r2.collab_id);
  assert.equal(events2.some((e) => e.sign_mode === 'delegated_policy'), true);
});

test('17. deadline_at 严格 ISO 校验：坏串与空串被拒 INVALID_ARG 且不落库，合法 ISO 通过', () => {
  const db = makeDb();
  const deps = makeDeps();

  const badCases = [
    ['not-an-iso', 'req-bad-1'],
    ['', 'req-bad-2'],
  ];
  for (const [bad, requestId] of badCases) {
    const r = createCollabOffer(db, offerInput({ deadline_at: bad, request_id: requestId }), ctxFor({ deps }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'INVALID_ARG');
    const row = db.prepare('SELECT * FROM collab_order WHERE request_id = ?').get(requestId);
    assert.equal(row, undefined);
  }

  const ok = createCollabOffer(
    db,
    offerInput({ deadline_at: '2027-02-28T08:30:00.000Z', request_id: 'req-iso-ok' }),
    ctxFor({ deps }),
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.order.deadline_at, '2027-02-28T08:30:00.000Z');
});

test('18. acceptance_spec 缺 max_rounds 时归一化为 3 并落库', () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(
    db,
    offerInput({ acceptance_spec: { checks: ['验收通过'] }, request_id: 'req-0018' }),
    ctxFor({ deps }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.order.max_rounds, 3);
  const spec = JSON.parse(r.order.spec_json);
  assert.equal(spec.acceptance_spec.max_rounds, 3);
});

test('19. max_rounds 越界（9）与非整数（字符串）被拒 INVALID_ARG 且不落库', () => {
  const db = makeDb();
  const deps = makeDeps();
  const bad = createCollabOffer(
    db,
    offerInput({ acceptance_spec: { checks: ['c'], max_rounds: 9 }, request_id: 'req-0019a' }),
    ctxFor({ deps }),
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_ARG');
  assert.equal(db.prepare('SELECT * FROM collab_order WHERE request_id = ?').get('req-0019a'), undefined);

  const str = createCollabOffer(
    db,
    offerInput({ acceptance_spec: { checks: ['c'], max_rounds: '3' }, request_id: 'req-0019b' }),
    ctxFor({ deps }),
  );
  assert.equal(str.ok, false);
  assert.equal(str.code, 'INVALID_ARG');
  assert.equal(db.prepare('SELECT * FROM collab_order WHERE request_id = ?').get('req-0019b'), undefined);
});

test('20. verifyDelegation 未通过走 createGateHold 挂起：pending:true 且回执无 code 字段', async () => {
  const db = makeDb();
  let holdCalled = 0;
  const deps = makeDeps({
    verifyDelegation: () => ({ ok: false, reason: 'delegation not granted' }),
    createGateHold: () => { holdCalled += 1; return { ok: true, hold_id: 'hold-7', state: 'pending' }; },
  });
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0020' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  const a = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  assert.equal(a.ok, false);
  assert.equal(a.pending, true);
  assert.equal('code' in a, false);
  assert.equal(holdCalled, 1);
  const row = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ org: ORG_A, deps }));
  assert.equal(row.order.state, 'delivered');
});

test('21. getCollabOrder 缺 collab_id 键/空串/非字符串回 INVALID_ARG 不抛异常；null 仍 NOT_FOUND', () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0021' }), ctxFor({ deps }));
  assert.equal(r.ok, true);

  const missing = getCollabOrder(db, {}, ctxFor({ deps }));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'INVALID_ARG');
  const empty = getCollabOrder(db, { collab_id: '   ' }, ctxFor({ deps }));
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_ARG');
  const num = getCollabOrder(db, { collab_id: 123 }, ctxFor({ deps }));
  assert.equal(num.ok, false);
  assert.equal(num.code, 'INVALID_ARG');

  // null 仍按不存在处理回 NOT_FOUND，不回退为 INVALID_ARG
  const nullRow = getCollabOrder(db, { collab_id: null }, ctxFor({ deps }));
  assert.equal(nullRow.ok, false);
  assert.equal(nullRow.code, 'NOT_FOUND');
  const found = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ deps }));
  assert.equal(found.ok, true);
});

test('22. decideCollabOffer 缺 collab_id 键/空串/非字符串回 INVALID_ARG 不抛异常；null 仍 NOT_FOUND', async () => {
  const db = makeDb();
  const deps = makeDeps();
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0022' }), ctxFor({ deps }));
  assert.equal(r.ok, true);

  const missing = await decideCollabOffer(db, { action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'INVALID_ARG');
  const empty = await decideCollabOffer(db, { collab_id: '', action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_ARG');
  const obj = await decideCollabOffer(db, { collab_id: { id: r.collab_id }, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(obj.ok, false);
  assert.equal(obj.code, 'INVALID_ARG');

  // null 仍按不存在处理回 NOT_FOUND，不回退为 INVALID_ARG
  const nullRow = await decideCollabOffer(db, { collab_id: null, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(nullRow.ok, false);
  assert.equal(nullRow.code, 'NOT_FOUND');
  const accepted = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  assert.equal(accepted.ok, true);
});

test('23. Agent 验收委托入参 risk_band/depth 来自 ctx.risk_band / ctx.delegation_depth，未声明缺省 0', async () => {
  // 场景 A：ctx.risk_band=7，verifyDelegation 桩实收 risk_band=7、depth=0，未通过走挂起回执
  const dbA = makeDb();
  let capturedA = null;
  const depsA = makeDeps({
    verifyDelegation: (arg) => { capturedA = arg; return { ok: false, reason: '风险档超出授权上限' }; },
  });
  const rA = createCollabOffer(dbA, offerInput({ request_id: 'req-0023a' }), ctxFor({ deps: depsA }));
  await decideCollabOffer(dbA, { collab_id: rA.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps: depsA }));
  await decideCollabOffer(dbA,
    { collab_id: rA.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps: depsA }));
  const ctxA = { owner_org_id: ORG_A, agent_id: AGENT_A, domain_id: 'd1', deps: depsA, risk_band: 7 };
  const a = await decideCollabOffer(dbA, { collab_id: rA.collab_id, action: 'accept_result', expected_version: 3 }, ctxA);
  assert.equal(a.ok, false);
  assert.equal(a.pending, true);
  assert.ok(capturedA, 'verifyDelegation 桩实收实参被捕获');
  assert.equal(capturedA.risk_band, 7);
  assert.equal(capturedA.depth, 0);

  // 场景 B：ctx 未声明 risk_band/delegation_depth，桩实收 risk_band=0、depth=0，验权通过走 delegated_policy
  const dbB = makeDb();
  let capturedB = null;
  const depsB = makeDeps({
    verifyDelegation: (arg) => { capturedB = arg; return { ok: true }; },
  });
  const rB = createCollabOffer(dbB, offerInput({ request_id: 'req-0023b' }), ctxFor({ deps: depsB }));
  await decideCollabOffer(dbB, { collab_id: rB.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps: depsB }));
  await decideCollabOffer(dbB,
    { collab_id: rB.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps: depsB }));
  const b = await decideCollabOffer(dbB, { collab_id: rB.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps: depsB }));
  assert.equal(b.ok, true);
  assert.equal(b.sign_mode, 'delegated_policy');
  assert.ok(capturedB, 'verifyDelegation 桩实收实参被捕获');
  assert.equal(capturedB.risk_band, 0);
  assert.equal(capturedB.depth, 0);
});

test('24. async createGateHold 挂起：await 异步人审回执，pending/hold_id/state 实收且单据不推进', async () => {
  const db = makeDb();
  let holdTicks = 0;
  const deps = makeDeps({
    verifyDelegation: () => ({ ok: false, reason: 'delegation not granted' }),
    // 异步人审单：mock 内延时一 tick（对齐 sendHoldCard 落库异步一拍）后再返回回执
    createGateHold: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      holdTicks += 1;
      return { ok: true, hold_id: 'H-async-1', state: 'pending', reason: 'x' };
    },
  });
  const r = createCollabOffer(db, offerInput({ request_id: 'req-0024' }), ctxFor({ deps }));
  await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept', expected_version: 1 }, ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }));
  await decideCollabOffer(
    db,
    { collab_id: r.collab_id, action: 'submit_result', expected_version: 2, artifacts: [artifact()] },
    ctxFor({ org: ORG_B, agent_id: AGENT_B, deps }),
  );
  const a = await decideCollabOffer(db, { collab_id: r.collab_id, action: 'accept_result', expected_version: 3 }, ctxFor({ org: ORG_A, agent_id: AGENT_A, deps }));
  assert.equal(a.ok, false);
  assert.equal(a.pending, true);
  assert.equal(a.hold_id, 'H-async-1');
  assert.equal(a.state, 'pending');
  assert.equal('code' in a, false);
  assert.equal(holdTicks, 1);
  const row = getCollabOrder(db, { collab_id: r.collab_id }, ctxFor({ org: ORG_A, deps }));
  assert.equal(row.order.state, 'delivered');
  assert.equal(row.order.version, 3);
});
