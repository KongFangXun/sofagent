// DF2-S2 F-1：ledger-bridge DF2 挂点（live 票停在 submitted 后 ended → 清 worktree）行为回归。
// 七场景：(a) 触发  (b) 一次性守卫  (c) 与 person-stop 出口互斥  (d) 时序拒后重试  (d2) 混合返回置位  (e) 抛异常置位  (f) 畸形返回。
// 置位判据 `removedN > 0 || skippedN === 0` 两个子句各由一场景钉住：(d) 钉 skipped 非空、(d2) 钉 removed 非空。
// 环境：照搬 ledger-bridge.test.mjs 的 makeSyncEnv（内存桩 task-writer + 临时 s1a/console 库，零网络）。
// cleanup 注入：deps.cleanupEndedWorktree（默认回落 import）。DF2 挂点 + DE1 三处（history / person-stop / failed_done）共用此注入点。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

// 隔离：避免模块顶层 require 生产 s1a task-writer；仅用临时目录桩文件
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cleanup-hook-'));
const stubWriter = path.join(stubDir, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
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
    const exist = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (exist) return { id: exist.id, inserted: false };
    const id = 'ULID_STUB_DF2_' + o.idempotencyKey.replace(/[^a-zA-Z0-9]/g, '').slice(-12);
    const now = new Date().toISOString();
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

const { syncTicket } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { buildOntology } = await import('../../bridge/src/ontology.mjs');

// 门控桩：固定放行，只测挂点不走真实硬门禁
const origGateCheck = ports.gate.check;
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });

const tempDirs = [stubDir];
test.after(() => {
  ports.gate.check = origGateCheck;
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

const rawTestOntology = {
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
const testOntology = buildOntology(rawTestOntology, 'unit');

async function makeSyncEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-hook-sync-'));
  tempDirs.push(dir);
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL,
    trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))`);
  sdb.close();
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL CHECK (im_source IN ('feishu','wecom','dingtalk','manual')), im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id), domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL), ('u2','d1','user','u2','manual',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL);
  `);
  const consoleFile = path.join(dir, 'console.db');
  await backup(mem, consoleFile);
  mem.close();
  const main = new DatabaseSync(consoleFile);
  const statePath = path.join(dir, 'state.json');
  const cleanupCalls = [];
  const run = (t, extraDeps = {}) => syncTicket(t, {
    mainDb: main, ontology: testOntology, s1aHome, skipCard: true,
    s1aEnv: { ...process.env, S1A_HOME: s1aHome },
    cfg: { statePath, domainId: 'd1', s1aHome },
    cleanupEndedWorktree: (ticketId, opts) => { cleanupCalls.push({ ticketId, hasLog: typeof opts?.log === 'function' }); return { removed: [], skipped: [], orphanBranches: [] }; },
    ...extraDeps,
  });
  const readRec = (ticketId) => {
    const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return j.tickets?.[ticketId] ?? null;
  };
  return { dir, main, run, readRec, cleanupCalls };
}

// live 票 ready 报告：首轮即走 dispatched → 硬门禁 → submitted
function liveTicket(id) {
  return {
    id, title: `DF2 ${id}`,
    mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
    execution: { directory: `/work/${id}` },
    artifacts: [{ path: 'deliverables/report.md' }],
    assignments: [{ state: 'ended', report: { state: 'ready', summary: `${id} READY` } }],
  };
}

test('(a) 触发：live 票停在 submitted 后 ended.by=executor → DF2 挂点调 cleanup 1 次、cleanupDone 持久化', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-a');
    const r1 = await e.run(t);
    assert.equal(r1.stage, 'submitted', `首轮应到 submitted: ${JSON.stringify(r1)}`);
    assert.equal(e.readRec(t.id).mode, 'live');
    assert.equal(e.readRec(t.id).step, 'submitted');
    assert.equal(e.cleanupCalls.length, 0, '票未 ended 时不触发清理');

    // 票 ended（executor 结清）：live 模式已固化，不进 history 块；by!==person 不进 person-stop
    const r2 = await e.run({ ...t, ended: { by: 'executor', outcome: 'completed', at: '2026-12-31T00:00:00Z' } });
    assert.equal(e.cleanupCalls.length, 1, `cleanup 应恰好调 1 次: ${JSON.stringify(e.cleanupCalls)}`);
    assert.equal(e.cleanupCalls[0].ticketId, t.id);
    assert.equal(e.cleanupCalls[0].hasLog, true);
    const rec2 = e.readRec(t.id);
    assert.equal(rec2.cleanupDone, true, 'cleanupDone 须置位');
    assert.equal(rec2.step, 'submitted', '挂点不改 step');
    assert.equal(rec2.mode, 'live');
    assert.equal(r2.stage, 'submitted');
  } finally { e.main.close(); }
});

test('(b) 守卫：cleanupDone 已 true 再跑一轮 → cleanup 不再调', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-b');
    await e.run(t);
    await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } });
    assert.equal(e.cleanupCalls.length, 1);
    assert.equal(e.readRec(t.id).cleanupDone, true);

    // 再跑两轮：守卫 `!rec.cleanupDone` 拦截，cleanup 零新增
    await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } });
    await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } });
    assert.equal(e.cleanupCalls.length, 1, `守卫失效，cleanup 被重复调用: ${JSON.stringify(e.cleanupCalls)}`);
    assert.equal(e.readRec(t.id).cleanupDone, true);
  } finally { e.main.close(); }
});

test('(c) 互斥：ended.by=person → 走 person-stop 出口 stage=cancelled，DF2 挂点不触发、cleanupDone 不置位', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-c');
    await e.run(t);
    assert.equal(e.readRec(t.id).step, 'submitted');

    const r2 = await e.run({ ...t, ended: { by: 'person', outcome: 'stopped', at: '2026-12-31T00:00:00Z' } });
    assert.equal(r2.stage, 'cancelled', `person-stop 应出 cancelled: ${JSON.stringify(r2)}`);
    assert.equal(e.readRec(t.id).step, 'cancelled');
    // R1 异议 5 后 DE1 三处（history / person-stop / failed_done）也走 deps → person-stop 出口自身的清理会打到同一注入点，记 1 次是 DE1 的、不是 DF2 挂点的。
    // DF2 挂点互斥判据因此不看调用次数，看：挂点条件 step==='submitted' 已不成立（step=cancelled 且出口在挂点前 return）+ cleanupDone 未置位（置位逻辑只存在于 DF2 挂点）。
    assert.equal(e.cleanupCalls.length, 1, `person-stop 的 DE1 清理应经 deps 调 1 次: ${JSON.stringify(e.cleanupCalls)}`);
    assert.equal(e.cleanupCalls[0].ticketId, t.id);
    assert.equal(e.readRec(t.id).cleanupDone, undefined, 'DF2 挂点未进入，cleanupDone 应为 undefined');
  } finally { e.main.close(); }
});

test('(d) 时序拒后重试：首轮门禁 skip（removed 空、skipped 非空）→ cleanupDone 不置位；次轮 removed → 置位，cleanup 共调 2 次', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-d');
    const results = [
      { removed: [], skipped: ['/root/src/work/x-abc'], orphanBranches: [] },  // 第一轮：分支未合入 / 脏树 / locked → 门禁拒
      { removed: ['/root/src/work/x-abc'], skipped: [], orphanBranches: [] },   // 第二轮：主仓 ff 后放行
    ];
    const injected = { cleanupEndedWorktree: (ticketId, opts) => { e.cleanupCalls.push({ ticketId, hasLog: typeof opts?.log === 'function' }); return results[e.cleanupCalls.length - 1]; } };
    await e.run(t, injected);
    assert.equal(e.readRec(t.id).step, 'submitted');

    const ended = { ...t, ended: { by: 'executor', outcome: 'completed', at: '2026-12-31T00:00:00Z' } };
    const r2 = await e.run(ended, injected);
    assert.equal(e.cleanupCalls.length, 1);
    const rec2 = e.readRec(t.id);
    assert.equal(rec2.cleanupDone, undefined, `时序拒不应置位 cleanupDone: ${JSON.stringify(rec2)}`);
    assert.equal(rec2.step, 'submitted', '挂点不改 step');

    const r3 = await e.run(ended, injected);
    assert.equal(e.cleanupCalls.length, 2, `未置位应下轮重试 cleanup: ${JSON.stringify(e.cleanupCalls)}`);
    assert.equal(e.cleanupCalls[1].ticketId, t.id);
    assert.equal(e.cleanupCalls[1].hasLog, true);
    assert.equal(e.readRec(t.id).cleanupDone, true, 'removed 后须置位');
    assert.equal(r2.stage, 'submitted');
    assert.equal(r3.stage, 'submitted');

    // 置位后第三轮：守卫拦截，不再调
    await e.run(ended, injected);
    assert.equal(e.cleanupCalls.length, 2, `置位后不应再调 cleanup: ${JSON.stringify(e.cleanupCalls)}`);
  } finally { e.main.close(); }
});

test('(d2) 混合返回：removed 非空且 skipped 非空（同票多目录，部分已清）→ 置位不重试', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-d2');
    const origErr = console.error;
    const errLines = [];
    console.error = (...a) => errLines.push(a.map(String).join(' '));
    let cleanupCalls = 0;
    const injected = { cleanupEndedWorktree: () => { cleanupCalls++; return { removed: ['/root/src/work/x-abc'], skipped: ['/root/src/work/y-abc'], orphanBranches: [] }; } };
    let r2;
    try {
      await e.run(t, injected);
      r2 = await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } }, injected);
    } finally { console.error = origErr; }
    assert.equal(r2.stage, 'submitted');
    assert.equal(cleanupCalls, 1, `票 ended 后应恰好调 1 次: calls=${cleanupCalls}`);
    assert.equal(e.readRec(t.id).cleanupDone, true, 'removed 非空即置位（部分已清，不重试）');
    assert.ok(!errLines.some((l) => l.includes('deferred for')), `removed 非空不应打 deferred: ${JSON.stringify(errLines)}`);

    // 置位后不重试
    await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } }, injected);
    assert.equal(cleanupCalls, 1, `混合返回置位后不应重试 cleanup: calls=${cleanupCalls}`);
  } finally { e.main.close(); }
});

test('(e) 抛异常置位：cleanup throw → cleanupDone 置位不重试，异常不外抛', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-e');
    const origErr = console.error;
    const errLines = [];
    console.error = (...a) => errLines.push(a.map(String).join(' '));
    const boom = { cleanupEndedWorktree: () => { throw new Error('boom'); } };
    let r2;
    try {
      await e.run(t, boom);
      r2 = await e.run({ ...t, ended: { by: 'executor', outcome: 'completed', at: '2026-12-31T00:00:00Z' } }, boom);
    } finally { console.error = origErr; }
    assert.equal(r2.stage, 'submitted', `抛异常不应中断 syncTicket: ${JSON.stringify(r2)}`);
    const rec2 = e.readRec(t.id);
    assert.equal(rec2.cleanupDone, true, '抛异常须置位（不重试）');
    assert.ok(errLines.some((l) => l.includes('[worktree-cleanup] threw for') && l.includes('boom')), `应 console.error 记异常: ${JSON.stringify(errLines)}`);

    // 置位后不重试：换成会计数的 mock，再跑一轮应零调用
    let retried = 0;
    await e.run({ ...t, ended: { by: 'executor', outcome: 'completed' } }, { cleanupEndedWorktree: () => { retried++; return { removed: [], skipped: [], orphanBranches: [] }; } });
    assert.equal(retried, 0, '抛异常置位后不应重试 cleanup');
  } finally { e.main.close(); }
});

test('(f) 畸形返回：cleanup 返回缺字段的 {} → 不抛、置位不重试', async () => {
  const e = await makeSyncEnv();
  try {
    const t = liveTicket('tk-df2-f');
    let calls = 0;
    const injected = { cleanupEndedWorktree: () => { calls++; return {}; } };
    await e.run(t, injected);
    const ended = { ...t, ended: { by: 'executor', outcome: 'completed' } };
    const r2 = await e.run(ended, injected);
    assert.equal(r2.stage, 'submitted', `畸形返回不应中断 syncTicket: ${JSON.stringify(r2)}`);
    assert.equal(e.readRec(t.id).cleanupDone, true, '畸形返回视为已处理，须置位');
    await e.run(ended, injected);
    assert.equal(calls, 1, `畸形返回置位后不应重试: calls=${calls}`);
  } finally { e.main.close(); }
});
