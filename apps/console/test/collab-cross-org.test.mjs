// apps/console/test/collab-cross-org.test.mjs · RP-28 P3 跨实例 collab 自检
// 跑法：node --test apps/console/test/collab-cross-org.test.mjs
// 口径：两 org（双令牌）在同一 Console 走通既有四路由 + 新只读 GET /v1/collab/reconcile 双账对拍；
// 身份防撞（actor_agent 同域同名 → OBJECT_EXISTS / 409）；off 行为逐字不变；不连真实网络/生产。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

const T0 = '2026-12-30T00:00:00.000Z';
const FUTURE = '2027-12-31T00:00:00.000Z';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p3-cross-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(seedRun.status, 0, `seed 失败：${seedRun.stderr}`);
// 全新迁移库：0008 板三表由 migrate 子进程补上（与 `up` 启动同序）
const migrateRun = spawnSync(process.execPath, [path.join(REPO, 'apps/db/migrate.mjs'), '--db', dbFile, '--json'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(migrateRun.status, 0, migrateRun.stderr);

const { openDb } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken, issueToken, issueBotToken } = await import('../../bridge/src/identity.mjs');
const { createConsoleServer } = await import('../src/server.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { registerAgent } = await import('../../bridge/src/collab-actor.mjs');

const db = openDb(dbFile);
ensureCollabSchema(db);
const ontology = loadOntology(path.join(tmp, 'export.json'));

// 夹具：d1 域两 org（o1/u1 + ag.host；o2/u2 + ag.peer），d2 域第三人 o3/u3
// seed 落的 u1 identity 指到 org_id='u1'、role_grant 为 signer；对齐到 o1 / admin
db.exec(`
  UPDATE identity SET org_id = 'o1' WHERE im_source = 'manual' AND im_userid = 'u1';
  DELETE FROM role_grant WHERE org_id = 'u1' AND domain_id = 'd1';
  INSERT INTO role_grant VALUES ('u1','d1','admin','${T0}','admin',NULL);
  INSERT INTO org_node VALUES ('o2','d1','dept','协作二部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u2','d1','user','协作乙','o2','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d1','admin','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u2','d1','o2','${T0}',NULL);
  INSERT INTO domain VALUES ('d2','第二域','o3','${T0}');
  INSERT INTO org_node VALUES ('o3','d2','dept','二部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u3','d2','user','第三人','o3','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u3','d2','admin','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u3','d2','o3','${T0}',NULL);
`);

const actorSql = `
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
`;
db.prepare(actorSql).run('ag.host', 'o1', 'd1', '接待 Agent', '["reply"]', '["reply"]', null, T0);
db.prepare(actorSql).run('ag.peer', 'o2', 'd1', '协作 Agent', '["reply"]', '["reply"]', null, T0);
db.prepare(actorSql).run('ag.other', 'o1', 'd1', '旁观 Agent', '["reply"]', '["reply"]', null, T0);
db.exec(`
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','agent:ag.peer','d1','o2','${T0}',NULL)
`);
db.exec(`
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','agent:ag.host','d1','o1','${T0}',NULL)
`);
db.exec(`
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','agent:ag.other','d1','o1','${T0}',NULL)
`);

function issue(u, scope) {
  const r = issueScopedToken(db, { im_source: 'manual', im_userid: u, scope });
  assert.equal(r.ok, true, `令牌签发失败 ${u}: ${JSON.stringify(r.error)}`);
  return r.token;
}
const t3o1 = issue('u1', ['agent:read', 'collab:read', 'collab:write']);
const t3o2 = issue('u2', ['agent:read', 'collab:read', 'collab:write']);
const t3AgentPeer = issue('agent:ag.peer', ['agent:read', 'collab:read', 'collab:write']);
const t3AgentHost = issue('agent:ag.host', ['agent:read', 'collab:read', 'collab:write']);
const t3AgentOther = issue('agent:ag.other', ['agent:read', 'collab:read', 'collab:write']);
const t1Plain = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2Bot = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;
const t3ReadO2 = issue('u2', ['collab:read']);
const t3o3 = issue('u3', ['collab:read', 'collab:write']);
const t3WriteO2 = issue('u2', ['collab:write']);

process.env.STATION_COLLAB_ENABLED = '1';
const srv = createConsoleServer({ db, ontology });
let base = '';
test.before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  if (srv.listening) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method, route, third, fourth) {
  const headers = { 'content-type': 'application/json' };
  // GET 站点传 token（第三参字符串）；POST 站点传 body（第三参对象）+ token（第四参）
  const token = typeof third === 'string' ? third : fourth;
  const body = typeof third === 'string' ? fourth : third;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json };
}
const errCode = (j) => j?.error?.code ?? j?.code ?? null;

let order1 = null;
let order2 = null;
let reqSeq = 0;
function offerBody(over = {}) {
  reqSeq += 1;
  return {
    to_agent: 'ag.peer',
    title: `跨实例协同单 ${reqSeq}`,
    summary: '两 org 双令牌 e2e 对拍夹具单',
    acceptance_spec: { checks: ['x'], max_rounds: 3 },
    required_artifacts: [],
    budget_total: 10,
    deadline_at: FUTURE,
    delegation_id: `dg-p3-${reqSeq}`,
    request_id: `req-p3-${String(reqSeq).padStart(6, '0')}`,
    ...over,
  };
}
const artifacts = () => [{ kind: 'file', uri: 'src/p3.mjs', sha256: 'c'.repeat(64), size_bytes: 12 }];

test('P3-1 跨 org 双令牌 e2e：四路由全走通（检索→建单→accept→submit_result→accept_result→closed）', async () => {
  const agents = await call('GET', '/v1/collab/agents?query=协作', t3o1);
  assert.equal(agents.status, 200, JSON.stringify(agents.json));
  const peer = agents.json.items.find((x) => x.agent_id === 'ag.peer');
  assert.ok(peer, 'o1 名册检索应见 o2 的 ag.peer');
  assert.equal(peer.owner_org_id, 'o2');

  const created = await call('POST', '/v1/collab/orders', offerBody(), t3o1);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.order.assignee_org_id, 'o2');
  order1 = created.json.collab_id;

  const accept = await call('POST', '/v1/collab/decide', { collab_id: order1, action: 'accept', expected_version: 1 }, t3AgentPeer);
  assert.equal(accept.status, 200, JSON.stringify(accept.json));
  assert.equal(accept.json.order.state, 'accepted');

  const submit = await call('POST', '/v1/collab/decide', { collab_id: order1, action: 'submit_result', expected_version: 2, artifacts: artifacts() }, t3AgentPeer);
  assert.equal(submit.status, 200, JSON.stringify(submit.json));
  assert.equal(submit.json.order.state, 'delivered');

  const close = await call('POST', '/v1/collab/decide', { collab_id: order1, action: 'accept_result', expected_version: 3 }, t3o1);
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal(close.json.order.state, 'closed');

  const mine = await call('GET', '/v1/collab/orders', t3o1);
  const theirs = await call('GET', '/v1/collab/orders', t3o2);
  assert.equal(mine.status, 200);
  assert.equal(theirs.status, 200);
  const o1row = mine.json.items.find((x) => x.collab_id === order1);
  const o2row = theirs.json.items.find((x) => x.collab_id === order1);
  assert.ok(o1row && o2row, '两侧当事方均应见该单');
  assert.equal(o1row.state, 'closed');
  assert.equal(o1row.version, 4);
  assert.equal(o2row.state, 'closed');
  assert.equal(o2row.version, 4);
});

test('P3-2 reject_result 分支跨 org：交付后退回，按返回记 state/round', async () => {
  const created = await call('POST', '/v1/collab/orders', offerBody({ title: '退回夹具单' }), t3o1);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  order2 = created.json.collab_id;

  const accept = await call('POST', '/v1/collab/decide', { collab_id: order2, action: 'accept', expected_version: 1 }, t3AgentPeer);
  assert.equal(accept.status, 200, JSON.stringify(accept.json));
  const submit = await call('POST', '/v1/collab/decide', { collab_id: order2, action: 'submit_result', expected_version: 2, artifacts: artifacts() }, t3AgentPeer);
  assert.equal(submit.status, 200, JSON.stringify(submit.json));

  const reject = await call('POST', '/v1/collab/decide', { collab_id: order2, action: 'reject_result', expected_version: 3, reason_code: 'TESTS_FAIL' }, t3o1);
  assert.equal(reject.status, 200, JSON.stringify(reject.json));
  assert.ok(['accepted', 'rejected_final'].includes(reject.json.order.state));
  assert.ok(Number.isInteger(reject.json.order.version));
});

test('P3-3 reconcile 双账对拍：两 org 同值、恰 11 键、consistent=true、event_count=4/version=4', async () => {
  const r1 = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o1);
  const r2 = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o2);
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  const a = r1.json;
  const b = r2.json;
  const expectKeys = ['ok', 'collab_id', 'viewer_org_id', 'viewer_role', 'state', 'version', 'event_count', 'order_digest', 'event_digest', 'digest', 'consistent'];
  assert.deepEqual(Object.keys(a).sort(), [...expectKeys].sort());
  assert.deepEqual(Object.keys(b).sort(), [...expectKeys].sort());
  assert.equal(a.viewer_org_id, 'o1');
  assert.equal(a.viewer_role, 'creator');
  assert.equal(b.viewer_org_id, 'o2');
  assert.equal(b.viewer_role, 'assignee');
  for (const k of ['digest', 'order_digest', 'event_digest', 'state', 'version', 'event_count', 'consistent']) {
    assert.deepEqual(a[k], b[k], `两 org 对拍 ${k} 应相等`);
  }
  assert.equal(a.consistent, true);
  assert.equal(a.event_count, 4);
  assert.equal(a.version, 4);
  assert.equal(a.state, 'closed');
  for (const k of ['digest', 'order_digest', 'event_digest']) {
    assert.match(a[k], /^sha256:[0-9a-f]{64}$/);
  }
});

test('P3-4 事件归属跨 org：4 事件 action / actor_org_id / actor_agent_id 序列正确', async () => {
  const rows = db.prepare(
    `SELECT action, actor_org_id, actor_agent_id FROM collab_event WHERE ref_kind = 'offer' AND ref_id = ? ORDER BY ts ASC, event_id ASC`
  ).all(order1);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.action), ['create', 'accept', 'submit_result', 'accept_result']);
  assert.deepEqual(rows.map((r) => r.actor_org_id), ['o1', 'o2', 'o2', 'o1']);
  assert.ok(rows.every((r) => r.actor_org_id));
  assert.equal(rows[1].actor_agent_id, 'ag.peer');
  assert.equal(rows[2].actor_agent_id, 'ag.peer');
});

test('P3-5 reconcile 非常量：多插一条事件后 consistent=false 且 digest 改变（证对拍不是常量）', async () => {
  const before = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o1);
  assert.equal(before.status, 200);
  const beforeDigest = before.json.digest;
  db.prepare(`
    INSERT INTO collab_event (event_id, ref_kind, ref_id, actor_agent_id, actor_org_id, delegation_id, action, sign_mode, on_behalf_of_org_id, detail_json, ts)
    VALUES (?, 'offer', ?, NULL, 'o1', NULL, 'reconcile_probe', 'auto_rule', NULL, '{}', ?)
  `).run(crypto.randomUUID(), order1, new Date().toISOString());
  const after = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o1);
  assert.equal(after.status, 200, JSON.stringify(after.json));
  assert.equal(after.json.consistent, false);
  assert.notEqual(after.json.digest, beforeDigest);
});

test('P3-6 reconcile 越权 / 入参 / scope：404 NOT_FOUND · 400 INVALID_ARG · 200 只读票 · 401 · 403', async () => {
  const other = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o3);
  assert.equal(other.status, 404);
  assert.equal(errCode(other.json), 'NOT_FOUND');

  const missing = await call('GET', '/v1/collab/reconcile?collab_id=no-such-collab', t3o1);
  assert.equal(missing.status, 404);
  assert.equal(errCode(missing.json), 'NOT_FOUND');

  const empty = await call('GET', '/v1/collab/reconcile?collab_id=', t3o1);
  assert.equal(empty.status, 400);
  assert.equal(errCode(empty.json), 'INVALID_ARG');

  const noParam = await call('GET', '/v1/collab/reconcile', t3o1);
  assert.equal(noParam.status, 400);
  assert.equal(errCode(noParam.json), 'INVALID_ARG');

  const readOnly = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3ReadO2);
  assert.equal(readOnly.status, 200);

  const anon = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`);
  assert.equal(anon.status, 401);

  const writeOnly = await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3WriteO2);
  assert.equal(writeOnly.status, 403);
  assert.equal(errCode(writeOnly.json), 'PERMISSION_DENIED');
});

test('P3-7 同名同域撞名：registerAgent OBJECT_EXISTS；唯一索引兜底；跨域 / 异名不撞；同 agent_id 仍撞', () => {
  const dupName = registerAgent(db, { agent_id: 'ag.alias', owner_org_id: 'o9', domain_id: 'd1', name: '协作 Agent' });
  assert.equal(dupName.ok, false);
  assert.equal(dupName.code, 'OBJECT_EXISTS');
  assert.match(dupName.message, /同域同名 Agent 已存在：协作 Agent/);

  assert.throws(() => {
    db.prepare(actorSql).run('ag.alias2', 'o9', 'd1', '协作 Agent', '[]', '[]', null, T0);
  }, /UNIQUE/i);

  const otherName = registerAgent(db, { agent_id: 'ag.alias3', owner_org_id: 'o9', domain_id: 'd1', name: '接待 Agent 二号' });
  assert.equal(otherName.ok, true);

  const otherDomain = registerAgent(db, { agent_id: 'ag.alias4', owner_org_id: 'o3', domain_id: 'd2', name: '协作 Agent' });
  assert.equal(otherDomain.ok, true);

  const dupId = registerAgent(db, { agent_id: 'ag.peer', owner_org_id: 'o2', domain_id: 'd1', name: '另一个名字' });
  assert.equal(dupId.ok, false);
  assert.equal(dupId.code, 'OBJECT_EXISTS');
  assert.match(dupId.message, /Agent 已存在：ag\.peer/);
});

test('P3-8 reconcile 只读：对拍前后 collab_order / collab_event / delegation_grant 三表计数不变', async () => {
  const counts = () => ({
    order: db.prepare('SELECT COUNT(*) AS n FROM collab_order').get().n,
    event: db.prepare('SELECT COUNT(*) AS n FROM collab_event').get().n,
    grant: db.prepare('SELECT COUNT(*) AS n FROM delegation_grant').get().n,
  });
  const before = counts();
  await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o2);
  await call('GET', `/v1/collab/reconcile?collab_id=${order1}`, t3o1);
  const after = counts();
  assert.deepEqual(before, after);
});

test('P3-9 开关 off：另起未开开关实例，reconcile 与既有四路由一律 403 PERMISSION_DENIED', async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  const srvOff = createConsoleServer({ db, ontology });
  await new Promise((r) => srvOff.listen(0, '127.0.0.1', r));
  const baseOff = `http://127.0.0.1:${srvOff.address().port}`;
  try {
    const cases = [
      ['GET', '/v1/collab/agents', undefined],
      ['GET', '/v1/collab/orders', undefined],
      ['GET', `/v1/collab/reconcile?collab_id=${order1}`, undefined],
      ['POST', '/v1/collab/orders', {}],
      ['POST', '/v1/collab/decide', {}],
    ];
    for (const [m, p, body] of cases) {
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${t3o1}` };
      const res = await fetch(baseOff + p, { method: m, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const j = await res.json();
      assert.equal(res.status, 403, `${m} ${p}`);
      assert.equal(errCode(j), 'PERMISSION_DENIED');
    }
  } finally {
    await new Promise((r) => srvOff.close(r));
    srvOff.closeAllConnections?.();
    process.env.STATION_COLLAB_ENABLED = '1';
  }
});

test('P3-10 t1/t2 票与无凭证：collab 路由 403 PERMISSION_DENIED；无凭证 401', async () => {
  const cases = [
    ['GET', '/v1/collab/agents', undefined],
    ['GET', '/v1/collab/orders', undefined],
    ['POST', '/v1/collab/orders', {}],
    ['POST', '/v1/collab/decide', {}],
    ['GET', '/v1/collab/reconcile?collab_id=x', undefined],
  ];
  for (const tk of [t1Plain, t2Bot]) {
    for (const [m, p, body] of cases) {
      const r = await call(m, p, body, tk);
      assert.equal(r.status, 403, `${m} ${p} ${JSON.stringify(r.json)}`);
      assert.equal(errCode(r.json), 'PERMISSION_DENIED');
    }
  }
  const anon = await call('GET', '/v1/collab/orders');
  assert.equal(anon.status, 401);
});

test('P3-11 自单（creator=assignee 同 org）role 边界：同 org 旁观 agent 抢领 403；目标 agent 与创建人按既有角色口径推进', async () => {
  const created = await call('POST', '/v1/collab/orders', offerBody({
    to_agent: 'ag.host', title: '自单夹具', request_id: 'req-p3-self-001', delegation_id: 'dg-p3-self-1',
  }), t3o1);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const selfId = created.json.collab_id;

  // 同 org 旁观 agent：assignee 身份不匹配 → 403 PERMISSION_DENIED（role 边界）
  const otherAccept = await call('POST', '/v1/collab/decide', { collab_id: selfId, action: 'accept', expected_version: 1 }, t3AgentOther);
  assert.equal(otherAccept.status, 403);
  assert.equal(errCode(otherAccept.json), 'PERMISSION_DENIED');

  // 正确角色：目标 agent accept → submit_result；创建人 accept_result 收口
  const accept = await call('POST', '/v1/collab/decide', { collab_id: selfId, action: 'accept', expected_version: 1 }, t3AgentHost);
  assert.equal(accept.status, 200, JSON.stringify(accept.json));
  const submit = await call('POST', '/v1/collab/decide', { collab_id: selfId, action: 'submit_result', expected_version: 2, artifacts: artifacts() }, t3AgentHost);
  assert.equal(submit.status, 200, JSON.stringify(submit.json));
  const close = await call('POST', '/v1/collab/decide', { collab_id: selfId, action: 'accept_result', expected_version: 3 }, t3o1);
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal(close.json.order.state, 'closed');
});
