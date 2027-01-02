// apps/channel-dsh/test/bridge-partition.test.mjs · RP-30 P1 桥分区（实例标识 / 按域路由 / 状态隔离 / 落账归属）
// 离线沙箱：临时 s1a 桩写库 + 临时中心库 + 桩 gate + seal 桩；零网络、零生产库写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 隔离：避免模块顶层 require 生产 s1a task-writer；仅用临时目录桩文件
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-partition-'));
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
    return { id, to: status };
  } finally { db.close(); }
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
const { syncTicket, syncAll, normalizeCfg, ticketDomain, DEFAULTS } = await import('../src/ledger-bridge.mjs');

// 桩 gate：放行（与 ledger-bridge 回归套件同口径）
const origGateCheck = ports.gate.check;
let gateAllow = true;
ports.gate.check = async () => ({ allow: gateAllow, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });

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
const sealEvents = () => (fs.existsSync(sealLog) ? fs.readFileSync(sealLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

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

test('P1-1: 双实例 statePath 缺省派生互不相同；显式 cfg / env 覆盖优先；遗留缺省不变', () => {
  const cfgA = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' });
  const cfgB = normalizeCfg({ domainId: 'd2', instanceId: 'inst-b' });
  assert.equal(cfgA.statePath, '/var/lib/sofagent/station-bridge/state.inst-a.json');
  assert.equal(cfgB.statePath, '/var/lib/sofagent/station-bridge/state.inst-b.json');
  assert.notEqual(cfgA.statePath, cfgB.statePath);
  // 显式 cfg.statePath 覆盖派生
  const cfgA2 = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: '/tmp/x/state-a.json' });
  assert.equal(cfgA2.statePath, '/tmp/x/state-a.json');
  // env STATION_BRIDGE_STATE 显式值优先
  const cfgEnv = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' }, { STATION_BRIDGE_STATE: '/env/state.json' });
  assert.equal(cfgEnv.statePath, '/env/state.json');
  // 遗留模式（instanceId 空）缺省 statePath 与改前逐字一致
  const cfgLegacy = normalizeCfg({});
  assert.equal(cfgLegacy.statePath, DEFAULTS.statePath);
  assert.equal(cfgLegacy.instanceId, '');
});

test('P1-1: 非法 instanceId fail-closed 拒绝（不拼路径）；合法 64 字符通过', () => {
  assert.throws(() => normalizeCfg({ instanceId: 'bad/id' }), /invalid instanceId/);
  assert.throws(() => normalizeCfg({ instanceId: '../x' }), /invalid instanceId/);
  assert.throws(() => normalizeCfg({ instanceId: 'a'.repeat(65) }), /invalid instanceId/);
  assert.throws(() => normalizeCfg({ instanceId: 'bad space' }), /invalid instanceId/);
  assert.equal(normalizeCfg({ instanceId: 'a'.repeat(64) }).instanceId, 'a'.repeat(64));
});

test('P1-1: 落账归属按实例——A 实例 object_state.domain_id=A 域且 seal detail.instance=A；B 实例同理', async () => {
  const eA = await makeEnv();
  try {
    const cfgA = { domainId: 'd1', instanceId: 'inst-a', statePath: path.join(eA.dir, 'state-a.json') };
    const tA = ticket('tk-p1-a1', { source: 'feishu', id: 'ou_u1' });
    const rA = await syncTicket(tA, { mainDb: eA.main, ontology, s1aHome: eA.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: eA.s1aHome }, cfg: cfgA });
    assert.ok(['dispatched', 'submitted', 'chat_reply'].includes(rA.stage), `A 票应进入主链，stage=${rA.stage}`);
    assert.equal(rA.instance, 'inst-a', '返回对象带 instance=inst-a');
    const rowA = eA.main.prepare("SELECT domain_id FROM object_state WHERE object_ref = ?").get('/work/tk-p1-a1');
    assert.ok(rowA, 'A 票应落 object_state');
    assert.equal(rowA.domain_id, 'd1', 'A 实例落账 domain_id=本实例域 d1');
    const evA = sealEvents().filter((x) => x.taskId === 'worker-tk-p1-a1');
    assert.ok(evA.length >= 1, 'A 票应有 seal 落链');
    for (const ev of evA) assert.equal(JSON.parse(ev.detail).instance, 'inst-a', `seal detail.instance=inst-a（${ev.subject}）`);
  } finally { eA.main.close(); }

  const eB = await makeEnv();
  try {
    const cfgB = { domainId: 'd2', instanceId: 'inst-b', statePath: path.join(eB.dir, 'state-b.json') };
    const tB = ticket('tk-p1-b1', { source: 'feishu', id: 'ou_u2' });
    const rB = await syncTicket(tB, { mainDb: eB.main, ontology, s1aHome: eB.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: eB.s1aHome }, cfg: cfgB });
    assert.ok(['dispatched', 'submitted', 'chat_reply'].includes(rB.stage), `B 票应进入主链，stage=${rB.stage}`);
    assert.equal(rB.instance, 'inst-b', '返回对象带 instance=inst-b');
    const rowB = eB.main.prepare("SELECT domain_id FROM object_state WHERE object_ref = ?").get('/work/tk-p1-b1');
    assert.ok(rowB, 'B 票应落 object_state');
    assert.equal(rowB.domain_id, 'd2', 'B 实例落账 domain_id=本实例域 d2');
    const evB = sealEvents().filter((x) => x.taskId === 'worker-tk-p1-b1');
    assert.ok(evB.length >= 1, 'B 票应有 seal 落链');
    for (const ev of evB) assert.equal(JSON.parse(ev.detail).instance, 'inst-b', `seal detail.instance=inst-b（${ev.subject}）`);
  } finally { eB.main.close(); }
});

test('P1-2: 分区模式非本域工单不接走、不落账、不发卡；反向同理', async () => {
  const e = await makeEnv();
  try {
    const dshFile = path.join(e.dir, 'dsh.sqlite');
    const dd = new DatabaseSync(dshFile);
    dd.exec('CREATE TABLE ticket (value TEXT)');
    const tA1 = ticket('tk-p1-A1', { source: 'feishu', id: 'ou_u1' }, { domain: 'd1' });
    const tA2 = ticket('tk-p1-A2', { source: 'feishu', id: 'ou_u1' }, { meta: { domainId: 'd1' } });
    const tB1 = ticket('tk-p1-B1', { source: 'feishu', id: 'ou_u2' }, { domain: 'd2' });
    const tB2 = ticket('tk-p1-B2', { source: 'feishu', id: 'ou_u2' }, { mandate: { actor: { source: 'feishu', id: 'ou_u2' }, basis: { scope: { domainId: 'd2' } } } });
    for (const t of [tA1, tA2, tB1, tB2]) dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify(t));
    dd.close();

    const fetchCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (...a) => { fetchCalls.push(a); throw new Error('unit test must not fetch'); };

    // B 实例（域 d2 + inst-b）：只接 B 类，A 类跳过
    const cfgB = { dshDb: dshFile, domainId: 'd2', instanceId: 'inst-b', statePath: path.join(e.dir, 'state-b.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile };
    const outB = await syncAll(cfgB, { deps: { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome } } });
    assert.equal(outB.length, 4);
    const skipA = outB.filter((x) => x.code === 'DOMAIN_NOT_MINE');
    assert.deepEqual(skipA.map((x) => x.ticket).sort(), ['tk-p1-A1', 'tk-p1-A2']);
    for (const x of skipA) { assert.equal(x.stage, 'skipped'); assert.equal(x.instance, 'inst-b'); }
    const ownB = outB.filter((x) => x.code !== 'DOMAIN_NOT_MINE');
    assert.deepEqual(ownB.map((x) => x.ticket).sort(), ['tk-p1-B1', 'tk-p1-B2']);
    // B 游标无 A 类票；无 A 类落账
    const stB = JSON.parse(fs.readFileSync(cfgB.statePath, 'utf8'));
    assert.ok(!('tk-p1-A1' in stB.tickets) && !('tk-p1-A2' in stB.tickets), 'B 游标不记 A 类票');
    const linkedB = e.main.prepare("SELECT DISTINCT dsh_session_id FROM task_link").all().map((x) => x.dsh_session_id);
    assert.ok(linkedB.every((s) => s === 'worker-tk-p1-B1' || s === 'worker-tk-p1-B2'), `B 落账只含本类票：${linkedB.join(',')}`);
    assert.equal(fetchCalls.length, 0, 'B 实例对跳过票零发卡（零网络）');

    // A 实例（域 d1 + inst-a）：反向同理，B 类跳过
    const cfgA = { dshDb: dshFile, domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state-a.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile };
    const outA = await syncAll(cfgA, { deps: { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome } } });
    const skipB = outA.filter((x) => x.code === 'DOMAIN_NOT_MINE');
    assert.deepEqual(skipB.map((x) => x.ticket).sort(), ['tk-p1-B1', 'tk-p1-B2']);
    for (const x of skipB) { assert.equal(x.stage, 'skipped'); assert.equal(x.instance, 'inst-a'); }
    const stA = JSON.parse(fs.readFileSync(cfgA.statePath, 'utf8'));
    assert.ok(!('tk-p1-B1' in stA.tickets) && !('tk-p1-B2' in stA.tickets), 'A 游标不记 B 类票');
    globalThis.fetch = origFetch;
  } finally { e.main.close(); }
});

test('P1-3: 游标损坏走 onCorrupt 备份重置；别实例游标互换不串号（归属校验后丢弃）', async () => {
  const e = await makeEnv();
  try {
    // ① 损坏游标：坏 JSON → .corrupt-* 备份 + 重置空游标
    const stateFile = path.join(e.dir, 'state-a.json');
    fs.writeFileSync(stateFile, '{broken json');
    let corruptHit = 0;
    const t = ticket('tk-p3-corrupt', { source: 'feishu', id: 'ou_u1' });
    await syncTicket(t, {
      mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome },
      cfg: { domainId: 'd1', instanceId: 'inst-a', statePath: stateFile },
      onCorrupt: () => { corruptHit += 1 },
    });
    assert.equal(corruptHit, 1, '损坏游标应触发 onCorrupt');
    assert.ok(fs.readdirSync(e.dir).some((n) => n.startsWith('state-a.json.corrupt-')), '损坏游标应留 .corrupt-* 备份');

    // ② 互换：A 盖戳游标放到 B 路径 → B 视为外来游标重置，不把 A 票记作本实例在办
    const stateA = path.join(e.dir, 'state-a.json');
    const stateB = path.join(e.dir, 'state-b.json');
    const tA = ticket('tk-p3-own-a', { source: 'feishu', id: 'ou_u1' });
    await syncTicket(tA, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg: { domainId: 'd1', instanceId: 'inst-a', statePath: stateA } });
    const stampedA = JSON.parse(fs.readFileSync(stateA, 'utf8'));
    assert.equal(stampedA.instanceId, 'inst-a');
    fs.copyFileSync(stateA, stateB); // A 的游标放到 B 路径

    let corruptB = 0;
    const tB = ticket('tk-p3-own-b', { source: 'feishu', id: 'ou_u2' });
    await syncTicket(tB, {
      mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true,
      s1aEnv: { ...process.env, S1A_HOME: e.s1aHome },
      cfg: { domainId: 'd2', instanceId: 'inst-b', statePath: stateB },
      onCorrupt: () => { corruptB += 1 },
    });
    assert.equal(corruptB, 1, '外来（A 盖戳）游标应触发 onCorrupt 重置');
    const stB = JSON.parse(fs.readFileSync(stateB, 'utf8'));
    assert.equal(stB.instanceId, 'inst-b', 'B 重置后游标盖 inst-b 戳');
    assert.ok(!('tk-p3-own-a' in stB.tickets), 'B 不记 A 票在办');
  } finally { e.main.close(); }
});

test('P1-4: 遗留模式（instanceId 空）返回 / 跳过输出不带 instance 键，形状逐字不变', async () => {
  const e = await makeEnv();
  try {
    const dshFile = path.join(e.dir, 'dsh.sqlite');
    const dd = new DatabaseSync(dshFile);
    dd.exec('CREATE TABLE ticket (value TEXT)');
    dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify(ticket('tk-p1-legacy', { source: 'feishu', id: 'ou_u1' }, { domain: 'd1' })));
    dd.close();
    const out = await syncAll({ dshDb: dshFile, domainId: 'd1', statePath: path.join(e.dir, 'state.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile },
      { deps: { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome } } });
    assert.equal(out.length, 1);
    assert.ok(!('instance' in out[0]), '遗留模式跳过/返回对象不带 instance 键');
    assert.equal(ticketDomain(ticket('x', { source: 'feishu', id: 'ou' })), null, '无显式域标记回落 null（调用方回落 cfg.domainId）');
  } finally { e.main.close(); }
});

test('R1-02: 显式 statePath 以 hasOwnProperty 识别——显式非默认保留，缺省省略才派生；显式共享默认串不被派生路径覆盖', () => {
  // 显式非默认路径保留（不派生）
  const cfgExplicit = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: '/tmp/explicit/state.json' });
  assert.equal(cfgExplicit.statePath, '/tmp/explicit/state.json');
  // 缺省省略 → 派生 state.<instanceId>.json
  const cfgOmit = normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' });
  assert.equal(cfgOmit.statePath, '/var/lib/sofagent/station-bridge/state.inst-a.json');
  // 显式传遗留共享默认串：hasOwnProperty 识别为显式（不落入派生分支）；该共享路径在实例模式由 R1-03 闸拒绝（见 R1-03 用例）
  assert.throws(
    () => normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: DEFAULTS.statePath }),
    /shared legacy state path/,
  );
  // legacy 缺省仍为遗留默认（零偏离）
  assert.equal(normalizeCfg({}).statePath, DEFAULTS.statePath);
});

test('R1-03: 分区实例模式落到遗留共享默认游标路径 fail-closed 抛错；非默认显式路径保留；两实例缺省派生互不相同', () => {
  // env 显式给共享默认路径 + 实例 → 抛
  assert.throws(
    () => normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' }, { STATION_BRIDGE_STATE: DEFAULTS.statePath }),
    /shared legacy state path/,
  );
  // cfg 显式给共享默认路径 + 实例 → 抛
  assert.throws(
    () => normalizeCfg({ domainId: 'd1', instanceId: 'inst-a', statePath: DEFAULTS.statePath }),
    /shared legacy state path/,
  );
  // 抛错消息含 shared legacy state path 与实例名（不拼派生路径）
  let msg = '';
  try { normalizeCfg({ domainId: 'd1', instanceId: 'inst-b' }, { STATION_BRIDGE_STATE: DEFAULTS.statePath }); } catch (e) { msg = e.message; }
  assert.ok(msg.includes('shared legacy state path'), '错误消息含 shared legacy state path');
  assert.ok(msg.includes('inst-b'), '错误消息含实例名 inst-b');
  // env 给非默认显式路径 → 保留
  assert.equal(normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' }, { STATION_BRIDGE_STATE: '/env/state.json' }).statePath, '/env/state.json');
  // 两实例缺省派生互不相同
  assert.notEqual(
    normalizeCfg({ domainId: 'd1', instanceId: 'inst-a' }).statePath,
    normalizeCfg({ domainId: 'd2', instanceId: 'inst-b' }).statePath,
  );
  // legacy 模式 env 共享默认不拦（零偏离）
  assert.equal(normalizeCfg({}, { STATION_BRIDGE_STATE: DEFAULTS.statePath }).statePath, DEFAULTS.statePath);
});

test('R1-04: syncTicket 早退分支分区模式统一带 instance；遗留模式零出现', async () => {
  const e = await makeEnv();
  try {
    // ① 无效票据早退分支：分区模式返回对象带 instance
    const rInvalid = await syncTicket({}, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg: { domainId: 'd1', instanceId: 'inst-a' } });
    assert.equal(rInvalid.stage, 'rejected_invalid_ticket');
    assert.equal(rInvalid.instance, 'inst-a', '无效票据早退分支返回对象带 instance');
    // ② 身份未映射早退分支：分区模式返回对象带 instance
    const tGhost = ticket('tk-r1-04', { source: 'feishu', id: 'ou_ghost' });
    const rGhost = await syncTicket(tGhost, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg: { domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state-a.json') } });
    assert.equal(rGhost.stage, 'rejected_identity');
    assert.equal(rGhost.instance, 'inst-a', '身份未映射早退分支返回对象带 instance');
    // ③ 遗留模式：无效票据返回对象不带 instance 键
    const rLegacy = await syncTicket({}, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg: { domainId: 'd1' } });
    assert.ok(!('instance' in rLegacy), '遗留模式早退返回不带 instance 键');
  } finally { e.main.close(); }
});

test('R1-05: ticketDomain 只认非空白字符串；非字符串/空白标记回落 null（回落本域）；空白 trim 后命中', () => {
  assert.equal(ticketDomain({ domain: 123 }), null, '数字标记视为未标记');
  assert.equal(ticketDomain({ domain: { id: 'd1' } }), null, '对象标记视为未标记');
  assert.equal(ticketDomain({ domain: '  ' }), null, '空白标记视为未标记');
  assert.equal(ticketDomain({ domain: '', meta: { domainId: 'd2' } }), 'd2', '空串回落下一标记');
  assert.equal(ticketDomain({ domain: '  d1  ' }), 'd1', 'trim 后命中本域');
  assert.equal(ticketDomain({ meta: { domainId: '  d2  ' } }), 'd2', 'meta 标记 trim');
  assert.equal(ticketDomain({}), null, '无标记回落 null');
});

test('R1-05: 非字符串域标记在分区模式回落本域，不被误跳过', async () => {
  const e = await makeEnv();
  try {
    const dshFile = path.join(e.dir, 'dsh.sqlite');
    const dd = new DatabaseSync(dshFile);
    dd.exec('CREATE TABLE ticket (value TEXT)');
    // 数字 / 对象 / 空白标记：视为未标记，d1 实例按本域接收，不判 DOMAIN_NOT_MINE
    const tNum = ticket('tk-r1-05-num', { source: 'feishu', id: 'ou_u1' }, { domain: 123 });
    const tObj = ticket('tk-r1-05-obj', { source: 'feishu', id: 'ou_u1' }, { domain: { id: 'd1' } });
    const tBlank = ticket('tk-r1-05-blank', { source: 'feishu', id: 'ou_u1' }, { domain: '  ' });
    for (const t of [tNum, tObj, tBlank]) dd.prepare('INSERT INTO ticket VALUES (?)').run(JSON.stringify(t));
    dd.close();
    const cfg = { dshDb: dshFile, domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state-a.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile };
    const out = await syncAll(cfg, { deps: { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome } } });
    assert.equal(out.length, 3);
    assert.ok(!out.some((x) => x.code === 'DOMAIN_NOT_MINE'), '非字符串/空白标记回落本域，不被跳过');
  } finally { e.main.close(); }
});

test('FIX-2: 分区模式直调 syncTicket(跨域工单) → DOMAIN_NOT_MINE，带 instance，游标/落账/发卡零改动（R1-02 内层域闸）', async () => {
  const e = await makeEnv();
  const origFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (...a) => { fetchCalls.push(a); throw new Error('unit test must not fetch'); };
  try {
    const cfg = { domainId: 'd2', instanceId: 'inst-b', statePath: path.join(e.dir, 'state-b.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile };
    const tCross = ticket('tk-fix2-cross', { source: 'feishu', id: 'ou_u2' }, { domain: 'd1' });
    const r = await syncTicket(tCross, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg });
    assert.equal(r.code, 'DOMAIN_NOT_MINE');
    assert.equal(r.stage, 'skipped');
    assert.equal(r.instance, 'inst-b');
    assert.ok(!fs.existsSync(cfg.statePath), '跨域票未写游标');
    const row = e.main.prepare("SELECT domain_id FROM object_state WHERE object_ref = ?").get('/work/tk-fix2-cross');
    assert.ok(!row, '跨域票未落账');
    assert.equal(fetchCalls.length, 0, '跨域票零发卡（零网络）');
  } finally {
    globalThis.fetch = origFetch;
    e.main.close();
  }
});

test('FIX-2: 无域标记工单直调仍按本域推进（遗留兼容锁定，不被误跳过）', async () => {
  const e = await makeEnv();
  try {
    const cfg = { domainId: 'd1', instanceId: 'inst-a', statePath: path.join(e.dir, 'state-a.json'), s1aHome: e.s1aHome, consoleDb: e.consoleFile, ontology: e.consoleFile };
    const tNone = ticket('tk-fix2-nodomain', { source: 'feishu', id: 'ou_u1' });
    const r = await syncTicket(tNone, { mainDb: e.main, ontology, s1aHome: e.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: e.s1aHome }, cfg });
    assert.ok(['dispatched', 'submitted', 'chat_reply'].includes(r.stage), `无域标记票按本域推进，stage=${r.stage}`);
    assert.equal(r.instance, 'inst-a');
    const row = e.main.prepare("SELECT domain_id FROM object_state WHERE object_ref = ?").get('/work/tk-fix2-nodomain');
    assert.ok(row && row.domain_id === 'd1', '落本域 d1');
  } finally { e.main.close(); }
});
