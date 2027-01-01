// apps/console/test/collab-http-v1.test.mjs · RP-25 C5 协同四路由 HTTP 接线自检
// 跑法：node --test apps/console/test/collab-http-v1.test.mjs
// 口径：只核 C5 接线层（路由挂载 / t3 scope 双保险 / 身份键丢弃 / 名册检索 / 当事方 ACL / 错码映射）；
// 协同状态机与授权扣预算由 C3/C4 桥接单测覆盖，本件不重复。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueToken, issueBotToken, issueScopedToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { handleCollabRoute } from '../src/collab-http.mjs';
import { ensureCollabSchema } from '../../bridge/src/collab-schema.mjs';
import { spawnSubtask } from '../../bridge/src/collab-subtask.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.resolve(REPO, 'apps/console/test/seed.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
const T0 = '2026-12-30T00:00:00Z';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp25-c5-http-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(seedRun.status, 0, `seed 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const db = openDb(dbFile);
ensureCollabSchema(db);

// 第二域 d2（与 d1 隔离）：u2 归属 d2
db.exec(`
  INSERT INTO domain VALUES ('d2','第二域','o2','${T0}');
  INSERT INTO org_node VALUES ('o2','d2','dept','二部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u2','d2','user','同域乙','o2','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d2','viewer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u2','d2','u2','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','agent:ag.repair','d1','o1','${T0}',NULL);
`);

// 名册：ag1 / ag3 在 d1，ag2 在 d2；ag3 已停用，不应被检索到
db.prepare(`
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
`).run('ag.repair', 'o1', 'd1', '维修 Agent', '["repair"]', '["repair","search"]', null, T0);
db.prepare(`
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
`).run('ag.d2', 'o2', 'd2', '二域 Agent', '["reply"]', '["reply"]', null, T0);
db.prepare(`
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'suspended', ?)
`).run('ag.old', 'o1', 'd1', '停用 Agent', '[]', '["search"]', null, T0);

// 一条 d1 已存在的协同单（creator=u1）：供 ACL 隔离断言
db.prepare(`
  INSERT INTO collab_order
    (collab_id, object_ref, domain_id, offer_type, request_id, from_agent_id, to_agent_id, to_capability,
     creator_org_id, assignee_org_id, verifier_agent_id, state, title, summary, spec_json, result_artifacts_json,
     delegation_id, round, max_rounds, deadline_at, budget_total, budget_used, version, created_at, updated_at)
  VALUES (?, ?, ?, 'collab_offer', ?, NULL, ?, NULL, ?, ?, NULL, 'offered', ?, ?, '{"acceptance_spec":{"checks":["x"],"max_rounds":3},"required_artifacts":[]}', NULL, ?, 1, 3, ?, 10, 0, 1, ?, ?)
`).run('c1-d1', null, 'd1', 'req-seed-0001', 'ag.repair', 'u1', 'o1', '种子单', '种子说明', 'dg-seed', T0, T0, T0);

// D-02 夹具：creator 组织 u1 名下的委托 Agent ag.delegate；三张 delivered 单 + 三张授权单
const FUTURE = '2027-12-31T00:00:00.000Z';
db.prepare(`
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
`).run('ag.delegate', 'u1', 'd1', '委托 Agent', '["reply"]', '["reply"]', null, T0);
db.prepare(`
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','agent:ag.delegate','d1','u1','${T0}',NULL)
`).run();

function insertGrant(delegationId, grantee, budgetTotal, maxRiskBand, maxDepth, depth) {
  db.prepare(`
    INSERT INTO delegation_grant
      (delegation_id, issuer_org_id, grantee_agent_id, domain_id, allowed_actions_json, object_types_json,
       budget_total, budget_used, max_risk_band, max_depth, depth, parent_delegation_id, expires_at,
       status, payload_digest, signature)
    VALUES (?,?,?,?,?,?,?, 0,?,?,?,?,?, 'active', ?, ?)
  `).run(
    delegationId, 'u1', grantee, 'd1', '["accept_result"]', '["collab_offer"]',
    budgetTotal, maxRiskBand, maxDepth, depth, null, FUTURE, 'digest-test', 'sig-test'
  );
}

function insertDeliveredOrder(collabId, delegationId, objectRef, title) {
  db.prepare(`
    INSERT INTO collab_order
      (collab_id, object_ref, domain_id, offer_type, request_id, from_agent_id, to_agent_id, to_capability,
       creator_org_id, assignee_org_id, verifier_agent_id, state, title, summary, spec_json, result_artifacts_json,
       delegation_id, round, max_rounds, deadline_at, budget_total, budget_used, version, created_at, updated_at)
    VALUES (?, ?, ?, 'collab_offer', ?, NULL, ?, NULL, ?, ?, NULL, 'delivered', ?, ?, '{"acceptance_spec":{"checks":["x"],"max_rounds":3},"required_artifacts":[]}', NULL, ?, 1, 3, ?, 10, 0, 3, ?, ?)
  `).run(
    collabId, objectRef, 'd1', `req-${collabId}`, 'ag.repair', 'u1', 'o1',
    title, '协同摘要', delegationId, FUTURE, T0, T0
  );
}

// dg-depth：depth=1 / max_depth=0（实查透传后深度闸触发挂起；缺省 0 会误过）
insertGrant('dg-depth', 'ag.delegate', 10, 0, 0, 1);
insertDeliveredOrder('c2-depth', 'dg-depth', 'obj-depth', '深度超界单');
// dg-ok：depth=0 / 预算充足（正例仍 delegated_policy；risk_band 固定 0 不超 max_risk_band=0）
insertGrant('dg-ok', 'ag.delegate', 10, 0, 0, 0);
insertDeliveredOrder('c2-ok', 'dg-ok', 'obj-ok', '深度合规单');
// dg-hold：预算 0（verify 预算闸触发挂起；供 D-03 挂起卡集成用例）
insertGrant('dg-hold', 'ag.delegate', 0, 0, 0, 0);
insertDeliveredOrder('c2-hold', 'dg-hold', 'obj-hold', '挂起集成单');

const t1Boss = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2Bot = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;
const t3FullU1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['agent:read', 'collab:read', 'collab:write'] }).token;
const t3ReadU1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['collab:read'] }).token;
const t3U2 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['agent:read', 'collab:read', 'collab:write'] }).token;
const t3AgentRepair = issueScopedToken(db, { im_source: 'manual', im_userid: 'agent:ag.repair', scope: ['agent:read', 'collab:read', 'collab:write'] }).token;
const t3AgentDelegate = issueScopedToken(db, { im_source: 'manual', im_userid: 'agent:ag.delegate', scope: ['agent:read', 'collab:read', 'collab:write'] }).token;

const server = createConsoleServer({ db, ontology });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((r) => server.close(r));
  server.closeAllConnections?.();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method, route, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

function errorCode(parsed) { return parsed?.error?.code ?? parsed?.code ?? null; }

test('总开关关闭：四路由一律 PERMISSION_DENIED（默认关）', async () => {
  delete process.env.STATION_COLLAB_ENABLED;
  for (const [method, route, body] of [
    ['GET', '/v1/collab/agents'],
    ['GET', '/v1/collab/orders'],
    ['POST', '/v1/collab/orders', { to_agent: 'ag.repair' }],
    ['POST', '/v1/collab/decide', { collab_id: 'c1-d1', action: 'accept' }],
  ]) {
    const r = await call(method, route, { token: t3FullU1, body });
    assert.equal(r.status, 403, `${method} ${route} 应 403`);
    assert.equal(errorCode(r.body), 'PERMISSION_DENIED');
  }
  process.env.STATION_COLLAB_ENABLED = '1';
});

test('非 t3（t1 老板 / t2 bot）调协同路由一律 403', async () => {
  for (const token of [t1Boss, t2Bot]) {
    const r = await call('GET', '/v1/collab/agents', { token });
    assert.equal(r.status, 403);
    assert.equal(errorCode(r.body), 'PERMISSION_DENIED');
  }
});

test('t3 缺对应 scope 一律 403（只读 token 不可写单）', async () => {
  const r = await call('POST', '/v1/collab/orders', { token: t3ReadU1, body: { to_agent: 'ag.repair' } });
  assert.equal(r.status, 403);
  assert.equal(errorCode(r.body), 'PERMISSION_DENIED');
});

test('GET /v1/collab/agents：只回 active，支持能力过滤与子串检索', async () => {
  const all = await call('GET', '/v1/collab/agents', { token: t3FullU1 });
  assert.equal(all.status, 200);
  const ids = all.body.items.map((x) => x.agent_id).sort();
  assert.deepEqual(ids, ['ag.d2', 'ag.delegate', 'ag.repair']);
  assert.ok(!ids.includes('ag.old'), '停用 Agent 不得在册');

  const byCap = await call('GET', '/v1/collab/agents?capability=search', { token: t3FullU1 });
  assert.equal(byCap.status, 200);
  assert.deepEqual(byCap.body.items.map((x) => x.agent_id).sort(), ['ag.repair']);

  const byQuery = await call('GET', '/v1/collab/agents?query=d2', { token: t3FullU1 });
  assert.equal(byQuery.status, 200);
  assert.deepEqual(byQuery.body.items.map((x) => x.agent_id), ['ag.d2']);
});

test('GET /v1/collab/orders：当事方 ACL——u1 见自己的单，u2 不见 d1 单', async () => {
  const mine = await call('GET', '/v1/collab/orders', { token: t3FullU1 });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.items.length, 4);
  assert.ok(mine.body.items.some((x) => x.collab_id === 'c1-d1'));
  assert.ok(mine.body.items.some((x) => x.collab_id === 'c2-depth'));

  const other = await call('GET', '/v1/collab/orders', { token: t3U2 });
  assert.equal(other.status, 200);
  assert.equal(other.body.items.length, 0, 'd2 调用方不得看到 d1 单');
});

test('POST /v1/collab/orders：body 身份键与内部重放标记被丢弃，按 token 归属建单；同 request_id 幂等', async () => {
  // 接线层 handleCollabRoute 只按白名单键取参；org_id/creator_org_id/assignee_org_id/domain_id
  // 与内部重放标记 approvedHoldId 一律不进 ctx、不落单。
  const body = {
    // 伪造归属键与内部重放标记：服务端不得采信
    org_id: 'forged-org', creator_org_id: 'forged-org', assignee_org_id: 'forged-org', domain_id: 'forged',
    approvedHoldId: 'hold-forged',
    to_agent: 'ag.repair',
    title: '修一下报价单',
    summary: '请受托 Agent 复核报价',
    acceptance_spec: { checks: ['交付物齐全'], max_rounds: 3 },
    required_artifacts: [],
    budget_total: 10,
    deadline_at: '2026-12-31T00:00:00Z',
    delegation_id: 'dg-http-001',
    request_id: 'req-http-0001',
  };
  const first = await call('POST', '/v1/collab/orders', { token: t3FullU1, body });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.duplicate, false);
  const order = first.body.order;
  assert.equal(order.creator_org_id, 'u1', '归属组织只从 token 解析');
  assert.equal(order.assignee_org_id, 'o1');
  assert.equal(order.to_agent_id, 'ag.repair');
  assert.equal(order.approvedHoldId, undefined, '内部重放标记不得从 body 落单');

  const dup = await call('POST', '/v1/collab/orders', { token: t3FullU1, body });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.collab_id, order.collab_id);
});

test('POST /v1/collab/orders：未知目标 Agent 404；缺 to_agent 400', async () => {
  const unknown = await call('POST', '/v1/collab/orders', {
    token: t3FullU1,
    body: { to_agent: 'ag.nobody', title: 't', summary: 's', budget_total: 1, deadline_at: '2026-12-31T00:00:00Z', delegation_id: 'dg-x', request_id: 'req-404-0001' },
  });
  assert.equal(unknown.status, 404);
  assert.equal(errorCode(unknown.body), 'DOWNSTREAM_NOT_FOUND');

  const missing = await call('POST', '/v1/collab/orders', {
    token: t3FullU1,
    body: { title: 't', summary: 's', budget_total: 1, deadline_at: '2026-12-31T00:00:00Z', delegation_id: 'dg-x', request_id: 'req-400-0001' },
  });
  assert.equal(missing.status, 400);
  assert.equal(errorCode(missing.body), 'INVALID_ARG');
});

test('POST /v1/collab/decide：无标识 400；主单/子任务标识同传 400', async () => {
  const none = await call('POST', '/v1/collab/decide', { token: t3FullU1, body: { expected_version: 1 } });
  assert.equal(none.status, 400);
  assert.equal(errorCode(none.body), 'INVALID_ARG');

  const both = await call('POST', '/v1/collab/decide', {
    token: t3FullU1,
    body: { collab_id: 'c1-d1', subtask_id: 'st-1', action: 'accept', expected_version: 1 },
  });
  assert.equal(both.status, 400);
  assert.equal(errorCode(both.body), 'INVALID_ARG');

  const badAction = await call('POST', '/v1/collab/decide', {
    token: t3FullU1, body: { collab_id: 'c1-d1', action: 'explode', expected_version: 1 },
  });
  assert.equal(badAction.status, 400);
  assert.equal(errorCode(badAction.body), 'INVALID_ARG');
});

test('非白名单 /v1/collab/* 杂路由未命中：handleCollabRoute 返回 false，交既有路由/404 出口', async () => {
  const route = '/v1/collab/unknown';
  const url = new URL(route, 'http://127.0.0.1');
  const hit = await handleCollabRoute({
    req: { method: 'GET', url },
    res: {},
    route,
    who: { tokenKind: 't3' },
    claims: { scope: [] },
    db,
    url,
    readJson: async () => ({}),
    json: () => {},
    fail: () => {},
    failJsonRead: () => {},
    gateDeps4: {},
  });
  assert.equal(hit, false);
});

test('POST /v1/collab/decide：子任务正向分流 start→deliver→accept_sub 全链路，产物落库映射生效', async () => {
  // 先造一条挂在父单 c1-d1 下的子单：受托方 ag.repair，预算 10（父单剩余 10），TTL 60s
  const spawned = spawnSubtask(
    db,
    {
      parent_collab_id: 'c1-d1',
      root_object_ref: 'obj-c5',
      domain_id: 'd1',
      assignee_agent_id: 'ag.repair',
      spec: { checks: ['x'], max_rounds: 1 },
      budget_limit: 10,
      ttl_ms: 60000,
    },
    { agent_id: 'ag.repair', owner_org_id: 'o1' }
  );
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  const subtaskId = spawned.subtask_id;
  assert.equal(spawned.state, 'assigned');
  assert.equal(spawned.version, 1);

  // 负例：CAS 版本不符 → 409 STATE_CONFLICT（在 start 之前打旧版本）
  const stale = await call('POST', '/v1/collab/decide', {
    token: t3AgentRepair,
    body: { subtask_id: subtaskId, subtask_action: 'start', expected_version: 9999 },
  });
  assert.equal(stale.status, 409);
  assert.equal(errorCode(stale.body), 'STATE_CONFLICT');

  // ① 受托本人 start：assigned → working，version 2，库内同步
  const start = await call('POST', '/v1/collab/decide', {
    token: t3AgentRepair,
    body: { subtask_id: subtaskId, subtask_action: 'start', expected_version: 1 },
  });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.ok, true);
  assert.equal(start.body.state, 'working');
  assert.equal(start.body.version, 2);
  assert.equal(start.body.subtask_id, subtaskId);
  assert.equal(db.prepare('SELECT state FROM subtask_order WHERE subtask_id = ?').get(subtaskId).state, 'working');

  // ② 受托本人 deliver：working → delivered，version 3；artifacts→result_artifacts 落库，note 回传
  const artifacts = [{ kind: 'file', uri: 'src/c5.mjs', sha256: 'b'.repeat(64), size_bytes: 12 }];
  const deliver = await call('POST', '/v1/collab/decide', {
    token: t3AgentRepair,
    body: { subtask_id: subtaskId, subtask_action: 'deliver', expected_version: 2, artifacts, note: '交付说明' },
  });
  assert.equal(deliver.status, 200, JSON.stringify(deliver.body));
  assert.equal(deliver.body.ok, true);
  assert.equal(deliver.body.state, 'delivered');
  assert.equal(deliver.body.version, 3);
  assert.equal(deliver.body.note, '交付说明');
  const persistedArtifacts = JSON.parse(
    db.prepare('SELECT result_artifacts_json FROM subtask_order WHERE subtask_id = ?').get(subtaskId).result_artifacts_json
  );
  assert.ok(Array.isArray(persistedArtifacts) && persistedArtifacts.length > 0);
  assert.deepEqual(persistedArtifacts, artifacts);

  // ③ 父单创建方组织 u1 accept_sub：delivered → accepted，version 4
  const accept = await call('POST', '/v1/collab/decide', {
    token: t3FullU1,
    body: { subtask_id: subtaskId, subtask_action: 'accept_sub', expected_version: 3 },
  });
  assert.equal(accept.status, 200, JSON.stringify(accept.body));
  assert.equal(accept.body.ok, true);
  assert.equal(accept.body.state, 'accepted');
  assert.equal(accept.body.version, 4);

  // 负例：终态再 accept_sub → 409 STATE_CONFLICT
  const again = await call('POST', '/v1/collab/decide', {
    token: t3FullU1,
    body: { subtask_id: subtaskId, subtask_action: 'accept_sub', expected_version: 4 },
  });
  assert.equal(again.status, 409);
  assert.equal(errorCode(again.body), 'STATE_CONFLICT');
});

test('D-03 跨域要约拒绝：d1 调用方要约 d2 active Agent → 404 DOWNSTREAM_NOT_FOUND 且不落库', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM collab_order').get().n;
  const r = await call('POST', '/v1/collab/orders', {
    token: t3FullU1,
    body: { to_agent: 'ag.d2', title: '跨域单', summary: 'x', budget_total: 1, deadline_at: FUTURE, delegation_id: 'dg-cross', request_id: 'req-cross-0001' },
  });
  assert.equal(r.status, 404);
  assert.equal(errorCode(r.body), 'DOWNSTREAM_NOT_FOUND');
  const after = db.prepare('SELECT COUNT(*) AS n FROM collab_order').get().n;
  assert.equal(after, before, '跨域要约不得落库');
});

test('D-02 委托深度实查透传：depth=1 / max_depth=0 → 挂起（非 delegated_policy）', async () => {
  const r = await call('POST', '/v1/collab/decide', {
    token: t3AgentDelegate,
    body: { collab_id: 'c2-depth', action: 'accept_result', expected_version: 3 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.pending, true);
  assert.notEqual(r.body.sign_mode, 'delegated_policy');
});

test('D-02 正例：depth=0 预算充足 → delegated_policy（risk_band 固定 0 不超 max_risk_band=0）', async () => {
  const r = await call('POST', '/v1/collab/decide', {
    token: t3AgentDelegate,
    body: { collab_id: 'c2-ok', action: 'accept_result', expected_version: 3 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sign_mode, 'delegated_policy');
});

test('D-03 挂起卡经通用发送器过 Gate：假飞书收 1 条 interactive · Gate 收到 purpose=send · 挂起单 pending 带 card_message_id', async () => {
  // requester u1 的飞书映射（resolveFeishuReceive 按 org_id 反查）
  db.prepare(`INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('feishu','ou_u1_hold','d1','u1','${T0}',NULL)`).run();

  const feishuMsgs = [];
  const feishu = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (String(req.url).includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-hold' }));
      } else {
        feishuMsgs.push(JSON.parse(body));
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_hold_1' } }));
      }
    });
  });
  await new Promise((r) => feishu.listen(0, '127.0.0.1', r));

  const gateReqs = [];
  const gate = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      gateReqs.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ band: 'local', text: '', trace_id: 'gtrace-hold', reasons: ['ok'], seal: { recorded: true, code: 'fake', seq: 1 } }));
    });
  });
  await new Promise((r) => gate.listen(0, '127.0.0.1', r));

  process.env.FEISHU_APP_ID = 'app-hold-test';
  process.env.FEISHU_APP_SECRET = 'secret-hold-test';
  process.env.FEISHU_BASE = `http://127.0.0.1:${feishu.address().port}`;
  process.env.SOFAGENT_EGRESS_GATE_URL = `http://127.0.0.1:${gate.address().port}`;

  try {
    const r = await call('POST', '/v1/collab/decide', {
      token: t3AgentDelegate,
      body: { collab_id: 'c2-hold', action: 'accept_result', expected_version: 3 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pending, true);
    assert.equal(r.body.state, 'pending');

    assert.equal(gateReqs.length, 1, '挂起卡发送前须过一次 Gate');
    assert.equal(gateReqs[0].purpose, 'send');
    assert.equal(feishuMsgs.length, 1);
    assert.equal(feishuMsgs[0].msg_type, 'interactive');

    const hold = db.prepare("SELECT state, card_message_id FROM collab_gate_hold WHERE task_id = 'c2-hold'").get();
    assert.ok(hold, '挂起单应落库');
    assert.equal(hold.state, 'pending');
    assert.equal(hold.card_message_id, 'om_hold_1');
  } finally {
    await new Promise((r) => feishu.close(r));
    await new Promise((r) => gate.close(r));
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    delete process.env.FEISHU_BASE;
    delete process.env.SOFAGENT_EGRESS_GATE_URL;
  }
});
