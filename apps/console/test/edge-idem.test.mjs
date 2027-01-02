// apps/console/test/edge-idem.test.mjs · RP-30 P2 边界写口持久幂等（seal_event / approval_notify，edge_idem 表）
// 口径：仅显式 request_id 落表；首调占位成功才执行副作用，成功回写 result_json，重放回首次结果（replayed:true）；
//       指纹不等 → 409 STATE_CONFLICT retryable:false；失败删占位可重试；无 request_id 不查表/不写表。
import test from 'node:test'; import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http';
import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url)); const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex'); process.env.NODE_ENV = 'test'; process.env.STATION_COLLAB_ENABLED = '1';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-edge-idem-')); const T0 = '2026-12-30T00:00:00Z';

// seal 桩（不入仓）：JS 正文 seal-stub.cjs + POSIX sh 启动器；failflag 存在时回 {ok:false,code:'SEAL_NACK'}（模拟副作用失败）。
const sealLog = path.join(tmp, 'seal.log'); const failFlag = path.join(tmp, 'seal.failflag');
const notifyFailFlag = path.join(tmp, 'notify.failflag');
const sealStubJs = path.join(tmp, 'seal-stub.cjs');
fs.writeFileSync(sealStubJs, `
const fs=require('node:fs');const path=require('node:path');
const a=process.argv.slice(2);const ev=a[a.indexOf('--event')+1];
// 并发用例可控同步闸：SEAL_GATE_DIR 存在时先落 arrived 标记再挂起等 release 标记；非并发用例 env 未设，行为逐字不变
const gateDir=process.env.SEAL_GATE_DIR;
if(gateDir){
  const arrived=path.join(gateDir,'seal.arrived');const release=path.join(gateDir,'seal.release');
  fs.writeFileSync(arrived,String(Date.now()));
  const deadline=Date.now()+2000;
  while(!fs.existsSync(release)){if(Date.now()>deadline)break;try{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);}catch(e){/*busy poll*/}}
}
if(fs.existsSync(${JSON.stringify(failFlag)})){process.stdout.write(JSON.stringify({ok:false,code:'SEAL_NACK'})+'\\n');process.exit(0);}
fs.appendFileSync(${JSON.stringify(sealLog)},ev+'\\n');
const n=fs.readFileSync(${JSON.stringify(sealLog)},'utf8').trim().split('\\n').length;
process.stdout.write(JSON.stringify({ok:true,seq:n})+'\\n');
`);
const sealBin = path.join(tmp, 'seal-stub');
fs.writeFileSync(sealBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sealStubJs)} "$@"\n`, { mode: 0o755 });
fs.chmodSync(sealBin, 0o755);
process.env.SOFAGENT_SEAL_BIN = sealBin; process.env.SOFAGENT_SEAL_CWD = tmp; process.env.SOFAGENT_SEAL_EXPECT_DIR = path.join(tmp, 'expect');

// s1a 只读 stub：tasks(id, owner) —— seal 归属按 s1a tasks.owner 判
const s1aHome = path.join(tmp, 's1a'); fs.mkdirSync(s1aHome, { recursive: true });
{ const s = new DatabaseSync(path.join(s1aHome, 's1a.db')); s.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, owner TEXT NOT NULL); INSERT INTO tasks VALUES ('TKP3-1','u1');"); s.close(); }

// 本地 mock：飞书（FEISHU_BASE）+ 出域 Gate（/egress）；不触真实外网
const msgCalls = []; let feishuSeq = 0;
// 并发用例可控同步点：held 时 POST messages 先 resolve arrived（首调已进入发卡途、幂等占位在飞），再挂起等 release；
// 非并发用例 held=false，行为逐字不变
const holdGate = { held: false, arrivedResolve: null, release: null, releasePromise: null };
const feishuSrv = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }); req.on('end', async () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/open-apis/auth/v3/tenant_access_token/internal')) return send({ code: 0, tenant_access_token: 't-mock-token' });
    if (req.url.startsWith('/open-apis/im/v1/messages')) {
      if (holdGate.held) { holdGate.arrivedResolve?.(); await holdGate.releasePromise; }
      if (fs.existsSync(notifyFailFlag)) return send({ code: 1, msg: 'mock send fail' });
      msgCalls.push(JSON.parse(b)); feishuSeq += 1; return send({ code: 0, data: { message_id: 'om_mock_' + feishuSeq } });
    }
    if (req.url.startsWith('/open-apis/im/v1/chats/')) return send({ code: 0, data: { chat_mode: req.url.endsWith('/oc_okgroup') ? 'group' : 'p2p' } });
    res.writeHead(404); res.end('{}');
  });
});
const gateSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ band: 'local', text: '', trace_id: 't-mock', seal: { recorded: false }, reasons: [] })); }); });
await new Promise((r) => feishuSrv.listen(0, '127.0.0.1', r)); await new Promise((r) => gateSrv.listen(0, '127.0.0.1', r));
Object.assign(process.env, { FEISHU_APP_ID: 'app-test', FEISHU_APP_SECRET: 'sec-test', FEISHU_BASE: `http://127.0.0.1:${feishuSrv.address().port}`, SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${gateSrv.address().port}` });

const { openDb } = await import('../../bridge/src/lib.mjs'); const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs'); const { createConsoleServer } = await import('../src/server.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const dbFile = path.join(tmp, 'console.db'); const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' }); assert.equal(seeded.status, 0, seeded.stderr);
const db = openDb(dbFile); ensureCollabSchema(db);
// seed 已落 domain d1 / org_node o1·u1 / role_grant u1 signer / identity manual u1；这里只补 feishu 映射与本测试专用会话锚
db.exec(`INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('feishu','ou_u1','d1','u1','${T0}',NULL);
  INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, profile, started_at, ended_at) VALUES ('worker-tk-p3','d1','bd1','/work/tk-p3','sofagent','${T0}',NULL);
  INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at) VALUES ('worker-tk-p3','d1','TKP3-1','${T0}');`);
const addPending = (id) => { const n = Number(id.slice(3, 9)); db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before) VALUES (?,?,'d1','sign','task','01JTASK847219','u1',?,?,NULL,NULL,'sha256:z',?)").run(id, n, T0, '待签', 100 + n); };
addPending('ap_000201_p3p3p3p3'); addPending('ap_000202_p3p3p3p3');
const sealTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['seal:write'] }).token;
const notifyTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['handoff:write'] }).token;
const ontology = loadOntology(path.join(tmp, 'export.json')); const srv = createConsoleServer({ db, ontology, s1aHome }); let base = '';
test.before(async () => { await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(async () => { for (const s of [srv, feishuSrv, gateSrv]) { if (s.listening) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); } } try { db.close(); } catch { /* closed */ } fs.rmSync(tmp, { recursive: true, force: true }); });
async function call(method, p, body, token) {
  const headers = { 'content-type': 'application/json' }; if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' }); return { status: r.status, json: await r.json() };
}
const post = (p, body, token) => call('POST', p, body, token);
const sealBody = (over = {}) => ({ subject: 'handoff_submitted', verdict: 'pass', taskId: 'worker-tk-p3', detail: { ticket_id: 'tk-p3', task_id: 'TKP3-1', approvalHash: 'a'.repeat(64) }, ...over });
const sealCount = () => (fs.existsSync(sealLog) ? fs.readFileSync(sealLog, 'utf8').trim().split('\n').filter(Boolean).length : 0);
const idemRows = (scope) => db.prepare('SELECT request_id, fingerprint, result_json FROM edge_idem WHERE scope = ?').all(scope);
const notifyPath = (id) => `/v1/approval/${id}/notify`;

test('seal 同 request_id 幂等：首调 + 4 次重放回首次结果 replayed:true，链记录只增一条', async () => {
  const rid = 'idem-seal-1';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true); assert.equal(typeof first.json.seq, 'number'); assert.ok(!('replayed' in first.json), '首调不带 replayed');
  const seq1 = first.json.seq;
  const afterFirst = sealCount();
  for (let i = 0; i < 4; i += 1) {
    const again = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.ok, true); assert.equal(again.json.seq, seq1); assert.equal(again.json.replayed, true);
  }
  assert.equal(sealCount(), afterFirst, '重放不重复落链');
  const rows = idemRows('seal_event'); assert.equal(rows.length, 1); assert.equal(rows[0].request_id, rid);
  assert.equal(JSON.parse(rows[0].result_json).seq, seq1);
});

test('seal 同 request_id 不同 detail → 409 STATE_CONFLICT retryable:false（指纹不等，不误合并）', async () => {
  const rid = 'idem-seal-conflict';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const clash = await post('/v1/seal/event', sealBody({ request_id: rid, detail: { ticket_id: 'tk-p3', task_id: 'TKP3-1', approvalHash: 'b'.repeat(64) } }), sealTok);
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.equal(clash.json.error.code, 'STATE_CONFLICT'); assert.equal(clash.json.error.retryable, false);
  assert.match(clash.json.error.message, /request_id 复用/);
  // 冲突不入新坑：表内仍只有首调那一行
  const rows = idemRows('seal_event').filter((r) => r.request_id === rid); assert.equal(rows.length, 1);
});

test('seal 失败不占幂等坑：占位失败即删，去失败条件后同 request_id 仍可首调成功', async () => {
  const rid = 'idem-seal-fail';
  fs.writeFileSync(failFlag, '1');
  const failed = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(failed.status, 500, JSON.stringify(failed.json));
  assert.equal(failed.json.error.code, 'INTERNAL');
  assert.equal(idemRows('seal_event').filter((r) => r.request_id === rid).length, 0, '失败占位已删');
  fs.rmSync(failFlag, { force: true });
  const recovered = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
  assert.equal(recovered.json.ok, true);
  assert.equal(idemRows('seal_event').filter((r) => r.request_id === rid).length, 1, '去失败条件后首调落坑');
});

test('notify 同 request_id 幂等：首调 + 4 次重放回首次结果 replayed:true，只发一张卡', async () => {
  const rid = 'idem-notify-1';
  const ap = 'ap_000201_p3p3p3p3';
  const before = msgCalls.length;
  const first = await post(notifyPath(ap), { request_id: rid }, notifyTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true); assert.match(first.json.message_id, /^om_mock_/); assert.ok(!('replayed' in first.json), '首调不带 replayed');
  const msg1 = first.json.message_id;
  assert.equal(msgCalls.length, before + 1, '首调发一张卡');
  for (let i = 0; i < 4; i += 1) {
    const again = await post(notifyPath(ap), { request_id: rid }, notifyTok);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.ok, true); assert.equal(again.json.message_id, msg1); assert.equal(again.json.replayed, true);
  }
  assert.equal(msgCalls.length, before + 1, '重放不二次发卡');
  const rows = idemRows('approval_notify'); assert.equal(rows.length, 1); assert.equal(rows[0].request_id, rid);
  assert.equal(JSON.parse(rows[0].result_json).message_id, msg1);
});

test('notify 同 request_id 不同接收人 → 409 STATE_CONFLICT retryable:false（指纹不等）', async () => {
  const rid = 'idem-notify-conflict';
  const ap = 'ap_000202_p3p3p3p3';
  const first = await post(notifyPath(ap), { request_id: rid }, notifyTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const clash = await post(notifyPath(ap), { request_id: rid, chat_id: 'oc_okgroup' }, notifyTok);
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.equal(clash.json.error.code, 'STATE_CONFLICT'); assert.equal(clash.json.error.retryable, false);
  assert.match(clash.json.error.message, /request_id 复用/);
  assert.equal(idemRows('approval_notify').filter((r) => r.request_id === rid).length, 1);
});

test('seal 并发 2 次同 request_id：一路 200 首调 + 另一路 409 STATE_CONFLICT retryable:true；第三路重放 200 replayed:true', async () => {
  const rid = 'idem-seal-conc';
  const before = sealCount();
  // 可控同步闸：seal 桩在执行副作用前先报 arrived 再挂起，确保第二路在首调占位仍在飞（result_json 未回写）时进入，
  // 消除调度偶然性：按源码语义，先到者占 first 位并执行 seal，后到者撞在飞占位 → 409 inflight
  const gateDir = path.join(tmp, 'seal-gate');
  fs.mkdirSync(gateDir, { recursive: true });
  const arrived = path.join(gateDir, 'seal.arrived');
  const release = path.join(gateDir, 'seal.release');
  const waitArrived = async () => {
    const deadline = Date.now() + 2000;
    while (!fs.existsSync(arrived)) {
      if (Date.now() > deadline) throw new Error('seal 桩未在时限内到达闸点');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  process.env.SEAL_GATE_DIR = gateDir;
  try {
    const a = post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
    await waitArrived(); // A 已落 first 占位、进入 seal 桩挂起；尚未回写 result_json
    const b = post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
    const bRes = await b;
    assert.equal(bRes.status, 409, JSON.stringify(bRes.json));
    assert.equal(bRes.json.error.code, 'STATE_CONFLICT');
    assert.equal(bRes.json.error.retryable, true);
    assert.match(bRes.json.error.message, /进行中/);
    fs.writeFileSync(release, String(Date.now()));
    const aRes = await a;
    assert.equal(aRes.status, 200, JSON.stringify(aRes.json));
    assert.equal(aRes.json.ok, true);
    assert.equal(typeof aRes.json.seq, 'number');
    assert.ok(!('replayed' in aRes.json), '首调不带 replayed');
    // A 完成后第三路：占位已带 result_json → 重放 200 replayed:true，回同一 seq
    const cRes = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
    assert.equal(cRes.status, 200, JSON.stringify(cRes.json));
    assert.equal(cRes.json.ok, true);
    assert.equal(cRes.json.seq, aRes.json.seq);
    assert.equal(cRes.json.replayed, true);
    assert.equal(sealCount(), before + 1, '并发 + 重放只落一条链');
    const rows = idemRows('seal_event').filter((r) => r.request_id === rid);
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].result_json).seq, aRes.json.seq);
  } finally {
    delete process.env.SEAL_GATE_DIR;
    fs.rmSync(arrived, { force: true });
    fs.rmSync(release, { force: true });
  }
});

test('notify 并发 2 次同 request_id：一路 200 首调 + 另一路 409 STATE_CONFLICT retryable:true；第三路重放 200 replayed:true', async () => {
  const rid = 'idem-notify-conc';
  addPending('ap_000205_p3p3p3p3');
  const before = msgCalls.length;
  // 可控同步点：mock 发卡端点先报「首调已进入发卡途」再挂起，确保第二路在首调占位仍在飞（result_json 未回写）时进入，
  // 消除调度偶然性：按源码语义，先到者占 first 位并执行发卡，后到者撞在飞占位 → 409 inflight
  holdGate.held = true;
  holdGate.releasePromise = new Promise((resolve) => { holdGate.release = resolve; });
  const arrived = new Promise((resolve) => { holdGate.arrivedResolve = resolve; });
  try {
    const a = post(notifyPath('ap_000205_p3p3p3p3'), { request_id: rid }, notifyTok);
    await arrived; // A 已落 first 占位、占冷却、进入 sendCard；尚未回写 result_json
    const b = post(notifyPath('ap_000205_p3p3p3p3'), { request_id: rid }, notifyTok);
    const bRes = await b;
    assert.equal(bRes.status, 409, JSON.stringify(bRes.json));
    assert.equal(bRes.json.error.code, 'STATE_CONFLICT');
    assert.equal(bRes.json.error.retryable, true);
    assert.match(bRes.json.error.message, /进行中/);
    holdGate.release();
    const aRes = await a;
    assert.equal(aRes.status, 200, JSON.stringify(aRes.json));
    assert.equal(aRes.json.ok, true);
    assert.match(aRes.json.message_id, /^om_mock_/);
    assert.ok(!('replayed' in aRes.json), '首调不带 replayed');
    // A 完成后第三路：占位已带 result_json → 重放 200 replayed:true，回同一 message_id
    const cRes = await post(notifyPath('ap_000205_p3p3p3p3'), { request_id: rid }, notifyTok);
    assert.equal(cRes.status, 200, JSON.stringify(cRes.json));
    assert.equal(cRes.json.ok, true);
    assert.equal(cRes.json.message_id, aRes.json.message_id);
    assert.equal(cRes.json.replayed, true);
    assert.equal(msgCalls.length, before + 1, '并发 + 重放只发一张卡');
    assert.equal(idemRows('approval_notify').filter((r) => r.request_id === rid).length, 1);
  } finally {
    holdGate.release?.();
    holdGate.held = false; holdGate.arrivedResolve = null; holdGate.release = null; holdGate.releasePromise = null;
  }
});

test('重启后仍幂等：重新 openDb + 重建 server，重放回原 seq / message_id，不再落链发卡', async () => {
  const sealRid = 'idem-seal-restart';
  const nRid = 'idem-notify-restart';
  addPending('ap_000206_p3p3p3p3');
  const s = await post('/v1/seal/event', sealBody({ request_id: sealRid }), sealTok);
  assert.equal(s.status, 200, JSON.stringify(s.json));
  const seqA = s.json.seq; const sealBefore = sealCount();
  const n = await post(notifyPath('ap_000206_p3p3p3p3'), { request_id: nRid }, notifyTok);
  assert.equal(n.status, 200, JSON.stringify(n.json));
  const msgA = n.json.message_id; const msgBefore = msgCalls.length;

  // 重新 openDb + 重建 server（模拟进程重启；edge_idem 行持久在库文件，不在进程内 Map）
  const db2 = openDb(dbFile); const srv2 = createConsoleServer({ db: db2, ontology, s1aHome });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r)); const at = `http://127.0.0.1:${srv2.address().port}`;
  try {
    const rSeal = await fetch(at + '/v1/seal/event', {
      method: 'POST', headers: { authorization: `Bearer ${sealTok}`, 'content-type': 'application/json' },
      body: JSON.stringify(sealBody({ request_id: sealRid })),
    }).then((x) => x.json());
    assert.equal(rSeal.seq, seqA); assert.equal(rSeal.replayed, true);
    const rN = await fetch(at + notifyPath('ap_000206_p3p3p3p3'), {
      method: 'POST', headers: { authorization: `Bearer ${notifyTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: nRid }),
    }).then((x) => x.json());
    assert.equal(rN.message_id, msgA); assert.equal(rN.replayed, true);
  } finally { await new Promise((r) => srv2.close(r)); srv2.closeAllConnections?.(); db2.close(); }
  assert.equal(sealCount(), sealBefore, '重启重放不二次落链');
  assert.equal(msgCalls.length, msgBefore, '重启重放不二次发卡');
});

test('无 request_id：不查不写 edge_idem，行为照旧（落链/发卡独立于幂等表）', async () => {
  const sealRowsBefore = idemRows('seal_event').length; const notifyRowsBefore = idemRows('approval_notify').length;
  const plainSeal = await post('/v1/seal/event', sealBody(), sealTok);
  assert.equal(plainSeal.status, 200, JSON.stringify(plainSeal.json));
  assert.equal(idemRows('seal_event').length, sealRowsBefore, '无 request_id 不写 seal 幂等行');
  // 另起一张未通知的审批单走无 request_id notify（避开首调审批的 60s 冷却 Map）
  addPending('ap_000203_p3p3p3p3');
  const plainNotify = await post(notifyPath('ap_000203_p3p3p3p3'), {}, notifyTok);
  assert.equal(plainNotify.status, 200, JSON.stringify(plainNotify.json));
  assert.equal(idemRows('approval_notify').length, notifyRowsBefore, '无 request_id 不写 notify 幂等行');
});

test('FIX-4: 过期在飞占位（≥120s 无 result_json）被回收，同 request_id 首调执行一次落链，重放回首次结果', async () => {
  const rid = 'idem-seal-expired';
  const body = sealBody({ request_id: rid });
  const detail = body.detail;
  const canon = (o) => Object.keys(o).sort().reduce((a, k) => { a[k] = o[k]; return a; }, {});
  const fp = crypto.createHash('sha256').update(`${body.subject}|${body.verdict}|${body.taskId}|${JSON.stringify(canon(detail))}`).digest('hex');
  db.prepare('INSERT INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run('seal_event', rid, fp, new Date(Date.now() - 121_000).toISOString());
  const before = sealCount();
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true);
  assert.equal(sealCount(), before + 1, '过期占位回收后首调执行一次落链');
  const rows = idemRows('seal_event').filter((r) => r.request_id === rid);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].result_json, '回收后首调已回写 result_json');
  const again = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(again.json.replayed, true);
  assert.equal(sealCount(), before + 1);
});

test('FIX-4: notify 发卡失败删除幂等坑（不 409 占坑），清除失败条件后同 request_id 重试成功', async () => {
  const id = 'ap_fix4_000301';
  db.prepare("INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before) VALUES (?,?,'d1','sign','task','01JTASK847219','u1',?,?,NULL,NULL,'sha256:z',?)")
    .run(id, 301, T0, '待签', 901);
  const rid = 'idem-notify-fail-release';
  const before = msgCalls.length;
  fs.writeFileSync(notifyFailFlag, '1');
  try {
    const first = await post(notifyPath(id), { request_id: rid }, notifyTok);
    assert.notEqual(first.status, 409, JSON.stringify(first.json));
    assert.equal(first.status, 500, JSON.stringify(first.json));
    assert.equal(msgCalls.length, before, '失败分支消息未落发成功');
    assert.equal(idemRows('approval_notify').filter((r) => r.request_id === rid).length, 0, '失败后幂等坑已释放，不得残留占位');
  } finally {
    fs.rmSync(notifyFailFlag, { force: true });
  }
  const second = await post(notifyPath(id), { request_id: rid }, notifyTok);
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(msgCalls.length, before + 1);
  assert.equal(idemRows('approval_notify').filter((r) => r.request_id === rid).length, 1);
});

test('观察1: detail 键序不同、语义相同 → 指纹一致，重放 200 replayed，不误判冲突', async () => {
  const rid = 'idem-seal-keyorder';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.ok, true);
  // 键序整体重排（含嵌套对象层），值不变
  const detailB = { task_id: 'TKP3-1', approvalHash: 'a'.repeat(64), ticket_id: 'tk-p3' };
  const again = await post('/v1/seal/event', sealBody({ request_id: rid, detail: detailB }), sealTok);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.ok, true);
  assert.equal(again.json.seq, first.json.seq);
  assert.equal(again.json.replayed, true);
  assert.equal(idemRows('seal_event').filter((r) => r.request_id === rid).length, 1);
});

test('观察1: detail 值不同 → 指纹不等，仍 409 STATE_CONFLICT retryable:false', async () => {
  const rid = 'idem-seal-valdiff';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const clash = await post('/v1/seal/event', sealBody({ request_id: rid, detail: { ticket_id: 'tk-p3', task_id: 'TKP3-1', approvalHash: 'c'.repeat(64) } }), sealTok);
  assert.equal(clash.status, 409, JSON.stringify(clash.json));
  assert.equal(clash.json.error.code, 'STATE_CONFLICT');
  assert.equal(clash.json.error.retryable, false);
  assert.equal(idemRows('seal_event').filter((r) => r.request_id === rid).length, 1);
});

test('观察3: 未来时刻占位（created_at 超前 600s）被回收，同 request_id 首调执行一次落链，不 409 占坑', async () => {
  const rid = 'idem-seal-future';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  // 回拨成在飞占位：复制已落坑的指纹，created_at 拨到 600s 后（坏时间戳/时钟回拨）
  const row = idemRows('seal_event').find((r) => r.request_id === rid);
  db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run('seal_event', rid);
  db.prepare('INSERT INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run('seal_event', rid, row.fingerprint, new Date(Date.now() + 600_000).toISOString());
  const before = sealCount();
  const again = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.ok, true);
  assert.equal(sealCount(), before + 1, '未来占位回收后首调执行一次落链');
  const rows = idemRows('seal_event').filter((r) => r.request_id === rid);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].result_json, '回收后首调已回写 result_json');
});

test('观察3: 未来时刻在容忍偏移内（+30s）仍按在飞占位 → 409 retryable:true（不误回收）', async () => {
  const rid = 'idem-seal-future-tol';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const row = idemRows('seal_event').find((r) => r.request_id === rid);
  db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run('seal_event', rid);
  db.prepare('INSERT INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run('seal_event', rid, row.fingerprint, new Date(Date.now() + 30_000).toISOString());
  const before = sealCount();
  const again = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(again.status, 409, JSON.stringify(again.json));
  assert.equal(again.json.error.code, 'STATE_CONFLICT');
  assert.equal(again.json.error.retryable, true);
  assert.equal(sealCount(), before, '在飞占位不二次落链');
});

test('观察3: 容忍边界恰好 +60s（age = -60_000）仍按在飞占位 → 409 retryable:true（严格小于才回收）', async () => {
  const rid = 'idem-seal-future-edge';
  const first = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const row = idemRows('seal_event').find((r) => r.request_id === rid);
  db.prepare('DELETE FROM edge_idem WHERE scope = ? AND request_id = ?').run('seal_event', rid);
  db.prepare('INSERT INTO edge_idem (scope, request_id, fingerprint, result_json, created_at) VALUES (?,?,?,NULL,?)')
    .run('seal_event', rid, row.fingerprint, new Date(Date.now() + 60_000).toISOString());
  const before = sealCount();
  const again = await post('/v1/seal/event', sealBody({ request_id: rid }), sealTok);
  assert.equal(again.status, 409, JSON.stringify(again.json));
  assert.equal(again.json.error.code, 'STATE_CONFLICT');
  assert.equal(again.json.error.retryable, true);
  assert.equal(sealCount(), before, '边界在飞占位不二次落链');
  assert.equal(idemRows('seal_event').filter((r) => r.request_id === rid).length, 1);
});
