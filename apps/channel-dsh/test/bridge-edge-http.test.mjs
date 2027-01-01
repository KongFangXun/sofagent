// apps/channel-dsh/test/bridge-edge-http.test.mjs · RP27-P3 桥三处边界调用：A10 off 原路径（client 0 调用）/ on 全走 HTTP；A11 真实 server + 真 client + 真 s1a writer + seal 注入 + 通知 mock
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http';
import { spawnSync } from 'node:child_process'; import { createRequire } from 'node:module'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test'; delete process.env.STATION_BRIDGE_HTTP;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-bridge-edge-http-'));
// 真实 s1a task-writer（邻仓 sofagent-s1a 的 src/task-writer.js，经 git common-dir 定位主仓取邻仓；仓内 sofagent-s1a 为 CI 子目录布局）；RP27_S1A_WRITER 可覆盖
function resolveS1aWriter() {
  if (process.env.RP27_S1A_WRITER) return process.env.RP27_S1A_WRITER;
  const out = spawnSync('git', ['-C', REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }); const mainRepo = out.status === 0 ? path.dirname(out.stdout.trim()) : REPO;
  return [path.join(path.dirname(mainRepo), 'sofagent-s1a', 'src', 'task-writer.js'), path.join(path.dirname(REPO), 'sofagent-s1a', 'src', 'task-writer.js'), path.join(REPO, 'sofagent-s1a', 'src', 'task-writer.js')].find((p) => fs.existsSync(p));
}
const REAL_WRITER = resolveS1aWriter(); assert.ok(REAL_WRITER, '找不到真实 s1a task-writer（可用 RP27_S1A_WRITER 覆盖）');
process.env.S1A_WRITER_PATH = REAL_WRITER; const S1A_MIGRATE = path.join(path.dirname(REAL_WRITER), 'migrate.js');
const migrateS1a = (h) => { const r = spawnSync(process.execPath, ['-e', "require(process.argv[1]).migrate({ env: { S1A_HOME: process.argv[2] } })", S1A_MIGRATE, h], { encoding: 'utf8' }); assert.equal(r.status, 0, 's1a migrate 失败：' + r.stderr); };
// seal 桩：JS 正文 seal-stub.cjs（无 shebang）+ POSIX sh 启动器 seal-stub（引号化 execPath + 显式 chmod）。
// 根因：process.execPath 含空格（Application Support），`#!execPath` shebang 被内核按空格截断 → ENOENT；sh 启动器绕开 shebang 截断。
const sealLog = path.join(tmp, 'seal.log'); const sealStubJs = path.join(tmp, 'seal-stub.cjs');
fs.writeFileSync(sealStubJs, `const fs=require('node:fs');const a=process.argv.slice(2);const ev=a[a.indexOf('--event')+1];fs.appendFileSync(${JSON.stringify(sealLog)},ev+'\\n');const n=fs.readFileSync(${JSON.stringify(sealLog)},'utf8').trim().split('\\n').length;process.stdout.write(JSON.stringify({ok:true,seq:n})+'\\n');\n`);
const sealBin = path.join(tmp, 'seal-stub');
fs.writeFileSync(sealBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sealStubJs)} "$@"\n`, { mode: 0o755 });
fs.chmodSync(sealBin, 0o755);
process.env.SOFAGENT_SEAL_BIN = sealBin; process.env.SOFAGENT_SEAL_CWD = tmp; process.env.SOFAGENT_SEAL_EXPECT_DIR = path.join(tmp, 'expect');
const sealEvents = () => (fs.existsSync(sealLog) ? fs.readFileSync(sealLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// 本地 mock：飞书（FEISHU_BASE）+ 出域 Gate（/egress）+ off 路径 /v1/card 回执；不触真实外网
const msgCalls = []; let feishuSeq = 0; let cardHits = 0;
const mkJsonSrv = (handler) => http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const r = handler(req, b) ?? { status: 404, body: {} }; res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)); }); });
const feishuSrv = mkJsonSrv((req, b) => {
  if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) return { body: { code: 0, tenant_access_token: 't-mock' } };
  if (req.url.startsWith('/open-apis/im/v1/messages')) { msgCalls.push(JSON.parse(b)); feishuSeq += 1; return { body: { code: 0, data: { message_id: 'om_mock_' + feishuSeq } } }; }
  if (req.url.startsWith('/open-apis/im/v1/chats/')) return { body: { code: 0, data: { chat_mode: 'group' } } };
  if (req.url === '/v1/card') { cardHits += 1; return { body: { ok: true, message_id: 'om_off_card' } }; }
  return { status: 404, body: {} };
});
const gateSrv = mkJsonSrv(() => ({ body: { band: 'local', text: '', trace_id: 't-mock', seal: { recorded: false }, reasons: [] } }));
await new Promise((r) => feishuSrv.listen(0, '127.0.0.1', r)); await new Promise((r) => gateSrv.listen(0, '127.0.0.1', r));
const FEISHU_URL = `http://127.0.0.1:${feishuSrv.address().port}`; Object.assign(process.env, { FEISHU_APP_ID: 'app-test', FEISHU_APP_SECRET: 'sec-test', FEISHU_BASE: FEISHU_URL, SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${gateSrv.address().port}` });

const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken, issueToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../../console/src/server.mjs');
const { createConsoleHttpClient } = await import('../src/console-http-client.mjs'); const { syncTicket, spawnFromSplitHttp } = await import('../src/ledger-bridge.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { decideGateHold, getGateHold } = await import('../../bridge/src/gate-hold.mjs');
const { createReplayHandoff } = await import('../../bridge/src/gate-hold-card.mjs');
test.after(async () => { for (const s of [feishuSrv, gateSrv]) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } fs.rmSync(tmp, { recursive: true, force: true }); });
function mkEnv(name) {
  const dir = fs.mkdtempSync(path.join(tmp, `${name}-`)); const s1aHome = path.join(dir, 's1a'); const dbFile = path.join(dir, 'console.db'); migrateS1a(s1aHome);
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile); ensureCollabSchema(db);
  db.exec(`INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL);
    INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL), ('manual','agent:ag.repair','d1','o1','2026-12-30T00:00:00Z',NULL), ('feishu','ou_u1','d1','u1','2026-12-30T00:00:00Z',NULL);
    INSERT OR IGNORE INTO actor_agent (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at) VALUES ('ag.repair','o1','d1','维修 Agent','[]','[]',NULL,'active','2026-12-30T00:00:00Z');`);
  return { dir, s1aHome, dbFile, db, ontology: loadOntology(path.join(dir, 'export.json')) };
}
const SPLIT_BLOCK = '<<<SPLIT\n[{"title":"独立子单","assignee":"ag.repair","spec":{"k":1},"budget":10}]\n>>>';
const TICKET = { id: 'tk-p3-e2e', title: 'P3 全链', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/tk-p3-e2e' } };
const ENDED = { ...TICKET, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'P3_READY\n' + SPLIT_BLOCK } }] };
const TICKET2 = { id: 'tk-p3-gate', title: 'P3 门禁', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/tk-p3-gate' } };
const ENDED2 = { ...TICKET2, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'P3_GATE_READY' } }] };
const FAIL_GATE = () => ({ status: 'fail', checks: [], reason: 'gate fail test', reason_code: 'TESTS_FAIL' });

test('A10 off：三处边界仍原路径（注入带计数 HTTP client 0 调用）；本地派生子单 / 本地上链 / 本地 /v1/card 通知照常', async () => {
  const env = mkEnv('off');
  try {
    const mock = new Proxy({}, { get: () => async () => { mock.calls.push('x'); return { ok: false, error: { code: 'MUST_NOT_CALL' } }; } });
    mock.calls = [];
    const cfg = { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: env.dbFile };
    const run = (t) => syncTicket(t, { httpClient: mock, ontology: env.ontology, consoleUrl: FEISHU_URL, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_SUBTASK_SPAWN_ENABLED: '1', STATION_BRIDGE_REVIEWER: 'u1' }, cfg });
    assert.equal((await run(TICKET)).stage, 'dispatched'); const sub = await run(ENDED); assert.equal(sub.stage, 'submitted', JSON.stringify(sub));
    assert.equal(sub.card_notified, true); assert.equal(mock.calls.length, 0, 'off：注入的 HTTP client 0 调用');
    assert.equal(env.db.prepare('SELECT count(*) n FROM subtask_order').get().n, 1, 'off：本地 spawnFromSplit 落子单');
    assert.equal(cardHits, 1, 'off：本地 notifyApproval 签 t1 打 /v1/card'); assert.equal(fs.existsSync(path.join(env.dir, 'missing-client-used')), false);
    assert.deepEqual(sealEvents().map((e) => e.subject), ['handoff_dispatched', 'handoff_submitted'], 'off：本地 recordSealEvent 上链 2 条');
  } finally { env.db.close(); }
});

test('A10 on + A11 真实 e2e（真实 server + 真 client + 真 s1a writer + seal 桩）：subtask 1 / seal 4（覆盖 3 调用点）/ notify 1 全走 HTTP；子单可验收', async () => {
  const env = mkEnv('on'); let srv = null; process.env.STATION_COLLAB_ENABLED = '1';
  try {
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read', 'collab:read', 'collab:write', 'seal:write'];
    const u1Tok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token;
    const o1Tok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'o1-worker', scope: ['handoff:write'] }).token;
    const agentTok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'agent:ag.repair', scope: ['collab:write'] }).token;
    assert.ok(issueToken(env.db, { im_source: 'feishu', im_userid: 'ou_u1' }).ok);
    // I-3 夹具：本票对象上已有父协同单（creator u1），桥经 GET /v1/collab/orders 发现并用它挂子单
    env.db.prepare("INSERT INTO collab_order (collab_id, object_ref, domain_id, request_id, to_agent_id, creator_org_id, assignee_org_id, state, title, summary, spec_json, delegation_id, max_rounds, deadline_at, budget_total, created_at, updated_at) VALUES ('c_p3_parent','/work/tk-p3-e2e','d1','req-c-p3','ag.repair','u1','o1','offered','P3 父单','S','{\"acceptance_spec\":{\"checks\":[\"x\"],\"max_rounds\":3},\"required_artifacts\":[]}','dg-x',3,'2026-12-31T00:00:00Z',50,'2026-12-30T00:00:00Z','2026-12-30T00:00:00Z')").run();
    srv = createConsoleServer({ db: env.db, ontology: env.ontology, s1aHome: env.s1aHome }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`; const calls = [];
    // holdFault：仅对本测试的 GET /v1/hold/* 注入故障（按真实服务端错误体形制），其余请求照常走真 server
    let holdFault = null;
    const countingFetch = (url, init) => {
      const pathname = new URL(url).pathname; calls.push(`${init.method} ${pathname}`);
      if (holdFault && init.method === 'GET' && pathname.startsWith('/v1/hold/')) {
        if (holdFault === '404') return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '人审单不存在' } }), { status: 404, headers: { 'content-type': 'application/json' } }));
        if (holdFault === '503') return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'STATE_CONFLICT', message: 'busy', retryable: true } }), { status: 503, headers: { 'content-type': 'application/json' } }));
        if (holdFault === 'net') return Promise.reject(new TypeError('fetch failed'));
      }
      return globalThis.fetch(url, init);
    };
    const client = createConsoleHttpClient({ baseUrl: base, token: u1Tok, botToken: o1Tok, fetch: countingFetch });
    const cfg = { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: path.join(env.dir, 'missing-console.db') };
    const deps = (extra = {}) => ({ httpClient: client, ontology: env.ontology, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1', STATION_SUBTASK_SPAWN_ENABLED: '1', STATION_BRIDGE_REVIEWER: 'u1' }, cfg, ...extra });
    const before = sealEvents().length; msgCalls.length = 0;
    assert.equal((await syncTicket(TICKET, deps())).stage, 'dispatched');
    const sub = await syncTicket(ENDED, deps()); assert.equal(sub.stage, 'submitted', JSON.stringify(sub)); assert.equal(sub.card_notified, true);
    assert.equal((await syncTicket(TICKET2, deps({ runHardGate: FAIL_GATE }))).stage, 'dispatched');
    const g = await syncTicket(ENDED2, deps({ runHardGate: FAIL_GATE })); assert.equal(g.stage, 'gate_failed_blocked', JSON.stringify(g));
    const cnt = (p) => calls.filter((c) => c === p).length;
    assert.equal(cnt('POST /v1/subtask'), 1, 'HTTP 派生子单 1 次'); assert.equal(cnt('POST /v1/seal/event'), 4, 'HTTP 上链 4 次（3 个调用点全覆盖）');
    const notifyCalls = calls.filter((c) => c.startsWith('POST /v1/approval/') && c.endsWith('/notify')); assert.equal(notifyCalls.length, 1, 'HTTP 通知 1 次');
    // subtask：真实 server 写 console.db subtask_order（桥不直连库；对象在 pending_sign 也允许派生，与基线同）
    const rows = env.db.prepare('SELECT * FROM subtask_order').all(); assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].root_object_ref, rows[0].domain_id, rows[0].assignee_agent_id, rows[0].budget_limit, rows[0].depth, rows[0].state, rows[0].spec_json, rows[0].parent_collab_id], ['/work/tk-p3-e2e', 'd1', 'ag.repair', 10, 0, 'assigned', '{"k":1}', 'c_p3_parent']);
    const cev = env.db.prepare("SELECT action, actor_org_id, actor_agent_id FROM collab_event WHERE ref_kind = 'subtask' AND ref_id = ?").get(rows[0].subtask_id);
    assert.deepEqual({ ...cev }, { action: 'spawn', actor_org_id: 'u1', actor_agent_id: null }, '创建方归属落 collab_event');
    // I-3 e2e：桥派生的子单可验收——受托 agent start→deliver，父单创建方 u1 accept_sub（中继 /v1/collab/decide，不再 parent=null 死路）
    const decd = (body, tok) => globalThis.fetch(base + '/v1/collab/decide', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const sid = rows[0].subtask_id;
    assert.equal((await decd({ subtask_id: sid, subtask_action: 'start', expected_version: 1 }, agentTok)).status, 200);
    assert.equal((await decd({ subtask_id: sid, subtask_action: 'deliver', expected_version: 2, artifacts: [{ kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: 10 }] }, agentTok)).status, 200);
    const acc = await decd({ subtask_id: sid, subtask_action: 'accept_sub', expected_version: 3 }, u1Tok); assert.equal(acc.status, 200, JSON.stringify(acc.json)); assert.equal(acc.json.state, 'accepted');
    // seal：stub 记录 4 条，契约 6 键 surface/action/subject/verdict/detail/taskId 齐备；subject 分布覆盖 3 处调用点
    const evs = sealEvents().slice(before); assert.equal(evs.length, 4);
    for (const e of evs) { assert.deepEqual(Object.keys(e).sort(), ['action', 'detail', 'subject', 'surface', 'taskId', 'verdict']); assert.equal(e.surface, 'delegate'); assert.equal(e.action, 'record'); assert.equal(typeof e.detail, 'string'); assert.equal(e.taskId, 'worker-' + JSON.parse(e.detail).ticket_id); }
    assert.deepEqual(evs.map((e) => e.subject).sort(), ['gate_decision', 'handoff_dispatched', 'handoff_dispatched', 'handoff_submitted']);
    assert.equal(evs.find((e) => e.subject === 'gate_decision').verdict, 'blocked'); assert.equal(JSON.parse(evs.find((e) => e.subject === 'gate_decision').detail).suggestedCode, 'TESTS_FAIL');
    // notify：服务端 sendCard 真实走 mocks → feishu 1 次 im 消息、nonce 行回填 message_id；桥不直连库
    assert.equal(msgCalls.length, 1); assert.equal(msgCalls[0].receive_id, 'ou_u1'); assert.equal(msgCalls[0].msg_type, 'interactive');
    const ap = env.db.prepare("SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL").get(sub.task_id); assert.ok(ap, 'approval 已建');
    assert.equal(notifyCalls[0], `POST /v1/approval/${ap.approval_id}/notify`, '通知口路径即服务端 pending approval_id');
    assert.ok(env.db.prepare('SELECT count(*) n FROM nonce WHERE approval_id = ? AND message_id = ?').get(ap.approval_id, 'om_mock_1').n >= 1, 'nonce 行回填 message_id');
    // s1a 真实 writer：任务 awaiting_human；actor 由服务端按 token 解析为 org:u1； escalate 不改任何桥行为
    const s1a = new DatabaseSync(path.join(env.s1aHome, 's1a.db'), { readOnly: true });
    try { assert.equal(s1a.prepare('SELECT status FROM tasks WHERE id = ?').get(sub.task_id).status, 'awaiting_human'); assert.ok(s1a.prepare('SELECT actor FROM task_event WHERE task_id = ?').all(sub.task_id).every((e) => e.actor === 'org:u1')); } finally { s1a.close(); }
  } finally { delete process.env.STATION_COLLAB_ENABLED; if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); } env.db.close(); }
});

test('client 三方法形制（S-2）：单发不重试 attempts=1（含带 request_id 的 5xx）；只发服务端可验字段；脱敏；listCollabOrders / spawnFromSplitHttp 父单发现', async () => {
  const TOKEN = 't3.SECRET-EDGE-PAYLOAD.SIG'; const seen = [];
  const mkFetch = (status, body) => async (url, init) => { seen.push({ url: String(url), init }); return { status, text: async () => JSON.stringify(body) }; };
  const c = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: mkFetch(503, { ok: false, error: { code: 'INTERNAL', message: 'down ' + TOKEN, retryable: true } }) });
  assert.equal((await c.spawnSubtask({ parent_collab_id: 'c1', root_object_ref: 'o', domain_id: 'd1', assignee_agent_id: 'ag', spec: {}, budget_limit: 1, ttl_ms: 1, actor: 'x' })).ok, false);
  assert.equal(seen.length, 1, 'spawnSubtask 5xx 单发不重试（attempts=1，避免重复派生）');
  assert.equal(seen[0].url, 'http://127.0.0.1:8787/v1/subtask'); const sb = JSON.parse(seen[0].init.body); assert.equal(sb.parent_collab_id, 'c1'); assert.ok(!('actor' in sb) && !('owner_org_id' in sb));
  assert.equal((await c.sealEvent({ subject: 'gate_decision', verdict: 'blocked', taskId: 'worker-t', detail: { ticket_id: 't' }, request_id: 'rq-seal-1' })).ok, false);
  assert.equal(seen.length, 2, 'sealEvent 带 request_id 亦单发不重试（attempts=1，避免重复上链）');
  assert.equal(seen[1].url, 'http://127.0.0.1:8787/v1/seal/event'); assert.equal(seen[1].init.headers['x-request-id'], 'rq-seal-1'); assert.deepEqual(JSON.parse(seen[1].init.body), { subject: 'gate_decision', verdict: 'blocked', detail: { ticket_id: 't' }, taskId: 'worker-t', request_id: 'rq-seal-1' });
  const nr = await c.notifyApproval({ approval_id: 'ap_000001_x', request_id: 'rq-nt-1' }); assert.equal(nr.error.message, 'down [REDACTED]', '错误文本脱敏 t3 令牌'); assert.ok(!JSON.stringify(nr).includes('SECRET-EDGE-PAYLOAD'));
  assert.equal(seen.length, 3, 'notifyApproval 带 request_id 亦单发不重试（attempts=1，避免重复发卡）');
  assert.equal(seen[2].url, 'http://127.0.0.1:8787/v1/approval/ap_000001_x/notify'); assert.deepEqual(JSON.parse(seen[2].init.body), { request_id: 'rq-nt-1' });
  await c.notifyApproval({ approval_id: 'ap_000001_x', chat_id: 'oc_g1' }); assert.deepEqual(JSON.parse(seen[3].init.body), { chat_id: 'oc_g1' });
  // listCollabOrders：GET /v1/collab/orders（scope collab:read）→ items
  const lc = createConsoleHttpClient({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:8787', SOFAGENT_T3_TOKEN: TOKEN }, fetch: async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, items: [{ collab_id: 'c9', object_ref: 'o', state: 'offered' }] }) }) });
  assert.deepEqual((await lc.listCollabOrders()).map((o) => o.collab_id), ['c9']);
  // spawnFromSplitHttp：无 rootObjectRef → skipped；无可用父协同单 → skipped:no_parent_collab（不派死路子单）；超 maxBudget → BUDGET_EXCEEDED；>5 截断记 dropped；父单 id 逐条透传
  assert.deepEqual(await spawnFromSplitHttp(c, { rootObjectRef: '', splits: [{}] }), { spawned: [], dropped: 1, skipped: 'no_root_object_ref', results: [] });
  const noParent = { async spawnSubtask() { throw new Error('must not call'); }, async listCollabOrders() { return [{ collab_id: 'c_x', object_ref: 'other', state: 'offered' }, { collab_id: 'c_closed', object_ref: 'o', state: 'closed' }]; } };
  assert.deepEqual(await spawnFromSplitHttp(noParent, { rootObjectRef: 'o', domainId: 'd1', splits: [{ assignee: 'ok', budget: 1 }] }), { spawned: [], dropped: 1, skipped: 'no_parent_collab', results: [] });
  const got = []; const fake = { async spawnSubtask(a) { got.push(a); return a.assignee_agent_id === 'ok' ? { ok: true, subtask_id: 'st_1' } : { ok: false, error: { code: 'DOWNSTREAM_NOT_FOUND' } }; }, async listCollabOrders() { return [{ collab_id: 'c_p0', object_ref: 'o', state: 'offered' }]; } };
  const r = await spawnFromSplitHttp(fake, { rootObjectRef: 'o', domainId: 'd1', splits: [{ assignee: 'ok', budget: 5 }, { assignee: 'x', budget: 51 }, { assignee: 'bad', budget: 1 }, ...Array(3).fill({ assignee: 'ok', budget: 1 })] });
  assert.equal(r.spawned.length, 3); assert.equal(r.dropped, 2); assert.deepEqual(r.results.slice(1, 3).map((x) => [x.ok, x.code]), [[false, 'BUDGET_EXCEEDED'], [false, 'DOWNSTREAM_NOT_FOUND']]);
  assert.ok(got.every((a) => a.parent_collab_id === 'c_p0'), 'spawnFromSplitHttp 每条 POST /v1/subtask 都带父协同单 id');
  // C-8：父单发现按 creator_org_id === 当前 org 过滤（他 org 创建的单会 403，不盲取首个）；并分页取（limit 50，非默认 20）
  const asked = []; const mixed = [];
  const mixedClient = {
    async spawnSubtask(a) { mixed.push(a); return { ok: true, subtask_id: 'st_m' }; },
    async listCollabOrders(o) { asked.push(o); return [{ collab_id: 'c_other', object_ref: 'o', state: 'offered', creator_org_id: 'o9' }, { collab_id: 'c_mine', object_ref: 'o', state: 'offered', creator_org_id: 'u1' }]; },
  };
  const rMine = await spawnFromSplitHttp(mixedClient, { rootObjectRef: 'o', domainId: 'd1', splits: [{ assignee: 'ok', budget: 1 }], creatorOrgId: 'u1' });
  assert.equal(rMine.spawned.length, 1); assert.equal(mixed[0].parent_collab_id, 'c_mine', '跳过他 org 创建的候选，用本 org 创建的父单');
  assert.deepEqual(asked[0], { limit: 50, offset: 0 }, '分页取（limit 50，不受默认 limit 20 截断）');
  const onlyOther = { async spawnSubtask() { throw new Error('must not call'); }, async listCollabOrders() { return [{ collab_id: 'c_other', object_ref: 'o', state: 'offered', creator_org_id: 'o9' }]; } };
  assert.equal((await spawnFromSplitHttp(onlyOther, { rootObjectRef: 'o', domainId: 'd1', splits: [{ assignee: 'ok', budget: 1 }], creatorOrgId: 'u1' })).skipped, 'no_parent_collab', '仅他 org 父单 → 不派子单');
  // 分页：第 1 页满 50 条仍无命中则翻页（mock 第 2 页给出本 org 父单）
  const pages = []; const pageClient = {
    async spawnSubtask(a) { pages.push(a); return { ok: true, subtask_id: 'st_p' }; },
    async listCollabOrders({ offset }) { return offset === 0 ? Array.from({ length: 50 }, (_, i) => ({ collab_id: 'c_f' + i, object_ref: 'other', state: 'offered', creator_org_id: 'u1' })) : [{ collab_id: 'c_p2', object_ref: 'o', state: 'working', creator_org_id: 'u1' }]; },
  };
  const rPage = await spawnFromSplitHttp(pageClient, { rootObjectRef: 'o', domainId: 'd1', splits: [{ assignee: 'ok', budget: 1 }], creatorOrgId: 'u1' });
  assert.equal(rPage.spawned.length, 1); assert.equal(pages[0].parent_collab_id, 'c_p2', '满页翻页后命中父单');
});

test('C-10 seal 失败不静默：桥 catch 记 console.error（带失败码）且不阻断主流程；s1a 与上链均未落', async () => {
  const env = mkEnv('sealfail'); let srv = null; const origBin = process.env.SOFAGENT_SEAL_BIN;
  try {
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read', 'seal:write'];
    const u1Tok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token;
    srv = createConsoleServer({ db: env.db, ontology: env.ontology, s1aHome: env.s1aHome }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const client = createConsoleHttpClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: u1Tok });
    const cfg = { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: path.join(env.dir, 'missing-console.db') };
    const logs = []; const origErr = console.error; console.error = (...a) => { logs.push(a.map((x) => String(x)).join(' ')); };
    let r;
    process.env.SOFAGENT_SEAL_BIN = ''; // 服务端 seal 链不可用 → POST /v1/seal/event 500 INTERNAL → 桥 recordSeal throw → catch 记日志
    try {
      r = await syncTicket({ id: 'tk-p3-sealfail', title: 'seal 失败日志', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/tk-p3-sealfail' } }, { httpClient: client, ontology: env.ontology, s1aHome: env.s1aHome, skipCard: true, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg });
    } finally { console.error = origErr; process.env.SOFAGENT_SEAL_BIN = origBin; }
    assert.equal(r.stage, 'dispatched', 'seal 失败不阻断主流程：' + JSON.stringify(r));
    const hit = logs.find((l) => l.includes('seal 落链失败（handoff_dispatched'));
    assert.ok(hit, '桥 catch 须记 console.error（不静默）：' + JSON.stringify(logs));
    assert.match(hit, /INTERNAL/, '日志带失败码');
    assert.equal(sealEvents().filter((e) => JSON.parse(e.detail).ticket_id === 'tk-p3-sealfail').length, 0, 'seal 失败未上链');
  } finally { if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); } env.db.close(); }
});

test('F-1 HTTP-on + STATION_ASK_HOLD_ENABLED=1：挂起后下轮 sync 不崩（wdb=null），经 GET /v1/hold/:id（scope task:read）读状态：pending / 404 / 503 / 网络错 / 未知 state（G-2）均保持 gate_held 不落终态 → 明确 consumed 才推进 submitted（off 基线由 bridge-ask-hold ⑫–⑯ 守）', async () => {
  const env = mkEnv('askhold'); let srv = null;
  const origGateCheck = ports.gate.check; const origAsk = process.env.STATION_ASK_HOLD_ENABLED;
  try {
    // 夹具：挂起卡发给 requester_org_id=bot owner org o1，须有飞书映射；submit 门控显式 ask（reroute 放行）
    env.db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_o1','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
    let gateAsks = 0;
    ports.gate.check = async (input) => {
      if (input.action_id === 'submit') { gateAsks += 1; return { allow: false, gate_route: 'ask', code: 'GATE_UNAVAILABLE', reason: 'ask 人审', retryable: false }; }
      return { allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate' };
    };
    process.env.STATION_ASK_HOLD_ENABLED = '1';
    const scopes = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read', 'seal:write'];
    const u1Tok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'u1', scope: scopes }).token;
    const o1Tok = issueScopedToken(env.db, { im_source: 'manual', im_userid: 'o1-worker', scope: ['handoff:write'] }).token;
    srv = createConsoleServer({ db: env.db, ontology: env.ontology, s1aHome: env.s1aHome }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`; const calls = [];
    // holdFault：仅对本测试的 GET /v1/hold/* 注入故障（按真实服务端错误体形制），其余请求照常走真 server
    let holdFault = null;
    const countingFetch = (url, init) => {
      const pathname = new URL(url).pathname; calls.push(`${init.method} ${pathname}`);
      if (holdFault && init.method === 'GET' && pathname.startsWith('/v1/hold/')) {
        if (holdFault === '404') return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'ANCHOR_NOT_FOUND', message: '人审单不存在' } }), { status: 404, headers: { 'content-type': 'application/json' } }));
        if (holdFault === '503') return Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'STATE_CONFLICT', message: 'busy', retryable: true } }), { status: 503, headers: { 'content-type': 'application/json' } }));
        if (holdFault === 'net') return Promise.reject(new TypeError('fetch failed'));
        // RP27-P6 G-2：服务端明确回 200 但 state 为闭集外未知值（模拟未来新增状态）→ 桥须保持 gate_held、不落终态
        if (holdFault === 'unknown') return Promise.resolve(new Response(JSON.stringify({ ok: true, hold: { hold_id: 'hold_unknown_state', state: 'archived_v2' } }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return globalThis.fetch(url, init);
    };
    const client = createConsoleHttpClient({ baseUrl: base, token: u1Tok, botToken: o1Tok, fetch: countingFetch });
    const cfg = { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: path.join(env.dir, 'missing-console.db') };
    const run = (t) => syncTicket(t, { httpClient: client, ontology: env.ontology, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1', STATION_ASK_HOLD_ENABLED: '1' }, cfg });
    const id = 'tk-p5-askhold'; const T = { id, title: 'P5 挂起', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/' + id } };
    const E = { ...T, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'P5_READY' } }] };
    const holdOf = (hid) => env.db.prepare('SELECT state, requester_org_id, domain_id FROM collab_gate_hold WHERE hold_id = ?').get(hid);
    const nHandoff = () => env.db.prepare('SELECT count(*) n FROM handoff_record WHERE object_ref = ?').get('/work/' + id).n;
    const s1aOf = () => { const d = new DatabaseSync(path.join(env.s1aHome, 's1a.db'), { readOnly: true }); try { return { ...d.prepare('SELECT id, status FROM tasks WHERE idempotency_key = ?').get('dsh:' + id) }; } finally { d.close(); } };
    assert.equal((await run(T)).stage, 'dispatched');
    // ① 命中挂起：submit 经 HTTP（asBot）→ 服务端 createGateHold 落 pending 单并回 gate_held（桥不直连库：consoleDb 不存在）
    const r1 = await run(E); assert.equal(r1.stage, 'gate_held', JSON.stringify(r1)); assert.match(String(r1.hold_id), /^hold_/);
    assert.equal(gateAsks, 1, '门控 ask 命中 1 次（服务端 lib.handoff）');
    assert.deepEqual({ ...holdOf(r1.hold_id) }, { state: 'pending', requester_org_id: 'o1', domain_id: 'd1' });
    assert.equal(nHandoff(), 1, '仅首跳 reroute 落 handoff_record（挂起不落 submit）');
    const st1 = JSON.parse(fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8')); assert.equal(st1.tickets[id].step, 'gate_held'); assert.equal(st1.tickets[id].gateHoldId, r1.hold_id);
    const readState = () => JSON.parse(fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8')).tickets[id];
    const holdGetCount = () => calls.filter((c) => c.startsWith('GET /v1/hold/')).length;
    // ①b 不落终态（S3 第 1 轮裁定·R1 重要）：GET /v1/hold/:id 404→null、503、网络错 一律保持 gate_held、step 仍 gate_held、不置 gateHoldExpired、不写 s1a
    //     （503 与网络错由 client 幂等重试 1 次后仍失败：503→ConsoleHttpError status 503 / 网络错→CONSOLE_HTTP_UNAVAILABLE）
    for (const [fault, why, expectedGets] of [['404', 'NOT_FOUND', 1], ['503', 'STATE_CONFLICT', 2], ['net', 'CONSOLE_HTTP_UNAVAILABLE', 2], ['unknown', 'UNKNOWN_STATE', 1]]) {
      holdFault = fault; const before = holdGetCount();
      const x = await run(E);
      assert.equal(x.stage, 'gate_held', fault + ' → ' + JSON.stringify(x));
      assert.equal(x.hold_state_unavailable, true, fault); assert.equal(x.code, why, fault); assert.equal(x.hold_id, r1.hold_id, fault);
      const sv = readState(); assert.equal(sv.step, 'gate_held', fault + '：step 保持 gate_held（不落 gate_denied）'); assert.ok(!sv.gateHoldExpired, fault + '：不得置 gateHoldExpired');
      assert.equal(holdGetCount() - before, expectedGets, fault + '：GET /v1/hold 次数（503/网络错 client 幂等重试 1 次）');
      assert.equal(nHandoff(), 1, fault + '：零新增 handoff'); assert.equal(s1aOf().status, 'running', fault + '：s1a 仍 running');
      assert.equal(holdOf(r1.hold_id).state, 'pending', fault + '：服务端挂起单未被触碰');
    }
    holdFault = null;
    // ② 下轮 sync（挂起单 pending）：修复前此轮在 wdb.prepare 崩（wdb=null）；现经 GET /v1/hold/:id 读回 pending → 原样回 gate_held、零新增
    const r2 = await run(E); assert.equal(r2.stage, 'gate_held', JSON.stringify(r2)); assert.equal(r2.hold_id, r1.hold_id); assert.ok(!r2.hold_state_unavailable, '明确 pending 不算不可用');
    assert.equal(holdGetCount(), 1 + 6, '到 pending 轮累计 7 次 GET /v1/hold（404:1 + 503:2 + 网络错:2 + 未知 state:1 + pending:1；均不走 wdb）');
    assert.equal(nHandoff(), 1, 'pending 轮不新增 handoff'); assert.equal(s1aOf().status, 'running', 'pending 轮 s1a 仍 running（未送审）');
    // ③ 人审通过（服务端 decideGateHold + 内部可信重放，等价飞书回调路径）：挂起单 approved→consumed、对象 → pending_sign
    const hrow = getGateHold(env.db, { hold_id: r1.hold_id });
    const dec = await decideGateHold(env.db, { hold_id: r1.hold_id, consume_token: hrow.consume_token, decision: 'gate_pass' }, { replayHandoff: createReplayHandoff(env.db, env.ontology), now: () => Date.now() });
    assert.equal(dec.ok, true, JSON.stringify({ ok: dec.ok, code: dec.code, state: dec.state })); assert.equal(dec.state, 'approved');
    assert.equal(holdOf(r1.hold_id).state, 'consumed', '重放事务内 CAS 置 consumed');
    // ④ 再下轮 sync：GET /v1/hold/:id 读回 consumed → rec.step='submitted' 推进（setResult + awaiting_human + 审批通知均走 HTTP），不崩、不二次 handoff
    const r3 = await run(E); assert.equal(r3.stage, 'submitted', JSON.stringify(r3)); assert.equal(r3.main_state, 'pending_sign');
    assert.equal(holdGetCount(), 7 + 1, 'consumed 轮（不可用保持 gate_held 后的下一轮明确状态）再经 HTTP 读 1 次：累计 8');
    assert.equal(calls.filter((c) => c === 'POST /v1/handoff').length, 2, 'HTTP handoff 仅 reroute + submit 两次（人审重放在服务端内部，不再走 HTTP）');
    assert.equal(nHandoff(), 2, 'reroute + 人审重放各 1 条');
    assert.equal(s1aOf().status, 'awaiting_human', 'submitted 轮 s1a 推进 awaiting_human');
    const ap = env.db.prepare('SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL').get(r3.task_id); assert.ok(ap, '审批已建');
    assert.ok(calls.includes(`POST /v1/approval/${ap.approval_id}/notify`), '审批通知走 HTTP');
  } finally {
    ports.gate.check = origGateCheck;
    if (origAsk === undefined) delete process.env.STATION_ASK_HOLD_ENABLED; else process.env.STATION_ASK_HOLD_ENABLED = origAsk;
    if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
    env.db.close();
  }
});
