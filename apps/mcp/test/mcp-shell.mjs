// apps/mcp/test/mcp-shell.mjs · M3 MCP 壳自检（RP-18 M3）
// 跑法：node apps/mcp/test/mcp-shell.mjs   退出码 0 = 全过 · 1 = 有红
// 自检：进程内起本地 console 服务 + seed 库 + token；同一动作 HTTP 直打一次、经 MCP 壳一次，逐字段对照。
// 判据覆盖：① 一致性双跑（HTTP ↔ MCP 逐字段）· ② tools/list 恰 11 件（不含 sign/reject）且 inputSchema 单一来源
//   · ③ expected_version 前置闸（handoff）与审批工具拒入 · ④ 只读工具双调全表零新增 · ⑤ 身份伪造不生效 · 失败面。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';
import { schemas } from '../../bridge/src/ports.mjs';
import { createShell } from '../server.mjs';
import { CONTEXT_TOOL_SCHEMAS } from '../context-tools.mjs';
import { COLLAB_MCP_SCHEMAS } from '../collab-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.join(REPO, 'apps/console/test/seed.mjs');

// 测试用运行期随机密钥（仅夹具，不落硬编码字面量）；与 console 服务同一份 env。
process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV ??= 'test';

const REF = 'ticket#847219';
const TASK = '01JTASK847219';
const DOMAIN = 'd1';
const T0 = '2026-11-29T00:00:00Z';
const TOOL_NAMES = ['get_object', 'create_object', 'handoff', 'precheck', 'todo', 'context_push', 'context_read', 'agent_search', 'collab_list', 'collab_offer', 'collab_decide'];

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

// ── 种子库：复用 seed.mjs（upto 2：pending_sign，u1 手上一张未决待签）───────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-mcp-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO,
  encoding: 'utf8',
  env: process.env,
});
assert.equal(seedRun.status, 0, `seed.mjs 失败：\n${seedRun.stderr}`);
const ontoFile = path.join(tmp, 'export.json');
const ontology = loadOntology(ontoFile);

const db = openDb(dbFile);
const token = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
assert.ok(token.ok, `签发 token 失败：${JSON.stringify(token.error)}`);

const pendingAp = db
  .prepare("SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL")
  .get(TASK);
assert.ok(pendingAp, '种子库应有一张未决待签');

// 他域对象（跨域读 404 对照用）
db.exec(`INSERT INTO domain VALUES ('d2','他域','o9','${T0}')`);
db.exec(`INSERT INTO org_node VALUES ('o9','d2','dept','他域部',NULL,'manual','${T0}',NULL)`);
db.exec(
  `INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
   VALUES ('cross#1','d2','tech-dev','assigned',0,'org','o9','${T0}')`
);

const server = createConsoleServer({ db, ontology });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
// 壳转发 env：base 指向本地 console 服务，token 与种子库同一身份。
process.env.SOFAGENT_API_BASE = baseUrl;
process.env.SOFAGENT_MCP_TOKEN = token.token;

// ── HTTP 直打对照helper ──────────────────────────────────────────────────────
async function httpCall(method, p, { token: tok, body } = {}) {
  const h = {};
  if (tok) h.authorization = `Bearer ${tok}`;
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + p, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 留给断言红 */
  }
  return { status: res.status, body: json };
}

// ── MCP 壳 helper（进程内直调 handler）────────────────────────────────────────
function newShell() {
  return createShell();
}
async function mcpCall(shell, id, method, params) {
  return shell.handle({ jsonrpc: '2.0', id, method, params });
}
async function mcpTool(shell, id, name, args) {
  const reply = await mcpCall(shell, id, 'tools/call', { name, arguments: args ?? {} });
  if (reply.result?.content) {
    const text = reply.result.content[0].text;
    return { reply, body: text ? JSON.parse(text) : null, isError: reply.result.isError === true, meta: reply.result._meta?.data };
  }
  return { reply, body: null, isError: reply.error != null, meta: null };
}

// 逐字段对照：updated_at 只比到秒（随跑批变动）。
function assertSameFields(a, b, fields, { secondLevel = [] } = {}) {
  for (const f of fields) assert.deepEqual(a[f], b[f], `字段 ${f} 不一致：${JSON.stringify(a[f])} ≠ ${JSON.stringify(b[f])}`);
  for (const f of secondLevel) {
    const av = a[f] ? String(a[f]).slice(0, 19) : a[f];
    const bv = b[f] ? String(b[f]).slice(0, 19) : b[f];
    assert.equal(av, bv, `字段 ${f}（秒级）不一致：${a[f]} ≠ ${b[f]}`);
  }
}

// ── 1. 握手 + tools/list（判据 2：inputSchema 单一来源）──────────────────────
const shell = newShell();
await check('initialize 握手：protocolVersion 2024-11-05 · capabilities', async () => {
  const r = await mcpCall(shell, 1, 'initialize');
  assert.equal(r.result.protocolVersion, '2024-11-05');
  assert.equal(r.result.serverInfo.name, 'sofagent-mcp');
  assert.deepEqual(r.result.capabilities.tools, { listChanged: false });
});

await check('tools/list 恰 11 件且不含 sign/reject，名字逐字一致', async () => {
  const r = await mcpCall(shell, 2, 'tools/list');
  const names = r.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...TOOL_NAMES].sort());
  assert.equal(names.includes('sign'), false);
  assert.equal(names.includes('reject'), false);
});

await check('tools/list 每件 inputSchema = ports.mjs schemas[name].input，handoff description 追加仅 pass 说明', async () => {
  const r = await mcpCall(shell, 3, 'tools/list');
  for (const t of r.result.tools) {
    if (t.name === 'handoff') {
      assert.ok(t.description.startsWith(schemas.handoff.description), 'handoff description 须保留原单一来源前缀');
      assert.ok(t.description.includes('本 MCP 通道仅允许普通交接/提交（verdict 固定 pass）'), 'handoff description 缺仅 pass 提示');
      assert.deepEqual(t.inputSchema.properties.verdict, { type: 'string', enum: ['pass'] });
      const { verdict: _v, ...restProps } = t.inputSchema.properties;
      const { verdict: _v0, ...baseProps } = schemas.handoff.input.properties;
      assert.deepEqual(restProps, baseProps);
      assert.deepEqual(t.inputSchema.required, schemas.handoff.input.required);
      assert.equal(schemas.handoff.input.properties.verdict.enum.includes('reject'), true, 'ports.mjs 原 schema 未被壳侧污染');
    } else {
      const def = schemas[t.name] || CONTEXT_TOOL_SCHEMAS[t.name] || COLLAB_MCP_SCHEMAS[t.name];
      assert.ok(def, `未知工具定义：${t.name}`);
      assert.equal(t.description, def.description, `${t.name} description 非单一来源`);
      assert.deepEqual(t.inputSchema, def.input, `${t.name} inputSchema 与定义模块不一致`);
    }
  }
});

await check('未 initialize 调 tools/list → -32002', async () => {
  const fresh = newShell();
  const r = await mcpCall(fresh, 4, 'tools/list');
  assert.equal(r.error.code, -32002);
});

await check('未知方法 → -32601', async () => {
  const r = await mcpCall(shell, 5, 'no/such/method');
  assert.equal(r.error.code, -32601);
});

// ── 2. 判据 4：只读工具双调，全表行数快照零新增 ────────────────────────────
const TABLES = [
  'domain', 'org_node', 'role_grant', 'bot_binding', 'session_link', 'task_link', 'seal_link',
  'object_state', 'handoff_record', 'approval', 'identity', 'nonce', 'reason_count', 'memory_candidate',
];
const snapshot = () => {
  const out = {};
  for (const t of TABLES) out[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  return out;
};

await check('只读工具（get_object/precheck/todo）各连调 2 次，全表行数零新增', async () => {
  const before = snapshot();
  for (let i = 0; i < 2; i++) {
    await mcpTool(shell, 10 + i, 'get_object', { object_ref: REF });
    await mcpTool(shell, 20 + i, 'precheck', { object_ref: REF });
    await mcpTool(shell, 30 + i, 'todo', {});
  }
  const after = snapshot();
  assert.deepEqual(after, before, `只读调用后行数变动：${JSON.stringify({ before, after })}`);
  // 主仓无 task_event 表：以全表行数快照 + 三账零新增为等证（术语差异留 M3 closure 口径注）。
  assert.equal(TABLES.includes('task_event'), false, '主仓 schema.sql 无 task_event 表');
});

// ── 3. 判据 1：同一动作 HTTP 直打 ↔ MCP 壳，回包逐字段一致 ─────────────────
await check('get_object 双跑：回包字段逐字段一致', async () => {
  const http = await httpCall('GET', `/v1/object/${encodeURIComponent(REF)}`, { token: token.token });
  const mcp = await mcpTool(shell, 40, 'get_object', { object_ref: REF });
  assert.equal(http.status, 200);
  assertSameFields(
    http.body,
    mcp.body,
    ['object_ref', 'domain_id', 'object_type', 'title', 'state', 'version', 'holder', 'holder_kind', 'holder_ref', 'available_actions', 'allowed_handoffs'],
    { secondLevel: ['updated_at'] }
  );
});

await check('precheck（无 action_id 分支）双跑：简包字段一致', async () => {
  const http = await httpCall('POST', '/v1/precheck', { token: token.token, body: { object_ref: REF } });
  const mcp = await mcpTool(shell, 41, 'precheck', { object_ref: REF });
  assert.equal(http.status, 200);
  assertSameFields(http.body, mcp.body, ['ok', 'object_ref', 'domain_id', 'reason_code', 'required', 'judgement_lines', 'capacity']);
});

await check('todo 双跑：sign / rework / reject_reasons 一致', async () => {
  const http = await httpCall('GET', '/v1/todo', { token: token.token });
  const mcp = await mcpTool(shell, 42, 'todo', {});
  assert.equal(http.status, 200);
  assert.deepEqual(mcp.body.sign, http.body.sign);
  assert.deepEqual(mcp.body.rework, http.body.rework);
  assert.deepEqual(mcp.body.reject_reasons, http.body.reject_reasons);
});

await check('create_object 双跑：两条草稿回执同形（draft · v1 · holder org u1）', async () => {
  const http = await httpCall('POST', '/v1/object', {
    token: token.token,
    body: { object_ref: 'ho#http-1', domain_id: DOMAIN, object_type: 'ticket', summary: 'http 建单' },
  });
  const mcp = await mcpTool(shell, 43, 'create_object', {
    object_ref: 'ho#mcp-1', domain_id: DOMAIN, object_type: 'ticket', summary: 'mcp 建单',
  });
  assert.equal(http.status, 200, `HTTP 建单失败：${JSON.stringify(http.body)}`);
  assert.equal(mcp.isError, false, `MCP 建单失败：${JSON.stringify(mcp.reply)}`);
  assertSameFields(http.body, mcp.body, ['domain_id', 'object_type', 'state', 'holder_kind', 'holder_ref']);
  assert.equal(mcp.body.version, 1);
  assert.equal(mcp.body.state, 'draft');
});

await check('handoff 成功路径双跑：reroute 改派 bot，回执版本/状态/持有者一致', async () => {
  const handBody = (ref) => ({
    object_ref: ref, action_id: 'reroute', to: 'b.triage', summary: '改派三线',
    task_id: TASK, expected_version: 1, verdict: 'pass',
  });
  const http = await httpCall('POST', '/v1/handoff', { token: token.token, body: handBody('ho#http-1') });
  const mcp = await mcpTool(shell, 44, 'handoff', handBody('ho#mcp-1'));
  assert.equal(http.status, 200, `HTTP 交接失败：${JSON.stringify(http.body)}`);
  assert.equal(mcp.isError, false, `MCP 交接失败：${JSON.stringify(mcp.meta)}`);
  assertSameFields(http.body, mcp.body, ['object_ref', 'state', 'version', 'holder']);
});

await check('MCP handoff 非 pass verdict（reject / REJECT / 空串 / 其他）→ -32602 PERMISSION_DENIED 且零 HTTP', async () => {
  const beforeOutcomes = db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all();
  const beforeHs = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  const origFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (input, init) => {
    hits.push(String(input?.url ?? input));
    return origFetch(input, init);
  };
  try {
    const variants = [
      { verdict: 'reject', action_id: 'reject', to: 'prev', reason_code: 'MISSING_DOC' },
      { verdict: 'REJECT', action_id: 'reject', to: 'prev', reason_code: 'MISSING_DOC' },
      { verdict: '', action_id: 'reroute', to: 'b.triage' },
      { verdict: 'approve', action_id: 'reroute', to: 'b.triage' },
    ];
    for (const [i, extra] of variants.entries()) {
      const r = await mcpTool(shell, 470 + i, 'handoff', {
        object_ref: REF, summary: '尝试退回', task_id: TASK, expected_version: 2, ...extra,
      });
      assert.equal(r.reply.error?.code, -32602, `verdict=${extra.verdict} 实得 ${JSON.stringify(r.reply)}`);
      assert.equal(r.reply.error.data?.code, 'PERMISSION_DENIED');
    }
    // 缺 expected_version 的 reject 也必须命中 verdict 闸，而不是只报缺版本
    const noVer = await mcpTool(shell, 479, 'handoff', {
      object_ref: REF, action_id: 'reject', to: 'prev', summary: 'x', task_id: TASK, reason_code: 'MISSING_DOC', verdict: 'reject',
    });
    assert.equal(noVer.reply.error?.code, -32602);
    assert.equal(noVer.reply.error.data?.code, 'PERMISSION_DENIED');
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(hits.some((u) => u.includes('/v1/handoff')), false, `触发了 handoff HTTP：${hits.join(',')}`);
  assert.deepEqual(db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all(), beforeOutcomes);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, beforeHs);
});

await check('MCP handoff verdict=pass：build 钉死 pass 且剥掉 reason_code，绝不写既有 approval.outcome', async () => {
  const created = await httpCall('POST', '/v1/object', {
    token: token.token,
    body: { object_ref: 'ho#mcp-safe-1', domain_id: DOMAIN, object_type: 'ticket', summary: '安全交接夹具' },
  });
  assert.equal(created.status, 200);
  const apBefore = db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all();
  const origFetch = globalThis.fetch;
  let sentBody = null;
  globalThis.fetch = async (input, init) => {
    if (String(input?.url ?? input).includes('/v1/handoff')) sentBody = JSON.parse(init.body);
    return origFetch(input, init);
  };
  let mcp;
  try {
    mcp = await mcpTool(shell, 480, 'handoff', {
      object_ref: 'ho#mcp-safe-1', action_id: 'reroute', to: 'b.triage', summary: '正常改派',
      task_id: TASK, expected_version: 1, verdict: 'pass', reason_code: 'MISSING_DOC',
    });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(mcp.isError, false, JSON.stringify(mcp.reply));
  assert.equal(sentBody.verdict, 'pass');
  assert.equal(Object.hasOwn(sentBody, 'reason_code'), false);
  const rec = db.prepare('SELECT verdict, reason_code FROM handoff_record WHERE object_ref = ? ORDER BY seq DESC LIMIT 1').get('ho#mcp-safe-1');
  assert.deepEqual({ ...rec }, { verdict: 'pass', reason_code: null });
  assert.deepEqual(db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all(), apBefore);
});

await check('MCP sign/reject 均 -32602 未知工具：不触发 HTTP、不改审批与对象状态', async () => {
  const beforeAp = db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(pendingAp.approval_id);
  const beforeVer = db.prepare('SELECT version FROM object_state WHERE object_ref = ?').get(REF).version;
  const origFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (input, init) => {
    hits.push(String(input?.url ?? input));
    return origFetch(input, init);
  };
  try {
    const mSign = await mcpTool(shell, 45, 'sign', { approval_id: pendingAp.approval_id, expected_version: 2 });
    const mReject = await mcpTool(shell, 46, 'reject', { approval_id: pendingAp.approval_id, reason_code: 'MISSING_DOC', expected_version: 2 });
    assert.equal(mSign.reply.error.code, -32602);
    assert.equal(mReject.reply.error.code, -32602);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(hits.some((u) => u.includes('/v1/sign') || u.includes('/v1/reject')), false, `触发了审批 HTTP：${hits.join(',')}`);
  assert.deepEqual(db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(pendingAp.approval_id), beforeAp);
  assert.equal(db.prepare('SELECT version FROM object_state WHERE object_ref = ?').get(REF).version, beforeVer);
});

await check('种子库待签可签：HTTP 直签 AP1 成功（为后续错误路径让出唯一待签）', async () => {
  const http = await httpCall('POST', '/v1/sign', {
    token: token.token,
    body: { approval_id: pendingAp.approval_id, expected_version: 2 },
  });
  assert.equal(http.status, 200, `HTTP 签收失败：${JSON.stringify(http.body)}`);
  assert.equal(http.body.ok, true);
});

// ── 4. 判据 3：expected_version 前置闸（壳 -32602；HTTP 内核既有 INVALID_ARG 400 并列打印）──
await check('handoff 缺 expected_version → 壳 -32602 EXPECTED_VERSION_REQUIRED（HTTP 同参 400 INVALID_ARG）', async () => {
  const body = { object_ref: REF, action_id: 'reroute', to: 'b.triage', summary: '缺版本', task_id: TASK, verdict: 'pass' };
  const http = await httpCall('POST', '/v1/handoff', { token: token.token, body });
  const mcp = await mcpTool(shell, 50, 'handoff', body);
  console.log(`    对照：HTTP ${http.status} ${http.body.error.code} · MCP ${mcp.reply.error.code} ${mcp.reply.error.data?.code}`);
  assert.equal(mcp.reply.error.code, -32602);
  assert.match(mcp.reply.error.message, /EXPECTED_VERSION_REQUIRED/);
  assert.equal(http.body.error.code, 'INVALID_ARG');
});

await check('sign/reject 即使带齐 expected_version 也返回 -32602 未知工具', async () => {
  const m1 = await mcpTool(shell, 51, 'sign', { approval_id: pendingAp.approval_id, expected_version: 2 });
  assert.equal(m1.reply.error.code, -32602);
  assert.doesNotMatch(m1.reply.error.message, /EXPECTED_VERSION_REQUIRED/);
  const m2 = await mcpTool(shell, 52, 'reject', { approval_id: 'ap-nope', reason_code: 'MISSING_DOC', expected_version: 2 });
  assert.equal(m2.reply.error.code, -32602);
});

await check('handoff expected_version 非 >=0 整数 → 壳 -32602', async () => {
  const base = { object_ref: REF, action_id: 'reroute', to: 'b.triage', summary: '版本错', task_id: TASK };
  const mcp = await mcpTool(shell, 53, 'handoff', { ...base, expected_version: -1 });
  assert.equal(mcp.reply.error.code, -32602);
  assert.equal(mcp.reply.error.data?.code, 'EXPECTED_VERSION_REQUIRED');
  const mcp2 = await mcpTool(shell, 54, 'handoff', { ...base, expected_version: '1.5' });
  assert.equal(mcp2.reply.error.code, -32602);
  assert.equal(mcp2.reply.error.data?.code, 'EXPECTED_VERSION_REQUIRED');
});

// ── 4b. R1-1/R1-2：工具名与 arguments 形态闸（壳 -32602；-32601 只留未知 method）─
await check('未知工具名 → -32602（-32601 只留未知 method）', async () => {
  const mcp = await mcpTool(shell, 80, 'record', {});
  assert.equal(mcp.reply.error.code, -32602);
});

await check('缺 name / name 非字符串 → -32602', async () => {
  const r1 = await mcpCall(shell, 81, 'tools/call', { arguments: {} });
  assert.equal(r1.error.code, -32602);
  const r2 = await mcpCall(shell, 82, 'tools/call', { name: 7, arguments: {} });
  assert.equal(r2.error.code, -32602);
});

await check('arguments 显式 null / 数组 / 原始值 → -32602（不被空值合并吞成 {}）', async () => {
  const cases = [null, ['x'], 'ticket', 1, true];
  for (const [i, v] of cases.entries()) {
    const r = await mcpCall(shell, 83 + i, 'tools/call', { name: 'todo', arguments: v });
    assert.equal(r.error.code, -32602, `arguments=${JSON.stringify(v)} 实得 ${r.error.code}`);
  }
});

await check('arguments 缺省 → 按 {} 放行，todo 成功回包', async () => {
  const r = await mcpCall(shell, 89, 'tools/call', { name: 'todo' });
  assert.ok(r.result?.content?.length === 1, `未回 content：${JSON.stringify(r)}`);
  const body = JSON.parse(r.result.content[0].text);
  assert.ok(body.sign !== undefined, `todo 回执缺 sign：${JSON.stringify(body)}`);
});

// ── 5. 判据 5：身份伪造不生效（拒收 · 不转发 · 不回显值）────────────────────
await check('todo 带 org:"u1" → -32602，不回显身份串', async () => {
  const mcp = await mcpTool(shell, 60, 'todo', { org: 'u1' });
  assert.equal(mcp.reply.error.code, -32602);
  assert.equal(mcp.reply.error.message.includes('u1'), false);
});

await check('get_object 带 org_id:"u2" → -32602，不回显身份串', async () => {
  const mcp = await mcpTool(shell, 61, 'get_object', { object_ref: REF, org_id: 'u2' });
  assert.equal(mcp.reply.error.code, -32602);
  assert.equal(mcp.reply.error.message.includes('u2'), false);
});

await check('arguments 带 actor / actor_ref → -32602', async () => {
  const mcp = await mcpTool(shell, 62, 'get_object', { object_ref: REF, actor: 'bot', actor_ref: 'b.triage' });
  assert.equal(mcp.reply.error.code, -32602);
});

await check('身份键变体 orgId/ORG_ID/actorRef/bot_id/user_id → -32602，不回显值', async () => {
  const variants = [
    ['orgId', 'leak-orgid'], ['ORG_ID', 'leak-orgid2'], ['actorRef', 'leak-actorref'],
    ['bot_id', 'leak-botid'], ['user_id', 'leak-userid'],
  ];
  for (const [i, [k, v]] of variants.entries()) {
    const r = await mcpCall(shell, 90 + i, 'tools/call', {
      name: 'get_object',
      arguments: { object_ref: REF, [k]: v },
    });
    assert.equal(r.error.code, -32602, `键 ${k} 实得 ${r.error.code}`);
    assert.equal(r.error.message.includes(v), false, `键 ${k} 回显身份串`);
  }
});

await check('原型污染字面键 __proto__/constructor/prototype → -32602，Object.prototype 未被污染', async () => {
  const protoCases = [
    ['__proto__', { polluted: 1 }],
    ['constructor', { polluted: 1 }],
    ['prototype', { polluted: 1 }],
  ];
  for (const [i, [k, v]] of protoCases.entries()) {
    const a = {};
    Object.defineProperty(a, k, { value: v, enumerable: true, writable: true, configurable: true });
    const r = await mcpCall(shell, 95 + i, 'tools/call', { name: 'todo', arguments: a });
    assert.equal(r.error.code, -32602, `键 ${k} 实得 ${r.error.code}`);
  }
  assert.equal(Object.prototype.polluted, undefined, 'Object.prototype 被污染');
  assert.equal(({}).polluted, undefined, '新对象原型被污染');
});

// ── 6. 失败面：缺 env · 坏 token · 跨域 404 ────────────────────────────────
await check('initialize 缺 SOFAGENT_API_BASE → -32603 UNAUTHENTICATED', async () => {
  const fresh = createShell();
  const env = { SOFAGENT_API_BASE: '', SOFAGENT_MCP_TOKEN: token.token };
  // 直接在子进程同口径下验：这里直调 forwardEnv 经 env 读取，fresh 壳读当前进程 env
  delete process.env.SOFAGENT_API_BASE;
  delete process.env.SOFAGENT_MCP_TOKEN;
  const r = await mcpCall(fresh, 70, 'initialize');
  assert.equal(r.error.code, -32603);
  assert.equal(r.error.data.code, 'UNAUTHENTICATED');
  process.env.SOFAGENT_API_BASE = baseUrl;
  process.env.SOFAGENT_MCP_TOKEN = token.token;
});

await check('initialize 缺 SOFAGENT_MCP_TOKEN → -32603 TOKEN_INVALID', async () => {
  const fresh = createShell();
  delete process.env.SOFAGENT_MCP_TOKEN;
  const r = await mcpCall(fresh, 71, 'initialize');
  assert.equal(r.error.code, -32603);
  assert.equal(r.error.data.code, 'TOKEN_INVALID');
  process.env.SOFAGENT_MCP_TOKEN = token.token;
});

await check('initialize 基址非回环（10.0.0.1）→ -32603 API_BASE_NOT_LOOPBACK，不进工具面', async () => {
  const fresh = createShell();
  process.env.SOFAGENT_API_BASE = 'http://10.0.0.1:8787';
  process.env.SOFAGENT_MCP_TOKEN = token.token;
  const r = await mcpCall(fresh, 75, 'initialize');
  assert.equal(r.error.code, -32603);
  assert.equal(r.error.data.code, 'API_BASE_NOT_LOOPBACK');
  process.env.SOFAGENT_API_BASE = baseUrl;
});

await check('基址 localhost 别名通过 initialize 回环白名单闸（127.0.0.1 既有路径不变）', async () => {
  const port = server.address().port;
  const fresh = createShell();
  process.env.SOFAGENT_API_BASE = `http://localhost:${port}`;
  process.env.SOFAGENT_MCP_TOKEN = token.token;
  const r = await mcpCall(fresh, 76, 'initialize');
  assert.equal(r.result?.protocolVersion, '2024-11-05', `localhost 别名被闸：${JSON.stringify(r.error)}`);
  process.env.SOFAGENT_API_BASE = baseUrl;
});

await check('非回环基址 initialize 失败后 tools/call → -32002（未初始化）', async () => {
  const fresh = createShell();
  process.env.SOFAGENT_API_BASE = 'http://10.0.0.1:8787';
  process.env.SOFAGENT_MCP_TOKEN = token.token;
  const init = await mcpCall(fresh, 77, 'initialize');
  assert.equal(init.error.data.code, 'API_BASE_NOT_LOOPBACK');
  const call = await mcpCall(fresh, 78, 'tools/call', { name: 'todo', arguments: {} });
  assert.equal(call.error.code, -32002);
  process.env.SOFAGENT_API_BASE = baseUrl;
  process.env.SOFAGENT_MCP_TOKEN = token.token;
});

await check('坏 token 调 get_object → 下游 401 码原样透传（isError）', async () => {
  const bad = createShell();
  process.env.SOFAGENT_API_BASE = baseUrl;
  process.env.SOFAGENT_MCP_TOKEN = 'bad-token-not-valid';
  const init = await mcpCall(bad, 72, 'initialize');
  assert.equal(init.result?.protocolVersion, '2024-11-05');
  const mcp = await mcpTool(bad, 73, 'get_object', { object_ref: REF });
  assert.equal(mcp.isError, true);
  assert.ok(['UNAUTHENTICATED', 'TOKEN_INVALID'].includes(mcp.meta.code), `实得 ${mcp.meta.code}`);
  process.env.SOFAGENT_MCP_TOKEN = token.token;
});

await check('跨域读 → 与 HTTP 同码同状态（404 ANCHOR_NOT_FOUND；壳不改写码值）', async () => {
  const http = await httpCall('GET', `/v1/object/${encodeURIComponent('cross#1')}`, { token: token.token });
  const mcp = await mcpTool(shell, 74, 'get_object', { object_ref: 'cross#1' });
  assert.equal(mcp.meta.httpStatus, http.status);
  assert.equal(mcp.meta.code, http.body.error.code);
  assert.ok(http.status === 404 && http.body.error.code === 'ANCHOR_NOT_FOUND', `实得 ${http.status} ${http.body.error.code}`);
});

// ── 7. 子进程 stdio 冒烟：真实起 `node server.mjs`，行分隔 JSON-RPC 往返 ──────
await check('子进程 stdio：initialize + tools/list 11 件（真实 stdin/stdout 链路）', async () => {
  const child = spawn(process.execPath, [path.join(REPO, 'apps/mcp/server.mjs')], {
    cwd: REPO,
    env: { ...process.env, SOFAGENT_API_BASE: baseUrl, SOFAGENT_MCP_TOKEN: token.token },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { out += c; });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  await new Promise((r) => setTimeout(r, 150));
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await new Promise((r) => setTimeout(r, 150));
  const lines = out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const init = lines.find((l) => l.id === 1);
  const list = lines.find((l) => l.id === 2);
  assert.ok(init, '子进程未回 initialize');
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.ok(list, '子进程未回 tools/list');
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
  child.kill('SIGKILL');
});

server.close();
db.close();

console.log(`\n全绿：${pass} 通过 · ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
