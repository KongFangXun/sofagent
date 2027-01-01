// apps/console/test/board-http.test.mjs · RP28-P2 协同板三表 HTTP 面（开关闸 / t3+scope / 归属自报键 / 域隔离 / 认领原子性 / done 收口 / 迁移正反）
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-board-http-'));
const dbFile = path.join(tmp, 'console.db');
const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
assert.equal(seeded.status, 0, seeded.stderr);
// seed.mjs 只落 schema.sql；0008 迁移建出的板三表由 migrate 子进程补上（与 `up` 启动同序）
const m = spawnSync(process.execPath, [path.join(REPO, 'apps/db/migrate.mjs'), '--db', dbFile, '--json'], { cwd: REPO, env: process.env, encoding: 'utf8' });
assert.equal(m.status, 0, m.stderr);

const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken, issueToken, issueBotToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../src/server.mjs');
const db = openDb(dbFile);
// 第二域第二账号：u3 / o2 / d2（跨域隔离与越权=不存在用例）
db.exec(`
  INSERT INTO domain VALUES ('d2','售后二部','o2','2026-12-30T00:00:00Z');
  INSERT INTO org_node VALUES ('o2','d2','dept','售后二部',NULL,'manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO org_node VALUES ('u3','d2','user','王三','o2','manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO role_grant VALUES ('u3','d2','admin','2026-12-30T00:00:00Z','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u3','d2','u3','2026-12-30T00:00:00Z',NULL);
  -- 同域第二 org：u4 在 d1（同域他人 org 认领者 done → 404 夹具；org_id 口径对齐既有 u3 夹具）
  INSERT INTO org_node VALUES ('o4','d1','dept','协作四部',NULL,'manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO org_node VALUES ('u4','d1','user','王四','o4','manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO role_grant VALUES ('u4','d1','admin','2026-12-30T00:00:00Z','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u4','d1','u4','2026-12-30T00:00:00Z',NULL);
  -- 空域账号：u5 无任何 role_grant（空域短路夹具）
  INSERT INTO org_node VALUES ('o5','d1','dept','空域五部',NULL,'manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO org_node VALUES ('u5','d1','user','王五','o5','manual','2026-12-30T00:00:00Z',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u5','d1','u5','2026-12-30T00:00:00Z',NULL);
`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const t3U1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['board:read', 'board:write'] }).token;
const t3ReadU1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['board:read'] }).token;
const t3WriteU1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['board:write'] }).token;
const t3U3 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u3', scope: ['board:read', 'board:write'] }).token;
const t3U4 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u4', scope: ['board:read', 'board:write'] }).token;
const t3Empty = issueScopedToken(db, { im_source: 'manual', im_userid: 'u5', scope: ['board:read', 'board:write'] }).token;
const t1 = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2 = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;

const srv = createConsoleServer({ db, ontology }); let base = '';
test.before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  if (srv.listening) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
  db.close(); fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method, p, body, token) {
  const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  return { status: r.status, json: await r.json() };
}
const post = (p, body, token) => call('POST', p, body, token); const get = (p, token) => call('GET', p, undefined, token);
function boardRows(sql, ...p) {
  const d = new DatabaseSync(dbFile, { readOnly: true }); try { return d.prepare(sql).all(...p); } finally { d.close(); }
}

const BOARD_ROUTES = [
  ['POST', '/v1/board/announce'], ['GET', '/v1/board/announce'],
  ['POST', '/v1/board/notes'], ['GET', '/v1/board/notes'],
  ['POST', '/v1/board/tasks'], ['GET', '/v1/board/tasks'],
  ['POST', '/v1/board/tasks/t-id/claim'], ['POST', '/v1/board/tasks/t-id/done'],
];

test('B1 开关未开：8 条板路由全 403 PERMISSION_DENIED（t3 全 scope 亦 403）', async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  for (const [m, p] of BOARD_ROUTES) {
    const r = await call(m, p, m === 'POST' ? { domain: 'd1' } : undefined, t3U1);
    assert.equal(r.status, 403, `${m} ${p}`); assert.equal(r.json.error.code, 'PERMISSION_DENIED', JSON.stringify(r.json));
  }
});

test('B2 开关未开：既有 collab 四路由仍 403（off 行为逐字不变）', async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  const collab = await post('/v1/collab/offer', {}, t3U1);
  assert.equal(collab.status, 403); assert.equal(collab.json.error.code, 'PERMISSION_DENIED');
});

test('B3 t3 + scope 闸：t1/t2 → 403；缺 board:read 调写口 / 缺 board:write 调读口 → 403；无凭证 → 401', async () => {
  process.env.STATION_COLLAB_ENABLED = '1';
  for (const tk of [t1, t2]) {
    const r = await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y' }, tk);
    assert.equal(r.status, 403, JSON.stringify(r.json)); assert.equal(r.json.error.code, 'PERMISSION_DENIED');
  }
  const writeDenied = await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y' }, t3ReadU1);
  assert.equal(writeDenied.status, 403); assert.equal(writeDenied.json.error.code, 'PERMISSION_DENIED');
  const readDenied = await get('/v1/board/notes', t3WriteU1);
  assert.equal(readDenied.status, 403); assert.equal(readDenied.json.error.code, 'PERMISSION_DENIED');
  const noToken = await post('/v1/board/announce', { domain: 'd1' });
  assert.equal(noToken.status, 401);
});

test('B4 announce：服务端按 token 解析归属；自报键/未知键 400；跨域 403；列表域隔离', async () => {
  const ok = await post('/v1/board/announce', { domain: 'd1', title: '公告一', body: '协同公告内容' }, t3U1);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.item.org_id, 'u1'); assert.equal(ok.json.item.actor, 'org:u1');
  assert.ok(ok.json.item.id.startsWith('ann-'));
  assert.equal(ok.json.item.title, '公告一'); assert.equal(ok.json.item.body, '协同公告内容');
  assert.match(ok.json.item.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

  for (const extra of [{ actor: 'org:o1' }, { org_id: 'o1' }, { tenant_id: 't1' }, { owner: 'o1' }, { from_kind: 'bot' }, { foo: 1 }]) {
    const r = await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y', ...extra }, t3U1);
    assert.equal(r.status, 400, JSON.stringify(extra)); assert.equal(r.json.error.code, 'INVALID_ARG');
  }
  const selfClaim = await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y', actor: 'org:o1' }, t3U1);
  assert.match(selfClaim.json.error.message, /不得自报归属字段/);

  assert.equal((await post('/v1/board/announce', { title: 'x', body: 'y' }, t3U1)).status, 400, '缺 domain → 400');
  assert.equal((await post('/v1/board/announce', { domain: 'd9', title: 'x', body: 'y' }, t3U1)).status, 403, '未授权域 → 403');
  assert.equal((await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y' }, t3U3)).status, 403, 'u3 写 d1 → 403');
  assert.equal((await post('/v1/board/announce', { domain: 'd1', title: '', body: 'y' }, t3U1)).status, 400, '空 title → 400');
  assert.equal((await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y'.repeat(4001) }, t3U1)).status, 400, 'body 超 4000 → 400');

  const list = await get('/v1/board/announce', t3U1);
  assert.equal(list.status, 200); assert.ok(list.json.items.some((x) => x.id === ok.json.item.id));
  assert.equal((await get('/v1/board/announce?domain=d9', t3U1)).status, 403);
  assert.equal((await get('/v1/board/announce?domain=d1', t3U3)).status, 403);
  const u3List = await get('/v1/board/announce?domain=d2', t3U3);
  assert.equal(u3List.status, 200); assert.deepEqual(u3List.json.items, []);
});

test('B5 notes：写/读 200；u3 看不到 d1 笔记', async () => {
  const ok = await post('/v1/board/notes', { domain: 'd1', body: '笔记一' }, t3U1);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(ok.json.item.id.startsWith('note-')); assert.equal(ok.json.item.body, '笔记一');
  assert.equal(ok.json.item.org_id, 'u1'); assert.equal(ok.json.item.actor, 'org:u1');
  assert.equal((await post('/v1/board/notes', { domain: 'd1' }, t3U1)).status, 400, '空 body → 400');
  const list = await get('/v1/board/notes', t3U1);
  assert.ok(list.json.items.some((x) => x.id === ok.json.item.id));
  assert.equal((await get('/v1/board/notes?domain=d1', t3U3)).status, 403);
  assert.deepEqual((await get('/v1/board/notes?domain=d2', t3U3)).json.items, []);
});

test('B6 tasks：建单 queued / attempts 0 / 认领字段空；列表回读', async () => {
  const t1r = await post('/v1/board/tasks', { domain: 'd1', title: '任务一', body: '说明' }, t3U1);
  assert.equal(t1r.status, 200, JSON.stringify(t1r.json));
  const a = t1r.json.task;
  assert.ok(a.id.startsWith('task-')); assert.equal(a.state, 'queued'); assert.equal(a.attempts, 0);
  assert.equal(a.claimed_by, null); assert.equal(a.claimed_at, null); assert.equal(a.lease_until, null);
  assert.equal(a.org_id, 'u1'); assert.equal(a.actor, 'org:u1'); assert.equal(a.body, '说明');
  const t2r = await post('/v1/board/tasks', { domain: 'd1', title: '任务二' }, t3U1);
  assert.equal(t2r.status, 200, JSON.stringify(t2r.json)); assert.equal(t2r.json.task.body, '');
  const list = await get('/v1/board/tasks', t3U1);
  assert.ok(list.json.items.some((x) => x.id === a.id)); assert.ok(list.json.items.some((x) => x.id === t2r.json.task.id));
});

test('B7 claim 原子性：8 并发恰 1 成功；库里 claimed / attempts 1 / 租约 5 分钟', async () => {
  const tasks = await get('/v1/board/tasks', t3U1);
  const a = tasks.json.items.find((x) => x.title === '任务一');
  assert.ok(a, '前序建单缺失');

  const results = await Promise.all(Array.from({ length: 8 }, () => post(`/v1/board/tasks/${a.id}/claim`, {}, t3U1)));
  const okCount = results.filter((r) => r.status === 200).length;
  assert.equal(okCount, 1, `并发认领应恰 1 成功：${JSON.stringify(results.map((r) => r.status))}`);
  for (const r of results) {
    if (r.status !== 200) { assert.equal(r.status, 409); assert.equal(r.json.error.code, 'STATE_CONFLICT'); assert.equal(r.json.error.retryable, false); }
  }
  const row = boardRows('SELECT * FROM swarm_tasks WHERE id = ?', a.id)[0];
  assert.equal(row.state, 'claimed'); assert.equal(row.attempts, 1);
  assert.equal(row.claimed_by, 'org:u1'); assert.ok(row.claimed_at && row.lease_until);
  const leaseMs = Date.parse(row.lease_until) - Date.parse(row.claimed_at);
  assert.ok(leaseMs >= 299_000 && leaseMs <= 301_000, `租约应 5 分钟：${leaseMs}ms`);
});

test('B8 claim 冲突/越权/不存在/非法 id：重复认领 409；跨 org 404；不存在 404；非法 id 400', async () => {
  const tasks = await get('/v1/board/tasks', t3U1);
  const a = tasks.json.items.find((x) => x.title === '任务一'); const b = tasks.json.items.find((x) => x.title === '任务二');
  assert.ok(a && b, '前序建单缺失');

  const again = await post(`/v1/board/tasks/${a.id}/claim`, {}, t3U1);
  assert.equal(again.status, 409); assert.equal(again.json.error.code, 'STATE_CONFLICT'); assert.equal(again.json.error.retryable, false);
  const crossOrg = await post(`/v1/board/tasks/${b.id}/claim`, {}, t3U3);
  assert.equal(crossOrg.status, 404); assert.equal(crossOrg.json.error.code, 'NOT_FOUND');
  assert.equal((await post('/v1/board/tasks/nope-none/claim', {}, t3U1)).status, 404);
  const badId = await post('/v1/board/tasks/abc%2Fdef/claim', {}, t3U1);
  assert.equal(badId.status, 400); assert.equal(badId.json.error.code, 'INVALID_ARG');
});

test('B9 done：未认领 409；他人认领 404；认领者收口 200；重复 done 409', async () => {
  const tasks = await get('/v1/board/tasks', t3U1);
  const a = tasks.json.items.find((x) => x.title === '任务一'); const b = tasks.json.items.find((x) => x.title === '任务二');
  const queuedDone = await post(`/v1/board/tasks/${b.id}/done`, {}, t3U1);
  assert.equal(queuedDone.status, 409); assert.equal(queuedDone.json.error.code, 'STATE_CONFLICT'); assert.equal(queuedDone.json.error.retryable, false);

  const claimB = await post(`/v1/board/tasks/${b.id}/claim`, {}, t3U1);
  assert.equal(claimB.status, 200, JSON.stringify(claimB.json));
  const foreignDone = await post(`/v1/board/tasks/${b.id}/done`, {}, t3U3);
  assert.equal(foreignDone.status, 404); assert.equal(foreignDone.json.error.code, 'NOT_FOUND');
  const doneB = await post(`/v1/board/tasks/${b.id}/done`, {}, t3U1);
  assert.equal(doneB.status, 200, JSON.stringify(doneB.json)); assert.equal(doneB.json.task.state, 'done');
  const doneAgain = await post(`/v1/board/tasks/${b.id}/done`, {}, t3U1);
  assert.equal(doneAgain.status, 409); assert.equal(doneAgain.json.error.code, 'STATE_CONFLICT');
  const doneA = await post(`/v1/board/tasks/${a.id}/done`, {}, t3U1);
  assert.equal(doneA.status, 200, JSON.stringify(doneA.json)); assert.equal(doneA.json.task.state, 'done');
});

test('B10 迁移正反：0008 正向建三表、doctor 无未知扩展表；回滚拆三表、底座十四表不动；再迁移幂等建回', () => {
  const mtmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-board-migrate-'));
  const mdb = path.join(mtmp, 'console.db');
  const m = spawnSync(process.execPath, [path.join(REPO, 'apps/db/migrate.mjs'), '--db', mdb, '--json'], { encoding: 'utf8' });
  assert.equal(m.status, 0, m.stderr);
  const doc = spawnSync(process.execPath, [path.join(REPO, 'apps/db/doctor.mjs'), '--db', mdb, '--json'], { encoding: 'utf8' });
  const d = JSON.parse(doc.stdout);
  assert.equal(d.core_table_count, 14);
  assert.deepEqual(d.bad_extra_tables, []);
  for (const t of ['swarm_announce', 'swarm_notes', 'swarm_tasks']) assert.ok(d.allowed_extra_tables.includes(t), `白名单缺 ${t}`);

  let dbx = new DatabaseSync(mdb);
  const tables = () => dbx.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const t of ['swarm_announce', 'swarm_notes', 'swarm_tasks']) assert.ok(tables().includes(t), `正向缺 ${t}`);
  for (const t of ['domain', 'identity', 'role_grant', 'object_state']) assert.ok(tables().includes(t), `底座缺 ${t}`);

  const rollback = fs.readFileSync(path.join(REPO, 'apps/db/migrations/0008_swarm_board.rollback.sql'), 'utf8');
  dbx.exec(rollback);
  for (const t of ['swarm_announce', 'swarm_notes', 'swarm_tasks']) assert.ok(!tables().includes(t), `回滚后残留 ${t}`);
  for (const t of ['domain', 'identity', 'role_grant', 'object_state']) assert.ok(tables().includes(t), `回滚误拆底座 ${t}`);
  dbx.close();

  const m2 = spawnSync(process.execPath, [path.join(REPO, 'apps/db/migrate.mjs'), '--db', mdb, '--json'], { encoding: 'utf8' });
  assert.equal(m2.status, 0, m2.stderr);
  dbx = new DatabaseSync(mdb);
  for (const t of ['swarm_announce', 'swarm_notes', 'swarm_tasks']) assert.ok(tables().includes(t), `再迁移未建回 ${t}`);
  dbx.close(); fs.rmSync(mtmp, { recursive: true, force: true });
});

test('B11 空域：无授权域的 token 三 GET 返 items:[]（不查库拼 IN ()）；写口仍 403 DOMAIN_MISMATCH', async () => {
  for (const p of ['/v1/board/announce', '/v1/board/notes', '/v1/board/tasks']) {
    const r = await get(p, t3Empty);
    assert.equal(r.status, 200, `${p} ${JSON.stringify(r.json)}`);
    assert.deepEqual(r.json.items, []);
  }
  const w = await post('/v1/board/announce', { domain: 'd1', title: 'x', body: 'y' }, t3Empty);
  assert.equal(w.status, 403);
  assert.equal(w.json.error.code, 'DOMAIN_MISMATCH');
});

test('B12 NUL 剔除：title/body 含 U+0000 → 400 INVALID_ARG 且不落库；既有非空/长度断言不变', async () => {
  const before = {
    announce: boardRows('SELECT COUNT(*) AS n FROM swarm_announce')[0].n,
    notes: boardRows('SELECT COUNT(*) AS n FROM swarm_notes')[0].n,
    tasks: boardRows('SELECT COUNT(*) AS n FROM swarm_tasks')[0].n,
  };
  const nulCases = [
    ['/v1/board/announce', { domain: 'd1', title: '坏\u0000标题', body: '正文' }],
    ['/v1/board/announce', { domain: 'd1', title: '正常标题', body: '坏\u0000正文' }],
    ['/v1/board/notes', { domain: 'd1', body: '坏\u0000笔记' }],
    ['/v1/board/tasks', { domain: 'd1', title: '坏\u0000任务' }],
    ['/v1/board/tasks', { domain: 'd1', title: '正常任务', body: '坏\u0000说明' }],
  ];
  for (const [p, body] of nulCases) {
    const r = await post(p, body, t3U1);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error.code, 'INVALID_ARG', JSON.stringify(r.json));
  }
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_announce')[0].n, before.announce, 'NUL 公告不得落库');
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_notes')[0].n, before.notes, 'NUL 笔记不得落库');
  assert.equal(boardRows('SELECT COUNT(*) AS n FROM swarm_tasks')[0].n, before.tasks, 'NUL 任务不得落库');
});

test('B13 同域他人 org 认领者 done → 404 NOT_FOUND（越权=不存在；补齐夹具）', async () => {
  const created = await post('/v1/board/tasks', { domain: 'd1', title: '跨org夹具单' }, t3U1);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const id = created.json.task.id;
  const claimOther = await post(`/v1/board/tasks/${id}/claim`, {}, t3U4);
  assert.equal(claimOther.status, 200, JSON.stringify(claimOther.json));
  const doneByOwner = await post(`/v1/board/tasks/${id}/done`, {}, t3U1);
  assert.equal(doneByOwner.status, 404);
  assert.equal(doneByOwner.json.error.code, 'NOT_FOUND');
});
