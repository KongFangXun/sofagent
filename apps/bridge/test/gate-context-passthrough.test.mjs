// apps/bridge/test/gate-context-passthrough.test.mjs
// handoff 调门控时透传 summary / reason_code / to 上下文，且门控拒办时不落账、不推进版本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SOFAGENT_GATE_IMPL = 'stub';

const { openDb, handoff } = await import('../src/lib.mjs');
const { loadOntology } = await import('../src/ontology.mjs');
const { ports } = await import('../src/ports.mjs');

const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign',
      when: '完成后提交', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true,
      when: '签字人确认', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ctx-pass-'));
  const f = path.join(tmp, 'export.json');
  fs.writeFileSync(f, JSON.stringify(EXPORT));
  const ontology = loadOntology(f);
  const db = openDb(':memory:');
  const T = '2026-12-31T00:00:00Z';
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T}','admin',NULL);
    INSERT INTO bot_binding VALUES ('bd1','d1','b.a','o1','active',NULL,'${T}');
    INSERT INTO session_link VALUES ('s1','d1','bd1','/work/d1','sofagent','${T}',NULL,NULL);
    INSERT INTO task_link VALUES ('s1','d1','TASK-CTX-1','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('ticket#ctx1','d1','ticket','assigned',0,'org','u1','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('ticket#ctx2','d1','ticket','assigned',0,'org','u1','${T}');
  `);
  return { db, ontology };
}

test('handoff 门控入参透传 summary / reason_code / to；门控拒办时不推进状态、不新增交接行', async (t) => {
  const origGate = ports.gate;
  t.after(() => { ports.gate = origGate; });

  const calls = [];
  ports.gate = { name: 'mock-capture', async check(input) { calls.push(input); return { allow: true, code: 'GATE_ALLOW' }; } };

  const { db, ontology } = setup();
  const ctx = { org_id: 'u1', domain_id: 'd1', task_id: 'TASK-CTX-1' };
  const r = await handoff(db, ontology, ctx, {
    object_ref: 'ticket#ctx1', action_id: 'submit', to: 'u1', verdict: 'pass',
    summary: '测试全部通过，commit abc1234，变更范围 3 个文件', reason_code: 'MISSING_DOC', expected_version: 0,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].summary, '测试全部通过，commit abc1234，变更范围 3 个文件');
  assert.equal(calls[0].reason_code, 'MISSING_DOC');
  assert.equal(calls[0].to, 'u1');

  const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  ports.gate = { name: 'mock-deny', async check(input) { calls.push(input); return { allow: false, code: 'GATE_DENY', reason: 'deny-test', retryable: false }; } };
  const r2 = await handoff(db, ontology, ctx, {
    object_ref: 'ticket#ctx2', action_id: 'submit', to: 'u1', verdict: 'pass',
    summary: '未通过测试先提交', expected_version: 0,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'GATE_DENY');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].summary, '未通过测试先提交');
  assert.equal(calls[1].reason_code, null);
  assert.equal(calls[1].to, 'u1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, beforeCount);
  assert.equal(db.prepare("SELECT state FROM object_state WHERE object_ref = 'ticket#ctx2'").get().state, 'assigned');
  assert.equal(db.prepare("SELECT version FROM object_state WHERE object_ref = 'ticket#ctx2'").get().version, 0);
});
