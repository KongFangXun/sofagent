// subtask-spawner.test.mjs · spawnFromSplit 派生契约 + 桥注入接线（RP-26 K-09，映射 §3.8 ⑥–⑪、桥注入 ⑬⑭）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 隔离：避免模块顶层 require 生产 s1a task-writer；仅用临时目录桩文件
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtask-spawner-test-'));
const stubWriter = path.join(stubDir, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL,
    trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))\`);
  return db;
}
exports.createTask = function (o) { const db = open(o.env); const now = new Date().toISOString();
  db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,result,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('ULID_STUB_' + String(++seq).padStart(6, '0'), o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, null, o.payloadDigest, o.acceptanceWhen, now, now);
  return { id: 'ULID_STUB_' + String(seq).padStart(6, '0') }; };
exports.transition = function () { return {}; };
exports.setResult = function (id, result, opts) { const db = open(opts.env);
  db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; };
`);
process.env.S1A_WRITER_PATH = stubWriter;
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'local-unit-test-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;

const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { registerAgent } = await import('../../bridge/src/collab-actor.mjs');
const { SPLIT_LIMITS, spawnFromSplit } = await import('../station/subtask-spawner.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { buildOntology } = await import('../../bridge/src/ontology.mjs');
const { syncTicket } = await import('../src/ledger-bridge.mjs');

const origGateCheck = ports.gate.check;
let gateAllow = true;
ports.gate.check = async () => ({ allow: gateAllow, code: gateAllow ? 'GATE_TEST_PASS' : 'GATE_TEST_DENY', reason: 'unit gate', retryable: false });
test.after(() => { ports.gate.check = origGateCheck; fs.rmSync(stubDir, { recursive: true, force: true }); });

const DOMAIN = 'd1';
function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureCollabSchema(db);
  return db;
}
function agent(db, id) { registerAgent(db, { agent_id: id, owner_org_id: 'org-1', domain_id: DOMAIN, name: id }); }
function split(title, assignee, budget = 10, spec = { k: 1 }) {
  return { title, assignee, spec, budget };
}

test('⑪ 常量：SPLIT_LIMITS.maxBudget=50、maxPerTicket=5', () => {
  assert.equal(SPLIT_LIMITS.maxBudget, 50);
  assert.equal(SPLIT_LIMITS.maxPerTicket, 5);
});

test('⑥ 3 条派生：3 行 subtask_order，depth=0、ttl_ms=1800000、parent_collab_id null', () => {
  const db = makeDb();
  agent(db, 'a1'); agent(db, 'a3');
  const splits = [split('子一', 'a1'), split('子二', 'a3'), split('子三', 'a1')];
  const r = spawnFromSplit(db, { taskId: 't1', ticketId: 'tk1', objectRef: 'obj-1', domainId: DOMAIN, rootObjectRef: 'obj-1', splits, now: 1767168000000, botId: 'b.triage' });
  assert.equal(r.spawned.length, 3);
  const rows = db.prepare('SELECT * FROM subtask_order ORDER BY created_at ASC').all();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.depth, 0);
    assert.equal(row.parent_collab_id, null);
    assert.equal(row.parent_subtask_id, null);
    assert.equal(Date.parse(row.deadline_at) - Date.parse(row.created_at), 1800000);
  }
});

test('⑦ 第 2 条 assignee 不在册：第 1/3 仍派生，spawned.length=2，失败记入 results', () => {
  const db = makeDb();
  agent(db, 'a1'); agent(db, 'a3');
  const splits = [split('子一', 'a1'), split('子二', 'ghost'), split('子三', 'a3')];
  const r = spawnFromSplit(db, { taskId: 't1', ticketId: 'tk1', objectRef: 'obj-1', domainId: DOMAIN, rootObjectRef: 'obj-1', splits, now: 1767168000000, botId: 'b.triage' });
  assert.equal(r.spawned.length, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM subtask_order').get().n, 2);
  const fail = r.results.find((x) => !x.ok);
  assert.equal(fail.ok, false);
  assert.equal(fail.code, 'DOWNSTREAM_NOT_FOUND');
});

test('⑧ 7 条：只派 5 条，dropped=2（maxPerTicket 截断）', () => {
  const db = makeDb();
  agent(db, 'a1');
  const splits = Array.from({ length: 7 }, (_, i) => split(`子${i}`, 'a1'));
  const r = spawnFromSplit(db, { taskId: 't1', ticketId: 'tk1', objectRef: 'obj-1', domainId: DOMAIN, rootObjectRef: 'obj-1', splits, now: 1767168000000, botId: 'b.triage' });
  assert.equal(r.spawned.length, 5);
  assert.equal(r.dropped, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM subtask_order').get().n, 5);
});

test('⑨ budget=51 条目丢弃，其余照派', () => {
  const db = makeDb();
  agent(db, 'a1'); agent(db, 'a3');
  const splits = [split('合规', 'a1', 10), split('超预算', 'a3', 51), split('合规二', 'a1', 50)];
  const r = spawnFromSplit(db, { taskId: 't1', ticketId: 'tk1', objectRef: 'obj-1', domainId: DOMAIN, rootObjectRef: 'obj-1', splits, now: 1767168000000, botId: 'b.triage' });
  assert.equal(r.spawned.length, 2);
  assert.equal(r.dropped, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM subtask_order').get().n, 2);
});

test('⑩ rootObjectRef 空：skipped=no_root_object_ref，0 行 subtask_order', () => {
  const db = makeDb();
  agent(db, 'a1');
  const splits = [split('子一', 'a1')];
  const r = spawnFromSplit(db, { taskId: 't1', ticketId: 'tk1', objectRef: '', domainId: DOMAIN, rootObjectRef: '', splits, now: 1767168000000, botId: 'b.triage' });
  assert.equal(r.skipped, 'no_root_object_ref');
  assert.equal(r.spawned.length, 0);
  assert.equal(r.dropped, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM subtask_order').get().n, 0);
});

// ── 桥注入接线（syncTicket 夹具；⑬开关关 ⑭开关开） ──────────────────────────

const rawOntology = {
  objects: [{ object_id: 'tech-dev', states: ['misrouted', 'draft', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', from_states: ['misrouted', 'draft'], to_state: 'assigned', sign: false, when: 'reroute', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', from_states: ['assigned', 'draft'], to_state: 'pending_sign', sign: false, when: 'submit', to: { bots: [], orgs: ['u1', 'u2'] } },
    { action_id: 'reject', from_states: ['pending_sign'], to_state: 'assigned', sign: false, when: 'reject', to: { bots: [], orgs: [] } },
    { action_id: 'approve', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: 'approve', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { action_id: 'reroute', from: 'draft', to: 'assigned' },
    { action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { action_id: 'reject', from: 'pending_sign', to: 'assigned' },
    { action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
};
const testOntology = buildOntology(rawOntology, 'unit');

async function makeBridgeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawner-bridge-'));
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))`);
  sdb.close();
  const main = new DatabaseSync(':memory:');
  main.exec(`
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL), ('u2','d1','user','u2','manual',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL);
  `);
  ensureCollabSchema(main);
  return { dir, main, s1aHome };
}

const BLOCK = '<<<SPLIT\n[{"title":"独立子单","assignee":"a1","spec":{"k":1},"budget":10}]\n>>>';

test('⑬ 开关关：handoff summary 原文透传（含块），subtask_order 0 新行', async () => {
  const e = await makeBridgeEnv();
  try {
    const summary = '主任务完成。\n' + BLOCK;
    const t = { id: 'tk-off', title: 'off', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/tk-off' }, assignments: [{ state: 'ended', report: { state: 'ready', summary } }] };
    const r = await syncTicket(t, {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: false,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome, STATION_BRIDGE_REVIEWER: 'u1' },
      cfg: { statePath: path.join(e.dir, 'state.json'), domainId: DOMAIN },
    });
    assert.equal(r.stage, 'submitted');
    const h = e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org' ORDER BY seq DESC LIMIT 1").get(r.task_id);
    // 开关关：块原文不剥离（只读前缀为基线既有层，块原样随正文进 summary）
    assert.equal(h.summary.includes('<<<SPLIT'), true);
    assert.equal(h.summary.includes('主任务完成。'), true);
    const ap = e.main.prepare('SELECT request_reason FROM approval WHERE target_id=? AND outcome IS NULL').get(r.task_id);
    assert.equal(ap.request_reason.includes('<<<SPLIT'), true);
    assert.equal(e.main.prepare('SELECT count(*) n FROM subtask_order').get().n, 0);
  } finally { e.main.close(); fs.rmSync(e.dir, { recursive: true, force: true }); }
});

test('⑭ 开关开：handoff summary 与 approval.request_reason 均不含 <<<SPLIT，subtask_order 行数=splits 数', async () => {
  const e = await makeBridgeEnv();
  agent(e.main, 'a1');
  try {
    const summary = '主任务完成。\n' + BLOCK;
    const t = { id: 'tk-on', title: 'on', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/tk-on' }, assignments: [{ state: 'ended', report: { state: 'ready', summary } }] };
    const r = await syncTicket(t, {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: false,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome, STATION_BRIDGE_REVIEWER: 'u1', STATION_SUBTASK_SPAWN_ENABLED: '1' },
      cfg: { statePath: path.join(e.dir, 'state.json'), domainId: DOMAIN },
    });
    assert.equal(r.stage, 'submitted');
    const h = e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org' ORDER BY seq DESC LIMIT 1").get(r.task_id);
    assert.equal(h.summary.includes('<<<SPLIT'), false);
    const ap = e.main.prepare('SELECT request_reason FROM approval WHERE target_id=? AND outcome IS NULL').get(r.task_id);
    assert.equal(ap.request_reason.includes('<<<SPLIT'), false);
    assert.equal(e.main.prepare('SELECT count(*) n FROM subtask_order').get().n, 1);
    const row = e.main.prepare('SELECT depth, parent_collab_id, root_object_ref FROM subtask_order LIMIT 1').get();
    assert.equal(row.depth, 0);
    assert.equal(row.parent_collab_id, null);
  } finally { e.main.close(); fs.rmSync(e.dir, { recursive: true, force: true }); }
});
