// apps/channel-dsh/test/chat-ticket.test.mjs · RP26-K14 对话票（闲聊）分流 S3 裁定回归
// 最高原则：闲聊票不撞硬门禁；交付票行为与 decideCodeGate/runHardGate 基线 0f06827 逐字一致；off / HTTP-on 双路径零真实外呼。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k14-chat-ticket-'));

// off 路径 s1a task-writer 桩：落临时 s1a.db 并记 transition-log.jsonl（含 reason），支持 __k14TransitionHook 注入并发/故障；绝不连真实 s1a
const stubWriter = path.join(tmp, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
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
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const now = new Date().toISOString();
    const hit = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (hit) return { id: hit.id, inserted: false };
    const id = 'ULID_K14_' + String(++seq).padStart(6, '0');
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.__rawTransition = function (id, status, opts) {
  const db = open(opts.env);
  try {
    db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id);
    fs.appendFileSync(path.join(opts.env.S1A_HOME, 'transition-log.jsonl'), JSON.stringify({ id, status, reason: String(opts.reason || '') }) + '\\n');
    return { id, to: status };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) {
  if (typeof globalThis.__k14TransitionHook === 'function') {
    const r = globalThis.__k14TransitionHook(id, status, opts, () => exports.__rawTransition(id, status, opts));
    if (r !== undefined) return r;
  }
  return exports.__rawTransition(id, status, opts);
};
exports.setResult = function (id, result, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; }
  finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stubWriter;
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'k14-test-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;
delete process.env.STATION_BRIDGE_HTTP;

const { syncTicket, decideCodeGate, decideChatTicket, runHardGate } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { handoff } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { readOntologyMeta } = await import('../../console/src/ontology-meta.mjs');

const origGateCheck = ports.gate.check;
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'k14 unit gate', retryable: false });
const origFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('K-14 单测禁止真实外呼'); };
test.after(() => {
  globalThis.__k14TransitionHook = null;
  ports.gate.check = origGateCheck;
  globalThis.fetch = origFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const opcOntoFile = path.join(REPO, 'apps/channel-dsh/station/ontology-opc/export.json');
const opcOntology = loadOntology(opcOntoFile);
const ACTOR = { source: 'feishu', id: 'ou_u1' };
const passGate = () => ({ status: 'pass', checks: [], reason: 'unit gate pass' });
const gitOut = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const statOf = (f) => { const s = fs.statSync(f); return { ino: s.ino, mtimeMs: s.mtimeMs }; };
const readRec = (stateFile, id) => JSON.parse(fs.readFileSync(stateFile, 'utf8')).tickets[id];

// R4 时间锚夹具常量：票开始时间固定为 CHAT_TICKET_START_ISO（createdAt），基线 commit 回拨到票开始前 10 分钟，避免混用 Date.now() 临界抖动
const CHAT_TICKET_START_ISO = '2026-12-31T00:10:00.000Z';
const CHAT_TICKET_START_MS = Date.parse(CHAT_TICKET_START_ISO);
const CHAT_BASE_COMMIT_ISO = new Date(CHAT_TICKET_START_MS - 600_000).toISOString();

function gitInitRepo(root, name = 'repo', baseDateIso = CHAT_BASE_COMMIT_ISO) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init', '--date', baseDateIso], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_DATE: baseDateIso, GIT_COMMITTER_DATE: baseDateIso },
  });
  return dir;
}

function gitCommitAll(dir, msg, dateIso) {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', msg, ...(dateIso ? ['--date', dateIso] : [])], {
    cwd: dir,
    env: dateIso ? { ...process.env, GIT_AUTHOR_DATE: dateIso, GIT_COMMITTER_DATE: dateIso } : process.env,
  });
  return gitOut(dir, ['rev-parse', 'HEAD']);
}

// ── off 集成 harness（真实主仓 sqlite + 桩 s1a writer）──
async function makeOffEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'off-'));
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id), domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL);
  `);
  const consoleDb = path.join(dir, 'console.db');
  await backup(mem, consoleDb);
  mem.close();
  const mainDb = new DatabaseSync(consoleDb);
  const calls = { handoff: [], runHardGate: 0 };
  const ontology = opts.ontology || opcOntology;
  const run = (t, extraDeps = {}) => syncTicket(t, {
    mainDb, ontology, s1aHome, skipCard: false,
    s1aEnv: { S1A_HOME: s1aHome, STATION_BRIDGE_HTTP: '0', STATION_LANGFUSE_ENABLED: 'off', PATH: process.env.PATH, ...(opts.s1aEnv || {}), ...(extraDeps.s1aEnv || {}) },
    cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome, mainBot: 'b.triage', consoleDb, ...(opts.cfg || {}), ...(extraDeps.cfg || {}) },
    handoff: async (...a) => { calls.handoff.push(a[3]); return handoff(...a); },
    runHardGate: (...a) => { calls.runHardGate++; return passGate(); },
    ...extraDeps,
  });
  const transitions = () => {
    const f = path.join(s1aHome, 'transition-log.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s)) : [];
  };
  return { dir, s1aHome, mainDb, calls, run, transitions, stateFile: path.join(dir, 'state.json') };
}

// ── HTTP-on harness（注入 httpClient，埋毒本地 s1a.db / 不存在 console.db，证明零本地库读写）──
function makeHttpEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'http-on-'));
  const s1aHome = path.join(dir, 's1a-no-local-db');
  fs.mkdirSync(s1aHome, { recursive: true });
  const poisonPath = path.join(s1aHome, 's1a.db');
  fs.writeFileSync(poisonPath, 'NOT_A_SQLITE_DB_POISON');
  const objects = new Map();
  const taskStatus = new Map();
  const calls = { transition: [], handoff: [], getTask: 0, setResult: 0, createTask: 0, runHardGate: 0 };
  let seq = 0;
  const httpClient = {
    async getOntologyMeta() { return readOntologyMeta(opcOntoFile); },
    async readIdentity({ source, userid }) { return source === 'feishu' && userid === 'ou_u1' ? { org_id: 'u1', domain_id: 'd1', retired_at: null } : null; },
    async readOrgNode(id) { return { org_id: id, domain_id: 'd1', retired_at: null }; },
    async readRoleGrant() { return ['signer']; },
    async readTaskLink() { return null; },
    async readApproval() { return null; },
    async getObject(ref) {
      const o = objects.get(ref);
      return o ? { ok: true, object_ref: ref, object_type: o.object_type, state: o.state, version: o.version } : { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '对象不存在' } };
    },
    async getObjectView(ref) {
      const o = objects.get(ref);
      return o ? { object_ref: ref, state: o.state, version: o.version } : null;
    },
    async createObject(a) {
      const known = opts.includeReleaseInOntology === false
        ? new Set(['tech-dev', 'dev-task', 'rule-change'])
        : new Set(['tech-dev', 'dev-task', 'release-batch', 'rule-change']);
      const otype = known.has(a.object_type) ? a.object_type : 'tech-dev';
      objects.set(a.object_ref, { object_type: otype, state: 'draft', version: 1 });
      return { ok: true, object_ref: a.object_ref, object_type: otype, state: 'draft', version: 1 };
    },
    async handoff(a) {
      calls.handoff.push(a.action_id);
      const o = objects.get(a.object_ref);
      if (!o) return { ok: false, error: { code: 'ANCHOR_NOT_FOUND' } };
      o.version += 1;
      o.state = a.action_id === 'reroute' ? 'assigned' : 'pending_sign';
      return { ok: true, receipt_id: 'rc_' + o.version, task_id: a.task_id || 't', version: o.version, state: o.state };
    },
    async createTask(a) {
      calls.createTask++;
      const id = 'HT_' + (++seq);
      taskStatus.set(id, 'pending');
      return { ok: true, id, inserted: true, tenant_id: 'u1' };
    },
    async getTask(id) { calls.getTask++; return taskStatus.has(id) ? { id, status: taskStatus.get(id), result: null } : null; },
    async transitionTask(id, to, o) {
      calls.transition.push({ id, to, request_id: o?.request_id, reason: o?.reason });
      if (typeof opts.transitionBehavior === 'function') {
        const r = opts.transitionBehavior(id, to, o, {
          status: () => taskStatus.get(id),
          setStatus: (s) => taskStatus.set(id, s),
        });
        if (r !== undefined) return r;
      }
      if (taskStatus.get(id) === 'cancelled' && to === 'cancelled') {
        return { ok: false, error: { code: 'STATE_CONFLICT', message: 'same status' } };
      }
      taskStatus.set(id, to);
      return { ok: true, id, to };
    },
    async setResult() { calls.setResult++; return { ok: true }; },
    async sealEvent() { return { ok: true }; },
  };
  const deps = {
    ontology: { ...opcOntology, source: opcOntoFile },
    httpClient,
    s1aHome,
    skipCard: false,
    s1aEnv: { S1A_HOME: s1aHome, STATION_BRIDGE_HTTP: '1', STATION_LANGFUSE_ENABLED: 'off', PATH: process.env.PATH, ...(opts.s1aEnv || {}) },
    cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome, mainBot: 'b.triage', consoleDb: path.join(dir, 'nonexistent-dir', 'console.db'), ...(opts.cfg || {}) },
    runHardGate: () => { calls.runHardGate++; return passGate(); },
  };
  return {
    dir, s1aHome, objects, taskStatus, calls, httpClient, deps, stateFile: path.join(dir, 'state.json'), poisonPath,
    run: (t, extraDeps = {}) => syncTicket(t, { ...deps, ...extraDeps }),
    assertNoLocalDbTouched: () => {
      assert.equal(fs.readFileSync(poisonPath, 'utf8'), 'NOT_A_SQLITE_DB_POISON', 'HTTP-on 不得打开本地埋毒 s1a.db');
      assert.equal(fs.existsSync(deps.cfg.consoleDb), false, 'HTTP-on 不得创建/打开本地 console.db');
    },
  };
}

const liveChatTicket = (id, dir, reportExtra = {}, extra = {}) => ({
  id, title: '闲聊问答', mandate: { actor: ACTOR }, createdAt: CHAT_TICKET_START_ISO,
  ...(dir ? { execution: { directory: dir } } : {}),
  assignments: [{ state: 'ended', report: { state: 'ready', summary: '收到，这是回复。', ...reportExtra } }],
  ...extra,
});

// ════════════════════════ a / B2 / c：纯函数与门禁基线保护 ════════════════════════

test('K-14 a) decideCodeGate 与基线逐字一致：带 artifacts 交付票 baseSha===HEAD 干净仓命中 repo matchedRule 仍 run:true 且 runHardGate 真跑规则得 pass', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'gate-baseline-'));
  const dir = gitInitRepo(root);
  fs.writeFileSync(path.join(dir, 'test-a.mjs'), 'process.exit(0);\n');
  gitCommitAll(dir, 'add rule script');
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const profiles = {
    managedRoots: [root],
    rules: [{ name: 'unit-rule', repo: 'sofagent', commands: [['node', 'test-a.mjs']] }],
  };
  const ticket = { id: 'gate-ro-art', title: '交付票', createdAt: new Date(Date.now() - 60000).toISOString(), artifacts: [{ path: 'deliverables/report.md' }], execution: { directory: dir } };
  const ctx = { baseHeadSha: head, baseHeadTrusted: true, repoName: 'sofagent' };
  const dec = decideCodeGate('dev-task', ticket, dir, profiles, ctx);
  assert.equal(dec.run, true, '基线 matchedRule 优先于只读判定：带 artifacts 命中规则必须 run:true');
  assert.equal(dec.matchedRule?.name, 'unit-rule');
  assert.equal(dec.reason, '命中门禁规则 unit-rule');
  const g = runHardGate('dev-task', ticket, dir, { managedRoots: [root], baseHeadSha: head, baseHeadTrusted: true, repoName: 'sofagent', profiles });
  assert.equal(g.status, 'pass', JSON.stringify(g));
  assert.equal(g.scope, 'code');

  // 基线 reason 文案抽查（逐字一致）
  assert.equal(decideCodeGate('dev-task', {}, '', profiles, {}).reason, '无 execution.directory（纯问答/无目录票），免代码测试门禁');
  assert.equal(decideCodeGate('release-batch', {}, dir, profiles, {}).reason, 'release-batch 不允许只读免检，必须执行硬门禁');
  // 基线只读判定：无 matchedRule 时 baseHeadSha===HEAD 且无改动 → run:false
  const decRo = decideCodeGate('dev-task', { id: 'ro-no-rule', title: '只读' }, dir, { managedRoots: [root], rules: [] }, { baseHeadSha: head, baseHeadTrusted: true });
  assert.equal(decRo.run, false);
  assert.equal(decRo.reason, '基线 HEAD 未变且未检出源码文件改动');
});

test('K-14 B2 阳性对照（S3 口径）：非 git 空目录 + 配 matchedRule → decideChatTicket 判可闲聊（B 类）且不跑规则；decideCodeGate 保持基线 run:true 不被污染', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'b2-'));
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir);
  const profiles = { managedRoots: [root], rules: [{ name: 'sofagent-core-v2', match: emptyDir, commands: [['node', 'nonexistent-rule.mjs']] }] };
  const pure = decideChatTicket({
    ticket: { id: 'b2', title: '回复收到' }, envLike: {}, dir: emptyDir, curObjectType: 'dev-task',
    lastReport: { state: 'ready', summary: '好' }, managedRoots: [root],
  });
  assert.equal(pure.chat, true);
  assert.equal(pure.cls, 'B');

  const codeDec = decideCodeGate('dev-task', { id: 'b2', title: '回复收到' }, emptyDir, profiles, {});
  assert.equal(codeDec.run, true, 'decideCodeGate 基线语义：matchedRule 先于非 git 只读判定');
  assert.equal(codeDec.matchedRule?.name, 'sofagent-core-v2');

  const e = await makeOffEnv();
  try {
    const t = liveChatTicket('tk-b2-empty-rule', emptyDir);
    await e.run({ ...t, assignments: [] }, { gateOpts: { managedRoots: [root], profiles } });
    e.calls.runHardGate = 0; e.calls.handoff.length = 0;
    const r = await e.run(t, { gateOpts: { managedRoots: [root], profiles } });
    assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
    assert.equal(e.calls.runHardGate, 0);
    assert.equal(e.calls.handoff.length, 0);
  } finally { e.mainDb.close(); }
});

test('K-14 c) decideChatTicket 纯函数矩阵：类型/报告/多层交付信号/目录 A-B-C 精确边界与 provenOldHead 对照', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'pure-c-'));
  const dir = gitInitRepo(root, 'clean');
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const baseArgs = {
    ticket: { id: 'p1', title: '问个问题', createdAt: CHAT_TICKET_START_ISO }, envLike: {}, dir, curObjectType: 'dev-task',
    lastReport: { state: 'ready', summary: '答案' }, chatBaselineHeadSha: head, baseHeadTrusted: true, managedRoots: [root],
  };
  const c0 = decideChatTicket(baseArgs);
  assert.deepEqual([c0.chat, c0.cls], [true, 'C']);

  // R4 时间锚：ticketStartMs 读 ticket.createdAt；缺失/非法时间时 C 类否决，A/B 类不受影响
  assert.equal(Date.parse(baseArgs.ticket.createdAt), CHAT_TICKET_START_MS);
  const noCreatedAt = { ...baseArgs, ticket: { id: 'p1-nc', title: '问个问题' } };
  assert.equal(decideChatTicket(noCreatedAt).chat, false, 'ticket 缺 createdAt 等开始时间时 C 类否决');
  for (const badTime of ['not-a-date', null, '']) {
    assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, createdAt: badTime } }).chat, false, `createdAt=${String(badTime)} C 类否决`);
  }
  assert.equal(decideChatTicket({ ...baseArgs, dir: '' }).cls, 'A', 'A 类不受时间锚影响');
  assert.equal(decideChatTicket({ ...noCreatedAt, dir: '' }).cls, 'A', 'A 类无 createdAt 仍可闲聊');

  // 1) 类型
  assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, title: '[发版] 看下' } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, title: '[判据] 看下' } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, title: '[release] v1' } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, envLike: { STATION_OBJECT_TYPE: 'rule-change' } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, envLike: { STATION_OBJECT_TYPE: 'tech-dev' } }).chat, true);
  assert.equal(decideChatTicket({ ...baseArgs, curObjectType: 'release-batch' }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, curObjectType: 'rule-change' }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, curObjectType: 'tech-dev' }).chat, true);
  assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, object_type: 'dev-task', meta: { object_type: 'dev-task' }, title: '[发版] 伪装' } }).chat, false, '不采信 ticket 自带 object_type 降级');

  // 2) 报告状态
  assert.equal(decideChatTicket({ ...baseArgs, lastReport: { state: 'completed', summary: 'x' } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, lastReport: null }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, lastReport: { state: ' ready ', summary: 'x' } }).chat, true);

  // 3) 多层交付信号矩阵
  const sigTicketFields = [
    { artifacts: ['a.md'] }, { artifacts: 'a.md' }, { artifacts: { p: 'a.md' } }, { artifacts: new Set(['a']) },
    { product: { pr: 'https://x/pr/1' } }, { follows: [{ thread: 'other:1' }] }, { follows: 'thread-1' },
  ];
  for (const f of sigTicketFields) assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, ...f } }).chat, false, JSON.stringify(f));
  for (const layer of ['lastReport', 'lastAssignment']) {
    for (const v of [[{ path: 'a' }], 'a.md', { x: 1 }, new Set([1])]) {
      assert.equal(decideChatTicket({ ...baseArgs, [layer]: { ...(baseArgs[layer] || {}), artifacts: v } }).chat, false, `${layer}:${String(v)}`);
    }
  }
  assert.equal(decideChatTicket({ ...baseArgs, lastReport: { state: 'ready', summary: 'x', result: { artifacts: ['a.md'] } } }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, productPr: 'github:o/r/pull/1' }).chat, false);
  for (const emptyV of [undefined, null, false, '', '   ', [], {}, new Set()]) {
    assert.equal(decideChatTicket({ ...baseArgs, ticket: { ...baseArgs.ticket, artifacts: emptyV, follows: emptyV } }).chat, true, `空值应无交付信号: ${String(emptyV)}`);
  }

  // 4) C 类严格边界与 provenOldHead 对照（chatBaselineHeadSha 唯一判据，通用 baseHeadSha 不被采信）
  assert.equal(decideChatTicket({ ...baseArgs, baseHeadTrusted: false }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, chatBaselineHeadSha: null }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, chatBaselineHeadSha: undefined }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, chatBaselineHeadSha: 'not-a-sha' }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, chatBaselineHeadSha: '0'.repeat(40) }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, managedRoots: [path.join(root, 'other-sub')] }).chat, false);
  // F-1 变异 ① 杀手：仅传通用 baseHeadSha（无 chatBaselineHeadSha）或通用 baseHeadSha 等于 HEAD 而 chatBaselineHeadSha 不等 → 一律 false
  const pureOnlyBase = { ...baseArgs };
  delete pureOnlyBase.chatBaselineHeadSha;
  assert.equal(decideChatTicket({ ...pureOnlyBase, baseHeadSha: head, baseHeadTrusted: true }).chat, false, 'C 类绝不使用通用 baseHeadSha');
  assert.equal(decideChatTicket({ ...baseArgs, baseHeadSha: head, chatBaselineHeadSha: '0'.repeat(40) }).chat, false, '通用 baseHeadSha 匹配也不覆盖 chatBaselineHeadSha');

  const oldRoot = fs.mkdtempSync(path.join(tmp, 'old-head-'));
  const oldDir = gitInitRepo(oldRoot, 'oldrepo');
  const isoOld = new Date(Date.now() - 12 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(oldDir, 'old.mjs'), 'export const o = 1;\n');
  const oldHead = gitCommitAll(oldDir, 'old commit', isoOld);
  const oldTicket = { id: 'old-head', title: '只读看下', createdAt: new Date().toISOString() };
  const codeOld = decideCodeGate('dev-task', oldTicket, oldDir, { managedRoots: [oldRoot], rules: [] }, {});
  assert.equal(codeOld.run, false, '基线 decideCodeGate 在无 matchedRule 时仍认可 provenOldHead');
  assert.equal(codeOld.reason, 'HEAD 提交早于票时间且未检出源码改动');
  assert.equal(decideChatTicket({ ...baseArgs, ticket: oldTicket, dir: oldDir, chatBaselineHeadSha: null, baseHeadTrusted: false, managedRoots: [oldRoot] }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, ticket: oldTicket, dir: oldDir, chatBaselineHeadSha: oldHead, baseHeadTrusted: false, managedRoots: [oldRoot] }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, ticket: oldTicket, dir: oldDir, chatBaselineHeadSha: head, baseHeadTrusted: true, managedRoots: [oldRoot] }).chat, false, 'HEAD !== chatBaselineHeadSha 否决');

  // porcelain 含纯文档 / 未跟踪 .mjs 均否
  fs.writeFileSync(path.join(dir, 'notes.md'), 'doc only\n');
  assert.equal(decideChatTicket(baseArgs).chat, false, 'porcelain 含未跟踪 .md 也不闲聊');
  fs.rmSync(path.join(dir, 'notes.md'));
  fs.writeFileSync(path.join(dir, 'untracked.mjs'), 'export const u = 1;\n');
  assert.equal(decideChatTicket(baseArgs).chat, false);
  fs.rmSync(path.join(dir, 'untracked.mjs'));
  assert.equal(decideChatTicket(baseArgs).chat, true);

  // B 类：非 git 空目录可；放 .md 即否；目录不存在/是文件均否
  const nonGit = fs.mkdtempSync(path.join(tmp, 'non-git-b-'));
  assert.equal(decideChatTicket({ ...baseArgs, dir: nonGit }).cls, 'B');
  fs.writeFileSync(path.join(nonGit, 'a.md'), 'hi');
  assert.equal(decideChatTicket({ ...baseArgs, dir: nonGit }).chat, false, '非 git 目录放 .md 也不闲聊');
  assert.equal(decideChatTicket({ ...baseArgs, dir: path.join(nonGit, 'not-exist') }).chat, false);
  assert.equal(decideChatTicket({ ...baseArgs, dir: path.join(nonGit, 'a.md') }).chat, false);

  // A 类
  assert.equal(decideChatTicket({ ...baseArgs, dir: '' }).cls, 'A');
  assert.equal(decideChatTicket({ ...baseArgs, dir: null }).cls, 'A');
  assert.equal(decideChatTicket({ ...baseArgs, dir: '', ticket: { ...baseArgs.ticket, artifacts: ['a.md'] } }).chat, false);

  // 注入 gitRunner（兼容 {ok,out} 与 {rc,stdout}）：status 读取失败保守 false；rev-parse inside 失败按非 git 处理
  assert.equal(decideChatTicket({
    ...baseArgs,
    gitRunner: (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { ok: true, out: 'true' };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { rc: 0, stdout: head + '\n' };
      return { ok: false, out: '' };
    },
  }).chat, false, 'status 失败不得判闲聊');
  const emptyDir2 = fs.mkdtempSync(path.join(tmp, 'mock-b-'));
  assert.equal(decideChatTicket({ ...baseArgs, dir: emptyDir2, gitRunner: () => ({ ok: false, out: '' }) }).cls, 'B');
});

// ════════════════════════ h：基本短路 A/B/C、源码改动对照、report 非 ready ════════════════════════

test('K-14 h) 对话票基本短路（off）：A 类无目录、B 类非 git 空目录、C 类受管干净 git 仓各覆盖；s1a cancelled(reason=chat_reply)、无 submit/approval', async () => {
  // A 类
  const eA = await makeOffEnv();
  try {
    const tA = liveChatTicket('tk-chat-A', undefined);
    await eA.run({ ...tA, assignments: [] });
    eA.calls.handoff.length = 0; eA.calls.runHardGate = 0;
    const r1 = await eA.run(tA);
    assert.equal(r1.stage, 'chat_reply', JSON.stringify(r1));
    assert.equal(r1.main_state, 'assigned');
    assert.equal(r1.gate, undefined);
    assert.equal(eA.calls.runHardGate, 0);
    assert.equal(eA.calls.handoff.length, 0);
    assert.equal(eA.mainDb.prepare('SELECT count(*) n FROM approval').get().n, 0);
    const rec = readRec(eA.stateFile, 'tk-chat-A');
    assert.equal(rec.step, 'chat_reply_done');
    assert.equal(typeof rec.chatReplyKey, 'string');
    assert.equal(typeof rec.chatReplyVer, 'number');
    assert.equal(rec.chatReplyHeadSha, null);
    assert.equal(eA.mainDb.prepare('SELECT object_type FROM object_state WHERE object_ref=?').get(r1.object_ref).object_type, 'dev-task');
  } finally { eA.mainDb.close(); }

  // B 类
  const bDir = fs.mkdtempSync(path.join(tmp, 'chat-b-dir-'));
  const eB = await makeOffEnv();
  try {
    const tB = liveChatTicket('tk-chat-B', bDir);
    await eB.run({ ...tB, assignments: [] }, { gateOpts: { managedRoots: [path.dirname(bDir)] } });
    eB.calls.handoff.length = 0; eB.calls.runHardGate = 0;
    const r = await eB.run(tB, { gateOpts: { managedRoots: [path.dirname(bDir)] } });
    assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
    assert.equal(eB.calls.runHardGate, 0);
    assert.equal(readRec(eB.stateFile, 'tk-chat-B').chatReplyHeadSha, null);
  } finally { eB.mainDb.close(); }

  // C 类
  const rootC = fs.mkdtempSync(path.join(tmp, 'chat-c-root-'));
  const dirC = gitInitRepo(rootC);
  const headC = gitOut(dirC, ['rev-parse', 'HEAD']);
  const eC = await makeOffEnv();
  try {
    const tC = liveChatTicket('tk-chat-C', dirC);
    await eC.run({ ...tC, assignments: [] }, { gateOpts: { managedRoots: [rootC] } });
    eC.calls.handoff.length = 0; eC.calls.runHardGate = 0;
    const r = await eC.run(tC, { gateOpts: { managedRoots: [rootC] } });
    assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
    assert.equal(eC.calls.runHardGate, 0);
    const recC = readRec(eC.stateFile, 'tk-chat-C');
    assert.equal(recC.chatReplyHeadSha, headC);
    assert.equal(recC.step, 'chat_reply_done');
    assert.ok(eC.transitions().some((x) => x.reason === 'chat_reply' && x.status === 'cancelled'));
  } finally { eC.mainDb.close(); }
});

test('K-14 h) 非对话票对照（off）：有 tracked 源码改动 / 新增未跟踪 .mjs / 非 git 目录放 .py / report 非 ready 均不短路', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'dirty-src-'));
  const dirTracked = gitInitRepo(root, 'tracked');
  const dirUntracked = gitInitRepo(root, 'untracked');
  fs.writeFileSync(path.join(dirTracked, 'a.mjs'), 'export const a = 2;\n');
  fs.writeFileSync(path.join(dirUntracked, 'new-src.mjs'), 'export const n = 1;\n');
  const nonGitPy = fs.mkdtempSync(path.join(tmp, 'non-git-py-'));
  fs.writeFileSync(path.join(nonGitPy, 'script.py'), 'print(1)\n');

  const e = await makeOffEnv();
  try {
    const t1 = liveChatTicket('tk-dirty-tracked', dirTracked);
    await e.run({ ...t1, assignments: [] }, { gateOpts: { managedRoots: [root] } });
    e.calls.handoff.length = 0; e.calls.runHardGate = 0;
    const r1 = await e.run(t1, { gateOpts: { managedRoots: [root] } });
    assert.equal(r1.stage, 'submitted', JSON.stringify(r1));
    assert.equal(e.calls.runHardGate, 1);

    const t2 = liveChatTicket('tk-untracked-mjs', dirUntracked);
    await e.run({ ...t2, assignments: [] }, { gateOpts: { managedRoots: [root] } });
    e.calls.runHardGate = 0; e.calls.handoff.length = 0;
    const r2 = await e.run(t2, { gateOpts: { managedRoots: [root] } });
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
    assert.equal(e.calls.runHardGate, 1);

    const t3 = liveChatTicket('tk-non-git-py', nonGitPy);
    await e.run({ ...t3, assignments: [] });
    const r3 = await e.run(t3);
    assert.notEqual(r3.stage, 'chat_reply');
    assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);

    const t4 = { ...liveChatTicket('tk-chat-blk'), assignments: [{ state: 'ended', report: { state: 'blocked', summary: '执行受阻' } }] };
    await e.run({ ...t4, assignments: [] });
    const r4 = await e.run(t4);
    assert.equal(r4.stage, 'report_blocked', JSON.stringify(r4));
    assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
  } finally { e.mainDb.close(); }
});

// ════════════════════════ off / HTTP-on 集成：R1 攻击面与幂等/退避 ════════════════════════

for (const mode of ['off', 'http-on']) {
  test(`K-14 d) [${mode}] [发版]/[判据] 前缀在旧本体回落 tech-dev 或 cfg.objectType 覆盖时绝不 chat_reply；本体 release-batch/rule-change 也不短路`, async () => {
    const oldOnto = { ...opcOntology, objects: new Map([...opcOntology.objects].filter(([k]) => k !== 'release-batch')) };
    const cases = [
      liveChatTicket('tk-ty-rel-1-' + mode, undefined, {}, { title: '[发版] 回复收到' }),
      liveChatTicket('tk-ty-rel-2-' + mode, undefined, {}, { title: '[Release] 灰度发布检查' }),
      liveChatTicket('tk-ty-rule-1-' + mode, undefined, {}, { title: '[判据] 回复收到' }),
    ];
    for (const t of cases) {
      if (mode === 'off') {
        const e = await makeOffEnv({ ontology: oldOnto, cfg: { objectType: 'tech-dev' } });
        try {
          await e.run({ ...t, assignments: [] });
          const ref = `dsh-ticket:${t.id}`;
          assert.equal(e.mainDb.prepare('SELECT object_type FROM object_state WHERE object_ref=?').get(ref).object_type, 'tech-dev');
          e.calls.handoff.length = 0; e.calls.runHardGate = 0;
          const r = await e.run(t);
          assert.equal(r.stage, 'submitted', JSON.stringify(r));
          assert.equal(e.calls.runHardGate, 1);
          assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
        } finally { e.mainDb.close(); }
      } else {
        const h = makeHttpEnv({ includeReleaseInOntology: false, cfg: { objectType: 'tech-dev' } });
        await h.run({ ...t, assignments: [] });
        h.calls.handoff.length = 0; h.calls.transition.length = 0;
        const r = await h.run(t);
        assert.equal(r.stage, 'submitted', JSON.stringify(r));
        assert.equal(h.calls.handoff.filter((a) => a === 'submit').length, 1);
        assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);
        h.assertNoLocalDbTouched();
      }
    }

    // 主仓已建对象本体为 release-batch / rule-change（标题普通、意图 dev-task）→ cur.object_type 防线
    for (const realType of ['release-batch', 'rule-change']) {
      const t = liveChatTicket(`tk-ty-real-${realType}-${mode}`, undefined);
      if (mode === 'off') {
        const e = await makeOffEnv();
        try {
          await e.run({ ...t, assignments: [] });
          e.mainDb.prepare('UPDATE object_state SET object_type=? WHERE object_ref=?').run(realType, `dsh-ticket:${t.id}`);
          e.calls.runHardGate = 0;
          const r = await e.run(t);
          assert.equal(r.stage, 'submitted', JSON.stringify(r));
          assert.equal(e.calls.runHardGate, 1);
          assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
        } finally { e.mainDb.close(); }
      } else {
        const h = makeHttpEnv();
        await h.run({ ...t, assignments: [] });
        h.objects.get(`dsh-ticket:${t.id}`).object_type = realType;
        h.calls.handoff.length = 0; h.calls.transition.length = 0;
        const r = await h.run(t);
        assert.equal(r.stage, 'submitted', JSON.stringify(r));
        assert.equal(h.calls.handoff.filter((a) => a === 'submit').length, 1);
        assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);
      }
    }
  });

  test(`K-14 e) [${mode}] 多层交付信号（lastA.artifacts / report.result.artifacts / 字符串 a.md / follows / product.pr）均不短路`, async () => {
    const variants = [
      ['lastA.artifacts', { assignments: [{ state: 'ended', artifacts: [{ path: 'out/a.md' }], report: { state: 'ready', summary: '答' } }] }],
      ['report.result.artifacts', { reportExtra: { result: { artifacts: [{ path: 'out/a.md' }] } } }],
      ['report.artifacts 字符串 a.md', { reportExtra: { artifacts: 'a.md' } }],
      ['ticket.artifacts 字符串 a.md', { extra: { artifacts: 'a.md' } }],
      ['ticket.follows 非空数组（非 github，product.pr 为空）', { extra: { follows: [{ thread: 'gitlab:grp/proj/merge_requests/7' }] } }],
      ['ticket.follows 非空数组（github → product.pr）', { extra: { follows: [{ thread: 'github:org/repo/pull/42' }] } }],
      ['product.pr 字段', { extra: { product: { pr: 'https://github.com/org/repo/pull/9' } } }],
    ];
    for (const [idx, [label, spec]] of variants.entries()) {
      const t = liveChatTicket(`tk-sig-${mode}-${idx}`, undefined, spec.reportExtra || {}, spec.extra || {});
      if (spec.assignments) t.assignments = spec.assignments;
      if (mode === 'off') {
        const e = await makeOffEnv();
        try {
          await e.run({ ...t, assignments: [] });
          e.calls.runHardGate = 0; e.calls.handoff.length = 0;
          const r = await e.run(t);
          assert.notEqual(r.stage, 'chat_reply', `${label} 不得短路: ${JSON.stringify(r)}`);
          assert.equal(r.stage, 'submitted', `${label}: ${JSON.stringify(r)}`);
          assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false, label);
          assert.equal(e.transitions().some((x) => x.status === 'cancelled'), false, label);
        } finally { e.mainDb.close(); }
      } else {
        const h = makeHttpEnv();
        await h.run({ ...t, assignments: [] });
        h.calls.handoff.length = 0; h.calls.transition.length = 0;
        const r = await h.run(t);
        assert.notEqual(r.stage, 'chat_reply', `${label} 不得短路: ${JSON.stringify(r)}`);
        assert.equal(r.stage, 'submitted', `${label}: ${JSON.stringify(r)}`);
        assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false, label);
        h.assertNoLocalDbTouched();
      }
    }
  });

  test(`K-14 b) [${mode}] provenOldHead 无 baseHeadSha / baseHeadTrusted:false + matchedRule、managedRoots 外脏仓、目录不存在均不短路`, async () => {
    // 1) commit 12 天前（provenOldHead）+ matchedRule + 游标丢失无 priorBaseHeadSha
    const rootOld = fs.mkdtempSync(path.join(tmp, `old-nobase-${mode}-`));
    const oldDir = gitInitRepo(rootOld, 'oldrepo');
    fs.writeFileSync(path.join(oldDir, 'test-a.mjs'), 'process.exit(0);\n');
    gitCommitAll(oldDir, 'old rule script 12d ago', new Date(Date.now() - 12 * 24 * 3600 * 1000).toISOString());
    const ruleProfilesOld = { managedRoots: [rootOld], rules: [{ name: 'r12d', match: oldDir, commands: [['node', 'test-a.mjs']] }] };
    const tOld = { ...liveChatTicket(`tk-b-old-${mode}`, oldDir), createdAt: new Date().toISOString() };

    // 2) baseHeadTrusted:false + matchedRule
    const rootU = fs.mkdtempSync(path.join(tmp, `untrusted-${mode}-`));
    const dirU = gitInitRepo(rootU, 'u');
    fs.writeFileSync(path.join(dirU, 'test-a.mjs'), 'process.exit(0);\n');
    gitCommitAll(dirU, 'add script');
    const ruleU = { managedRoots: [rootU], rules: [{ name: 'ru', match: dirU, commands: [['node', 'test-a.mjs']] }] };
    const tU = liveChatTicket(`tk-b-untrusted-${mode}`, dirU);

    // 3) managedRoots 外 git 仓有脏代码修改
    const outsideRoot = fs.mkdtempSync(path.join(tmp, `outside-root-${mode}-`));
    const outsideDir = gitInitRepo(outsideRoot, 'outside');
    fs.writeFileSync(path.join(outsideDir, 'a.mjs'), 'export const a = 999;\n');
    const tOutside = liveChatTicket(`tk-b-outside-${mode}`, outsideDir);

    // 4) 目录不存在
    const nonexistDir = path.join(tmp, `definitely-not-exist-${mode}-${Date.now()}`);
    const tNonexist = liveChatTicket(`tk-b-nonexist-${mode}`, nonexistDir);

    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        await e.run({ ...tOld, assignments: [] }, { gateOpts: { managedRoots: [rootOld], profiles: ruleProfilesOld } });
        fs.rmSync(e.stateFile, { force: true }); // 游标丢失 → priorBaseHeadSha=null
        await e.run({ ...tU, assignments: [] }, { gateOpts: { managedRoots: [rootU], profiles: ruleU } });
        await e.run({ ...tOutside, assignments: [] }, { gateOpts: { managedRoots: [rootOld] } });
        await e.run({ ...tNonexist, assignments: [] });

        // 1: 真跑 runHardGate（matchedRule 执行 test-a.mjs → pass）
        const rOld = await e.run(tOld, { gateOpts: { managedRoots: [rootOld], profiles: ruleProfilesOld }, runHardGate: undefined });
        assert.notEqual(rOld.stage, 'chat_reply', JSON.stringify(rOld));
        assert.equal(rOld.stage, 'submitted', JSON.stringify(rOld));
        assert.equal(rOld.gate?.status, 'pass', 'matchedRule 门禁真跑并 pass');
        assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);

        // 2: baseHeadTrusted:false（gateOpts 注入不可信）→ 不短路，走 runHardGate
        e.calls.runHardGate = 0;
        const rU = await e.run(tU, { gateOpts: { managedRoots: [rootU], profiles: ruleU, baseHeadTrusted: false } });
        assert.equal(rU.stage, 'submitted', JSON.stringify(rU));
        assert.equal(e.calls.runHardGate, 1);

        // 3: managedRoots 外脏仓 → 不短路，回落基线 skipped_readonly 送审（不取消 s1a）
        const beforeCancelCount = e.transitions().filter((x) => x.status === 'cancelled').length;
        const rOut = await e.run(tOutside, { gateOpts: { managedRoots: [rootOld] }, runHardGate: undefined });
        assert.equal(rOut.stage, 'submitted', JSON.stringify(rOut));
        assert.equal(rOut.gate?.status, 'skipped_readonly', JSON.stringify(rOut));
        assert.equal(e.transitions().filter((x) => x.status === 'cancelled').length, beforeCancelCount);

        // 4: 目录不存在 → 回落基线 skipped_readonly 送审
        const rNe = await e.run(tNonexist, { gateOpts: { managedRoots: [rootOld] }, runHardGate: undefined });
        assert.equal(rNe.stage, 'submitted', JSON.stringify(rNe));
        assert.equal(rNe.gate?.status, 'skipped_readonly', JSON.stringify(rNe));
        assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      await h.run({ ...tOld, assignments: [] }, { gateOpts: { managedRoots: [rootOld], profiles: ruleProfilesOld } });
      // HTTP-on 游标在 state.json：删除 state.json 后重跑使 priorBaseHeadSha 缺失（taskId 经 idempotency 恢复或新建；用 gateOpts.baseHeadSha 不设 + 无 prior）
      fs.rmSync(h.stateFile, { force: true });
      await h.run({ ...tU, assignments: [] }, { gateOpts: { managedRoots: [rootU], profiles: ruleU } });
      await h.run({ ...tOutside, assignments: [] }, { gateOpts: { managedRoots: [rootOld] } });
      await h.run({ ...tNonexist, assignments: [] });

      h.calls.handoff.length = 0; h.calls.transition.length = 0;
      const rOld = await h.run(tOld, { gateOpts: { managedRoots: [rootOld], profiles: ruleProfilesOld }, runHardGate: undefined });
      assert.equal(rOld.stage, 'submitted', JSON.stringify(rOld));
      assert.equal(rOld.gate?.status, 'pass', JSON.stringify(rOld));
      assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);

      const rU = await h.run(tU, { gateOpts: { managedRoots: [rootU], profiles: ruleU, baseHeadTrusted: false } });
      assert.equal(rU.stage, 'submitted', JSON.stringify(rU));
      assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);

      const rOut = await h.run(tOutside, { gateOpts: { managedRoots: [rootOld] }, runHardGate: undefined });
      assert.equal(rOut.stage, 'submitted', JSON.stringify(rOut));
      assert.equal(rOut.gate?.status, 'skipped_readonly', JSON.stringify(rOut));

      const rNe = await h.run(tNonexist, { gateOpts: { managedRoots: [rootOld] }, runHardGate: undefined });
      assert.equal(rNe.stage, 'submitted', JSON.stringify(rNe));
      assert.equal(rNe.gate?.status, 'skipped_readonly', JSON.stringify(rNe));
      assert.equal(h.calls.transition.filter((x) => x.to === 'cancelled').length, 0, 'b 全部场景 s1a 0 次 cancelled');
      h.assertNoLocalDbTouched();
    }
  });

  test(`K-14 f) [${mode}] chat_reply_done 后 held 零写盘（ino/mtime 不变）且不吞新改动：HEAD变/artifacts/指纹变/主对象 pending_sign 全落 _held 且不 submit/建审批/发卡/transition`, async () => {
    // ── 场景 1：C 类 git 仓 HEAD 变化 ──
    const root = fs.mkdtempSync(path.join(tmp, `held-c-${mode}-`));
    const dir = gitInitRepo(root, 'repo');
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        const t = liveChatTicket(`tk-held-git-${mode}`, dir);
        const gOpts = { gateOpts: { managedRoots: [root] } };
        await e.run({ ...t, assignments: [] }, gOpts);
        const r1 = await e.run(t, gOpts);
        assert.equal(r1.stage, 'chat_reply', JSON.stringify(r1));
        const taskId = r1.task_id;
        const objRef = r1.object_ref;
        const st0 = statOf(e.stateFile);
        const trans0 = e.transitions().length;
        const handoffs0 = e.mainDb.prepare('SELECT count(*) n FROM handoff_record WHERE task_id=?').get(taskId).n;

        const h1 = await e.run(t, gOpts);
        const h2 = await e.run(t, gOpts);
        assert.equal(h1.stage, 'chat_reply_held');
        assert.equal(h2.stage, 'chat_reply_held');
        assert.equal(h1.deduped, true);
        const st1 = statOf(e.stateFile);
        assert.deepEqual(st1, st0, '两次 chat_reply_held 之间 state.json ino/mtimeMs 完全不变');

        // 新 commit late.mjs（HEAD 变化）→ superseded_held，不 submit / 不建审批 / 不发卡 / 不 transition / 零写盘
        fs.writeFileSync(path.join(dir, 'late.mjs'), 'export const late = 1;\n');
        gitCommitAll(dir, 'late worker commit');
        const s1aRowBefore = e.mainDb.prepare('SELECT count(*) n FROM approval WHERE target_id=?').get(taskId).n;
        const rLate = await e.run(t, gOpts);
        assert.equal(rLate.stage, 'chat_reply_superseded_held', JSON.stringify(rLate));
        assert.ok(rLate.stage.endsWith('_held'));
        assert.equal(rLate.deduped, true);
        assert.equal(readRec(e.stateFile, t.id).chatSupersededAlerted, true, '首次 superseded 持久化告警去重标记');
        const stSup = statOf(e.stateFile);
        const rLate2 = await e.run(t, gOpts);
        assert.equal(rLate2.stage, 'chat_reply_superseded_held', 'superseded 后再调也不出现裸 chat_reply_done');
        assert.deepEqual(statOf(e.stateFile), stSup, '后续轮 superseded_held 零 state.json 写入（ino/mtime 不变）');
        assert.equal(e.transitions().length, trans0, '0 新增 s1a transition');
        assert.equal(e.mainDb.prepare('SELECT count(*) n FROM handoff_record WHERE task_id=?').get(taskId).n, handoffs0, '0 新增 handoff/submit');
        assert.equal(e.mainDb.prepare('SELECT count(*) n FROM approval WHERE target_id=?').get(taskId).n, s1aRowBefore, '0 新增 approval');
        assert.equal(e.mainDb.prepare('SELECT state FROM object_state WHERE object_ref=?').get(objRef).state, 'assigned', '主对象未被推进');
        void dir;
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      const t = liveChatTicket(`tk-held-git-http`, dir);
      const gOpts = { gateOpts: { managedRoots: [root] } };
      await h.run({ ...t, assignments: [] }, gOpts);
      const r1 = await h.run(t, gOpts);
      assert.equal(r1.stage, 'chat_reply', JSON.stringify(r1));
      const st0 = statOf(h.stateFile);
      const trans0 = h.calls.transition.length;
      const handoffs0 = h.calls.handoff.length;
      const rH1 = await h.run(t, gOpts);
      const rH2 = await h.run(t, gOpts);
      assert.equal(rH1.stage, 'chat_reply_held');
      assert.equal(rH2.stage, 'chat_reply_held');
      assert.deepEqual(statOf(h.stateFile), st0, 'HTTP-on held 零 state.json 写盘');

      fs.writeFileSync(path.join(dir, 'late.mjs'), 'export const late = 1;\n');
      gitCommitAll(dir, 'late worker commit');
      const rLate = await h.run(t, gOpts);
      assert.equal(rLate.stage, 'chat_reply_superseded_held', JSON.stringify(rLate));
      const stSupHttp = statOf(h.stateFile);
      assert.deepEqual(statOf(h.stateFile), stSupHttp);
      await h.run(t, gOpts);
      assert.deepEqual(statOf(h.stateFile), stSupHttp, 'HTTP-on 后续轮 superseded_held 零 state.json 写盘');
      assert.equal(h.calls.transition.length, trans0);
      assert.equal(h.calls.handoff.length, handoffs0, '不 submit');
      assert.equal(h.calls.setResult, 0);
      h.assertNoLocalDbTouched();
    }

    // ── 场景 2（off 细分）：指纹不变但补 artifacts、指纹变、人工改 pending_sign ──
    const e2 = await makeOffEnv();
    try {
      const t = liveChatTicket('tk-held-layers', undefined);
      await e2.run({ ...t, assignments: [] });
      const r1 = await e2.run(t);
      assert.equal(r1.stage, 'chat_reply');
      const st0 = statOf(e2.stateFile);
      const trans0 = e2.transitions().length;
      const objRef = r1.object_ref;

      // 2a 报告指纹完全不变，仅 ticket.artifacts 新增 → hasAnyDeliverySignal 捕获 → superseded_held（首轮持久化 chatSupersededAlerted）
      const rArt = await e2.run({ ...t, artifacts: [{ path: 'late.md' }] });
      assert.equal(rArt.stage, 'chat_reply_superseded_held', '补 artifacts 不得被 held 吞掉');
      const stSup2 = statOf(e2.stateFile);
      assert.equal(e2.transitions().length, trans0);

      // 2b 报告指纹变化（新 summary）→ 不返回裸 chat_reply_done，落 superseded_held
      const tNewSummary = liveChatTicket('tk-held-layers', undefined, { summary: 'worker 后来又给了新回复' });
      const rFp = await e2.run(tNewSummary);
      assert.equal(rFp.stage, 'chat_reply_superseded_held');
      assert.notEqual(rFp.stage, 'chat_reply_done');
      assert.ok(rFp.stage.endsWith('_held'));
      assert.deepEqual(statOf(e2.stateFile), stSup2, '非首次 superseded 不再写 state.json');

      // 2c 人工把主对象改到 pending_sign（version 保持不变）→ _held 且零写盘
      e2.mainDb.prepare('UPDATE object_state SET state=? WHERE object_ref=?').run('pending_sign', objRef);
      const rPending = await e2.run(t);
      assert.equal(rPending.stage, 'chat_reply_superseded_held');
      assert.ok(rPending.stage.endsWith('_held'));
      assert.deepEqual(statOf(e2.stateFile), stSup2, '人工改 pending_sign 后非首次 held 也零写盘');
      assert.equal(e2.transitions().length, trans0, 's1a 已取消任务上 0 新增 transition');
      assert.equal(e2.mainDb.prepare('SELECT count(*) n FROM approval WHERE target_id=?').get(r1.task_id).n, 0, '不建 approval');
    } finally { e2.mainDb.close(); }

    if (mode === 'http-on') {
      // HTTP-on 下 curState 改 pending_sign 与指纹变化同样落 _held
      const h2 = makeHttpEnv();
      const t = liveChatTicket('tk-held-http-misc', undefined);
      await h2.run({ ...t, assignments: [] });
      await h2.run(t);
      const objRef = `dsh-ticket:${t.id}`;
      h2.objects.get(objRef).state = 'pending_sign';
      const rP = await h2.run(t);
      assert.equal(rP.stage, 'chat_reply_superseded_held');
      assert.ok(rP.stage.endsWith('_held'));
      h2.objects.get(objRef).state = 'assigned';
      const rF = await h2.run(liveChatTicket(t.id, undefined, { summary: '新摘要' }));
      assert.ok(rF.stage.endsWith('_held'));
      assert.equal(h2.calls.handoff.includes('submit'), false);
      h2.assertNoLocalDbTouched();
    }
  });

  test(`K-14 g1) [${mode}] 幂等与并发：transition 抛错但复读已 cancelled 视为成功；Promise.all 并发 2 次同票不抛错、不报 stage:error`, async () => {
    // 子场景 1：transition 第一次抛错（但并发另一方已把任务置 cancelled）→ 复读 cancelled 幂等成功、不打 error 日志
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => { const s = a.join(' '); if (s.includes('对话票 s1a 取消失败')) errs.push(s); };
    try {
      if (mode === 'off') {
        const e = await makeOffEnv();
        try {
          const t = liveChatTicket('tk-conc-race-off', undefined);
          await e.run({ ...t, assignments: [] });
          let nCalls = 0;
          globalThis.__k14TransitionHook = (id, to, opts, raw) => {
            nCalls++;
            raw(id, 'cancelled', opts); // 模拟并发请求已先落 cancelled
            const err = new Error('TERMINAL_STATUS: cannot transition from cancelled'); err.code = 'TERMINAL_STATUS'; throw err;
          };
          const r = await e.run(t);
          assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
          assert.equal(nCalls, 1);
          assert.equal(readRec(e.stateFile, t.id).step, 'chat_reply_done');
          assert.equal(errs.length, 0, '幂等成功不打 error 日志');
        } finally { globalThis.__k14TransitionHook = null; e.mainDb.close(); }
      } else {
        let nCalls = 0;
        const h = makeHttpEnv({
          transitionBehavior: (id, to, o, ctx) => {
            if (to !== 'cancelled') return undefined;
            nCalls++;
            ctx.setStatus('cancelled');
            return { ok: false, error: { code: 'STATE_CONFLICT', message: 'already cancelled by peer' } };
          },
        });
        const t = liveChatTicket('tk-conc-race-http', undefined);
        await h.run({ ...t, assignments: [] });
        const r = await h.run(t);
        assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
        assert.equal(nCalls, 1);
        assert.equal(readRec(h.stateFile, t.id).step, 'chat_reply_done');
        assert.equal(errs.length, 0);
      }
    } finally { console.error = origErr; }

    // 子场景 2：Promise.all 并发 2 次同票
    for (let round = 0; round < 3; round++) {
      if (mode === 'off') {
        const e = await makeOffEnv();
        try {
          const t = liveChatTicket(`tk-conc-pall-off-${round}`, undefined);
          await e.run({ ...t, assignments: [] });
          // 模拟真实 s1a 状态机：第二次 cancelled 抛 TERMINAL_STATUS
          globalThis.__k14TransitionHook = (id, to, opts, raw) => {
            const dbFile = path.join(opts.env.S1A_HOME, 's1a.db');
            const db = new DatabaseSync(dbFile);
            const cur = db.prepare('SELECT status FROM tasks WHERE id=?').get(id)?.status;
            db.close();
            if (cur === 'cancelled') { const er = new Error('already cancelled'); er.code = 'TERMINAL_STATUS'; throw er; }
            return raw(id, to, opts);
          };
          const rs = await Promise.all([e.run(t), e.run(t)]);
          assert.ok(rs.every((r) => r && r.stage !== 'error'), JSON.stringify(rs));
          assert.ok(rs.every((r) => !String(r.stage).includes('backoff')), JSON.stringify(rs));
          const saved = readRec(e.stateFile, t.id);
          assert.equal(saved.step, 'chat_reply_done');
        } finally { globalThis.__k14TransitionHook = null; e.mainDb.close(); }
      } else {
        const h = makeHttpEnv();
        const t = liveChatTicket(`tk-conc-pall-http-${round}`, undefined);
        await h.run({ ...t, assignments: [] });
        const rs = await Promise.all([h.run(t), h.run(t)]);
        assert.ok(rs.every((r) => r && r.stage !== 'error'), JSON.stringify(rs));
        assert.ok(rs.every((r) => r.stage === 'chat_reply' || r.stage === 'chat_reply_held'), JSON.stringify(rs));
        assert.ok([...h.taskStatus.values()].includes('cancelled'));
        h.assertNoLocalDbTouched();
      }
    }
  });

  test(`K-14 g2) [${mode}] 持续取消失败退避：首轮 error+写 nextAt，窗口内 backoff_held 零写盘不重试不打日志，窗口后重试成功清零`, async () => {
    const errs = [];
    const origErr = console.error;
    console.error = (...a) => { const s = a.join(' '); if (s.includes('对话票 s1a 取消失败')) errs.push(s); };
    const baseNow = Date.now();
    let nowVal = baseNow;
    const nowMs = () => nowVal;
    try {
      if (mode === 'off') {
        const e = await makeOffEnv();
        try {
          const t = liveChatTicket('tk-backoff-off', undefined);
          await e.run({ ...t, assignments: [] });
          let failMode = true;
          let attemptN = 0;
          globalThis.__k14TransitionHook = (id, to, opts, raw) => {
            if (to !== 'cancelled') return undefined;
            attemptN++;
            if (failMode) { const er = new Error('injected s1a cancel down'); er.code = 'S1A_DOWN'; throw er; }
            return raw(id, to, opts);
          };

          const r1 = await e.run(t, { nowMs });
          assert.equal(r1.stage, 'error', JSON.stringify(r1));
          assert.equal(r1.retryable, true);
          assert.equal(r1.code, 'S1A_DOWN');
          assert.equal(attemptN, 1);
          assert.equal(errs.length, 1, '仅失败当次打一次 error 日志');
          const rec1 = readRec(e.stateFile, t.id);
          assert.equal(rec1.chatReplyFailCount, 1);
          assert.ok(rec1.chatReplyNextAt > nowVal);
          assert.notEqual(rec1.step, 'chat_reply_done');
          const st1 = statOf(e.stateFile);

          const r2 = await e.run(t, { nowMs });
          assert.equal(r2.stage, 'chat_reply_backoff_held', JSON.stringify(r2));
          assert.ok(r2.stage.endsWith('_held'));
          assert.equal(attemptN, 1, '退避窗口内 transition 调用次数不增');
          assert.deepEqual(statOf(e.stateFile), st1, 'backoff_held 零 state.json 写盘（ino/mtime 不变）');
          assert.equal(errs.length, 1, '退避窗口内不新增 error 日志');

          // 退避窗口过后真实重试 1 次 → 成功并清零
          nowVal = rec1.chatReplyNextAt + 1;
          failMode = false;
          const r3 = await e.run(t, { nowMs });
          assert.equal(r3.stage, 'chat_reply', JSON.stringify(r3));
          assert.equal(attemptN, 2, '窗口后发生真实重试');
          const rec3 = readRec(e.stateFile, t.id);
          assert.equal(rec3.step, 'chat_reply_done');
          assert.equal(rec3.chatReplyFailCount, 0);
          assert.equal(rec3.chatReplyNextAt, 0);
        } finally { globalThis.__k14TransitionHook = null; e.mainDb.close(); }
      } else {
        let failMode = true;
        let attemptN = 0;
        const h = makeHttpEnv({
          transitionBehavior: (id, to, o, ctx) => {
            if (to !== 'cancelled') return undefined;
            attemptN++;
            if (failMode) return { ok: false, error: { code: 'STATE_CONFLICT', message: 'transient task busy' } };
            ctx.setStatus('cancelled');
            return { ok: true, id, to };
          },
        });
        const t = liveChatTicket('tk-backoff-http', undefined);
        await h.run({ ...t, assignments: [] }, { nowMs });
        const r1 = await h.run(t, { nowMs });
        assert.equal(r1.stage, 'error', JSON.stringify(r1));
        assert.equal(r1.retryable, true);
        assert.equal(attemptN, 1);
        assert.equal(errs.length, 1);
        const rec1 = readRec(h.stateFile, t.id);
        assert.equal(rec1.chatReplyFailCount, 1);
        const st1 = statOf(h.stateFile);

        const r2 = await h.run(t, { nowMs });
        assert.equal(r2.stage, 'chat_reply_backoff_held', JSON.stringify(r2));
        assert.equal(attemptN, 1);
        assert.deepEqual(statOf(h.stateFile), st1);
        assert.equal(errs.length, 1);

        nowVal = rec1.chatReplyNextAt + 1;
        failMode = false;
        const r3 = await h.run(t, { nowMs });
        assert.equal(r3.stage, 'chat_reply', JSON.stringify(r3));
        assert.equal(attemptN, 2);
        const rec3 = readRec(h.stateFile, t.id);
        assert.equal(rec3.chatReplyFailCount, 0);
        assert.equal(rec3.chatReplyNextAt, 0);
        h.assertNoLocalDbTouched();
      }
    } finally { console.error = origErr; }
  });
}

test('K-14 h) HTTP-on 对话票短路走 taskW.transition HTTP 口与 getTask 读口，二轮 chat_reply_held，零本地库读写', async () => {
  const h = makeHttpEnv();
  const t = liveChatTicket('tk-chat-http-1', undefined);
  await h.run({ ...t, assignments: [] });
  h.calls.transition.length = 0;
  h.calls.getTask = 0;
  const r1 = await h.run(t);
  assert.equal(r1.stage, 'chat_reply', JSON.stringify(r1));
  assert.equal(h.calls.transition.length, 1);
  assert.equal(h.calls.transition[0].to, 'cancelled');
  assert.equal(h.calls.transition[0].reason, 'chat_reply');
  assert.ok(h.calls.transition[0].request_id, 'HTTP transition 带 request_id');
  assert.equal(h.calls.handoff.filter((a) => a === 'submit').length, 0);
  assert.equal(h.calls.setResult, 0);
  assert.ok(h.calls.getTask >= 1, 's1a 状态经 HTTP getTask 读取');
  assert.equal(h.calls.runHardGate, 0);

  const st1 = statOf(h.stateFile);
  const r2 = await h.run(t);
  assert.equal(r2.stage, 'chat_reply_held', JSON.stringify(r2));
  assert.equal(r2.deduped, true);
  assert.equal(h.calls.transition.length, 1, 'held 轮不再 transition');
  assert.deepEqual(statOf(h.stateFile), st1);
  const saved = readRec(h.stateFile, 'tk-chat-http-1');
  assert.equal(saved.step, 'chat_reply_done');
  h.assertNoLocalDbTouched();
});

// ════════════════════════ R3：F-1 / I-1 / I-2 / I-3 / S-1..S-4 专项回归 ════════════════════════

// F-1：首跳固化 chatBaselineHeadSha，通用 baseHeadSha 补录 / 游标丢失重建均不污染闲聊判据
for (const mode of ['off', 'http-on']) {
  test(`K-14 R3 F-1 [${mode}] 首跳一次性固化 chatBaselineHeadSha，baseHeadSha 补录/游标丢失重建后即使 baseHeadSha===HEAD 也不闲聊`, async () => {
    const root = fs.mkdtempSync(path.join(tmp, `f1-base-${mode}-`));
    const dir = gitInitRepo(root, 'repo');
    const head0 = gitOut(dir, ['rev-parse', 'HEAD']);
    const t = liveChatTicket(`tk-f1-backfill-${mode}`, dir);
    const gOpts = { gateOpts: { managedRoots: [root] } };

    // 子场景 A：首跳后 worker 已 commit 新代码，游标 baseHeadSha 缺失触发补录为当前 HEAD(head1)，但 chatBaselineHeadSha 仍为 head0 → 不闲聊
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        await e.run({ ...t, assignments: [] }, gOpts);
        assert.equal(readRec(e.stateFile, t.id).chatBaselineHeadSha, head0, '首跳成功时一次性写入 chatBaselineHeadSha=head0');
        fs.writeFileSync(path.join(dir, 'impl.mjs'), 'export const impl = 1;\n');
        const head1 = gitCommitAll(dir, 'worker commit after first hop');
        assert.notEqual(head1, head0);
        // 抹掉 baseHeadSha 触发 2076 行补录（模拟游标补录逻辑回填 baseHeadSha=head1）
        const stObj = JSON.parse(fs.readFileSync(e.stateFile, 'utf8'));
        delete stObj.tickets[t.id].baseHeadSha;
        fs.writeFileSync(e.stateFile, JSON.stringify(stObj));
        e.calls.runHardGate = 0;
        const r = await e.run(t, gOpts);
        const saved = readRec(e.stateFile, t.id);
        assert.equal(saved.baseHeadSha, head1, '通用 baseHeadSha 确实被补录成了当前 HEAD(head1)');
        assert.equal(saved.chatBaselineHeadSha, head0, 'chatBaselineHeadSha 永不被覆盖');
        assert.equal(r.stage, 'submitted', 'HEAD !== chatBaselineHeadSha 回落基线送审而非闲聊: ' + JSON.stringify(r));
        assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
        // 再清 step 跑一轮：此时本轮开头快照 priorBaseHeadSha 已是 head1===当前 HEAD，若误用 priorBaseHeadSha 会误判闲聊 → 必须仍送审
        const st3 = JSON.parse(fs.readFileSync(e.stateFile, 'utf8'));
        delete st3.tickets[t.id].step;
        fs.writeFileSync(e.stateFile, JSON.stringify(st3));
        e.mainDb.prepare('UPDATE object_state SET state=? WHERE object_ref=?').run('assigned', r.object_ref);
        const chatTransBefore3 = e.transitions().filter((x) => x.reason === 'chat_reply').length;
        const r3 = await e.run(t, gOpts);
        assert.notEqual(r3.stage, 'chat_reply', 'priorBaseHeadSha===HEAD 但 chatBaseline===head0 时仍不闲聊: ' + JSON.stringify(r3));
        assert.equal(e.transitions().filter((x) => x.reason === 'chat_reply').length, chatTransBefore3);
      } finally { e.mainDb.close(); }

      // 子场景 B（off）：删除 state.json 游标丢失重建 → rec.chatBaselineHeadSha 为 undefined，即便补录 baseHeadSha===HEAD 也不闲聊
      const rootB = fs.mkdtempSync(path.join(tmp, 'f1-lost-off-'));
      const dirB = gitInitRepo(rootB, 'repoB');
      const headB = gitOut(dirB, ['rev-parse', 'HEAD']);
      const tB = liveChatTicket('tk-f1-lost-off', dirB);
      const eB = await makeOffEnv();
      try {
        await eB.run({ ...tB, assignments: [] }, { gateOpts: { managedRoots: [rootB] } });
        assert.equal(readRec(eB.stateFile, tB.id).chatBaselineHeadSha, headB);
        fs.rmSync(eB.stateFile, { force: true }); // 游标丢失重建 rec
        const rB = await eB.run(tB, { gateOpts: { managedRoots: [rootB] } });
        const savedB = readRec(eB.stateFile, tB.id);
        assert.equal(savedB.baseHeadSha, headB, '补录后通用 baseHeadSha===HEAD');
        assert.ok(!savedB.chatBaselineHeadSha, '重建 rec 不得补写 chatBaselineHeadSha');
        assert.notEqual(rB.stage, 'chat_reply');
        assert.equal(rB.stage, 'submitted', JSON.stringify(rB));
        assert.equal(eB.transitions().some((x) => x.reason === 'chat_reply'), false);
        const stB3 = JSON.parse(fs.readFileSync(eB.stateFile, 'utf8'));
        delete stB3.tickets[tB.id].step;
        fs.writeFileSync(eB.stateFile, JSON.stringify(stB3));
        eB.mainDb.prepare('UPDATE object_state SET state=? WHERE object_ref=?').run('assigned', rB.object_ref);
        const chatTransB3 = eB.transitions().filter((x) => x.reason === 'chat_reply').length;
        const rB3 = await eB.run(tB, { gateOpts: { managedRoots: [rootB] } });
        assert.notEqual(rB3.stage, 'chat_reply');
        assert.equal(eB.transitions().filter((x) => x.reason === 'chat_reply').length, chatTransB3, '重建后下一轮 priorBaseHeadSha===HEAD 而 chatBaselineHeadSha 仍缺失也不闲聊: ' + JSON.stringify(rB3));
        assert.ok(!readRec(eB.stateFile, tB.id).chatBaselineHeadSha, 'chatBaselineHeadSha 永不补写');
      } finally { eB.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      await h.run({ ...t, assignments: [] }, gOpts);
      assert.equal(readRec(h.stateFile, t.id).chatBaselineHeadSha, head0);
      fs.writeFileSync(path.join(dir, 'impl.mjs'), 'export const impl = 1;\n');
      const head1 = gitCommitAll(dir, 'worker commit after first hop http');
      const stObj = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
      delete stObj.tickets[t.id].baseHeadSha;
      fs.writeFileSync(h.stateFile, JSON.stringify(stObj));
      const r = await h.run(t, gOpts);
      const saved = readRec(h.stateFile, t.id);
      assert.equal(saved.baseHeadSha, head1);
      assert.equal(saved.chatBaselineHeadSha, head0);
      assert.equal(r.stage, 'submitted', JSON.stringify(r));
      assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);
      const st3 = JSON.parse(fs.readFileSync(h.stateFile, 'utf8'));
      delete st3.tickets[t.id].step;
      fs.writeFileSync(h.stateFile, JSON.stringify(st3));
      h.objects.get(r.object_ref).state = 'assigned';
      const chatCallsBefore3 = h.calls.transition.filter((x) => x.reason === 'chat_reply').length;
      const r3 = await h.run(t, gOpts);
      assert.notEqual(r3.stage, 'chat_reply', JSON.stringify(r3));
      assert.equal(h.calls.transition.filter((x) => x.reason === 'chat_reply').length, chatCallsBefore3);

      // 子场景 B（HTTP-on）：删除 state.json 游标丢失重建
      const rootB = fs.mkdtempSync(path.join(tmp, 'f1-lost-http-'));
      const dirB = gitInitRepo(rootB, 'repoB');
      const tB = liveChatTicket('tk-f1-lost-http', dirB);
      const hB = makeHttpEnv();
      await hB.run({ ...tB, assignments: [] }, { gateOpts: { managedRoots: [rootB] } });
      assert.equal(readRec(hB.stateFile, tB.id).chatBaselineHeadSha, gitOut(dirB, ['rev-parse', 'HEAD']));
      fs.rmSync(hB.stateFile, { force: true });
      const rB = await hB.run(tB, { gateOpts: { managedRoots: [rootB] } });
      const savedB = readRec(hB.stateFile, tB.id);
      assert.equal(savedB.baseHeadSha, gitOut(dirB, ['rev-parse', 'HEAD']), '重建补录 baseHeadSha===HEAD');
      assert.ok(!savedB.chatBaselineHeadSha, 'HTTP-on 重建 rec 不得补写 chatBaselineHeadSha');
      assert.equal(rB.stage, 'submitted', JSON.stringify(rB));
      assert.equal(hB.calls.transition.some((x) => x.reason === 'chat_reply'), false);
      const stB3 = JSON.parse(fs.readFileSync(hB.stateFile, 'utf8'));
      delete stB3.tickets[tB.id].step;
      fs.writeFileSync(hB.stateFile, JSON.stringify(stB3));
      hB.objects.get(rB.object_ref).state = 'assigned';
      const chatCallsB3 = hB.calls.transition.filter((x) => x.reason === 'chat_reply').length;
      const rB3 = await hB.run(tB, { gateOpts: { managedRoots: [rootB] } });
      assert.notEqual(rB3.stage, 'chat_reply', JSON.stringify(rB3));
      assert.equal(hB.calls.transition.filter((x) => x.reason === 'chat_reply').length, chatCallsB3);
      hB.assertNoLocalDbTouched();
      h.assertNoLocalDbTouched();
    }
  });
}

// I-1：ignored 文件白名单 + ticket.delivery 交付信号（纯函数 + 集成）
test('K-14 R3 I-1 ignored 文件仅白名单顶层 node_modules；.gitignore 下 output.pdf/dist/app.js/.env/子目录 node_modules 全否决，ticket.delivery 否决闲聊', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'ign-root-'));
  const dir = gitInitRepo(root, 'repo');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n*.pdf\ndist/\n.env\n');
  gitCommitAll(dir, 'add gitignore', CHAT_BASE_COMMIT_ISO);
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const args = {
    ticket: { id: 'ign', title: '问个问题', createdAt: CHAT_TICKET_START_ISO }, envLike: {}, dir, curObjectType: 'tech-dev',
    lastReport: { state: 'ready', summary: '答' }, chatBaselineHeadSha: head, managedRoots: [root],
  };
  assert.equal(gitOut(dir, ['status', '--porcelain', '--untracked-files=all']), '', '初始 porcelain 干净');
  const c0 = decideChatTicket(args);
  assert.deepEqual([c0.chat, c0.cls], [true, 'C'], JSON.stringify(c0));

  // 对照：仅 node_modules 下文件（确认 ignored 且 porcelain 不含）→ 仍可闲聊
  fs.mkdirSync(path.join(dir, 'node_modules/dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/dep/index.js'), 'module.exports = 1;\n');
  assert.equal(gitOut(dir, ['status', '--porcelain', '--untracked-files=all']), '', 'ignored 的 node_modules 不出现在 untracked porcelain');
  assert.equal(decideChatTicket(args).chat, true, '顶层 node_modules/ 下 ignored 文件允许闲聊');

  // 各类非白名单 ignored 文件逐一否决（porcelain 均为空，纯靠 ignored 检查拦截）
  const nonWhite = [
    ['output.pdf', 'pdf binary'], ['dist/app.js', 'built code'], ['.env', 'SECRET=1'], ['sub/node_modules/dep/x.js', 'sub nm'],
  ];
  for (const [rel, content] of nonWhite) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    assert.equal(gitOut(dir, ['status', '--porcelain', '--untracked-files=all']), '', `${rel} 在 porcelain 不可见`);
    assert.equal(decideChatTicket(args).chat, false, `${rel} 必须否决闲聊`);
    fs.rmSync(full);
    assert.equal(decideChatTicket(args).chat, true, `删除 ${rel} 后恢复可闲聊`);
  }

  // ignored git 命令读取失败 → 保守否决
  assert.equal(decideChatTicket({
    ...args,
    gitRunner: (a) => {
      if (a[0] === 'rev-parse' && a[1] === '--is-inside-work-tree') return { ok: true, out: 'true' };
      if (a[0] === 'rev-parse') return { ok: true, out: head };
      if (a[0] === 'status') return { ok: true, out: '' };
      return { ok: false, out: '' }; // ls-files 失败
    },
  }).chat, false, 'ls-files ignored 失败不闲聊');

  // ticket.delivery 非空（对象/字符串/数组）均算交付信号，对 A/B/C 一律否决；空值不否决
  for (const d of [{ url: 'x' }, 'deliverable.zip', ['a.zip']]) {
    assert.equal(decideChatTicket({ ...args, ticket: { ...args.ticket, delivery: d } }).chat, false, `delivery=${JSON.stringify(d)}`);
    assert.equal(decideChatTicket({ ...args, dir: '', ticket: { ...args.ticket, delivery: d } }).chat, false, `A 类 delivery=${JSON.stringify(d)}`);
  }
  for (const d of [undefined, null, false, '', '   ', [], {}]) {
    assert.equal(decideChatTicket({ ...args, ticket: { ...args.ticket, delivery: d } }).chat, true, `空 delivery=${String(d)}`);
  }
});

test('K-14 R3 I-1 集成（off）：仓内生成 ignored output.pdf 时即便 HEAD===chatBaselineHeadSha 也不走 chat_reply', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'ign-int-'));
  const dir = gitInitRepo(root, 'repo');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n*.pdf\ndist/\n.env\n');
  gitCommitAll(dir, 'add gitignore', CHAT_BASE_COMMIT_ISO);
  const e = await makeOffEnv();
  try {
    const tClean = liveChatTicket('tk-ign-clean', dir);
    await e.run({ ...tClean, assignments: [] }, { gateOpts: { managedRoots: [root] } });
    const rClean = await e.run(tClean, { gateOpts: { managedRoots: [root] } });
    assert.equal(rClean.stage, 'chat_reply', '干净对照可闲聊');

    // 新票同仓，先首跳再生成 ignored output.pdf
    const tPdf = liveChatTicket('tk-ign-pdf', dir);
    await e.run({ ...tPdf, assignments: [] }, { gateOpts: { managedRoots: [root] } });
    fs.writeFileSync(path.join(dir, 'output.pdf'), '%PDF-1.4 fake');
    e.calls.runHardGate = 0;
    const rPdf = await e.run(tPdf, { gateOpts: { managedRoots: [root], rules: [] } });
    assert.notEqual(rPdf.stage, 'chat_reply');
    assert.equal(rPdf.stage, 'submitted', JSON.stringify(rPdf));
    const tPdfTaskId = readRec(e.stateFile, tPdf.id).taskId;
    assert.equal(e.transitions().some((x) => x.reason === 'chat_reply' && x.id === tPdfTaskId), false, '该 ignored 污染票 0 次 chat_reply 取消');
  } finally { e.mainDb.close(); }
});

// I-1 + S-4：superseded 告警安全网（首轮告警恰 1 次、后续轮 0 新增且 state.json ino/mtime 不变）+ 仅 version 变化落 superseded_held
for (const mode of ['off', 'http-on']) {
  test(`K-14 R3 I-1/S-4 [${mode}] superseded 首轮告警恰 1 次+console 1 次+写 1 次盘，后续轮 0 告警且 state.json 不变；仅 version 变化也落 superseded_held`, async () => {
    const baseNow = Date.now();
    let nowVal = baseNow;
    const nowMs = () => nowVal;
    const s1aEnvExtra = { STATION_ALERT_ENABLED: 'on', STATION_ALERT_CHAT_ID: 'oc_sup_chat_k14' };
    const alerts = [];
    const supLogs = [];
    const sendFeishuTextAlert = async (text, opts) => { alerts.push({ text, chatId: opts?.chatId }); return { ok: true, messageId: 'm_sup_' + alerts.length }; };
    const origErr = console.error;
    console.error = (...a) => { const s = a.join(' '); if (s.includes('未在已取消任务上送审（ticket=')) supLogs.push(s); };

    try {
      if (mode === 'off') {
        const e = await makeOffEnv({ s1aEnv: s1aEnvExtra });
        try {
          const t = liveChatTicket('tk-sup-alert-off', undefined);
          await e.run({ ...t, assignments: [] }, { nowMs });
          const r1 = await e.run(t, { nowMs });
          assert.equal(r1.stage, 'chat_reply');
          const objRef = r1.object_ref;

          // S-4：仅 version 变化（state 仍 assigned、报告指纹/HEAD/交付信号不变）→ superseded_held
          e.mainDb.prepare('UPDATE object_state SET version = version + 1 WHERE object_ref=?').run(objRef);
          const stBeforeSup = statOf(e.stateFile);
          const s1 = await e.run(t, { nowMs, sendFeishuTextAlert });
          assert.equal(s1.stage, 'chat_reply_superseded_held', JSON.stringify(s1));
          assert.ok(s1.stage.endsWith('_held'));
          assert.equal(alerts.length, 1, '首次 superseded 发 1 次告警');
          assert.equal(supLogs.length, 1, '首次 superseded 打 1 次 console.error');
          const stAfter1 = statOf(e.stateFile);
          assert.notDeepEqual(stAfter1, stBeforeSup, '首轮 superseded 持久化 chatSupersededAlerted 写 1 次盘');
          assert.equal(readRec(e.stateFile, t.id).chatSupersededAlerted, true);

          // 后续轮（不同 version 变更 / 新 artifacts 触发）仍 0 新增告警、0 写盘
          e.mainDb.prepare('UPDATE object_state SET version = version + 2 WHERE object_ref=?').run(objRef);
          const s2 = await e.run(t, { nowMs: () => nowVal + 1000, sendFeishuTextAlert });
          nowVal += 2000;
          const s3 = await e.run({ ...t, delivery: { id: 'new-delivery' } }, { nowMs, sendFeishuTextAlert });
          assert.equal(s2.stage, 'chat_reply_superseded_held');
          assert.equal(s3.stage, 'chat_reply_superseded_held');
          assert.equal(alerts.length, 1, '后续 superseded 轮告警 0 新增');
          assert.equal(supLogs.length, 1, '后续 superseded 轮 console 告警 0 新增');
          assert.deepEqual(statOf(e.stateFile), stAfter1, '后续 superseded 轮 state.json ino/mtime 完全不变');
          assert.equal(e.transitions().filter((x) => x.reason === 'chat_reply').length, 1, 's1a 已取消任务上无新增 transition');
        } finally { e.mainDb.close(); }
      } else {
        const h = makeHttpEnv({ s1aEnv: s1aEnvExtra });
        const t = liveChatTicket('tk-sup-alert-http', undefined);
        await h.run({ ...t, assignments: [] }, { nowMs });
        const r1 = await h.run(t, { nowMs });
        assert.equal(r1.stage, 'chat_reply');
        const objRef = r1.object_ref;

        // S-4 HTTP-on：仅主对象 version 变化
        h.objects.get(objRef).version += 1;
        const s1 = await h.run(t, { nowMs, sendFeishuTextAlert });
        assert.equal(s1.stage, 'chat_reply_superseded_held', JSON.stringify(s1));
        assert.equal(alerts.length, 1);
        assert.equal(supLogs.length, 1);
        const stAfter1 = statOf(h.stateFile);

        h.objects.get(objRef).version += 1;
        nowVal += 1000;
        const s2 = await h.run(t, { nowMs, sendFeishuTextAlert });
        nowVal += 1000;
        const s3 = await h.run({ ...t, delivery: ['d1'] }, { nowMs, sendFeishuTextAlert });
        assert.equal(s2.stage, 'chat_reply_superseded_held');
        assert.equal(s3.stage, 'chat_reply_superseded_held');
        assert.equal(alerts.length, 1, 'HTTP-on 后续 superseded 0 新增告警');
        assert.equal(supLogs.length, 1);
        assert.deepEqual(statOf(h.stateFile), stAfter1, 'HTTP-on 后续 superseded state.json 不变');
        assert.equal(h.calls.transition.filter((x) => x.reason === 'chat_reply').length, 1);
        h.assertNoLocalDbTouched();
      }
    } finally { console.error = origErr; }
  });
}

// S-1 / S-2：curObjectType 与 cfgObjectType 白名单
test('K-14 R3 S-1/S-2 decideChatTicket 类型白名单：curObjectType 非空且归一 ∈ dev-task/tech-dev；cfgObjectType 非空须同属白名单', () => {
  const root = fs.mkdtempSync(path.join(tmp, 's1-type-'));
  const dir = gitInitRepo(root, 'repo');
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const base = {
    ticket: { id: 's1', title: '普通问题', createdAt: CHAT_TICKET_START_ISO }, envLike: {}, dir,
    lastReport: { state: 'ready', summary: '答' }, chatBaselineHeadSha: head, managedRoots: [root],
  };
  const badCur = ['Release-Batch', ' release-batch', 'RULE-CHANGE\n', 'release-batch', 'rule-change', 'ticket', 'work_item', null, '', '   ', undefined, 123];
  for (const v of badCur) {
    assert.equal(decideChatTicket({ ...base, curObjectType: v }).chat, false, `curObjectType=${JSON.stringify(v)} 必须否决`);
    assert.equal(decideChatTicket({ ...base, dir: '', curObjectType: v }).chat, false, `A 类 curObjectType=${JSON.stringify(v)} 也必须否决`);
  }
  for (const v of ['dev-task', 'tech-dev', ' DEV-TASK ', 'Tech-Dev\n']) {
    assert.equal(decideChatTicket({ ...base, curObjectType: v }).chat, true, `curObjectType=${v} 归一后应允许`);
  }
  for (const cfgT of ['release-batch', 'Release-Batch', ' RULE-CHANGE ', 'ticket', 'work_item']) {
    assert.equal(decideChatTicket({ ...base, curObjectType: 'tech-dev', cfgObjectType: cfgT }).chat, false, `cfgObjectType=${cfgT} 否决`);
  }
  for (const cfgT of [null, undefined, '', '   ', 'dev-task', 'tech-dev']) {
    assert.equal(decideChatTicket({ ...base, curObjectType: 'tech-dev', cfgObjectType: cfgT }).chat, true, `cfgObjectType=${cfgT} 允许`);
  }
});

for (const mode of ['off', 'http-on']) {
  test(`K-14 R3 S-2 [${mode}] cfg.objectType='release-batch' + 旧本体回落 tech-dev + 普通标题 → 不 chat_reply 走基线送审`, async () => {
    const t = liveChatTicket(`tk-s2-cfgtype-${mode}`, undefined, {}, { title: '普通闲聊问题' });
    if (mode === 'off') {
      const oldOnto = { ...opcOntology, objects: new Map([...opcOntology.objects].filter(([k]) => k !== 'release-batch')) };
      const e = await makeOffEnv({ ontology: oldOnto, cfg: { objectType: 'release-batch' } });
      try {
        await e.run({ ...t, assignments: [] });
        assert.equal(e.mainDb.prepare('SELECT object_type FROM object_state WHERE object_ref=?').get(`dsh-ticket:${t.id}`).object_type, 'tech-dev', '旧本体回落 tech-dev');
        e.calls.runHardGate = 0;
        const r = await e.run(t);
        assert.equal(r.stage, 'submitted', JSON.stringify(r));
        assert.equal(e.calls.runHardGate, 1);
        assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false);
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv({ includeReleaseInOntology: false, cfg: { objectType: 'release-batch' } });
      await h.run({ ...t, assignments: [] });
      assert.equal(h.objects.get(`dsh-ticket:${t.id}`).object_type, 'tech-dev', 'HTTP-on 旧本体回落 tech-dev');
      h.calls.runHardGate = 0; h.calls.transition.length = 0;
      const r = await h.run(t);
      assert.equal(r.stage, 'submitted', JSON.stringify(r));
      assert.equal(h.calls.runHardGate, 1);
      assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply'), false);
      h.assertNoLocalDbTouched();
    }
  });
}

// I-2：退避早退绑报告指纹 + HEAD + ready + 无交付信号（off 与 HTTP-on 双路径）
for (const mode of ['off', 'http-on']) {
  test(`K-14 R3 I-2 [${mode}] 退避窗口内补 artifacts / 改 summary 指纹 / 新 commit HEAD 变化 → 立即跳出退避走基线 submit 或重试，不回 backoff_held`, async () => {
    const baseNow = Date.now();
    let nowVal = baseNow;
    const nowMs = () => nowVal;

    // 场景 1（规格指定）：首轮取消失败进退避 → 窗口内补 ticket.artifacts → 第 2 轮正常 submit
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        const t = liveChatTicket('tk-i2-art-off', undefined);
        await e.run({ ...t, assignments: [] }, { nowMs });
        let failMode = true;
        globalThis.__k14TransitionHook = (id, to, opts, raw) => {
          if (to === 'cancelled' && failMode) { const er = new Error('cancel busy'); er.code = 'BUSY_X'; throw er; }
          return raw(id, to, opts);
        };
        const r1 = await e.run(t, { nowMs });
        assert.equal(r1.stage, 'error');
        const st1 = statOf(e.stateFile);
        const rHold = await e.run(t, { nowMs });
        assert.equal(rHold.stage, 'chat_reply_backoff_held', '未变时仍退避 held');
        assert.deepEqual(statOf(e.stateFile), st1);

        // 窗口内补 artifacts（指纹/HEAD/ready 均不变，仅交付信号变）→ 立即跳出退避正常 submit
        const rArt = await e.run({ ...t, artifacts: [{ path: 'out/a.md' }] }, { nowMs });
        assert.notEqual(rArt.stage, 'chat_reply_backoff_held', JSON.stringify(rArt));
        assert.equal(rArt.stage, 'submitted', JSON.stringify(rArt));
        assert.equal(e.transitions().filter((x) => x.reason === 'chat_reply').length, 0, '首轮取消失败未落库，补交付后走基线 submit 也未对 s1a 发 chat_reply 取消');

        // 场景 2（变异 ③ 杀手）：另一新票进退避 → 仅改 summary（指纹变，artifacts/HEAD/ready 均不变）→ 必须跳出退避（重试取消计数 +1 或 submit），绝不回 backoff_held
        const t2 = liveChatTicket('tk-i2-fp-off', undefined);
        await e.run({ ...t2, assignments: [] }, { nowMs });
        let fpCancelCalls = 0;
        globalThis.__k14TransitionHook = (id, to, opts, raw) => {
          if (to === 'cancelled' && failMode) { fpCancelCalls++; const er = new Error('cancel busy'); er.code = 'BUSY_X'; throw er; }
          return raw(id, to, opts);
        };
        const r2a = await e.run(t2, { nowMs });
        assert.equal(r2a.stage, 'error');
        assert.equal(fpCancelCalls, 1);
        const t2NewSummary = liveChatTicket('tk-i2-fp-off', undefined, { summary: '窗口内 worker 更新后的新摘要' });
        const r2b = await e.run(t2NewSummary, { nowMs });
        assert.notEqual(r2b.stage, 'chat_reply_backoff_held', '仅指纹变化也必须跳出 backoff_held: ' + JSON.stringify(r2b));
        assert.equal(fpCancelCalls, 2, '跳出退避后发生真实重试取消');
        globalThis.__k14TransitionHook = null;
      } finally { globalThis.__k14TransitionHook = null; e.mainDb.close(); }
    } else {
      let attemptN = 0;
      const h = makeHttpEnv({
        transitionBehavior: (id, to, o, ctx) => {
          if (to !== 'cancelled') return undefined;
          attemptN++;
          if (attemptN === 1) return { ok: false, error: { code: 'STATE_CONFLICT', message: 'first cancel fails' } };
          ctx.setStatus('cancelled');
          return { ok: true, id, to };
        },
      });
      try {
        const t = liveChatTicket('tk-i2-http', undefined);
        await h.run({ ...t, assignments: [] }, { nowMs });
        const r1 = await h.run(t, { nowMs });
        assert.equal(r1.stage, 'error');
        assert.equal(attemptN, 1);
        const rHold = await h.run(t, { nowMs });
        assert.equal(rHold.stage, 'chat_reply_backoff_held');
        assert.equal(attemptN, 1);

        // 窗口内补 artifacts → 立即跳出退避走基线 submit（不再回 backoff_held，也不因退避 held 吞掉交付）
        const rArt = await h.run({ ...t, artifacts: [{ path: 'a.zip' }] }, { nowMs });
        assert.notEqual(rArt.stage, 'chat_reply_backoff_held', JSON.stringify(rArt));
        assert.equal(rArt.stage, 'submitted', JSON.stringify(rArt));

        // 场景 2b（HTTP 变异 ③ 杀手）：新票首败后退避，仅改 summary → 跳出退避立即重试取消（attemptN +1）
        const h2 = makeHttpEnv({
          transitionBehavior: (id, to, o, ctx) => {
            if (to !== 'cancelled') return undefined;
            attemptN++;
            return { ok: false, error: { code: 'STATE_CONFLICT', message: 'always fail' } };
          },
        });
        attemptN = 0;
        const t2 = liveChatTicket('tk-i2-fp-http', undefined);
        await h2.run({ ...t2, assignments: [] }, { nowMs });
        await h2.run(t2, { nowMs });
        assert.equal(attemptN, 1);
        const r2b = await h2.run(liveChatTicket('tk-i2-fp-http', undefined, { summary: 'summary changed in backoff' }), { nowMs });
        assert.notEqual(r2b.stage, 'chat_reply_backoff_held', JSON.stringify(r2b));
        assert.equal(attemptN, 2, '指纹变化跳出退避并真实重试 1 次');
        h2.assertNoLocalDbTouched();
        h.assertNoLocalDbTouched();
      } catch (err) { throw err; }
    }

    // 场景 3（off / HTTP 通用 HEAD 绑定校验）：C 类 git 仓退避窗口内新 commit HEAD 变化 → 跳出退避回基线 submit
    const root = fs.mkdtempSync(path.join(tmp, `i2-head-${mode}-`));
    const dir = gitInitRepo(root, 'repo');
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        const t = liveChatTicket(`tk-i2-head-${mode}`, dir);
        await e.run({ ...t, assignments: [] }, { gateOpts: { managedRoots: [root] }, nowMs });
        let n = 0;
        globalThis.__k14TransitionHook = (id, to, opts, raw) => { if (to === 'cancelled') { n++; const er = new Error('s1a down'); er.code = 'S1A_DOWN'; throw er; } return raw(id, to, opts); };
        const r1 = await e.run(t, { gateOpts: { managedRoots: [root] }, nowMs });
        assert.equal(r1.stage, 'error');
        assert.equal(n, 1);
        fs.writeFileSync(path.join(dir, 'newcommit.mjs'), 'export const x = 1;\n');
        gitCommitAll(dir, 'new commit in backoff window');
        const r2 = await e.run(t, { gateOpts: { managedRoots: [root] }, nowMs });
        assert.notEqual(r2.stage, 'chat_reply_backoff_held');
        assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
      } finally { globalThis.__k14TransitionHook = null; e.mainDb.close(); }
    } else {
      let alwaysFail = true;
      const h = makeHttpEnv({
        transitionBehavior: (id, to, o, ctx) => {
          if (to !== 'cancelled') return undefined;
          if (alwaysFail) return { ok: false, error: { code: 'STATE_CONFLICT', message: 'down' } };
          ctx.setStatus('cancelled');
          return { ok: true, id, to };
        },
      });
      const t = liveChatTicket(`tk-i2-head-${mode}`, dir);
      await h.run({ ...t, assignments: [] }, { gateOpts: { managedRoots: [root] }, nowMs });
      const r1 = await h.run(t, { gateOpts: { managedRoots: [root] }, nowMs });
      assert.equal(r1.stage, 'error');
      fs.writeFileSync(path.join(dir, 'newcommit.mjs'), 'export const x = 1;\n');
      gitCommitAll(dir, 'new commit in backoff window http');
      const r2 = await h.run(t, { gateOpts: { managedRoots: [root] }, nowMs });
      assert.notEqual(r2.stage, 'chat_reply_backoff_held');
      assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
      h.assertNoLocalDbTouched();
      void alwaysFail;
    }
  });
}

// I-3：sR.value 为 null / done / failed / 已 cancelled 严判（off 与 HTTP-on）
for (const mode of ['off', 'http-on']) {
  test(`K-14 R3/R4 I-3 [${mode}] s1a 状态为 null 绝不落 chat_reply_done（task_missing 退避重试）；初始 done/failed/cancelled 均不冒充 chat_reply 走基线`, async () => {
    const baseNow = Date.now();
    let nowVal = baseNow;
    const nowMs = () => nowVal;

    if (mode === 'off') {
      // ① null（任务行缺失）→ cancelledTransitions===0、无 chat_reply_done、首轮回 chat_reply_task_missing、窗口内 backoff_held、窗口后重试成功
      const e = await makeOffEnv();
      const dbFile = path.join(e.s1aHome, 's1a.db');
      try {
        const t = liveChatTicket('tk-i3-null-off', undefined);
        await e.run({ ...t, assignments: [] }, { nowMs });
        const taskId = readRec(e.stateFile, t.id).taskId;
        const db = new DatabaseSync(dbFile);
        const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
        db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
        db.close();

        let cancelAttempts = 0;
        globalThis.__k14TransitionHook = (id, to, opts, raw) => { if (to === 'cancelled') cancelAttempts++; return raw(id, to, opts); };
        const errs = [];
        const origErr = console.error;
        console.error = (...a) => { errs.push(a.join(' ')); };
        try {
          const r1 = await e.run(t, { nowMs });
          assert.equal(r1.stage, 'chat_reply_task_missing', JSON.stringify(r1));
          assert.equal(r1.code, 'CHAT_REPLY_TASK_MISSING');
          assert.equal(r1.retryable, true);
          assert.equal(cancelAttempts, 0, 'status 为 null 时 0 次 cancelled transition');
          const rec1 = readRec(e.stateFile, t.id);
          assert.notEqual(rec1.step, 'chat_reply_done');
          assert.ok(rec1.chatReplyNextAt > nowVal);
          assert.equal(errs.filter((s) => s.includes('任务状态为空/不存在')).length, 1, '首轮打 1 条缺失日志');

          const st1 = statOf(e.stateFile);
          const r2 = await e.run(t, { nowMs });
          assert.equal(r2.stage, 'chat_reply_backoff_held', JSON.stringify(r2));
          assert.equal(cancelAttempts, 0);
          assert.deepEqual(statOf(e.stateFile), st1, 'backoff_held 轮零写盘');

          // 窗口后任务恢复 running → 重试成功落 chat_reply
          nowVal = rec1.chatReplyNextAt + 1;
          const db2 = new DatabaseSync(dbFile);
          db2.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,result,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(row.id, row.tenant_id, row.owner, row.idempotency_key, 'running', row.domain, row.trigger_id, row.result, row.payload_digest, row.acceptance_when, row.created_at, row.updated_at);
          db2.close();
          const r3 = await e.run(t, { nowMs });
          assert.equal(r3.stage, 'chat_reply', JSON.stringify(r3));
          assert.equal(cancelAttempts, 1, '窗口后发生真实重试 transition');
          assert.equal(readRec(e.stateFile, t.id).step, 'chat_reply_done');
        } finally { globalThis.__k14TransitionHook = null; console.error = origErr; }
      } finally { e.mainDb.close(); }

      // ② done / failed 终态 → 不进对话票短路、无 chat_reply_done、走基线
      for (const term of ['done', 'failed']) {
        const e2 = await makeOffEnv();
        try {
          const t = liveChatTicket(`tk-i3-${term}-off`, undefined);
          await e2.run({ ...t, assignments: [] }, { nowMs });
          const taskId = readRec(e2.stateFile, t.id).taskId;
          const db = new DatabaseSync(dbFileOf(e2));
          db.prepare('UPDATE tasks SET status=? WHERE id=?').run(term, taskId);
          db.close();
          const r = await e2.run(t, { nowMs });
          assert.notEqual(r.stage, 'chat_reply', `${term} 不得冒充 chat_reply`);
          assert.ok(!String(r.stage).startsWith('chat_reply'), `${term} 不得返回 chat_* stage: ${r.stage}`);
          assert.notEqual(readRec(e2.stateFile, t.id).step, 'chat_reply_done');
          assert.equal(e2.transitions().filter((x) => x.reason === 'chat_reply').length, 0);
        } finally { e2.mainDb.close(); }
      }

      // ③ R4 建议 2：初始已 cancelled（非本轮本桥发起取消）→ 不冒充 chat_reply、不写 chat_reply_done，与 done/failed 一样跳出短路走基线
      {
        const e3 = await makeOffEnv();
        try {
          const t = liveChatTicket('tk-i3-already-cancel-off', undefined);
          await e3.run({ ...t, assignments: [] }, { nowMs });
          const taskId = readRec(e3.stateFile, t.id).taskId;
          const db = new DatabaseSync(dbFileOf(e3));
          db.prepare('UPDATE tasks SET status=? WHERE id=?').run('cancelled', taskId);
          db.close();
          const r = await e3.run(t, { nowMs });
          assert.notEqual(r.stage, 'chat_reply', `初始已 cancelled 不得冒充 chat_reply: ${JSON.stringify(r)}`);
          assert.ok(!String(r.stage).startsWith('chat_reply'), `初始已 cancelled 不得返回 chat_* stage: ${r.stage}`);
          assert.notEqual(readRec(e3.stateFile, t.id).step, 'chat_reply_done');
          assert.equal(e3.transitions().filter((x) => x.reason === 'chat_reply').length, 0, '初始已 cancelled 0 次本桥 chat_reply transition');
        } finally { e3.mainDb.close(); }
      }
    } else {
      // ① HTTP getTask 返回 null（taskStatus 无该任务）→ cancelledTransitions===0、task_missing、窗口后重试
      const h = makeHttpEnv();
      const t = liveChatTicket('tk-i3-null-http', undefined);
      await h.run({ ...t, assignments: [] }, { nowMs });
      const taskId = [...h.taskStatus.keys()][0];
      const savedStatus = h.taskStatus.get(taskId);
      h.taskStatus.delete(taskId);

      const r1 = await h.run(t, { nowMs });
      assert.equal(r1.stage, 'chat_reply_task_missing', JSON.stringify(r1));
      assert.equal(r1.code, 'CHAT_REPLY_TASK_MISSING');
      assert.equal(h.calls.transition.filter((x) => x.to === 'cancelled').length, 0, 'HTTP null 状态 0 次 transition');
      const rec1 = readRec(h.stateFile, t.id);
      assert.notEqual(rec1.step, 'chat_reply_done');
      const st1 = statOf(h.stateFile);

      const r2 = await h.run(t, { nowMs });
      assert.equal(r2.stage, 'chat_reply_backoff_held', JSON.stringify(r2));
      assert.deepEqual(statOf(h.stateFile), st1);

      nowVal = rec1.chatReplyNextAt + 1;
      h.taskStatus.set(taskId, savedStatus || 'running');
      const r3 = await h.run(t, { nowMs });
      assert.equal(r3.stage, 'chat_reply', JSON.stringify(r3));
      assert.equal(h.calls.transition.filter((x) => x.to === 'cancelled').length, 1);
      assert.equal(readRec(h.stateFile, t.id).step, 'chat_reply_done');
      h.assertNoLocalDbTouched();

      // ② done / failed
      for (const term of ['done', 'failed']) {
        const h2 = makeHttpEnv();
        const t2 = liveChatTicket(`tk-i3-${term}-http`, undefined);
        await h2.run({ ...t2, assignments: [] }, { nowMs });
        const tid = [...h2.taskStatus.keys()][0];
        h2.taskStatus.set(tid, term);
        const r = await h2.run(t2, { nowMs });
        assert.notEqual(r.stage, 'chat_reply', `HTTP ${term} 不得冒充 chat_reply`);
        assert.ok(!String(r.stage).startsWith('chat_reply'), `HTTP ${term} 不得返回 chat_* stage: ${r.stage}`);
        assert.notEqual(readRec(h2.stateFile, t2.id).step, 'chat_reply_done');
        assert.equal(h2.calls.transition.filter((x) => x.reason === 'chat_reply').length, 0);
        h2.assertNoLocalDbTouched();
      }

      // ③ R4 建议 2：初始已 cancelled 不冒充 chat_reply，走基线
      {
        const h3 = makeHttpEnv();
        const t3 = liveChatTicket('tk-i3-already-cancel-http', undefined);
        await h3.run({ ...t3, assignments: [] }, { nowMs });
        const tid = [...h3.taskStatus.keys()][0];
        h3.taskStatus.set(tid, 'cancelled');
        const r = await h3.run(t3, { nowMs });
        assert.notEqual(r.stage, 'chat_reply', JSON.stringify(r));
        assert.ok(!String(r.stage).startsWith('chat_reply'), `HTTP 初始已 cancelled 不得返回 chat_* stage: ${r.stage}`);
        assert.notEqual(readRec(h3.stateFile, t3.id).step, 'chat_reply_done');
        assert.equal(h3.calls.transition.filter((x) => x.reason === 'chat_reply').length, 0, 'HTTP 初始已 cancelled 0 次 chat_reply transition');
        h3.assertNoLocalDbTouched();
      }
    }
  });
}

// ════════════════════════ R4：第 4 轮收口（重要 1 时间锚 + 建议 1/2/3 + S2 加固）专项回归 ════════════════════════

test('K-14 R4 时间锚严格边界：基线 commit 必须严格早于 ticketStartMs-60s（恰好 60s 否决、61s 通过、git log 读取失败否决）', () => {
  for (const [offsetMs, expectChat] of [[-60_000, false], [-59_000, false], [-61_000, true], [0, false], [60_000, false]]) {
    const root = fs.mkdtempSync(path.join(tmp, 'ta-bound-'));
    const commitDate = new Date(CHAT_TICKET_START_MS + offsetMs).toISOString();
    const dir = gitInitRepo(root, 'repo', commitDate);
    const head = gitOut(dir, ['rev-parse', 'HEAD']);
    const dec = decideChatTicket({
      ticket: { id: 'ta-b', title: '问个问题', createdAt: CHAT_TICKET_START_ISO }, envLike: {}, dir, curObjectType: 'dev-task',
      lastReport: { state: 'ready', summary: '答' }, chatBaselineHeadSha: head, managedRoots: [root],
    });
    assert.equal(dec.chat, expectChat, `offset=${offsetMs} 应 chat=${expectChat}: ${JSON.stringify(dec)}`);
    if (expectChat) assert.equal(dec.cls, 'C', '命中须确为 C 类短路');
  }
  // git log 读取 commit 时间失败 → 保守否决
  const root2 = fs.mkdtempSync(path.join(tmp, 'ta-fail-'));
  const dir2 = gitInitRepo(root2, 'repo');
  const head2 = gitOut(dir2, ['rev-parse', 'HEAD']);
  assert.equal(decideChatTicket({
    ticket: { id: 'ta-f', title: '问' }, envLike: {}, dir: dir2, curObjectType: 'dev-task',
    lastReport: { state: 'ready', summary: '答' }, chatBaselineHeadSha: head2, managedRoots: [root2],
    gitRunner: (a) => {
      if (a[0] === 'log') return { ok: false, out: '' };
      if (a[0] === 'rev-parse' && a[1] === '--is-inside-work-tree') return { ok: true, out: 'true' };
      if (a[0] === 'rev-parse') return { ok: true, out: head2 };
      return { ok: true, out: '' };
    },
  }).chat, false);
});

test('K-14 R4 建议3 decideChatTicket：顶层 node_modules 为普通文件或指向外部的软链时，即便 gitignore 忽略也否决；真实目录对照仍 cls=C', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'nm-lstat-'));
  const dir = gitInitRepo(root, 'repo');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
  const base0 = gitCommitAll(dir, 'add gitignore', CHAT_BASE_COMMIT_ISO);
  const baseArgs = {
    ticket: { id: 'nm1', title: '问个问题', createdAt: CHAT_TICKET_START_ISO }, envLike: {}, dir, curObjectType: 'dev-task',
    lastReport: { state: 'ready', summary: '答' }, chatBaselineHeadSha: base0, managedRoots: [root],
  };
  // 正向对照：真实 node_modules 目录 + 内部文件 → 放行且确为 C 类
  fs.mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'module.exports = {};\n');
  const okDec = decideChatTicket(baseArgs);
  assert.deepEqual([okDec.chat, okDec.cls], [true, 'C'], '真实 node_modules 目录对照应命中 C 类: ' + JSON.stringify(okDec));

  // 反例 1：顶层 node_modules 是普通文件（写 payload）且被 .gitignore 忽略 → 否决
  fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'node_modules'), 'payload not a directory\n');
  assert.equal(gitOut(dir, ['status', '--porcelain', '--untracked-files=all']), '', 'ignored 普通文件 node_modules 不出现在 porcelain');
  assert.ok(gitOut(dir, ['ls-files', '--others', '--ignored', '--exclude-standard']).split('\n').includes('node_modules'), '普通文件 node_modules 确被 ls-files ignored 列出');
  assert.equal(decideChatTicket(baseArgs).chat, false, '普通文件 node_modules 不得判白名单');

  // 反例 2：顶层 node_modules 是指向外部目录的 symlink（lstat 非目录且 isSymbolicLink）→ 否决
  fs.rmSync(path.join(dir, 'node_modules'), { force: true });
  const extDir = fs.mkdtempSync(path.join(tmp, 'nm-ext-'));
  fs.writeFileSync(path.join(extDir, 'payload.js'), 'globalThis.pwned = 1;\n');
  fs.symlinkSync(extDir, path.join(dir, 'node_modules'), 'dir');
  assert.equal(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink(), true);
  assert.equal(gitOut(dir, ['status', '--porcelain', '--untracked-files=all']), '', 'symlink node_modules 被 ignore 后不在 porcelain');
  assert.ok(gitOut(dir, ['ls-files', '--others', '--ignored', '--exclude-standard']).split('\n').includes('node_modules'), 'symlink node_modules 确被 ls-files ignored 列出');
  assert.equal(decideChatTicket(baseArgs).chat, false, '软链 node_modules 不得判白名单');
});

test('K-14 R4 建议1（off）：getTaskWriter().transition 返回 {ok:false}（不 throw）时走退避/复读路径，不直落 chat_reply_done', async () => {
  const e = await makeOffEnv();
  const baseNow = Date.now();
  const nowMs = () => baseNow;
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => { errs.push(a.join(' ')); };
  try {
    const t = liveChatTicket('tk-off-okfalse', undefined);
    await e.run({ ...t, assignments: [] }, { nowMs });
    let injectedCalls = 0;
    globalThis.__k14TransitionHook = (id, to) => {
      if (to !== 'cancelled') return undefined;
      injectedCalls++;
      return { ok: false, error: { code: 'STATE_CONFLICT', message: 'injected ok:false without throw' } };
    };
    const r1 = await e.run(t, { nowMs });
    assert.notEqual(r1.stage, 'chat_reply', `不得返回首轮 chat_reply: ${JSON.stringify(r1)}`);
    assert.equal(r1.stage, 'error', JSON.stringify(r1));
    assert.equal(r1.code, 'STATE_CONFLICT');
    assert.equal(r1.retryable, true);
    assert.equal(injectedCalls, 1);
    const rec1 = readRec(e.stateFile, t.id);
    assert.notEqual(rec1.step, 'chat_reply_done');
    assert.equal(rec1.chatReplyFailCount, 1);
    assert.ok(rec1.chatReplyNextAt > baseNow, '已进入退避窗口');
    assert.equal(e.transitions().filter((x) => x.reason === 'chat_reply' && x.status === 'cancelled').length, 0, '返回 ok:false 时原始 transition 未落库');

    const r2 = await e.run(t, { nowMs });
    assert.equal(r2.stage, 'chat_reply_backoff_held', '第二轮在退避窗口内 held，证明首轮确实走进退避: ' + JSON.stringify(r2));
    assert.equal(injectedCalls, 1, '退避窗口内不重调 transition');
  } finally {
    globalThis.__k14TransitionHook = null;
    console.error = origErr;
    e.mainDb.close();
  }
});

for (const mode of ['off', 'http-on']) {
  test(`K-14 R4 S1-PoC [${mode}] 首跳前 worker 已 commit 交付污染 chatBaselineHeadSha：时间锚拦截绝不 chat_reply，走基线 submitted+approval+pending_sign`, async () => {
    const root = fs.mkdtempSync(path.join(tmp, `r4-poc-${mode}-`));
    const baseIso = new Date(CHAT_TICKET_START_MS - 600_000).toISOString(); // 票开始前 10 分钟
    const dir = gitInitRepo(root, 'repo', baseIso);
    const base0 = gitOut(dir, ['rev-parse', 'HEAD']);
    assert.equal(Number(gitOut(dir, ['log', '-1', '--format=%ct', base0])) * 1000, CHAT_TICKET_START_MS - 600_000);
    // 票 createdAt 晚于 base0 10 分钟；worker 在桥首跳之前 commit delivered.mjs 成 commitX（提交时间真实当前时间，晚于 ticketStart-60s）
    const tBase = liveChatTicket(`tk-r4-poc-${mode}`, dir, { summary: '功能已完成并已提交代码' });
    assert.ok(Date.parse(tBase.createdAt) > Number(gitOut(dir, ['log', '-1', '--format=%ct', base0])) * 1000);
    fs.writeFileSync(path.join(dir, 'delivered.mjs'), 'export const delivered = true;\n');
    const commitX = gitCommitAll(dir, 'worker delivered.mjs before bridge first hop', new Date().toISOString());
    assert.notEqual(commitX, base0);
    const commitXMs = Number(gitOut(dir, ['log', '-1', '--format=%ct', commitX])) * 1000;
    assert.ok(commitXMs >= CHAT_TICKET_START_MS - 60_000, `commitX(${commitXMs}) 晚于时间锚阈值(${CHAT_TICKET_START_MS - 60_000})`);

    const gOpts = { gateOpts: { managedRoots: [root], rules: [] } };
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        const r1 = await e.run({ ...tBase, assignments: [] }, gOpts);
        assert.notEqual(r1.stage, 'chat_reply');
        const rec1 = readRec(e.stateFile, tBase.id);
        assert.equal(rec1.dispatched, true, '第 1 轮首跳落 dispatched');
        assert.equal(rec1.chatBaselineHeadSha, commitX, '首跳在 worker commit 之后执行，游标固化 chatBaselineHeadSha=commitX（被污染）');
        assert.equal(rec1.baseHeadSha, commitX, '游标 baseHeadSha=commitX');
        // 纯函数确认：若无时间锚，HEAD===chatBaselineHeadSha 且干净仓本会误判 C 类；时间锚精确拦截
        const pure = decideChatTicket({
          ticket: tBase, envLike: {}, dir, curObjectType: 'dev-task', cfgObjectType: null,
          lastReport: tBase.assignments[0].report, chatBaselineHeadSha: commitX, managedRoots: [root],
        });
        assert.equal(pure.chat, false, '时间锚拦截被污染的 chatBaselineHeadSha');

        e.calls.runHardGate = 0; e.calls.handoff.length = 0;
        const r2 = await e.run(tBase, gOpts);
        assert.equal(r2.stage, 'submitted', '污染基线不得短路闲聊，须走基线送审: ' + JSON.stringify(r2));
        assert.equal(e.calls.runHardGate, 1, '进入基线 runHardGate');
        assert.equal(e.transitions().some((x) => x.reason === 'chat_reply'), false, '绝不 transition reason=chat_reply');
        assert.equal(e.transitions().filter((x) => x.status === 'cancelled').length, 0, '不 transition cancelled');
        assert.equal(e.mainDb.prepare('SELECT count(*) n FROM approval WHERE target_id=?').get(r1.task_id).n, 1, '基线 submit 建了 1 条 approval');
        assert.equal(e.mainDb.prepare('SELECT state FROM object_state WHERE object_ref=?').get(r2.object_ref).state, 'pending_sign', '主对象到 pending_sign');
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      const r1 = await h.run({ ...tBase, assignments: [] }, gOpts);
      assert.notEqual(r1.stage, 'chat_reply');
      const rec1 = readRec(h.stateFile, tBase.id);
      assert.equal(rec1.dispatched, true);
      assert.equal(rec1.chatBaselineHeadSha, commitX);
      assert.equal(rec1.baseHeadSha, commitX);
      h.calls.runHardGate = 0; h.calls.handoff.length = 0; h.calls.transition.length = 0;
      const r2 = await h.run(tBase, gOpts);
      assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
      assert.equal(h.calls.runHardGate, 1);
      assert.equal(h.calls.handoff.filter((a) => a === 'submit').length, 1, '基线 handoff submit 被调用');
      assert.equal(h.calls.transition.some((x) => x.reason === 'chat_reply' || x.to === 'cancelled'), false, '不 transition cancelled / chat_reply');
      assert.equal([...h.taskStatus.values()].includes('cancelled'), false, 's1a 任务未被取消');
      assert.equal(h.objects.get(r2.object_ref).state, 'pending_sign');
      h.assertNoLocalDbTouched();
    }
  });

  test(`K-14 R4 阳性对照 [${mode}] base0 在票开始前 10 分钟且 worker 全程未改未 commit：ready 仍命中 C 类 chat_reply（cls=C）`, async () => {
    const root = fs.mkdtempSync(path.join(tmp, `r4-pos-${mode}-`));
    const baseIso = new Date(CHAT_TICKET_START_MS - 600_000).toISOString();
    const dir = gitInitRepo(root, 'repo', baseIso);
    const base0 = gitOut(dir, ['rev-parse', 'HEAD']);
    const t = liveChatTicket(`tk-r4-pos-${mode}`, dir, { summary: '功能已完成并已提交代码' });
    const gOpts = { gateOpts: { managedRoots: [root] } };
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        await e.run({ ...t, assignments: [] }, gOpts);
        assert.equal(readRec(e.stateFile, t.id).chatBaselineHeadSha, base0);
        assert.equal(gitOut(dir, ['rev-parse', 'HEAD']), base0, 'worker 全程未改文件未 commit，HEAD 仍 base0');
        e.calls.runHardGate = 0; e.calls.handoff.length = 0;
        const pure = decideChatTicket({
          ticket: t, envLike: {}, dir, curObjectType: 'dev-task',
          lastReport: t.assignments[0].report, chatBaselineHeadSha: base0, managedRoots: [root],
        });
        assert.deepEqual([pure.chat, pure.cls], [true, 'C'], '纯函数确为 C 类命中: ' + JSON.stringify(pure));
        const r = await e.run(t, gOpts);
        assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
        assert.equal(e.calls.runHardGate, 0);
        assert.equal(e.calls.handoff.length, 0);
        assert.equal(readRec(e.stateFile, t.id).step, 'chat_reply_done');
        assert.ok(e.transitions().some((x) => x.reason === 'chat_reply' && x.status === 'cancelled'));
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      await h.run({ ...t, assignments: [] }, gOpts);
      assert.equal(readRec(h.stateFile, t.id).chatBaselineHeadSha, base0);
      assert.equal(gitOut(dir, ['rev-parse', 'HEAD']), base0);
      const pure = decideChatTicket({
        ticket: t, envLike: {}, dir, curObjectType: 'dev-task',
        lastReport: t.assignments[0].report, chatBaselineHeadSha: base0, managedRoots: [root],
      });
      assert.deepEqual([pure.chat, pure.cls], [true, 'C'], JSON.stringify(pure));
      h.calls.transition.length = 0;
      const r = await h.run(t, gOpts);
      assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
      assert.equal(h.calls.transition.filter((x) => x.reason === 'chat_reply' && x.to === 'cancelled').length, 1);
      assert.equal(h.calls.handoff.filter((a) => a === 'submit').length, 0);
      assert.equal(h.calls.runHardGate, 0);
      assert.equal(readRec(h.stateFile, t.id).step, 'chat_reply_done');
      h.assertNoLocalDbTouched();
    }
  });

  test(`K-14 R4 S2 加固 [${mode}] 首轮 running 无报告固化 head0 后，worker commit 到 head1 仍 running 无报告再同步：chatBaselineHeadSha 不被覆盖`, async () => {
    const root = fs.mkdtempSync(path.join(tmp, `r4-s2-${mode}-`));
    const dir = gitInitRepo(root, 'repo');
    const head0 = gitOut(dir, ['rev-parse', 'HEAD']);
    const t = liveChatTicket(`tk-r4-s2-${mode}`, dir);
    const gOpts = { gateOpts: { managedRoots: [root] } };
    if (mode === 'off') {
      const e = await makeOffEnv();
      try {
        await e.run({ ...t, assignments: [] }, gOpts);
        assert.equal(readRec(e.stateFile, t.id).chatBaselineHeadSha, head0);
        fs.writeFileSync(path.join(dir, 'head1.mjs'), 'export const h = 1;\n');
        const head1 = gitCommitAll(dir, 'worker commit while still running');
        assert.notEqual(head1, head0);
        await e.run({ ...t, assignments: [] }, gOpts);
        const rec = readRec(e.stateFile, t.id);
        assert.equal(rec.chatBaselineHeadSha, head0, '第二轮 running 无报告不得覆盖 chatBaselineHeadSha');
        assert.equal(gitOut(dir, ['rev-parse', 'HEAD']), head1);
      } finally { e.mainDb.close(); }
    } else {
      const h = makeHttpEnv();
      await h.run({ ...t, assignments: [] }, gOpts);
      assert.equal(readRec(h.stateFile, t.id).chatBaselineHeadSha, head0);
      fs.writeFileSync(path.join(dir, 'head1.mjs'), 'export const h = 1;\n');
      const head1 = gitCommitAll(dir, 'worker commit while still running http');
      assert.notEqual(head1, head0);
      await h.run({ ...t, assignments: [] }, gOpts);
      const rec = readRec(h.stateFile, t.id);
      assert.equal(rec.chatBaselineHeadSha, head0);
      assert.equal(gitOut(dir, ['rev-parse', 'HEAD']), head1);
      h.assertNoLocalDbTouched();
    }
  });
}

function dbFileOf(e) { return path.join(e.s1aHome, 's1a.db'); }
