// apps/console/test/rp30-sandbox-replay.test.mjs · RP-30 P4 沙箱双实例端到端回放（离线：本地 mock 飞书 + 桩 gate + 桩 seal + 桩 s1a writer；零外网、零生产库）
// 拓扑（同机双实例）：实例 A（inst-a / d-a / home …/s1a-a）、实例 B（inst-b / d-b / home …/s1a-b）；
// 一套中心 Console（createConsoleServer({ db, ontology, s1aHomes })），两套独立 s1a home sqlite（桩 writer 现建）。
// 链路：工单分区判定 → 任务按域落 home → transition → 协同板三表落账（domain_id 正确）→ 审批卡按域投递 → seal 记链 → 两段幂等重放（seal 链只 +1、notify 同 message_id）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.STATION_COLLAB_ENABLED = '1';

// 沙箱根：/tmp/rp30-sandbox/mkdtemp 后缀目录（用完保留作证据；脚本不清理该目录）
fs.mkdirSync('/tmp/rp30-sandbox/', { recursive: true });
const sandbox = fs.mkdtempSync(path.join('/tmp/rp30-sandbox/', 'rp30-'));
const homeA = path.join(sandbox, 's1a-a');
const homeB = path.join(sandbox, 's1a-b');
fs.mkdirSync(homeA, { recursive: true });
fs.mkdirSync(homeB, { recursive: true });

// 桩 s1a task-writer（不入仓）：语义照 multihome 既有桩；记录每次调用收到的 env.S1A_HOME，供断言落点
const stub = path.join(sandbox, 'task-writer-stub.cjs');
fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite'); const fs = require('node:fs'); const path = require('node:path'); let seq = 0;
function open(env) {
  fs.mkdirSync(env.S1A_HOME, { recursive: true }); const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, owner, idempotency_key)); CREATE TABLE IF NOT EXISTS task_event (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, from_status TEXT, to_status TEXT, actor TEXT, reason TEXT);\`);
  return db;
}
exports.createTask = function (o) { const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey); if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_T_' + String(++seq).padStart(4, '0'); const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    db.prepare('INSERT INTO task_event (task_id,from_status,to_status,actor,reason) VALUES (?,?,?,?,?)').run(id, null, 'pending', o.actor, 'created');
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, o = {}) { const db = open(o.env);
  try {
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(id); if (!row) throw new Error('task not found: ' + id);
    const ts = new Date().toISOString(); db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, ts, id);
    db.prepare('INSERT INTO task_event (task_id,from_status,to_status,actor,reason) VALUES (?,?,?,?,?)').run(id, row.status, status, o.actor, o.reason ?? null);
    return { id, from: row.status, to: status, ts };
  } finally { db.close(); }
};
exports.setResult = function (id, result, o = {}) { const db = open(o.env);
  try { const payload = typeof result === 'string' ? result : JSON.stringify(result);
    const info = db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(payload, new Date().toISOString(), id);
    if (info.changes !== 1) throw new Error('task not found: ' + id); return payload;
  } finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stub;

// 桩 seal（不入仓）：记录 --event JSON；seq 为链条数
const sealLog = path.join(sandbox, 'seal.log');
const sealStubJs = path.join(sandbox, 'seal-stub.cjs');
fs.writeFileSync(sealStubJs, `
const fs=require('node:fs'); const a=process.argv.slice(2); const ev=a[a.indexOf('--event')+1];
fs.appendFileSync(${JSON.stringify(sealLog)}, ev + '\\n');
const n=fs.readFileSync(${JSON.stringify(sealLog)},'utf8').trim().split('\\n').length;
process.stdout.write(JSON.stringify({ok:true,seq:n})+'\\n');
`);
const sealBin = path.join(sandbox, 'seal-stub');
fs.writeFileSync(sealBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sealStubJs)} "$@"\n`, { mode: 0o755 });
fs.chmodSync(sealBin, 0o755);
process.env.SOFAGENT_SEAL_BIN = sealBin;
process.env.SOFAGENT_SEAL_CWD = sandbox;
process.env.SOFAGENT_SEAL_EXPECT_DIR = path.join(sandbox, 'expect');

// 本地 mock：飞书（FEISHU_BASE）+ 出域 Gate（/egress）；不触真实外网
const msgCalls = []; let feishuSeq = 0;
const feishuSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) return send({ code: 0, tenant_access_token: 't-mock-token' });
    if (req.url.startsWith('/open-apis/im/v1/messages')) { msgCalls.push(JSON.parse(b)); feishuSeq += 1; return send({ code: 0, data: { message_id: 'om_mock_' + feishuSeq } }); }
    if (req.url.startsWith('/open-apis/im/v1/chats/')) return send({ code: 0, data: { chat_mode: 'p2p' } });
    res.writeHead(404); res.end('{}');
  });
});
const gateSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ band: 'local', text: '', trace_id: 't-mock', seal: { recorded: false }, reasons: [] })); }); });
await new Promise((r) => feishuSrv.listen(0, '127.0.0.1', r));
await new Promise((r) => gateSrv.listen(0, '127.0.0.1', r));
Object.assign(process.env, {
  FEISHU_APP_ID: 'app-test', FEISHU_APP_SECRET: 'sec-test',
  FEISHU_BASE: `http://127.0.0.1:${feishuSrv.address().port}`,
  SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${gateSrv.address().port}`,
});

const { openDb } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
const { createConsoleServer } = await import('../src/server.mjs');
const { normalizeCfg, ticketDomain } = await import('../../channel-dsh/src/ledger-bridge.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');

const dbFile = path.join(sandbox, 'console.db');
const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
assert.equal(seeded.status, 0, seeded.stderr);
const migrated = spawnSync(process.execPath, [path.join(REPO, 'apps/db/migrate.mjs'), '--db', dbFile, '--json'], { cwd: REPO, env: process.env, encoding: 'utf8' });
assert.equal(migrated.status, 0, migrated.stderr);
const db = openDb(dbFile);
ensureCollabSchema(db);

const T0 = '2026-12-30T00:00:00Z';
// 跨域双绑身份先于 T0 落库（无域参解析按 created_at 最早取胜，见 R5 敏感度断言）
const T0E = '2026-12-29T23:59:59Z';
// 实例 A：d-a / aA；实例 B：d-b / bB。seed 既有 d1/u1/o1 不被本链路使用。
db.exec(`
  INSERT INTO domain VALUES ('d-a','实例A域','oA','${T0}');
  INSERT INTO domain VALUES ('d-b','实例B域','oB','${T0}');
  INSERT INTO org_node VALUES ('oA','d-a','dept','A部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('oB','d-b','dept','B部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('aA','d-a','user','A人','oA','manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('bB','d-b','user','B人','oB','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('aA','d-a','signer','${T0}','admin',NULL);
  INSERT INTO role_grant VALUES ('bB','d-b','signer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','aA','d-a','aA','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','bB','d-b','bB','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_a','d-a','aA','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_b','d-b','bB','${T0}',NULL);
  -- 同 org 跨域双绑 feishu identity：aA 另绑 d-b 的 ou_a2、bB 另绑 d-a 的 ou_b2（im_userid 不同），
  -- 使 R5 接收人断言对「resolveFeishuReceive 去域参」变异敏感（无域参解析会落到他域那条）
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_a2','d-b','aA','${T0E}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_b2','d-a','bB','${T0E}',NULL);
`);

const SCOPE = ['task:write', 'task:read', 'board:read', 'board:write', 'handoff:write', 'seal:write'];
const tokA = issueScopedToken(db, { im_source: 'manual', im_userid: 'aA', scope: SCOPE }).token;
const tokB = issueScopedToken(db, { im_source: 'manual', im_userid: 'bB', scope: SCOPE }).token;

const ontology = loadOntology(path.join(sandbox, 'export.json'));
const srv = createConsoleServer({ db, ontology, s1aHome: null, s1aHomes: { 'd-a': homeA, 'd-b': homeB } });
let base = '';
test.before(async () => { await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(async () => {
  for (const s of [srv, feishuSrv, gateSrv]) { if (s.listening) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } }
  try { db.close(); } catch { /* closed */ }
});

async function call(method, p, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  return { status: r.status, json: await r.json() };
}
const post = (p, body, token) => call('POST', p, body, token);
const get = (p, token) => call('GET', p, undefined, token);

function s1aRows(home, sql, ...p) {
  const file = path.join(home, 's1a.db');
  if (!fs.existsSync(file)) return [];
  const d = new DatabaseSync(file, { readOnly: true });
  try { return d.prepare(sql).all(...p); } finally { d.close(); }
}
function boardRows(sql, ...p) {
  const d = new DatabaseSync(dbFile, { readOnly: true });
  try { return d.prepare(sql).all(...p); } finally { d.close(); }
}
const sealCount = () => (fs.existsSync(sealLog) ? fs.readFileSync(sealLog, 'utf8').trim().split('\n').filter(Boolean).length : 0);

// 工单夹具：A 域工单 / B 域工单（域标记口径同 ledger-bridge ticketDomain）
const ticketA = { id: 'tk-replay-a', title: 'A 工单', domain: 'd-a', mandate: { actor: { source: 'feishu', id: 'ou_a' }, basis: { scope: {} } }, execution: { directory: '/work/tk-replay-a' } };
const ticketB = { id: 'tk-replay-b', title: 'B 工单', domain: 'd-b', mandate: { actor: { source: 'feishu', id: 'ou_b' }, basis: { scope: {} } }, execution: { directory: '/work/tk-replay-b' } };

// 桥分区判定（与 ledger-bridge.syncAll 同一条件：分区模式下 td 非空且 ≠ 本域 → DOMAIN_NOT_MINE）
function partitionDecision(ticket, cfg) {
  const td = ticketDomain(ticket);
  if (cfg.instanceId && td !== null && td !== cfg.domainId) return 'DOMAIN_NOT_MINE';
  return 'MINE';
}
const cfgA = normalizeCfg({ domainId: 'd-a', instanceId: 'inst-a' });
const cfgB = normalizeCfg({ domainId: 'd-b', instanceId: 'inst-b' });

test('R1 工单分区：A 实例只接 d-a 工单、B 实例跳过 d-a；反向同理；两实例游标路径互不相同', () => {
  assert.equal(partitionDecision(ticketA, cfgA), 'MINE');
  assert.equal(partitionDecision(ticketA, cfgB), 'DOMAIN_NOT_MINE');
  assert.equal(partitionDecision(ticketB, cfgB), 'MINE');
  assert.equal(partitionDecision(ticketB, cfgA), 'DOMAIN_NOT_MINE');
  assert.notEqual(cfgA.statePath, cfgB.statePath);
  assert.equal(cfgA.instanceId, 'inst-a');
  assert.equal(cfgB.instanceId, 'inst-b');
});

const taskBody = (over = {}) => ({
  idempotency_key: 'dsh:k' + crypto.randomBytes(6).toString('hex'),
  domain: 'd-a', trigger_id: 'tk-replay-a', payload_digest: 'sha256:' + 'a'.repeat(64),
  acceptance_when: 'DSH report submitted for human sign', ...over,
});

let taskA = null; let taskB = null;

test('R2 任务按域落 home：d-a 落 homeA、d-b 落 homeB；跨域不串 home', async () => {
  const cA = await post('/v1/task', taskBody({ domain: 'd-a', trigger_id: 'tk-replay-a' }), tokA);
  assert.equal(cA.status, 200, JSON.stringify(cA.json));
  taskA = cA.json.id;
  assert.ok(s1aRows(homeA, 'SELECT id FROM tasks WHERE id = ?', taskA).length, 'homeA 有 d-a 任务');
  assert.equal(s1aRows(homeB, 'SELECT id FROM tasks WHERE id = ?', taskA).length, 0, 'homeB 无 d-a 任务');

  const cB = await post('/v1/task', taskBody({ domain: 'd-b', trigger_id: 'tk-replay-b' }), tokB);
  assert.equal(cB.status, 200, JSON.stringify(cB.json));
  taskB = cB.json.id;
  assert.ok(s1aRows(homeB, 'SELECT id FROM tasks WHERE id = ?', taskB).length, 'homeB 有 d-b 任务');
  assert.equal(s1aRows(homeA, 'SELECT id FROM tasks WHERE id = ?', taskB).length, 0, 'homeA 无 d-b 任务');
});

test('R3 transition：A/B 各自任务只在本域 home 跳转 running', async () => {
  const trA = await post(`/v1/task/${taskA}/transition`, { to: 'running', reason: 'A 首跳' }, tokA);
  assert.equal(trA.status, 200, JSON.stringify(trA.json));
  assert.equal(trA.json.to, 'running');
  const trB = await post(`/v1/task/${taskB}/transition`, { to: 'running', reason: 'B 首跳' }, tokB);
  assert.equal(trB.status, 200, JSON.stringify(trB.json));
  assert.equal(trB.json.to, 'running');
  assert.equal(s1aRows(homeA, 'SELECT status FROM tasks WHERE id = ?', taskA)[0].status, 'running');
  assert.equal(s1aRows(homeB, 'SELECT status FROM tasks WHERE id = ?', taskB)[0].status, 'running');
});

test('R4 协同板三表落账：announce / notes / tasks 各按域写入，domain_id 与令牌域一致', async () => {
  const aAnn = await post('/v1/board/announce', { domain: 'd-a', title: 'A 公告', body: 'A 域公告内容' }, tokA);
  assert.equal(aAnn.status, 200, JSON.stringify(aAnn.json));
  const bAnn = await post('/v1/board/announce', { domain: 'd-b', title: 'B 公告', body: 'B 域公告内容' }, tokB);
  assert.equal(bAnn.status, 200, JSON.stringify(bAnn.json));

  const aNote = await post('/v1/board/notes', { domain: 'd-a', body: 'A 域笔记' }, tokA);
  assert.equal(aNote.status, 200, JSON.stringify(aNote.json));
  const bNote = await post('/v1/board/notes', { domain: 'd-b', body: 'B 域笔记' }, tokB);
  assert.equal(bNote.status, 200, JSON.stringify(bNote.json));

  const aTask = await post('/v1/board/tasks', { domain: 'd-a', title: 'A 板任务', body: 'A' }, tokA);
  assert.equal(aTask.status, 200, JSON.stringify(aTask.json));
  const bTask = await post('/v1/board/tasks', { domain: 'd-b', title: 'B 板任务', body: 'B' }, tokB);
  assert.equal(bTask.status, 200, JSON.stringify(bTask.json));

  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_announce WHERE domain_id = ?', 'd-a')[0].n, 1);
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_announce WHERE domain_id = ?', 'd-b')[0].n, 1);
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_notes WHERE domain_id = ?', 'd-a')[0].n, 1);
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_notes WHERE domain_id = ?', 'd-b')[0].n, 1);
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_tasks WHERE domain_id = ?', 'd-a')[0].n, 1);
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_tasks WHERE domain_id = ?', 'd-b')[0].n, 1);
});

// 审批夹具：两域各一条未决待签（signer = 本域 org；任务 ID 由 R2 产生，故在 R5 内落库）
const addApproval = (id, seq, domain, signer, targetId) => {
  db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before) VALUES (?,?,?,'sign','task',?,?,?,?,NULL,NULL,'sha256:z',?)")
    .run(id, seq, domain, targetId, signer, T0, '待签', 100 + seq);
};

test('R5 审批卡按域投递：同 org 跨域双绑下本域 feishu 收件人收到 1 条；跨域令牌不可见本域单', async () => {
  addApproval('ap_replay_a_aaaaaaaa', 401, 'd-a', 'aA', taskA);
  addApproval('ap_replay_b_bbbbbbbbbb', 402, 'd-b', 'bB', taskB);
  // 交接记录（object_state + handoff_record）：审批卡按 approval.target_id 回 JOIN 取 object_ref，缺则 ANCHOR_NOT_FOUND
  const addHop = (ref, domain, taskId, org, seq) => {
    db.prepare("INSERT OR IGNORE INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(ref, domain, 'ticket', 'submitted', 1, 'org', org, T0);
    db.prepare("INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref, verdict, reason_code, summary, rule_digest, version_before, version_after, state_before, state_after, dispatched_at, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('hop-replay-' + seq, seq, domain, taskId, ref, 'org', org, 'org', org, 'pass', null, '提交签字', 'digest', 0, 1, 'misrouted', 'submitted', T0, T0);
  };
  addHop('obj-replay-a', 'd-a', taskA, 'aA', 401);
  addHop('obj-replay-b', 'd-b', taskB, 'bB', 402);
  const before = msgCalls.length;
  const firstA = await post('/v1/approval/ap_replay_a_aaaaaaaa/notify', { request_id: 'notify:ap_replay_a_aaaaaaaa:self' }, tokA);
  assert.equal(firstA.status, 200, JSON.stringify(firstA.json));
  assert.equal(firstA.json.ok, true);
  assert.equal(msgCalls.length, before + 1, 'A 域首调只发一张卡');
  assert.equal(msgCalls.at(-1).receive_id, 'ou_a');
  assert.notEqual(msgCalls.at(-1).receive_id, 'ou_b');
  assert.notEqual(msgCalls.at(-1).receive_id, 'ou_a2');

  // B 域令牌投递 A 域单 → 403 DOMAIN_MISMATCH（不泄露存在性）
  const cross = await post('/v1/approval/ap_replay_a_aaaaaaaa/notify', { request_id: 'notify:ap_replay_a_aaaaaaaa:self-2' }, tokB);
  assert.equal(cross.status, 403, JSON.stringify(cross.json));
  assert.equal(cross.json.error.code, 'DOMAIN_MISMATCH');
  assert.equal(msgCalls.length, before + 1, '跨域不发卡');

  const firstB = await post('/v1/approval/ap_replay_b_bbbbbbbbbb/notify', { request_id: 'notify:ap_replay_b_bbbbbbbbbb:self' }, tokB);
  assert.equal(firstB.status, 200, JSON.stringify(firstB.json));
  assert.equal(msgCalls.at(-1).receive_id, 'ou_b');
  assert.notEqual(msgCalls.at(-1).receive_id, 'ou_b2');
});

test('R6 幂等重放：notify 同 request_id 重放回同一 message_id，不二次发卡；seal 同 request_id 重放链只 +1', async () => {
  // 先建会话锚 task_link（桥落库环节在本沙箱以中心库直插代替，模拟桥侧已落账）
  db.prepare('INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at, ended_at) VALUES (?,?,?,?,?,?,NULL)')
    .run('worker-tk-replay-a', 'd-a', 'bd1', '/work/tk-replay-a', 'sofagent', T0);
  db.prepare('INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at) VALUES (?,?,?,?)')
    .run('worker-tk-replay-a', 'd-a', taskA, T0);
  db.prepare('INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at, ended_at) VALUES (?,?,?,?,?,?,NULL)')
    .run('worker-tk-replay-b', 'd-b', 'bd2', '/work/tk-replay-b', 'sofagent', T0);
  db.prepare('INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at) VALUES (?,?,?,?)')
    .run('worker-tk-replay-b', 'd-b', taskB, T0);

  // notify 重放：同 request_id 回到首调 message_id，replayed:true，msgCalls 不增长
  const nBefore = msgCalls.length;
  const replayA = await post('/v1/approval/ap_replay_a_aaaaaaaa/notify', { request_id: 'notify:ap_replay_a_aaaaaaaa:self' }, tokA);
  assert.equal(replayA.status, 200, JSON.stringify(replayA.json));
  assert.equal(replayA.json.replayed, true);
  assert.equal(typeof replayA.json.message_id, 'string');
  assert.equal(msgCalls.length, nBefore, 'notify 重放不二次发卡');

  // seal 首调 + 重放
  const sealBodyA = {
    subject: 'handoff_submitted', verdict: 'pass', taskId: 'worker-tk-replay-a',
 detail: { ticket_id: 'tk-replay-a', task_id: taskA, approvalHash: 'a'.repeat(64) },
    request_id: 'seal:dsh:inst-a:d-a:tk-replay-a:handoff_submitted:' + crypto.createHash('sha256').update(JSON.stringify({ ticket_id: 'tk-replay-a', task_id: taskA, approvalHash: 'a'.repeat(64) })).digest('hex').slice(0, 16),
  };
  const sealBefore = sealCount();
  const sFirst = await post('/v1/seal/event', sealBodyA, tokA);
  assert.equal(sFirst.status, 200, JSON.stringify(sFirst.json));
  assert.equal(sFirst.json.ok, true);
  const seqA = sFirst.json.seq;
  const sReplay = await post('/v1/seal/event', sealBodyA, tokA);
  assert.equal(sReplay.status, 200, JSON.stringify(sReplay.json));
  assert.equal(sReplay.json.seq, seqA);
  assert.equal(sReplay.json.replayed, true);
  assert.equal(sealCount(), sealBefore + 1, 'seal 重放不二次落链');

  // B 域 seal 落链并按域归属
  const sealBodyB = {
    subject: 'handoff_submitted', verdict: 'pass', taskId: 'worker-tk-replay-b',
 detail: { ticket_id: 'tk-replay-b', task_id: taskB, approvalHash: 'b'.repeat(64) },
    request_id: 'seal:dsh:inst-b:d-b:tk-replay-b:handoff_submitted:' + crypto.createHash('sha256').update(JSON.stringify({ ticket_id: 'tk-replay-b', task_id: taskB, approvalHash: 'b'.repeat(64) })).digest('hex').slice(0, 16),
  };
  const sB = await post('/v1/seal/event', sealBodyB, tokB);
  assert.equal(sB.status, 200, JSON.stringify(sB.json));
  assert.equal(sB.json.ok, true);
});

// bus 读数：沙箱内未起 lark-cli event bus，无 PushDropOldest / DroppedCount 可读 → not-measured（不伪造 0）
function readBus() {
  return { status: 'not-measured', reason: '沙箱未起 lark-cli event bus，无 PushDropOldest / DroppedCount 读数；不在本沙箱伪造 0' };
}
test('R7 bus 读数：无 event bus 时如实记 not-measured', () => {
  const bus = readBus();
  assert.equal(bus.status, 'not-measured');
  assert.ok(bus.reason.includes('event bus'));
});
