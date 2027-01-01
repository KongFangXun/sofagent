// apps/console/test/task-http-multihome.test.mjs · RP-30 P3 多 S1A home 路由（域 → home 映射：按域落点 / CRUD 走映射 / 错域 404 不泄露 / fail-closed + 遗留零偏离）
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-multihome-'));
const homeA = path.join(tmp, 'home-a'); const homeB = path.join(tmp, 'home-b'); const homeDef = path.join(tmp, 'home-def');
const stub = path.join(tmp, 'task-writer-stub.cjs');
// 桩 s1a task-writer（不入仓）：语义照邻仓 task-writer.js；S1A_STUB_BUSY=1 时模拟 SQLITE_BUSY（database is locked）
fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite'); const fs = require('node:fs'); const path = require('node:path'); let seq = 0;
const maybeBusy = () => { if (process.env.S1A_STUB_BUSY === '1') { const e = new Error('database is locked'); e.code = 'SQLITE_BUSY'; throw e; } };
// 记录每次 writer 调用收到的 env.S1A_HOME（供断言落点 home 与命中 home 逐字相等；不入仓）
const envLogPath = process.env.S1A_ENV_LOG;
const logEnv = (o) => { try { if (envLogPath) fs.appendFileSync(envLogPath, String(o && o.env && o.env.S1A_HOME != null ? o.env.S1A_HOME : '') + String.fromCharCode(10)); } catch { } };
function open(env) {
  fs.mkdirSync(env.S1A_HOME, { recursive: true }); const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, owner, idempotency_key)); CREATE TABLE IF NOT EXISTS task_event (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, from_status TEXT, to_status TEXT, actor TEXT, reason TEXT);\`);
  return db;
}
const EV = 'INSERT INTO task_event (task_id,from_status,to_status,actor,reason) VALUES (?,?,?,?,?)';
exports.createTask = function (o) { maybeBusy(); logEnv(o); const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey); if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_T_' + String(++seq).padStart(4, '0'); const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    db.prepare(EV).run(id, null, 'pending', o.actor, 'created'); return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, o = {}) { maybeBusy(); logEnv(o); const db = open(o.env);
  try {
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
    if (!row) throw new Error('task not found: ' + id);
    if (row.status === status) throw new Error('same status: ' + id + ' is already ' + status);
    if (['done','failed','cancelled'].includes(row.status)) { const e = new Error('terminal status: ' + id + ' is ' + row.status); e.code = 'TERMINAL_STATUS'; throw e; }
    const ts = new Date().toISOString(); db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, ts, id); db.prepare(EV).run(id, row.status, status, o.actor, o.reason ?? null);
    return { id, from: row.status, to: status, ts };
  } finally { db.close(); }
};
exports.setResult = function (id, result, o = {}) { maybeBusy(); logEnv(o); const db = open(o.env);
  try {
    const payload = typeof result === 'string' ? result : JSON.stringify(result);
    const info = db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(payload, new Date().toISOString(), id);
    if (info.changes !== 1) throw new Error('task not found: ' + id);
    return payload;
  } finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stub;
const envLog = path.join(tmp, 'env-log.txt'); process.env.S1A_ENV_LOG = envLog;
const readEnvLog = () => (fs.existsSync(envLog) ? fs.readFileSync(envLog, 'utf8').split('\n').filter((x) => x !== '') : []);
const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../src/server.mjs');
const { parseS1aHomes, resolveS1aHome, candidateHomes, DEFAULT_S1A_HOME } = await import('../src/s1a-homes.mjs');

const dbFile = path.join(tmp, 'console.db'); const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
const db = openDb(dbFile);
const T0 = '2026-12-30T00:00:00Z';
db.exec(`
  INSERT INTO domain VALUES ('d2','线二','o2','${T0}');
  INSERT INTO domain VALUES ('d3','线三','u3','${T0}');
  INSERT INTO org_node VALUES ('o2','d2','dept','部门2',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u2','d2','user','u2','o2','manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u3','d3','user','u3',NULL,'manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d2','signer','${T0}','admin',NULL);
  INSERT INTO role_grant VALUES ('u3','d3','signer','${T0}','admin',NULL);
  INSERT INTO identity VALUES ('manual','u2','d2','u2','${T0}',NULL);
  INSERT INTO identity VALUES ('manual','u3','d3','u3','${T0}',NULL);
`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['task:write', 'task:read'] }).token;
const u2Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['task:write', 'task:read'] }).token;
const u3Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u3', scope: ['task:write', 'task:read'] }).token;

const srv = createConsoleServer({ db, ontology, s1aHome: homeDef, s1aHomes: { d1: homeA, d2: homeB } }); let base = '';
test.before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(async () => { if (srv.listening) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); } db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function call(method, p, body, token) {
  const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }); return { status: r.status, json: await r.json() };
}
const post = (p, body, token) => call('POST', p, body, token); const get = (p, token) => call('GET', p, undefined, token);
const taskBody = (over = {}) => ({ idempotency_key: 'dsh:k' + Math.random().toString(36).slice(2), domain: 'd1', trigger_id: 'tk-1', payload_digest: 'sha256:' + 'a'.repeat(64), acceptance_when: 'DSH report submitted for human sign', ...over });

function listRows(home) { if (!fs.existsSync(path.join(home, 's1a.db'))) return []; const d = new DatabaseSync(path.join(home, 's1a.db'), { readOnly: true }); try { return d.prepare('SELECT id, owner, tenant_id, domain, status, result FROM tasks ORDER BY id').all(); } finally { d.close(); } }
const rowOf = (home, id) => listRows(home).find((r) => r.id === id) ?? null;

test('P3-1 域 → home 映射：d1 落 homeA、d2 落 homeB、未映射 d3 回落缺省 homeDef', async () => {
  const c1 = await post('/v1/task', taskBody({ domain: 'd1' }), u1Tok); assert.equal(c1.status, 200, JSON.stringify(c1.json));
  const a1 = c1.json.id;
  assert.ok(rowOf(homeA, a1), 'homeA 有 d1 任务'); assert.equal(rowOf(homeB, a1), null, 'homeB 无 d1 任务');
  const c2 = await post('/v1/task', taskBody({ domain: 'd2' }), u2Tok); assert.equal(c2.status, 200, JSON.stringify(c2.json));
  const b1 = c2.json.id;
  assert.equal(rowOf(homeA, b1), null, 'homeA 无 d2 任务'); assert.ok(rowOf(homeB, b1), 'homeB 有 d2 任务');
  const c3 = await post('/v1/task', taskBody({ domain: 'd3' }), u3Tok); assert.equal(c3.status, 200, JSON.stringify(c3.json));
  const d3 = c3.json.id;
  assert.ok(rowOf(homeDef, d3), '未映射域 d3 落缺省 homeDef'); assert.equal(rowOf(homeA, d3), null); assert.equal(rowOf(homeB, d3), null);
  // 不在 myDomains 的域 create 被拒（DOMAIN_MISMATCH）后，两 home 库 + 缺省库均无该任务落库
  const rowsBefore = listRows(homeA).length + listRows(homeB).length + listRows(homeDef).length;
  const rej = await post('/v1/task', taskBody({ domain: 'd1' }), u3Tok);
  assert.equal(rej.status, 403, JSON.stringify(rej.json)); assert.equal(rej.json.error.code, 'DOMAIN_MISMATCH');
  const rowsAfter = listRows(homeA).length + listRows(homeB).length + listRows(homeDef).length;
  assert.equal(rowsAfter, rowsBefore, '域不在授权范围被拒后，三库均无落库');
});

test('P3-2 CRUD 全走映射：A 的 read/transition/result 只改 homeA，B 只改 homeB，不串 home', async () => {
  const cA = await post('/v1/task', taskBody({ domain: 'd1' }), u1Tok); const aId = cA.json.id;
  const envBeforeA = readEnvLog().length;
  const trA = await post(`/v1/task/${aId}/transition`, { to: 'running', reason: 'A 跳转' }, u1Tok); assert.equal(trA.status, 200, JSON.stringify(trA.json));
  const resA = await post(`/v1/task/${aId}/result`, { result: { tag: 'A' } }, u1Tok); assert.equal(resA.status, 200, JSON.stringify(resA.json));
  const envA = readEnvLog().slice(envBeforeA); assert.equal(envA[0], homeA, 'A 的 transition 落点 env.S1A_HOME = homeA'); assert.equal(envA[1], homeA, 'A 的 result 落点 env.S1A_HOME = homeA');
  const gotA = await get(`/v1/task/${aId}`, u1Tok); assert.equal(gotA.status, 200); assert.equal(gotA.json.task.status, 'running'); assert.equal(gotA.json.task.result, JSON.stringify({ tag: 'A' }));
  const ra = rowOf(homeA, aId); assert.ok(ra, 'homeA 行存在'); assert.equal(ra.status, 'running'); assert.equal(ra.result, JSON.stringify({ tag: 'A' }));
  assert.equal(rowOf(homeB, aId), null, 'homeB 无 A 任务行');
  const cB = await post('/v1/task', taskBody({ domain: 'd2' }), u2Tok); const bId = cB.json.id;
  const envBeforeB = readEnvLog().length;
  const trB = await post(`/v1/task/${bId}/transition`, { to: 'running', reason: 'B 跳转' }, u2Tok); assert.equal(trB.status, 200, JSON.stringify(trB.json));
  const resB = await post(`/v1/task/${bId}/result`, { result: { tag: 'B' } }, u2Tok); assert.equal(resB.status, 200, JSON.stringify(resB.json));
  const envB = readEnvLog().slice(envBeforeB); assert.equal(envB[0], homeB, 'B 的 transition 落点 env.S1A_HOME = homeB'); assert.equal(envB[1], homeB, 'B 的 result 落点 env.S1A_HOME = homeB');
  const gotB = await get(`/v1/task/${bId}`, u2Tok); assert.equal(gotB.status, 200);
  const rb = rowOf(homeB, bId); assert.ok(rb, 'homeB 行存在'); assert.equal(rb.status, 'running'); assert.equal(rowOf(homeA, bId), null, 'homeA 无 B 任务行');
});

test('P3-3 错域 / 越权 404 不泄露：B 读 A、越域令牌读写 A、不存在 id 同形 404', async () => {
  const cA = await post('/v1/task', taskBody({ domain: 'd1' }), u1Tok); const aId = cA.json.id;
  const cross = await get(`/v1/task/${aId}`, u2Tok); assert.equal(cross.status, 404); assert.equal(cross.json.error.code, 'NOT_FOUND');
  const missing = await get('/v1/task/ULID_MISSING', u2Tok); assert.equal(missing.status, 404); assert.equal(missing.json.error.code, 'NOT_FOUND');
  assert.equal(cross.json.error.message, missing.json.error.message, '越权与不存在同 message，不泄露存在性');
  const onlyD2Tr = await post(`/v1/task/${aId}/transition`, { to: 'running' }, u2Tok); assert.equal(onlyD2Tr.status, 404); assert.equal(onlyD2Tr.json.error.code, 'NOT_FOUND');
  const onlyD2Res = await post(`/v1/task/${aId}/result`, { result: { x: 1 } }, u2Tok); assert.equal(onlyD2Res.status, 404); assert.equal(onlyD2Res.json.error.code, 'NOT_FOUND');
  assert.equal(onlyD2Tr.json.error.message, missing.json.error.message, 'transition 跨域 404 message 与「任务不存在」逐字相等');
  assert.equal(onlyD2Res.json.error.message, missing.json.error.message, 'result 跨域 404 message 与「任务不存在」逐字相等');
});

test('P3-5 multihome 拓扑：首候选 home busy 立即 503 STATE_CONFLICT retryable:true，不回落 404、不继续搜后续 home', async () => {
  const cA = await post('/v1/task', taskBody({ domain: 'd1' }), u1Tok); const aId = cA.json.id;
  const before = await get(`/v1/task/${aId}`, u1Tok); assert.equal(before.status, 200, JSON.stringify(before.json));
  // 首候选 homeA 持 EXCLUSIVE 锁：readTaskRow 读回 busy → locateTask 立即返回 busy，不继续搜 homeDef
  const lk = new DatabaseSync(path.join(homeA, 's1a.db')); lk.exec('BEGIN EXCLUSIVE');
  try {
    const busy = await get(`/v1/task/${aId}`, u1Tok);
    assert.equal(busy.status, 503, JSON.stringify(busy.json));
    assert.equal(busy.json.error.code, 'STATE_CONFLICT');
    assert.equal(busy.json.error.retryable, true);
    const miss = await get('/v1/task/ULID_MISSING', u1Tok);
    assert.equal(miss.status, 503, JSON.stringify(miss.json));
    assert.equal(miss.json.error.code, 'STATE_CONFLICT');
    assert.equal(miss.json.error.retryable, true);
  } finally { lk.exec('ROLLBACK'); lk.close(); }
  const after = await get(`/v1/task/${aId}`, u1Tok); assert.equal(after.status, 200, JSON.stringify(after.json));
});

test('P3-4a 配置 fail-closed：坏 JSON / 相对路径 / 空值 / NUL / 控制字符 / 非字符串 / 数组 抛错；null 与 undefined 直通空 Map', () => {
  assert.throws(() => parseS1aHomes('{not-json'), /SOFAGENT_S1A_HOMES/);
  assert.throws(() => parseS1aHomes({ d1: 'relative/path' }), /绝对路径/);
  assert.throws(() => parseS1aHomes({ d1: '  ' }), /空串/);
  assert.throws(() => parseS1aHomes({ d1: '/var/s1a\0x' }), /控制字符/);
  assert.throws(() => parseS1aHomes({ d1: 7 }), /字符串/);
  assert.throws(() => parseS1aHomes([['d1', '/x']]), /JSON 对象/);
  assert.deepEqual([...parseS1aHomes(null).keys()], []);
  assert.deepEqual([...parseS1aHomes(undefined).keys()], []);
  const m = parseS1aHomes({ d1: '/var/lib/s1a-a', d2: '/var/lib/s1a-b' });
  assert.equal(m.get('d1'), '/var/lib/s1a-a'); assert.equal(m.get('d2'), '/var/lib/s1a-b');
  // Map 输入与 plain object 同一套 fail-closed 校验（R1-01）：非法值抛错，合法值落 Map
  assert.throws(() => parseS1aHomes(new Map([['d1', 'relative/path']])), /绝对路径/);
  assert.throws(() => parseS1aHomes(new Map([['d1', 7]])), /字符串/);
  assert.equal(parseS1aHomes(new Map([['d1', '/var/lib/s1a-a']])).get('d1'), '/var/lib/s1a-a');
  // trim 后重复域键抛错（R1-02）：plain object 与 Map 同规则，不静默 last-wins
  assert.throws(() => parseS1aHomes({ 'd1 ': '/b', d1: '/a' }), /域键重复/);
  assert.throws(() => parseS1aHomes(new Map([['d1', '/a'], ['d1 ', '/b']])), /域键重复/);
  // 尾斜杠归一（R1-05）：normalize + 去尾斜杠，根 / 保留
  assert.equal(parseS1aHomes({ d1: '/var/lib/s1a-a/' }).get('d1'), '/var/lib/s1a-a');
  assert.equal(parseS1aHomes({ d1: '/' }).get('d1'), '/');
});

test('P3-4b resolveS1aHome 回落链：映射命中 → 映射 home；未映射 → cfg s1aHome → env.SOFAGENT_S1A_HOME → env.S1A_HOME → DEFAULT_S1A_HOME', () => {
  const opts = { s1aHome: '/cfg/home', s1aHomes: { d1: '/map/a' }, env: { SOFAGENT_S1A_HOME: '/env/a', S1A_HOME: '/env/b' } };
  assert.equal(resolveS1aHome('d1', opts), '/map/a');
  assert.equal(resolveS1aHome('d2', opts), '/cfg/home');
  assert.equal(resolveS1aHome('d2', { s1aHome: null, s1aHomes: null, env: { SOFAGENT_S1A_HOME: '/env/a' } }), '/env/a');
  assert.equal(resolveS1aHome('d2', { s1aHome: null, s1aHomes: null, env: { S1A_HOME: '/env/b' } }), '/env/b');
  assert.equal(resolveS1aHome('d2', { s1aHome: null, s1aHomes: null, env: {} }), DEFAULT_S1A_HOME);
  assert.equal(resolveS1aHome('', opts), '/cfg/home');
  // 显式空映射 = 未配置（R1-03）：空对象 / 空 Map / JSON "{}" 继续读 env 映射；非空显式仍优先于 env
  assert.equal(resolveS1aHome('d1', { s1aHome: null, s1aHomes: {}, env: { SOFAGENT_S1A_HOMES: JSON.stringify({ d1: '/env/home' }) } }), '/env/home');
  assert.equal(resolveS1aHome('d1', { s1aHome: null, s1aHomes: new Map(), env: { SOFAGENT_S1A_HOMES: JSON.stringify({ d1: '/env/home' }) } }), '/env/home');
  assert.equal(resolveS1aHome('d1', { s1aHome: null, s1aHomes: '{}', env: { SOFAGENT_S1A_HOMES: JSON.stringify({ d1: '/env/home' }) } }), '/env/home');
  assert.equal(resolveS1aHome('d1', { s1aHome: null, s1aHomes: { d1: '/explicit' }, env: { SOFAGENT_S1A_HOMES: JSON.stringify({ d1: '/env/home' }) } }), '/explicit');
});

test('P3-4c candidateHomes：排序去重、追加缺省 home；空域集 / 未映射域只回落缺省', () => {
  const opts = { s1aHome: '/cfg/home', s1aHomes: { d1: '/map/a', d2: '/map/b' } };
  assert.deepEqual(candidateHomes(['d2', 'd1', 'd2'], opts), ['/map/a', '/map/b', '/cfg/home']);
  assert.deepEqual(candidateHomes([], opts), ['/cfg/home']);
  assert.deepEqual(candidateHomes(['nope'], { s1aHome: '/cfg/home', s1aHomes: null, env: {} }), ['/cfg/home']);
  // 归一化去重（R1-05）：尾斜杠 / 缺省 home 归一后视为同一候选，不重复入列
  assert.deepEqual(candidateHomes(['d1', 'd2'], { s1aHome: '/a/', s1aHomes: { d1: '/a', d2: '/a/' }, env: {} }), ['/a']);
});

test('P3-4d 遗留零偏离：无 s1aHomes 且 env 未设 → 全部落缺省 homeDef，不探 homeA/homeB', async () => {
  const srvLegacy = createConsoleServer({ db, ontology, s1aHome: homeDef });
  await new Promise((r) => srvLegacy.listen(0, '127.0.0.1', r));
  try {
    const baseLeg = `http://127.0.0.1:${srvLegacy.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${u1Tok}` };
    const r = await fetch(baseLeg + '/v1/task', { method: 'POST', headers, body: JSON.stringify(taskBody({ domain: 'd1' })) });
    const c = { status: r.status, json: await r.json() };
    assert.equal(c.status, 200, JSON.stringify(c.json));
    assert.ok(rowOf(homeDef, c.json.id), '遗留配置下 d1 落缺省 homeDef');
    assert.equal(rowOf(homeA, c.json.id), null); assert.equal(rowOf(homeB, c.json.id), null);
  } finally { if (srvLegacy.listening) { await new Promise((r) => srvLegacy.close(r)); srvLegacy.closeAllConnections?.(); } }
});
