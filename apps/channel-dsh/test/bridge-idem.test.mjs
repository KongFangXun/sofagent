// apps/channel-dsh/test/bridge-idem.test.mjs · RP-30 P2 桥侧幂等键前缀 / 任务写口去重 / HTTP 路确定性 request_id
// 离线沙箱：临时 s1a 桩写库 + 临时中心库 + 桩 gate + seal 桩；零网络、零生产库写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');

// 隔离：避免模块顶层 require 生产 s1a task-writer；仅用临时目录桩文件
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-bridge-idem-'));
const stubWriter = path.join(stubDir, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const dir = env.S1A_HOME;
  const db = new DatabaseSync(path.join(dir, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')),
    domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, owner, idempotency_key))\`);
  return db;
}
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const now = new Date().toISOString();
    const exist = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (exist) return { id: exist.id, inserted: false };
    const id = 'ULID_STUB_' + String(++seq).padStart(6, '0');
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; }
  finally { db.close(); }
};
exports.setResult = function (id, result, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; }
  finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stubWriter;
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'local-unit-test-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;
delete process.env.STATION_BRIDGE_HTTP;

const { buildOntology } = await import('../../bridge/src/ontology.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { syncTicket, normalizeCfg } = await import('../src/ledger-bridge.mjs');

// 桩 gate：放行
const origGateCheck = ports.gate.check;
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });

// seal 桩：记录 --event JSON 到日志（JS 正文 + sh 启动器，绕开 shebang 空格截断）
const sealLog = path.join(stubDir, 'seal.log');
const sealStubJs = path.join(stubDir, 'seal-stub.cjs');
fs.writeFileSync(sealStubJs, `const fs=require('node:fs');const a=process.argv.slice(2);const ev=a[a.indexOf('--event')+1];fs.appendFileSync(${JSON.stringify(sealLog)},ev+'\\n');const n=fs.readFileSync(${JSON.stringify(sealLog)},'utf8').trim().split('\\n').length;process.stdout.write(JSON.stringify({ok:true,seq:n})+'\\n');\n`);
const sealBin = path.join(stubDir, 'seal-stub');
fs.writeFileSync(sealBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sealStubJs)} "$@"\n`, { mode: 0o755 });
fs.chmodSync(sealBin, 0o755);
process.env.SOFAGENT_SEAL_BIN = sealBin;
process.env.SOFAGENT_SEAL_CWD = stubDir;
process.env.SOFAGENT_SEAL_EXPECT_DIR = path.join(stubDir, 'expect');

test.after(() => {
  ports.gate.check = origGateCheck;
  fs.rmSync(stubDir, { recursive: true, force: true });
});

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
const ontology = buildOntology(rawOntology, 'unit');

async function makeEnv() {
  const dir = fs.mkdtempSync(path.join(stubDir, 'env-'));
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')),
    domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))`);
  sdb.close();
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1'), ('d2');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL CHECK (im_source IN ('feishu','wecom','dingtalk','manual')), im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id), domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门1','manual',NULL), ('u1','d1','user','u1','feishu',NULL), ('o2','d2','dept','部门2','manual',NULL), ('u2','d2','user','u2','feishu',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL), ('u2','d2','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active'), ('bb2','d2','b.triage','o2','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL), ('feishu','ou_u2','d2','u2',NULL);
  `);
  const consoleFile = path.join(dir, 'console.db');
  const { backup } = await import('node:sqlite');
  await backup(mem, consoleFile);
  mem.close();
  const main = new DatabaseSync(consoleFile);
  return { dir, main, s1aHome, consoleFile };
}

const ticket = (id, actor, extra = {}) => ({
  id,
  title: `ticket ${id}`,
  mandate: { actor, basis: { scope: {} } },
  execution: { directory: `/work/${id}` },
  ...extra,
});

const s1aRows = (e) => { const db = new DatabaseSync(path.join(e.s1aHome, 's1a.db')); try { return db.prepare('SELECT idempotency_key, owner FROM tasks').all(); } finally { db.close(); } };

test('P2-3: idemKey 前缀——分区模式 `dsh:<instance>:<domain>:<ticketId>`；遗留（instanceId 空）`dsh:<ticketId>`', async () => {
  // 分区模式
  const eA = await makeEnv();
  try {
    const cfgA = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: path.join(eA.dir, 'state-a.json') });
    const rA = await syncTicket(ticket('tk-1', { source: 'feishu', id: 'ou_u1' }), { mainDb: eA.main, ontology, s1aHome: eA.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: eA.s1aHome }, cfg: cfgA });
    assert.ok(['dispatched', 'submitted', 'chat_reply'].includes(rA.stage), `A 票应进入主链，stage=${rA.stage}`);
    const rowsA = s1aRows(eA);
    assert.equal(rowsA.length, 1);
    assert.equal(rowsA[0].idempotency_key, 'dsh:inst-a:d1:tk-1', '分区键带实例/域前缀');
  } finally { eA.main.close(); }

  // 遗留模式（instanceId 空串）
  const eB = await makeEnv();
  try {
    const cfgB = normalizeCfg({ domainId: 'd1', instanceId: '', statePath: path.join(eB.dir, 'state-b.json') });
    assert.equal(cfgB.instanceId, '');
    const rB = await syncTicket(ticket('tk-1', { source: 'feishu', id: 'ou_u1' }), { mainDb: eB.main, ontology, s1aHome: eB.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: eB.s1aHome }, cfg: cfgB });
    assert.ok(['dispatched', 'submitted', 'chat_reply'].includes(rB.stage), `B 票应进入主链，stage=${rB.stage}`);
    const rowsB = s1aRows(eB);
    assert.equal(rowsB.length, 1);
    assert.equal(rowsB[0].idempotency_key, 'dsh:tk-1', '遗留键逐字保持 `dsh:<ticketId>`');
  } finally { eB.main.close(); }
});

test('P2-3: 同票串行 5 次 + 并发 2 次——s1a 任务只落 1 行（幂等键去重，不覆盖）', async () => {
  const e = await makeEnv();
  try {
    const cfg = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state.json') });
    const t = ticket('tk-dedup', { source: 'feishu', id: 'ou_u1' });
    const deps = { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg };
    for (let i = 0; i < 5; i += 1) await syncTicket(t, deps);
    await Promise.all([syncTicket(t, deps), syncTicket(t, deps)]);
    const rows = s1aRows(e);
    assert.equal(rows.length, 1, `7 次同票只应落 1 行任务，实际 ${rows.length}`);
    assert.equal(rows[0].idempotency_key, 'dsh:inst-a:d1:tk-dedup');
  } finally { e.main.close(); }
});

// ── HTTP-on 路：确定性 request_id 捕获 ──────────────────────────────────────────
const ONTOLOGY_FILE = path.join(REPO, 'ontology/export.json');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { readOntologyMeta } = await import('../../console/src/ontology-meta.mjs');
const ONTOLOGY = loadOntology(ONTOLOGY_FILE);
const ONTOLOGY_META = readOntologyMeta(ONTOLOGY_FILE);

function mkHttpMock(overrides = {}) {
  const sealEvents = []; const notifyCalls = [];
  const mock = {
    sealEvents, notifyCalls,
    async getOntologyMeta() { return { ...ONTOLOGY_META }; },
    async readIdentity() { return { org_id: 'u1', domain_id: 'd1', retired_at: null }; },
    async readOrgNode(id) { return { org_id: id, domain_id: 'd1', retired_at: null }; },
    async readRoleGrant() { return ['signer']; },
    async readTaskLink() { return null; },
    async getObject(ref) { return { ok: true, object_ref: ref, state: 'assigned', version: 1 }; },
    async getObjectView(ref) { return { state: 'assigned', version: 1 }; },
    async handoff() { return { ok: true, state: 'assigned', version: 2 }; },
    async readApproval() { return null; },
    async createTask() { return { ok: true, id: 'T-NEW', inserted: true, tenant_id: 'u1' }; },
    async transitionTask(id) { return { ok: true, id }; },
    async setResult(id) { return { ok: true, id, result_bytes: 2 }; },
    async getTask(taskId) { return { id: taskId, tenant_id: 'u1', status: 'awaiting_human', result: null }; },
    async sealEvent(payload) { sealEvents.push(payload); return { ok: true, seq: sealEvents.length }; },
    async notifyApproval(payload) { notifyCalls.push(payload); return { ok: true, message_id: 'om_mock_' + (notifyCalls.length) }; },
    ...overrides,
  };
  return mock;
}

// 已带完成报告的票：直连 assigned → submitted（跳过首跳 reroute），便于触达审批通知口
const reportedTicket = (id) => ({
  id,
  title: `ticket ${id}`,
  mandate: { actor: { source: 'manual', id: 'u1' }, basis: { scope: {} } },
  execution: { directory: `/work/${id}` },
  assignments: [{ state: 'ended', report: { state: 'ready', summary: 'done', checks: ['x'] } }],
});

async function runOn(ticketId, mock, { skipCard = true } = {}) {
  const e = await makeEnv();
  const cfg = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state.json'), ontology: ONTOLOGY_FILE });
  const env = { ...process.env, S1A_HOME: e.s1aHome, STATION_BRIDGE_HTTP: '1' };
  const r = await syncTicket(reportedTicket(ticketId), {
    httpClient: mock, ontology: ONTOLOGY, skipCard, s1aHome: e.s1aHome, s1aEnv: env, cfg,
  });
  return { env: e, result: r };
}

test('P2-1: HTTP 路 seal request_id 确定性——同逻辑事件两次同值，格式 `seal:<idemKey>:<subject>:<16hex>`', async () => {
  const mock1 = mkHttpMock();
  const t1 = await runOn('tk-seal-1', mock1);
  const mock2 = mkHttpMock();
  const t2 = await runOn('tk-seal-1', mock2);
  assert.ok(mock1.sealEvents.length >= 1, '首跑应有 seal 落链');
  assert.ok(mock2.sealEvents.length >= 1, '二跑应有 seal 落链');
  const rid1 = mock1.sealEvents[0].request_id;
  const rid2 = mock2.sealEvents[0].request_id;
  assert.equal(rid1, rid2, '同事件两次 request_id 同值（确定性）');
  assert.match(rid1, /^seal:dsh:inst-a:d1:tk-seal-1:[a-z_]+:[0-9a-f]{16}$/, `seal request_id 格式：${rid1}`);
  // 同一次落链的 detail 已带 instance 归属（P1 口径不回退）
  assert.equal(mock1.sealEvents[0].detail.instance, 'inst-a');
  t1.env.main.close(); t2.env.main.close();
});

test('P2-1: HTTP 路 notify request_id 确定性——`notify:<approval_id>:self`（缺省发本人，无 chat_id 键）', async () => {
  const mock = mkHttpMock({
    async readApproval() { return { approval_id: 'ap-x1', signer_org_id: 'o1', outcome: null, domain_id: 'd1', target_id: 'T-NEW' }; },
  });
  const t = await runOn('tk-notify-1', mock, { skipCard: false });
  t.env.main.close();
  assert.ok(mock.notifyCalls.length >= 1, '应触发一次审批通知');
  const body = mock.notifyCalls[0];
  assert.equal(body.request_id, 'notify:ap-x1:self', `notify request_id：${body.request_id}`);
  assert.equal(body.approval_id, 'ap-x1');
  assert.ok(!('chat_id' in body), '缺省发本人不带 chat_id 键');
});
