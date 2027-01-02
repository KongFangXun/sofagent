// apps/console/test/notify-domain-recipient.test.mjs · RP-30 D-4：审批卡通知按域解析接收人
// 离线沙箱：本地 mock 飞书 + 桩 gate，:memory: 外的临时库。覆盖：
//   ① 同 org_id 在两域各一条 feishu identity（im_userid 不同）→ notify 解析到本域那条（sendCard 收本域 receive_id）；
//   ② 本域无 identity → ANCHOR_NOT_FOUND「identity 无 feishu 映射」；
//   ③ 带 request_id 的指纹与接收人一致：重放仍回同一 message_id，不二次发卡。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test'; process.env.STATION_COLLAB_ENABLED = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-notify-domain-')); const T0 = '2026-12-30T00:00:00Z';

// 本地 mock 飞书（FEISHU_BASE）+ 出域 Gate（/egress）；不触真实外网
const msgCalls = []; let feishuSeq = 0;
const feishuSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) return send({ code: 0, tenant_access_token: 't-mock-token' });
    if (req.url.startsWith('/open-apis/im/v1/messages')) { msgCalls.push({ ...JSON.parse(b), url: req.url }); feishuSeq += 1; return send({ code: 0, data: { message_id: 'om_mock_' + feishuSeq } }); }
    if (req.url.startsWith('/open-apis/im/v1/chats/')) return send({ code: 0, data: { chat_mode: 'p2p' } });
    res.writeHead(404); res.end('{}');
  });
});
const gateSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ band: 'local', text: '', trace_id: 't-mock', seal: { recorded: false }, reasons: [] })); }); });
await new Promise((r) => feishuSrv.listen(0, '127.0.0.1', r)); await new Promise((r) => gateSrv.listen(0, '127.0.0.1', r));
Object.assign(process.env, { FEISHU_APP_ID: 'app-test', FEISHU_APP_SECRET: 'sec-test', FEISHU_BASE: `http://127.0.0.1:${feishuSrv.address().port}`, SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${gateSrv.address().port}` });

const { openDb } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
const { createConsoleServer } = await import('../src/server.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');

const dbFile = path.join(tmp, 'console.db');
const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
assert.equal(seeded.status, 0, seeded.stderr);
const db = openDb(dbFile); ensureCollabSchema(db);

// seed 落 d1 / u1 / manual u1；补 d2 域与同 org_id u1 的第二条 feishu 身份（跨域双绑）
db.exec(`
  INSERT INTO domain VALUES ('d2','财务','o2','${T0}');
  INSERT INTO org_node VALUES ('o2','d2','dept','财务部',NULL,'manual','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_u1','d1','u1','${T0}',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_u1d2','d2','u1','${T0}',NULL);
`);

const addPending = (id, n) => db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before) VALUES (?,?,'d1','sign','task','01JTASK847219','u1',?,?,NULL,NULL,'sha256:z',?)").run(id, n, T0, '待签', 100 + n);
addPending('ap_000301_d3d3d3d3', 301); addPending('ap_000302_d3d3d3d3', 302);

const notifyTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['handoff:write'] }).token;
const ontology = loadOntology(path.join(tmp, 'export.json'));
const srv = createConsoleServer({ db, ontology, s1aHome: null });
let base = '';
test.before(async () => { await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(async () => { for (const s of [srv, feishuSrv, gateSrv]) { if (s.listening) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } } try { db.close(); } catch { /* closed */ } fs.rmSync(tmp, { recursive: true, force: true }); });

async function post(p, body, token) {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body), redirect: 'manual' });
  return { status: r.status, json: await r.json() };
}
const notifyPath = (id) => `/v1/approval/${id}/notify`;

test('① 同 org 两域双绑：notify 解析到本域 feishu 接收人（不挑他域那条）', async () => {
  const before = msgCalls.length;
  const first = await post(notifyPath('ap_000301_d3d3d3d3'), { request_id: 'rp30-notify-a' }, notifyTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true);
  assert.equal(msgCalls.length, before + 1);
  const last = msgCalls.at(-1);
  assert.equal(last.receive_id, 'ou_u1');
  assert.match(last.url, /receive_id_type=open_id/);
  assert.notEqual(last.receive_id, 'ou_u1d2');
});

test('③ 带 request_id 重放：指纹与接收人一致，回同一 message_id，不二次发卡', async () => {
  const before = msgCalls.length;
  const again = await post(notifyPath('ap_000301_d3d3d3d3'), { request_id: 'rp30-notify-a' }, notifyTok);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.ok, true);
  assert.equal(again.json.replayed, true);
  assert.match(again.json.message_id, /^om_mock_/);
  assert.equal(msgCalls.length, before, '重放不二次发卡');
});

test('② 本域无 feishu 映射 → ANCHOR_NOT_FOUND「identity 无 feishu 映射」', async () => {
  db.prepare("DELETE FROM identity WHERE im_source = 'feishu' AND domain_id = 'd1'").run();
  const r = await post(notifyPath('ap_000302_d3d3d3d3'), { request_id: 'rp30-notify-b' }, notifyTok);
  assert.equal(r.status, 404, JSON.stringify(r.json));
  assert.equal(r.json.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal(r.json.error.message, 'identity 无 feishu 映射');
});
