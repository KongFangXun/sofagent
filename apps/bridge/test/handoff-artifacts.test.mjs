// apps/bridge/test/handoff-artifacts.test.mjs · K-10：handoff() 接可选 artifacts[]，落 handoff_record.artifacts_json
// 覆盖（RELEASE-PLAN §3.9 / 卡 §④ 七条）：
//   ① 缺省 artifacts：两次回执键集一致、无 artifacts 键、artifacts_json IS NULL
//   ② 合法 3 条：落库 JSON 解析等于入参、回执 artifacts 等于入参
//   ③ 非法三例（大写 sha256 / size_bytes=-1 / kind 33 字）→ INVALID_ARG 且行数不变
//   ④ artifacts: [] → 回执无键、artifacts_json IS NULL
//   ⑤ 0006 形态老库 migrate 补列，二跑 already
//   ⑥ rollback 件执行后列消失
//   ⑦ 有无 artifacts：approval.evidence_digest 逐字相等（artifacts 不进签名面）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

process.env.SOFAGENT_GATE_IMPL = 'stub';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const MIGRATIONS_DIR = path.join(REPO, 'apps/db/migrations');

const { openDb, handoff } = await import('../src/lib.mjs');
const { loadOntology } = await import('../src/ontology.mjs');
const { migrate } = await import('../../db/migrate.mjs');

const T0 = '2026-12-31T00:00:00Z';
const REF = 'ticket#k10';
const TASK = '01JTASKK10';

const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['misrouted', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['misrouted'], to_state: 'assigned', when: '改派三线', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign', when: '提交签字', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: '签字', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'reroute', from: 'misrouted', to: 'assigned' },
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};

const ontoFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'k1-onto-')), 'export.json');
fs.writeFileSync(ontoFile, JSON.stringify(EXPORT));
const ontology = loadOntology(ontoFile);

function seedDb(state = 'misrouted', holderKind = null, holderRef = null) {
  const db = openDb(':memory:');
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T0}','admin',NULL);
    INSERT INTO bot_binding VALUES ('bd1','d1','b.intake','o1','active',NULL,'${T0}');
    INSERT INTO bot_binding VALUES ('bd2','d1','b.triage','o1','active',NULL,'${T0}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${REF}','d1','tech-dev','${state}',0,${holderKind ? `'${holderKind}'` : 'NULL'},${holderRef ? `'${holderRef}'` : 'NULL'},'${T0}');
  `);
  return db;
}

const ctxIntake = { bot_id: 'b.intake', domain_id: 'd1', task_id: TASK };
const ctxTriage = { bot_id: 'b.triage', domain_id: 'd1', task_id: TASK };

function rerouteArgs(over = {}) {
  return {
    object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass',
    expected_version: 0, summary: '改派三线', ...over,
  };
}

const rowCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
const lastRow = (db) => (id) => db.prepare('SELECT * FROM handoff_record WHERE receipt_id = ?').get(id);

const sha = (ch) => ch.repeat(64);
const ART = [
  { kind: 'spec', uri: 'file:///deliverables/a.md', sha256: sha('a'), size_bytes: 128 },
  { kind: 'code', uri: 'repo://main/bridge/src/lib.mjs', sha256: sha('b'), size_bytes: 4096 },
  { kind: 'report', uri: 'file:///r.md', sha256: sha('c'), size_bytes: 3 },
];

test('① 缺省 artifacts：两次回执键集一致、无 artifacts 键、落库 NULL', async () => {
  const db1 = seedDb();
  const r1 = await handoff(db1, ontology, ctxIntake, rerouteArgs());
  const db2 = seedDb();
  const r2 = await handoff(db2, ontology, ctxIntake, rerouteArgs());

  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  // receipt_id 含随机字节，不参与逐字比对；其余键集与值须一致
  assert.deepEqual(Object.keys(r1).sort(), Object.keys(r2).sort());
  assert.ok(!('artifacts' in r1));
  assert.ok(!('artifacts' in r2));
  // 基线键集（无 preview_readout / artifacts）
  assert.deepEqual(Object.keys(r1).sort(), ['gate_envelope', 'gate_trace', 'next', 'ok', 'receipt_id', 'task_id', 'version'].sort());

  const h1 = lastRow(db1)(r1.receipt_id);
  const h2 = lastRow(db2)(r2.receipt_id);
  assert.equal(h1.artifacts_json, null);
  assert.equal(h2.artifacts_json, null);
});

test('② 合法 3 条 artifacts：落库 JSON 解析等于入参、回执透传等于入参', async () => {
  const db = seedDb();
  const r = await handoff(db, ontology, ctxIntake, rerouteArgs({ artifacts: ART }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.artifacts, ART);

  const h = lastRow(db)(r.receipt_id);
  assert.equal(JSON.parse(h.artifacts_json).length, 3);
  assert.deepEqual(JSON.parse(h.artifacts_json), ART);
});

test('③ 非法三例 → INVALID_ARG 且 handoff_record 行数不变', async () => {
  const cases = [
    { name: 'sha256 大写', artifacts: [{ kind: 'spec', uri: 'file:///a', sha256: sha('A'), size_bytes: 1 }] },
    { name: 'size_bytes=-1', artifacts: [{ kind: 'spec', uri: 'file:///a', sha256: sha('a'), size_bytes: -1 }] },
    { name: 'kind 33 字', artifacts: [{ kind: 'x'.repeat(33), uri: 'file:///a', sha256: sha('a'), size_bytes: 1 }] },
  ];
  for (const c of cases) {
    const db = seedDb();
    const before = rowCount(db);
    const r = await handoff(db, ontology, ctxIntake, rerouteArgs({ artifacts: c.artifacts }));
    assert.equal(r.ok, false, `${c.name} 应失败：${JSON.stringify(r)}`);
    assert.equal(r.error.code, 'INVALID_ARG', c.name);
    assert.equal(rowCount(db), before, `${c.name} 不得落账`);
  }
});

test('④ artifacts: [] → 回执无 artifacts 键、artifacts_json IS NULL', async () => {
  const db = seedDb();
  const r = await handoff(db, ontology, ctxIntake, rerouteArgs({ artifacts: [] }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!('artifacts' in r));
  const h = lastRow(db)(r.receipt_id);
  assert.equal(h.artifacts_json, null);
});

test('⑦ 有无 artifacts：approval.evidence_digest 逐字相等（artifacts 不进签名面）', async () => {
  const run = async (artifacts) => {
    const db = seedDb('assigned', 'bot', 'b.triage');
    const args = {
      object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass',
      expected_version: 0, summary: '提交签字', ...(artifacts ? { artifacts } : {}),
    };
    const r = await handoff(db, ontology, ctxTriage, args);
    assert.equal(r.ok, true, JSON.stringify(r));
    const ap = db.prepare('SELECT evidence_digest FROM approval WHERE target_id = ?').get(TASK);
    assert.ok(ap, '应建待签');
    return ap.evidence_digest;
  };
  const digestNo = await run(null);
  const digestWith = await run(ART);
  assert.equal(digestWith, digestNo);
});

test('⑤ 0006 形态老库 migrate 补 artifacts_json，二跑 already', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k10-migrate-'));
  const dbFile = path.join(tmp, 'old.db');

  // 0006 形态：当前 schema.sql 剥掉本包新增的 artifacts_json 列，模拟老库 handoff_record
  const schemaSql = fs.readFileSync(path.join(REPO, 'apps/db/schema.sql'), 'utf8');
  const oldSchema = schemaSql.split('\n').filter((l) => !/^\s*artifacts_json\s+TEXT/.test(l)).join('\n');
  const init = new DatabaseSync(dbFile);
  init.exec(oldSchema);
  init.close();

  const cols0 = () => {
    const d = new DatabaseSync(dbFile);
    const names = d.prepare('PRAGMA table_info(handoff_record)').all().map((c) => c.name);
    d.close();
    return names;
  };
  assert.ok(!cols0().includes('artifacts_json'), '老库不应有 artifacts_json');

  // 首跑：老库由增量件补列
  const rep1 = migrate(dbFile, { json: true });
  assert.ok(rep1.ok, JSON.stringify(rep1));
  assert.ok(cols0().includes('artifacts_json'), 'migrate 后应含 artifacts_json');
  assert.ok(rep1.migrations.applied.some((s) => s.file === '0007_handoff_artifacts.sql'), '0007 应被应用');

  // 二跑：guard 判 already，不重复 ALTER
  const rep2 = migrate(dbFile, { json: true });
  assert.ok(rep2.ok, JSON.stringify(rep2));
  const skipped = rep2.migrations.skipped.find((s) => s.file === '0007_handoff_artifacts.sql');
  assert.ok(skipped, '二跑 0007 应 already');
  assert.equal(skipped.status, 'already');
});

test('⑥ rollback 件执行后 artifacts_json 列消失', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k10-rollback-'));
  const dbFile = path.join(tmp, 'rb.db');
  const schemaSql = fs.readFileSync(path.join(REPO, 'apps/db/schema.sql'), 'utf8');
  const oldSchema = schemaSql.split('\n').filter((l) => !/^\s*artifacts_json\s+TEXT/.test(l)).join('\n');

  const db = new DatabaseSync(dbFile);
  db.exec(oldSchema);
  const forward = fs.readFileSync(path.join(MIGRATIONS_DIR, '0007_handoff_artifacts.sql'), 'utf8');
  db.exec(forward);
  assert.ok(db.prepare('PRAGMA table_info(handoff_record)').all().some((c) => c.name === 'artifacts_json'));

  const rollback = fs.readFileSync(path.join(MIGRATIONS_DIR, '0007_handoff_artifacts.rollback.sql'), 'utf8');
  db.exec(rollback);
  const after = db.prepare('PRAGMA table_info(handoff_record)').all().map((c) => c.name);
  assert.ok(!after.includes('artifacts_json'), '回滚后列应消失');
  db.close();
});

test('非数组 artifacts（对象）→ INVALID_ARG，不落账', async () => {
  const db = seedDb();
  const before = rowCount(db);
  const r = await handoff(db, ontology, ctxIntake, rerouteArgs({ artifacts: { kind: 'spec' } }));
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.equal(rowCount(db), before);
});
