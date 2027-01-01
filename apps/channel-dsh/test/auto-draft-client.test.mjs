/**
 * RP26-K03 · auto-draft-client + 桥 `deps.onBlocked` 钩子（卡 §⑧ D 节 D1–D6）：
 * execFile argv 形态 / 临时 evidence 文件用后 unlink / rc=3 → RATE_LIMITED 不抛 / rc=0 → {ok,draft_id} /
 * 超时 → TIMEOUT / 桥集成：onBlocked 被调 1 次恰 6 键 / 缺省 undefined 整段跳过且 syncTicket 返回与基线逐字相等。
 * 零网络、临时库、task-writer 桩；冻结样本取自 ac13c83 树实跑（2026-12-31）。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requestAutoDraft, makeOnBlocked, makeOnBlockedFromEnv, buildEvidenceText, AUTO_DRAFT_TIMEOUT_MS } from '../station/auto-draft-client.mjs';

const tmpDirs = [];
const mkTmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** execFile 桩：记录 argv，按脚本回 cb */
function fakeExec(script) {
  const calls = [];
  const impl = (bin, argv, opts, cb) => { calls.push({ bin, argv, opts }); setImmediate(() => script(calls.length, cb)); };
  impl.calls = calls;
  return impl;
}
const INPUT = { taskId: 'T1', ticketId: 'TK1', reason: 'r', suggestedCode: 'ci_fail', blockReason: 'rework_limit_exceeded' };

test('D2 execFile 被调时 argv 含 workshop auto-draft --task --ticket --reason-code --reason-text --evidence <临时文件>，调用后临时文件被 unlink', async () => {
  const tmpDir = mkTmp('adc-');
  let evPath = '';
  const exec = fakeExec((n, cb) => { evPath = exec.calls[0].argv[exec.calls[0].argv.indexOf('--evidence') + 1]; assert.ok(fs.existsSync(evPath), '调用时临时文件须存在'); cb(null, '{"ok":true,"draft_id":"ad-T1-1"}\n', ''); });
  const r = await requestAutoDraft(INPUT, { s1aBin: '/x/s1a.js', execFileImpl: exec, tmpDir, env: {} });
  const [c] = exec.calls;
  assert.equal(c.bin, '/x/s1a.js');
  for (const k of ['workshop', 'auto-draft', '--task', '--ticket', '--reason-code', '--reason-text', '--evidence']) assert.ok(c.argv.includes(k), `argv 缺 ${k}`);
  assert.equal(c.argv[c.argv.indexOf('--task') + 1], 'T1');
  assert.equal(c.argv[c.argv.indexOf('--ticket') + 1], 'TK1');
  assert.equal(c.argv[c.argv.indexOf('--reason-code') + 1], 'ci_fail');
  assert.equal(c.argv[c.argv.indexOf('--reason-text') + 1], 'rework_limit_exceeded');
  assert.ok(path.dirname(evPath) === tmpDir, '临时文件须落在注入 tmpDir');
  assert.equal(fs.existsSync(evPath), false, '调用后临时文件须被 unlink');
  assert.equal(c.opts.timeout, AUTO_DRAFT_TIMEOUT_MS);
  assert.equal(AUTO_DRAFT_TIMEOUT_MS, 5000);
  assert.deepEqual(r, { ok: true, draft_id: 'ad-T1-1' });
});

test('D2 evidence 文件内容为 {evidence:<脱敏摘要≤2000>}，不含 question/candidates/threshold', async () => {
  const tmpDir = mkTmp('adc-');
  let content = '';
  const exec = fakeExec((n, cb) => { content = fs.readFileSync(exec.calls[0].argv.at(-1), 'utf8'); cb(null, '{"ok":true,"draft_id":"ad-T1-2"}', ''); });
  await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: exec, tmpDir, env: {} });
  const obj = JSON.parse(content);
  assert.deepEqual(Object.keys(obj), ['evidence']);
  assert.equal(typeof obj.evidence, 'string');
  assert.ok(obj.evidence.length <= 2000);
  for (const k of ['question', 'candidates', 'threshold']) assert.equal(k in obj, false);
  assert.ok(buildEvidenceText(INPUT).includes('task=T1') && buildEvidenceText(INPUT).includes('reason_code=ci_fail'));
  assert.equal(buildEvidenceText({ blockReason: 'x'.repeat(5000) }).length, 2000);
});

test('D3 子进程 rc=3 + stderr {"ok":false,"code":"RATE_LIMITED"} → 返回 {ok:false,code:RATE_LIMITED} 不抛；rc=0 → {ok:true,draft_id}', async () => {
  const tmpDir = mkTmp('adc-');
  const err = Object.assign(new Error('exit 3'), { code: 3 });
  const r3 = await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: fakeExec((n, cb) => cb(err, '', '{"ok":false,"code":"RATE_LIMITED"}\n')), tmpDir, env: {} });
  assert.deepEqual(r3, { ok: false, code: 'RATE_LIMITED' });
  const rInv = await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: fakeExec((n, cb) => cb(Object.assign(new Error('exit 3'), { code: 3 }), '', '{"ok":false,"code":"INVALID_ARG"}\n')), tmpDir, env: {} });
  assert.deepEqual(rInv, { ok: false, code: 'INVALID_ARG' });
  const r0 = await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: fakeExec((n, cb) => cb(null, 'noise\n{"ok":true,"draft_id":"ad-T1-3"}\n', '')), tmpDir, env: {} });
  assert.deepEqual(r0, { ok: true, draft_id: 'ad-T1-3' });
});

test('D4 子进程超时（err.killed / SIGTERM）→ {ok:false,code:TIMEOUT} 不抛；其他 spawn 失败 → SPAWN_FAILED', async () => {
  const tmpDir = mkTmp('adc-');
  const timeoutErr = Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' });
  const r = await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: fakeExec((n, cb) => cb(timeoutErr, '', '')), tmpDir, env: {} });
  assert.deepEqual(r, { ok: false, code: 'TIMEOUT' });
  const r2 = await requestAutoDraft(INPUT, { s1aBin: 'x', execFileImpl: fakeExec((n, cb) => cb(Object.assign(new Error('enoent'), { code: 'ENOENT' }), '', 'garbage')), tmpDir, env: {} });
  assert.deepEqual(r2, { ok: false, code: 'SPAWN_FAILED' });
  assert.deepEqual(await makeOnBlocked({})(INPUT), { ok: false, code: 'NOT_CONFIGURED' });
});

// ── 桥集成（D5 / D6）：复用 ledger-bridge 既有测试 harness 形制 ──
const stubDir = mkTmp('adc-stub-');
fs.writeFileSync(path.join(stubDir, 'task-writer-stub.cjs'), `
const { DatabaseSync } = require('node:sqlite'); const path = require('node:path'); let seq = 0;
function open(env) { const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, owner, idempotency_key))\`); return db; }
exports.createTask = function (o) { const db = open(o.env); try { const now = new Date().toISOString();
  const exist = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey); if (exist) return { id: exist.id, inserted: false };
  const id = 'ULID_STUB_' + String(++seq).padStart(6, '0');
  db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now); return { id, inserted: true }; } finally { db.close(); } };
exports.transition = function (id, status, opts) { const db = open(opts.env); try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; } finally { db.close(); } };
exports.setResult = function (id, result, opts) { const db = open(opts.env); try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; } finally { db.close(); } };
`);
process.env.S1A_WRITER_PATH = path.join(stubDir, 'task-writer-stub.cjs');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'local-unit-test-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const { syncTicket, syncAll, pollRound } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });
const opcOntology = loadOntology(path.join(REPO, 'apps/channel-dsh/station/ontology-opc/export.json'));

async function makeBlockedEnv() {
  const dir = mkTmp('adc-sync-');
  const s1aHome = path.join(dir, 's1a'); fs.mkdirSync(s1aHome);
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, owner, idempotency_key))`); sdb.close();
  const mem = new DatabaseSync(':memory:');
  mem.exec(`PRAGMA foreign_keys = ON;
CREATE TABLE domain (domain_id TEXT PRIMARY KEY); INSERT INTO domain VALUES ('d1');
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
INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL);`);
  const { backup } = await import('node:sqlite');
  const consoleFile = path.join(dir, 'console.db'); await backup(mem, consoleFile); mem.close();
  const main = new DatabaseSync(consoleFile);
  const nowVal = 1760000000000;
  const deps = { mainDb: main, ontology: opcOntology, s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: s1aHome }, cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome }, nowMs: () => nowVal };
  const t0 = { id: 'tk-rel-ended', title: '[发版] 无测试配置目录', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: path.join(dir, 'rel-plain') } };
  fs.mkdirSync(t0.execution.directory, { recursive: true });
  await syncTicket({ ...t0, assignments: [] }, deps);
  const tEnded = { ...t0, ended: { by: 'executor', outcome: 'completed', at: '2026-12-30T04:00:00Z' }, assignments: [{ state: 'ended', endedAt: '2026-12-30T04:00:00Z', report: { state: 'ready', summary: '报告写测试全过' } }] };
  const norm = (o) => JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'string' ? v.split(dir).join('<DIR>').split(s1aHome).join('<S1A>') : v)));
  return { main, deps, tEnded, norm, dir };
}

test('D5 桥集成：deps.onBlocked 为函数时，blocked 转移后被调恰 1 次，入参恰 {taskId,ticketId,reason,suggestedCode,blockReason,env} 6 键', async () => {
  const e = await makeBlockedEnv();
  try {
    const calls = [];
    const r = await syncTicket(e.tEnded, { ...e.deps, onBlocked: async (ev) => { calls.push(ev); return { ok: true, draft_id: 'ad-x' }; } });
    assert.equal(r.stage, 'gate_failed_blocked');
    assert.equal(calls.length, 1, `onBlocked 应恰调 1 次，实测 ${calls.length}`);
    const ev = calls[0];
    assert.deepEqual(Object.keys(ev).sort(), ['blockReason', 'env', 'reason', 'suggestedCode', 'taskId', 'ticketId']);
    assert.equal(ev.taskId, r.task_id);
    assert.equal(ev.ticketId, 'tk-rel-ended');
    assert.equal(ev.suggestedCode, r.reason_code);
    assert.equal(ev.blockReason, 'official_retry_unsupported');
    assert.equal(ev.reason, `hard gate fail ${r.reason_code}: official_retry_unsupported`);
    assert.equal(typeof ev.env, 'object');
    assert.ok(ev.env.S1A_HOME);
  } finally { e.main.close(); }
});

test('D5 桥集成：onBlocked 抛异常 / 返回失败 → 不影响 blocked 结果、不抛、不发卡', async () => {
  const e = await makeBlockedEnv();
  try {
    const r = await syncTicket(e.tEnded, { ...e.deps, onBlocked: async () => { throw new Error('hook boom'); } });
    assert.equal(r.stage, 'gate_failed_blocked');
    const e2 = await makeBlockedEnv();
    try {
      const r2 = await syncTicket(e2.tEnded, { ...e2.deps, onBlocked: async () => ({ ok: false, code: 'RATE_LIMITED' }) });
      assert.equal(r2.stage, 'gate_failed_blocked');
    } finally { e2.main.close(); }
  } finally { e.main.close(); }
});

// D6 冻结样本：ac13c83 树（无 onBlocked）实跑，路径归一后逐字相等（2026-12-31 S1 取样）
const FROZEN = {"ticket":"tk-rel-ended","session_id":"worker-tk-rel-ended","task_id":"ULID_STUB_000003","org_id":"u1","stage":"gate_failed_blocked","object_ref":"<DIR>/rel-plain","main_state":"assigned","gate":{"status":"fail","checks":[],"reason":"缺少检查目标目录 dir 或目录不在受管代码仓范围内（fail-closed）","reason_code":"NEED_PROOF","scope":"code"},"reworkCount":1,"reason_code":"NEED_PROOF"};

test('D6 回归约束：deps.onBlocked 缺省 undefined → 整段跳过，syncTicket 返回与基线冻结样本逐字相等', async () => {
  const e = await makeBlockedEnv();
  try {
    const r = await syncTicket(e.tEnded, e.deps);
    const got = e.norm(r);
    // task_id 由桩 writer 自增（同进程内前序用例已消耗序号），按形态而非序号比对
    assert.match(got.task_id, /^ULID_STUB_\d{6}$/);
    const { task_id: _g, ...gotRest } = got;
    const { task_id: _f, ...frozenRest } = FROZEN;
    assert.equal(JSON.stringify(gotRest), JSON.stringify(frozenRest));
    assert.equal(e.norm(r).stage, FROZEN.stage);
  } finally { e.main.close(); }
});

test('D3 端到端：execFile 真调本地 s1a workshop auto-draft（S1A_AUTO_DRAFT_BIN 指向 worktree bin/s1a.js）→ rc=0 建草、第 4 次 rc=3 → RATE_LIMITED', async (t) => {
  const bin = process.env.S1A_AUTO_DRAFT_BIN;
  if (!bin || !fs.existsSync(bin)) { t.skip('未设 S1A_AUTO_DRAFT_BIN，跳过真子进程用例'); return; }
  const home = mkTmp('adc-e2e-');
  const env = { ...process.env, S1A_HOME: home, S1A_CRITERIA_DIR: path.join(home, 'criteria') };
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, [bin, 'migrate'], { env, stdio: 'ignore' });
  const deps = { s1aBin: bin, env, execFileImpl: (b, argv, o, cb) => import('node:child_process').then(({ execFile }) => execFile(process.execPath, [b, ...argv], o, cb)) };
  const input = { taskId: 'e2e', ticketId: 'tk-e2e', suggestedCode: 'ci_fail', blockReason: 'rework_limit_exceeded' };
  const r1 = await requestAutoDraft(input, deps);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.match(r1.draft_id, /^ad-e2e-\d+$/);
  const r2 = await requestAutoDraft(input, deps); const r3 = await requestAutoDraft(input, deps);
  assert.equal(r2.ok, true); assert.equal(r3.ok, true);
  const r4 = await requestAutoDraft(input, deps);
  assert.deepEqual(r4, { ok: false, code: 'RATE_LIMITED' });
  const rows = execFileSync(process.execPath, [bin, 'workshop', 'draft', 'list'], { env, encoding: 'utf8' }).trim().split('\n');
  assert.equal(rows.length, 3);
});

// ── O-15 G-1：启动路径装配（makeOnBlockedFromEnv）+ pollRound/syncAll 透传链 ──

test('D7 makeOnBlockedFromEnv：bin 取 SOFAGENT_S1A_BIN（deps.s1aBin 覆盖）；未配 → NOT_CONFIGURED 不抛', async () => {
  const calls = [];
  const exec = fakeExec((n, cb) => { calls.push(n); cb(null, '{"ok":true,"draft_id":"ad-env-1"}', ''); });
  const hook = makeOnBlockedFromEnv({ SOFAGENT_S1A_BIN: '/env/s1a.js' }, { execFileImpl: exec, env: {} });
  const r = await hook(INPUT);
  assert.equal(exec.calls[0].bin, '/env/s1a.js');
  assert.deepEqual(r, { ok: true, draft_id: 'ad-env-1' });
  const hook2 = makeOnBlockedFromEnv({ SOFAGENT_S1A_BIN: '/env/s1a.js' }, { s1aBin: '/override/s1a.js', execFileImpl: exec, env: {} });
  await hook2(INPUT);
  assert.equal(exec.calls[1].bin, '/override/s1a.js');
  const hook3 = makeOnBlockedFromEnv({}, {});
  assert.deepEqual(await hook3(INPUT), { ok: false, code: 'NOT_CONFIGURED' });
});

test('D8 装配链：syncAll 携带装配好的 onBlocked，blocked 落定后钩子恰调 1 次、6 键入参；RATE_LIMITED 回执不阻断 blocked 结果', async () => {
  const e = await makeBlockedEnv();
  try {
    const hookCalls = [];
    const exec = fakeExec((n, cb) => cb(null, '{"ok":false,"code":"RATE_LIMITED"}', ''));
    const hook = makeOnBlockedFromEnv({ SOFAGENT_S1A_BIN: '/x/s1a.js' }, { execFileImpl: exec, env: {} });
    const deps8 = { ...e.deps, onBlocked: async (ev) => { hookCalls.push(ev); return hook(ev); } };
    const dshFile = path.join(e.dir, 'dsh.sqlite');
    const dd = new DatabaseSync(dshFile);
    dd.exec('CREATE TABLE ticket (value TEXT)');
    dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify(e.tEnded));
    dd.close();
    const cfg8 = { ...e.deps.cfg, dshDb: dshFile, consoleDb: path.join(e.dir, 'console.db') };
    const out = await syncAll(cfg8, { deps: deps8 });
    assert.equal(out.length, 1);
    assert.equal(out[0].stage, 'gate_failed_blocked');
    assert.equal(hookCalls.length, 1, `onBlocked 应恰调 1 次，实测 ${hookCalls.length}`);
    const ev = hookCalls[0];
    assert.deepEqual(Object.keys(ev).sort(), ['blockReason', 'env', 'reason', 'suggestedCode', 'taskId', 'ticketId']);
    assert.equal(ev.ticketId, 'tk-rel-ended');
    assert.equal(ev.blockReason, 'official_retry_unsupported');
    assert.equal(exec.calls[0].bin, '/x/s1a.js');
    assert.equal(exec.calls[0].argv.includes('workshop') && exec.calls[0].argv.includes('auto-draft'), true);
  } finally { e.main.close(); }
});

test('D9 pollRound 把 deps（含装配好的 onBlocked）原样透传给 sync', async () => {
  const bridgeDeps = { onBlocked: makeOnBlockedFromEnv({ SOFAGENT_S1A_BIN: '/x/s1a.js' }, { execFileImpl: fakeExec(() => {}), env: {} }) };
  let received = null;
  await pollRound({ opt: {}, envLike: {}, deps: bridgeDeps, sync: async (_cfg, opts) => { received = opts.deps; return []; } });
  assert.equal(typeof received.onBlocked, 'function');
  assert.equal(received.onBlocked, bridgeDeps.onBlocked);
});
