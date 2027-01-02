// apps/bridge/test/submit-to-orgs-domain.test.mjs · RP-30 D-3：submit to.orgs 域内校验
// 离线沙箱：:memory: 库 + 内联 ontology。覆盖：
//   ① to.orgs 含本域 org → 允许；② 含他域 org id → DOWNSTREAM_NOT_FOUND，文案与「不在合法去向」逐字同形；
//   ③ 不存在的 org id → 同形拒因；④ 既有动作三键 / transitions 用例不动（既有用例套跑绿见回执）。
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SOFAGENT_GATE_IMPL = 'stub';

const { openDb, handoff } = await import('../src/lib.mjs');
const { buildOntology } = await import('../src/ontology.mjs');

const T0 = '2026-12-31T00:00:00Z';
const REF = 'ticket#rp30-d3';
const TASK = '01JTASKRP30D3';

const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign', when: '提交签字', to: { bots: [], orgs: ['u1', 'u2', 'ghost'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: '签字', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};
const ontology = buildOntology(EXPORT);

function seedDb() {
  const db = openDb(':memory:');
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T0}');
    INSERT INTO domain VALUES ('d2','财务','o2','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('o2','d2','dept','财务部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u2','d2','user','乙','o2','manual','${T0}',NULL);
    INSERT INTO bot_binding VALUES ('bd1','d1','b.triage','o1','active',NULL,'${T0}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${REF}','d1','tech-dev','assigned',0,'bot','b.triage','${T0}');
  `);
  return db;
}

const ctx = { bot_id: 'b.triage', domain_id: 'd1', task_id: TASK };
const args = (to) => ({
  object_ref: REF, action_id: 'submit', to, verdict: 'pass',
  expected_version: 0, summary: '提交签字',
});

test('① to.orgs 命中本域 org → handoff 允许', async () => {
  const db = seedDb();
  const r = await handoff(db, ontology, ctx, args('u1'));
  assert.equal(r.ok, true, JSON.stringify(r));
  db.close();
});

const recordCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;

test('② to.orgs 含他域 org id → DOWNSTREAM_NOT_FOUND，文案与「不在合法去向」逐字同形，不落账', async () => {
  const db = seedDb();
  const before = recordCount(db);
  const r = await handoff(db, ontology, ctx, args('u2'));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'DOWNSTREAM_NOT_FOUND');
  assert.equal(r.error.message, 'u2 不在 submit 的合法去向内');
  assert.equal(recordCount(db), before, '拒办不落账');
  db.close();
});

test('③ 不存在的 org id → 同形拒因（不泄露 org 在别域存在），不落账', async () => {
  const db = seedDb();
  const before = recordCount(db);
  const r = await handoff(db, ontology, ctx, args('ghost'));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'DOWNSTREAM_NOT_FOUND');
  assert.equal(r.error.message, 'ghost 不在 submit 的合法去向内');
  assert.equal(recordCount(db), before, '拒办不落账');
  db.close();
});
