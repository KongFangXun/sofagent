import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 隔离：避免模块顶层 require 生产 s1a task-writer；仅用临时目录桩文件，零网络、零生产库写入
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-bridge-test-'));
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
  try {
    db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id);
    try { require('node:fs').appendFileSync(path.join(opts.env.S1A_HOME, 'transition-log.jsonl'), JSON.stringify({ id, status, reason: String(opts.reason || '') }) + String.fromCharCode(10)); } catch {}
    return { id, to: status };
  }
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

const { productInfo, resolveIdentity, resolveTenantId, WECHAT_MANUAL_PREFIX, syncTicket, syncAll } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { buildOntology } = await import('../../bridge/src/ontology.mjs');

test.after(() => {
  fs.rmSync(stubDir, { recursive: true, force: true });
});

test('productInfo: 有 execution.directory 作为主锚 objectRef', () => {
  const r = productInfo({ id: 't-1', execution: { directory: '  /root/src/work/t-1  ' } });
  assert.equal(r.dir, '/root/src/work/t-1');
  assert.equal(r.objectRef, '/root/src/work/t-1');
  assert.equal(r.pr, null);
});

test('productInfo: 无 directory（或纯空白）回落到 dsh-ticket:<id>', () => {
  assert.deepEqual(productInfo({ id: 'abc123', execution: {} }), { dir: '', pr: null, objectRef: 'dsh-ticket:abc123' });
  assert.deepEqual(productInfo({ id: 'abc124', execution: { directory: '   ' } }), { dir: '', pr: null, objectRef: 'dsh-ticket:abc124' });
  assert.equal(productInfo({ id: 'n1' }).objectRef, 'dsh-ticket:n1');
});

test('productInfo: follows 解析 github:<n> 线程（含多个 follows 混排与非 github 前缀忽略）', () => {
  const r = productInfo({
    id: 't-gh',
    execution: { directory: '/root/src/work/t-gh' },
    follows: [{ thread: 'feishu:om_1' }, { thread: 'github:2' }, { thread: 'github:3' }],
  });
  assert.equal(r.pr, 'github:2');
  assert.equal(r.dir, '/root/src/work/t-gh');
  assert.equal(r.objectRef, '/root/src/work/t-gh');
  // 仅 follows github、无 dir 时：pr 与回落 objectRef 并存
  const onlyFollow = productInfo({ id: 't-gh2', follows: [{ thread: 'github:2' }] });
  assert.equal(onlyFollow.pr, 'github:2');
  assert.equal(onlyFollow.objectRef, 'dsh-ticket:t-gh2');
});

function makeIdentityDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE identity (
    im_source TEXT NOT NULL,
    im_userid TEXT NOT NULL,
    org_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    retired_at TEXT
  )`);
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('feishu', 'ou_654d6a87a3ee6e7e6318e05790c5dba4', 'u1', 'd1', null);
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('feishu', 'ou_retired_test', 'u_retired', 'd1', '2026-01-01T00:00:00.000Z');
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('wecom', 'wecom_user_1', 'u_wecom', 'd1', null);
  return db;
}

test('resolveIdentity: feishu 命中 u1 返回 ok 与 org_id', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou_654d6a87a3ee6e7e6318e05790c5dba4' }, 'd1');
    assert.deepEqual(r, { ok: true, org_id: 'u1' });
  } finally { db.close(); }
});

test('resolveIdentity: retired_at 非空拒绝', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou_retired_test' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('resolveIdentity: domain_id 不符（跨域）拒绝', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou_654d6a87a3ee6e7e6318e05790c5dba4' }, 'd2');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(r.reason, 'identity 不在本域');
  } finally { db.close(); }
});

test('resolveIdentity: 个人微信 wechat 未映射拒绝（不混 wecom）', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'wechat', id: 'wecom_user_1' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    const r2 = resolveIdentity(db, { source: 'wechat', id: 'o9cq_unknown@im.wechat' }, 'd1');
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('resolveIdentity: actor 缺 id / 缺 source / null 均拒', () => {
  const db = makeIdentityDb();
  try {
    for (const bad of [undefined, null, {}, { source: 'feishu' }, { source: '', id: 'x' }, { source: 'feishu', id: '  ' }]) {
      const r = resolveIdentity(db, bad, 'd1');
      assert.equal(r.ok, false);
      assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
      assert.equal(r.reason, 'actor.source / actor.id 缺失');
    }
  } finally { db.close(); }
});

import { isGoodReport, feishuChatId } from '../src/ledger-bridge.mjs';

test('isGoodReport 只放行 ready/completed，拦截 failed 报错文本', () => {
  assert.equal(isGoodReport({ state: 'ready', summary: '完成结果' }), true);
  assert.equal(isGoodReport({ state: 'completed', summary: 'ok' }), true);
  assert.equal(isGoodReport({ state: 'failed', summary: 'Error: git clone failed' }), false);
  assert.equal(isGoodReport({ state: 'blocked', summary: '需要权限' }), false);
  assert.equal(isGoodReport(null), false);
});

test('feishuChatId 只返回 oc_ 开头的群号', () => {
  assert.equal(feishuChatId({ mandate: { basis: { scope: { chatId: 'oc_abc123' } } } }), 'oc_abc123');
  assert.equal(feishuChatId({ mandate: { basis: { scope: { chatId: 'ou_xxx' } } } }), null);
});

function addManual(db, imUserid, orgId, domainId = 'd1', retiredAt = null, imSource = 'manual') {
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run(imSource, imUserid, orgId, domainId, retiredAt);
}

test('① resolveIdentity: 微信 manual 映射命中返回 org_id 与 via=manual_wechat', () => {
  assert.equal(WECHAT_MANUAL_PREFIX, 'wechat:');
  const db = makeIdentityDb();
  try {
    addManual(db, 'wechat:wx123', 'u_wx');
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx123' }, 'd1');
    assert.deepEqual(r, { ok: true, org_id: 'u_wx', via: 'manual_wechat' });
  } finally { db.close(); }
});

test('② resolveIdentity: 未登记 manual 的微信号拒绝（绝不自动绑 u1）', () => {
  const db = makeIdentityDb();
  try {
    addManual(db, 'wechat:wx_other', 'u_other');
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx_unknown' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    assert.notEqual(r.org_id, 'u1');
  } finally { db.close(); }
});

test('②b resolveIdentity: agent-http 管理员预登记 manual 映射命中与严格负例（未登记/退役/跨域/误用微信前缀全拒）', () => {
  const db = makeIdentityDb();
  try {
    addManual(db, 'agent-http:other-agent', 'u_other');
    const unmapped = resolveIdentity(db, { source: 'agent-http', id: 'workbuddy-prod' }, 'd1');
    assert.equal(unmapped.ok, false);
    assert.equal(unmapped.code, 'IDENTITY_NOT_MAPPED');

    addManual(db, 'agent-http:workbuddy-prod', 'u1');
    const hit = resolveIdentity(db, { source: 'agent-http', id: 'workbuddy-prod' }, 'd1');
    assert.deepEqual(hit, { ok: true, org_id: 'u1', via: 'manual_agent_http' });
    assert.equal(resolveIdentity(db, { source: 'agent-http', id: 'workbuddy-prod' }, 'd2').ok, false);

    addManual(db, 'wechat:wx-as-agent', 'u_wx');
    assert.equal(resolveIdentity(db, { source: 'agent-http', id: 'wx-as-agent' }, 'd1').ok, false);

    addManual(db, 'agent-http:retired-agent', 'u1', 'd1', '2026-12-30T00:00:00Z');
    assert.equal(resolveIdentity(db, { source: 'agent-http', id: 'retired-agent' }, 'd1').ok, false);
  } finally { db.close(); }
});

test('③ resolveIdentity: manual 行 retired_at 非空拒绝', () => {
  const db = makeIdentityDb();
  try {
    addManual(db, 'wechat:wx_retired', 'u_wx_ret', 'd1', '2026-12-01T00:00:00.000Z');
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx_retired' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('④ resolveIdentity: manual 行跨 domain 拒绝', () => {
  const db = makeIdentityDb();
  try {
    addManual(db, 'wechat:wx_d2', 'u_wx_d2', 'd2', null);
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx_d2' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('⑤ resolveIdentity: wecom 映射行不混作个人微信 manual 回落', () => {
  const db = makeIdentityDb();
  try {
    // 企业微信来源自己的精确匹配仍可命中，但个人微信 actor 查不到 im_source='wecom' 或 'wecom:' 前缀行
    addManual(db, 'wecom:wx_same', 'u_wecom_manual', 'd1', null, 'wecom');
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx_same' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    assert.deepEqual(resolveIdentity(db, { source: 'wecom', id: 'wecom:wx_same' }, 'd1'), { ok: true, org_id: 'u_wecom_manual' });
  } finally { db.close(); }
});

test('⑥ resolveIdentity: 非 wechat 来源不走 wechat: 前缀 manual 回落', () => {
  const db = makeIdentityDb();
  try {
    addManual(db, 'wechat:ou_unmapped_fs', 'u_feishu_would_hit', 'd1', null);
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou_unmapped_fs' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('resolveIdentity: 精确匹配优先于 manual 回落（精确行存在但已退役时不回落）', () => {
  const db = makeIdentityDb();
  try {
    // 内存表无 CHECK 限制，构造一条 im_source='wechat' 的精确行验证优先级语义
    addManual(db, 'wx_exact', 'u_exact_wx', 'd1', '2026-12-02T00:00:00.000Z', 'wechat');
    addManual(db, 'wechat:wx_exact', 'u_manual_wx', 'd1', null);
    const r = resolveIdentity(db, { source: 'wechat', id: 'wx_exact' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
  } finally { db.close(); }
});

test('⑦ resolveTenantId: org / fixed 模式与固定租户回落规则', () => {
  // 未设置 mode 默认走 org：同 org 恒定、不同 org 互不相同
  assert.equal(resolveTenantId('u1', {}), 'u1');
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'org' }), 'u1');
  assert.notEqual(resolveTenantId('u1', { STATION_TENANT_MODE: 'org' }), resolveTenantId('u_org_b', { STATION_TENANT_MODE: 'org' }));
  assert.equal(resolveTenantId('u_org_b', { STATION_TENANT_MODE: 'org' }), 'u_org_b');
  // fixed 模式优先级：STATION_TENANT_ID > SOFAGENT_S1A_TENANT > 't-default'
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'fixed', STATION_TENANT_ID: 'tn_fixed', SOFAGENT_S1A_TENANT: 't-env' }), 'tn_fixed');
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'fixed', SOFAGENT_S1A_TENANT: 't-env' }), 't-env');
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'fixed' }), 't-default');
  // fixed 模式下不同 org 落同一固定 tenant_id
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'fixed' }), resolveTenantId('u_org_b', { STATION_TENANT_MODE: 'fixed' }));
  // 未知非空 mode 安全回落固定值；orgId 缺失时也不返回空串
  assert.equal(resolveTenantId('u1', { STATION_TENANT_MODE: 'bogus' }), 't-default');
  assert.equal(resolveTenantId('', { STATION_TENANT_MODE: 'org' }), 't-default');
});

// ── 离线 syncTicket / syncAll 行为回归（内存桩门控可开关，零网络、临时库测后删除） ──
const origGateCheck = ports.gate.check;
let gateAllow = true;
ports.gate.check = async () => ({ allow: gateAllow, code: gateAllow ? 'GATE_TEST_PASS' : 'GATE_TEST_DENY', reason: 'unit gate', retryable: false });
const syncTempDirs = [stubDir];
test.after(() => {
  ports.gate.check = origGateCheck;
  for (const d of syncTempDirs) fs.rmSync(d, { recursive: true, force: true });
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

async function makeSyncEnv(ont = testOntology) {
  const { backup } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-sync-test-'));
  syncTempDirs.push(dir);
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
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL), ('u2','d1','user','u2','manual',NULL), ('u3','d1','user','u3','feishu',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL), ('u3','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL), ('feishu','ou_u3','d1','u3',NULL), ('manual','wechat:wx_u1_ok','d1','u1',NULL);
  `);
  const consoleFile = path.join(dir, 'console.db');
  await backup(mem, consoleFile);
  mem.close();
  const main = new DatabaseSync(consoleFile);
  const run = (t, extraEnv = {}, extra = {}) => syncTicket(t, {
    mainDb: main, ontology: ont, s1aHome, skipCard: true,
    s1aEnv: { ...process.env, S1A_HOME: s1aHome, ...extraEnv },
    cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome },
    ...extra,
  });
  const s1aAll = (key) => {
    const d = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true });
    try { return d.prepare('SELECT id, tenant_id, owner, status, result FROM tasks WHERE idempotency_key = ?').all(key); } finally { d.close(); }
  };
  return { dir, main, s1aHome, consoleFile, run, s1aAll };
}

test('R1-B-1: fixed 门控拒留孤儿 → 游标丢失切 org 跨 tenant 反查复用原 task，不建双单', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = false;
    const t = { id: 'tk-cross-tenant', title: 'T', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/tk-cross-tenant' } };
    const r1 = await e.run(t, { STATION_TENANT_MODE: 'fixed', STATION_TENANT_ID: 't-default' });
    assert.equal(r1.stage, 'gate_blocked_first_hop');
    fs.rmSync(path.join(e.dir, 'state.json'), { force: true });
    gateAllow = true;
    const r2 = await e.run(t, { STATION_TENANT_MODE: 'org' });
    assert.equal(r2.task_id, r1.task_id);
    // 游标连 state.json 一起丢失且无 handoff 记录时，避让原孤儿 draft 取专属后缀，但跨轮恒定不漂移
    assert.ok(r2.object_ref.startsWith('/work/tk-cross-tenant'));
    const r3 = await e.run(t, { STATION_TENANT_MODE: 'org' });
    assert.equal(r3.object_ref, r2.object_ref);
    assert.equal(e.s1aAll('dsh:tk-cross-tenant').length, 1);
    const rows = e.s1aAll('dsh:tk-cross-tenant');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tenant_id, 't-default');
  } finally { e.main.close(); gateAllow = true; }
});

test('R1-B-2: u3 不在 submit.to_orgs 时不跨人 submit/建 approval/发卡；显式合法 reviewer 生效', async () => {
  const e = await makeSyncEnv();
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (...a) => { fetchCalls++; throw new Error('unit test must not fetch'); };
  try {
    const t = { id: 'tk-u3-review', title: 'u3 ticket', mandate: { actor: { source: 'feishu', id: 'ou_u3' } }, execution: { directory: '/work/tk-u3-review' }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report: { state: 'ready', summary: 'U3_PRIVATE_SUMMARY' } }] };
    // 不传 skipCard（强制走发卡判断分支），验证无 approval 故绝不发 fetch/卡
    const runNoSkip = (extraEnv = {}) => syncTicket(t, {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: false,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome, ...extraEnv },
      cfg: { statePath: path.join(e.dir, 'state.json'), domainId: 'd1' },
    });
    const r1 = await runNoSkip();
    const r2 = await runNoSkip();
    assert.equal(r1.stage, 'skipped_reviewer_not_in_ontology');
    assert.equal(r2.stage, 'skipped_reviewer_not_in_ontology');
    assert.equal(r1.main_state, 'assigned');
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 0);
    assert.equal(e.main.prepare("SELECT count(*) n FROM handoff_record WHERE to_kind = 'org'").get().n, 0);
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref = ?').get('/work/tk-u3-review').state, 'assigned');
    assert.equal(fetchCalls, 0);
    const saved = JSON.parse(e.s1aAll('dsh:tk-u3-review')[0].result);
    assert.equal(saved.summary, 'U3_PRIVATE_SUMMARY');
    assert.equal(saved.actor_source, 'feishu');
    assert.equal(saved.actor_id, 'ou_u3');

    // 不在 to_orgs 的 reviewer 也拒绝兜底
    assert.equal((await runNoSkip({ STATION_BRIDGE_REVIEWER: 'u3' })).stage, 'skipped_reviewer_not_in_ontology');
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 0);

    // 显式合法 reviewer（u1 在 to_orgs 内）→ 送审给 u1，approval 归属 u1，主仓进 pending_sign
    const rOk = await runNoSkip({ STATION_BRIDGE_REVIEWER: 'u1' });
    assert.equal(rOk.stage, 'submitted');
    assert.equal(rOk.main_state, 'pending_sign');
    const apRows = e.main.prepare('SELECT signer_org_id, outcome FROM approval WHERE target_id = ?').all(rOk.task_id);
    assert.equal(apRows.length, 1);
    assert.equal(apRows[0].signer_org_id, 'u1');
    assert.equal(apRows[0].outcome, null);
  } finally { globalThis.fetch = origFetch; e.main.close(); }
});

test('R1-B-4: 孤儿 draft 不被后票抢占、A 自身 objectRef 不漂移、首跳后 main_state 刷新', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = false;
    const tA = { id: 'tk-A-shared', title: 'A', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/shared/dir' } };
    const ra1 = await e.run(tA);
    assert.equal(ra1.stage, 'gate_blocked_first_hop');
    // A 自身重试仍用原 object_ref，不漂移；首跳成功后 main_state 立即反映 assigned
    gateAllow = true;
    const ra2 = await e.run(tA);
    assert.equal(ra2.object_ref, '/shared/dir');
    assert.equal(ra2.main_state, 'assigned');
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref = ?').get('/shared/dir').state, 'assigned');

    // 另一场景：A2 留下孤儿 draft（无 handoff），B2 同目录须避让到专属后缀且后续稳定
    gateAllow = false;
    const tA2 = { id: 'tk-A2-orphan', title: 'A2', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/shared/orphan' } };
    await e.run(tA2);
    gateAllow = true;
    const tB = { id: 'tk-B-newcomer', title: 'B', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/shared/orphan' }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report: { state: 'ready', summary: 'B_READY' } }] };
    const rb1 = await e.run(tB);
    const rb2 = await e.run(tB);
    assert.notEqual(rb1.object_ref, '/shared/orphan');
    assert.match(rb1.object_ref, /^\/shared\/orphan#tk-B-new/);
    assert.equal(rb2.object_ref, rb1.object_ref);
    assert.equal(rb1.stage, 'submitted');
    assert.equal(rb1.main_state, 'pending_sign');
    const refsB = e.main.prepare('SELECT DISTINCT object_ref FROM handoff_record WHERE task_id = ?').all(rb1.task_id).map((x) => x.object_ref);
    assert.deepEqual(refsB, [rb1.object_ref]);
  } finally { e.main.close(); gateAllow = true; }
});

test('R1-B-5: null / 坏 JSON / 缺 id 票不阻断 syncAll 后续好票落账', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    assert.deepEqual((await syncTicket(null)).stage, 'rejected_invalid_ticket');
    assert.equal((await syncTicket({ id: '  ' })).code, 'INVALID_TICKET');
    const dshFile = path.join(e.dir, 'dsh.sqlite');
    const dd = new DatabaseSync(dshFile);
    dd.exec('CREATE TABLE ticket (value TEXT)');
    dd.prepare('INSERT INTO ticket VALUES (?)').run('null');
    dd.prepare('INSERT INTO ticket VALUES (?)').run('{broken json');
    dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify({ title: 'no id' }));
    dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify({ id: 'tk-good-after-bad', title: '好票', mandate: { actor: { source: 'feishu', id: 'ou_u1' } } }));
    dd.close();
    const ontoFile = path.join(e.dir, 'ontology.json');
    fs.writeFileSync(ontoFile, JSON.stringify(rawTestOntology));
    const out = await syncAll({ dshDb: dshFile, consoleDb: e.consoleFile, s1aHome: e.s1aHome, domainId: 'd1', statePath: path.join(e.dir, 'all-state.json'), ontology: ontoFile });
    assert.equal(out.length, 4);
    assert.equal(out[3].stage, 'dispatched', JSON.stringify(out));
    assert.equal(out[0].stage, 'rejected_invalid_ticket');
    assert.equal(out[1].code, 'INVALID_TICKET_JSON');
    assert.equal(out[2].code, 'INVALID_TICKET');
    assert.equal(e.main.prepare('SELECT count(*) n FROM task_link WHERE dsh_session_id = ?').get('worker-tk-good-after-bad').n, 1);
  } finally { e.main.close(); }
});

test('R1-B-6 + R1-B-7: org_node 退役拒办（精确与 manual 回落同规）；setResult 记录来源与 object_ref', async () => {
  const e = await makeSyncEnv();
  try {
    e.main.prepare("UPDATE org_node SET retired_at = '2026-12-29T00:00:00Z' WHERE org_id = 'u1'").run();
    assert.equal(resolveIdentity(e.main, { source: 'feishu', id: 'ou_u1' }, 'd1').code, 'IDENTITY_NOT_MAPPED');
    const rOrgRet = resolveIdentity(e.main, { source: 'wechat', id: 'wx_u1_ok' }, 'd1');
    assert.equal(rOrgRet.ok, false);
    assert.equal(rOrgRet.reason, '所属组织已退役');
    const rRun = await e.run({ id: 'tk-retired-org', title: 'x', mandate: { actor: { source: 'feishu', id: 'ou_u1' } } });
    assert.equal(rRun.stage, 'rejected_identity');

    // 恢复 org_node 后微信 manual 入四账，setResult JSON 含 actor_source / actor_id / object_ref
    e.main.prepare("UPDATE org_node SET retired_at = NULL WHERE org_id = 'u1'").run();
    const t = { id: 'tk-wx-attr', title: 'wx source', ended: { by: 'executor', outcome: 'completed' }, mandate: { actor: { source: 'wechat', id: 'wx_u1_ok' } }, execution: { directory: '/work/tk-wx-attr' }, artifacts: [{ path: 'deliverables/report.md' }], assignments: [{ state: 'ended', report: { state: 'ready', summary: 'done' } }] };
    // 先首跳（未 ended 走 live 派单），再补报告收口走 submit
    await e.run({ ...t, ended: undefined, assignments: [] });
    const rEnd = await e.run(t);
    assert.equal(rEnd.stage, 'submitted');
    const row = e.s1aAll('dsh:tk-wx-attr')[0];
    assert.equal(row.tenant_id, 'u1');
    const res = JSON.parse(row.result);
    assert.equal(res.actor_source, 'wechat');
    assert.equal(res.actor_id, 'wx_u1_ok');
    assert.equal(res.object_ref, rEnd.object_ref);
  } finally { e.main.close(); }
});

test('复审回归（无 s1a.db 首跑）: s1aHome 目录存在但 s1a.db 文件尚未创建时首票正常建库派单（不报 unable to open）', async () => {
  const e = await makeSyncEnv();
  const s1aDbFile = path.join(e.s1aHome, 's1a.db');
  // 刻意删掉预建的空库，模拟全新首跑目录已在但 s1a.db 不存在；writer 桩的 createTask 会真实建库建表插行
  fs.rmSync(s1aDbFile, { force: true });
  assert.equal(fs.existsSync(s1aDbFile), false);
  assert.equal(fs.existsSync(e.s1aHome), true);
  try {
    gateAllow = true;
    const r = await e.run({ id: 'tk-fresh-no-db', title: 'fresh first run', mandate: { actor: { source: 'feishu', id: 'ou_u1' } } });
    assert.notEqual(r.stage, 'error');
    assert.equal(r.stage, 'dispatched');
    assert.equal(r.main_state, 'assigned');
    assert.ok(fs.existsSync(s1aDbFile));
    const rows = e.s1aAll('dsh:tk-fresh-no-db');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, r.task_id);
    assert.equal(rows[0].tenant_id, 'u1');
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP-21：OPC object_type 分配与硬门禁单测（临时目录 + 真实 spawnSync + mock fetch，零外网） ──
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveObjectType, shouldRunCodeGate, runHardGate, summaryWithGate,
  isOfficialRetryable, GATE_PROFILES, buildChildEnv, validateProfileCommand, callDshRetry,
  parseCliArgs, DEFAULTS,
} from '../src/ledger-bridge.mjs';
import http from 'node:http';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { rejectApproval } from '../../bridge/src/lib.mjs';

const opcOntoFile = fileURLToPath(new URL('../station/ontology-opc/export.json', import.meta.url));
const opcOntology = loadOntology(opcOntoFile);

function makeGitWorkDir(prefix, dirty = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  syncTempDirs.push(root);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  if (dirty) fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  return { root, dir };
}

test('OPC resolveObjectType：标题前缀与显式指定规则，默认 dev-task', () => {
  assert.equal(resolveObjectType({ title: '[发版] 六仓灰度 v1' }, {}), 'release-batch');
  assert.equal(resolveObjectType({ title: '[Release] v2.0' }, {}), 'release-batch');
  assert.equal(resolveObjectType({ title: '  [release] hotfix' }, {}), 'release-batch');
  assert.equal(resolveObjectType({ title: '[判据] 加固测试门禁' }, {}), 'rule-change');
  assert.equal(resolveObjectType({ title: '[规则] 退回码口径' }, {}), 'rule-change');
  assert.equal(resolveObjectType({ title: '修一个普通 bug' }, {}), 'dev-task');
  assert.equal(resolveObjectType({ title: '发版准备（前缀不在行首）' }, {}), 'dev-task');
  // R1-21-2：不采信 ticket.object_type / meta.object_type 自降类型；标题强制前缀优先于一切；受信 STATION_OBJECT_TYPE 须 ∈ 允许集合
  assert.equal(resolveObjectType({ title: '随便', object_type: 'tech-dev' }, {}), 'dev-task');
  assert.equal(resolveObjectType({ title: '[发版] 组合降级绕过', meta: { object_type: 'dev-task' }, object_type: 'dev-task' }, {}), 'release-batch');
  assert.equal(resolveObjectType({ title: '[判据] 规则变更', meta: { object_type: 'dev-task' } }, {}), 'rule-change');
  assert.equal(resolveObjectType({ title: '[发版] 覆盖' }, { STATION_OBJECT_TYPE: 'tech-dev' }), 'release-batch');
  assert.equal(resolveObjectType({ title: '普通任务' }, { STATION_OBJECT_TYPE: 'release-batch' }), 'release-batch');
  assert.equal(resolveObjectType({ title: '普通任务', meta: { object_type: 'rule-change' } }, { STATION_OBJECT_TYPE: 'NOT_A_TYPE' }), 'dev-task');
  assert.equal(resolveObjectType({}, {}), 'dev-task');
});

test('OPC export.json 经 loadOntology 加载：四对象四动作、submit 去向与现值一致、reject 可被 rejectApproval 解析', async () => {
  assert.deepEqual([...opcOntology.objects.keys()], ['tech-dev', 'dev-task', 'release-batch', 'rule-change']);
  assert.deepEqual([...opcOntology.actions.keys()], ['reroute', 'submit', 'reject', 'approve']);
  assert.deepEqual(opcOntology.actions.get('submit').to_orgs, ['u1', 'u2']);
  assert.equal(opcOntology.actions.get('submit').object_id, null);
  assert.deepEqual(opcOntology.reject_reasons.map((r) => r.code), [
    'TESTS_FAIL', 'REVIEW_FAIL', 'DOC_DRIFT', 'SCOPE_OUT', 'WIRING_UNREG', 'ONTO_CONFLICT', 'NEED_PROOF', 'SIGNER_REJECTED',
  ]);
  // 端到端验证 rejectApproval 匹配 reject（去向空、非 sign、from_states 覆盖 pending_sign 与 assigned）
  const e = await makeSyncEnv(opcOntology);
  try {
    gateAllow = true;
    const t = { id: 'tk-opc-onto-rej', title: '普通研发单', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/nonexistent/rej-dir' }, artifacts: [{ path: 'deliverables/report.md' }] };
    await e.run(t);
    const rSub = await e.run({ ...t, assignments: [{ state: 'ended', report: { state: 'ready', summary: '完成' } }] });
    assert.equal(rSub.stage, 'submitted');
    assert.equal(e.main.prepare('SELECT object_type FROM object_state WHERE object_ref=?').get(rSub.object_ref).object_type, 'dev-task');
    const ap = e.main.prepare('SELECT approval_id, version_before FROM approval WHERE target_id=? AND outcome IS NULL').get(rSub.task_id);
    const rr = await rejectApproval(e.main, opcOntology, { org_id: 'u1', domain_id: 'd1', task_id: rSub.task_id }, {
      approval_id: ap.approval_id, reason_code: 'TESTS_FAIL', expected_version: ap.version_before, summary: '测试失败退回',
    });
    assert.equal(rr.ok, true, JSON.stringify(rr));
    assert.equal(e.main.prepare('SELECT outcome, reason_code FROM approval WHERE approval_id=?').get(ap.approval_id).reason_code, 'TESTS_FAIL');
  } finally { e.main.close(); }
});

test('shouldRunCodeGate 与 runHardGate：真实 git 工作区、真实 spawnSync 命令与只读免检诚实标注', () => {
  const { root, dir } = makeGitWorkDir('hg-git-', true);
  // 脏改动触发代码门禁（临时目录通过 profiles.managedRoots 指定）
  const profiles = { ...GATE_PROFILES, managedRoots: [root], rules: [] };
  assert.equal(shouldRunCodeGate({ id: 'x', title: '改代码' }, dir, profiles), true);
  // 提交后无 upstream 差异但工作区无基线游标/票时间可证只读 → 保守判需跑门禁（P1 修复后不再凭干净误判只读）
  execFileSync('git', ['commit', '-qam', 'c2'], { cwd: dir });
  assert.equal(shouldRunCodeGate({ id: 'x', title: '改代码' }, dir, profiles), true);
  const cleanHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(shouldRunCodeGate({ id: 'x', title: '查看目录' }, dir, { ...profiles, baseHeadSha: cleanHead }), false);
  const ro = runHardGate('dev-task', { id: 'x', title: '查看目录' }, dir, { profiles, managedRoots: [root], baseHeadSha: cleanHead });
  assert.equal(ro.status, 'skipped_readonly');
  assert.equal(ro.checks.length, 0);
  assert.match(ro.reason, /基线 HEAD 未变且未检出源码文件改动/);
  assert.match(summaryWithGate(ro, '列目录完成'), /^【只读任务免代码门禁】｜ /);
  assert.doesNotMatch(summaryWithGate(ro, '列目录完成'), /测试通过/);
  // 无 baseHeadSha 且目录无 test 脚本 → fail-closed NEED_PROOF，绝不 skipped_readonly
  const noProof = runHardGate('dev-task', { id: 'x', title: '查看目录' }, dir, { profiles, managedRoots: [root] });
  assert.equal(noProof.status, 'fail');
  assert.equal(noProof.reason_code, 'NEED_PROOF');

  // 通过脚本：真实 node 脚本 rc=0
  fs.writeFileSync(path.join(dir, 'pass.mjs'), "process.stdout.write('ok\\n');\n");
  const passProfiles = { managedRoots: [root], rules: [{ name: 'pass-script', match: dir, commands: [['node', 'pass.mjs']] }] };
  fs.writeFileSync(path.join(dir, 'b.txt'), 'dirty\n');
  const gp = runHardGate('dev-task', { id: 'x', title: '改代码' }, dir, { profiles: passProfiles, managedRoots: [root] });
  assert.equal(gp.status, 'pass', JSON.stringify(gp));
  assert.equal(gp.checks[0].rc, 0);
  assert.match(summaryWithGate(gp, '完成'), /^【门禁: pass】.*rc=0.* ｜ 完成$/);

  // 失败脚本：rc=3，tail ≤500 字
  const longOut = 'X'.repeat(900) + '\nFAIL_MARK';
  fs.writeFileSync(path.join(dir, 'fail.mjs'), `process.stdout.write(${JSON.stringify(longOut)}); process.exit(3);\n`);
  const failProfiles = { managedRoots: [root], rules: [{ name: 'fail-script', match: dir, commands: [['node', 'fail.mjs']] }] };
  const gf = runHardGate('dev-task', { id: 'x', title: '改代码' }, dir, { profiles: failProfiles, managedRoots: [root] });
  assert.equal(gf.status, 'fail');
  assert.equal(gf.checks[0].rc, 3);
  assert.equal(gf.checks[0].ok, false);
  assert.ok([...gf.checks[0].tail].length <= 500);
  assert.match(gf.checks[0].tail, /FAIL_MARK$/);
});

test('runHardGate 安全策略：恶意 profile 命令与路径逃逸被拒、超时可杀；release-batch 与 rule-change fail-closed', () => {
  const { root, dir } = makeGitWorkDir('hg-sec-', false);
  // 恶意配置尝试 shell 拼接、node -e 内联执行、越界绝对参数 → 全部拦截且标记 fail，绝不执行成功
  for (const badCmd of [['sh', '-c', 'touch pwned'], ['node', '-e', 'process.exit(0)'], ['node', '/etc/passwd'], ['npm', 'test', '--prefix', '../outside']]) {
    const r = runHardGate('dev-task', { id: 'x', title: 'x' }, dir, {
      profiles: { managedRoots: [root], rules: [{ name: 'evil', match: dir, commands: [badCmd] }] }, managedRoots: [root],
    });
    assert.equal(r.status, 'fail', JSON.stringify(badCmd));
    assert.equal(r.checks[0].ok, false);
    assert.match(r.checks[0].tail, /命令安全策略拒绝/);
  }
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);

  // 超时保护：脚本长睡，profile timeoutMs=1000 → 被杀掉判 fail 而非假绿
  fs.writeFileSync(path.join(dir, 'sleep.mjs'), 'setTimeout(() => {}, 60000);\n');
  const t0 = Date.now();
  const tr = runHardGate('dev-task', { id: 'x' }, dir, {
    profiles: { timeoutMs: 1000, managedRoots: [root], rules: [{ name: 'sleep', match: dir, commands: [['node', 'sleep.mjs']] }] }, managedRoots: [root],
  });
  assert.equal(tr.status, 'fail');
  assert.ok(Date.now() - t0 < 15000, '超时检查应在合理时间内结束');

  // release-batch 无 test 脚本目录 → fail-closed，绝不 skipped/pass
  const rel = runHardGate('release-batch', { id: 'r', title: '[发版] x' }, dir, { managedRoots: [root] });
  assert.equal(rel.status, 'fail');
  assert.match(rel.reason, /release-batch/);
  assert.equal(runHardGate('release-batch', { title: '[发版] x' }, '', { managedRoots: [root] }).status, 'fail');

  // rule-change：指定真实本体正本目录跑官方 check-ontology → pass；缺目标 → fail
  const realOntoDir = fileURLToPath(new URL('../station/ontology-opc/.ontology', import.meta.url));
  const rcOk = runHardGate('rule-change', { title: '[判据] 校验' }, realOntoDir, { managedRoots: [realOntoDir] });
  assert.equal(rcOk.status, 'pass', JSON.stringify(rcOk));
  assert.equal(rcOk.checks[0].name, 'check-ontology');
  assert.equal(runHardGate('rule-change', { title: '[判据] 缺目录' }, path.join(root, 'empty-no-onto'), { managedRoots: [root] }).status, 'fail');

  // STATION_GATE_PROFILE_PATH 文件级恶意覆盖：非法 JSON fail-closed；JSON 内试图扩 managedRoots 到 / 与非法 timeout 不生效
  const evilJson = path.join(root, 'evil-profile.json');
  fs.writeFileSync(evilJson, '{broken json');
  assert.equal(runHardGate('dev-task', { title: 'x' }, dir, { envLike: { STATION_GATE_PROFILE_PATH: evilJson } }).status, 'fail');
  fs.writeFileSync(evilJson, JSON.stringify({ timeoutMs: 0, managedRoots: ['/'], rules: [{ name: 'esc', match: dir, commands: [['node', '../../outside.mjs']] }] }));
  const er = runHardGate('dev-task', { id: 'x', title: '改代码' }, dir, { envLike: { STATION_GATE_PROFILE_PATH: evilJson, STATION_MANAGED_ROOTS: root } });
  assert.equal(er.status, 'fail', 'JSON 配置的 managedRoots 不得扩权，命令逃逸仍被策略拒');
  assert.match(er.checks[0]?.tail || '', /安全策略拒绝/);
});

test('isOfficialRetryable 镜像上游 canRetry：已 ended completed 票不可重派', () => {
  assert.equal(isOfficialRetryable({ ended: { by: 'executor', outcome: 'completed' }, assignments: [{ report: { state: 'ready' } }] }), false);
  assert.equal(isOfficialRetryable({ assignments: [{ report: { state: 'ready' } }] }), false);
  assert.equal(isOfficialRetryable({ delivery: { error: 'input failed' }, assignments: [{ report: { state: 'ready' } }] }), true);
  assert.equal(isOfficialRetryable({ assignments: [{ report: { state: 'failed', at: '2026-12-30T01:00:00Z' } }] }), true);
});

test('syncTicket 硬门禁与 K-14 分流：旧只读查询票改走 chat_reply 收口不送审（二轮 chat_reply_held）、代码票 pass 证据入 summary 与 result', async () => {
  // 1) K-14 新裁定：旧只读无目录查询票不再 skipped_readonly 送审，按对话票 chat_reply 收口（不建 approval、s1a cancelled、二轮防重）
  const e1 = await makeSyncEnv(opcOntology);
  try {
    gateAllow = true;
    const t = { id: 'tk-gate-ro', title: '列目录总结', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '只读结论' } }] };
    await e1.run({ ...t, assignments: [] });
    const r1 = await e1.run(t);
    assert.equal(r1.stage, 'chat_reply');
    assert.equal(r1.main_state, 'assigned');
    assert.equal(r1.gate, undefined, '对话票短路不跑硬门禁、不带 gate 字段');
    assert.equal(e1.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=?').get(r1.task_id).n, 0, '对话票不建 approval');
    assert.equal(e1.main.prepare("SELECT count(*) AS n FROM handoff_record WHERE task_id=? AND to_kind='org'").get(r1.task_id).n, 0, '对话票无 submit 交接');
    const row1 = e1.s1aAll('dsh:tk-gate-ro')[0];
    assert.equal(row1.status, 'cancelled', '对话票 s1a task 落 cancelled');
    const trans1 = fs.readFileSync(path.join(e1.s1aHome, 'transition-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.id === row1.id);
    assert.deepEqual(trans1.at(-1).reason, 'chat_reply');
    assert.equal(trans1.at(-1).status, 'cancelled');
    const r2 = await e1.run(t);
    assert.equal(r2.stage, 'chat_reply_held');
    assert.equal(r2.deduped, true);
    assert.equal(e1.s1aAll('dsh:tk-gate-ro')[0].status, 'cancelled');
  } finally { e1.main.close(); }

  // 2) 真实 runHardGate pass → submit summary 带【门禁: pass】，object_type 为 dev-task
  const { root, dir } = makeGitWorkDir('hg-sync-pass-', false);
  fs.writeFileSync(path.join(dir, 'ok.mjs'), "console.log('pass');\n");
  fs.writeFileSync(path.join(dir, 'change.txt'), 'diff\n'); // dirty 触发 dev-task 代码门禁
  const e2 = await makeSyncEnv(opcOntology);
  try {
    gateAllow = true;
    const profFile = path.join(root, 'profiles.json');
    fs.writeFileSync(profFile, JSON.stringify({ rules: [{ name: 'unit-ok', match: dir, commands: [['node', 'ok.mjs']] }] }));
    const t = { id: 'tk-gate-pass', title: '实现新特性', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '代码已完成' } }] };
    await e2.run({ ...t, assignments: [] });
    const r = await e2.run(t, { STATION_GATE_PROFILE_PATH: profFile }, { gateOpts: { managedRoots: [root] } });
    assert.equal(r.stage, 'submitted');
    assert.equal(e2.main.prepare('SELECT object_type FROM object_state WHERE object_ref=?').get(r.object_ref).object_type, 'dev-task');
    assert.match(e2.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org'").get(r.task_id).summary, /^【门禁: pass】unit-ok#1 rc=0.* ｜ 代码已完成$/);
    assert.equal(JSON.parse(e2.s1aAll('dsh:tk-gate-pass')[0].result).gate.status, 'pass');
  } finally { e2.main.close(); }
});

test('syncTicket 硬门禁 fail：同一失败报告连续 5 次 syncTicket 只重派 1 次、reworkCount=1；超限转 blocked 不再 retry', async () => {
  const { root, dir } = makeGitWorkDir('hg-sync-fail-', false);
  fs.writeFileSync(path.join(dir, 'bad.mjs'), "console.error('boom'); process.exit(9);\n");
  fs.writeFileSync(path.join(dir, 'work.txt'), 'change\n');
  const profFile = path.join(root, 'fail-profiles.json');
  fs.writeFileSync(profFile, JSON.stringify({ rules: [{ name: 'unit-bad', match: dir, commands: [['node', 'bad.mjs']] }] }));

  const e = await makeSyncEnv(opcOntology);
  const stateFile = path.join(e.dir, 'rework-state.json');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('global fetch 禁止在单测中被调用'); };
  let retryCalls = 0;
  const mockFetch = async (url, init) => {
    retryCalls++;
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-orchestrator-request'], '1');
    assert.match(String(url), /\/orchestrator\/api\/tickets\/tk-gate-rework\/retry$/);
    return { ok: true, status: 200, json: async () => ({ retried: true }) };
  };
  try {
    gateAllow = true;
    const baseTicket = {
      id: 'tk-gate-rework', title: '修 bug 但测试挂', delivery: { error: 'mock-delivery-stall' }, // 使官方 canRetry 开放（!ended && delivery）
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir },
      assignments: [{ state: 'ended', endedAt: '2026-12-30T01:00:00Z', report: { state: 'ready', at: '2026-12-30T01:00:00Z', summary: '自称全过' } }],
    };
    await e.run({ ...baseTicket, assignments: [] }); // 首次 live 派单（rec.mode='live'）
    const opts = { runHardGate, gateOpts: { managedRoots: [root] }, fetch: mockFetch, dshRetryBase: 'http://127.0.0.1:13082', skipCard: false, cfg: { statePath: stateFile, domainId: 'd1', s1aHome: e.s1aHome } };
    for (let i = 0; i < 5; i++) {
      const r = await e.run(baseTicket, { STATION_GATE_PROFILE_PATH: profFile }, opts);
      assert.equal(r.stage, 'gate_failed_rework', JSON.stringify(r));
      assert.equal(r.reworkCount, 1);
      assert.equal(r.gate.status, 'fail');
      assert.equal(r.gate.checks[0].rc, 9);
    }
    assert.equal(retryCalls, 1, '同一失败报告 5 次同步只触发 1 次官方重派');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.equal(e.main.prepare("SELECT count(*) AS n FROM handoff_record WHERE to_kind='org'").get().n, 0);

    // 新报告指纹第 2 次失败 → 第 2 次重派（reworkCount=2）；且删游标文件重启后不重置计数
    fs.rmSync(stateFile, { force: true });
    const t2 = { ...baseTicket, assignments: [{ ...baseTicket.assignments[0], endedAt: '2026-12-30T02:00:00Z', report: { ...baseTicket.assignments[0].report, at: '2026-12-30T02:00:00Z', summary: '第2次自称全过' } }] };
    const r2 = await e.run(t2, { STATION_GATE_PROFILE_PATH: profFile }, opts);
    assert.equal(r2.stage, 'gate_failed_rework');
    assert.equal(r2.reworkCount, 2);
    assert.equal(retryCalls, 2);

    // 第 3 次失败（reworkCount=3 > 2）→ 不再 retry，s1a 转 blocked、rework_exhausted=true
    const t3 = { ...baseTicket, assignments: [{ ...baseTicket.assignments[0], endedAt: '2026-12-30T03:00:00Z', report: { ...baseTicket.assignments[0].report, at: '2026-12-30T03:00:00Z', summary: '第3次自称全过' } }] };
    const r3 = await e.run(t3, { STATION_GATE_PROFILE_PATH: profFile }, opts);
    assert.equal(r3.stage, 'gate_failed_blocked', JSON.stringify(r3));
    assert.equal(r3.reworkCount, 3);
    assert.equal(retryCalls, 2, '超过 2 次重派上限后绝不继续调 retry');
    assert.equal(e.s1aAll('dsh:tk-gate-rework')[0].status, 'blocked');
    const saved3 = JSON.parse(e.s1aAll('dsh:tk-gate-rework')[0].result);
    assert.equal(saved3.rework_exhausted, true);
    assert.equal(saved3.reason_code, 'TESTS_FAIL');
    assert.equal(saved3.rework_block_reason, 'rework_limit_exceeded');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);

    // 同一第 3 次报告再同步 5 次：已落 blocked 终态 → 早退 gate_blocked_held（不重跑门禁、不重复输出 gate_failed_blocked），retryCalls 不变
    for (let i = 0; i < 5; i++) {
      const rh = await e.run(t3, { STATION_GATE_PROFILE_PATH: profFile }, opts);
      assert.equal(rh.stage, 'gate_blocked_held', JSON.stringify(rh));
      assert.equal(rh.deduped, true);
    }
    assert.equal(retryCalls, 2);
    assert.equal(e.s1aAll('dsh:tk-gate-rework')[0].status, 'blocked');
  } finally { globalThis.fetch = origFetch; e.main.close(); gateAllow = true; }
});

test('syncTicket 硬门禁 fail 单值修正：已 completed ended 票不调官方 retry、转 blocked 不送审；官方 retry HTTP 失败不假报重派；STATION_HARD_GATE=off 回退', async () => {
  const e = await makeSyncEnv(opcOntology);
  try {
    gateAllow = true;
    let retryCalls = 0;
    const mockFetch = async () => { retryCalls++; return { ok: true, status: 200, json: async () => ({ retried: true }) }; };
    // 1) 先 live 派单，再 ended completed ready 报告但目录非 git 且标题为 [发版] → release-batch 强制门禁 fail（缺测试配置）
    const t0 = { id: 'tk-rel-ended', title: '[发版] 无测试配置目录', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: path.join(e.dir, 'rel-plain') } };
    fs.mkdirSync(t0.execution.directory, { recursive: true });
    await e.run({ ...t0, assignments: [] });
    const tEnded = { ...t0, ended: { by: 'executor', outcome: 'completed', at: '2026-12-30T04:00:00Z' }, assignments: [{ state: 'ended', endedAt: '2026-12-30T04:00:00Z', report: { state: 'ready', summary: '报告写测试全过' } }] };
    const opts = { fetch: mockFetch, gateOpts: { managedRoots: [e.dir] } };
    const r = await e.run(tEnded, {}, opts);
    assert.equal(r.stage, 'gate_failed_blocked');
    assert.equal(retryCalls, 0, '已 completed 票官方 retryTicket 无效，绝不调用');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref=?').get(r.object_ref).state, 'assigned');
    const saved = JSON.parse(e.s1aAll('dsh:tk-rel-ended')[0].result);
    assert.equal(saved.gate.status, 'fail');
    assert.equal(saved.rework_exhausted, true);
    assert.equal(saved.rework_block_reason, 'official_retry_unsupported');
    assert.equal(e.s1aAll('dsh:tk-rel-ended')[0].status, 'blocked');

    // 2) 可重派票但官方 HTTP 返回 400 notRetryable → 不假报 gate_failed_rework，转 blocked
    const t2 = { id: 'tk-retry-http-fail', title: '[发版] 票2', delivery: { error: 'stall' }, mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: t0.execution.directory }, assignments: [{ state: 'ended', endedAt: '2026-12-30T05:00:00Z', report: { state: 'ready', summary: 'ready' } }] };
    const failFetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'not retryable', code: 'notRetryable' }) });
    await e.run({ ...t2, assignments: [] });
    const r2 = await e.run(t2, {}, { ...opts, fetch: failFetch });
    assert.equal(r2.stage, 'gate_failed_blocked');
    assert.equal(r2.retry.ok, false);
    assert.equal(r2.retry.code, 'notRetryable');
    assert.equal(JSON.parse(e.s1aAll('dsh:tk-retry-http-fail')[0].result).retry.ok, false);
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=?').get(r2.task_id).n, 0);

    // 3) STATION_HARD_GATE=off：同一失败门禁不再拦截，退回旧 ready 送审行为
    const t3 = { id: 'tk-gate-off', title: '[发版] 紧急回退票', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: t0.execution.directory }, assignments: [{ state: 'ended', endedAt: '2026-12-30T06:00:00Z', report: { state: 'ready', summary: 'off 模式原摘要' } }] };
    await e.run({ ...t3, assignments: [] });
    const r3 = await e.run(t3, { STATION_HARD_GATE: 'off' }, opts);
    assert.equal(r3.stage, 'submitted');
    assert.equal(r3.main_state, 'pending_sign');
    assert.equal(e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org'").get(r3.task_id).summary, 'off 模式原摘要');
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP-21 R2：P1 commit 绕过只读门禁 / 游标丢失、P3 可复现导出防漂移、P4 退回收窄实证 ──
import { spawnSync } from 'node:child_process';

function commitAllGit(cwd, msg) {
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', ['commit', '-qm', msg], { cwd });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
}

function makeFailingGitRepo(prefix, testScript = 'exit 7') {
  const { root, dir } = makeGitWorkDir(prefix, false);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p1-fixture', version: '1.0.0', private: true, scripts: { test: testScript } }));
  commitAllGit(dir, 'add package test');
  // 无 remote / upstream，保证判据只依赖 HEAD 与工作区
  assert.equal(spawnSync('git', ['rev-parse', '--abbrev-ref', '@{u}'], { cwd: dir }).status !== 0, true);
  return { root, dir };
}

test('P1 硬门禁防绕过 1：无 upstream 仓 worker commit 后 test exit 7 判 fail，syncTicket 不送审、0 approval（含桥首同步前已 commit）', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('P1 测试禁止真实外呼'); };
  try {
    // 时序 A：桥先同步记录基线 HEAD，worker 再 commit 失败代码并送 ready 报告
    const rA = makeFailingGitRepo('p1-seq-');
    fs.writeFileSync(path.join(rA.dir, 'feature.mjs'), 'export const x = 1;\n');
    const baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: rA.dir, encoding: 'utf8' }).trim();
    const eA = await makeSyncEnv(opcOntology);
    try {
      const t0 = { id: 'tk-p1-seq-a', title: '提交失败代码', createdAt: new Date().toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: rA.dir } };
      await eA.run(t0, {}, { gateOpts: { managedRoots: [rA.root] } });
      const stFile = path.join(eA.dir, 'state.json');
      assert.equal(JSON.parse(fs.readFileSync(stFile, 'utf8')).tickets['tk-p1-seq-a'].baseHeadSha, baseHead, '游标须持久化 baseHeadSha');
      fs.writeFileSync(path.join(rA.dir, 'feature.mjs'), 'export const x = 2; // broken\n');
      const newHead = commitAllGit(rA.dir, 'worker commit before gate');
      assert.notEqual(newHead, baseHead);
      const gDirect = runHardGate('dev-task', { ...t0, title: '提交失败代码' }, rA.dir, { managedRoots: [rA.root] });
      assert.equal(gDirect.status, 'fail');
      assert.equal(gDirect.checks.find((c) => c.name === 'npm-test')?.rc, 7, JSON.stringify(gDirect.checks));
      const t1 = { ...t0, assignments: [{ state: 'ended', endedAt: new Date().toISOString(), report: { state: 'ready', at: new Date().toISOString(), summary: '报告自称已完成' } }] };
      const r1 = await eA.run(t1, {}, { gateOpts: { managedRoots: [rA.root] } });
      assert.notEqual(r1.stage, 'submitted', JSON.stringify(r1));
      assert.equal(r1.gate?.status, 'fail');
      assert.equal(eA.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
      assert.equal(eA.main.prepare("SELECT count(*) AS n FROM handoff_record WHERE to_kind='org'").get().n, 0);
      assert.equal(eA.main.prepare('SELECT state FROM object_state WHERE object_ref=?').get(r1.object_ref).state, 'assigned');
    } finally { eA.main.close(); }

    // 时序 B：worker 在桥首次同步前已 commit（游标刚建、无历史 baseHeadSha）
    const rB = makeFailingGitRepo('p1-early-');
    fs.writeFileSync(path.join(rB.dir, 'code.txt'), 'worker pre-sync commit\n');
    commitAllGit(rB.dir, 'worker commit before first bridge sync');
    const eB = await makeSyncEnv(opcOntology);
    try {
      const tB = { id: 'tk-p1-pre-commit', title: '首同步前已提交', createdAt: new Date(Date.now() - 60000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: rB.dir }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '提前 commit 完成' } }] };
      const rb = await eB.run(tB, {}, { gateOpts: { managedRoots: [rB.root] } });
      assert.notEqual(rb.stage, 'submitted', JSON.stringify(rb));
      assert.equal(rb.gate?.status, 'fail');
      assert.equal(eB.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    } finally { eB.main.close(); }
  } finally { globalThis.fetch = origFetch; gateAllow = true; }
});

test('P1 硬门禁防绕过 2：删除 state.json 游标后重跑已 commit 失败代码票，不得 skipped_readonly 误放行', async () => {
  gateAllow = true;
  const { root, dir } = makeFailingGitRepo('p1-cursor-');
  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-p1-cursor-loss', title: '游标丢失测试', createdAt: new Date().toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run(t0, {}, { gateOpts: { managedRoots: [root] } });
    fs.writeFileSync(path.join(dir, 'bad2.mjs'), 'bad();\n');
    commitAllGit(dir, 'worker second commit');
    fs.rmSync(path.join(e.dir, 'state.json'), { force: true });
    assert.equal(fs.existsSync(path.join(e.dir, 'state.json')), false);
    const t1 = { ...t0, assignments: [{ state: 'ended', report: { state: 'ready', summary: '游标丢失后送审' } }] };
    const r = await e.run(t1, {}, { gateOpts: { managedRoots: [root] } });
    assert.notEqual(r.gate?.status, 'skipped_readonly', JSON.stringify(r));
    assert.notEqual(r.stage, 'submitted');
    assert.equal(r.gate?.status, 'fail');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.equal(e.main.prepare("SELECT count(*) AS n FROM handoff_record WHERE to_kind='org'").get().n, 0);
  } finally { e.main.close(); gateAllow = true; }
});

test('P1 硬门禁防绕过 3（K-14 口径）：syncTicket 真只读干净 git 票按对话票 chat_reply 收口；commit 后 test exit 0 显示真实 pass 送审', async () => {
  gateAllow = true;
  const { root, dir } = makeFailingGitRepo('p1-ok-', 'exit 0');
  // 基线 commit 回拨到票 createdAt（now-60s）之前至少 5 分钟，满足 C 类基线时间锚
  const baseDate = new Date(Date.now() - 10 * 60000).toISOString();
  execFileSync('git', ['commit', '--amend', '--no-edit', `--date=${baseDate}`], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: baseDate } });
  const head0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const ro = runHardGate('dev-task', { id: 'ro', title: '只读分析' }, dir, { managedRoots: [root], rec: { baseHeadSha: head0 } });
  assert.equal(ro.status, 'skipped_readonly');
  assert.match(ro.reason, /基线 HEAD 未变/);

  const e = await makeSyncEnv(opcOntology);
  try {
    // 1) 游标 baseHeadSha 与 HEAD 未变的真只读 git 票：K-14 下按对话票 chat_reply 收口，不再 skipped_readonly 送审
    const tRo = { id: 'tk-p1-readonly-live', title: '只读分析仓库', createdAt: new Date(Date.now() - 60000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run(tRo, {}, { gateOpts: { managedRoots: [root] } });
    const rRo = await e.run({ ...tRo, assignments: [{ state: 'ended', report: { state: 'ready', summary: '只读结论摘要' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    assert.equal(rRo.stage, 'chat_reply');
    assert.equal(rRo.main_state, 'assigned');
    assert.equal(rRo.gate, undefined, 'chat_reply 不跑硬门禁');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=?').get(rRo.task_id).n, 0);
    assert.equal(e.s1aAll('dsh:tk-p1-readonly-live')[0].status, 'cancelled');

    // 2) worker commit 新代码且 test 脚本 rc=0：门禁真跑 npm test 得 pass 并带真实命令读数送审
    const { root: root2, dir: dir2 } = makeFailingGitRepo('p1-pass-', 'exit 0');
    fs.writeFileSync(path.join(dir2, 'impl.mjs'), 'console.log("impl");\n');
    commitAllGit(dir2, 'feature impl');
    const tOk = { id: 'tk-p1-commit-pass', title: '提交通过测试的代码', createdAt: new Date(Date.now() - 60000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir2 }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '代码完成' } }] };
    const rOk = await e.run(tOk, {}, { gateOpts: { managedRoots: [root2] } });
    assert.equal(rOk.stage, 'submitted', JSON.stringify(rOk));
    assert.equal(rOk.gate.status, 'pass');
    const npmCheck = rOk.gate.checks.find((c) => c.name === 'npm-test');
    assert.ok(npmCheck && npmCheck.rc === 0 && npmCheck.ok === true);
    assert.match(e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org'").get(rOk.task_id).summary, /^【门禁: pass】npm-test rc=0/);
  } finally { e.main.close(); gateAllow = true; }
});

test('P3 export.json 可复现生成与防漂移：--out 与仓内逐字节一致、两次运行一致、篡改后 --check 退出码 1 且不写盘', () => {
  const dir = fileURLToPath(new URL('../station/ontology-opc/', import.meta.url));
  const script = path.join(dir, 'build-runtime.mjs');
  const repoExport = path.join(dir, 'export.json');
  const repoCanonical = path.join(dir, 'canonical-export.json');
  const origExportText = fs.readFileSync(repoExport, 'utf8');
  const origCanonicalText = fs.readFileSync(repoCanonical, 'utf8');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opc-drift-test-'));
  syncTempDirs.push(tmp);
  try {
    const out1 = path.join(tmp, 'run1-export.json');
    const can1 = path.join(tmp, 'run1-canonical.json');
    const out2 = path.join(tmp, 'run2-export.json');
    execFileSync(process.execPath, [script, '--out', out1, '--canonical-out', can1], { stdio: 'pipe' });
    execFileSync(process.execPath, [script, '--out', out2], { stdio: 'pipe' });
    assert.equal(fs.readFileSync(out1, 'utf8'), origExportText, '生成 export.json 必须与仓内逐字节一致');
    assert.equal(fs.readFileSync(can1, 'utf8'), origCanonicalText, '生成 canonical-export.json 必须与仓内逐字节一致');
    assert.equal(fs.readFileSync(out2, 'utf8'), fs.readFileSync(out1, 'utf8'), '两次独立运行输出须逐字节相同');
    assert.ok(!fs.existsSync(path.join(tmp, 'state')), '临时目录内不留脚本外部 state 目录');

    // --check 干净副本退出 0；篡改副本退出码 1 且文件不被覆写、仓内文件不动
    execFileSync(process.execPath, [script, '--check', '--out', out1], { stdio: 'pipe' });
    const tampered = path.join(tmp, 'tampered.json');
    const obj = JSON.parse(origExportText);
    obj.actions.find((a) => a.action_id === 'reject').from_states = ['assigned', 'pending_sign'];
    const tamperedText = JSON.stringify(obj, null, 2) + '\n';
    fs.writeFileSync(tampered, tamperedText);
    const chk = spawnSync(process.execPath, [script, '--check', '--out', tampered], { encoding: 'utf8' });
    assert.equal(chk.status, 1, `篡改后 --check 应退出 1，实得 ${chk.status}: ${chk.stderr}`);
    assert.equal(fs.readFileSync(tampered, 'utf8'), tamperedText, '--check 模式绝不写盘');
    assert.equal(fs.readFileSync(repoExport, 'utf8'), origExportText, '测试全程不碰仓内 export.json');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    const idx = syncTempDirs.indexOf(tmp);
    if (idx >= 0) syncTempDirs.splice(idx, 1);
  }
});

test('P4 reject 收窄 pending_sign：rejectApproval 命中 reject 退回 assigned（回执 rule_digest 证明）及 assigned 边界说明', async () => {
  assert.deepEqual(opcOntology.actions.get('reject').from_states, ['pending_sign']);
  assert.equal(opcOntology.actions.get('submit').from_states.includes('pending_sign'), false);
  assert.equal(opcOntology.actions.get('reroute').from_states.includes('pending_sign'), false);

  gateAllow = true;
  const e = await makeSyncEnv(opcOntology);
  try {
    const t = { id: 'tk-p4-reject-pending', title: 'P4 退回验证', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/nonexistent/p4-dir' }, artifacts: [{ path: 'deliverables/report.md' }] };
    await e.run(t);
    const rSub = await e.run({ ...t, assignments: [{ state: 'ended', report: { state: 'ready', summary: '待签提交' } }] });
    assert.equal(rSub.stage, 'submitted');
    const ap = e.main.prepare('SELECT approval_id, version_before FROM approval WHERE target_id=? AND outcome IS NULL').get(rSub.task_id);
    const rr = await rejectApproval(e.main, opcOntology, { org_id: 'u1', domain_id: 'd1', task_id: rSub.task_id }, {
      approval_id: ap.approval_id, reason_code: 'TESTS_FAIL', expected_version: ap.version_before, summary: 'P4 退回测试',
    });
    assert.equal(rr.ok, true, JSON.stringify(rr));
    const lastH = e.main.prepare('SELECT * FROM handoff_record WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(rSub.task_id);
    assert.equal(lastH.receipt_id, rr.receipt_id);
    assert.equal(lastH.verdict, 'reject');
    assert.equal(lastH.reason_code, 'TESTS_FAIL');
    assert.equal(lastH.state_before, 'pending_sign');
    assert.equal(lastH.state_after, 'assigned');
    assert.equal(lastH.rule_digest, opcOntology.digestOf('reject'), '命中 reject 动作而非 submit');
    assert.notEqual(lastH.rule_digest, opcOntology.digestOf('submit'));
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref=?').get(rSub.object_ref).state, 'assigned');

    // assigned 下上游表现：已退回的原 approval 已决，重复 rejectApproval 拒办且状态不再漂移；桥不在非 pending_sign 调 rejectApproval
    const again = await rejectApproval(e.main, opcOntology, { org_id: 'u1', domain_id: 'd1', task_id: rSub.task_id }, {
      approval_id: ap.approval_id, reason_code: 'TESTS_FAIL', expected_version: lastH.version_after, summary: '重复退回',
    });
    assert.equal(again.ok, false);
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref=?').get(rSub.object_ref).state, 'assigned');
    console.log('[P4 回执证明]', JSON.stringify({ ok: rr.ok, action: 'reject', rule_digest: lastH.rule_digest, verdict: lastH.verdict, state_before: lastH.state_before, state_after: lastH.state_after, assigned_repeat_code: again.error?.code }));
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP-21 R3：定点修复 dev-task 默认硬门禁误杀真实只读票（历史领先 origin/main / deliverables / 游标丢失时间佐证） ──

function gitCommitAt(cwd, msg, isoDate) {
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', ['commit', '-qm', msg], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
  });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
}

test('N1 回归 1（K-14 新口径）：分支领先 origin/main 一个历史 commit 且无 package.json，baseHeadSha===HEAD 无改动按对话票 chat_reply 收口不送审', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('禁止真实外呼'); };
  const { root, dir } = makeGitWorkDir('n1-ahead-', false);
  const c0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', c0], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/history.mjs'), 'export const h = 1;\n');
  const c1 = gitCommitAt(dir, 'historical commit ahead of origin/main', new Date(Date.now() - 3600_000).toISOString());
  assert.notEqual(c1, c0);
  assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);

  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-n1-ahead-ro', title: '查看代码并回复摘要', createdAt: new Date().toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run(t0, {}, { gateOpts: { managedRoots: [root] } }); // 首次同步固化 baseHeadSha
    const saved = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets['tk-n1-ahead-ro'];
    assert.equal(saved.baseHeadSha, c1);
    const r = await e.run({ ...t0, assignments: [{ state: 'ended', endedAt: new Date().toISOString(), report: { state: 'ready', summary: '只读结果摘要' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    assert.equal(r.stage, 'chat_reply', JSON.stringify(r));
    assert.equal(r.main_state, 'assigned');
    assert.equal(r.gate, undefined, 'K-14 对话票短路不跑硬门禁');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=? AND outcome IS NULL').get(r.task_id).n, 0);
    assert.equal(e.s1aAll('dsh:tk-n1-ahead-ro')[0].status, 'cancelled');
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('N1 回归 2：存在 untracked deliverables/ 目录与 notes.md（无代码文件）且无 test 脚本，baseHeadSha===HEAD 免门禁送审', async () => {
  gateAllow = true;
  const { root, dir } = makeGitWorkDir('n1-deliv-', false);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(dir, 'deliverables'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deliverables/result.md'), '# report\n');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'plain notes\n');
  // RP-23 §1.2 新口径：纯文档改动也执行 L0 静态门禁（pass + docs_static_l0），不再写 skipped_readonly
  const direct = runHardGate('dev-task', { id: 'd1', title: '只读分析', createdAt: new Date().toISOString() }, dir, { managedRoots: [root], baseHeadSha: head });
  assert.equal(direct.status, 'pass', JSON.stringify(direct));
  assert.equal(direct.scope, 'docs_static_l0');

  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-n1-deliv', title: '整理目录产出报告', createdAt: new Date().toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run(t0, {}, { gateOpts: { managedRoots: [root] } }); // 记录 baseHeadSha 后 worker 才写 deliverables
    fs.writeFileSync(path.join(dir, 'deliverables/after-sync.md'), 'new deliverable after baseline\n');
    const r = await e.run({ ...t0, assignments: [{ state: 'ended', endedAt: new Date().toISOString(), report: { state: 'ready', summary: '报告已产出' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    assert.equal(r.gate?.status, 'pass', JSON.stringify(r));
    assert.equal(r.gate?.scope, 'docs_static_l0');
    assert.equal(r.stage, 'submitted', JSON.stringify(r));
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=? AND outcome IS NULL').get(r.task_id).n, 1);
  } finally { e.main.close(); gateAllow = true; }
});

test('P1 防退化回归 A：baseHeadSha=C0，worker commit C1 改 src/a.mjs 且 test exit 7，目录含 deliverables 仍 fail 不送审 0 approval', async () => {
  gateAllow = true;
  const { root, dir } = makeFailingGitRepo('p1-reg-a-', 'exit 7');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 1;\n');
  const c0 = commitAllGit(dir, 'C0 baseline src/a.mjs');
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(c0, headBefore);

  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-p1-reg-a', title: '改 src/a.mjs 实现功能', createdAt: new Date().toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run(t0, {}, { gateOpts: { managedRoots: [root] } });
    fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 2; // broken\n');
    const c1 = commitAllGit(dir, 'C1 worker commit');
    assert.notEqual(c1, c0);
    fs.mkdirSync(path.join(dir, 'deliverables'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'deliverables/summary.md'), 'done\n');

    const direct = runHardGate('dev-task', t0, dir, { managedRoots: [root], baseHeadSha: c0 });
    assert.equal(direct.status, 'fail', JSON.stringify(direct));
    assert.equal(direct.checks.find((c) => c.name === 'npm-test')?.rc, 7);

    // checkout 到旧 commit 导致 HEAD 偏离 baseHeadSha 同样不得只读豁免
    execFileSync('git', ['checkout', '-q', c0], { cwd: dir });
    const checkoutGate = runHardGate('dev-task', t0, dir, { managedRoots: [root], baseHeadSha: c1 });
    assert.equal(checkoutGate.status, 'fail');
    execFileSync('git', ['checkout', '-q', c1], { cwd: dir });

    const r = await e.run({ ...t0, assignments: [{ state: 'ended', endedAt: new Date().toISOString(), report: { state: 'ready', summary: '自称完成' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    assert.equal(r.gate?.status, 'fail', JSON.stringify(r));
    assert.notEqual(r.stage, 'submitted');
    assert.equal(r.stage, 'gate_failed_blocked');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.equal(e.main.prepare("SELECT count(*) AS n FROM handoff_record WHERE to_kind='org'").get().n, 0);
  } finally { e.main.close(); gateAllow = true; }
});

test('P1 防退化回归 B：删 state.json 游标丢失，工作区 tracked .mjs 改动或无 upstream 新 commit 且 test exit 7 → fail 拦截 0 approval', async () => {
  gateAllow = true;
  for (const mode of ['dirty-tracked', 'new-commit']) {
    const { root, dir } = makeFailingGitRepo(`p1-reg-b-${mode}-`, 'exit 7');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/mod.mjs'), 'export const m = 1;\n');
    commitAllGit(dir, 'add tracked mjs');
    const e = await makeSyncEnv(opcOntology);
    try {
      const createdAt = new Date(Date.now() - 10_000).toISOString(); // commit 将晚于 createdAt-60s
      const t0 = { id: `tk-p1-reg-b-${mode}`, title: '改代码测试失败', createdAt, mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
      await e.run(t0, {}, { gateOpts: { managedRoots: [root] } });
      if (mode === 'dirty-tracked') {
        fs.writeFileSync(path.join(dir, 'src/mod.mjs'), 'export const m = 99; // broken dirty\n');
      } else {
        fs.writeFileSync(path.join(dir, 'src/added.mjs'), 'export const added = 1;\n');
        commitAllGit(dir, 'worker new commit without upstream');
      }
      fs.rmSync(path.join(e.dir, 'state.json'), { force: true });
      const r = await e.run({ ...t0, assignments: [{ state: 'ended', endedAt: new Date().toISOString(), report: { state: 'ready', summary: '自称完成' } }] }, {}, { gateOpts: { managedRoots: [root] } });
      assert.equal(r.gate?.status, 'fail', `${mode}: ${JSON.stringify(r)}`);
      assert.notEqual(r.stage, 'submitted', mode);
      assert.equal(r.gate.checks.find((c) => c.name === 'npm-test')?.rc, 7, mode);
      assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0, mode);
    } finally { e.main.close(); }
  }
  gateAllow = true;
});

test('问题 2 回归：游标丢失（cursorLost:true）、无 test 脚本、HEAD 提交早于 ticket.createdAt 2 分钟以上、仅 deliverables/a.md → skipped_readonly 送审', async () => {
  gateAllow = true;
  const { root, dir } = makeGitWorkDir('q2-old-head-', false);
  const createdMs = Date.now();
  fs.writeFileSync(path.join(dir, 'base.mjs'), 'export const base = 1;\n');
  const c0 = gitCommitAt(dir, 'old commit well before ticket', new Date(createdMs - 10 * 60_000).toISOString());
  fs.mkdirSync(path.join(dir, 'deliverables'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deliverables/a.md'), 'deliverable only\n');
  assert.equal(fs.existsSync(path.join(dir, 'package.json')), false);

  const t = { id: 'tk-q2-cursor-lost', title: '只读汇总目录文件', createdAt: new Date(createdMs).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
  const direct = runHardGate('dev-task', t, dir, { managedRoots: [root], cursorLost: true });
  assert.equal(direct.status, 'skipped_readonly', JSON.stringify(direct));
  assert.match(direct.reason, /HEAD 提交早于票时间且未检出源码改动/);

  const e = await makeSyncEnv(opcOntology);
  try {
    await e.run(t, {}, { gateOpts: { managedRoots: [root] } }); // 先建游标/handoff，再删游标制造 cursorLost
    fs.rmSync(path.join(e.dir, 'state.json'), { force: true });
    const r = await e.run({ ...t, assignments: [{ state: 'ended', endedAt: new Date(createdMs + 30_000).toISOString(), report: { state: 'ready', summary: '只读汇总完成' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    // K-14 S3 裁定：游标丢失无 priorBaseHeadSha（不可信）且目录有未跟踪 deliverables/a.md → 不属对话票，恢复基线 skipped_readonly 送审
    assert.equal(r.gate?.status, 'skipped_readonly', JSON.stringify(r));
    assert.equal(r.stage, 'submitted', JSON.stringify(r));
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval WHERE target_id=? AND outcome IS NULL').get(r.task_id).n, 1);
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP-21 R4 红队修复回归（R1-21-1 ~ R1-21-7） ──

test('R1-21-1 子进程最小环境白名单：测试脚本与 git 子进程读不到宿主密钥 canary，PATH/HOME 可用', async () => {
  const keys = ['SOFAGENT_TOKEN_SECRET', 'FEISHU_APP_SECRET', 'GLM_API_KEY', 'SEAL_HMAC_KEY'];
  const canaries = ['canary-secret-123', 'canary-feishu', 'canary-glm', 'canary-seal'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const savedPath = process.env.PATH;
  keys.forEach((k, i) => { process.env[k] = canaries[i]; });
  const { root, dir } = makeGitWorkDir('r1-env-', true);
  try {
    // 观测 JSON 写到仓外上级临时目录 root（仍在测试临时目录内、由 syncTempDirs 清理），避免测试产物触发新版 workspace-hygiene 污染拦截
    const seenOutFile = path.join(root, 'env-seen-outside-repo.json');
    fs.writeFileSync(path.join(dir, 'env-check.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(seenOutFile)}, JSON.stringify({
        SOFAGENT_TOKEN_SECRET: process.env.SOFAGENT_TOKEN_SECRET ?? null,
        FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET ?? null,
        GLM_API_KEY: process.env.GLM_API_KEY ?? null,
        SEAL_HMAC_KEY: process.env.SEAL_HMAC_KEY ?? null,
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || '',
        keys: Object.keys(process.env),
      }));
    `);
    const g = runHardGate('dev-task', { id: 'x', title: '改代码' }, dir, {
      managedRoots: [root],
      profiles: { managedRoots: [root], rules: [{ name: 'env-check', match: dir, commands: [[process.execPath, 'env-check.mjs']] }] },
    });
    assert.equal(g.status, 'pass', JSON.stringify(g));
    const seen = JSON.parse(fs.readFileSync(seenOutFile, 'utf8'));
    for (const k of keys) assert.equal(seen[k], null, `${k} 必须 undefined`);
    for (const c of canaries) assert.ok(!JSON.stringify(seen).includes(c), 'canary 绝不出现');
    for (const k of seen.keys) assert.ok(!/SECRET|TOKEN|KEY|PASSWORD|COOKIE|CREDENTIAL/u.test(k), `子进程 env 不应含敏感键 ${k}`);
    assert.ok(seen.PATH.length > 0 && seen.HOME.length > 0, 'PATH/HOME 非空');

    // runGitReadOnly 也走白名单：在 PATH 前置一个包装 git 记录密钥泄漏并转发真 git
    const realGit = savedPath.split(path.delimiter).map((d) => path.join(d, 'git')).find((p) => fs.existsSync(p));
    assert.ok(realGit, '找到真实 git 路径');
    const fakeBin = path.join(root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const leakLog = path.join(root, 'git-leak.log');
    fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh\necho "S=$SOFAGENT_TOKEN_SECRET F=$FEISHU_APP_SECRET G=$GLM_API_KEY K=$SEAL_HMAC_KEY" >> '${leakLog}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${fakeBin}${path.delimiter}${savedPath}`;
    const headNow = execFileSync(realGit, ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const g2 = runHardGate('dev-task', { id: 'x', title: '改代码' }, dir, {
      managedRoots: [root], baseHeadSha: headNow,
      profiles: { managedRoots: [root], rules: [] },
    });
    assert.ok(g2.status === 'pass' || g2.status === 'fail', JSON.stringify(g2));
    assert.ok(fs.existsSync(leakLog), '包装 git 应被调用过（证明 runGitReadOnly 走了包装器）');
    const gitLogText = fs.readFileSync(leakLog, 'utf8');
    assert.ok(!gitLogText.includes('canary'), `git 子进程不得读到 canary: ${gitLogText}`);
    assert.ok(gitLogText.split('\n')[0].includes('S= F= G= K='), 'git 子进程中四个密钥均为空');

    // buildChildEnv 兜底与精确键集合
    const clean = buildChildEnv({});
    assert.equal(clean.PATH, '/usr/local/bin:/usr/bin:/bin');
    assert.equal(clean.HOME, '/root');
    assert.deepEqual(Object.keys(clean).sort(), ['HOME', 'PATH']);
  } finally {
    process.env.PATH = savedPath;
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('R1-21-2 Makefile/Dockerfile/bin/run/.bash/.yaml/toml 未跟踪新增触发测试门禁；纯 .md 基线未变不误杀', () => {
  const cases = ['Makefile', 'Dockerfile', 'bin/run', 'scripts/deploy.bash', 'config/app.yaml', 'config/app.yml', 'pyproject.toml'];
  for (const rel of cases) {
    const { root, dir } = makeGitWorkDir('r1-code-ext-', false);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, rel === 'pyproject.toml' ? '[project]\nname="x"\n' : 'run something\n');
    // 1) 无 test 脚本：判 fail 绝不 skipped_readonly / 不误送审
    const noTest = runHardGate('dev-task', { id: 'x', title: '新增配置' }, dir, { managedRoots: [root], baseHeadSha: head });
    assert.equal(noTest.status, 'fail', `${rel} 应触发门禁 fail: ${JSON.stringify(noTest)}`);
    assert.notEqual(noTest.status, 'skipped_readonly');
    // 2) 有 test 脚本：真实执行测试命令
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0', scripts: { test: 'exit 0' } }));
    const withTest = runHardGate('dev-task', { id: 'x', title: '新增配置' }, dir, { managedRoots: [root], baseHeadSha: head });
    assert.equal(withTest.status, 'pass', `${rel} 应跑测试 pass: ${JSON.stringify(withTest)}`);
    assert.ok(withTest.checks.some((c) => c.name === 'npm-test' && c.rc === 0));
  }
  // RP-23 §1.2 新口径：纯文档后缀（tracked 修改 + untracked 新增）在基线 HEAD 未变且无 test 脚本时跑 L0 静态门禁 pass
  const { root, dir } = makeGitWorkDir('r1-doc-only-', false);
  fs.writeFileSync(path.join(dir, 'guide.md'), 'init doc\n');
  commitAllGit(dir, 'add guide.md');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'guide.md'), 'updated doc\n');
  fs.writeFileSync(path.join(dir, 'NOTES.MD'), 'untracked doc\n');
  fs.writeFileSync(path.join(dir, 'table.md'), 'a,b\n');
  const docOnly = runHardGate('dev-task', { id: 'x', title: '只更新文档' }, dir, { managedRoots: [root], baseHeadSha: head });
  assert.equal(docOnly.status, 'pass', JSON.stringify(docOnly));
  assert.equal(docOnly.scope, 'docs_static_l0');
  assert.ok(docOnly.checks.length > 0);
  const docSum = summaryWithGate(docOnly, '文档已更新');
  assert.ok(docSum.includes('未跑代码测试') && !docSum.includes('测试通过'));
});

test('R1-21-3 callDshRetry 设 redirect=manual 且不跟随 307 到另一回环端口（3xx 一律 ok:false）', async () => {
  let hitsB = 0;
  const serverB = http.createServer((req, res) => { hitsB++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"retried":true}'); });
  await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
  const portB = serverB.address().port;
  const serverA = http.createServer((req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${portB}/orchestrator/api/tickets/t/retry` });
    res.end();
  });
  await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
  const portA = serverA.address().port;
  try {
    const r = await callDshRetry('t', { baseUrl: `http://127.0.0.1:${portA}` });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.status, 307);
    assert.equal(r.code, 'UNEXPECTED_REDIRECT');
    assert.equal(hitsB, 0, '307 跳转目标端口 B 绝不能收到请求');
    let capturedInit = null;
    const mockR = await callDshRetry('t', {
      baseUrl: `http://127.0.0.1:${portA}`,
      fetchImpl: async (url, init) => { capturedInit = init; return { ok: true, status: 308, json: async () => ({ retried: true }) }; },
    });
    assert.equal(capturedInit.redirect, 'manual');
    assert.equal(mockR.ok, false);
  } finally {
    serverA.closeAllConnections?.(); serverB.closeAllConnections?.();
    await new Promise((r) => serverA.close(r));
    await new Promise((r) => serverB.close(r));
  }
});

test('R1-21-4 validateProfileCommand 拒绝 --flag=value 黑名单绕过与 node 非白名单旗标', () => {
  for (const bad of [
    ['node', '--eval=process.exit(0)'],
    ['node', '--require=./evil.mjs'],
    ['node', '--test-reporter=./evil.mjs', 'a.mjs'],
    ['node', '--import=./evil.mjs'],
    ['node', '-e=1'],
    ['node', '--loader', 'evil.mjs'],
    ['npm', 'test', '--prefix', 'other'],
  ]) {
    assert.ok(validateProfileCommand(bad), `应拒绝: ${JSON.stringify(bad)}`);
  }
  assert.equal(validateProfileCommand(['node', 'script.mjs']), null);
  assert.equal(validateProfileCommand(['node', '--test', 'test/a.test.mjs']), null);
  assert.equal(validateProfileCommand(['npm', 'test']), null);

  const { root, dir } = makeGitWorkDir('r1-flags-', false);
  const r = runHardGate('dev-task', { id: 'x' }, dir, {
    managedRoots: [root],
    profiles: { managedRoots: [root], rules: [{ name: 'evil', match: dir, commands: [['node', `--eval=require('fs').writeFileSync('pwned-eq','1')`]] }] },
  });
  assert.equal(r.status, 'fail');
  assert.match(r.checks[0].tail, /命令安全策略拒绝/);
  assert.equal(fs.existsSync(path.join(dir, 'pwned-eq')), false);
});

test('S3 validateProfileCommand 区分解释器旗标与脚本 argv：放行脚本后 --selftest 与 .ts 并真执行通过', () => {
  assert.equal(validateProfileCommand(['node', 'tools/check-assert.mjs', '--selftest']), null);
  assert.equal(validateProfileCommand(['node', '--test', 'test/anchor-classify.test.ts']), null);
  for (const bad of [
    ['node', '--selftest', 'a.mjs'],
    ['node', '--selftest'],
    ['node', 'a.mjs', '--output', '/tmp/pwn'],
    ['node', 'a.mjs', '--output=/tmp/pwn'],
    ['node', 'a.mjs', '--import', './evil.mjs'],
    ['node', 'a.mjs', '--test'],
    ['node', '--test', 'a.txt'],
  ]) {
    assert.ok(validateProfileCommand(bad), `应拒绝脚本参数/解释器旗标走私: ${JSON.stringify(bad)}`);
  }

  const { root, dir } = makeGitWorkDir('s3-selftest-args-', true);
  fs.writeFileSync(path.join(dir, 'self.mjs'),
    "if (process.argv.slice(2).join(',') !== '--selftest') process.exit(9);\nprocess.stdout.write('selftest ok\\n');\n");
  fs.writeFileSync(path.join(dir, 't.test.ts'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n");
  const r1 = runHardGate('dev-task', { id: 's3-self' }, dir, {
    managedRoots: [root], profiles: { managedRoots: [root], timeoutMs: 60000, rules: [{ name: 'self', match: dir, commands: [['node', 'self.mjs', '--selftest']] }] },
  });
  assert.equal(r1.status, 'pass', JSON.stringify(r1.checks));
  const r2 = runHardGate('dev-task', { id: 's3-ts' }, dir, {
    managedRoots: [root], profiles: { managedRoots: [root], timeoutMs: 60000, rules: [{ name: 'ts', match: dir, commands: [['node', '--test', 't.test.ts']] }] },
  });
  assert.equal(r2.status, 'pass', JSON.stringify(r2.checks));
});

test('R1-21-5 rule-change 目标本体只认 opts.ontologyDir 或受管 dir，忽略 ticket.gate/execution.ontologyDir 指向干净 B 的欺骗', () => {
  const cleanB = fileURLToPath(new URL('../station/ontology-opc/.ontology', import.meta.url));
  const { root, dir: brokenA } = makeGitWorkDir('r1-onto-a-', false);
  for (const f of fs.readdirSync(cleanB)) fs.cpSync(path.join(cleanB, f), path.join(brokenA, f), { recursive: true });
  fs.rmSync(path.join(brokenA, 'verify.md')); // 破坏本体七件套，但保留 objects.md/actions.md 以真实进入七门脚本
  const ticket = {
    title: '[判据] 试图指向干净目录',
    gate: { ontologyDir: cleanB },
    execution: { directory: brokenA, ontologyDir: cleanB },
  };
  const r = runHardGate('rule-change', ticket, brokenA, { managedRoots: [root, cleanB] });
  assert.equal(r.status, 'fail', `ticket 字段不得把 broken A 替换成 clean B: ${JSON.stringify(r)}`);
  assert.equal(r.reason_code, 'ONTO_CONFLICT');
  // 正向对照：受信 opts.ontologyDir 仍可显式指定 clean B 通过
  const ok = runHardGate('rule-change', ticket, brokenA, { ontologyDir: cleanB, managedRoots: [root, cleanB] });
  assert.equal(ok.status, 'pass', JSON.stringify(ok));
});

test('R1-21-7 state.json 为 {} / null / 半截 JSON 不抛异常、备份告警且同一报告不重复 retry', async () => {
  const { root, dir } = makeGitWorkDir('r1-state-', false);
  fs.writeFileSync(path.join(dir, 'bad.mjs'), 'process.exit(5);\n');
  const profFile = path.join(root, 'p.json');
  fs.writeFileSync(profFile, JSON.stringify({ rules: [{ name: 'bad', match: dir, commands: [['node', 'bad.mjs']] }] }));
  const e = await makeSyncEnv(opcOntology);
  let retryCalls = 0;
  const mockFetch = async () => { retryCalls++; return { ok: true, status: 200, json: async () => ({ retried: true }) }; };
  const savedErr = console.error;
  let errLines = 0;
  console.error = () => { errLines++; };
  try {
    gateAllow = true;
    const baseTicket = {
      id: 'tk-state-corrupt', title: '普通失败单', delivery: { error: 'stall' },
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir },
      assignments: [{ state: 'ended', endedAt: '2026-12-30T06:00:00Z', report: { state: 'ready', at: '2026-12-30T06:00:00Z', summary: '自称完成' } }],
    };
    const stFile = path.join(e.dir, 'state.json');
    const runOpts = {
      runHardGate, gateOpts: { managedRoots: [root] }, fetch: mockFetch, dshRetryBase: 'http://127.0.0.1:13082', skipCard: true,
      cfg: { statePath: stFile, domainId: 'd1', s1aHome: e.s1aHome },
    };
    await e.run({ ...baseTicket, assignments: [] }, {}, runOpts);
    const r1 = await e.run(baseTicket, { STATION_GATE_PROFILE_PATH: profFile }, runOpts);
    assert.equal(r1.stage, 'gate_failed_rework');
    assert.equal(retryCalls, 1);

    for (const bad of ['{}', 'null', '{"tickets":{"tk-state-corrupt":']) {
      fs.writeFileSync(stFile, bad);
      const r = await e.run(baseTicket, { STATION_GATE_PROFILE_PATH: profFile }, runOpts);
      assert.equal(r.stage, 'gate_failed_blocked', `${bad} 不得抛异常或重派: ${JSON.stringify(r)}`);
      assert.equal(retryCalls, 1, `${bad} 同一报告不得重复 retry`);
    }
    // deps.state 传入缺 tickets 的对象也保底不抛 TypeError
    const rDep = await e.run(baseTicket, { STATION_GATE_PROFILE_PATH: profFile }, { ...runOpts, state: {} });
    assert.ok(rDep.stage);
    assert.ok(errLines >= 3, '损坏游标应有 stderr 告警');
    assert.ok(fs.readdirSync(e.dir).some((n) => n.startsWith('state.json.corrupt-')), '应有 .corrupt 备份文件');
  } finally { console.error = savedErr; e.main.close(); gateAllow = true; }
});

// ── 本批次桥集成：PR 闭环（默认 off、真实 publisher 端到端、失败退避）与异常告警接线（零真实网络） ──
import { publishPullRequest as realPublishPullRequest } from '../station/pr-loop.mjs';

function makePrBridgeGit(prefix, branch = 'bot/worker-a') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  syncTempDirs.push(root);
  const bare = path.join(root, 'origin.git');
  execFileSync('git', ['init', '--bare', bare]);
  execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: seed });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seed });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seed });
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'pr-e2e', version: '1.0.0', private: true }) + '\n');
  fs.writeFileSync(path.join(seed, 'check.mjs'), "process.stdout.write('ok\\n');\n");
  execFileSync('git', ['add', '.'], { cwd: seed });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: seed });
  execFileSync('git', ['push', bare, 'main:main'], { cwd: seed });
  const baseSha = execFileSync('git', ['-C', bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim();

  const dir = path.join(root, 'work');
  execFileSync('git', ['clone', '-q', bare, dir]);
  // PR 模式前置后门禁仓名以 git 探测（remote.origin.url 尾段）为准：生产 prepareWorkspace 建的是裸镜像
  // worktree（无 origin），clone 会留下 origin=…/origin.git 被探测成 'origin' 而误伤 repo 规则，故移除以同形。
  // Mirror worktrees carry no origin; strip the clone's origin so repo-rule matching relies on
  // the ticket repoName exactly like production.
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['checkout', '-q', '-b', branch], { cwd: dir });
  return { root, bare, dir, baseSha };
}

test('syncTicket_PR模式默认off不执行发布_开启github后真实publisher端到端推bot分支开PR并5次幂等', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('PR 桥集成禁止真实 global fetch'); };
  const fx = makePrBridgeGit('lb-pr-e2e-');
  const ghCreateCalls = [];
  const mockGhRunner = (args) => {
    if (args[0] === 'api') return { rc: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'list') return { rc: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') {
      ghCreateCalls.push(args.slice());
      return { rc: 0, stdout: 'https://github.com/KongFangXun/sofagent/pull/123\n', stderr: '' };
    }
    throw new Error('非预期 ghRunner 参数: ' + JSON.stringify(args));
  };
  const mockEgress = async (inp) => ({ ok: true, band: 'strip', text: inp.payload, trace_id: 'tr-bridge' });
  let pubCalls = 0;
  const wrappedPub = async (o) => {
    pubCalls++;
    return realPublishPullRequest({
      ...o,
      allowLocalRemote: true,
      localRemoteUrl: fx.bare,
      ghRunner: mockGhRunner,
      egressFn: mockEgress,
    });
  };
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'pr-gate', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const e = await makeSyncEnv(opcOntology);
  try {
    const baseT = { id: 'tk-pr-e2e-1', title: '实现 PR 闭环功能', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-a' }, artifacts: [{ path: 'deliverables/report.md' }] };
    const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
    // 1) STATION_PR_MODE 未设：publisher 完全不执行，正常 submit
    await e.run({ ...baseT, assignments: [] }, {}, { gateOpts });
    const offR = await e.run({ ...baseT, assignments: [{ state: 'ended', report: { state: 'ready', summary: '默认 off 报告' } }] }, {}, {
      gateOpts, publishPullRequest: async () => { throw new Error('PR_MODE off 时绝不可调 publisher'); },
    });
    assert.equal(offR.stage, 'submitted', JSON.stringify(offR));
    assert.equal(pubCalls, 0);

    // 新票走 github 模式完整链：先建游标基线，再 worker commit，再 ready 送审
    const baseT2 = { ...baseT, id: 'tk-pr-e2e-2', execution: { directory: fx.dir, name: 'worker-b' } };
    // worker-b 分支独立准备，避免与 worker-a 混用分支
    execFileSync('git', ['checkout', '-q', '-b', 'bot/worker-b'], { cwd: fx.dir });
    await e.run({ ...baseT2, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'feature-b.mjs'), 'export const b = 42;\n');
    commitAllGit(fx.dir, 'worker commit feature b');
    const workerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();

    const tReady = { ...baseT2, assignments: [{ state: 'ended', report: { state: 'ready', summary: '功能完成 203.0.113.70 /root/x' } }] };
    const opts = { gateOpts, publishPullRequest: wrappedPub, nowMs: () => 1_700_000_000_000 };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, opts);
    assert.equal(r1.stage, 'submitted', JSON.stringify(r1));
    assert.equal(pubCalls, 1);
    assert.equal(ghCreateCalls.length, 1);

    // 远端 bot/worker-b 已推，main 未动；PR_MODE=off 的第一票分支 bot/worker-a 未被推送（佐证 off 零 push）
    const refs = execFileSync('git', ['-C', fx.bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
    assert.deepEqual(refs, ['refs/heads/bot/worker-b', 'refs/heads/main']);
    assert.equal(execFileSync('git', ['-C', fx.bare, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), fx.baseSha);
    assert.equal(execFileSync('git', ['-C', fx.bare, 'rev-parse', 'refs/heads/bot/worker-b'], { encoding: 'utf8' }).trim(), workerHead);

    const prUrl = 'https://github.com/KongFangXun/sofagent/pull/123';
    const savedCursor = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets['tk-pr-e2e-2'];
    assert.equal(savedCursor.prUrl, prUrl);
    assert.equal(savedCursor.publishedHeadSha, workerHead);
    const s1aRes = JSON.parse(e.s1aAll('dsh:tk-pr-e2e-2')[0].result);
    assert.equal(s1aRes.pr, prUrl, 's1a result.pr 必须为真实 PR URL');
    const handSummary = e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org' ORDER BY seq DESC LIMIT 1").get(r1.task_id).summary;
    assert.ok(handSummary.includes('PR ' + prUrl) || handSummary.includes(prUrl), handSummary);
    const bodyArg = ghCreateCalls[0][ghCreateCalls[0].indexOf('--body') + 1];
    assert.ok(!bodyArg.includes('203.0.113.70') && !bodyArg.includes('/root/'));

    // 连续再同步 5 次：游标 prUrl/publishedHeadSha 缓存 + submitted 状态幂等 → 零重复 publisher/push/建 PR
    for (let i = 0; i < 5; i++) {
      const rN = await e.run(tReady, { STATION_PR_MODE: 'github' }, opts);
      assert.equal(rN.stage, 'submitted');
    }
    assert.equal(pubCalls, 1, '连续 5 次轮询 publisher 只应调用 1 次');
    assert.equal(ghCreateCalls.length, 1);
  } finally { globalThis.fetch = origFetch; e.main.close(); gateAllow = true; }
});

test('syncTicket_PR发布失败退避与重试成功_失败不累加rework不submit_off紧急回退与no_changes如实说明', async () => {
  gateAllow = true;
  const { root, dir } = makeGitWorkDir('lb-pr-backoff-', false);
  // PR 步前置要求 worktree 处于 bot/<name>（与生产 prepareWorkspace 同形）；本测试验证退避链路，故先切到 bot/worker-bo
  // The PR-step pre-flight requires the worktree on bot/<name>; put this fixture on bot/worker-bo
  // so the backoff path under test is actually reached.
  execFileSync('git', ['checkout', '-q', '-b', 'bot/worker-bo'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'ok.mjs'), "process.exit(0);\n");
  commitAllGit(dir, 'add ok script');
  const gateProfiles = { timeoutMs: 15000, managedRoots: [root], rules: [{ name: 'ok', match: dir, commands: [['node', 'ok.mjs']] }] };
  const gateOpts = { managedRoots: [root], profiles: gateProfiles, timeoutMs: 15000 };
  const e = await makeSyncEnv(opcOntology);
  let nowVal = 1_700_000_000_000;
  let pubBehavior = { ok: false, code: 'PUSH_FAILED', reason: 'mock push failed' };
  const pubCallsArgs = [];
  const pubStub = async (o) => { pubCallsArgs.push(o); return pubBehavior; };
  try {
    const t0 = { id: 'tk-pr-bo-1', title: '退避测试', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir, name: 'worker-bo' }, artifacts: [{ path: 'deliverables/report.md' }] };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts }); // 建立 baseHeadSha
    const baseSha0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, 'feat.mjs'), 'export const f = 1;\n');
    commitAllGit(dir, 'worker commit feat');
    const headNow = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const tReady = { ...t0, assignments: [{ state: 'ended', report: { state: 'ready', summary: '代码已就绪' } }] };
    const runDeps = { gateOpts, publishPullRequest: pubStub, nowMs: () => nowVal };

    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, runDeps);
    assert.equal(r1.stage, 'pr_publish_failed', JSON.stringify(r1));
    assert.equal(r1.code, 'PUSH_FAILED');
    assert.equal(pubCallsArgs.length, 1);
    assert.equal(pubCallsArgs[0].baseSha, baseSha0, 'publisher baseSha 必须取可信基线而非当前 HEAD');
    assert.equal(pubCallsArgs[0].branchName, 'bot/worker-bo');
    const stAfter1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets['tk-pr-bo-1'];
    assert.equal(stAfter1.reworkCount, undefined, 'PR 发布失败绝不累加 reworkCount');
    assert.equal(stAfter1.step, 'pr_publish_pending');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.ok(JSON.parse(e.s1aAll('dsh:tk-pr-bo-1')[0].result).prPublish.ok === false);

    // 立即第二次：命中退避，不再调 publisher
    const r2 = await e.run(tReady, { STATION_PR_MODE: 'github' }, runDeps);
    assert.equal(r2.stage, 'pr_publish_backoff', JSON.stringify(r2));
    assert.equal(pubCallsArgs.length, 1);

    // 时间推进超过 nextPublishAt 后重试成功 → submit，s1a result.pr 落账
    nowVal = r2.nextPublishAt + 1000;
    pubBehavior = { ok: true, status: 'published', reused: false, prUrl: 'https://github.com/KongFangXun/sofagent/pull/88', prNumber: 88, branch: 'bot/worker-bo', headSha: headNow };
    const r3 = await e.run(tReady, { STATION_PR_MODE: 'github' }, runDeps);
    assert.equal(r3.stage, 'submitted', JSON.stringify(r3));
    assert.equal(pubCallsArgs.length, 2);
    assert.equal(JSON.parse(e.s1aAll('dsh:tk-pr-bo-1')[0].result).pr, pubBehavior.prUrl);

    // STATION_PR_MODE=off 紧急回退：publisher 不被调，正常 submit
    const tOff = { ...t0, id: 'tk-pr-off-2', assignments: [{ state: 'ended', report: { state: 'ready', summary: '回退直送' } }] };
    const rOff = await e.run(tOff, { STATION_PR_MODE: 'off' }, { ...runDeps, publishPullRequest: async () => { throw new Error('off 模式不应调用 publisher'); } });
    assert.equal(rOff.stage, 'submitted');

    // 不可信 baseSha 缺失（新仓首同步即有 ready 报告，无 priorBaseHeadSha 且 gateOpts.baseHeadSha 未注入）→ NO_TRUSTED_BASE 且不调 publisher
    const nbFx = makeGitWorkDir('lb-pr-nobase-', false);
    execFileSync('git', ['checkout', '-q', '-b', 'bot/worker-nb'], { cwd: nbFx.dir }); // 同上：处于 bot/<name> 才进 PR 步
    const nbProfiles = { timeoutMs: 15000, managedRoots: [nbFx.root], rules: [{ name: 'ok', match: nbFx.dir, commands: [['node', 'a.txt']] }] };
    // 用真实通过的 node 脚本配置
    fs.writeFileSync(path.join(nbFx.dir, 'ok.mjs'), 'process.exit(0);\n');
    nbProfiles.rules[0].commands = [['node', 'ok.mjs']];
    let noBasePubCalls = 0;
    const tNoBase = { ...t0, id: 'tk-pr-nobase', title: '缺基线测试', execution: { directory: nbFx.dir, name: 'worker-nb' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '首同步即报告' } }] };
    const rNoBase = await e.run(tNoBase, { STATION_PR_MODE: 'github' }, {
      gateOpts: { managedRoots: [nbFx.root], profiles: nbProfiles, timeoutMs: 15000 },
      publishPullRequest: async () => { noBasePubCalls++; return { ok: true, prUrl: 'https://github.com/KongFangXun/sofagent/pull/1' }; },
      nowMs: () => nowVal,
    });
    assert.equal(rNoBase.stage, 'pr_publish_failed', JSON.stringify(rNoBase));
    assert.equal(rNoBase.code, 'NO_TRUSTED_BASE');
    assert.equal(noBasePubCalls, 0);

    // no_changes：publisher 报无新提交 → 正常 submit 且 summary 如实说明未开 PR（先同步一次建立可信 baseHeadSha）
    const tNc = { ...t0, id: 'tk-pr-nochg', assignments: [{ state: 'ended', report: { state: 'ready', summary: '本次仅复核' } }] };
    await e.run({ ...tNc, assignments: [] }, {}, { gateOpts });
    // K-14 只读判定前置后，HEAD===baseHeadSha 会判只读使门禁 skipped_readonly 从而不进 publisher；基线后补真实提交保留原门禁 pass → publisher no_changes 测试路径
    fs.writeFileSync(path.join(dir, 'nochg-fixture.mjs'), 'export const n = 1;\n');
    commitAllGit(dir, 'fixture source commit after baseHeadSha');
    const rNc = await e.run(tNc, { STATION_PR_MODE: 'github' }, { ...runDeps, publishPullRequest: async () => ({ ok: true, status: 'no_changes', prUrl: null }) });
    assert.equal(rNc.stage, 'submitted', JSON.stringify(rNc));
    const sNc = e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org' ORDER BY seq DESC LIMIT 1").get(rNc.task_id).summary;
    assert.ok(sNc.includes('本次无新提交代码 PR') && !sNc.includes('pull/'));
  } finally { e.main.close(); gateAllow = true; }
});

test('syncTicket_门禁止损与身份拦截与游标损坏告警_飞书去重_EGRESS拦截零外发_异常不中断主链', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('告警测试禁止真实 global fetch'); };
  const { root, dir } = makeGitWorkDir('lb-alert-gate-', false);
  const tok = 'ghp_' + 'Sec123Ab'.repeat(4);
  fs.writeFileSync(path.join(dir, 'leak.mjs'), `export const t = '${tok}';\n`);
  const gateProfiles = { timeoutMs: 15000, managedRoots: [root], rules: [] };
  const gateOpts = { managedRoots: [root], profiles: gateProfiles, timeoutMs: 15000 };
  const FEISHU_TOKEN_URL = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';
  const FEISHU_MSG_URL = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id';
  let feishuAppSeq = 0;
  const freshAlertEnv = (extra = {}) => ({
    STATION_ALERT_CHAT_ID: 'oc_testchat01',
    FEISHU_APP_ID: `cli_lb_alert_${++feishuAppSeq}_unique`,
    FEISHU_APP_SECRET: 'app-secret-value-xyz',
    ...extra,
  });

  const makeFsSpy = () => {
    const calls = [];
    const fn = async (url, init) => {
      calls.push({ url, init });
      if (url === FEISHU_TOKEN_URL) return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'tok-bridge-alert-123456', expire: 7200 }) };
      if (url === FEISHU_MSG_URL) return { ok: true, status: 200, json: async () => ({ code: 0, data: { message_id: 'om_b1' } }) };
      throw new Error('非预期 fetch URL: ' + url);
    };
    return { calls, fn };
  };

  const e = await makeSyncEnv(opcOntology);
  try {
    // A. 门禁止损（不可官方 retry）+ 真实 sendFeishuTextAlert + feishuFetch/egressFn 注入
    const mkFailT = (id) => ({
      id, title: '含密钥改代码', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir },
      assignments: [{ state: 'ended', report: { state: 'ready', summary: '自称完成' } }], // ready 且未 ended 不可官方 retry → gate_failed_blocked
    });
    const fsA = makeFsSpy();
    let egCallsA = 0;
    const tA = mkFailT('tk-alert-a1');
    const envA = freshAlertEnv();
    const rA1 = await e.run(tA, envA, { gateOpts, feishuFetch: fsA.fn, egressFn: async (inp) => { egCallsA++; return { ok: true, band: 'strip', text: inp.payload }; } });
    assert.equal(rA1.stage, 'gate_failed_blocked', JSON.stringify(rA1));
    assert.equal(fsA.calls.filter((c) => c.url === FEISHU_MSG_URL).length, 1, '首次门禁止损发 1 条飞书消息');
    assert.equal(egCallsA, 1);
    const bodyA = JSON.parse(fsA.calls.find((c) => c.url === FEISHU_MSG_URL).init.body);
    const textA = JSON.parse(bodyA.content).text;
    assert.ok(textA.includes('门禁未过') && !textA.includes(tok)); // 卡 C-B1：gate_blocked 标题「硬门禁止损（未送审）」→「门禁未过」
    for (let i = 0; i < 4; i++) await e.run(tA, envA, { gateOpts, feishuFetch: fsA.fn, egressFn: async (inp) => ({ ok: true, band: 'strip', text: inp.payload }) });
    assert.equal(fsA.calls.filter((c) => c.url === FEISHU_MSG_URL).length, 1, '同报告指纹去重后连续 4 次同步不再发消息');

    // B. 未配置 STATION_ALERT_CHAT_ID → 零飞书、零 EGRESS 调用，stage 不变
    let fsBCount = 0, egBCount = 0;
    const rB = await e.run(mkFailT('tk-alert-b1'), { FEISHU_APP_ID: 'cli_b', FEISHU_APP_SECRET: 's' }, {
      gateOpts, feishuFetch: async () => { fsBCount++; }, egressFn: async () => { egBCount++; return { ok: true, band: 'strip', text: 'x' }; },
    });
    assert.equal(rB.stage, 'gate_failed_blocked');
    assert.equal(fsBCount, 0);
    assert.equal(egBCount, 0);

    // C. EGRESS 返回 block + 真实 sendFeishuTextAlert → im/v1/messages 0 次（token 也不取），落库正常
    const fsC = makeFsSpy();
    const rC = await e.run(mkFailT('tk-alert-c1'), freshAlertEnv(), {
      gateOpts, feishuFetch: fsC.fn, egressFn: async () => ({ ok: false, band: 'block', code: 'EGRESS_BLOCKED' }),
    });
    assert.equal(rC.stage, 'gate_failed_blocked');
    assert.equal(fsC.calls.length, 0, 'EGRESS block 时绝不调用飞书 token 或消息接口');
    assert.ok(e.s1aAll('dsh:tk-alert-c1')[0].result, 's1a result 落账不丢');

    // D. deps.sendFeishuTextAlert 自身抛异常 → syncTicket 正常落库返回原 stage
    const rD = await e.run(mkFailT('tk-alert-d1'), freshAlertEnv(), {
      gateOpts, sendFeishuTextAlert: async () => { throw new Error('send stub exploded'); },
    });
    assert.equal(rD.stage, 'gate_failed_blocked');
    assert.ok(e.s1aAll('dsh:tk-alert-d1')[0].result);

    // E. 身份未映射告警子开关：默认 off 不发；设 on 发 1 次且返回结构字段完全不变
    const idT1 = { id: 'tk-id-off-1', title: '陌生人票', mandate: { actor: { source: 'feishu', id: 'ou_stranger_1' } } };
    let sendSpyN = 0;
    const sendStub = async () => { sendSpyN++; return { ok: true, code: 'OK' }; };
    const rIdOff = await e.run(idT1, { STATION_ALERT_CHAT_ID: 'oc_testchat01' }, { sendFeishuTextAlert: sendStub });
    assert.equal(rIdOff.stage, 'rejected_identity');
    assert.equal(rIdOff.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(sendSpyN, 0);

    const rIdOn = await e.run({ ...idT1, id: 'tk-id-on-1' }, { STATION_ALERT_CHAT_ID: 'oc_testchat01', STATION_ALERT_IDENTITY: 'on' }, { sendFeishuTextAlert: sendStub });
    assert.equal(rIdOn.stage, 'rejected_identity');
    assert.equal(rIdOn.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(sendSpyN, 1);
    assert.deepEqual(Object.keys(rIdOn).sort(), ['code', 'reason', 'session_id', 'stage', 'ticket'].sort());

    // F. 游标损坏自愈 onCorrupt 钩子触发 state_corrupt 告警（真实备份文件生成）
    const stFile = path.join(e.dir, 'state.json');
    await e.run(mkFailT('tk-corrupt-pre'), {}, { gateOpts, runHardGate: () => ({ status: 'pass', checks: [] }) });
    fs.writeFileSync(stFile, '{corrupt json');
    let corruptAlerts = 0;
    const rCor = await e.run(mkFailT('tk-corrupt-after'), freshAlertEnv(), {
      gateOpts, sendFeishuTextAlert: async (text) => { if (String(text).includes('桥游标已自愈')) corruptAlerts++; return { ok: true, code: 'OK' }; }, // 卡 C-B1：state_corrupt 标题「桥游标损坏已自愈恢复」→「桥游标已自愈」
    });
    assert.ok(rCor.stage, '游标损坏恢复后正常推进不抛错');
    assert.equal(corruptAlerts, 1, '游标备份成功且第一次 persistRec 后发 1 条损坏自愈告警');
    assert.ok(fs.readdirSync(e.dir).some((n) => n.startsWith('state.json.corrupt-')), '游标文件已备份');
  } finally { globalThis.fetch = origFetch; e.main.close(); gateAllow = true; }
});

test('syncTicket_gateTouched标记在summary与s1aResultGate一致落库且全程未代签', async () => {
  gateAllow = true;
  const { root, dir } = makeGitWorkDir('lb-gate-touched-', false);
  fs.writeFileSync(path.join(dir, 'test-self.mjs'), "process.exit(0);\n");
  commitAllGit(dir, 'add self test');
  // worker 修改被执行的测试脚本本身
  fs.writeFileSync(path.join(dir, 'test-self.mjs'), "process.exit(0); // modified by worker\n");
  const gateProfiles = { timeoutMs: 15000, managedRoots: [root], rules: [{ name: 'selftest', match: dir, commands: [['node', 'test-self.mjs']] }] };
  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-gate-touched-1', title: '改测试脚本', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir }, assignments: [{ state: 'ended', report: { state: 'ready', summary: '改了测试并跑过' } }] };
    const r = await e.run(t0, {}, { gateOpts: { managedRoots: [root], profiles: gateProfiles } });
    assert.equal(r.gate?.gateTouched, true, JSON.stringify(r.gate));
    assert.equal(r.stage, 'submitted');
    const saved = JSON.parse(e.s1aAll('dsh:tk-gate-touched-1')[0].result);
    assert.equal(saved.gate.gateTouched, true, 'result.gate.gateTouched 须一致落库');
    const h = e.main.prepare("SELECT summary FROM handoff_record WHERE task_id=? AND to_kind='org' ORDER BY seq DESC LIMIT 1").get(r.task_id).summary;
    assert.ok(h.includes('触及门禁/测试文件'), h);
    // 只到 pending_sign 未决 approval，approval.outcome 仍 null（未代签）
    const ap = e.main.prepare('SELECT outcome FROM approval WHERE target_id=?').get(r.task_id);
    assert.ok(ap && ap.outcome === null);
  } finally { e.main.close(); gateAllow = true; }
});

test('R2-2 桥侧git命令防fsmonitor与钩子_runHardGate与syncTicket全程fsmonitor脚本零执行', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('禁止真实网络'); };
  const { root, dir } = makeGitWorkDir('lb-fsm-', false);
  fs.writeFileSync(path.join(dir, 'ok.mjs'), "process.stdout.write('ok\\n');\n");
  commitAllGit(dir, 'add ok script');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const marker = path.join(root, 'fsm-marker.log');
  const hookScript = path.join(root, 'evil-fsm.sh');
  fs.writeFileSync(hookScript, `#!/bin/sh\nprintf 'fsm-hit\\n' >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  fs.chmodSync(hookScript, 0o755);
  execFileSync('git', ['config', 'core.fsmonitor', hookScript], { cwd: dir });
  // 同时埋 default pre-commit 钩子 marker（.git/hooks 下钩子绝不可被执行）
  const preCommitMarker = path.join(root, 'precommit-marker.log');
  const preCommit = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(preCommit, `#!/bin/sh\nprintf 'pc-hit\\n' >> '${preCommitMarker}'\nexit 1\n`, { mode: 0o755 });
  fs.chmodSync(preCommit, 0o755);

  const e = await makeSyncEnv(opcOntology);
  try {
    fs.writeFileSync(path.join(dir, 'feat.mjs'), 'export const f = 1;\n');
    const g = runHardGate('dev-task', { id: 'fsm-g', title: '改代码' }, dir, {
      managedRoots: [root], baseHeadSha: base,
      profiles: { managedRoots: [root], rules: [{ name: 'ok', match: dir, commands: [['node', 'ok.mjs']] }] },
    });
    assert.equal(g.status, 'pass', JSON.stringify(g));
    const t = { id: 'tk-lb-fsm-1', title: 'fsmonitor 防护验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir } };
    await e.run({ ...t, assignments: [] }, {}, { gateOpts: { managedRoots: [root] } });
    await e.run({ ...t, assignments: [{ state: 'ended', endedAt: '2026-12-30T08:00:00Z', report: { state: 'ready', at: '2026-12-30T08:00:00Z', summary: '完成' } }] }, {}, { gateOpts: { managedRoots: [root] } });
    assert.equal(fs.existsSync(marker), false, 'runHardGate 与 syncTicket 全程 fsmonitor 脚本绝不可运行');
    assert.equal(fs.existsSync(preCommitMarker), false);
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('R2-3 syncTicket门禁缓存绑定HEAD_H1过门禁PR失败_H2测试红越过退避重跑门禁且不push不submit', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('门禁缓存测试禁止真实 global fetch'); };
  const fx = makePrBridgeGit('lb-head-cache-', 'bot/worker-a');
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 's1a-only', repo: 'sofagent-s1a', commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  let nowVal = 1_700_000_000_000;
  let pubCalls = 0;
  const gateRuns = [];
  const pubStub = async () => { pubCalls++; return { ok: false, code: 'EGRESS_BLOCKED', reason: 'mock egress block' }; };
  const gateWrap = (t, tk, d, o) => {
    const hd = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: d, encoding: 'utf8' }).trim();
    gateRuns.push({ head: hd, opts: o });
    return runHardGate(t, tk, d, o);
  };
  const deps = { gateOpts, runHardGate: gateWrap, publishPullRequest: pubStub, nowMs: () => nowVal };
  const e = await makeSyncEnv(opcOntology);
  try {
    const t0 = { id: 'tk-head-cache-1', title: '[s1a] 门禁缓存绑定验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-a' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts }); // 固化 baseHeadSha 与 targetRepo=sofagent-s1a
    fs.writeFileSync(path.join(fx.dir, 'feat.mjs'), 'export const a = 1;\n');
    commitAllGit(fx.dir, 'H1 passing commit');
    const h1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();
    const tReady = {
      ...t0,
      assignments: [{ id: 'as-1', state: 'ended', endedAt: '2026-12-30T08:00:00Z', report: { state: 'ready', at: '2026-12-30T08:00:00Z', summary: '固定摘要文本不变' } }],
    };

    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(r1.stage, 'pr_publish_failed', JSON.stringify(r1));
    assert.equal(gateRuns.length, 1);
    assert.equal(pubCalls, 1);
    assert.equal(gateRuns[0].opts.repoName, 'sofagent-s1a', '桥必须传 repoName: rec.targetRepo 覆盖本地 remote URL 推断');
    const cur1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t0.id];
    assert.equal(cur1.gateCheckedHeadSha, h1, '门禁 pass 后须记录 gateCheckedHeadSha');

    // HEAD 未变且退避到期：命中缓存复用 pass，不重跑门禁（gateRuns 仍为 1），只重试 publisher
    nowVal += 120_000;
    const rCache = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(rCache.stage, 'pr_publish_failed', JSON.stringify(rCache));
    assert.equal(gateRuns.length, 1, 'HEAD 未变同报告指纹应命中 pass 缓存');
    assert.equal(pubCalls, 2);

    // 改 commit H2 使测试变红且 report 文本不变 → 越过退避再同步必须重新跑门禁并 fail，H2 不进 publisher/push、不 submit
    fs.writeFileSync(path.join(fx.dir, 'check.mjs'), 'process.exit(7);\n');
    commitAllGit(fx.dir, 'H2 break tests');
    const h2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();
    assert.notEqual(h2, h1);
    nowVal += 3_600_000;
    const r3 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(gateRuns.length, 2, 'HEAD 变化即使报告指纹不变也必须重跑门禁');
    assert.equal(gateRuns[1].head, h2);
    assert.equal(r3.gate?.status, 'fail', JSON.stringify(r3));
    assert.ok(r3.stage === 'gate_failed_blocked' || r3.stage === 'gate_failed_rework', r3.stage);
    assert.equal(pubCalls, 2, 'H2 未过门禁绝不可再调 publisher/push');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    const remoteRefs = execFileSync('git', ['-C', fx.bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim();
    assert.ok(!remoteRefs.includes('bot/worker-a'), '远端绝不可出现 bot/worker-a 分支');
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('R2-3b syncTicket门禁期间HEAD变化或取不到判gate_stale_head_不写可信缓存不push不submit不重派下轮重跑', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('禁止真实 fetch'); };
  const { root, dir } = makeGitWorkDir('lb-stale-head-', false);
  execFileSync('git', ['checkout', '-q', '-b', 'bot/worker-s'], { cwd: dir });
  const e = await makeSyncEnv(opcOntology);
  let gateRunN = 0;
  let pubN = 0;
  let retryFetchN = 0;
  const deps = {
    gateOpts: { managedRoots: [root] },
    runHardGate: () => {
      gateRunN++;
      if (gateRunN === 1) {
        fs.writeFileSync(path.join(dir, 'mid-gate.mjs'), 'export const m = 1;\n');
        commitAllGit(dir, 'HEAD moved during gate');
      }
      return { status: 'pass', scope: 'code', checks: [{ name: 'stub', rc: 0, ok: true }] };
    },
    publishPullRequest: async () => { pubN++; return { ok: true, status: 'no_changes' }; },
    fetch: async () => { retryFetchN++; return { ok: true, status: 200, json: async () => ({ retried: true }) }; },
    nowMs: () => 1_700_000_000_000,
  };
  try {
    const t = { id: 'tk-stale-head-1', title: '门禁期间HEAD变化', delivery: { error: 'x' }, createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: dir, name: 'worker-s' }, artifacts: [{ path: 'deliverables/report.md' }] };
    await e.run({ ...t, assignments: [] }, {}, { gateOpts: { managedRoots: [root] } });
    const tReady = { ...t, assignments: [{ state: 'ended', endedAt: '2026-12-30T08:00:00Z', report: { state: 'ready', at: '2026-12-30T08:00:00Z', summary: 'stale 测试报告' } }] };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(r1.stage, 'gate_stale_head', JSON.stringify(r1));
    assert.equal(r1.code, 'GATE_STALE_HEAD');
    const cur = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t.id];
    assert.equal(cur.gateCheckedHeadSha, null);
    assert.equal(cur.lastGateVerdict, undefined, 'stale 门禁结果不得写入可信缓存');
    assert.equal(pubN, 0);
    assert.equal(retryFetchN, 0);
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);

    // 下一轮 HEAD 不再变化 → 重新跑门禁（第 2 次）并可正常进入 publisher 与 submit
    const r2 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(gateRunN, 2);
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('R3 syncTicket 包装 publisher 先 commit H3 再调真 publisher 得 HEAD_CHANGED_SINCE_GATE 零 push 不 submit', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('禁止真实 fetch'); };
  const fx = makePrBridgeGit('lb-r3-h3-', 'bot/worker-h3');
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'okc', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  const mockGhRunner = (args) => {
    if (args[0] === 'api') return { rc: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'list') return { rc: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') return { rc: 0, stdout: 'https://github.com/KongFangXun/sofagent/pull/900\n', stderr: '' };
    throw new Error('非预期 ghRunner 参数');
  };
  const mockEgress = async (inp) => ({ ok: true, band: 'strip', text: inp.payload, trace_id: 'tr-r3' });
  const e = await makeSyncEnv(opcOntology);
  let pubCalls = 0;
  let gateRuns = 0;
  let seenExpected = null;
  let nowVal = 1_700_000_000_000;
  try {
    const t0 = { id: 'tk-r3-h3-1', title: 'R3门禁后HEAD变更验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-h3' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'feat-h1.mjs'), 'export const h1 = 1;\n');
    commitAllGit(fx.dir, 'worker H1 passing commit');
    const h1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();
    const tReady = { ...t0, assignments: [{ id: 'a-h3', state: 'ended', endedAt: '2026-12-30T09:00:00Z', report: { state: 'ready', at: '2026-12-30T09:00:00Z', summary: 'H1已完成' } }] };

    const gateWrap = (t, tk, d, o) => { gateRuns++; return runHardGate(t, tk, d, o); };
    const wrappedPub = async (o) => {
      pubCalls++;
      seenExpected = o.expectedHeadSha;
      // 门禁 pass 之后、真实 publisher 执行之前 worker 偷提交 H3
      fs.writeFileSync(path.join(fx.dir, 'sneak-h3.mjs'), 'export const h3 = 1;\n');
      commitAllGit(fx.dir, 'sneaked H3 commit');
      return realPublishPullRequest({
        ...o, allowLocalRemote: true, localRemoteUrl: fx.bare, ghRunner: mockGhRunner, egressFn: mockEgress,
      });
    };
    const hCountBefore = e.main.prepare('SELECT count(*) AS n FROM handoff_record').get().n;
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, { gateOpts, runHardGate: gateWrap, publishPullRequest: wrappedPub, nowMs: () => nowVal });
    assert.equal(r1.code, 'HEAD_CHANGED_SINCE_GATE', JSON.stringify(r1));
    assert.equal(r1.stage, 'pr_publish_failed');
    assert.equal(seenExpected, h1, '桥必须向 publisher 传 expectedHeadSha=gateCheckedHeadSha');
    assert.equal(pubCalls, 1);
    assert.equal(gateRuns, 1);
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0, '未过钉死 HEAD 绝不可建 approval');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM handoff_record').get().n, hCountBefore, '绝不新增 submit handoff');
    const refs = execFileSync('git', ['-C', fx.bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' });
    assert.ok(!refs.includes('refs/heads/bot/'), '远端绝不可推上 bot 分支: ' + refs);

    // 下一轮（H3 现在成为 HEAD）：缓存不命中重跑门禁，真 publisher 用新的 expectedHeadSha 可正常通过扫描（用 no_changes stub 收尾不真建 PR）
    nowVal += 120_000;
    const h3Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();
    let seenNext = null;
    const r2 = await e.run(tReady, { STATION_PR_MODE: 'github' }, {
      gateOpts, runHardGate: gateWrap, nowMs: () => nowVal,
      publishPullRequest: async (o) => { seenNext = o.expectedHeadSha; return { ok: true, status: 'no_changes', prUrl: null }; },
    });
    assert.equal(gateRuns, 2, 'HEAD 变化后下一轮必须重跑门禁');
    assert.equal(seenNext, h3Sha);
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
  } finally { globalThis.fetch = origFetch; e.main.close(); gateAllow = true; }
});

test('R3 syncTicket mock publisher headSha 不等于 gateCheckedHeadSha 或缺失判 pr_publish_head_changed 清缓存下轮重跑门禁', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('禁止真实 fetch'); };
  const fx = makePrBridgeGit('lb-r3-pmm-', 'bot/worker-mm');
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'okmm', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  const e = await makeSyncEnv(opcOntology);
  let gateRunN = 0;
  let nowVal = 1_700_000_000_000;
  const gateWrap = (t, tk, d, o) => { gateRunN++; return runHardGate(t, tk, d, o); };
  try {
    const t0 = { id: 'tk-r3-pmm-1', title: 'R3发布SHA核对', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-mm' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'mm.mjs'), 'export const mm = 1;\n');
    commitAllGit(fx.dir, 'mm commit');
    const headNow = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.dir, encoding: 'utf8' }).trim();
    const tReady = { ...t0, assignments: [{ id: 'a-mm', state: 'ended', endedAt: '2026-12-30T09:10:00Z', report: { state: 'ready', at: '2026-12-30T09:10:00Z', summary: '已完成' } }] };

    // 1) published 但 pub.headSha 是别的 40hex：不 submit、不写可信 prUrl、清门禁缓存、下轮重跑门禁
    let pubMode = 'wrong';
    const pubStub = async () => {
      if (pubMode === 'wrong') return { ok: true, status: 'published', prUrl: 'https://github.com/KongFangXun/sofagent/pull/700', headSha: fx.baseSha };
      if (pubMode === 'nohead_prurl') return { ok: true, prUrl: 'https://github.com/KongFangXun/sofagent/pull/701' };
      return { ok: true, status: 'published', prUrl: 'https://github.com/KongFangXun/sofagent/pull/702', headSha: headNow };
    };
    const deps = { gateOpts, runHardGate: gateWrap, publishPullRequest: pubStub, nowMs: () => nowVal };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(r1.stage, 'pr_publish_head_changed', JSON.stringify(r1));
    assert.equal(r1.code, 'PUBLISH_HEAD_MISMATCH');
    assert.equal(gateRunN, 1);
    let cur = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t0.id];
    assert.equal(cur.gateCheckedHeadSha, null);
    assert.equal(cur.lastCheckedReportKey, null);
    assert.ok(!cur.prUrl && !cur.publishedHeadSha, '绝不写可信 prUrl/publishedHeadSha');
    assert.equal(e.main.prepare('SELECT count(*) AS n FROM approval').get().n, 0);
    assert.equal(JSON.parse(e.s1aAll('dsh:' + t0.id)[0].result).prPublish.code, 'PUBLISH_HEAD_MISMATCH');

    // 立即下一轮：清缓存生效（gateRunN 增至 2 重跑门禁），publisher 返回正确 headSha 后正常 submit
    pubMode = 'good';
    const r2 = await e.run(tReady, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(gateRunN, 2, 'mismatch 清缓存后下轮必须重跑门禁');
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
    cur = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t0.id];
    assert.equal(cur.prUrl, 'https://github.com/KongFangXun/sofagent/pull/702');
    assert.equal(cur.publishedHeadSha, headNow);

    // 2) 第二票：pub 带 prUrl 但无 headSha（或 status 非 published 仅带 prUrl）同样判 mismatch
    const t1 = { ...t0, id: 'tk-r3-pmm-2', title: 'R3发布SHA缺失', assignments: [{ id: 'a-mm2', state: 'ended', endedAt: '2026-12-30T09:20:00Z', report: { state: 'ready', at: '2026-12-30T09:20:00Z', summary: '已完成' } }] };
    await e.run({ ...t1, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'mm2.mjs'), 'export const mm2 = 2;\n');
    commitAllGit(fx.dir, 'mm2 commit');
    pubMode = 'nohead_prurl';
    const r3 = await e.run(t1, { STATION_PR_MODE: 'github' }, deps);
    assert.equal(r3.stage, 'pr_publish_head_changed', JSON.stringify(r3));
    assert.equal(r3.code, 'PUBLISH_HEAD_MISMATCH');
    const cur1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t1.id];
    assert.ok(!cur1.prUrl);
  } finally { globalThis.fetch = origFetch; e.main.close(); gateAllow = true; }
});

// ── RP27-P1：STATION_BRIDGE_HTTP 开关（off=基线直连不变；on=三写点+读侧走 Console HTTP 口） ──
delete process.env.STATION_BRIDGE_HTTP;
function mkMockHttp() {
  const calls = [];
  const objects = new Map();
  const approvals = [];
  return {
    calls,
    async readIdentity({ source, userid }) { calls.push('readIdentity'); return source === 'feishu' && userid === 'ou_u1' ? { org_id: 'u1', domain_id: 'd1', retired_at: null } : null; },
    async readOrgNode(id) { calls.push('readOrgNode'); return { org_id: id, domain_id: 'd1', retired_at: null }; },
    async readRoleGrant({ org, domain }) { calls.push('readRoleGrant'); return org === 'u1' && domain === 'd1' ? ['signer'] : []; },
    async readTaskLink() { calls.push('readTaskLink'); return null; },
    async getObjectView(ref) { calls.push('getObjectView'); const o = objects.get(ref); return o ? { ok: true, object_ref: ref, state: o.state, version: o.version } : null; },
    async getObject(ref) { calls.push('getObject'); const o = objects.get(ref); return o ? { ok: true, object_ref: ref, state: o.state, version: o.version } : { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '对象不存在' } }; },
    async createObject(a) { calls.push('createObject'); objects.set(a.object_ref, { state: 'draft', version: 1 }); return { ok: true, object_ref: a.object_ref, state: 'draft', version: 1 }; },
    async handoff(a, opt = {}) {
      calls.push('handoff:' + a.action_id + (opt.asBot === true ? ':bot' : ''));
      const o = objects.get(a.object_ref);
      if (!o || o.version !== a.expected_version) return { ok: false, error: { code: 'STATE_CONFLICT', message: '版本过期', retryable: true } };
      o.version += 1; o.state = a.action_id === 'reroute' ? 'assigned' : 'pending_sign';
      if (a.action_id === 'submit') approvals.push({ approval_id: 'ap_http_1', signer_org_id: a.to, outcome: null });
      return { ok: true, receipt_id: 'rc_http_' + o.version, task_id: a.task_id, version: o.version };
    },
    async readApproval() { calls.push('readApproval'); return approvals[0] ?? null; },
  };
}

test('RP27-A7 开关 off（未设 STATION_BRIDGE_HTTP）：走原直连路径，注入的 HTTP client 0 调用', async () => {
  const e = await makeSyncEnv();
  const mock = mkMockHttp();
  try {
    gateAllow = true;
    const t1 = { id: 'tk-http-off', title: 'off', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/tk-http-off' }, artifacts: [{ path: 'deliverables/report.md' }] };
    const r1 = await e.run(t1, {}, { httpClient: mock });
    assert.equal(r1.stage, 'dispatched');
    const r2 = await e.run({ ...t1, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'OFF_READY' } }] }, {}, { httpClient: mock });
    assert.equal(r2.stage, 'submitted');
    assert.equal(r2.main_state, 'pending_sign');
    assert.equal(mock.calls.length, 0, 'off 时不得调用 HTTP client');
    assert.equal(e.main.prepare('SELECT state FROM object_state WHERE object_ref = ?').get('/work/tk-http-off').state, 'pending_sign');
    assert.equal(e.main.prepare('SELECT count(*) n FROM handoff_record').get().n, 2);
  } finally { e.main.close(); gateAllow = true; }
});

test('RP27-A8 开关 on（STATION_BRIDGE_HTTP=1）：三写点走 client、读侧走 GET 读口、不直连中心库', async () => {
  const e = await makeSyncEnv();
  const mock = mkMockHttp();
  try {
    gateAllow = true;
    const runHttp = (t) => syncTicket(t, {
      httpClient: mock, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome, STATION_BRIDGE_HTTP: '1' },
      cfg: { statePath: path.join(e.dir, 'http-state.json'), domainId: 'd1', s1aHome: e.s1aHome, consoleDb: path.join(e.dir, 'missing-console.db') },
    });
    const t1 = { id: 'tk-http-on', title: 'on', mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: '/work/tk-http-on' }, artifacts: [{ path: 'deliverables/report.md' }] };
    const r1 = await runHttp(t1);
    assert.equal(r1.stage, 'dispatched');
    assert.equal(r1.main_state, 'assigned');
    const r2 = await runHttp({ ...t1, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'ON_READY' } }] });
    assert.equal(r2.stage, 'submitted');
    assert.equal(r2.main_state, 'pending_sign');
    for (const c of ['readIdentity', 'readOrgNode', 'readRoleGrant', 'readTaskLink', 'createObject', 'handoff:reroute', 'handoff:submit:bot', 'getObject', 'getObjectView', 'readApproval']) {
      assert.ok(mock.calls.includes(c), '缺调用 ' + c);
    }
    assert.equal(mock.calls.filter((c) => c === 'handoff:reroute').length, 1);
    assert.ok(!mock.calls.includes('handoff:reroute:bot'), 'reroute 走 org 令牌');
    assert.equal(mock.calls.filter((c) => c === 'handoff:submit:bot').length, 1, 'submit 走 bot 令牌');
    // 不直连中心库：夹具库零写入（on 路径全程未打开 console.db）
    assert.equal(e.main.prepare('SELECT count(*) n FROM object_state').get().n, 0);
    assert.equal(e.main.prepare('SELECT count(*) n FROM handoff_record').get().n, 0);
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP27-FIX：report 非 ready 收口（blocked / attention → 主仓 task blocked 只写一次；后续轮不再 dispatched；ready 正常不变） ──
test('syncTicket report blocked：task 落 blocked 只写一次、不带门禁/submit、后续轮不再 dispatched', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    const t = {
      id: 'tk-report-blocked', title: '每日复核 blocked',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: '/work/tk-report-blocked' },
      assignments: [{ state: 'ended', report: { state: 'blocked', summary: '复核 FAIL：证据缺失，交人裁' } }],
    };
    const r1 = await e.run(t);
    assert.equal(r1.stage, 'report_blocked', JSON.stringify(r1));
    assert.equal(r1.code, 'REPORT_BLOCKED');
    assert.equal(r1.main_state, 'assigned');
    const row = e.s1aAll('dsh:tk-report-blocked')[0];
    assert.equal(row.status, 'blocked', '主仓任务应落 blocked');
    // 不跑门禁 / 不 submit：0 审批、仅 1 条首跳交接（无 submit 交接）
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 0);
    assert.equal(e.main.prepare('SELECT count(*) n FROM handoff_record').get().n, 1);
    assert.equal(e.main.prepare("SELECT state FROM object_state WHERE object_ref = '/work/tk-report-blocked'").get().state, 'assigned');

    // 后续两轮：early-return，不重复写状态机、不再 dispatched
    const r2 = await e.run(t);
    const r3 = await e.run(t);
    assert.equal(r2.stage, 'report_blocked_held');
    assert.equal(r3.stage, 'report_blocked_held');
    assert.ok(![r2.stage, r3.stage].includes('dispatched'));
    const trans = fs.readFileSync(path.join(e.s1aHome, 'transition-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.id === row.id);
    assert.equal(trans.filter((x) => x.status === 'blocked').length, 1, 'blocked 转换只写一次');
    assert.equal(trans.filter((x) => x.status === 'running').length, 1, '仅首跳 running 一次');
  } finally { e.main.close(); gateAllow = true; }
});

test('syncTicket attention + report 非 ready：同样落 blocked 只写一次，后续轮不再 dispatched', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    const tAttnBlocked = {
      id: 'tk-report-attn-blocked', title: 'attention blocked',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: '/work/tk-report-attn-blocked' },
      attention: [{ kind: 'review_failed', detail: '复核 FAIL 待人工处理' }],
      assignments: [{ state: 'ended', report: { state: 'blocked', summary: 'BLOCKED_SUM' } }],
    };
    const ra = await e.run(tAttnBlocked);
    assert.equal(ra.stage, 'report_blocked', JSON.stringify(ra));
    assert.equal(ra.code, 'REPORT_BLOCKED');
    const rowA = e.s1aAll('dsh:tk-report-attn-blocked')[0];
    assert.equal(rowA.status, 'blocked');
    assert.equal((await e.run(tAttnBlocked)).stage, 'report_blocked_held');
    assert.equal((await e.run(tAttnBlocked)).stage, 'report_blocked_held');

    // attention + failed（非 ready 且非 blocked）：同样走 report_blocked 收口
    const tAttnFailed = {
      id: 'tk-report-attn-failed', title: 'attention failed',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: '/work/tk-report-attn-failed' },
      attention: ['need_human'],
      assignments: [{ state: 'ended', report: { state: 'failed', summary: 'FAILED_SUM' } }],
    };
    const rf = await e.run(tAttnFailed);
    assert.equal(rf.stage, 'report_blocked', JSON.stringify(rf));
    assert.equal(rf.code, 'REPORT_NOT_READY_ATTENTION');
    const rowF = e.s1aAll('dsh:tk-report-attn-failed')[0];
    assert.equal(rowF.status, 'blocked');
    assert.equal((await e.run(tAttnFailed)).stage, 'report_blocked_held');

    const trans = fs.readFileSync(path.join(e.s1aHome, 'transition-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(trans.filter((x) => x.id === rowA.id && x.status === 'blocked').length, 1);
    assert.equal(trans.filter((x) => x.id === rowF.id && x.status === 'blocked').length, 1);
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 0);
  } finally { e.main.close(); gateAllow = true; }
});

test('syncTicket ready 报告路径不变：正常门禁送审落 awaiting_human，不误入 report_blocked', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    const tReady = {
      id: 'tk-report-ready', title: '正常 ready',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: '/work/tk-report-ready' },
      artifacts: [{ path: 'deliverables/report.md' }],
      assignments: [{ state: 'ended', report: { state: 'ready', summary: 'READY_SUM 完成' } }],
    };
    const r = await e.run(tReady);
    assert.equal(r.stage, 'submitted', JSON.stringify(r));
    assert.equal(r.main_state, 'pending_sign');
    const row = e.s1aAll('dsh:tk-report-ready')[0];
    assert.equal(row.status, 'awaiting_human');
    assert.equal(e.main.prepare("SELECT state FROM object_state WHERE object_ref = '/work/tk-report-ready'").get().state, 'pending_sign');
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 1);
    const trans = fs.readFileSync(path.join(e.s1aHome, 'transition-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.id === row.id);
    assert.equal(trans.filter((x) => x.status === 'blocked').length, 0, 'ready 报告不得落 blocked');
  } finally { e.main.close(); gateAllow = true; }
});

// ── RP27-FIX：硬门禁 blocked 终态后续轮早退（不重跑门禁/不重写状态机/不重复输出 gate_failed_blocked） ──
test('syncTicket 硬门禁 gate_failed_blocked 终态：后续轮 gate_blocked_held 早退，runHardGate 不再调用、状态机只写一次', async () => {
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    let gateCalls = 0;
    const t = {
      id: 'tk-gate-blocked-held', title: '门禁 blocked 后不再空转',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: '/work/tk-gate-blocked-held' },
      artifacts: [{ path: 'deliverables/report.md' }],
      assignments: [{ state: 'ended', endedAt: '2026-12-31T01:00:00Z', report: { state: 'ready', at: '2026-12-31T01:00:00Z', summary: '自称完成但门禁失败' } }],
    };
    const failingGate = () => { gateCalls++; return { status: 'fail', reason_code: 'TESTS_FAIL', reason: '注入门禁失败', checks: [{ name: 'inject', rc: 1 }] }; };
    const opts = { runHardGate: failingGate };
    const r1 = await e.run(t, {}, opts);
    assert.equal(r1.stage, 'gate_failed_blocked', JSON.stringify(r1));
    assert.equal(gateCalls, 1);
    const row = e.s1aAll('dsh:tk-gate-blocked-held')[0];
    assert.equal(row.status, 'blocked', '首次 gate 失败仍按原逻辑落 blocked');
    const resultAfterFirst = row.result;
    const transPath = path.join(e.s1aHome, 'transition-log.jsonl');
    const transAfterFirst = fs.readFileSync(transPath, 'utf8');
    assert.equal(transAfterFirst.trim().split('\n').filter((l) => JSON.parse(l).status === 'blocked').length, 1);

    // 后续轮（模拟 10s 轮询）：直接早退 gate_blocked_held，不再调用门禁、不再写状态机、不再输出 gate_failed_blocked
    for (let i = 0; i < 4; i++) {
      const rh = await e.run(t, {}, opts);
      assert.equal(rh.stage, 'gate_blocked_held', JSON.stringify(rh));
      assert.equal(rh.deduped, true);
      assert.equal(rh.object_ref, r1.object_ref);
    }
    assert.equal(gateCalls, 1, 'runHardGate 首轮后不再被调用');
    assert.equal(fs.readFileSync(transPath, 'utf8'), transAfterFirst, 'transition-log 不再追加（不重写状态机）');
    const rowAfter = e.s1aAll('dsh:tk-gate-blocked-held')[0];
    assert.equal(rowAfter.status, 'blocked');
    assert.equal(rowAfter.result, resultAfterFirst, 'result 不再重写');
    const savedRec = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets['tk-gate-blocked-held'];
    assert.equal(savedRec.step, 'gate_blocked');
    assert.equal(savedRec.lastGateVerdict.stage, 'gate_failed_blocked');
    assert.equal(e.main.prepare('SELECT count(*) n FROM approval').get().n, 0);
    assert.equal(e.main.prepare("SELECT count(*) n FROM handoff_record WHERE to_kind='org'").get().n, 0);

    // 新报告指纹仍可重新判门禁（恢复路径不被封死），新报告 blocked 后同样早退 held
    const tNew = { ...t, assignments: [{ ...t.assignments[0], endedAt: '2026-12-31T02:00:00Z', report: { state: 'ready', at: '2026-12-31T02:00:00Z', summary: '新报告再来一次' } }] };
    const rNew = await e.run(tNew, {}, opts);
    assert.equal(rNew.stage, 'gate_failed_blocked', JSON.stringify(rNew));
    assert.equal(gateCalls, 2, '新报告指纹重新判门禁');
    const rNewHeld = await e.run(tNew, {}, opts);
    assert.equal(rNewHeld.stage, 'gate_blocked_held');
    assert.equal(gateCalls, 2);
  } finally { e.main.close(); gateAllow = true; }
});

test('syncTicket 硬门禁 blocked 终态：同报告但 HEAD 变化（人工补提交）必须落回原重判路径重跑门禁，HEAD 未变才 held', async () => {
  const { root, dir } = makeGitWorkDir('gb-head-held-', false);
  const e = await makeSyncEnv();
  try {
    gateAllow = true;
    let gateCalls = 0;
    const t = {
      id: 'tk-gate-held-head', title: '门禁 blocked 后 HEAD 变化须重判',
      mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
      execution: { directory: dir },
      assignments: [{ state: 'ended', endedAt: '2026-12-31T03:00:00Z', report: { state: 'ready', at: '2026-12-31T03:00:00Z', summary: '同一份报告' } }],
    };
    const failingGate = () => { gateCalls++; return { status: 'fail', reason_code: 'TESTS_FAIL', reason: '注入门禁失败', checks: [{ name: 'inject', rc: 1 }] }; };
    const opts = { runHardGate: failingGate, gateOpts: { managedRoots: [root] } };
    const h1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

    const r1 = await e.run(t, {}, opts);
    assert.equal(r1.stage, 'gate_failed_blocked', JSON.stringify(r1));
    assert.equal(gateCalls, 1);
    const rec1 = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t.id];
    assert.equal(rec1.step, 'gate_blocked');
    assert.equal(rec1.gateCheckedHeadSha, h1, '首轮失败落 gateCheckedHeadSha=H1');

    // HEAD 未变 + 同报告指纹 → 早退 held，不重跑门禁
    const r2 = await e.run(t, {}, opts);
    assert.equal(r2.stage, 'gate_blocked_held', JSON.stringify(r2));
    assert.equal(r2.deduped, true);
    assert.equal(gateCalls, 1, 'HEAD 未变不得重跑门禁');

    // 同报告指纹下 HEAD 变化（人工补提交修复）→ 不得 held，落回原重判路径重跑门禁
    fs.writeFileSync(path.join(dir, 'fix.txt'), 'manual fix commit\n');
    commitAllGit(dir, 'manual fix commit');
    const h2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.notEqual(h2, h1);
    const r3 = await e.run(t, {}, opts);
    assert.equal(r3.stage, 'gate_failed_blocked', JSON.stringify(r3));
    assert.equal(gateCalls, 2, 'HEAD 变化即使报告指纹不变也必须重跑门禁');
    const rec3 = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t.id];
    assert.equal(rec3.gateCheckedHeadSha, h2, '重判后 gateCheckedHeadSha 更新为 H2');

    // H2 上 HEAD 再次未变 → 恢复 held
    const r4 = await e.run(t, {}, opts);
    assert.equal(r4.stage, 'gate_blocked_held', JSON.stringify(r4));
    assert.equal(gateCalls, 2);
  } finally { e.main.close(); gateAllow = true; }
});

// ── CLI 旗标解析：`--daemon` 无值不得吞掉紧随其后的键值对；未知旗标 / 缺值须抛（入口退 2） ──
test('parseCliArgs: --daemon 后紧跟 --state /x 不丢对，statePath 取 /x', () => {
  const r = parseCliArgs(['--daemon', '--state', '/x']);
  assert.equal(r.daemon, true);
  assert.equal(r.opt.statePath, '/x');
  assert.equal(r.opt.dshDb, DEFAULTS.dshDb, '未给的键保持缺省');
});
test('parseCliArgs: 布尔旗标位置无关，三键任意顺序各取其值', () => {
  const r = parseCliArgs(['--state', '/a', '--daemon', '--dsh-db', '/b', '--console-db', '/c']);
  assert.deepEqual({ daemon: r.daemon, statePath: r.opt.statePath, dshDb: r.opt.dshDb, consoleDb: r.opt.consoleDb },
    { daemon: true, statePath: '/a', dshDb: '/b', consoleDb: '/c' });
  const once = parseCliArgs([]);
  assert.equal(once.daemon, false, '无 --daemon 即单轮');
  assert.equal(once.opt.statePath, DEFAULTS.statePath);
  const explicitOnce = parseCliArgs(['--once', '--state', '/a']);
  assert.equal(explicitOnce.daemon, false, 'README 既有的 --once 单轮自检写法须被收下、不判未知旗标');
  assert.equal(explicitOnce.opt.statePath, '/a');
});
test('parseCliArgs: 旗标缺值与未知旗标抛（CLI 入口按用法错退 2）', () => {
  assert.throws(() => parseCliArgs(['--state']), /缺值/);
  assert.throws(() => parseCliArgs(['--state', '--daemon']), /缺值/, '下一个旗标不是值');
  assert.throws(() => parseCliArgs(['--daemon', '--unknown', 'x']), /未知旗标/);
});

// ── PR 模式前置 · 代码②：PR 步对非 bot/ worktree 跳过（DSH fork 票 agent/<name> 不再卡 pr_publish_pending） ──
// PR-mode pre-flight: skip the PR step when the worktree is not on bot/<name>.

test('PRSKIP syncTicket_worktree在agent分支_PR_MODE_github_门禁pass_不调publisher直接submitted不置pending不告警', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('PRSKIP 测试禁止真实 global fetch'); };
  // 用 bot/ 名建夹具后切到 agent/<name>：模拟 DSH wake() 以 agent/<name> 复活的 fork worktree
  const fx = makePrBridgeGit('lb-prskip-agent-', 'bot/worker-fk');
  execFileSync('git', ['checkout', '-q', '-b', 'agent/worker-fk'], { cwd: fx.dir });
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'psk', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  const e = await makeSyncEnv(opcOntology);
  let pubCalls = 0;
  let gateRuns = 0;
  const pubStub = async () => { pubCalls++; return { ok: false, code: 'SHOULD_NOT_RUN', reason: '非 bot/ 分支绝不可调 publisher' }; };
  const gateWrap = (t, tk, d, o) => { gateRuns++; return runHardGate(t, tk, d, o); };
  try {
    const t0 = { id: 'tk-prskip-1', title: 'PR 步跳过验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-fk' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts }); // 固化 baseHeadSha / targetRepo
    fs.writeFileSync(path.join(fx.dir, 'feat.mjs'), 'export const a = 1;\n');
    commitAllGit(fx.dir, 'worker commit on agent branch');
    const tReady = { ...t0, assignments: [{ id: 'a-fk', state: 'ended', endedAt: '2026-12-30T09:00:00Z', report: { state: 'ready', at: '2026-12-30T09:00:00Z', summary: 'fork 分支上的交付' } }] };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, { gateOpts, runHardGate: gateWrap, publishPullRequest: pubStub, nowMs: () => 1_700_000_000_000 });
    assert.equal(gateRuns, 1, '门禁照常执行');
    assert.equal(pubCalls, 0, `PR 步必须跳过，不得调 publisher（实际 ${pubCalls} 次）`);
    assert.equal(r1.stage, 'submitted', JSON.stringify(r1));
    assert.ok(!r1.code, JSON.stringify(r1));
    const cur = JSON.parse(fs.readFileSync(path.join(e.dir, 'state.json'), 'utf8')).tickets[t0.id];
    assert.notEqual(cur.step, 'pr_publish_pending', '绝不置 pr_publish_pending');
    assert.equal(cur.publishAttempts, undefined, '不得累计 publishAttempts');
    assert.equal(cur.nextPublishAt, undefined, '不得置退避 nextPublishAt');
    assert.ok(!cur.prUrl, '未发布不得写 prUrl');
    assert.ok(e.main.prepare('SELECT count(*) AS n FROM handoff_record').get().n >= 1, '必须走原 submit 路径建 handoff');
    const refs = execFileSync('git', ['-C', fx.bare, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' });
    assert.ok(!refs.includes('worker-fk'), '远端绝不可推任何 worker-fk 分支: ' + refs);
    // 第二轮幂等：仍不调 publisher、不卡退避
    const r2 = await e.run(tReady, { STATION_PR_MODE: 'github' }, { gateOpts, runHardGate: gateWrap, publishPullRequest: pubStub, nowMs: () => 1_700_000_000_000 });
    assert.equal(pubCalls, 0);
    assert.notEqual(r2.stage, 'pr_publish_backoff', JSON.stringify(r2));
    assert.notEqual(r2.stage, 'pr_publish_failed', JSON.stringify(r2));
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('PRSKIP syncTicket_worktree在bot分支_PR_MODE_github_门禁pass_照常调publisher_传branchName_bot_name', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('PRSKIP-BOT 测试禁止真实 global fetch'); };
  const fx = makePrBridgeGit('lb-prskip-bot-', 'bot/worker-bt');
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'pskb', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  const e = await makeSyncEnv(opcOntology);
  const pubArgs = [];
  const pubStub = async (o) => { pubArgs.push(o); return { ok: true, status: 'no_changes', prUrl: null }; };
  try {
    const t0 = { id: 'tk-prskip-2', title: 'PR 步照常执行验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-bt' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'feat.mjs'), 'export const b = 1;\n');
    commitAllGit(fx.dir, 'worker commit on bot branch');
    const tReady = { ...t0, assignments: [{ id: 'a-bt', state: 'ended', endedAt: '2026-12-30T09:00:00Z', report: { state: 'ready', at: '2026-12-30T09:00:00Z', summary: 'bot 分支上的交付' } }] };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, { gateOpts, publishPullRequest: pubStub, nowMs: () => 1_700_000_000_000 });
    assert.equal(pubArgs.length, 1, `bot/ 分支必须调 publisher（实际 ${pubArgs.length} 次）`);
    assert.equal(pubArgs[0].branchName, 'bot/worker-bt');
    assert.equal(r1.stage, 'submitted', JSON.stringify(r1));
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});

test('PRSKIP syncTicket_worktree_detached_HEAD_PR_MODE_github_视为非bot_跳过PR步直接submitted', async () => {
  gateAllow = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('PRSKIP-DET 测试禁止真实 global fetch'); };
  const fx = makePrBridgeGit('lb-prskip-det-', 'bot/worker-dt');
  execFileSync('git', ['checkout', '-q', '--detach'], { cwd: fx.dir });
  const gateProfiles = { timeoutMs: 20000, managedRoots: [fx.root], rules: [{ name: 'pskd', match: fx.dir, commands: [['node', 'check.mjs']] }] };
  const gateOpts = { managedRoots: [fx.root], profiles: gateProfiles, timeoutMs: 20000 };
  const e = await makeSyncEnv(opcOntology);
  let pubCalls = 0;
  const pubStub = async () => { pubCalls++; return { ok: false, code: 'SHOULD_NOT_RUN' }; };
  try {
    const t0 = { id: 'tk-prskip-3', title: 'detached HEAD 跳过验证', createdAt: new Date(Date.now() - 120000).toISOString(), mandate: { actor: { source: 'feishu', id: 'ou_u1' } }, execution: { directory: fx.dir, name: 'worker-dt' } };
    await e.run({ ...t0, assignments: [] }, {}, { gateOpts });
    fs.writeFileSync(path.join(fx.dir, 'feat.mjs'), 'export const d = 1;\n');
    commitAllGit(fx.dir, 'worker commit on detached');
    const tReady = { ...t0, assignments: [{ id: 'a-dt', state: 'ended', endedAt: '2026-12-30T09:00:00Z', report: { state: 'ready', at: '2026-12-30T09:00:00Z', summary: 'detached 交付' } }] };
    const r1 = await e.run(tReady, { STATION_PR_MODE: 'github' }, { gateOpts, publishPullRequest: pubStub, nowMs: () => 1_700_000_000_000 });
    assert.equal(pubCalls, 0, 'detached HEAD 绝不可调 publisher');
    assert.equal(r1.stage, 'submitted', JSON.stringify(r1));
  } finally { e.main.close(); globalThis.fetch = origFetch; gateAllow = true; }
});
