// apps/channel-dsh/test/bridge-ask-hold.test.mjs · K-11：桥侧 ask 挂起接线回归（⑨–⑱）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backup } from 'node:sqlite';

// 隔离：临时目录桩 writer，零网络、零生产库写入
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ask-hold-'));
const stubWriter = path.join(stubDir, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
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
    const exist = db.prepare('SELECT id FROM tasks WHERE idempotency_key=?').get(o.idempotencyKey);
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
process.env.FEISHU_APP_ID = process.env.FEISHU_APP_ID || 'app_x';
process.env.FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || 'secret_x';
process.env.FEISHU_BASE = 'http://127.0.0.1';
process.env.FEISHU_ALLOW_HTTP = '1';
process.env.SOFAGENT_EGRESS_GATE_URL = process.env.SOFAGENT_EGRESS_GATE_URL || 'http://127.0.0.1:9999';

const { syncTicket } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { buildOntology } = await import('../../bridge/src/ontology.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { decideGateHold, getGateHold, createGateHold } = await import('../../bridge/src/gate-hold.mjs');
const { handoff: realHandoff } = await import('../../bridge/src/lib.mjs');
const { createReplayHandoff } = await import('../../bridge/src/gate-hold-card.mjs');

const rawOnto = {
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
const ontology = buildOntology(rawOnto, 'unit');

const origGateCheck = ports.gate.check;
const syncTempDirs = [stubDir];
test.after(() => {
  ports.gate.check = origGateCheck;
  for (const d of syncTempDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** 门控策略：reroute 放行；submit 按 mode 放行 / ask 挂起 / 普通拒办 */
function setGate(mode) {
  ports.gate.check = async (input) => {
    if (input.action_id === 'submit') {
      if (mode === 'ask') return { allow: false, gate_route: 'ask', code: 'GATE_UNAVAILABLE', reason: 'ask 人审', retryable: false };
      if (mode === 'deny') return { allow: false, code: 'GATE_TEST_DENY', reason: '拒办', retryable: false };
    }
    return { allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate' };
  };
}

/** 全局 fetch 桩：egress 定档 / 取 token / 发卡 / 通知卡；mode=fail 时 egress 拦截 */
function makeFetchStub(mode = 'ok') {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
  if (String(url).includes('/egress')) {
      if (mode === 'fail') return { ok: true, status: 200, json: async () => ({ ok: false, band: 'block', code: 'EGRESS_BLOCKED', text: '' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, band: 'local', text: 'x' }) };
    }
    if (String(url).includes('tenant_access_token')) return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok-1' }) };
    if (String(url).includes('/im/v1/messages')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_stub' } }) };
    if (String(url).includes('/v1/card')) return { ok: true, status: 200, json: async () => ({ ok: true, message_id: 'om_card' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

async function makeEnv() {
  const { backup: bk } = { backup };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ask-hold-env-'));
  syncTempDirs.push(dir);
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL, domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL,
    acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))`);
  sdb.close();
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, created_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id), domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL), ('u2','d1','user','u2','manual',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL,NULL), ('feishu','ou_o1','d1','o1',NULL,NULL);
  `);
  ensureCollabSchema(mem);
  const consoleFile = path.join(dir, 'console.db');
  await bk(mem, consoleFile);
  mem.close();
  const main = new DatabaseSync(consoleFile);
  const run = (ticket, extraEnv = {}, extra = {}) => syncTicket(ticket, {
    mainDb: main, ontology, s1aHome, skipCard: false,
    s1aEnv: { ...process.env, S1A_HOME: s1aHome, ...extraEnv },
    cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome },
    ...extra,
  });
  const s1aAll = (key) => {
    const d = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true });
    try { return d.prepare('SELECT id, status, result FROM tasks WHERE idempotency_key = ?').all(key); } finally { d.close(); }
  };
  return { dir, main, s1aHome, consoleFile, run, s1aAll };
}

function ticket(id, dir, report = { state: 'ready', summary: 'READY_' + id }) {
  return { id, title: 'T ' + id, mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report }] };
}

test('⑨ 开关关：handoff ctx 无 gateHold/askHold；ask 门控仍回 gate_blocked_submit', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  const handoffCalls = [];
  setGate('ask');
  try {
    const r = await e.run(ticket('tk-off', '/work/tk-off'), { STATION_ASK_HOLD_ENABLED: '0' }, {
      handoff: async (db, onto, ctx, args) => { handoffCalls.push({ ctx }); return realHandoff(db, onto, ctx, args); },
    });
    assert.equal(r.stage, 'gate_blocked_submit');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM collab_gate_hold').get().n, 0);
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM approval').get().n, 0);
    assert.equal(stub.calls.filter((c) => c.url.includes('/im/v1/messages')).length, 0);
    const submitCtx = handoffCalls.find((c) => Object.hasOwn(c.ctx, 'bot_id'));
    assert.ok(submitCtx, '捕获到 submit handoff ctx');
    assert.deepEqual(Object.keys(submitCtx.ctx), ['bot_id', 'domain_id', 'task_id', 'dsh_session_id']);
    assert.equal(Object.hasOwn(submitCtx.ctx, 'gateHold'), false);
    assert.equal(Object.hasOwn(submitCtx.ctx, 'askHold'), false);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑩ 开关开 + ask：落 pending 挂起单（snapshot.bot_id=mainBot、requester_org_id=bot owner）；回 gate_held，无 handoff 落账/审批卡', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  const handoffCalls = [];
  setGate('ask');
  try {
    const r = await e.run(ticket('tk-hold', '/work/tk-hold'), { STATION_ASK_HOLD_ENABLED: '1' }, {
      handoff: async (db, onto, ctx, args) => { handoffCalls.push({ ctx }); return realHandoff(db, onto, ctx, args); },
    });
    assert.equal(r.stage, 'gate_held');
    assert.ok(r.hold_id);
    const hold = getGateHold(e.main, { hold_id: r.hold_id });
    assert.equal(hold.state, 'pending');
    const snap = JSON.parse(hold.hold_snapshot_json);
    assert.equal(snap.bot_id, 'b.triage');
    assert.equal(snap.requester_org_id, 'o1');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n, 1, '仅首跳 reroute 落账');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM approval').get().n, 0);
    assert.equal(stub.calls.filter((c) => c.url.includes('/v1/card')).length, 0);
    const state = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8'));
    assert.equal(state.tickets['tk-hold'].step, 'gate_held');
    assert.equal(state.tickets['tk-hold'].gateHoldId, r.hold_id);
    const submitCtx = handoffCalls.find((c) => Object.hasOwn(c.ctx, 'bot_id'));
    assert.ok(submitCtx, '捕获到 submit handoff ctx');
    assert.equal(Object.hasOwn(submitCtx.ctx, 'gateHold'), true);
    assert.equal(Object.hasOwn(submitCtx.ctx, 'askHold'), true);
    assert.equal(submitCtx.ctx.askHold, true);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑪ sendHoldCard 失败：挂起单 expired，回 gate_blocked_submit / GATE_HOLD_EXPIRED / retryable', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('fail');
  setGate('ask');
  try {
    const r = await e.run(ticket('tk-expired-send', '/work/tk-expired-send'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r.stage, 'gate_blocked_submit');
    assert.equal(r.code, 'GATE_HOLD_EXPIRED');
    assert.equal(r.retryable, true);
    assert.equal(e.main.prepare("SELECT COUNT(*) n FROM collab_gate_hold WHERE state = 'expired'").get().n, 1);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑫ approved 重放后再 sync：置 submitted fall-through，writer awaiting_human，审批通知 1 次，无二次 handoff', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  const gateHoldCalls = { n: 0 };
  setGate('ask');
  try {
    const r1 = await e.run(ticket('tk-approved', '/work/tk-approved'), { STATION_ASK_HOLD_ENABLED: '1' }, {
      createGateHold: (...a) => { gateHoldCalls.n += 1; return createGateHold(...a); },
    });
    assert.equal(r1.stage, 'gate_held');
    assert.equal(gateHoldCalls.n, 1, '首跳创建挂起单 1 次');
    const hold = getGateHold(e.main, { hold_id: r1.hold_id });
    const replayHandoff = createReplayHandoff(e.main, ontology);
    const c = await decideGateHold(e.main, { hold_id: r1.hold_id, consume_token: hold.consume_token, decision: 'gate_pass' }, { replayHandoff, now: () => Date.now() });
    assert.equal(c.ok, true);
    const handoffBefore = e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n;
    const gateHoldBefore = gateHoldCalls.n;
    const r2 = await e.run(ticket('tk-approved', '/work/tk-approved'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'submitted');
    assert.equal(r2.main_state, 'pending_sign');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n, handoffBefore, '二次 sync 不再落 handoff');
    assert.equal(gateHoldCalls.n, gateHoldBefore, '二次 sync 不再 createGateHold');
    const rows = e.s1aAll('dsh:tk-approved');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'awaiting_human');
    assert.equal(stub.calls.filter((c) => c.url.includes('/v1/card')).length, 1);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑬ rejected：回 gate_denied，writer 0 次，审批 0 行', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
 setGate('ask');
  try {
    const r1 = await e.run(ticket('tk-rejected', '/work/tk-rejected'), { STATION_ASK_HOLD_ENABLED: '1' });
    const hold = getGateHold(e.main, { hold_id: r1.hold_id });
    await decideGateHold(e.main, { hold_id: r1.hold_id, consume_token: hold.consume_token, decision: 'gate_deny' }, { replayHandoff: async () => ({ ok: true }), now: () => Date.now() });
    const writerBefore = e.s1aAll('dsh:tk-rejected').length;
    const r2 = await e.run(ticket('tk-rejected', '/work/tk-rejected'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'gate_denied');
    const state = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8'));
    assert.equal(state.tickets['tk-rejected'].step, 'gate_denied');
    const rows = e.s1aAll('dsh:tk-rejected');
    assert.equal(rows.length, writerBefore, 'rejected 后 writer 零新增');
    assert.equal(rows[0].status, 'running', '任务状态保持原态，不转 awaiting_human/blocked');
    assert.notEqual(rows[0].status, 'awaiting_human');
    assert.notEqual(rows[0].status, 'blocked');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM approval').get().n, 0);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑭ pending：原样回 gate_held，handoff 0 新增，writer 0 次', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  setGate('ask');
  try {
    const r1 = await e.run(ticket('tk-pending', '/work/tk-pending'), { STATION_ASK_HOLD_ENABLED: '1' });
    const handoffBefore = e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n;
    const writerBefore = e.s1aAll('dsh:tk-pending').length;
    const r2 = await e.run(ticket('tk-pending', '/work/tk-pending'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'gate_held');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n, handoffBefore);
    assert.equal(e.s1aAll('dsh:tk-pending').length, writerBefore);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑮ expired：回 gate_denied / GATE_HOLD_EXPIRED / gateHoldExpired=true', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  setGate('ask');
  try {
    const r1 = await e.run(ticket('tk-expired', '/work/tk-expired'), { STATION_ASK_HOLD_ENABLED: '1' });
    e.main.prepare("UPDATE collab_gate_hold SET state = 'expired' WHERE hold_id = ?").run(r1.hold_id);
    const handoffBefore = e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n;
    const writerBefore = e.s1aAll('dsh:tk-expired').length;
    const r2 = await e.run(ticket('tk-expired', '/work/tk-expired'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'gate_denied');
    assert.equal(r2.reason, 'GATE_HOLD_EXPIRED');
    assert.equal(e.main.prepare('SELECT COUNT(*) n FROM handoff_record').get().n, handoffBefore, 'expired 后 handoff_record 零新增');
    assert.equal(e.s1aAll('dsh:tk-expired').length, writerBefore, 'expired 后 writer 零新增');
    const state = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8'));
    assert.equal(state.tickets['tk-expired'].gateHoldExpired, true);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑯ hold 行不存在：同 ⑮ gate_denied / GATE_HOLD_EXPIRED', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  setGate('ask');
  try {
    const r1 = await e.run(ticket('tk-missing', '/work/tk-missing'), { STATION_ASK_HOLD_ENABLED: '1' });
    e.main.prepare('DELETE FROM collab_gate_hold WHERE hold_id = ?').run(r1.hold_id);
    const r2 = await e.run(ticket('tk-missing', '/work/tk-missing'), { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'gate_denied');
    assert.equal(r2.reason, 'GATE_HOLD_EXPIRED');
    const state = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8'));
    assert.equal(state.tickets['tk-missing'].gateHoldExpired, true);
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑰ gate_held + ticket.ended + 报告失败：走探询分支，不落 failed_done', async () => {
  const e = await makeEnv();
  const stub = makeFetchStub('ok');
  setGate('ask');
  try {
    const id = 'tk-ended-fail';
    const good = { id, title: 'T', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/' + id }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report: { state: 'ready', summary: 'R' } }] };
    const r1 = await e.run(good, { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r1.stage, 'gate_held');
    const hold = getGateHold(e.main, { hold_id: r1.hold_id });
    await decideGateHold(e.main, { hold_id: r1.hold_id, consume_token: hold.consume_token, decision: 'gate_deny' }, { replayHandoff: async () => ({ ok: true }), now: () => Date.now() });
    const t = { id, title: 'T', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/' + id }, ended: { by: 'system', outcome: 'done' }, assignments: [{ state: 'ended', report: { state: 'failed', summary: 'Error: tests failed' } }] };
    const r2 = await e.run(t, { STATION_ASK_HOLD_ENABLED: '1' });
    assert.equal(r2.stage, 'gate_denied');
    const state = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8'));
    assert.notEqual(state.tickets[id].step, 'failed_done');
  } finally {
    stub.restore(); e.main.close();
  }
});

test('⑱ ledger-bridge.mjs 不含原始开关名 STATION_ASK_HOLD_ENABLED', () => {
  const src = fs.readFileSync(new URL('../src/ledger-bridge.mjs', import.meta.url), 'utf8');
  assert.equal((src.match(/STATION_ASK_HOLD_ENABLED/g) || []).length, 0);
});
