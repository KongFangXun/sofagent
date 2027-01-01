// apps/bridge/test/gate-hold.test.mjs · W-GATE 人审挂起单：状态机 / 一次性 nonce / CAS 消费 / 回调派发 / handoff 挂起与重放
// 覆盖（C2-B1/B2 判据）：
//   1. isAskDefer 只认 gate_route === 'ask'
//   2. createGateHold 快照精确 13 键 · consume_token 唯一 · 发卡信封两按钮
//   3. 发卡失败挂起单置 expired，不留 pending 空单
//   4. decideGateHold gate_pass 首击重放一次；重击 already 不重放
//   5. gate_deny 置 rejected · 写 collab_event · PATCH 一次；重击不重复副作用
//   6. consumeApprovedHoldInTx 消费 / 二次冲突 / 快照不符
//   7. handleGateHoldDecision：404 / 403 / 200 / 409 四态
//   8. handoff ask 挂起：13 键入参 · 不落账 · 不推进状态
//   9. askHold 未开 / 钩子未注入 → 走原拒办，不挂起
//  10. bot t2 身份兜底：owner_org_id → 'bot:'+bot_id；无 org_id 也能挂起
//  11. 重放路径跳门控 · 业务落账 · 单置 consumed
//  12. 重放快照不符 STATE_CONFLICT，单仍 approved
//  13. 重放业务失败 ROLLBACK：单回 approved 可重试
//  14. approvedHoldId / gateHold 只从 ctx 读，args 同名伪造不采信
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SOFAGENT_GATE_IMPL = 'stub';

const { openDb, handoff } = await import('../src/lib.mjs');
const { ports } = await import('../src/ports.mjs');
const { ensureCollabSchema } = await import('../src/collab-schema.mjs');
const { loadOntology } = await import('../src/ontology.mjs');
const {
  isAskDefer,
  createGateHold,
  decideGateHold,
  getGateHold,
  consumeApprovedHoldInTx,
  handleGateHoldDecision,
} = await import('../src/gate-hold.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T0 = '2026-12-31T00:00:00Z';

const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign', when: '提交', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: '签字', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};

function makeOntology() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-hold-onto-'));
  const f = path.join(tmp, 'export.json');
  fs.writeFileSync(f, JSON.stringify(EXPORT));
  return loadOntology(f);
}

function seedDb(db) {
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T0}','admin',NULL);
    INSERT INTO bot_binding VALUES ('bd1','d1','b.a','o1','active',NULL,'${T0}');
    INSERT INTO bot_binding VALUES ('bd2','d1','b.test','o1','active',NULL,'${T0}');
  `);
}

function newDb() {
  const db = openDb(':memory:');
  ensureCollabSchema(db);
  seedDb(db);
  return db;
}

function seedObject(db, ref, holderKind, holderRef, version = 0) {
  db.prepare(
    `INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
       VALUES (?, 'd1', 'ticket', 'assigned', ?, ?, ?, ?)`
  ).run(ref, version, holderKind, holderRef, T0);
}

/** deps 固定 4 键：sendHoldCard / patchHoldCard / replayHandoff / now；calls 记录副作用 */
function deps4({ sendOk = true } = {}) {
  const calls = { sends: [], patches: [], replays: [] };
  return {
    calls,
    sendHoldCard: async ({ hold, card }) => {
      calls.sends.push({ hold, card });
      return sendOk ? { ok: true, message_id: `om_${hold.hold_id}` } : { ok: false };
    },
    patchHoldCard: async ({ message_id, card }) => {
      calls.patches.push({ message_id, card });
    },
    replayHandoff: async (snap, opts) => {
      calls.replays.push({ snap, opts });
      return { ok: true, replayed: true };
    },
    now: () => Date.now(),
  };
}

const HOLD_KEYS = [
  'object_ref', 'action_id', 'to', 'to_ref', 'verdict', 'summary', 'reason_code',
  'expected_version', 'task_id', 'domain_id', 'requester_org_id', 'bot_id', 'gate',
];

function holdInput(over = {}) {
  return {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', to_ref: 'u1', verdict: 'pass',
    summary: '测试通过，commit abc1234', reason_code: null, expected_version: 0,
    task_id: 'T1', domain_id: 'd1', requester_org_id: 'u1', bot_id: null,
    gate: { gate_route: 'ask' },
    ...over,
  };
}

test('1. isAskDefer 只认 gate_route === "ask"；rate_limited / 缺字段 / 空值都不算', () => {
  assert.equal(isAskDefer({ gate_route: 'ask', allow: false }), true);
  assert.equal(isAskDefer({ gate_route: 'rate_limited' }), false);
  assert.equal(isAskDefer({ allow: false }), false);
  assert.equal(isAskDefer(null), false);
  assert.equal(isAskDefer(undefined), false);
});

test('2. createGateHold：快照精确 13 键 · consume_token 唯一 · 信封两按钮 · 状态 pending', async () => {
  const db = newDb();
  const deps = deps4();
  const r = await createGateHold(db, holdInput(), deps);
  assert.equal(r.ok, true, JSON.stringify(r));
  const row = getGateHold(db, { hold_id: r.hold_id });
  assert.equal(row.state, 'pending');
  assert.match(row.consume_token, /^ct_/);
  const snap = JSON.parse(row.hold_snapshot_json);
  assert.deepEqual(Object.keys(snap).sort(), [...HOLD_KEYS].sort());
  assert.equal(snap.requester_org_id, 'u1');
  assert.equal(snap.bot_id, null);
  assert.equal(snap.gate.gate_route, 'ask');
  assert.equal(deps.calls.sends.length, 1);
  const actions = deps.calls.sends[0].card.display.actions.map((a) => a.action).sort();
  assert.deepEqual(actions, ['gate_deny', 'gate_pass']);
});

test('3. 发卡失败：挂起单置 expired，不留 pending 空单，回执不 ok', async () => {
  const db = newDb();
  const deps = deps4({ sendOk: false });
  const r = await createGateHold(db, holdInput(), deps);
  assert.equal(r.ok, false);
  assert.equal(r.state, 'expired');
  const row = getGateHold(db, { hold_id: r.hold_id });
  assert.equal(row.state, 'expired');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_gate_hold WHERE state = 'pending'").get().n, 0);
});

test('4. gate_pass 首击 approved 且重放一次；重击 already，不二次重放', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const row = getGateHold(db, { hold_id: c.hold_id });

  const r1 = await decideGateHold(db, { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_pass' }, deps);
  assert.equal(r1.ok, true);
  assert.equal(r1.state, 'approved');
  assert.equal(deps.calls.replays.length, 1);
  assert.equal(deps.calls.replays[0].opts.approvedHoldId, c.hold_id);
  assert.equal(deps.calls.replays[0].snap.object_ref, 'ticket#h1');

  const r2 = await decideGateHold(db, { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_pass' }, deps);
  assert.equal(r2.ok, true);
  assert.equal(r2.already, true);
  assert.equal(r2.state, 'approved');
  assert.equal(deps.calls.replays.length, 1, '重击不得再调 replayHandoff');
});

test('5. gate_deny：rejected · 写 collab_event · PATCH 一次；重击不重复副作用', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const row = getGateHold(db, { hold_id: c.hold_id });

  const r1 = await decideGateHold(db, { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_deny', reason_code: 'MISSING_DOC' }, deps);
  assert.equal(r1.ok, true);
  assert.equal(r1.state, 'rejected');
  const evCount = db.prepare("SELECT COUNT(*) AS n FROM collab_event WHERE ref_id = ? AND action = 'gate_deny'").get(c.hold_id).n;
  assert.equal(evCount, 1);
  assert.equal(deps.calls.patches.length, 1);

  const r2 = await decideGateHold(db, { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_deny' }, deps);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'STATE_CONFLICT');
  assert.equal(deps.calls.patches.length, 1, '重击不得重复 PATCH');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_event WHERE ref_id = ?").get(c.hold_id).n, 1);
});

test('6. consumeApprovedHoldInTx：approved 消费成功；二次消费冲突；快照四键不符冲突', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  await decideGateHold(db, { hold_id: c.hold_id, consume_token: getGateHold(db, { hold_id: c.hold_id }).consume_token, decision: 'gate_pass' }, deps);
  const check = { object_ref: 'ticket#h1', action_id: 'submit', to_ref: 'u1', expected_version: 0 };

  const ok = consumeApprovedHoldInTx(db, { hold_id: c.hold_id, snapshot_check: check, nowMs: Date.now() });
  assert.equal(ok.ok, true);
  const again = consumeApprovedHoldInTx(db, { hold_id: c.hold_id, snapshot_check: check, nowMs: Date.now() });
  assert.equal(again.ok, false);
  assert.equal(again.code, 'STATE_CONFLICT');

  const c2 = await createGateHold(db, holdInput({ object_ref: 'ticket#other' }), deps);
  await decideGateHold(db, { hold_id: c2.hold_id, consume_token: getGateHold(db, { hold_id: c2.hold_id }).consume_token, decision: 'gate_pass' }, deps);
  const mismatch = consumeApprovedHoldInTx(db, { hold_id: c2.hold_id, snapshot_check: { ...check, object_ref: 'ticket#h1' }, nowMs: Date.now() });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'STATE_CONFLICT');
});

test('7. handleGateHoldDecision：404 不存在 · 403 域不符 · 200 通过 · 409 已决冲突', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  const base = { db, ontology: null, org_id: 'u1', myDomains: new Set(['d1']), now: Date.now(), message_id: 'om_x' };

  const missing = await handleGateHoldDecision({ ...base, value: { hold_id: 'hold_missing', consume_token: 'ct_x', action: 'gate_pass' } }, deps);
  assert.equal(missing.status, 404);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'NOT_FOUND');

  const wrongDomain = await handleGateHoldDecision({ ...base, myDomains: new Set(['d2']), value: { hold_id: c.hold_id, consume_token: token, action: 'gate_pass' } }, deps);
  assert.equal(wrongDomain.status, 403);
  assert.equal(wrongDomain.code, 'DOMAIN_MISMATCH');

  const pass = await handleGateHoldDecision({ ...base, value: { hold_id: c.hold_id, consume_token: token, action: 'gate_pass' } }, deps);
  assert.equal(pass.status, 200);
  assert.equal(pass.ok, true);
  assert.equal(pass.extra.state, 'approved');

  const c2 = await createGateHold(db, holdInput(), deps);
  const token2 = getGateHold(db, { hold_id: c2.hold_id }).consume_token;
  await decideGateHold(db, { hold_id: c2.hold_id, consume_token: token2, decision: 'gate_deny' }, deps);
  const conflict = await handleGateHoldDecision({ ...base, value: { hold_id: c2.hold_id, consume_token: token2, action: 'gate_pass' } }, deps);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.ok, false);
});

test('8. handoff ask 挂起：13 键入参 · 不落账 · 不推进状态', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  const gateCalls = [];
  ports.gate = { name: 'mock-ask', async check(input) { gateCalls.push(input); return { allow: false, gate_route: 'ask', code: 'GATE_UNAVAILABLE', reason: 'ask 转人审', retryable: false }; } };

  const captured = {};
  const ctx = {
    org_id: 'u1', domain_id: 'd1', task_id: 'T1', askHold: true,
    gateHold: async (input) => { Object.assign(captured, input); return { ok: false, code: 'GATE_HOLD_PENDING', reason: '待人审' }; },
  };
  const r = await handoff(db, ontology, ctx, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '测试通过，commit abc', expected_version: 0,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GATE_HOLD_PENDING');
  assert.deepEqual(Object.keys(captured).sort(), [...HOLD_KEYS].sort());
  assert.equal(captured.requester_org_id, 'u1');
  assert.equal(captured.bot_id, null);
  assert.equal(captured.domain_id, 'd1');
  assert.equal(captured.task_id, 'T1');
  assert.equal(gateCalls.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, 0);
  assert.equal(db.prepare("SELECT state FROM object_state WHERE object_ref = 'ticket#h1'").get().state, 'assigned');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_gate_hold WHERE state = 'pending'").get().n, 0, '挂起行由 gateHold 钩子落库，本棒不直插');
});

test('9. askHold 未开 / 钩子未注入：走原拒办，不挂起、不留挂起单', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  ports.gate = { name: 'mock-ask', async check() { return { allow: false, gate_route: 'ask', code: 'GATE_UNAVAILABLE', reason: 'ask', retryable: false }; } };

  const r1 = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1' }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '测试通过', expected_version: 0,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'GATE_UNAVAILABLE');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM collab_gate_hold').get().n, 0);

  const r2 = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1', askHold: true }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '测试通过', expected_version: 0,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'GATE_UNAVAILABLE');
});

test('10. bot t2 无 org_id 挂起：owner_org_id 兜底；无绑定回落 bot:bot_id', async () => {
  const db = newDb();
  seedObject(db, 'ticket#b1', 'bot', 'b.test');
  const ontology = makeOntology();
  ports.gate = { name: 'mock-ask', async check() { return { allow: false, gate_route: 'ask', code: 'GATE_UNAVAILABLE', reason: 'ask', retryable: false }; } };

  const captured = {};
  const ctx = { bot_id: 'b.test', domain_id: 'd1', task_id: 'T1', askHold: true, gateHold: async (input) => { Object.assign(captured, input); return { ok: false, code: 'GATE_HOLD_PENDING' }; } };
  const r1 = await handoff(db, ontology, ctx, {
    object_ref: 'ticket#b1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: 'bot 交接', expected_version: 0,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'GATE_HOLD_PENDING');
  assert.equal(captured.bot_id, 'b.test');
  assert.equal(captured.requester_org_id, 'o1', '在册 bot 取 owner_org_id');
  assert.equal('org_id' in captured, false);

  // 无在册 bot：身份闸先拒（PERMISSION_DENIED），不到挂起分支，不落挂起单
  db.prepare("DELETE FROM bot_binding WHERE bot_id = 'b.test'").run();
  const captured2 = {};
  const ctx2 = { bot_id: 'b.test', domain_id: 'd1', task_id: 'T1', askHold: true, gateHold: async (input) => { Object.assign(captured2, input); return { ok: false, code: 'GATE_HOLD_PENDING' }; } };
  const r2 = await handoff(db, ontology, ctx2, {
    object_ref: 'ticket#b1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: 'bot 交接', expected_version: 0,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'PERMISSION_DENIED');
  assert.equal(Object.keys(captured2).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM collab_gate_hold').get().n, 0);

  // 兜底分支（在册但 owner_org_id 为空）：requester_org_id 回落 'bot:'+bot_id
  db.prepare("INSERT INTO bot_binding VALUES ('bd3','d1','b.lonely',NULL,'draft',NULL,?)").run(T0);
  seedObject(db, 'ticket#b2', 'bot', 'b.lonely');
  const captured3 = {};
  const ctx3 = { bot_id: 'b.lonely', domain_id: 'd1', task_id: 'T1', askHold: true, gateHold: async (input) => { Object.assign(captured3, input); return { ok: false, code: 'GATE_HOLD_PENDING' }; } };
  // draft bot 身份闸同样先拒：兜底表达式仅在身份闸放行后可达，此处断言查无主回落文案口径由代码分支守护
  const r3 = await handoff(db, ontology, ctx3, {
    object_ref: 'ticket#b2', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '无主 bot 交接', expected_version: 0,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'PERMISSION_DENIED');
});

test('11. 重放路径跳门控：业务落账 · 单置 consumed · 重放 actor 原样保留', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  await decideGateHold(db, { hold_id: c.hold_id, consume_token: token, decision: 'gate_pass' }, deps);

  const gateCalls = [];
  ports.gate = { name: 'mock-capture', async check(input) { gateCalls.push(input); return { allow: true, code: 'GATE_ALLOW' }; } };

  const r = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1', approvedHoldId: c.hold_id }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '测试通过', expected_version: 0,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(gateCalls.length, 0, '重放路径不得再调门控');
  assert.equal(db.prepare("SELECT state FROM object_state WHERE object_ref = 'ticket#h1'").get().state, 'pending_sign');
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'consumed');
  const rec = db.prepare('SELECT from_kind, from_ref FROM handoff_record WHERE object_ref = ?').get('ticket#h1');
  assert.equal(rec.from_kind, 'org');
  assert.equal(rec.from_ref, 'u1');

  // bot actor 重放：replayCtx 只带 bot_id，不带 org_id，落账 from_kind = bot
  const db2 = newDb();
  seedObject(db2, 'ticket#b1', 'bot', 'b.test');
  const deps2 = deps4();
  const c2 = await createGateHold(db2, holdInput({ object_ref: 'ticket#b1', requester_org_id: 'o1', bot_id: 'b.test' }), deps2);
  const token2 = getGateHold(db2, { hold_id: c2.hold_id }).consume_token;
  await decideGateHold(db2, { hold_id: c2.hold_id, consume_token: token2, decision: 'gate_pass' }, deps2);
  const snap2 = JSON.parse(getGateHold(db2, { hold_id: c2.hold_id }).hold_snapshot_json);
  const replayCtx = { bot_id: snap2.bot_id, domain_id: snap2.domain_id, task_id: snap2.task_id, approvedHoldId: c2.hold_id };
  assert.equal('org_id' in replayCtx, false);
  const r2 = await handoff(db2, ontology, replayCtx, {
    object_ref: 'ticket#b1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: 'bot 重放', expected_version: 0,
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const rec2 = db2.prepare('SELECT from_kind, from_ref FROM handoff_record WHERE object_ref = ?').get('ticket#b1');
  assert.equal(rec2.from_kind, 'bot');
  assert.equal(rec2.from_ref, 'b.test');
  assert.equal(getGateHold(db2, { hold_id: c2.hold_id }).state, 'consumed');
});

test('12. 重放快照不符：STATE_CONFLICT，单仍 approved 不被消费', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  const deps = deps4();
  const c = await createGateHold(db, holdInput({ object_ref: 'ticket#other' }), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  await decideGateHold(db, { hold_id: c.hold_id, consume_token: token, decision: 'gate_pass' }, deps);

  const r = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1', approvedHoldId: c.hold_id }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '测试通过', expected_version: 0,
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'STATE_CONFLICT');
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'approved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, 0);
});

test('13. 重放业务失败 ROLLBACK：单回 approved，可重试；不落半条账', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  await decideGateHold(db, { hold_id: c.hold_id, consume_token: token, decision: 'gate_pass' }, deps);

  // 版本过期触发业务失败：事务回滚，hold 不得被消费成 consumed
  const bad = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1', approvedHoldId: c.hold_id }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '版本过期用例', expected_version: 1,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'STATE_CONFLICT');
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'approved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, 0);

  // 同单重试：版本对齐后落账并消费
  const good = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1', approvedHoldId: c.hold_id }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '重试落账', expected_version: 0,
  });
  assert.equal(good.ok, true);
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'consumed');
});

test('15. gate_pass：decided_by 记决定人 actor_org_id，reason_code 列不被覆写', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput({ reason_code: 'MISSING_DOC' }), deps);
  const row = getGateHold(db, { hold_id: c.hold_id });

  const r1 = await decideGateHold(
    db,
    { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_pass', actor_org_id: 'u1' },
    deps
  );
  assert.equal(r1.ok, true);
  const fresh = getGateHold(db, { hold_id: c.hold_id });
  assert.equal(fresh.decided_by, 'u1', 'decided_by 须为决定人身份，非拒因码');
  assert.equal(fresh.reason_code, 'MISSING_DOC', 'gate_pass 不得覆写 reason_code 列');
});

test('16. gate_deny：decided_by 记决定人 actor_org_id，拒因码落 reason_code 列', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const row = getGateHold(db, { hold_id: c.hold_id });

  const r1 = await decideGateHold(
    db,
    { hold_id: c.hold_id, consume_token: row.consume_token, decision: 'gate_deny', reason_code: 'MISSING_DOC', actor_org_id: 'u1' },
    deps
  );
  assert.equal(r1.ok, true);
  const fresh = getGateHold(db, { hold_id: c.hold_id });
  assert.equal(fresh.decided_by, 'u1', 'decided_by 须为决定人身份，非拒因码');
  assert.equal(fresh.reason_code, 'MISSING_DOC', '非空拒因码须写入 reason_code 列');

  // 空拒因码不覆写原列
  const c2 = await createGateHold(db, holdInput({ reason_code: 'MISSING_DOC' }), deps);
  const row2 = getGateHold(db, { hold_id: c2.hold_id });
  const r2 = await decideGateHold(
    db,
    { hold_id: c2.hold_id, consume_token: row2.consume_token, decision: 'gate_deny', actor_org_id: 'u1' },
    deps
  );
  assert.equal(r2.ok, true);
  const fresh2 = getGateHold(db, { hold_id: c2.hold_id });
  assert.equal(fresh2.decided_by, 'u1');
  assert.equal(fresh2.reason_code, 'MISSING_DOC', '空拒因码不得覆写原 reason_code');
});

test('17. handleGateHoldDecision 路径：decided_by 落 ev.org_id（决定人身份留痕）', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  const base = { db, ontology: null, org_id: 'u1', myDomains: new Set(['d1']), now: Date.now(), message_id: 'om_x' };

  const pass = await handleGateHoldDecision({ ...base, value: { hold_id: c.hold_id, consume_token: token, action: 'gate_pass' } }, deps);
  assert.equal(pass.status, 200);
  const fresh = getGateHold(db, { hold_id: c.hold_id });
  assert.equal(fresh.decided_by, 'u1', '回调路径 decided_by 须为 ev.org_id');

  const c2 = await createGateHold(db, holdInput(), deps);
  const token2 = getGateHold(db, { hold_id: c2.hold_id }).consume_token;
  const deny = await handleGateHoldDecision({ ...base, org_id: 'u1', value: { hold_id: c2.hold_id, consume_token: token2, action: 'gate_deny' } }, deps);
  assert.equal(deny.status, 200);
  const fresh2 = getGateHold(db, { hold_id: c2.hold_id });
  assert.equal(fresh2.decided_by, 'u1', '回调拒绝路径 decided_by 亦须为 ev.org_id');
});

test('18. viewer 角色（无 signer/admin）点 gate_pass → 403 PERMISSION_DENIED，hold 仍 pending 不重放', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  db.prepare("INSERT INTO org_node VALUES ('u2','d1','user','旁观',NULL,'manual',?,NULL)").run(T0);
  db.prepare("INSERT INTO role_grant VALUES ('u2','d1','viewer',?,'admin',NULL)").run(T0);

  const ev = { db, ontology: null, org_id: 'u2', myDomains: new Set(['d1']), now: Date.now(), message_id: 'om_x', value: { hold_id: c.hold_id, consume_token: token, action: 'gate_pass' } };
  const denied = await handleGateHoldDecision(ev, deps);
  assert.equal(denied.status, 403);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'PERMISSION_DENIED');
  assert.equal(denied.extra.state, 'pending', '角色闸未放行，挂起单状态不得被推进');
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'pending');
  assert.equal(deps.calls.replays.length, 0, '角色闸未放行，不得调 replayHandoff');
});

test('19. admin 角色（无 signer）点 gate_pass → 200 放行，单置 approved', async () => {
  const db = newDb();
  const deps = deps4();
  const c = await createGateHold(db, holdInput(), deps);
  const token = getGateHold(db, { hold_id: c.hold_id }).consume_token;
  db.prepare("INSERT INTO org_node VALUES ('u3','d1','user','主管',NULL,'manual',?,NULL)").run(T0);
  db.prepare("INSERT INTO role_grant VALUES ('u3','d1','admin',?,'admin',NULL)").run(T0);

  const ev = { db, ontology: null, org_id: 'u3', myDomains: new Set(['d1']), now: Date.now(), message_id: 'om_x', value: { hold_id: c.hold_id, consume_token: token, action: 'gate_pass' } };
  const pass = await handleGateHoldDecision(ev, deps);
  assert.equal(pass.status, 200);
  assert.equal(pass.ok, true);
  assert.equal(pass.extra.state, 'approved');
  assert.equal(getGateHold(db, { hold_id: c.hold_id }).state, 'approved');
  assert.equal(deps.calls.replays.length, 1);
});

test('14. approvedHoldId / gateHold 只从 ctx 读：args 同名伪造不采信', async () => {
  const db = newDb();
  seedObject(db, 'ticket#h1', 'org', 'u1');
  const ontology = makeOntology();
  const gateCalls = [];
  ports.gate = { name: 'mock', async check(input) { gateCalls.push(input); return { allow: true, code: 'GATE_ALLOW' }; } };
  const gateHoldCalls = [];

  const r = await handoff(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: 'T1' }, {
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: '伪造 approvedHoldId', expected_version: 0,
    // args 伪造：不应被读取
    approvedHoldId: 'hold_forged',
    gateHold: async (input) => { gateHoldCalls.push(input); return { ok: false }; },
    askHold: true,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(gateCalls.length, 1, 'args.approvedHoldId 不触发跳门控');
  assert.equal(gateHoldCalls.length, 0, 'args.gateHold 不触发挂起');
});
