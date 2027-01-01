// apps/console/test/edge-http.test.mjs · RP27-P3 边界写口 HTTP 面（第 2 轮）：A7 scope 闸 / A8 不自报+归属 / A9 冷却+安全 / I-1 开关+建表 / I-3 父单可验收 / S-1 seal 归属+detail 必填
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test'; process.env.STATION_COLLAB_ENABLED = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp27-edge-http-')); const T0 = '2026-12-30T00:00:00Z';
// seal 桩（不入仓）：JS 正文 seal-stub.cjs（无 shebang）+ POSIX sh 启动器 seal-stub（引号化 execPath + 显式 chmod）。
// 根因：process.execPath 含空格（Application Support），`#!execPath` shebang 被内核按空格截断 → ENOENT；sh 启动器绕开 shebang 截断。
const sealLog = path.join(tmp, 'seal.log'); const sealStubJs = path.join(tmp, 'seal-stub.cjs');
fs.writeFileSync(sealStubJs, `const fs=require('node:fs');const a=process.argv.slice(2);const ev=a[a.indexOf('--event')+1];fs.appendFileSync(${JSON.stringify(sealLog)},ev+'\\n');const n=fs.readFileSync(${JSON.stringify(sealLog)},'utf8').trim().split('\\n').length;process.stdout.write(JSON.stringify({ok:true,seq:n})+'\\n');\n`);
const sealBin = path.join(tmp, 'seal-stub');
fs.writeFileSync(sealBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sealStubJs)} "$@"\n`, { mode: 0o755 });
fs.chmodSync(sealBin, 0o755);
process.env.SOFAGENT_SEAL_BIN = sealBin; process.env.SOFAGENT_SEAL_CWD = tmp; process.env.SOFAGENT_SEAL_EXPECT_DIR = path.join(tmp, 'expect');
// s1a 只读 stub：tasks(id, owner) —— S-1 seal 归属按 s1a tasks.owner 判
const s1aHome = path.join(tmp, 's1a'); fs.mkdirSync(s1aHome, { recursive: true });
{ const s = new DatabaseSync(path.join(s1aHome, 's1a.db')); s.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, owner TEXT NOT NULL); INSERT INTO tasks VALUES ('TKP3-1','u1'),('TKO-1','o1'),('TKD2-1','u2');"); s.close(); }
// 本地 mock：飞书（FEISHU_BASE）+ 出域 Gate（/egress）；不触真实外网
const msgCalls = []; let feishuSeq = 0;
let msgHook = null; // 测试钩子（F-3 慢回执）：对下一条 /im/v1/messages 定制回执（延迟/失败），触发即清空
const feishuSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) return send({ code: 0, tenant_access_token: 't-mock-token' });
    if (req.url.startsWith('/open-apis/im/v1/messages')) { msgCalls.push(JSON.parse(b)); feishuSeq += 1; const seq = feishuSeq; if (msgHook) { const h = msgHook; msgHook = null; return h(send, seq); } return send({ code: 0, data: { message_id: 'om_mock_' + seq } }); }
    if (req.url.startsWith('/open-apis/im/v1/chats/')) return send({ code: 0, data: { chat_mode: req.url.endsWith('/oc_okgroup') ? 'group' : 'p2p' } });
    res.writeHead(404); res.end('{}');
  });
});
const gateSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ band: 'local', text: '', trace_id: 't-mock', seal: { recorded: false }, reasons: [] })); }); });
await new Promise((r) => feishuSrv.listen(0, '127.0.0.1', r)); await new Promise((r) => gateSrv.listen(0, '127.0.0.1', r));
Object.assign(process.env, { FEISHU_APP_ID: 'app-test', FEISHU_APP_SECRET: 'sec-test', FEISHU_BASE: `http://127.0.0.1:${feishuSrv.address().port}`, SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${gateSrv.address().port}` });

const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken, issueToken, ALLOWED_AGENT_SCOPES } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../src/server.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const dbFile = path.join(tmp, 'console.db'); const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
const db = openDb(dbFile); ensureCollabSchema(db);
db.exec(`INSERT INTO domain VALUES ('d2','第二域','o2','${T0}');
  INSERT INTO org_node VALUES ('o2','d2','dept','二部',NULL,'manual','${T0}',NULL), ('u2','d2','user','乙','o2','manual','${T0}',NULL), ('o3','d1','user','丙','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d2','viewer','${T0}','admin',NULL), ('o1','d1','viewer','${T0}','admin',NULL), ('o3','d1','signer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','u2','d2','u2','${T0}',NULL), ('manual','o1-worker','d1','o1','${T0}',NULL), ('manual','o3-worker','d1','o3','${T0}',NULL), ('manual','agent:ag.repair','d1','o1','${T0}',NULL), ('feishu','ou_u1','d1','u1','${T0}',NULL);
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at) VALUES ('obj-d2','d2','ticket','assigned',1,NULL,NULL,'${T0}');
  INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at, ended_at) VALUES ('worker-tk-p3','d1','bd1','/work/tk-p3','sofagent','${T0}',NULL), ('worker-tk-other','d1','bd1','/work/tk-other','sofagent','${T0}',NULL), ('worker-tk-d2','d2',NULL,'/work/tk-d2','sofagent','${T0}',NULL);
  INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at) VALUES ('worker-tk-p3','d1','TKP3-1','${T0}'), ('worker-tk-other','d1','TKO-1','${T0}'), ('worker-tk-d2','d2','TKD2-1','${T0}');
  INSERT INTO actor_agent (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at) VALUES ('ag.repair','o1','d1','维修 Agent','[]','[]',NULL,'active','${T0}'), ('ag.d2','o2','d2','二域 Agent','[]','[]',NULL,'active','${T0}');`);
const addCollab = (id, { objectRef = 'ticket#847219', domain = 'd1', creator = 'u1', state = 'offered', budget = 50 } = {}) => db.prepare('INSERT INTO collab_order (collab_id, object_ref, domain_id, request_id, to_agent_id, creator_org_id, assignee_org_id, state, title, summary, spec_json, delegation_id, max_rounds, deadline_at, budget_total, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, objectRef, domain, 'req-' + id, 'ag.repair', creator, 'o1', state, 'T', 'S', '{"acceptance_spec":{"checks":["x"],"max_rounds":3},"required_artifacts":[]}', 'dg-x', 3, T0, budget, T0, T0);
addCollab('c_p1'); addCollab('c_o1', { creator: 'o1' }); addCollab('c_closed', { state: 'closed' }); addCollab('c_d2', { objectRef: 'obj-d2', domain: 'd2', creator: 'u2' });
let apSeq = 200;
const addPending = () => { const n = ++apSeq; const id = `ap_${String(n).padStart(6, '0')}_p3p3p3p3`; db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before) VALUES (?,?,'d1','sign','task','01JTASK847219','u1',?,?,NULL,NULL,'sha256:z',?)").run(id, n, T0, '待签', 100 + n); return id; };
const pendingAp = db.prepare("SELECT approval_id FROM approval WHERE outcome IS NULL AND domain_id = 'd1'").get().approval_id;
db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, reason_code, decided_at, evidence_digest, version_before) VALUES ('ap_000099_decided','99','d1','sign','task','TKDEC','u1',?,'已决','accept',NULL,?,'sha256:y',1)").run(T0, T0);
const mk = (user, scope) => issueScopedToken(db, { im_source: 'manual', im_userid: user, scope }).token;
const u1No = mk('u1', ['object:read']); const subTok = mk('u1', ['collab:write']); const sealTok = mk('u1', ['seal:write']); const notifyTok = mk('u1', ['handoff:write']);
const allTok = mk('u1', ['collab:write', 'seal:write', 'handoff:write']); const u2Tok = mk('u2', ['collab:write', 'seal:write', 'handoff:write']);
const o1Tok = mk('o1-worker', ['handoff:write']); const agentTok = mk('agent:ag.repair', ['collab:write']); const o3Tok = mk('o3-worker', ['handoff:write']); const t1Tok = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
// RP27-P6 G-1：GET /v1/hold/:id 只认 task:read（只读任务/工单视图）；下列只读票仅持 task:read
const holdTok = mk('u1', ['task:read']); const holdU2Tok = mk('u2', ['task:read']); const holdO1Tok = mk('o1-worker', ['task:read']); const holdO3Tok = mk('o3-worker', ['task:read']);
assert.equal(ALLOWED_AGENT_SCOPES.length, 15); assert.ok(ALLOWED_AGENT_SCOPES.includes('seal:write')); assert.ok(ALLOWED_AGENT_SCOPES.includes('task:read')); assert.ok(ALLOWED_AGENT_SCOPES.includes('board:read')); assert.ok(ALLOWED_AGENT_SCOPES.includes('board:write'));
const ontology = loadOntology(path.join(tmp, 'export.json')); const srv = createConsoleServer({ db, ontology, s1aHome }); let base = '';
test.before(async () => { await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(async () => { for (const s of [srv, feishuSrv, gateSrv]) { if (s.listening) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } } try { db.close(); } catch { /* closed */ } fs.rmSync(tmp, { recursive: true, force: true }); });
async function call(method, p, body, token, at = base) {
  const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(at + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }); return { status: r.status, json: await r.json() };
}
const post = (p, body, token, at) => call('POST', p, body, token, at);
const subBody = (over = {}) => ({ parent_collab_id: 'c_p1', root_object_ref: 'ticket#847219', domain_id: 'd1', assignee_agent_id: 'ag.repair', spec: { k: 1 }, budget_limit: 10, ttl_ms: 1800000, ...over });
const sealBody = (over = {}) => ({ subject: 'handoff_submitted', verdict: 'pass', taskId: 'worker-tk-p3', detail: { ticket_id: 'tk-p3', task_id: 'TKP3-1', approvalHash: 'a'.repeat(64) }, ...over });
const notifyPath = (id = pendingAp) => `/v1/approval/${id}/notify`;
const tokOf = (r) => JSON.stringify(r.json);
const sealEvents = () => (fs.existsSync(sealLog) ? fs.readFileSync(sealLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('A7 scope 闸（I-1 开关）：三路由各认 collab:write / seal:write / handoff:write；无票 401、t1 403、缺 scope 403；STATION_COLLAB_ENABLED≠1 → /v1/subtask 403', async () => {
  for (const [p, body] of [['/v1/subtask', subBody()], ['/v1/seal/event', sealBody()], [notifyPath(pendingAp), {}]]) {
    assert.equal((await post(p, body)).status, 401, p);
    const t1 = await post(p, body, t1Tok); assert.equal(t1.status, 403, p); assert.equal(t1.json.error.code, 'PERMISSION_DENIED');
    assert.equal((await post(p, body, u1No)).status, 403, p);
  }
  delete process.env.STATION_COLLAB_ENABLED;
  try { const off = await post('/v1/subtask', subBody(), subTok); assert.equal(off.status, 403); assert.equal(off.json.error.code, 'PERMISSION_DENIED'); assert.match(off.json.error.message, /STATION_COLLAB_ENABLED/); } finally { process.env.STATION_COLLAB_ENABLED = '1'; }
  const s = await post('/v1/subtask', subBody(), subTok); assert.equal(s.status, 200, tokOf(s)); assert.equal(s.json.ok, true); assert.match(s.json.subtask_id, /^st_/); assert.equal(s.json.state, 'assigned'); assert.equal(s.json.depth, 0); assert.equal(s.json.parent_collab_id, 'c_p1');
  const row = db.prepare('SELECT * FROM subtask_order WHERE subtask_id = ?').get(s.json.subtask_id);
  assert.deepEqual([row.domain_id, row.assignee_agent_id, row.root_object_ref, row.state, row.budget_limit, row.depth, row.version, row.spec_json, row.parent_collab_id], ['d1', 'ag.repair', 'ticket#847219', 'assigned', 10, 0, 1, '{"k":1}', 'c_p1']);
  const ev = db.prepare("SELECT * FROM collab_event WHERE ref_kind = 'subtask' AND ref_id = ?").all(s.json.subtask_id);
  assert.equal(ev.length, 1); assert.equal(ev[0].action, 'spawn'); assert.equal(ev[0].actor_org_id, 'u1'); assert.equal(ev[0].actor_agent_id, null); assert.equal(ev[0].sign_mode, 'auto_rule'); assert.equal(JSON.parse(ev[0].detail_json).parent_collab_id, 'c_p1');
  assert.equal((await post('/v1/subtask', subBody(), sealTok)).status, 403, 'seal:write 不放行 subtask');
  const se = await post('/v1/seal/event', sealBody(), sealTok); assert.equal(se.status, 200, tokOf(se)); assert.equal(typeof se.json.seq, 'number');
  assert.equal((await post('/v1/seal/event', sealBody(), notifyTok)).status, 403, 'handoff:write 不放行 seal');
  const sentBefore = msgCalls.length; const n = await post(notifyPath(pendingAp), {}, notifyTok); assert.equal(n.status, 200, tokOf(n)); assert.match(n.json.message_id, /^om_mock_/);
  assert.equal(msgCalls.length, sentBefore + 1, '服务端代发 1 次 im 消息'); assert.ok(!('nonce' in n.json) && !('reject_nonce' in n.json), '不回传 nonce');
  assert.equal((await post(notifyPath(pendingAp), {}, subTok)).status, 403, 'collab:write 不放行 notify');
  assert.ok(db.prepare('SELECT count(*) n FROM nonce WHERE approval_id = ? AND message_id IS NOT NULL').get(pendingAp).n >= 1, 'nonce 行已回填 message_id');
});

test('A8 不自报 + 归属（父单/域/对象/任务 owner）按 token 与服务端解析：自报/未知键 400；跨域/无权/他域同拒', async () => {
  for (const extra of [{ actor: 'org:o1' }, { owner_org_id: 'o1' }, { tenant_id: 't' }, { agent_id: 'ag.d2' }, { creator_org_id: 'u1' }, { foo: 1 }]) {
    const r = await post('/v1/subtask', subBody(extra), subTok); assert.equal(r.status, 400, JSON.stringify(extra)); assert.equal(r.json.error.code, 'INVALID_ARG');
  }
  for (const extra of [{ actor: 'u1' }, { org_id: 'u1' }, { domain_id: 'd1' }, { surface: 'evil' }]) assert.equal((await post('/v1/seal/event', sealBody(extra), sealTok)).status, 400, JSON.stringify(extra));
  for (const extra of [{ actor: 'u1' }, { signer_org_id: 'u2' }, { org_id: 'u1' }, { foo: 1 }]) assert.equal((await post(notifyPath(), extra, notifyTok)).status, 400, JSON.stringify(extra));
  assert.equal((await post('/v1/subtask', subBody({ parent_collab_id: undefined }), subTok)).status, 400, 'parent_collab_id 必填');
  assert.equal((await post('/v1/subtask', subBody({ parent_collab_id: 'c_nope' }), subTok)).status, 404);
  assert.equal((await post('/v1/subtask', subBody({ parent_collab_id: 'c_d2' }), subTok)).status, 404, '父单他域 → 404');
  const notMine = await post('/v1/subtask', subBody({ parent_collab_id: 'c_o1' }), subTok); assert.equal(notMine.status, 403); assert.equal(notMine.json.error.code, 'PERMISSION_DENIED');
  const closed = await post('/v1/subtask', subBody({ parent_collab_id: 'c_closed' }), subTok); assert.equal(closed.status, 409); assert.equal(closed.json.error.code, 'STATE_CONFLICT'); assert.equal(closed.json.error.retryable, false);
  assert.equal((await post('/v1/subtask', subBody({ parent_subtask_id: 'st_x' }), subTok)).status, 400);
  const dm = await post('/v1/subtask', subBody({ domain_id: 'd2', parent_collab_id: 'c_d2', root_object_ref: 'obj-d2', assignee_agent_id: 'ag.d2' }), subTok); assert.equal(dm.status, 403); assert.equal(dm.json.error.code, 'DOMAIN_MISMATCH');
  assert.equal((await post('/v1/subtask', subBody({ root_object_ref: 'no-such' }), subTok)).status, 404);
  const nf = await post('/v1/subtask', subBody({ assignee_agent_id: 'ag.d2' }), subTok); assert.equal(nf.status, 404); assert.equal(nf.json.error.code, 'DOWNSTREAM_NOT_FOUND');
  for (const bad of [{ budget_limit: 51 }, { budget_limit: -1 }, { ttl_ms: 1800001 }, { spec: [1] }, { domain_id: '' }]) assert.equal((await post('/v1/subtask', subBody(bad), subTok)).status, 400, JSON.stringify(bad));
  // S-1 seal：detail 必填；非任务 owner（worker-tk-other 的 tasks.owner=o1）与不存在/他域同 404
  assert.equal((await post('/v1/seal/event', { subject: 'handoff_submitted', taskId: 'worker-tk-p3' }, sealTok)).status, 400, '缺 detail → 400');
  assert.equal((await post('/v1/seal/event', sealBody({ detail: {} }), sealTok)).status, 400, '空 detail → 400');
  const notOwner = await post('/v1/seal/event', sealBody({ taskId: 'worker-tk-other', detail: { ticket_id: 'tk-other', task_id: 'TKO-1' } }), sealTok); assert.equal(notOwner.status, 404); assert.equal(notOwner.json.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal((await post('/v1/seal/event', sealBody({ taskId: 'worker-nope', detail: { ticket_id: 'nope', task_id: 'TKP3-1' } }), sealTok)).status, 404);
  assert.equal((await post('/v1/seal/event', sealBody({ taskId: 'worker-tk-d2', detail: { ticket_id: 'tk-d2', task_id: 'TKD2-1' } }), sealTok)).status, 404, '他域会话锚同 404');
  // I-2 notify 镜像 /v1/card 前置门：域（跨域/不存在 403 DOMAIN_MISMATCH）→ 角色（viewer 403）→ 本人（他 signer 404，带 chat_id 亦同）
  const cross = await post(notifyPath(), {}, u2Tok); assert.equal(cross.status, 403); assert.equal(cross.json.error.code, 'DOMAIN_MISMATCH');
  assert.equal((await post(notifyPath('ap_000000_missing'), {}, notifyTok)).json.error.code, 'DOMAIN_MISMATCH');
  const viewer = await post(notifyPath(), {}, o1Tok); assert.equal(viewer.status, 403); assert.equal(viewer.json.error.code, 'PERMISSION_DENIED'); assert.equal(viewer.json.error.message, '该域无签核授权');
  const viewerChat = await post(notifyPath(), { chat_id: 'oc_okgroup' }, o1Tok); assert.equal(viewerChat.status, 403); assert.equal(viewerChat.json.error.code, 'PERMISSION_DENIED');
  const otherSigner = await post(notifyPath(), { chat_id: 'oc_okgroup' }, o3Tok); assert.equal(otherSigner.status, 404); assert.equal(otherSigner.json.error.code, 'ANCHOR_NOT_FOUND');
});

test('A9 安全：无重放/无 500；notify 每 approval 60s 冷却（409 retryable:true，失败不占冷却）；已决 409 retryable:false；p2p 403；不泄 token', async () => {
  const before = sealEvents().length; const s1 = await post('/v1/seal/event', sealBody(), sealTok); const s2 = await post('/v1/seal/event', sealBody(), sealTok);
  assert.equal(s1.status, 200); assert.equal(s2.status, 200); assert.equal(s2.json.seq, s1.json.seq + 1); assert.equal(sealEvents().length, before + 2);
  const a = await post('/v1/subtask', subBody(), subTok); const b = await post('/v1/subtask', subBody(), subTok);
  assert.equal(a.status, 200); assert.equal(b.status, 200); assert.notEqual(a.json.subtask_id, b.json.subtask_id);
  const P2 = addPending(); const P3 = addPending(); const P4 = addPending(); const P5 = addPending();
  const m0 = msgCalls.length; assert.equal((await post(notifyPath(P2), {}, notifyTok)).status, 200);
  const cool = await post(notifyPath(P2), {}, notifyTok); assert.equal(cool.status, 409); assert.equal(cool.json.error.code, 'STATE_CONFLICT'); assert.equal(cool.json.error.retryable, true); assert.match(cool.json.error.message, /冷却/); assert.equal(msgCalls.length, m0 + 1, '冷却期内不发卡');
  assert.equal((await post(notifyPath(P3), {}, notifyTok)).status, 200, '他 approval 不受冷却影响');
  const dec = await post(notifyPath('ap_000099_decided'), {}, notifyTok); assert.equal(dec.status, 409); assert.equal(dec.json.error.code, 'STATE_CONFLICT'); assert.equal(dec.json.error.retryable, false); assert.equal(msgCalls.length, m0 + 2, '已决不发卡');
  process.env.FEISHU_APP_ID = ''; process.env.FEISHU_APP_SECRET = '';
  try { const nc = await post(notifyPath(P4), {}, notifyTok); assert.equal(nc.status, 503); assert.equal(nc.json.error.code, 'FEISHU_NOT_CONFIGURED'); } finally { process.env.FEISHU_APP_ID = 'app-test'; process.env.FEISHU_APP_SECRET = 'sec-test'; }
  assert.equal((await post(notifyPath(P4), {}, notifyTok)).status, 200, '发卡失败不占冷却（可重试）');
  assert.equal((await post(notifyPath(P5), { chat_id: 'bad' }, notifyTok)).status, 400); assert.equal((await post(notifyPath(P5), { chat_id: 'user_1' }, notifyTok)).status, 400);
  // C-9 对齐 /v1/card：显式 chat_id:null → 400（不再静默当缺省发本人）；省略 → 缺省（P2 处 {} 已验 200 发 ou_u1）
  const nullChat = await post(notifyPath(P5), { chat_id: null }, notifyTok);
  assert.equal(nullChat.status, 400, tokOf(nullChat)); assert.equal(nullChat.json.error.code, 'INVALID_ARG'); assert.match(nullChat.json.error.message, /chat_id 须为 oc_/);
  const p2p = await post(notifyPath(P5), { chat_id: 'oc_p2p' }, notifyTok); assert.equal(p2p.status, 403); assert.equal(p2p.json.error.code, 'CHAT_NOT_ALLOWED');
  const grp = await post(notifyPath(P5), { chat_id: 'oc_okgroup' }, notifyTok); assert.equal(grp.status, 200, tokOf(grp)); assert.equal(msgCalls.at(-1).receive_id, 'oc_okgroup');
  const bodies = [tokOf(await post('/v1/seal/event', sealBody({ subject: 'evil' }), sealTok)), tokOf(dec), tokOf(p2p), tokOf(cool)];
  for (const tok of [subTok, sealTok, notifyTok, allTok, t1Tok]) for (const bd of bodies) assert.ok(!bd.includes(tok) && !bd.includes('t3.'), '响应不得回显 token');
});

test('C-7 notify 冷却原子化：并发同 approval 2 个 notify 只发 1 张（先占位 sendAt 再 await 发送；失败回滚占位）', async () => {
  const P6 = addPending(); const m0 = msgCalls.length;
  const [a, b] = await Promise.all([post(notifyPath(P6), {}, notifyTok), post(notifyPath(P6), {}, notifyTok)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], '并发同 approval 恰一个 200 一个 409：' + JSON.stringify([a.json, b.json]));
  const rej = [a, b].find((r) => r.status === 409);
  assert.equal(rej.json.error.code, 'STATE_CONFLICT'); assert.equal(rej.json.error.retryable, true); assert.match(rej.json.error.message, /冷却/);
  assert.equal(msgCalls.length, m0 + 1, '并发同 approval 只发 1 张卡');
  // 冷却期内串行再打仍 409（占位已落）；他 approval 不受影响（P3 处已验）
  const again = await post(notifyPath(P6), {}, notifyTok); assert.equal(again.status, 409); assert.equal(msgCalls.length, m0 + 1);
});

test('F-3 notify 冷却回滚 CAS：慢发卡跨过 60s 被新请求重新占位后，旧请求失败回滚不误删新占位（第三次仍 409、不重复发卡）', async () => {
  const P7 = addPending(); const realNow = Date.now; let offset = 0; const m0 = msgCalls.length;
  Date.now = () => realNow() + offset;
  try {
    // A：占位后发卡走慢回执（200ms 后飞书回 code≠0 → 走失败回滚路径）
    msgHook = (send) => setTimeout(() => send({ code: 99991663, msg: 'mock-fail' }), 200);
    const pA = post(notifyPath(P7), {}, notifyTok);
    const w0 = realNow(); while (msgCalls.length === m0) { if (realNow() - w0 > 3000) throw new Error('等 A 发卡请求抵 mock 超时'); await new Promise((r) => setTimeout(r, 5)); }
    // 时钟前移 61s：A 的占位过冷却期 → B 重新占位并发卡成功（200，即时回执）
    offset = 61_000;
    const b = await post(notifyPath(P7), {}, notifyTok); assert.equal(b.status, 200, tokOf(b));
    const a = await pA; assert.equal(a.status, 500, 'A 发卡失败回 500：' + tokOf(a)); assert.equal(a.json.error.code, 'INTERNAL');
    assert.equal(msgCalls.length, m0 + 2, 'A 失败 + B 成功各 1 次发卡请求');
    // 关键：A 的回滚 CAS 不得抹掉 B 的占位 —— 紧随其后第三次通知仍 409 冷却中、不再发卡
    const c = await post(notifyPath(P7), {}, notifyTok);
    assert.equal(c.status, 409, tokOf(c)); assert.equal(c.json.error.code, 'STATE_CONFLICT'); assert.equal(c.json.error.retryable, true); assert.match(c.json.error.message, /冷却/);
    assert.equal(msgCalls.length, m0 + 2, '回滚 CAS 命中：B 的占位保留，第三次未发卡');
  } finally { Date.now = realNow; msgHook = null; }
});

test('F-1 GET /v1/hold/:id 挂起单状态读口：t3 + task:read（RP27-P6 G-1：只读任务/工单视图用 task:read，不再复用 handoff:write / todo:read）；只回 {hold_id,state}（无 consume_token）；他域/非相关 org/不存在同 404；只读不改态', async () => {
  const addHold = (id, { domain = 'd1', requester = 'u1', state = 'pending', taskId = 'TKP3-1' } = {}) => db.prepare(
    `INSERT INTO collab_gate_hold (hold_id, object_ref, action_id, to_ref, domain_id, task_id, summary, reason_code, expected_version,
       requester_org_id, hold_snapshot_json, state, consume_token, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, 'ticket#847219', 'submit', 'org:u1', domain, taskId, 's', null, 1, requester, '{"k":"secret-snap"}', state, 'ct_' + id, T0, '2099-01-01T00:00:00Z');
  // 夹具（s1a stub：TKP3-1→u1、TKO-1→o1、TKD2-1→u2）：① u1 自建自读；② bot 面建（requester=o1=bot owner）而任务归 u1（真实部署：org 面令牌读回）；
  // ③ requester=o1 且任务归 o1（u1 非相关方）；④ d2 的 u2 单
  addHold('hold_aaaa1111bbbb2222');
  addHold('hold_bot1111aaaa2222', { requester: 'o1' });
  addHold('hold_o1aaaa1111bbbb', { requester: 'o1', taskId: 'TKO-1' });
  addHold('hold_d2aaaa1111bbbb', { domain: 'd2', requester: 'u2', taskId: 'TKD2-1' });
  const g = (id, tok) => call('GET', `/v1/hold/${id}`, undefined, tok);
  const own = await g('hold_aaaa1111bbbb2222', holdTok);
  assert.equal(own.status, 200, tokOf(own));
  assert.deepEqual(own.json, { ok: true, hold: { hold_id: 'hold_aaaa1111bbbb2222', state: 'pending' } }, '只回最小集（状态）');
  assert.ok(!tokOf(own).includes('ct_hold') && !tokOf(own).includes('secret-snap'), '不回 consume_token / 快照');
  // 鉴权：无票 401；t1 403；缺 task:read（handoff:write / todo:read / collab:write / object:read / seal:write）403
  assert.equal((await g('hold_aaaa1111bbbb2222')).status, 401);
  assert.equal((await g('hold_aaaa1111bbbb2222', t1Tok)).status, 403);
  const todoTok = mk('u1', ['todo:read']);
  for (const tk of [todoTok, notifyTok, allTok, subTok, sealTok, u1No]) { const r = await g('hold_aaaa1111bbbb2222', tk); assert.equal(r.status, 403, tokOf(r)); assert.equal(r.json.error.code, 'PERMISSION_DENIED'); }
  // 归属闸①相关方：requester=o1 或 s1a tasks.owner=claims.org_id —— bot 面建的单 u1（任务 owner）可读；o1（requester）可读；无关 org o3 → 404
  assert.equal((await g('hold_bot1111aaaa2222', holdTok)).status, 200, 'bot 面挂起（requester=o1）由任务归属 org u1 读回 200');
  assert.equal((await g('hold_bot1111aaaa2222', holdO1Tok)).status, 200, 'requester org o1 可读');
  const o3 = await g('hold_bot1111aaaa2222', holdO3Tok); assert.equal(o3.status, 404, '同域非相关 org 404'); assert.equal(o3.json.error.code, 'ANCHOR_NOT_FOUND');
  const o1Other = await g('hold_aaaa1111bbbb2222', holdO1Tok); assert.equal(o1Other.status, 404, '同域他 org 单 404'); assert.equal(o1Other.json.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal((await g('hold_o1aaaa1111bbbb', holdTok)).status, 404, '非 requester 且非任务 owner 的 org 读 404');
  // 归属闸②域：d2 的 u2 读本域单 200；读 d1 单 404（他域同 404）
  assert.equal((await g('hold_d2aaaa1111bbbb', holdU2Tok)).status, 200, 'd2 本 org 读本域单 200');
  assert.equal((await g('hold_d2aaaa1111bbbb', holdTok)).status, 404, 'd1 org 读 d2 单 404');
  assert.equal((await g('hold_aaaa1111bbbb2222', holdU2Tok)).status, 404, '他域同 404');
  assert.equal((await g('hold_0000000000000000', holdTok)).status, 404);
  assert.equal((await g('bad%20id', holdTok)).status, 400);
  // 只读：GET 前后挂起单行逐列不变、不写 collab_event
  const snap = () => JSON.stringify(db.prepare('SELECT * FROM collab_gate_hold WHERE hold_id = ?').get('hold_aaaa1111bbbb2222'));
  const before = snap(); const evBefore = db.prepare('SELECT count(*) n FROM collab_event').get().n;
  assert.equal((await g('hold_aaaa1111bbbb2222', holdTok)).status, 200);
  assert.equal(snap(), before, 'GET 不改挂起单任何列'); assert.equal(db.prepare('SELECT count(*) n FROM collab_event').get().n, evBefore, 'GET 不写事件');
  // 各状态如实回读（approved/rejected/expired/consumed 由人审回调落库，读口只回 state，不推进状态机）
  for (const st of ['approved', 'rejected', 'expired', 'consumed']) { const id = `hold_${st}1111222`; addHold(id, { state: st }); const r = await g(id, holdTok); assert.equal(r.status, 200, tokOf(r)); assert.equal(r.json.hold.state, st); }
});

test('seal 伪造防护：subject/verdict/detail 闭集、值形态与长度、ticket_id/task_id 必填互证；缺/错 detail 400；缺 bin 500', async () => {
  const okDetail = sealBody().detail;
  for (const b of [{ subject: 'sign' }, { subject: 'handoff_submitted', verdict: 'ok' }, { subject: 'handoff_submitted', taskId: 'bad id', detail: okDetail },
    { subject: 'handoff_submitted', detail: [1] }, { subject: 'handoff_submitted', detail: { prompt: 'x' } }, { subject: 'handoff_submitted', detail: { ...okDetail, to: 123 } },
    { subject: 'handoff_submitted', detail: { ...okDetail, to: 'a'.repeat(201) } }, { subject: 'handoff_submitted', detail: { ...okDetail, to: 'a\nb' } },
    { subject: 'handoff_submitted', detail: { ticket_id: 'tk-other', task_id: 'TKP3-1' } }, { subject: 'handoff_submitted', detail: { ticket_id: 'tk-p3', task_id: 'TWRONG' } }, { subject: 'handoff_submitted', detail: { ticket_id: 'tk-p3' } },
    { subject: 'handoff_submitted', detail: okDetail, request_id: '' }]) {
    const r = await post('/v1/seal/event', b, sealTok); assert.equal(r.status, 400, JSON.stringify(b)); assert.equal(r.json.error.code, 'INVALID_ARG');
  }
  const ok = await post('/v1/seal/event', sealBody(), sealTok); assert.equal(ok.status, 200);
  const ev = sealEvents().at(-1); assert.deepEqual(Object.keys(ev).sort(), ['action', 'detail', 'subject', 'surface', 'taskId', 'verdict']);
  assert.equal(ev.surface, 'delegate'); assert.equal(ev.action, 'record'); assert.equal(ev.taskId, 'worker-tk-p3'); assert.equal(ev.verdict, 'pass'); assert.equal(typeof ev.detail, 'string'); assert.equal(JSON.parse(ev.detail).task_id, 'TKP3-1');
  const bad = await post('/v1/seal/event', sealBody({ subject: 'gate_decision', verdict: 'blocked', detail: { ticket_id: 'tk-p3', task_id: 'TKP3-1', suggestedCode: 'TESTS_FAIL', blockReason: 'x' } }), sealTok); assert.equal(bad.status, 200, 'blocked verdict/detail 闭集内放行');
  process.env.SOFAGENT_SEAL_BIN = '';
  try { const u = await post('/v1/seal/event', sealBody(), sealTok); assert.equal(u.status, 500); assert.equal(u.json.error.code, 'INTERNAL'); assert.ok(!tokOf(u).includes('SEAL_')); } finally { process.env.SOFAGENT_SEAL_BIN = sealBin; }
});

test('I-1 新库不 500：无协同表的库首次 /v1/subtask 幂等建表、父单不存在回 404（非 500）', async () => {
  const d2 = fs.mkdtempSync(path.join(tmp, 'fresh-')); const f2 = path.join(d2, 'console.db');
  const sd = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', f2, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(sd.status, 0, sd.stderr);
  const db2 = openDb(f2); const srv2 = createConsoleServer({ db: db2, ontology: loadOntology(path.join(d2, 'export.json')), s1aHome });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r)); const at = `http://127.0.0.1:${srv2.address().port}`;
  try {
    assert.equal(db2.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'subtask_order'").get().n, 0, '夹具：新库无协同表');
    const tok = issueScopedToken(db2, { im_source: 'manual', im_userid: 'u1', scope: ['collab:write'] }).token;
    const r = await post('/v1/subtask', subBody({ parent_collab_id: 'c_none' }), tok, at); assert.equal(r.status, 404, tokOf(r)); assert.equal(r.json.error.code, 'ANCHOR_NOT_FOUND');
    assert.equal(db2.prepare("SELECT count(*) n FROM sqlite_master WHERE type = 'table' AND name = 'subtask_order'").get().n, 1, '首次调用已建表');
  } finally { await new Promise((r) => srv2.close(r)); srv2.closeAllConnections?.(); db2.close(); fs.rmSync(d2, { recursive: true, force: true }); }
});

test('I-3 可验收：POST /v1/subtask 建的子单经 /v1/collab/decide start→deliver→accept_sub/reject_sub 全链走通（不再 parent=null 死路）', async () => {
  const s1 = await post('/v1/subtask', subBody(), subTok); const s2 = await post('/v1/subtask', subBody(), subTok); assert.equal(s1.status, 200, tokOf(s1)); assert.equal(s2.status, 200, tokOf(s2));
  const dec = (body, tok) => post('/v1/collab/decide', body, tok); const ART = [{ kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: 10 }];
  for (const sid of [s1.json.subtask_id, s2.json.subtask_id]) {
    const st = await dec({ subtask_id: sid, subtask_action: 'start', expected_version: 1 }, agentTok); assert.equal(st.status, 200, tokOf(st)); assert.equal(st.json.state, 'working');
    const dv = await dec({ subtask_id: sid, subtask_action: 'deliver', expected_version: 2, artifacts: ART }, agentTok); assert.equal(dv.status, 200, tokOf(dv)); assert.equal(dv.json.state, 'delivered');
  }
  const acc = await dec({ subtask_id: s1.json.subtask_id, subtask_action: 'accept_sub', expected_version: 3 }, subTok); assert.equal(acc.status, 200, tokOf(acc)); assert.equal(acc.json.state, 'accepted'); assert.equal(acc.json.version, 4);
  const rej = await dec({ subtask_id: s2.json.subtask_id, subtask_action: 'reject_sub', expected_version: 3 }, subTok); assert.equal(rej.status, 200, tokOf(rej)); assert.equal(rej.json.state, 'rejected');
  const row = (id) => { const r = db.prepare('SELECT state, parent_collab_id, result_artifacts_json FROM subtask_order WHERE subtask_id = ?').get(id); return [r.state, r.parent_collab_id, JSON.parse(r.result_artifacts_json)[0].uri]; };
  assert.deepEqual(row(s1.json.subtask_id), ['accepted', 'c_p1', 'src/a.mjs']); assert.deepEqual(row(s2.json.subtask_id), ['rejected', 'c_p1', 'src/a.mjs']);
});

test('seal detail.instance（RP-30 P1）：可选实例标识合法值放行；缺省逐字不变；非法值 400 INVALID_ARG', async () => {
  // F1-1：合法 instance（合 /^[A-Za-z0-9._-]{1,64}$/）→ 200，封链 detail 落 instance
  const ok = await post('/v1/seal/event', sealBody({ detail: { ...sealBody().detail, instance: 'inst-a' } }), sealTok);
  assert.equal(ok.status, 200, tokOf(ok));
  assert.equal(ok.json.ok, true);
  const evOk = sealEvents().at(-1);
  assert.equal(JSON.parse(evOk.detail).instance, 'inst-a');

  // F1-2：不带 instance → 行为逐字不变；落链 detail 不含 instance 键
  const noInst = await post('/v1/seal/event', sealBody(), sealTok);
  assert.equal(noInst.status, 200, tokOf(noInst));
  const evNo = sealEvents().at(-1);
  assert.ok(!('instance' in JSON.parse(evNo.detail)), '无 instance 时 detail 不带该键');

  // F1-3：非法 instance → 400 INVALID_ARG（路径穿越 / 65 字符 / 空格 / 非字符串）
  for (const bad of ['../x', 'a'.repeat(65), 'bad space']) {
    const r = await post('/v1/seal/event', sealBody({ detail: { ...sealBody().detail, instance: bad } }), sealTok);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.error.code, 'INVALID_ARG');
  }
  const nonStr = await post('/v1/seal/event', sealBody({ detail: { ...sealBody().detail, instance: 123 } }), sealTok);
  assert.equal(nonStr.status, 400, tokOf(nonStr));
  assert.equal(nonStr.json.error.code, 'INVALID_ARG');
});
