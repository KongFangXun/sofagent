// apps/console/test/task-http.test.mjs · RP27-P2 s1a 任务写口/读口 HTTP 面（scope / actor+tenant+id / 无幂等缓存 / 错误映射 / 并发写忙→503）
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-task-http-')); const s1aHome = path.join(tmp, 's1a'); const stub = path.join(tmp, 'task-writer-stub.cjs');
// 桩 s1a task-writer（不入仓）：语义照邻仓 sofagent-s1a 的 src/task-writer.js；S1A_STUB_BUSY=1 时模拟 SQLITE_BUSY（database is locked）
fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite'); const fs = require('node:fs'); const path = require('node:path'); let seq = 0;
const maybeBusy = () => { if (process.env.S1A_STUB_BUSY === '1') { const e = new Error('database is locked'); e.code = 'SQLITE_BUSY'; throw e; } };
function open(env) {
  fs.mkdirSync(env.S1A_HOME, { recursive: true }); const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','awaiting_human','awaiting_decision','blocked','done','failed','cancelled','delegated')), domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, owner, idempotency_key)); CREATE TABLE IF NOT EXISTS task_event (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, from_status TEXT, to_status TEXT, actor TEXT, reason TEXT);\`);
  return db;
}
const EV = 'INSERT INTO task_event (task_id,from_status,to_status,actor,reason) VALUES (?,?,?,?,?)';
exports.createTask = function (o) { maybeBusy(); const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey); if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_T_' + String(++seq).padStart(4, '0'); const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    db.prepare(EV).run(id, null, 'pending', o.actor, 'created'); return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, o = {}) { maybeBusy(); const db = open(o.env);
  try {
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
    if (!row) throw new Error('task not found: ' + id);
    if (row.status === status) throw new Error('same status: ' + id + ' is already ' + status);
    if (['done','failed','cancelled'].includes(row.status)) { const e = new Error('terminal status: ' + id + ' is ' + row.status); e.code = 'TERMINAL_STATUS'; throw e; }
    const ts = new Date().toISOString(); db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, ts, id); db.prepare(EV).run(id, row.status, status, o.actor, o.reason ?? null);
    return { id, from: row.status, to: status, ts };
  } finally { db.close(); }
};
exports.setResult = function (id, result, o = {}) { maybeBusy(); const db = open(o.env);
  try {
    const payload = typeof result === 'string' ? result : JSON.stringify(result);
    const info = db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(payload, new Date().toISOString(), id);
    if (info.changes !== 1) throw new Error('task not found: ' + id);
    return payload;
  } finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stub;
const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken, issueToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../src/server.mjs');
const dbFile = path.join(tmp, 'console.db'); const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
const db = openDb(dbFile);
db.exec("INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)"); db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
const ontology = loadOntology(path.join(tmp, 'export.json'));
const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read', 'task:write', 'task:read'] }).token;
const u1NoScope = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] }).token;
const u1TodoOnly = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read', 'task:write'] }).token; // RP27-P6 G-1：todo:read 不再放行 GET /v1/task/:id
const o1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'o1-worker', scope: ['task:write', 'task:read'] }).token; const t1Tok = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const srvA = createConsoleServer({ db, ontology, s1aHome }); const srvB = createConsoleServer({ db, ontology, s1aHome }); let baseA = ''; let baseB = ''; // 双 server：无进程内幂等缓存、多实例一致
test.before(async () => {
  await new Promise((r) => srvA.listen(0, '127.0.0.1', r)); baseA = `http://127.0.0.1:${srvA.address().port}`; await new Promise((r) => srvB.listen(0, '127.0.0.1', r)); baseB = `http://127.0.0.1:${srvB.address().port}`;
});
test.after(async () => { for (const s of [srvA, srvB]) { if (s.listening) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } } db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
async function call(base, method, p, body, token) {
  const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }); return { status: r.status, json: await r.json() };
}
const post = (p, body, token, base = baseA) => call(base, 'POST', p, body, token); const get = (p, token, base = baseA) => call(base, 'GET', p, undefined, token);
const taskBody = (over = {}) => ({ idempotency_key: 'dsh:k' + Math.random().toString(36).slice(2), domain: 'd1', trigger_id: 'tk-1', payload_digest: 'sha256:' + 'a'.repeat(64), acceptance_when: 'DSH report submitted for human sign', ...over });
function s1aRows(sql, ...p) { const d = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true }); try { return d.prepare(sql).all(...p); } finally { d.close(); } }

test('A7 scope 闸：写口要 task:write、读口 GET 要 task:read（无→403，有→200；仅 todo:read 亦 403）；t1→403；未授权域→403', async () => {
  const denied = await post('/v1/task', taskBody(), u1NoScope);
  assert.equal(denied.status, 403); assert.equal(denied.json.error.code, 'PERMISSION_DENIED');
  const ok = await post('/v1/task', taskBody(), u1Tok);
  assert.equal(ok.status, 200, JSON.stringify(ok.json)); assert.equal(ok.json.ok, true); assert.equal(ok.json.inserted, true); assert.equal(ok.json.owner, 'u1'); assert.equal(ok.json.tenant_id, 'u1');
  assert.equal((await post(`/v1/task/${ok.json.id}/transition`, { to: 'running' }, u1NoScope)).status, 403); assert.equal((await post(`/v1/task/${ok.json.id}/result`, { result: { a: 1 } }, u1NoScope)).status, 403);
  assert.equal((await get(`/v1/task/${ok.json.id}`, u1NoScope)).status, 403, '读口缺 task:read → 403');
  const todoOnly = await get(`/v1/task/${ok.json.id}`, u1TodoOnly); assert.equal(todoOnly.status, 403, '只有 todo:read/task:write 调 GET → 403（只读任务视图须 task:read）'); assert.equal(todoOnly.json.error.code, 'PERMISSION_DENIED');
  const got = await get(`/v1/task/${ok.json.id}`, u1Tok);
  assert.equal(got.status, 200, JSON.stringify(got.json)); assert.equal(got.json.task.status, 'pending'); assert.equal(got.json.task.tenant_id, 'u1'); assert.equal(got.json.task.result, null);
  // C-4 裁剪返回：GET /v1/task/:id 只回桥所需最小集（id/tenant_id/status/result）；owner/domain 不回执
  assert.deepEqual(Object.keys(got.json.task).sort(), ['id', 'result', 'status', 'tenant_id'], '最小集恰四键');
  assert.ok(!('owner' in got.json.task) && !('domain' in got.json.task), '不含 owner / domain');
  for (const [m, p] of [['POST', '/v1/task'], ['POST', `/v1/task/${ok.json.id}/transition`], ['POST', `/v1/task/${ok.json.id}/result`], ['GET', `/v1/task/${ok.json.id}`]]) {
    const r = await call(baseA, m, p, m === 'POST' ? taskBody({ to: 'running', result: { a: 1 } }) : undefined, t1Tok); assert.equal(r.status, 403, m + ' ' + p); assert.equal(r.json.error.code, 'PERMISSION_DENIED');
  }
  assert.equal((await post('/v1/task', taskBody())).status, 401);
  const wrongDomain = await post('/v1/task', taskBody({ domain: 'd9' }), u1Tok); assert.equal(wrongDomain.status, 403); assert.equal(wrongDomain.json.error.code, 'DOMAIN_MISMATCH');
});

test('A8 actor 不自报 + tenant 归属 + id 规范化：自报键 400；服务端按 token 解析；跨 org / 异 tenant 同回 404；%30 编码归一同 id', async () => {
  for (const extra of [{ actor: 'org:o1' }, { actor: 'bot:b.triage' }, { org_id: 'o1' }, { owner: 'o1' }, { tenant_id: 't-fixed' }, { foo: 1 }]) {
    const r = await post('/v1/task', taskBody(extra), u1Tok);
    assert.equal(r.status, 400, JSON.stringify(extra)); assert.equal(r.json.error.code, 'INVALID_ARG');
    if ('actor' in extra || 'owner' in extra || 'org_id' in extra || 'tenant_id' in extra) assert.match(r.json.error.message, /不得自报归属字段/);
  }
  const c = await post('/v1/task', taskBody({ idempotency_key: 'idem-actor-1' }), u1Tok); assert.equal(c.status, 200, JSON.stringify(c.json)); const tid = c.json.id;
  const row = s1aRows('SELECT id, owner, tenant_id, domain FROM tasks WHERE id = ?', tid)[0]; assert.deepEqual({ ...row }, { id: tid, owner: 'u1', tenant_id: 'u1', domain: 'd1' });
  // 跨 org（o1 的 t3）：写 / 读越权与不存在同码 404
  const crossTr = await post(`/v1/task/${tid}/transition`, { to: 'running', reason: 'x' }, o1Tok); assert.equal(crossTr.status, 404); assert.equal(crossTr.json.error.code, 'NOT_FOUND');
  assert.equal((await post(`/v1/task/${tid}/result`, { result: { x: 1 } }, o1Tok)).status, 404); assert.equal((await get(`/v1/task/${tid}`, o1Tok)).status, 404);
  // 异 tenant（同 owner=u1 但 tenant_id 不同）：归属闸带 tenant_id → 写 / 读同回 404
  const d = new DatabaseSync(path.join(s1aHome, 's1a.db')); const now = new Date().toISOString();
  d.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('ULID_T_FOREIGN', 't-other', 'u1', 'k-foreign', 'pending', 'd1', 'tk', 'p', 'a', now, now); d.close();
  assert.equal((await post('/v1/task/ULID_T_FOREIGN/transition', { to: 'running' }, u1Tok)).status, 404, 'tenant_id 不符 → 404'); assert.equal((await get('/v1/task/ULID_T_FOREIGN', u1Tok)).status, 404);
  // transition 体也禁自报字段；本 org transition 的事件 actor = org:u1（服务端按 token 解析）
  assert.equal((await post(`/v1/task/${tid}/transition`, { to: 'running', actor: 'bot:b.triage' }, u1Tok)).status, 400);
  const tr = await post(`/v1/task/${tid}/transition`, { to: 'running', reason: '首跳' }, u1Tok);
  assert.equal(tr.status, 200, JSON.stringify(tr.json)); assert.deepEqual({ from: tr.json.from, to: tr.json.to }, { from: 'pending', to: 'running' });
  assert.deepEqual(s1aRows('SELECT actor FROM task_event WHERE task_id = ? ORDER BY id', tid).map((x) => x.actor), ['org:u1', 'org:u1']);
  // id 规范化：%30 编码与原文归一同一规范 id（同 task）；非法 id（%2F 解出 '/'、NUL）→ 400 INVALID_ARG
  const pctId = tid.replace('0', '%30'); assert.notEqual(pctId, tid);
  const gotPct = await get(`/v1/task/${pctId}`, u1Tok); assert.equal(gotPct.status, 200, JSON.stringify(gotPct.json)); assert.equal(gotPct.json.task.id, tid, '%30 与 0 归一为同一 id');
  assert.equal((await get(`/v1/task/${pctId}`, o1Tok)).status, 404, '编码别名不绕过归属闸');
  assert.equal((await get('/v1/task/ULID%2FT', u1Tok)).status, 400, '%2F 解出斜杠 → 非法 id 400'); assert.equal((await get('/v1/task/ULID%00T', u1Tok)).status, 400);
});

test('A9 无进程内幂等缓存（S3 第 3 轮新口径）：双 server 一致；重复迁移被状态机拒 409 retryable:false；无/带 request_id 均不重放；setResult 覆写安全同态', async () => {
  const c = await post('/v1/task', taskBody({ idempotency_key: 'idem-a9-1' }), u1Tok); assert.equal(c.status, 200); const tid = c.json.id;
  const trBody = { to: 'running', reason: 'R-同文案', request_id: 'rq-a9-running' };
  const t1 = await post(`/v1/task/${tid}/transition`, trBody, u1Tok, baseA); assert.equal(t1.status, 200); assert.deepEqual({ from: t1.json.from, to: t1.json.to }, { from: 'pending', to: 'running' });
  // 同请求（同 request_id 同体）打到另一台 server → 不重放 A 的回执，由 s1a 状态机拒 409 STATE_CONFLICT retryable:false
  const tB = await post(`/v1/task/${tid}/transition`, trBody, u1Tok, baseB);
  assert.equal(tB.status, 409, JSON.stringify(tB.json)); assert.equal(tB.json.error.code, 'STATE_CONFLICT'); assert.equal(tB.json.error.retryable, false);
  const tA = await post(`/v1/task/${tid}/transition`, trBody, u1Tok, baseA); assert.equal(tA.status, 409, '同 server 亦不重放（无 idemCache）'); assert.equal(tA.json.error.code, 'STATE_CONFLICT');
  assert.equal(s1aRows("SELECT count(*) AS n FROM task_event WHERE task_id = ? AND to_status = 'running'", tid)[0].n, 1);
  // create：同 idempotency_key 重复 POST（不同 request_id）→ s1a UNIQUE 安全同态（同 id，inserted:false）
  const c2 = await post('/v1/task', { idempotency_key: 'idem-a9-1', domain: 'd1', trigger_id: 'tk-x', payload_digest: 'sha256:x', request_id: 'rq-a9-create2' }, u1Tok);
  assert.equal(c2.status, 200); assert.equal(c2.json.inserted, false); assert.equal(c2.json.id, tid);
  // 同 request_id 不造成重放：setResult {A}→{B}→{A} 均带同 request_id 'rq-a9-res'，每次都执行，库为最新 {A}
  for (const tag of ['A', 'B', 'A']) { const r = await post(`/v1/task/${tid}/result`, { result: { tag }, request_id: 'rq-a9-res' }, u1Tok); assert.equal(r.status, 200); assert.equal(s1aRows('SELECT result FROM tasks WHERE id = ?', tid)[0].result, JSON.stringify({ tag })); }
  // 无 request_id：同内容两次都执行（running→blocked→running 同 reason，第三次必须真生效 from=blocked）
  const c3 = await post('/v1/task', taskBody({ idempotency_key: 'idem-a9-2' }), u1Tok); const t2id = c3.json.id;
  for (const [from, to] of [['pending', 'running'], ['running', 'blocked'], ['blocked', 'running']]) {
    const r = await post(`/v1/task/${t2id}/transition`, { to, reason: 'R-同文案' }, u1Tok);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.deepEqual({ from: r.json.from, to: r.json.to }, { from, to }); assert.equal(s1aRows('SELECT status FROM tasks WHERE id = ?', t2id)[0].status, to);
  }
});

test('参数校验与错误映射：九态 / 缺 task 404 / same+terminal 409(retryable:false) / reason≤200 / result 形态 400 / 终态 setResult 覆写已声明', async () => {
  const c = await post('/v1/task', taskBody({ idempotency_key: 'idem-err-1' }), u1Tok); assert.equal(c.status, 200); const tid = c.json.id;
  const badTo = await post(`/v1/task/${tid}/transition`, { to: 'nope' }, u1Tok); assert.equal(badTo.status, 400); assert.equal(badTo.json.error.code, 'INVALID_ARG');
  assert.equal((await post(`/v1/task/${tid}/transition`, { to: 'running', reason: 'x'.repeat(201) }, u1Tok)).status, 400, 'reason >200 → 400');
  assert.equal((await post('/v1/task/ULID_MISSING/transition', { to: 'running' }, u1Tok)).status, 404); assert.equal((await post('/v1/task/ULID_MISSING/result', { result: { a: 1 } }, u1Tok)).status, 404); assert.equal((await get('/v1/task/ULID_MISSING', u1Tok)).status, 404);
  for (const bad of [{ result: 7 }, { result: [] }, { result: '' }, {}]) { const r = await post(`/v1/task/${tid}/result`, bad, u1Tok); assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.json.error.code, 'INVALID_ARG'); }
  const same = await post(`/v1/task/${tid}/transition`, { to: 'pending' }, u1Tok); assert.equal(same.status, 409); assert.equal(same.json.error.code, 'STATE_CONFLICT'); assert.equal(same.json.error.retryable, false, '确定性冲突不标可重试');
  const resOk = await post(`/v1/task/${tid}/result`, { result: { ok: 1, text: '结果' }, request_id: 'rq-e6' }, u1Tok); assert.equal(resOk.status, 200); assert.ok(resOk.json.result_bytes > 0);
  assert.equal(s1aRows('SELECT result FROM tasks WHERE id = ?', tid)[0].result, JSON.stringify({ ok: 1, text: '结果' }));
  assert.equal((await post(`/v1/task/${tid}/transition`, { to: 'done', reason: 'x'.repeat(200) }, u1Tok)).status, 200, 'reason=200 边界放行');
  const term = await post(`/v1/task/${tid}/transition`, { to: 'blocked' }, u1Tok); assert.equal(term.status, 409); assert.equal(term.json.error.code, 'STATE_CONFLICT'); assert.equal(term.json.error.retryable, false);
  // 已终态 setResult：按声明允许覆写（result 非状态列；桥 history 重跑依赖同态覆写），并回读 GET 校验状态未动
  const over = await post(`/v1/task/${tid}/result`, { result: { note: 'terminal-overwrite' } }, u1Tok); assert.equal(over.status, 200); const got = await get(`/v1/task/${tid}`, u1Tok);
  assert.equal(got.json.task.status, 'done'); assert.equal(got.json.task.result, JSON.stringify({ note: 'terminal-overwrite' })); assert.ok(!JSON.stringify(got.json).includes('t3.'), '回执不泄 token');
});

test('readTaskRow 区分：s1a 库异常 → 500 INTERNAL（不吞成 404）；库/表缺失 → 404 NOT_FOUND', async () => {
  const dirBad = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-task-bad-')); fs.writeFileSync(path.join(dirBad, 's1a.db'), 'not a sqlite db');
  const call2 = async (home, isGet, body) => {
    const s2 = createConsoleServer({ db, ontology, s1aHome: home }); await new Promise((r) => s2.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`http://127.0.0.1:${s2.address().port}/v1/task/${isGet ? 'T1' : 'T1/transition'}`, { method: isGet ? 'GET' : 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${u1Tok}` }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: await r.json() };
    } finally { await new Promise((r) => s2.close(r)); s2.closeAllConnections?.(); }
  };
  try {
    const bad = await call2(dirBad, false, { to: 'running' }); assert.equal(bad.status, 500, JSON.stringify(bad.json)); assert.equal(bad.json.error.code, 'INTERNAL');
    assert.equal((await call2(dirBad, true, null)).status, 500);
    const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-task-missing-'));
    try { const m = await call2(missing, false, { to: 'running' }); assert.equal(m.status, 404); assert.equal(m.json.error.code, 'NOT_FOUND'); } finally { fs.rmSync(missing, { recursive: true, force: true }); }
  } finally { fs.rmSync(dirBad, { recursive: true, force: true }); }
});

test('并发写忙（S3 第 4 轮裁定）：SQLITE_BUSY → 503 STATE_CONFLICT retryable:true（不 500）；多连接读锁 busy_timeout 后 503；多连接并发同 task transition 仅 200/409/503', async () => {
  const c = await post('/v1/task', taskBody({ idempotency_key: 'idem-busy-1' }), u1Tok); assert.equal(c.status, 200); const tid = c.json.id;
  // (a) 模拟写忙：s1a writer 抛 SQLITE_BUSY → 503 retryable:true（不得 500 INTERNAL retryable:false）；解除后 200
  process.env.S1A_STUB_BUSY = '1';
  try {
    const b = await post(`/v1/task/${tid}/transition`, { to: 'running', reason: '忙' }, u1Tok); assert.equal(b.status, 503, JSON.stringify(b.json)); assert.equal(b.json.error.retryable, true); assert.equal(b.json.error.code, 'STATE_CONFLICT');
    const br = await post(`/v1/task/${tid}/result`, { result: { x: 1 } }, u1Tok); assert.equal(br.status, 503); assert.equal(br.json.error.retryable, true);
    assert.equal((await post('/v1/task', taskBody(), u1Tok)).status, 503);
  } finally { delete process.env.S1A_STUB_BUSY; }
  assert.equal((await post(`/v1/task/${tid}/transition`, { to: 'running', reason: '忙后' }, u1Tok)).status, 200);
  // (b) 真实多连接读锁：另连接持 BEGIN EXCLUSIVE → 只读连接 busy_timeout(3000ms) 等后仍忙 → 503 retryable:true；释放后 200
  const lk = new DatabaseSync(path.join(s1aHome, 's1a.db')); lk.exec('BEGIN EXCLUSIVE');
  try { const g = await get(`/v1/task/${tid}`, u1Tok); assert.equal(g.status, 503, JSON.stringify(g.json)); assert.equal(g.json.error.retryable, true); assert.equal(g.json.error.code, 'STATE_CONFLICT'); } finally { lk.exec('ROLLBACK'); lk.close(); }
  assert.equal((await get(`/v1/task/${tid}`, u1Tok)).status, 200);
  // (c) 多连接并发同 task transition：全部 200/409/503(retryable:true)，绝无 500；200 次数 = 落账事件数（串行无半写）
  const c2 = await post('/v1/task', taskBody({ idempotency_key: 'idem-busy-2' }), u1Tok); const t2 = c2.json.id;
  const rs = await Promise.all(['running', 'blocked', 'running', 'done', 'cancelled', 'running'].map((to) => post(`/v1/task/${t2}/transition`, { to, reason: '并发' }, u1Tok)));
  for (const r of rs) {
    assert.ok([200, 409, 503].includes(r.status), '只许 200/409/503，实得 ' + r.status + ' ' + JSON.stringify(r.json));
    if (r.status === 503) assert.equal(r.json.error.retryable, true); if (r.status === 409) assert.equal(r.json.error.retryable, false);
  }
  const okN = rs.filter((r) => r.status === 200).length; assert.ok(okN >= 1);
  assert.equal(s1aRows('SELECT count(*) AS n FROM task_event WHERE task_id = ? AND from_status IS NOT NULL', t2)[0].n, okN, '200 次数 = 迁移事件数（无半写）');
});
