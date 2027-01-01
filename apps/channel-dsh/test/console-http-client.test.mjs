import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createConsoleHttpClient, isLoopbackBase, scrubToken, ConsoleHttpError,
  DEFAULT_TIMEOUT_MS, DEFAULT_MAX_ATTEMPTS, TASK_TIMEOUT_MS,
} from '../src/console-http-client.mjs';

const TOKEN = 't3.SECRET-PAYLOAD-XYZ.SIGNATURE123';
const ENV = { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN };

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler({ url: String(url), init, n: calls.length });
  };
  fn.calls = calls;
  return fn;
}
const jsonRes = (status, body) => ({ status, text: async () => JSON.stringify(body) });

test('回环校验 fail-closed：非回环 / 坏 URL / userinfo / 非 http(s) 一律拒，回环白名单放行', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 10_000);
  for (const bad of ['http://10.0.0.1:8787', 'http://192.168.1.9:8787', 'https://example.com', 'ftp://127.0.0.1:8787', 'http://user:pw@127.0.0.1:8787', 'not a url', '']) {
    assert.equal(isLoopbackBase(bad), false, bad);
    assert.throws(() => createConsoleHttpClient({ baseUrl: bad, token: TOKEN }), (e) => e instanceof ConsoleHttpError && ['API_BASE_NOT_LOOPBACK', 'API_BASE_MISSING'].includes(e.code), bad);
  }
  for (const ok of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
    assert.equal(isLoopbackBase(ok), true, ok);
    assert.ok(createConsoleHttpClient({ baseUrl: ok, token: TOKEN }));
  }
  assert.throws(() => createConsoleHttpClient({ baseUrl: 'http://127.0.0.1:8787', token: '' }), (e) => e.code === 'T3_TOKEN_MISSING');
  // 构造成功前不发任何请求（A9）
  let hit = 0;
  assert.throws(() => createConsoleHttpClient({ baseUrl: 'http://10.0.0.1:8787', token: TOKEN, fetch: async () => { hit += 1; } }));
  assert.equal(hit, 0);
});

test('5xx 幂等重试：带同一 request_id / x-request-id，重试后成功；4xx 不重试并归一成 lib 形状', async () => {
  assert.equal(DEFAULT_MAX_ATTEMPTS, 2);
  let seen = [];
  const f1 = fakeFetch(({ n }) => (n === 1 ? jsonRes(503, { ok: false, error: { code: 'DOWN', message: 'busy', retryable: true } }) : jsonRes(200, { ok: true, object_ref: 'r1', state: 'draft', version: 1 })));
  const c1 = createConsoleHttpClient({ env: ENV, fetch: f1 });
  const r1 = await c1.createObject({ object_ref: 'r1', domain_id: 'd1', object_type: 'dev-task', summary: 's' });
  assert.equal(r1.ok, true);
  assert.equal(f1.calls.length, 2);
  seen = f1.calls.map((c) => ({ id: c.init.headers['x-request-id'], body: JSON.parse(c.init.body).request_id, auth: c.init.headers.authorization }));
  assert.equal(seen[0].id, seen[1].id);
  assert.equal(seen[0].body, seen[1].body);
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  assert.equal(f1.calls[0].init.redirect, 'manual');

  const f2 = fakeFetch(() => jsonRes(409, { ok: false, error: { code: 'STATE_CONFLICT', message: '版本过期：期望 1，当前 2', retryable: true } }));
  const c2 = createConsoleHttpClient({ env: ENV, fetch: f2 });
  const r2 = await c2.handoff({ object_ref: 'r1', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1, summary: 's', task_id: 'T1' });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'STATE_CONFLICT');
  assert.equal(f2.calls.length, 1, '4xx 不得重试');
  assert.equal(JSON.parse(f2.calls[0].init.body).task_id, 'T1');
});

test('超时 / 网络错重试：首次超时后成功；重试耗尽返回 CONSOLE_HTTP_UNAVAILABLE 且不泄 token', async () => {
  const f1 = fakeFetch(({ n }) => {
    if (n === 1) { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
    return jsonRes(200, { ok: true, object_ref: 'r2', state: 'assigned', version: 2 });
  });
  const c1 = createConsoleHttpClient({ env: ENV, fetch: f1 });
  const r1 = await c1.getObject('r2');
  assert.equal(r1.ok, true);
  assert.equal(f1.calls.length, 2);
  assert.ok(f1.calls[0].init.signal instanceof AbortSignal, '每次请求须带超时 signal');

  const f2 = fakeFetch(() => { throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${TOKEN})`); });
  const c2 = createConsoleHttpClient({ env: ENV, fetch: f2 });
  const logs = [];
  const origErr = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  let r2;
  try { r2 = await c2.createObject({ object_ref: 'r3' }); } finally { console.error = origErr; }
  assert.equal(f2.calls.length, 2);
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'CONSOLE_HTTP_UNAVAILABLE');
  assert.equal(r2.error.retryable, true);
  assert.ok(!JSON.stringify(r2).includes(TOKEN) && !JSON.stringify(r2).includes('SECRET-PAYLOAD'));
  assert.equal(logs.length, 0);
  await assert.rejects(() => c2.readIdentity({ source: 'feishu', userid: 'u' }), (e) => e instanceof ConsoleHttpError && !String(e.message).includes(TOKEN) && !String(e.stack || '').includes(TOKEN));
});

test('读侧 GET 路由：identity / role-grant / org-node / task-link / approval（含 404 → null）', async () => {
  const routes = [];
  const f = fakeFetch(({ url }) => {
    routes.push(url);
    if (url.includes('/v1/identity/lookup')) return jsonRes(200, { ok: true, identity: { org_id: 'u1', domain_id: 'd1', retired_at: null } });
    if (url.includes('/v1/role-grant')) return jsonRes(200, { ok: true, roles: ['signer'] });
    if (url.includes('/v1/org-node/')) return jsonRes(url.includes('missing') ? 404 : 200, url.includes('missing') ? { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: 'x' } } : { ok: true, org_node: { org_id: 'u1', retired_at: null } });
    if (url.includes('/v1/task-link/')) return jsonRes(200, { ok: true, task_link: { task_id: 'T9' } });
    if (url.includes('/v1/approval/-')) return jsonRes(200, { ok: true, approval: { approval_id: 'ap1', outcome: null } });
    if (url.includes('/v1/approval/')) return jsonRes(404, { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: 'x' } });
    return jsonRes(500, {});
  });
  const c = createConsoleHttpClient({ env: ENV, fetch: f });
  assert.equal((await c.readIdentity({ source: 'feishu', userid: 'ou_1' })).org_id, 'u1');
  assert.deepEqual(await c.readRoleGrant({ org: 'u1', domain: 'd1' }), ['signer']);
  assert.equal((await c.readOrgNode('u1')).org_id, 'u1');
  assert.equal(await c.readOrgNode('missing'), null);
  assert.equal((await c.readTaskLink('worker-t1')).task_id, 'T9');
  assert.equal((await c.readApproval({ target_id: 'T9', pendingOnly: true })).approval_id, 'ap1');
  assert.equal(await c.readApproval('ap_none'), null);
  assert.ok(routes.every((u) => u.startsWith('http://127.0.0.1:8787/v1/')));
  assert.ok(routes.includes('http://127.0.0.1:8787/v1/identity/lookup?source=feishu&userid=ou_1'));
  assert.ok(routes.includes('http://127.0.0.1:8787/v1/role-grant?org=u1&domain=d1'));
  assert.ok(routes.includes('http://127.0.0.1:8787/v1/approval/-?target_id=T9&pending=1'));
  assert.ok(f.calls.every((x) => x.init.method === 'GET' && x.init.headers.authorization === `Bearer ${TOKEN}`));
});

test('token 脱敏：scrubToken 抹掉原文与 t3.* 形态；服务端回显 token 的错误文本也被抹掉', async () => {
  assert.equal(scrubToken(`bad ${TOKEN} and t3.other.sig`, TOKEN), 'bad [REDACTED] and t3.[REDACTED]');
  const f = fakeFetch(() => jsonRes(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: `denied for ${TOKEN}`, retryable: false } }));
  const c = createConsoleHttpClient({ env: ENV, fetch: f });
  const r = await c.getObject('r');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.ok(!JSON.stringify(r).includes('SECRET-PAYLOAD'));
  // 源码不打印日志
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/console-http-client.mjs', import.meta.url), 'utf8');
  assert.ok(!/console\.(log|error|warn|info)/.test(src));
});

test('token 脱敏（code 段）：服务端错误体 error.code 含 token 子串时，返回 code 同样被抹，不出现票前缀/片段', async () => {
  const f = fakeFetch(() => jsonRes(403, { ok: false, error: { code: `DENIED ${TOKEN}`, message: `denied for ${TOKEN}`, retryable: false } }));
  const c = createConsoleHttpClient({ env: ENV, fetch: f });
  const r = await c.getObject('r');
  assert.equal(r.ok, false);
  assert.ok(!JSON.stringify(r).includes('SECRET-PAYLOAD-XYZ'));
  assert.ok(!JSON.stringify(r).includes('SIGNATURE123'));
  assert.ok(!String(r.error.code).includes('t3.'));
  assert.match(r.error.message, /\[REDACTED\]/);
});

test('readIdentity 跨域回 external_domain 标记；resolveIdentityHttp 跨域精确行不回落 manual（对齐基线）', async () => {
  const cxf = createConsoleHttpClient({ env: ENV, fetch: fakeFetch(() => jsonRes(404, { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: 'identity 不在本域', external_domain: true, retired: false } })) });
  assert.deepEqual(await cxf.readIdentity({ source: 'manual', userid: 'x' }), { external_domain: true, retired: false });
  const { resolveIdentityHttp } = await import('../src/ledger-bridge.mjs');
  const mk = (map) => ({ async readIdentity({ source, userid }) { return map[`${source}:${userid}`] ?? null; }, async readOrgNode() { return { org_id: 'x', retired_at: null }; } });
  assert.deepEqual(await resolveIdentityHttp(mk({ 'wechat:wx1': { external_domain: true } }), { source: 'wechat', id: 'wx1' }, 'd1'), { ok: false, code: 'IDENTITY_NOT_MAPPED', reason: 'identity 不在本域' });
  assert.equal((await resolveIdentityHttp(mk({ 'wechat:wx1': { external_domain: true, retired: true } }), { source: 'wechat', id: 'wx1' }, 'd1')).reason, 'identity 已退役');
  assert.deepEqual(await resolveIdentityHttp(mk({ 'manual:wechat:wx2': { org_id: 'u9', domain_id: 'd1', retired_at: null } }), { source: 'wechat', id: 'wx2' }, 'd1'), { ok: true, org_id: 'u9', via: 'manual_wechat' });
  assert.equal((await resolveIdentityHttp(mk({ 'manual:wechat:wx3': { external_domain: true } }), { source: 'wechat', id: 'wx3' }, 'd1')).reason, 'manual identity 不在本域');
  assert.equal((await resolveIdentityHttp(mk({ 'manual:wechat:wx4': { external_domain: true, retired: true } }), { source: 'wechat', id: 'wx4' }, 'd1')).reason, 'manual identity 已退役');
});

test('真实 client↔server 契约（seed 库 + 临时端口 + 双令牌）：u1 org 令牌 create/reroute → o1 bot 令牌 submit → pending_sign，bot 归属不丢、幂等重放不 409', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
  process.env.NODE_ENV = 'test';
  const { openDb } = await import('../../bridge/src/lib.mjs');
  const { loadOntology } = await import('../../bridge/src/ontology.mjs');
  const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
  const { createConsoleServer } = await import('../../console/src/server.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-contract-'));
  const dbFile = path.join(tmp, 'console.db');
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile);
  let srv = null;
  try {
    // 规范夹具：o1 为 b.triage 的 owner org（seed 已有 bot_binding）+ signer 授权 + o1-worker 身份
    db.exec("INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)");
    db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
    const ontology = loadOntology(path.join(tmp, 'export.json'));
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:read'];
    const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token;
    const o1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'o1-worker', scope: scopes }).token;
    srv = createConsoleServer({ db, ontology });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const cU1 = createConsoleHttpClient({ baseUrl, token: u1Tok }); // 仅 org 令牌：未配 bot 令牌（C-5 起不回落 org；asBot 动作回 BOT_TOKEN_MISSING）
    const cDual = createConsoleHttpClient({ baseUrl, token: u1Tok, botToken: o1Tok }); // 双令牌：org=u1，bot owner org=o1
    const ref = 'ct-ref-1'; const taskId = '01JR2TASK0001'; const sess = 'ct-sess-1';
    const created = await cDual.createObject({ object_ref: ref, domain_id: 'd1', object_type: 'ticket', summary: '契约建单' });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.holder.kind, 'org'); assert.equal(created.holder.ref, 'u1');
    const reroute = await cDual.handoff({ object_ref: ref, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 1, summary: '首跳', task_id: taskId, dsh_session_id: sess });
    assert.equal(reroute.ok, true, JSON.stringify(reroute));
    assert.equal(reroute.version, 2);
    // S3 第 3 轮裁定删请求级幂等重放（无 idemCache）：同请求再发由内核 CAS 拒（409 STATE_CONFLICT，不重放旧回执）
    const replay = await cDual.handoff({ object_ref: ref, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 1, summary: '首跳', task_id: taskId, dsh_session_id: sess });
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.error.code, 'STATE_CONFLICT');
    // 非属主 u1 提交 → 403（不能冒 bot；submit 须用属主 org o1 的 t3）
    const denied = await cU1.handoff({ object_ref: ref, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 2, summary: '越权提交', task_id: taskId, dsh_session_id: sess });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'PERMISSION_DENIED');
    // 双令牌 bot 通道（asBot:true → o1 令牌，owner_org_id=o1 == token org）→ 服务端以 bot 身份执行
    const submit = await cDual.handoff({ object_ref: ref, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 2, summary: '送审', task_id: taskId, dsh_session_id: sess }, { asBot: true });
    assert.equal(submit.ok, true, JSON.stringify(submit));
    assert.equal(submit.version, 3);
    const view = await cDual.getObjectView(ref);
    assert.equal(view.state, 'pending_sign'); assert.equal(view.holder.kind, 'org'); assert.equal(view.holder.ref, 'u1');
    // 归属口径：submit 的 handoff_record from_kind/from_ref=bot:b.triage（非静默变 org）
    const rec = db.prepare('SELECT from_kind, from_ref, to_kind, to_ref, state_after FROM handoff_record WHERE object_ref = ? ORDER BY seq').all(ref);
    assert.equal(rec.length, 2);
    assert.deepEqual([rec[1].from_kind, rec[1].from_ref, rec[1].to_kind, rec[1].to_ref, rec[1].state_after], ['bot', 'b.triage', 'org', 'u1', 'pending_sign']);
    // 审批读口：pending=1 生效 + 域过滤后取
    const ap = await cDual.readApproval({ target_id: taskId, pendingOnly: true });
    assert.equal(ap.signer_org_id, 'u1'); assert.equal(ap.outcome, null);
    // role-grant 只许查 token 自身 org
    await assert.rejects(() => cDual.readRoleGrant({ org: 'o1', domain: 'd1' }), (e) => e.code === 'PERMISSION_DENIED');
    assert.ok((await cDual.readRoleGrant({ org: 'u1', domain: 'd1' })).includes('signer'));
  } finally {
    if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
    db.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 syncTicket HTTP-on 单票全链（真实 server + 双令牌 client + 规范 seed 夹具）：create→reroute→submit→pending_sign', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
  process.env.NODE_ENV = 'test';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-fullchain-'));
  const stub = path.join(tmp, 'task-writer-stub.cjs');
  fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT,
    payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, owner, idempotency_key))\`);
  return db;
}
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_HTTP_' + String(++seq).padStart(4, '0');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, null, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; } finally { db.close(); }
};
exports.setResult = function (id, result, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; } finally { db.close(); }
};
`);
  process.env.S1A_WRITER_PATH = stub;
  const { openDb } = await import('../../bridge/src/lib.mjs');
  const { loadOntology } = await import('../../bridge/src/ontology.mjs');
  const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
  const { createConsoleServer } = await import('../../console/src/server.mjs');
  const { syncTicket } = await import('../src/ledger-bridge.mjs');
  const dbFile = path.join(tmp, 'console.db');
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile);
  let srv = null;
  try {
    // 部署前提夹具：bot owner org o1 需有 d1 的 signer role_grant + 对应身份，方可签出 bot 面 t3
    db.exec("INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)");
    db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
    const ontology = loadOntology(path.join(tmp, 'export.json'));
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read'];
    const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token;
    const o1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'o1-worker', scope: scopes }).token;
    srv = createConsoleServer({ db, ontology, s1aHome: path.join(tmp, 's1a') });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const client = createConsoleHttpClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: u1Tok, botToken: o1Tok });
    const s1aHome = path.join(tmp, 's1a');
    fs.mkdirSync(s1aHome, { recursive: true });
    const run = (t) => syncTicket(t, {
      httpClient: client, ontology, skipCard: true, s1aHome,
      s1aEnv: { ...process.env, S1A_HOME: s1aHome, STATION_BRIDGE_HTTP: '1' },
      cfg: { statePath: path.join(tmp, 'state.json'), domainId: 'd1', s1aHome, objectType: 'ticket', consoleDb: path.join(tmp, 'missing-console.db') },
    });
    const t1 = { id: 'tk-http-full-1', title: 'HTTP 全链', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/tk-http-full-1' } };
    const r1 = await run(t1);
    assert.equal(r1.stage, 'dispatched', JSON.stringify(r1));
    assert.equal(r1.main_state, 'assigned');
    const r2 = await run({ ...t1, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'HTTP_FULL_READY' } }] });
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
    assert.equal(r2.main_state, 'pending_sign');
    const rec = db.prepare('SELECT from_kind, from_ref, to_kind, to_ref, state_after FROM handoff_record WHERE object_ref = ? ORDER BY seq').all(r1.object_ref);
    assert.equal(rec.length, 2);
    assert.deepEqual([rec[0].from_kind, rec[0].from_ref, rec[1].from_kind, rec[1].from_ref, rec[1].to_kind, rec[1].to_ref, rec[1].state_after], ['org', 'u1', 'bot', 'b.triage', 'org', 'u1', 'pending_sign']);
    const ap = db.prepare('SELECT signer_org_id, outcome FROM approval WHERE target_id = ?').get(r2.task_id);
    assert.equal(ap.signer_org_id, 'u1'); assert.equal(ap.outcome, null);
  } finally {
    if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
    db.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncTicket HTTP-on 读侧 403/网络错 → rejected_no_grant（不抛成 stage:error）', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { syncTicket } = await import('../src/ledger-bridge.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-nogrant-'));
  try {
    const base = { async readIdentity() { return { org_id: 'u1', domain_id: 'd1', retired_at: null }; }, async readOrgNode() { return { org_id: 'u1', retired_at: null }; } };
    const err = (code) => async () => { const e = new Error(code); e.code = code; throw e; };
    const run = (httpClient) => syncTicket({ id: 'tk-ng', title: 'x', mandate: { actor: { source: 'feishu', id: 'ou_u1' } } }, {
      httpClient, state: { tickets: {} }, skipCard: true, s1aEnv: { ...process.env, STATION_BRIDGE_HTTP: '1' },
      cfg: { statePath: path.join(dir, 'state.json'), domainId: 'd1', s1aHome: path.join(dir, 's1a') },
    });
    const r403 = await run({ ...base, readRoleGrant: err('PERMISSION_DENIED') });
    assert.equal(r403.stage, 'rejected_no_grant'); assert.equal(r403.code, 'IDENTITY_NO_GRANT');
    const rNet = await run({ ...base, readRoleGrant: err('CONSOLE_HTTP_UNAVAILABLE') });
    assert.equal(rNet.stage, 'rejected_no_grant'); assert.equal(rNet.code, 'IDENTITY_NO_GRANT');
    const rId = await run({ ...base, readIdentity: err('CONSOLE_HTTP_UNAVAILABLE'), readRoleGrant: async () => [] });
    assert.equal(rId.stage, 'rejected_no_grant');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C-5 asBot:true 未配 bot 令牌 → 明确错 BOT_TOKEN_MISSING（不回落 org 令牌、不发请求）；asBot:false 仍走 org 令牌', async () => {
  const f = fakeFetch(() => jsonRes(200, { ok: true, object_ref: 'r', version: 2 }));
  const c = createConsoleHttpClient({ env: ENV, fetch: f });
  const r = await c.handoff({ object_ref: 'r', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1, summary: 's', task_id: 'T1' }, { asBot: true });
  assert.equal(r.ok, false); assert.equal(r.error.code, 'BOT_TOKEN_MISSING'); assert.equal(r.error.retryable, false); assert.match(r.error.message, /SOFAGENT_T3_BOT_TOKEN/);
  assert.equal(f.calls.length, 0, '缺 bot 令牌不发请求（不静默串用 org 令牌）');
  // 显式空串同缺；非 asBot 的 org 面 handoff 仍照常走 org 令牌
  assert.equal((await createConsoleHttpClient({ env: { ...ENV, SOFAGENT_T3_BOT_TOKEN: '' }, fetch: f }).handoff({ object_ref: 'r' }, { asBot: true })).error.code, 'BOT_TOKEN_MISSING');
  const ok = await c.handoff({ object_ref: 'r', action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 1, summary: 's' });
  assert.equal(ok.ok, true); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  // 配了 bot 令牌：asBot 走 bot 令牌（owner_org 面）
  const f2 = fakeFetch(() => jsonRes(200, { ok: true }));
  const c2 = createConsoleHttpClient({ env: { ...ENV, SOFAGENT_T3_BOT_TOKEN: 't3.BOT-TOKEN.SIG' }, fetch: f2 });
  await c2.handoff({ object_ref: 'r' }, { asBot: true });
  assert.equal(f2.calls[0].init.headers.authorization, 'Bearer t3.BOT-TOKEN.SIG');
});

test('C-3 超时放宽：任务口（task）与边界写口（subtask/seal/notify）20s（≥15s），普通读口仍 10s', async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 10_000); assert.equal(TASK_TIMEOUT_MS, 20_000); assert.ok(TASK_TIMEOUT_MS >= 15_000);
  const seenMs = []; const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { seenMs.push(ms); return orig.call(AbortSignal, ms); };
  try {
    const c = createConsoleHttpClient({ env: ENV, fetch: fakeFetch(() => jsonRes(200, { ok: true, task: { id: 'T1', status: 'running' }, seq: 1, message_id: 'om_1', subtask_id: 'st_1' })) });
    await c.createTask({ idempotency_key: 'k', domain: 'd1', trigger_id: 't', payload_digest: 'p' });
    await c.transitionTask('T1', 'running');
    await c.setResult('T1', { a: 1 });
    await c.getTask('T1');
    await c.spawnSubtask({ parent_collab_id: 'c1', root_object_ref: 'o', domain_id: 'd1', assignee_agent_id: 'ag' });
    await c.sealEvent({ subject: 'gate_decision', taskId: 'worker-t', detail: {} });
    await c.notifyApproval({ approval_id: 'ap_1' });
    await c.getObject('r1');
  } finally { AbortSignal.timeout = orig; }
  assert.deepEqual(seenMs, [20000, 20000, 20000, 20000, 20000, 20000, 20000, 10000], '任务口/边界写口 20s，普通读口 10s');
});

test('C-9 notify chat_id 口径：省略不发键（服务端缺省发本人）；显式 null 原样透传（服务端 400）；群 oc_ 透传', async () => {
  const f = fakeFetch(() => jsonRes(200, { ok: true, message_id: 'om_1' }));
  const c = createConsoleHttpClient({ env: ENV, fetch: f });
  await c.notifyApproval({ approval_id: 'ap_1' });
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {}, '省略 chat_id → body 无该键（缺省发本人）');
  await c.notifyApproval({ approval_id: 'ap_1', chat_id: null });
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { chat_id: null }, '显式 null 原样透传交服务端 400（不再静默当缺省）');
  await c.notifyApproval({ approval_id: 'ap_1', chat_id: 'oc_g1' });
  assert.deepEqual(JSON.parse(f.calls[2].init.body), { chat_id: 'oc_g1' });
});

test('F-1 getHold：GET /v1/hold/:id（org 令牌 Bearer、无体；200 回 {hold_id,state}；404→null；403 不重试；5xx 幂等重试 1 次；脱敏）', async () => {
  const HT = 't3.SECRET-HOLD-PAYLOAD.SIG';
  const f = fakeFetch(({ url }) => (url.endsWith('/v1/hold/hold_1') ? jsonRes(200, { ok: true, hold: { hold_id: 'hold_1', state: 'pending' } }) : jsonRes(404, { ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: 'x' } })));
  const c = createConsoleHttpClient({ env: { ...ENV, SOFAGENT_T3_TOKEN: HT }, fetch: f });
  assert.deepEqual(await c.getHold('hold_1'), { hold_id: 'hold_1', state: 'pending' });
  assert.equal(f.calls[0].init.method, 'GET'); assert.equal(f.calls[0].url, 'http://127.0.0.1:8787/v1/hold/hold_1');
  assert.equal(f.calls[0].init.headers.authorization, `Bearer ${HT}`); assert.equal(f.calls[0].init.body, undefined);
  assert.equal(await c.getHold('hold_none'), null, '404 → null（桥侧按「无此挂起单」走 expired 分支）');
  const f403 = fakeFetch(() => jsonRes(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied ' + HT, retryable: false } }));
  await assert.rejects(() => createConsoleHttpClient({ env: { ...ENV, SOFAGENT_T3_TOKEN: HT }, fetch: f403 }).getHold('hold_1'), (e) => e.code === 'PERMISSION_DENIED' && e.status === 403 && e.retryable === false && e.message === 'denied [REDACTED]');
  assert.equal(f403.calls.length, 1, '4xx 不重试');
  const f503 = fakeFetch(() => jsonRes(503, { ok: false, error: { code: 'STATE_CONFLICT', message: 'busy', retryable: true } }));
  await assert.rejects(() => createConsoleHttpClient({ env: { ...ENV, SOFAGENT_T3_TOKEN: HT }, fetch: f503 }).getHold('hold_1'), (e) => e.code === 'STATE_CONFLICT' && e.status === 503 && e.retryable === true);
  assert.equal(f503.calls.length, 2, 'GET 幂等：5xx 重试 1 次');
});
