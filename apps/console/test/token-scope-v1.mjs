// apps/console/test/token-scope-v1.mjs · t3 scoped agent token、MCP 防代签与并发转发隔离测试
// 跑法：node apps/console/test/token-scope-v1.mjs   退出码 0 = 全过 · 1 = 有红
// 覆盖：
//   1 t3 按 scope 放行只读 / 预检 / 建草稿，无 scope 对应接口 403；未列路由默认 403
//   2 签发器拒签含 sign/reject 的 scope；手工签非法 scope 的 t3 验签拒认；合法 t3 直签直退 403
//   3 带 x-sofagent-mcp-forward: 1 + 老板 t1 调 /v1/sign、/v1/reject 一律 403 且不改库；直连无头仍可签
//   4 MCP stdio 子进程配老板 t1：sign/reject 得 -32602 且代理零审批 HTTP；配受限 t3 get_object 成功
//   5 refresh 换发新 jti 并立即作废旧 jti；过期不可续；扩 scope 拒；撤销与只读库验签；本人自助撤边界
//   6 两个不同 org/域 t3 token 经 forwardRequest env.token 并发请求，Bearer 与响应归属零串号
//   7 t1/t2 原行为与 CLI issue / issue-scoped / revoke-scoped 兼容

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import {
  issueToken,
  issueBotToken,
  issueScopedToken,
  verifyToken,
  refreshScopedToken,
  revokeScopedToken,
  ALLOWED_AGENT_SCOPES,
  SCOPED_TOKEN_TTL_SECONDS,
} from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { forwardRequest } from '../../mcp/forward.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.join(HERE, 'seed.mjs');
const IDENTITY_CLI = path.join(REPO, 'apps/bridge/src/identity.mjs');
const MCP_BIN = path.join(REPO, 'apps/mcp/server.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV ??= 'test';
const signingKey = process.env.SOFAGENT_TOKEN_SECRET;

const REF = 'ticket#847219';
const TASK = '01JTASK847219';
const T0 = '2026-11-29T00:00:00Z';
const MCP_DENY_MSG = 'MCP 转发通道禁止直签/直退审批，请由本人点击飞书审批卡';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.stack ?? e.message}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-t3scope-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO,
  encoding: 'utf8',
  env: process.env,
});
assert.equal(seedRun.status, 0, `seed 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const db = openDb(dbFile);

// 第二个人与第二个域：用于跨人撤销与并发归属测试
const OTHER_DOMAIN = 'd2';
const OTHER_ORG = 'u9';
db.exec(`
  INSERT INTO domain VALUES ('${OTHER_DOMAIN}','他域','o9','${T0}');
  INSERT INTO org_node VALUES ('o9','${OTHER_DOMAIN}','dept','他域部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('${OTHER_ORG}','${OTHER_DOMAIN}','user','他域人','o9','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('${OTHER_ORG}','${OTHER_DOMAIN}','viewer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','${OTHER_ORG}','${OTHER_DOMAIN}','${OTHER_ORG}','${T0}',NULL);
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('other#1','${OTHER_DOMAIN}','tech-dev','assigned',0,'org','${OTHER_ORG}','${T0}');
`);
// 同域另一人 u2：验证不能借撤销路由撤别人 token
db.exec(`
  INSERT INTO org_node VALUES ('u2','d1','user','同域乙','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d1','viewer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u2','d1','u2','${T0}',NULL);
`);

const bossT1 = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
const otherT1 = issueToken(db, { im_source: 'manual', im_userid: OTHER_ORG });
assert.ok(bossT1.ok && otherT1.ok);

const server = createConsoleServer({ db, ontology });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function api(method, p, { bearer, body, headers = {} } = {}) {
  const h = { ...headers };
  if (bearer) h.authorization = `Bearer ${bearer}`;
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + p, { method, headers: h, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** 测试用真密钥手签任意 payload（用于构造绕过签发器的非法 scope / 过期 claims） */
function mintSigned(ver, claims) {
  const bodyPart = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const unsigned = `${ver}.${bodyPart}`;
  const mac = crypto.createHmac('sha256', signingKey).update(unsigned, 'utf8').digest('base64url');
  return `${unsigned}.${mac}`;
}

const baseT3Claims = (extra = {}) => {
  const iat = Math.floor(Date.now() / 1000);
  return {
    scope: ['todo:read'],
    jti: crypto.randomUUID(),
    org_id: 'u1',
    im_source: 'manual',
    im_userid: 'u1',
    iat,
    exp: iat + SCOPED_TOKEN_TTL_SECONDS,
    ...extra,
  };
};

// 在创建任何 token_revocation 表之前，用只读连接验 t3（证明验签路径不做 DDL）
{
  const manualT3 = mintSigned('t3', baseT3Claims());
  const roDb = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const v = verifyToken(roDb, manualT3);
    assert.equal(v.ok, true, JSON.stringify(v.error ?? {}));
  } finally {
    roDb.close();
  }
}

// ── 1. scope 权限映射 ──────────────────────────────────────────────
await check('t3 带 object:read 能读对象，缺 object:read 调读对象 403', async () => {
  const r = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] });
  assert.equal(r.ok, true);
  assert.equal(r.claims.exp - r.claims.iat, 3600);
  const okRead = await api('GET', `/v1/object/${encodeURIComponent(REF)}`, { bearer: r.token });
  assert.equal(okRead.status, 200, JSON.stringify(okRead.body));
  assert.equal(okRead.body.object_ref, REF);

  const noRead = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] });
  const denied = await api('GET', `/v1/object/${encodeURIComponent(REF)}`, { bearer: noRead.token });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'PERMISSION_DENIED');
});

await check('t3 带 todo:read 能调 /v1/todo，缺 todo:read 403，未列只读路由默认 403', async () => {
  const todoTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] });
  const okTodo = await api('GET', '/v1/todo', { bearer: todoTok.token });
  assert.equal(okTodo.status, 200);
  assert.ok(Array.isArray(okTodo.body.sign));
  const noTodo = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] });
  const denied = await api('GET', '/v1/todo', { bearer: noTodo.token });
  assert.equal(denied.status, 403);
  // 未在白名单映射里的路由（stuck/facts/card/adopt）即使 token 带满闭集 scope 也 403
  const full = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: [...ALLOWED_AGENT_SCOPES] });
  for (const [m, p] of [['GET', '/v1/stuck'], ['GET', '/v1/facts'], ['POST', '/v1/adopt'], ['POST', '/v1/card']]) {
    const r = await api(m, p, { bearer: full.token, body: m === 'POST' ? {} : undefined });
    assert.equal(r.status, 403, `${p} 实得 ${r.status}`);
    assert.equal(r.body.error.code, 'PERMISSION_DENIED');
  }
});

await check('t3 object:create / precheck:read / handoff:write 走原内核闸', async () => {
  const all = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: [...ALLOWED_AGENT_SCOPES] });
  const created = await api('POST', '/v1/object', {
    bearer: all.token,
    body: { object_ref: 't3-draft#1', domain_id: 'd1', object_type: 'ticket', summary: 't3 建草稿' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pc = await api('POST', '/v1/precheck', { bearer: all.token, body: { object_ref: REF } });
  assert.equal(pc.status, 200, JSON.stringify(pc.body));
  const ho = await api('POST', '/v1/handoff', {
    bearer: all.token,
    body: {
      object_ref: 't3-draft#1', action_id: 'reroute', to: 'b.triage', summary: 't3 改派',
      task_id: TASK, expected_version: 1, verdict: 'pass',
    },
  });
  assert.equal(ho.status, 200, JSON.stringify(ho.body));
});

// ── 2. scope 闭集与审批拒绝 ────────────────────────────────────────
await check('签发器拒签 approval:sign / sign / reject / 空 scope；非法 scope 手签 t3 验签拒认', async () => {
  for (const bad of [['approval:sign'], ['sign'], ['reject'], ['object:read', 'sign'], [], 'object:read']) {
    const r = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: bad });
    assert.equal(r.ok, false, `不应签发：${JSON.stringify(bad)}`);
    assert.equal(r.error.code, 'INVALID_ARG');
  }
  const unmapped = issueScopedToken(db, { im_source: 'manual', im_userid: 'ghost', scope: ['todo:read'] });
  assert.equal(unmapped.ok, false);
  assert.equal(unmapped.error.code, 'IDENTITY_NOT_MAPPED');

  for (const claims of [
    baseT3Claims({ scope: ['todo:read', 'approval:sign'] }),
    baseT3Claims({ scope: ['sign'] }),
    baseT3Claims({ scope: [] }),
    baseT3Claims({ scope: 'todo:read' }),
    baseT3Claims({ jti: '' }),
    baseT3Claims({ jti: undefined }),
  ]) {
    const raw = mintSigned('t3', claims);
    const v = verifyToken(db, raw);
    assert.equal(v.ok, false, `非法 t3 不应过验签：${JSON.stringify(claims.scope)}`);
    assert.equal(v.error.code, 'TOKEN_INVALID');
  }
  // 超长 TTL 的 t3 同样拒认
  const iat = Math.floor(Date.now() / 1000);
  const longT3 = mintSigned('t3', baseT3Claims({ iat, exp: iat + 3601 }));
  assert.equal(verifyToken(db, longT3).ok, false);
});

await check('合法 t3（属 u1 且带满 5 个合法 scope）调 /v1/sign 与 /v1/reject 一律 403', async () => {
  const ap = db.prepare('SELECT approval_id, outcome FROM approval WHERE target_id = ? AND outcome IS NULL').get(TASK);
  const r = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: [...ALLOWED_AGENT_SCOPES] });
  const s = await api('POST', '/v1/sign', { bearer: r.token, body: { approval_id: ap.approval_id, expected_version: 2 } });
  const j = await api('POST', '/v1/reject', {
    bearer: r.token, body: { approval_id: ap.approval_id, reason_code: 'MISSING_DOC', expected_version: 2 },
  });
  assert.equal(s.status, 403);
  assert.equal(j.status, 403);
  assert.equal(db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(ap.approval_id).outcome, null);
});

// ── 3. MCP 来路头 + 老板 t1 防呆兜底 ───────────────────────────────
await check('带 x-sofagent-mcp-forward: 1 + 老板 t1 调 sign/reject 一律 403 不改库；forwardRequest 自动带该头', async () => {
  const ap = db.prepare('SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL').get(TASK);
  const beforeHs = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  for (const headerVal of ['1', 'true']) {
    const s = await api('POST', '/v1/sign', {
      bearer: bossT1.token,
      body: { approval_id: ap.approval_id, expected_version: 2 },
      headers: { 'X-Sofagent-MCP-Forward': headerVal },
    });
    assert.equal(s.status, 403);
    assert.equal(s.body.error.code, 'PERMISSION_DENIED');
    assert.equal(s.body.error.message, MCP_DENY_MSG);
  }
  const rj = await api('POST', '/v1/reject', {
    bearer: bossT1.token,
    body: { approval_id: ap.approval_id, reason_code: 'MISSING_DOC', expected_version: 2 },
    headers: { 'x-sofagent-mcp-forward': '1' },
  });
  assert.equal(rj.status, 403);
  assert.equal(rj.body.error.message, MCP_DENY_MSG);

  // 经真实 forwardRequest（自动注入转发头）用老板 t1 打 sign/reject 也全 403
  const fSign = await forwardRequest(
    { method: 'POST', path: '/v1/sign', body: { approval_id: ap.approval_id, expected_version: 2 } },
    { base: baseUrl, token: bossT1.token }
  );
  const fRej = await forwardRequest(
    { method: 'POST', path: '/v1/reject', body: { approval_id: ap.approval_id, reason_code: 'MISSING_DOC', expected_version: 2 } },
    { base: baseUrl, token: bossT1.token }
  );
  assert.equal(fSign.httpStatus, 403);
  assert.equal(fSign.json.error.code, 'PERMISSION_DENIED');
  assert.equal(fRej.httpStatus, 403);
  assert.equal(db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(ap.approval_id).outcome, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, beforeHs);
});

await check('handoff verdict=reject 旁路封堵：MCP 转发头 + 老板 t1 → 403 且库零变更', async () => {
  const ap = db.prepare('SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL').get(TASK);
  const beforeOutcomes = db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all();
  const beforeHs = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  const beforeVer = db.prepare('SELECT version FROM object_state WHERE object_ref = ?').get(REF).version;

  const fRej = await forwardRequest(
    {
      method: 'POST',
      path: '/v1/handoff',
      body: {
        object_ref: REF, action_id: 'reject', to: 'prev', verdict: 'reject',
        reason_code: 'MISSING_DOC', summary: '经转发器尝试退回', task_id: TASK, expected_version: 2,
      },
    },
    { base: baseUrl, token: bossT1.token }
  );
  assert.equal(fRej.httpStatus, 403);
  assert.equal(fRej.json.error.code, 'PERMISSION_DENIED');
  assert.equal(fRej.json.error.message, 'MCP/受限令牌通道禁止退回审批，请本人通过飞书审批卡退回');

  for (const v of ['REJECT', ' Reject ']) {
    const r = await api('POST', '/v1/handoff', {
      bearer: bossT1.token,
      body: { object_ref: REF, action_id: 'reject', to: 'prev', verdict: v, reason_code: 'MISSING_DOC', summary: '变体', task_id: TASK, expected_version: 2 },
      headers: { 'x-sofagent-mcp-forward': '1' },
    });
    assert.equal(r.status, 403, `verdict=${v} 实得 ${r.status}`);
    assert.equal(r.body.error.code, 'PERMISSION_DENIED');
  }

  assert.deepEqual(db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all(), beforeOutcomes);
  assert.equal(db.prepare('SELECT approval_id, outcome FROM approval WHERE approval_id = ?').get(ap.approval_id).outcome, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, beforeHs);
  assert.equal(db.prepare('SELECT version FROM object_state WHERE object_ref = ?').get(REF).version, beforeVer);
});

await check('t3（含 handoff:write）直连无转发头：verdict=reject 403，verdict=pass 正常交接且零改 approval.outcome', async () => {
  const t3 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['handoff:write'] });
  const beforeOutcomes = db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all();
  for (const v of ['reject', 'REJECT']) {
    const r = await api('POST', '/v1/handoff', {
      bearer: t3.token,
      body: {
        object_ref: REF, action_id: 'reject', to: 'prev', verdict: v,
        reason_code: 'MISSING_DOC', summary: 't3 尝试退回', task_id: TASK, expected_version: 2,
      },
    });
    assert.equal(r.status, 403, `t3 verdict=${v} 实得 ${r.status}`);
    assert.equal(r.body.error.code, 'PERMISSION_DENIED');
    assert.equal(r.body.error.message, 'MCP/受限令牌通道禁止退回审批，请本人通过飞书审批卡退回');
  }
  assert.deepEqual(db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all(), beforeOutcomes);

  // 给 u1 造一件 draft 对象供 t3 正常 pass 改派；改派 bot 不新建审批，故全表 approval 行与 outcome 应完全不变
  db.exec(
    `INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
     VALUES ('t3-pass-ok#1','d1','tech-dev','draft',1,'org','u1','${T0}')`
  );
  const pass = await api('POST', '/v1/handoff', {
    bearer: t3.token,
    body: {
      object_ref: 't3-pass-ok#1', action_id: 'reroute', to: 'b.triage', verdict: 'pass',
      summary: 't3 正常改派', task_id: TASK, expected_version: 1,
    },
  });
  assert.equal(pass.status, 200, JSON.stringify(pass.body));
  const rec = db.prepare('SELECT verdict, reason_code FROM handoff_record WHERE object_ref = ?').get('t3-pass-ok#1');
  assert.equal(rec.verdict, 'pass');
  assert.deepEqual(db.prepare('SELECT approval_id, outcome FROM approval ORDER BY approval_id').all(), beforeOutcomes);
});

// ── 4. MCP 子进程端到端：老板 t1 签不掉，受限 t3 正常读 ─────────────
/** 起一个统计审批 HTTP 次数的回环代理，把 MCP 转发流量转到 console */
async function startCountingProxy() {
  const counts = { sign: 0, reject: 0, handoff: 0, objectRead: 0 };
  const proxy = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/sign')) counts.sign++;
    if (req.url.startsWith('/v1/reject')) counts.reject++;
    if (req.url.startsWith('/v1/handoff')) counts.handoff++;
    if (req.url.startsWith('/v1/object/')) counts.objectRead++;
    const upstream = http.request(baseUrl + req.url, { method: req.method, headers: req.headers }, (ur) => {
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });
    req.pipe(upstream);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  return { proxy, counts, url: `http://127.0.0.1:${proxy.address().port}` };
}

/** 跑一段 stdio MCP 会话：initialize 后依次执行给定 RPC 调用，收齐响应后关闭 */
function runMcpSession(mcpEnv, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], {
      cwd: REPO,
      env: { ...process.env, ...mcpEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const pending = new Map();
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`MCP 子进程超时；stderr=${stderr}`));
    }, 15000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) {
          const { resolve: res, timer: rt } = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(rt);
          res(msg);
        }
      }
    });
    const sendRpc = (id, method, params) =>
      new Promise((res, rej) => {
        const rt = setTimeout(() => rej(new Error(`RPC ${method} 超时`)), 8000);
        pending.set(id, { resolve: res, timer: rt });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
      });
    (async () => {
      const init = await sendRpc(1, 'initialize', {});
      const list = await sendRpc(2, 'tools/list', {});
      const out = { init, list, calls: [] };
      let nextId = 10;
      for (const c of calls) {
        out.calls.push(await sendRpc(nextId++, 'tools/call', { name: c.name, arguments: c.arguments ?? {} }));
      }
      clearTimeout(timer);
      child.stdin.end();
      child.once('exit', () => resolve(out));
      setTimeout(() => child.kill('SIGKILL'), 1000).unref();
    })().catch((e) => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(e);
    });
  });
}

await check('MCP stdio 配老板 t1：sign/reject -32602 且代理零审批 HTTP，tools/list 恰 11 工具', async () => {
  const { proxy, counts, url } = await startCountingProxy();
  try {
    const ap = db.prepare('SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL').get(TASK);
    const out = await runMcpSession(
      { SOFAGENT_API_BASE: url, SOFAGENT_MCP_TOKEN: bossT1.token },
      [
        { name: 'sign', arguments: { approval_id: ap.approval_id, expected_version: 2 } },
        { name: 'reject', arguments: { approval_id: ap.approval_id, reason_code: 'MISSING_DOC', expected_version: 2 } },
        {
          name: 'handoff',
          arguments: {
            object_ref: REF, action_id: 'reject', to: 'prev', verdict: 'reject',
            reason_code: 'MISSING_DOC', summary: 'stdio 尝试退回', task_id: TASK, expected_version: 2,
          },
        },
      ]
    );
    assert.equal(out.init.result?.protocolVersion, '2024-11-05');
    assert.deepEqual(out.list.result.tools.map((t) => t.name).sort(), ['agent_search', 'collab_decide', 'collab_list', 'collab_offer', 'context_push', 'context_read', 'create_object', 'get_object', 'handoff', 'precheck', 'todo']);
    assert.equal(out.calls[0].error?.code, -32602);
    assert.equal(out.calls[1].error?.code, -32602);
    assert.equal(out.calls[2].error?.code, -32602);
    assert.equal(counts.sign, 0);
    assert.equal(counts.reject, 0);
    assert.equal(counts.handoff, 0);
    assert.equal(db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(ap.approval_id).outcome, null);
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

await check('MCP stdio 配受限 t3 token：get_object 正常 200，read scope 外工具回 403', async () => {
  const { proxy, counts, url } = await startCountingProxy();
  try {
    const t3 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] });
    const out = await runMcpSession(
      { SOFAGENT_API_BASE: url, SOFAGENT_MCP_TOKEN: t3.token },
      [{ name: 'get_object', arguments: { object_ref: REF } }, { name: 'todo', arguments: {} }]
    );
    assert.equal(out.calls[0].error, undefined);
    assert.notEqual(out.calls[0].result.isError, true);
    const body = JSON.parse(out.calls[0].result.content[0].text);
    assert.equal(body.object_ref, REF);
    assert.equal(out.calls[1].result.isError, true);
    assert.equal(JSON.parse(out.calls[1].result.content[0].text).code, 'PERMISSION_DENIED');
    assert.equal(counts.objectRead, 1);
    assert.equal(counts.sign, 0);
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

// ── 5. refresh、过期、撤销与本人自助撤边界 ─────────────────────────
await check('refresh 换发新 token 且旧 jti 立即失效；HTTP 回包只含最小 claims', async () => {
  const old = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read', 'todo:read'] });
  const res = await api('POST', '/v1/token/refresh', { bearer: old.token, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.deepEqual(Object.keys(res.body).sort(), ['claims', 'ok', 'token']);
  assert.deepEqual(Object.keys(res.body.claims).sort(), ['exp', 'scope']);
  assert.deepEqual(res.body.claims.scope, ['object:read', 'todo:read']);
  assert.notEqual(res.body.token, old.token);

  assert.equal(verifyToken(db, old.token).ok, false);
  const oldTodo = await api('GET', '/v1/todo', { bearer: old.token });
  assert.equal(oldTodo.status, 403);
  assert.equal(oldTodo.body.error.code, 'PERMISSION_DENIED');
  const newTodo = await api('GET', '/v1/todo', { bearer: res.body.token });
  assert.equal(newTodo.status, 200);

  // 收窄 scope 允许；旧票 refresh 后再用旧票二次 refresh 也拒（旧 jti 已撤）
  const narrow = await api('POST', '/v1/token/refresh', { bearer: res.body.token, body: { scope: ['todo:read'] } });
  assert.equal(narrow.status, 200);
  assert.deepEqual(narrow.body.claims.scope, ['todo:read']);
  const again = await api('POST', '/v1/token/refresh', { bearer: res.body.token, body: {} });
  assert.equal(again.status, 403);
});

await check('refresh 扩 scope 被拒且原 token 仍有效；过期 t3 不能 refresh', async () => {
  const orig = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] });
  const widen = await api('POST', '/v1/token/refresh', {
    bearer: orig.token, body: { scope: ['todo:read', 'object:read'] },
  });
  assert.equal(widen.status, 403);
  assert.equal(widen.body.error.code, 'PERMISSION_DENIED');
  assert.equal((await api('GET', '/v1/todo', { bearer: orig.token })).status, 200);

  const direct = refreshScopedToken(db, orig.token, { scope: ['object:read'] });
  assert.equal(direct.ok, false);
  const expired = mintSigned('t3', baseT3Claims({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }));
  const exLib = refreshScopedToken(db, expired);
  assert.equal(exLib.ok, false);
  assert.equal(exLib.error.code, 'TOKEN_EXPIRED');
  const exHttp = await api('POST', '/v1/token/refresh', { bearer: expired, body: {} });
  assert.equal(exHttp.status, 401);
  assert.equal(exHttp.body.error.code, 'TOKEN_EXPIRED');
  assert.equal((await api('POST', '/v1/token/refresh', { bearer: bossT1.token, body: {} })).status, 403);
});

await check('revokeScopedToken 后 verifyToken 与 HTTP 立即失效；自助 revoke 只能撤当前 jti', async () => {
  const target = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] });
  assert.equal(verifyToken(db, target.token).ok, true);
  assert.equal(revokeScopedToken(db, target.claims.jti, 'admin').ok, true);
  const v = verifyToken(db, target.token);
  assert.equal(v.ok, false);
  assert.equal(v.error.code, 'PERMISSION_DENIED');
  const denied = await api('GET', '/v1/todo', { bearer: target.token });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'PERMISSION_DENIED');

  const victim = issueScopedToken(db, { im_source: 'manual', im_userid: OTHER_ORG, scope: ['todo:read'] });
  const attacker = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] });
  const tryOther = await api('POST', '/v1/token/revoke', { bearer: attacker.token, body: { jti: victim.claims.jti } });
  assert.equal(tryOther.status, 403);
  assert.equal((await api('GET', '/v1/todo', { bearer: victim.token })).status, 200, '别人 token 不应被撤');

  const selfRev = await api('POST', '/v1/token/revoke', { bearer: attacker.token, body: {} });
  assert.equal(selfRev.status, 200);
  assert.equal(selfRev.body.ok, true);
  assert.equal((await api('GET', '/v1/todo', { bearer: attacker.token })).status, 403);
});

// ── 6. 并发转发 env.token 隔离（不同 org / 不同域 t3）─────────────
await check('两个不同 org/域 t3 经 forwardRequest env.token 并发 40 次：Bearer 与归属 100% 对应且带转发头', async () => {
  const tokA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] }).token;
  const tokB = issueScopedToken(db, { im_source: 'manual', im_userid: OTHER_ORG, scope: ['todo:read'] }).token;
  const seen = [];
  const echo = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bearer: auth, forward: req.headers['x-sofagent-mcp-forward'] }));
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoBase = `http://127.0.0.1:${echo.address().port}`;
  try {
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(forwardRequest({ method: 'GET', path: '/v1/todo', query: { seq: String(i) } }, { base: echoBase, token: tokA }));
      jobs.push(forwardRequest({ method: 'GET', path: '/v1/todo', query: { seq: String(i) } }, { base: echoBase, token: tokB }));
    }
    const results = await Promise.all(jobs);
    for (let i = 0; i < results.length; i++) {
      const expected = i % 2 === 0 ? tokA : tokB;
      assert.equal(results[i].httpStatus, 200);
      assert.equal(results[i].json.bearer, `Bearer ${expected}`, `第 ${i} 个请求串 token`);
      assert.equal(results[i].json.forward, '1');
      seen.push(results[i].json.bearer);
    }
    assert.equal(seen.length, 40);
  } finally {
    await new Promise((r) => echo.close(r));
  }
  // 真实 console 上并发 todo 也各自只看到自己的队列归属
  const realA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] }).token;
  const realB = issueScopedToken(db, { im_source: 'manual', im_userid: OTHER_ORG, scope: ['todo:read'] }).token;
  const realRes = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0
        ? forwardRequest({ method: 'GET', path: '/v1/todo' }, { base: baseUrl, token: realA })
        : forwardRequest({ method: 'GET', path: '/v1/todo' }, { base: baseUrl, token: realB })
    )
  );
  realRes.forEach((r, i) => {
    assert.equal(r.httpStatus, 200);
    if (i % 2 === 0) assert.ok(r.json.sign.length >= 1, 'u1 应看到自己的待签');
    else assert.equal(r.json.sign.length, 0, 'u9 不应看到 u1 的待签');
  });
});

// ── 7. t1 / t2 原行为与 CLI 回归、直连无头 sign 不变 ───────────────
await check('t1/t2 原行为不变：t1 读与本人待办正常，t2 只准 handoff 读接口 403，直连无头 sign 200', async () => {
  assert.equal(verifyToken(db, bossT1.token).ok, true);
  assert.equal((await api('GET', `/v1/object/${encodeURIComponent(REF)}`, { bearer: bossT1.token })).status, 200);
  const botTok = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' });
  assert.equal(botTok.ok, true);
  const botRead = await api('GET', `/v1/object/${encodeURIComponent(REF)}`, { bearer: botTok.token });
  assert.equal(botRead.status, 403);
  // 原直连路径（无 MCP 转发头）用老板 t1 签本人待签仍 200
  const ap = db.prepare('SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL').get(TASK);
  const direct = await api('POST', '/v1/sign', { bearer: bossT1.token, body: { approval_id: ap.approval_id, expected_version: 2 } });
  assert.equal(direct.status, 200, JSON.stringify(direct.body));
});

await check('CLI：原 issue 不变；issue-scoped 与 revoke-scoped 可用', async () => {
  const env = { ...process.env };
  const t1Run = spawnSync(process.execPath, [IDENTITY_CLI, 'issue', '--db', dbFile, '--source', 'manual', '--userid', 'u1'], { env, encoding: 'utf8' });
  assert.equal(t1Run.status, 0, t1Run.stderr);
  assert.equal(verifyToken(db, t1Run.stdout.trim()).ok, true);

  const iss = spawnSync(process.execPath, [IDENTITY_CLI, 'issue-scoped', '--db', dbFile, '--source', 'manual', '--userid', 'u1', '--scope', 'todo:read,object:read'], { env, encoding: 'utf8' });
  assert.equal(iss.status, 0, iss.stderr);
  const cliTok = iss.stdout.trim();
  const v = verifyToken(db, cliTok);
  assert.equal(v.ok, true);
  assert.deepEqual(v.claims.scope, ['object:read', 'todo:read']);

  const badIss = spawnSync(process.execPath, [IDENTITY_CLI, 'issue-scoped', '--db', dbFile, '--source', 'manual', '--userid', 'u1', '--scope', 'approval:sign'], { env, encoding: 'utf8' });
  assert.notEqual(badIss.status, 0);

  const rev = spawnSync(process.execPath, [IDENTITY_CLI, 'revoke-scoped', '--db', dbFile, '--jti', v.claims.jti], { env, encoding: 'utf8' });
  assert.equal(rev.status, 0, rev.stderr);
  assert.equal(verifyToken(db, cliTok).ok, false);
});

server.close();
await new Promise((r) => server.once('close', r));
db.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
