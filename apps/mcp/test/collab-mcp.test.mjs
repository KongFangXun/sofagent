// apps/mcp/test/collab-mcp.test.mjs · RP-25 C5 协同四工具 MCP 网关闭包自检
// 跑法：node --test apps/mcp/test/collab-mcp.test.mjs
// 口径：核 C5 接线层——tools/list 11 件含协同四件、schema 单一来源、身份伪造键拒收、必填前置闸、转发可达。

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueScopedToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';
import { ensureCollabSchema } from '../../bridge/src/collab-schema.mjs';
import { createShell, TOOL_NAMES } from '../server.mjs';
import { COLLAB_MCP_SCHEMAS } from '../collab-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.resolve(REPO, 'apps/console/test/seed.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.STATION_COLLAB_ENABLED = '1';
const T0 = '2026-12-30T00:00:00Z';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp25-c5-mcp-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(seedRun.status, 0, `seed 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const db = openDb(dbFile);
ensureCollabSchema(db);
db.prepare(`
  INSERT INTO actor_agent
    (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
`).run('ag.repair', 'u1', 'd1', '维修 Agent', '["repair"]', '["repair"]', null, T0);

const token = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['agent:read', 'collab:read', 'collab:write'] }).token;

const server = createConsoleServer({ db, ontology });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const shell = createShell({ env: { base, token, timeoutMs: 5000 }, preInitialized: true });

test.after(async () => {
  await new Promise((r) => server.close(r));
  server.closeAllConnections?.();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function callOn(target, id, name, args) {
  return target.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}
async function callTool(id, name, args) {
  return callOn(shell, id, name, args);
}
function parseText(reply) {
  const text = reply.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

test('tools/list 11 件含协同四件，schema 单一来源 COLLAB_MCP_SCHEMAS', async () => {
  const r = await shell.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = r.result.tools.map((t) => t.name).sort();
  assert.equal(names.length, 11);
  assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort());
  for (const t of r.result.tools) {
    const def = COLLAB_MCP_SCHEMAS[t.name];
    if (!def) continue;
    assert.equal(t.description, def.description, `${t.name} description 非单一来源`);
    assert.deepEqual(t.inputSchema, def.input, `${t.name} inputSchema 与定义模块不一致`);
  }
});

test('agent_search 经 forward 转发到 Console，回 active 名册', async () => {
  const r = await callTool(2, 'agent_search', { capability: 'repair' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  const payload = parseText(r);
  assert.equal(payload.ok, true);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].agent_id, 'ag.repair');
});

test('collab_list 经 forward 转发，回当事方主单清单', async () => {
  const r = await callTool(3, 'collab_list', {});
  assert.equal(r.error, undefined, JSON.stringify(r));
  const payload = parseText(r);
  assert.equal(payload.ok, true);
  assert.ok(Array.isArray(payload.items));
});

test('身份伪造键（org_id）拒收，不转发不回显', async () => {
  const r = await callTool(4, 'collab_offer', { org_id: 'forged', to_agent: 'ag.repair' });
  assert.equal(r.error.code, -32602);
  assert.equal(r.error.data.code, 'PERMISSION_DENIED');
  assert.equal(r.error.data.field, 'org_id');
});

test('协同四工具 schema 必填键定死：offer 带 request_id，decide 只 required expected_version', async () => {
  const r = await shell.handle({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
  const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t.inputSchema]));
  assert.deepEqual([...byName.agent_search.required].sort(), []);
  assert.deepEqual([...byName.collab_list.required].sort(), []);
  assert.deepEqual([...byName.collab_offer.required].sort(), ['budget_total', 'deadline_at', 'delegation_id', 'request_id', 'summary', 'title', 'to_agent']);
  assert.deepEqual([...byName.collab_decide.required].sort(), ['expected_version']);
});

test('必填前置闸：collab_offer 缺 request_id、collab_decide 缺 expected_version 均 -32602', async () => {
  const offer = await callTool(5, 'collab_offer', { to_agent: 'ag.repair', title: 't', summary: 's', budget_total: 1, deadline_at: '2026-12-31T00:00:00Z', delegation_id: 'dg-x' });
  assert.equal(offer.error.code, -32602);
  assert.equal(offer.error.data.code, 'INVALID_ARG');

  const decide = await callTool(6, 'collab_decide', { collab_id: 'c1', action: 'accept' });
  assert.equal(decide.error.code, -32602);
  assert.equal(decide.error.data.code, 'INVALID_ARG');
});

// 28 码顶层错误码闭集（ontology/ERROR-CODES.md 与 server.mjs ERR 表逐条对应；业务失败回执 code 不得越集）
const CLOSED_CODES = new Set([
  'UNAUTHENTICATED', 'TOKEN_INVALID', 'TOKEN_EXPIRED', 'IDENTITY_NOT_MAPPED', 'TOKEN_SECRET_NOT_SET',
  'PERMISSION_DENIED', 'DOMAIN_MISMATCH', 'CARD_MISMATCH', 'SELF_APPROVAL', 'INVALID_ARG',
  'INVALID_JSON', 'BODY_TOO_LARGE', 'SPLIT_NOT_SUPPORTED', 'ANCHOR_NOT_FOUND', 'OBJECT_EXISTS',
  'DOWNSTREAM_NOT_FOUND', 'NOT_FOUND', 'STATE_CONFLICT', 'ONTOLOGY_NOT_SET', 'GATE_DENY',
  'GATE_UNAVAILABLE', 'MEMORY_GATE_BLOCKED', 'FEISHU_KEY_NOT_SET', 'FEISHU_NOT_CONFIGURED',
  'CHAT_NOT_ALLOWED', 'HOST_TOKEN_NOT_SET', 'HOST_TOKEN_INVALID', 'INTERNAL',
]);

test('ROUTES.build 四工具经记录桩直断言：method/路径/参数位置逐条命中，身份与重放键零透传', async () => {
  const records = [];
  const stub = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const u = new URL(req.url, 'http://127.0.0.1');
        records.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: raw });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const stubBase = `http://127.0.0.1:${stub.address().port}`;
  try {
    const stubShell = createShell({ env: { base: stubBase, token, timeoutMs: 5000 }, preInitialized: true });

    await callOn(stubShell, 11, 'agent_search', { query: 'repair', capability: 'repair' });
    await callOn(stubShell, 12, 'collab_list', { state: 'offered', limit: 10, offset: 2 });
    await callOn(stubShell, 13, 'collab_offer', {
      to_agent: 'ag.repair', title: '桩断言要约', summary: '记录桩上的参数位置断言',
      acceptance_spec: { checks: ['x'], max_rounds: 3 }, required_artifacts: [],
      budget_total: 10, deadline_at: '2026-12-31T00:00:00Z', delegation_id: 'dg-stub-001', request_id: 'req-stub-0001',
    });
    await callOn(stubShell, 14, 'collab_decide', { collab_id: 'c-stub-1', action: 'accept', expected_version: 1 });
    await callOn(stubShell, 15, 'collab_decide', {
      subtask_id: 'st-stub-1', subtask_action: 'deliver', expected_version: 2,
      artifacts: [{ kind: 'file', uri: 'stub/a.mjs', sha256: 'c'.repeat(64), size_bytes: 7 }], note: 'n',
    });

    assert.equal(records.length, 5, '记录桩须真收到 5 条转发请求');
    const [search, list, offer, decide, decideSub] = records;

    // GET /v1/collab/agents：参数在 query，body 为空
    assert.equal(search.method, 'GET');
    assert.equal(search.path, '/v1/collab/agents');
    assert.equal(search.query.query, 'repair');
    assert.equal(search.query.capability, 'repair');
    assert.equal(search.body, '');

    // GET /v1/collab/orders：参数在 query，body 为空
    assert.equal(list.method, 'GET');
    assert.equal(list.path, '/v1/collab/orders');
    assert.equal(list.query.state, 'offered');
    assert.equal(list.query.limit, '10');
    assert.equal(list.query.offset, '2');
    assert.equal(list.body, '');

    // POST /v1/collab/orders：参数在 JSON body，query 为空
    assert.equal(offer.method, 'POST');
    assert.equal(offer.path, '/v1/collab/orders');
    assert.deepEqual(offer.query, {});
    const offerBody = JSON.parse(offer.body);
    assert.equal(offerBody.to_agent, 'ag.repair');
    assert.equal(offerBody.title, '桩断言要约');
    assert.equal(offerBody.delegation_id, 'dg-stub-001');
    assert.equal(offerBody.request_id, 'req-stub-0001');

    // POST /v1/collab/decide：参数在 JSON body，query 为空
    assert.equal(decide.method, 'POST');
    assert.equal(decide.path, '/v1/collab/decide');
    assert.deepEqual(decide.query, {});
    const decideBody = JSON.parse(decide.body);
    assert.equal(decideBody.collab_id, 'c-stub-1');
    assert.equal(decideBody.action, 'accept');
    assert.equal(decideBody.expected_version, 1);

    // POST /v1/collab/decide（子任务分流）：子任务键在 JSON body，不带主单标识
    assert.equal(decideSub.method, 'POST');
    assert.equal(decideSub.path, '/v1/collab/decide');
    assert.deepEqual(decideSub.query, {});
    const subBody = JSON.parse(decideSub.body);
    assert.equal(subBody.subtask_id, 'st-stub-1');
    assert.equal(subBody.subtask_action, 'deliver');
    assert.equal(subBody.expected_version, 2);
    assert.ok(Array.isArray(subBody.artifacts));
    assert.equal(subBody.artifacts.length, 1);
    assert.equal(subBody.note, 'n');
    assert.ok(!('collab_id' in subBody), '子任务分流不得带 collab_id');
    assert.ok(!('action' in subBody), '子任务分流不得带主单 action');

    // 身份归属键与内部重放标记一律不进转发 body
    const forbidden = ['org_id', 'owner_org_id', 'creator_org_id', 'assignee_org_id', 'approvedHoldId'];
    for (const rec of records) {
      const bodyKeys = rec.body ? Object.keys(JSON.parse(rec.body)) : [];
      for (const k of forbidden) assert.ok(!bodyKeys.includes(k), `${k} 不得进转发 body`);
    }
  } finally {
    await new Promise((r) => stub.close(r));
  }
});

test('collab_offer / collab_decide POST 转发 happy path：不触发身份闸，回执含 ok 字段；业务失败码属 28 码闭集', async () => {
  const offerArgs = {
    to_agent: 'ag.repair',
    title: 'MCP 转发要约',
    summary: '经 MCP 壳 POST /v1/collab/orders 转发建单',
    acceptance_spec: { checks: ['交付物齐全'], max_rounds: 3 },
    required_artifacts: [],
    budget_total: 10,
    deadline_at: '2026-12-31T00:00:00Z',
    delegation_id: 'dg-mcp-001',
    request_id: 'req-mcp-offer-001',
  };
  const offerReply = await callTool(21, 'collab_offer', offerArgs);
  assert.equal(offerReply.error, undefined, JSON.stringify(offerReply));
  const offerPayload = parseText(offerReply);
  assert.ok(offerPayload && typeof offerPayload === 'object' && !Array.isArray(offerPayload));
  assert.ok('ok' in offerPayload, '回执须含 ok 字段');
  if (offerPayload.ok === false) {
    assert.ok(CLOSED_CODES.has(offerPayload.code), `offer 失败码须在 28 码闭集：${offerPayload.code}`);
    return;
  }
  assert.equal(offerPayload.ok, true);
  const collabId = offerPayload.order?.collab_id ?? offerPayload.collab_id;
  assert.ok(collabId, 'happy path 回执须带 collab_id');

  const decideReply = await callTool(22, 'collab_decide', { collab_id: collabId, action: 'accept', expected_version: 1 });
  assert.equal(decideReply.error, undefined, JSON.stringify(decideReply));
  const decidePayload = parseText(decideReply);
  assert.ok(decidePayload && typeof decidePayload === 'object' && !Array.isArray(decidePayload));
  assert.ok('ok' in decidePayload, 'decide 回执须含 ok 字段');
  if (decidePayload.ok === false) {
    assert.ok(CLOSED_CODES.has(decidePayload.code), `decide 失败码须在 28 码闭集：${decidePayload.code}`);
    return;
  }
  assert.equal(decidePayload.ok, true);
});
