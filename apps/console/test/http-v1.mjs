// apps/console/test/http-v1.mjs · /v1 协议面：鉴权 · 跨域 · 503→200 · 读写同答案 · 禁自签自 · 退回
// 跑法：本脚本自设 SOFAGENT_TOKEN_SECRET（仅测试用）· node apps/console/test/http-v1.mjs
// 退出码：0 全过 · 1 有红
//
// 覆盖（编号对应 M1 协议面判据 4–13，与 ontology/ERROR-CODES.md 错误码表同口径）：
//   4  无 token 401 · 伪造 401 · 跨域 403 · 过期 401（同域仍 200，证明不按域硬编码）
//   5  无 ontology → sign 503；装上后同一请求 200，且不改代码（两次同一个 body）
//   6  get_object 的 available_actions 与同一 token 实调 sign 结果一致
//   7  同一错误情形两个入口同码，且码在 ontology/ERROR-CODES.md 错误码表里可查；两处表格键集合互含、status/retryable 同值
//   9  A 交给自己 → A 签 403；A 交给 B → B 签 200；required_role 只出现 viewer/signer/admin
//   10 object_type=legacy 的对象能读（200，available_actions 不空）
//   12 gate 切到 http 且不可达 → fail-closed（allow=false + GATE_UNAVAILABLE）
//   13 端口 schema 三端口仍在（另含 M3 七件工具），且 ledger 的入参字段 = handoff_record 实际列
//   C1 /v1/reject 全链：200 → outcome=reject · holder 回上一环 · handoff +1 · 二次 reject 400
//   C2 本人名下 bot 交的单，本人签 → 403 SELF_APPROVAL（归属按 bot_binding.owner_org_id 判）
//   C3 实现名拼错：gate 拒办（fail-closed）、ledger 直接抛（不静默落回默认）
//   C5 用真密钥签的超长 TTL / 未来 iat → 401 TOKEN_INVALID
//   F1 viewer 发起交接 403；退回别人手上的件 403，且与 /v1/reject 同码
//   F4 同 task 多对象：签 A 只锚到产生该待签的那一跳，不签 B
//   F-A 退回同样按「产生该待签的那一跳」锚定；退一张只标一张（另一张仍可签）；悬空件不给 approve
//   F-B bot 不得替别人改件（件在其主人或自己手上才放行）
//   N-A 错误消息不带 holder / state 具体值 · N-B 无主 bot 按「本人」处理（fail-closed）
//   K-1 持有者闸对人与 bot 同一把（org 持有只许本人；bot 持有只许该 bot 或其主人；无主件只许分派类动作）
//   K-1b 无主件认领判据不依赖动作数组顺序（换序正本回归：submit 仍拒 · reroute 仍可接）
//   K-2 签核授权要现今仍在（撤权/降级后旧待签不可签）
//   K-3 org_node 退役后旧 token 即失效
//   K-4 身份声明冲突守卫（ctx.actor 与 ctx.bot_id / ctx.org_id 并给且矛盾 → 拒）
//   GATE 门控 veto → HTTP 403 GATE_DENY（此前只有 lib 级断言）
//   UI ① Console 页面（public/index.html）里出现的每条 URL 都真打一遍：非 404 + 响应含预期键
//   UI ② Console 拒绝闭环（sendReject → POST /v1/reject · 零未定义 reload() · 回执保留）+ 契约真打落账
//   P0-3 handoff / adopt / reject 入参形态闸（task_id · summary · dsh_session_id · candidate_id 畸形 → 400，不 500 不落账）

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { startFakeGate } from '../../channel-feishu/test/fake-gate.mjs';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { openDb, handoff } from '../../bridge/src/lib.mjs';
import { buildOntology, loadOntology } from '../../bridge/src/ontology.mjs';
import { issueBotToken, issueToken, TOKEN_TTL_SECONDS } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { precheck, lineSha12 } from '../../bridge/src/memory.mjs';
import { formatPreviewReadoutLine } from '../../bridge/src/preview-readout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');
const ERR_DOC = path.join(REPO, 'ontology', 'ERROR-CODES.md');
const ERR_SRC = path.join(REPO, 'apps', 'console', 'src', 'server.mjs');
const SECRET = 'm1-http-test-secret-not-for-production';

process.env.SOFAGENT_TOKEN_SECRET = SECRET;
// 测试态：resolveBase 生产态只收 https://，本件发卡用例打 http 本机 mock，单跑也须钉 NODE_ENV=test
//（与 channel-feishu 三件同口径；串跑器 test.mjs 也钉同值，这里兜的是单跑）。
process.env.NODE_ENV ??= 'test';

let pass = 0;
let fail = 0;
const codes = []; // 记录回执里出现过的码，判据 7 用它们去文档里查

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-http-'));
const dbFile = path.join(tmp, 'm1.db');
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
const OTHER = 'dom.other';
const db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO domain VALUES ('${OTHER}','他域','o9','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','甲',  'o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','${DOM}','user','乙',  'o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u3','${DOM}','user','丙',  'o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('o9','${OTHER}','dept','他域部',NULL,'manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u2','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u3','${DOM}','viewer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u2','${DOM}','u2','${T}',NULL);
  INSERT INTO identity VALUES ('manual','u3','${DOM}','u3','${T}',NULL);
  INSERT INTO identity VALUES ('feishu','ou_u1_card','${DOM}','u1','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.intake','o1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd2','${DOM}','b.triage','o1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd3','${DOM}','b.own','u1','active',NULL,'${T}');
  INSERT INTO session_link VALUES ('s1','${DOM}','bd1','/work/tech','sofagent','${T}',NULL,NULL);
  INSERT INTO task_link VALUES ('s1','${DOM}','t-chain','${T}');
`);
const mkObject = (ref, domainId, type, state, version, hk = null, hr = null) =>
  db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('${ref}','${domainId}','${type}','${state}',${version},${hk ? `'${hk}'` : 'NULL'},${hr ? `'${hr}'` : 'NULL'},'${T}')`);
// 持有者与动手人一一对应：K-1 起 org 持有只许本人动，bot 持有只许该 bot 或它主人动
for (const [ref, dom, ver, hk, hr] of [
  ['tech-self', DOM, 0, 'org', 'u1'],
  ['tech-cross', DOM, 0, 'org', 'u1'],
  ['tech-null', DOM, 0, 'org', 'u1'],
  ['hold-x', DOM, 0, 'org', 'u1'],
  ['multi-a', DOM, 0, 'org', 'u2'],
  ['multi-b', DOM, 5, 'org', 'u2'],
  ['two-a', DOM, 0, 'org', 'u2'],
  ['two-b', DOM, 5, 'org', 'u2'],
  ['viewer-obj', DOM, 0, 'org', 'u1'],
  ['revoke-obj', DOM, 0, 'org', 'u2'],
  ['held-by-bot', DOM, 0, 'bot', 'b.ofU1'],
  ['other-x', OTHER, 0, 'bot', 'b.triage'],
  ['fresh', DOM, 0, null, null],
  ['deny-obj', DOM, 0, 'org', 'u1'],
  ['rc-obj', DOM, 0, 'org', 'u1'],
]) {
  mkObject(ref, dom, 'tech-dev', 'assigned', ver, hk, hr);
}
mkObject('old-1', DOM, 'legacy', 'assigned', 0, 'bot', 'b.triage');
// C1 跨域红样（OTHER 域两件）：孤儿会话 s-other-orphan + 卡住对象 other-run（与 other-x 并列）。
//   三视图若回退全库扫，u1（只有 DOM 授权）就能在响应里看到这两条——C1-① 靠回查 domain_id 点名跨域。
//   不另造 OTHER 域 undispatched 行：测试体前面的 doctor/重发用例会把库里 dispatched_at IS NULL 的行全标掉，造了也留不到 C1。
mkObject('other-run', OTHER, 'tech-dev', 'assigned', 1, 'bot', 'b.triage');
db.exec(`
  INSERT INTO session_link VALUES ('s-other-orphan','${OTHER}',NULL,'/work/other/orphan','sofagent','${T}',NULL,NULL);
`);
// bot-obj 由 u1 名下 bot（b.own，owner=u1）持有：它交单给主人 u1 后，u1 读/签按「本人交的单」口径验自签自
mkObject('bot-obj', DOM, 'tech-dev', 'assigned', 0, 'bot', 'b.own');
mkObject('bk-anchor', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
mkObject('bk-dup-a', DOM, 'tech-dev', 'assigned', 1, 'org', 'u1');
mkObject('bk-dup-b', DOM, 'tech-dev', 'assigned', 1, 'org', 'u1');
mkObject('bk-noanchor', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');

// 第二批夹具：悬空件 / 无主 bot / 无退回动作的状态 / K-1 与 K-2 的两个对象
db.exec(`
  INSERT INTO bot_binding VALUES ('bd4','${DOM}','b.u2','u2','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd5','${DOM}','b.null',NULL,'draft',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd6','${DOM}','b.ofU1','u1','active',NULL,'${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('dangling','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('held-u1','${DOM}','tech-dev','assigned',0,'org','u1','${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('orphan-bot','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('closed-hold','${DOM}','tech-dev','closed',3,'org','u1','${T}');
  INSERT INTO handoff_record VALUES ('rc_dangle_1', 91, '${DOM}','t-dangle','dangling',
    'bot','b.triage','org','u1','pass',NULL,'x','sha:dangle',0,1,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO handoff_record VALUES ('rc_orphan_1', 92, '${DOM}','t-orphan','orphan-bot',
    'bot','b.null','org','u1','pass',NULL,'x','sha:orphan',0,1,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_orphan_1', 92, '${DOM}','sign','task','t-orphan','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  INSERT INTO handoff_record VALUES ('rc_closed_1', 93, '${DOM}','t-closed','closed-hold',
    'bot','b.triage','org','u1','pass',NULL,'x','sha:closed',2,3,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_closed_1', 93, '${DOM}','sign','task','t-closed','u1','${T}','x',NULL,NULL,NULL,'sha:ev',3,NULL);
`);

const tok = (uid) => issueToken(db, { im_source: 'manual', im_userid: uid });
const token1 = tok('u1');
const token2 = tok('u2');
const token3 = tok('u3');
for (const [n, t] of [['u1', token1], ['u2', token2], ['u3', token3]]) {
  assert.equal(t.ok, true, `签 ${n} 的 token 失败：${JSON.stringify(t)}`);
}

/** 用真密钥签的自定义票：只改期限或 iat，专测「签得出来但不该被认」的那几类 */
function forge(claims, { breakSig = false } = {}) {
  const body = `t1.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
  const sig = crypto.createHmac('sha256', SECRET).update(body, 'utf8').digest();
  const raw = breakSig ? crypto.createHmac('sha256', 'wrong-key').update(body, 'utf8').digest() : sig;
  return `${body}.${raw.toString('base64url')}`;
}
const nowSec = Math.floor(Date.now() / 1000);
const claimsBase = { org_id: 'u1', im_source: 'manual', im_userid: 'u1' };
const expired = forge({ ...claimsBase, iat: nowSec - 7200, exp: nowSec - 3600 });
const forged = forge({ ...claimsBase, iat: nowSec, exp: nowSec + 600 }, { breakSig: true });
const longTtl = forge({ ...claimsBase, iat: nowSec, exp: nowSec + 86400 });
const futureIat = forge({ ...claimsBase, iat: nowSec + 3600, exp: nowSec + 7200 });

const ontology = loadOntology(ONTOLOGY);
const servers = [];

function serve(onto) {
  return new Promise((resolve) => {
    const sdb = openDb(dbFile);
    const server = createConsoleServer({ db: sdb, ontology: onto });
    server.listen(0, '127.0.0.1', () => {
      servers.push({ server, db: sdb });
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

async function call(baseUrl, method, p, { token, body, headers, raw } = {}) {
  const h = { ...(headers ?? {}) };
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) {
    // raw：原样发送（坏 JSON / 超限体），不经 JSON.stringify——否则 `{bad` 会被序列化成合法字串
    h['content-type'] = 'application/json';
    payload = raw;
  } else if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + p, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 响应留给断言去红 */
  }
  if (json?.error?.code) codes.push(json.error.code);
  return { status: res.status, body: json };
}

const baseUrl = await serve(ontology);
const nullUrl = await serve(null);

const expect = (r, status, code) => {
  assert.equal(r.status, status, `期望 HTTP ${status}，实得 ${r.status}（${JSON.stringify(r.body)}）`);
  if (code) assert.equal(r.body?.error?.code, code, `期望码 ${code}，实得 ${r.body?.error?.code}`);
};
const submitBody = (ref, task, to) => ({
  object_ref: ref,
  action_id: 'submit',
  to,
  verdict: 'pass',
  expected_version: 0,
  summary: `${task} 提交签字`,
  task_id: task,
});
const pendingOf = (taskId) =>
  db.prepare("SELECT approval_id FROM approval WHERE target_id = ? AND outcome IS NULL ORDER BY seq DESC LIMIT 1").get(taskId);
const pendingOfVersion = (taskId, v) =>
  db
    .prepare("SELECT approval_id FROM approval WHERE target_id = ? AND version_before = ? AND outcome IS NULL ORDER BY seq DESC LIMIT 1")
    .get(taskId, v);
// node:sqlite 回的行是 null 原型对象，展开成普通对象才能与字面量 deepEqual
const qState = (ref) => ({ ...db.prepare('SELECT state, version FROM object_state WHERE object_ref = ?').get(ref) });

try {
  // ── 判据 4：鉴权与跨域 ───────────────────────────────────────────
  console.log(`\n判据 4 · 鉴权与跨域（TTL ${TOKEN_TTL_SECONDS} 秒）`);
  const r401 = await call(baseUrl, 'GET', '/v1/object/tech-self');
  const rX = await call(baseUrl, 'GET', '/v1/object/tech-self', { headers: { 'x-org-id': 'u1' } });
  const rForge = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: forged });
  const rExp = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: expired });
  const rLong = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: longTtl });
  const rFuture = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: futureIat });
  const rCross = await call(baseUrl, 'GET', '/v1/object/other-x', { token: token1.token });
  const rCrossMiss = await call(baseUrl, 'GET', '/v1/object/no-such-ref-x', { token: token1.token });
  const rOwn = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: token1.token });
  await check('无 token → 401 UNAUTHENTICATED', () => expect(r401, 401, 'UNAUTHENTICATED'));
  await check('只给 X-Org-Id（旧头）→ 401（不再被承认）', () => expect(rX, 401, 'UNAUTHENTICATED'));
  await check('伪造签名 → 401 TOKEN_INVALID', () => expect(rForge, 401, 'TOKEN_INVALID'));
  await check('过期 token → 401 TOKEN_EXPIRED', () => expect(rExp, 401, 'TOKEN_EXPIRED'));
  await check('C5 真密钥签的 24h 长票 → 401 TOKEN_INVALID（TTL 写死）', () => expect(rLong, 401, 'TOKEN_INVALID'));
  await check('C5 iat 在未来 1h → 401 TOKEN_INVALID', () => expect(rFuture, 401, 'TOKEN_INVALID'));
  await check('跨域读：存在 ref 与不存在 ref 同码 404 ANCHOR_NOT_FOUND（不泄露存在性）', () => {
    expect(rCross, 404, 'ANCHOR_NOT_FOUND');
    expect(rCrossMiss, 404, 'ANCHOR_NOT_FOUND');
  });
  await check('同 domain 读 → 200（证明不按域硬编码）', () => expect(rOwn, 200));

  // ── 判据 9 / C2：禁自签自（人 + 本人名下 bot）────────────────────
  console.log('\n判据 9 / C2 · 禁自签自');
  const sSelf = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: submitBody('tech-self', 't-self', 'u1') });
  const sCross = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: submitBody('tech-cross', 't-cross', 'u2') });
  const sNull = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: submitBody('tech-null', 't-null', 'u2') });
  await check('A 把单交给自己 → 交接本身 200（交得动）', () => expect(sSelf, 200));
  await check('A 交给 B → 200', () => expect(sCross, 200));
  await check('第三单交给 B（判据 5 用）→ 200', () => expect(sNull, 200));

  const rSelfSign = await call(baseUrl, 'POST', '/v1/sign', { token: token1.token, body: { approval_id: pendingOf('t-self').approval_id, version: 1 } });
  await check('A 签自己的单 → 403 SELF_APPROVAL', () => expect(rSelfSign, 403, 'SELF_APPROVAL'));
  const readSelf = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: token1.token });
  await check('自交的单：读接口不给 approve（读说不可签）', () => {
    assert.equal(readSelf.status, 200);
    assert.equal(readSelf.body.available_actions.some((a) => a.action_id === 'approve'), false);
  });

  // C2：本人名下 bot 交的单 = 本人交的单（bot 在进程内发起，HTTP 只给 org）
  //   件须先在 b.own 手上（bot 持有）——org 持有的件只许持有者本人动，bot 不能替主人交（持有者闸）。
  const rBotHandoff = await handoff(
    db,
    ontology,
    { bot_id: 'b.own', domain_id: DOM, task_id: 't-bot' },
    { object_ref: 'bot-obj', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: '自有 bot 提交' }
  );
  assert.equal(rBotHandoff.ok, true, `bot 交接失败：${JSON.stringify(rBotHandoff)}`);
  const rBotSign = await call(baseUrl, 'POST', '/v1/sign', {
    token: token1.token,
    body: { approval_id: pendingOf('t-bot').approval_id, version: 1 },
  });
  await check('C2 u1 名下 bot 交的单，u1 签 → 403 SELF_APPROVAL', () => expect(rBotSign, 403, 'SELF_APPROVAL'));
  const readBot = await call(baseUrl, 'GET', '/v1/object/bot-obj', { token: token1.token });
  await check('C2 读接口同口径：不给 approve', () => {
    assert.equal(readBot.status, 200);
    assert.equal(readBot.body.available_actions.some((a) => a.action_id === 'approve'), false);
  });

  const readCross = await call(baseUrl, 'GET', '/v1/object/tech-cross', { token: token2.token });
  await check('B 读 A 交来的单：含 approve，required_role 只含 {domain_id, role}', () => {
    assert.equal(readCross.status, 200);
    const approve = readCross.body.available_actions.find((a) => a.action_id === 'approve');
    assert.ok(approve, `实得 ${JSON.stringify(readCross.body.available_actions)}`);
    assert.equal(approve.required_role.domain_id, DOM);
    assert.ok(['viewer', 'signer', 'admin'].includes(approve.required_role.role));
    assert.ok(approve.approval_id, '可签动作必须带 approval_id');
  });
  const rCrossSign = await call(baseUrl, 'POST', '/v1/sign', {
    token: token2.token,
    body: { approval_id: readCross.body.available_actions.find((a) => a.action_id === 'approve').approval_id, version: 1 },
  });
  await check('B 签 A 的单 → 200（判据 6 的「读说可签 → 实调 200」）', () => {
    expect(rCrossSign, 200);
    assert.equal(rCrossSign.body.state, 'closed');
  });

  // ── F1：viewer 不能交接 · 退回别人手上的件 403 ──────────────────
  console.log('\nF1 · 授权与持有者');
  const rViewer = await call(baseUrl, 'POST', '/v1/handoff', { token: token3.token, body: submitBody('viewer-obj', 't-viewer', 'u1') });
  await check('viewer 发起交接 → 403 PERMISSION_DENIED', () => expect(rViewer, 403, 'PERMISSION_DENIED'));

  const sHold = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: submitBody('hold-x', 't-hold', 'u2') });
  await check('u1 把 hold-x 交给 u2 → 200（件到 u2 手上）', () => expect(sHold, 200));
  const rNotHolderHandoff = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { object_ref: 'hold-x', action_id: 'reject', to: 'prev', verdict: 'reject', expected_version: 1, reason_code: 'MISSING_DOC', summary: 'x', task_id: 't-hold' },
  });
  const rNotHolderReject = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: pendingOf('t-hold').approval_id, version: 1, reason_code: 'MISSING_DOC' },
  });
  await check('退回不在自己手上的件：两个入口同码 403 PERMISSION_DENIED', () => {
    expect(rNotHolderHandoff, 403, 'PERMISSION_DENIED');
    expect(rNotHolderReject, 403, 'PERMISSION_DENIED');
  });
  await check('N-A 两处消息都不带持有者 / 身份具体值', () => {
    // handoff 侧由持有者闸拦（统一话术）；/v1/reject 侧先撞「不在你的待签队列」，同样不带值
    assert.equal(rNotHolderHandoff.body.error.message, '件不在你手上');
    const msg = rNotHolderReject.body.error.message;
    assert.equal(/u1|u2|org:|bot:/.test(msg), false, `实际：${msg}`);
  });

  // ── 判据 5：无 ontology 503 → 装上 200，同一个 body ─────────────
  console.log('\n判据 5 · 503 → 200');
  const signBody = { approval_id: pendingOf('t-null').approval_id, version: 1 };
  const r503 = await call(nullUrl, 'POST', '/v1/sign', { token: token2.token, body: signBody });
  await check('未装 ontology 的实例 → 503 ONTOLOGY_NOT_SET', () => expect(r503, 503, 'ONTOLOGY_NOT_SET'));
  const readNull = await call(baseUrl, 'GET', '/v1/object/tech-null', { token: token2.token });
  await check('判据 6：读 tech-null 得 approve（可签）', () => {
    assert.ok(readNull.body.available_actions.some((a) => a.action_id === 'approve'));
  });
  const r200 = await call(baseUrl, 'POST', '/v1/sign', { token: token2.token, body: signBody });
  await check('装 ontology 的实例 → 同一请求 200（未改代码，只换启动参数）', () => expect(r200, 200));

  // ── 判据 10：legacy 对象能读、不空不崩 ──────────────────────────
  console.log('\n判据 10 · legacy 对象');
  const readLegacy = await call(baseUrl, 'GET', '/v1/object/old-1', { token: token1.token });
  await check('object_type=legacy → 200 且 available_actions 为数组（结构合法；持有者正样本由 ACC-C-01 锁）', () => {
    expect(readLegacy, 200);
    assert.equal(readLegacy.body.object_type, 'legacy');
    assert.ok(Array.isArray(readLegacy.body.available_actions), `实得 ${JSON.stringify(readLegacy.body.available_actions)}`);
  });

  // ── F4：同 task 多对象，签 A 不签 B ─────────────────────────────
  console.log('\nF4 · 同 task 多对象');
  const sA = await call(baseUrl, 'POST', '/v1/handoff', { token: token2.token, body: submitBody('multi-a', 't-multi', 'u1') });
  const sB = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token2.token,
    body: { object_ref: 'multi-b', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'multi-b 提交', task_id: 't-multi' },
  });
  await check('同一 task 下两个对象各自交出（v1 / v6）→ 均 200', () => {
    expect(sA, 200);
    expect(sB, 200);
  });
  const signA = await call(baseUrl, 'POST', '/v1/sign', {
    token: token1.token,
    body: { approval_id: pendingOfVersion('t-multi', 1).approval_id, version: 1 },
  });
  await check('签 A（v1）只关 A：返回 object_ref=multi-a', () => {
    expect(signA, 200);
    assert.equal(signA.body.object_ref, 'multi-a');
  });
  await check('B 仍是 pending_sign / v6（没被误签）', () => {
    assert.deepEqual(qState('multi-b'), { state: 'pending_sign', version: 6 });
  });

  // ── C1：/v1/reject 全链 ────────────────────────────────────────
  console.log('\nC1 · /v1/reject 全链');
  const apB = pendingOfVersion('t-multi', 6);
  const hfBefore = db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = 't-multi'").get().n;
  // 拒因闭集闸不能零守——形态合法但不在闭集内必须 400 且点名该码。
  //    「不在闭集」与「形态不符」是两道不同的闸：前者证明本体闭集真被比过，后者只证明正则跑过。
  const rOutside = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: apB.approval_id, version: 6, reason_code: 'NOT_IN_CLOSET' },
  });
  await check('闭集外 reason_code → 400 INVALID_ARG，message 固定文案不回显原值', () => {
    expect(rOutside, 400, 'INVALID_ARG');
    assert.match(String(rOutside.body.error?.message ?? ''), /reason_code 不在本体拒因闭集内/);
    assert.ok(!String(rOutside.body.error?.message ?? '').includes('NOT_IN_CLOSET'), '回执不得回显 reason_code 原值');
  });
  await check('闭集外被拒后该待签仍未决（闸在落账之前，不吃单）', () => {
    const row = db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(apB.approval_id);
    assert.equal(row.outcome, null);
  });

  const rReject = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: apB.approval_id, version: 6, reason_code: 'MISSING_DOC', summary: '缺发票，退回二线' },
  });
  await check('B 单退回 → 200', () => expect(rReject, 200));
  await check('退回后 approval.outcome=reject 且 decided_at 非空', () => {
    const row = db.prepare('SELECT outcome, reason_code, decided_at FROM approval WHERE approval_id = ?').get(apB.approval_id);
    assert.equal(row.outcome, 'reject');
    assert.equal(row.reason_code, 'MISSING_DOC');
    assert.ok(row.decided_at);
  });
  await check('件回到上一环（holder=org:u2），版本 +1', () => {
    assert.deepEqual(qState('multi-b'), { state: 'assigned', version: 7 });
    const holder = { ...db.prepare('SELECT holder_kind, holder_ref FROM object_state WHERE object_ref = ?').get('multi-b') };
    assert.deepEqual(holder, { holder_kind: 'org', holder_ref: 'u2' });
  });
  await check('handoff_record +1（退回也是交接）', () => {
    const after = db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = 't-multi'").get().n;
    assert.equal(after, hfBefore + 1);
  });
  const rReject2 = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: apB.approval_id, version: 6, reason_code: 'MISSING_DOC' },
  });
  await check('二次 reject → 400（该请求已决）', () => expect(rReject2, 400, 'INVALID_ARG'));

  // ── 拒因闭集（反例）：reason_code 过不了本体闭集闸的，两个入口都不许落账 ─────────
  console.log('\n拒因闭集 · 反例');
  const sRc = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: submitBody('rc-obj', 't-rc', 'u2') });
  expect(sRc, 200);
  const hfRcBefore = db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = 't-rc'").get().n;
  // submit 后件在 u2 手上（version 1），由 u2 发 reject；闭集闸在持有者闸之后，故须持有人本人发
  const hfRc = (reasonCode) =>
    call(baseUrl, 'POST', '/v1/handoff', {
      token: token2.token,
      body: { object_ref: 'rc-obj', action_id: 'reject', to: 'prev', verdict: 'reject', expected_version: 1, reason_code: reasonCode, summary: '闭集反例', task_id: 't-rc' },
    });
  await check('C-RC-a handoff 拒因不在闭集 → 400 INVALID_ARG · 不落账', async () => {
    const r = await hfRc('NOT_IN_ONTOLOGY');
    expect(r, 400, 'INVALID_ARG');
    assert.match(r.body.error.message, /闭集/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = 't-rc'").get().n, hfRcBefore);
  });
  await check('C-RC-b handoff 拒因形态不符（小写）→ 400 · 消息点名「形态」', async () => {
    const r = await hfRc('lower_case');
    expect(r, 400, 'INVALID_ARG');
    assert.match(r.body.error.message, /形态/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE task_id = 't-rc'").get().n, hfRcBefore);
  });
  // d 先于 c：/v1/reject 走同一张待签，闭集反例不许把它决掉；c 的正例留作收尾（之后待签已决，不可再用）
  const apRc = pendingOf('t-rc');
  const rRejectBad = await call(baseUrl, 'POST', '/v1/reject', { token: token2.token, body: { approval_id: apRc.approval_id, version: 1, reason_code: 'NOT_IN_ONTOLOGY' } });
  await check('C-RC-d /v1/reject 拒因不在闭集 → 400 INVALID_ARG · approval 仍待决', () => {
    expect(rRejectBad, 400, 'INVALID_ARG');
    assert.match(rRejectBad.body.error.message, /闭集/);
    const row = db.prepare('SELECT outcome, decided_at FROM approval WHERE approval_id = ?').get(apRc.approval_id);
    assert.equal(row.outcome, null);
    assert.equal(row.decided_at, null);
  });
  const rRcOk = await hfRc('MISSING_DOC');
  await check('C-RC-c 闭集内合法码 → 200（闸不误伤正例）', () => expect(rRcOk, 200));

  // ── F-A：退一张只标一张 · 悬空件不给 approve ─────────────────────
  console.log('\nF-A · 待签精确锚定');
  const sTwoA = await call(baseUrl, 'POST', '/v1/handoff', { token: token2.token, body: submitBody('two-a', 't-two', 'u1') });
  const sTwoB = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token2.token,
    body: { object_ref: 'two-b', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'two-b 提交', task_id: 't-two' },
  });
  await check('同 task 两张待签各自交出（v1 / v6）→ 均 200', () => {
    expect(sTwoA, 200);
    expect(sTwoB, 200);
  });
  const apTwoA = pendingOfVersion('t-two', 1);
  const apTwoB = pendingOfVersion('t-two', 6);
  const rRejectTwoA = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: apTwoA.approval_id, version: 1, reason_code: 'MISSING_DOC' },
  });
  await check('退 A（v1，锚定自己那一跳）→ 200', () => expect(rRejectTwoA, 200));
  await check('只标 A 那张：同 task 的 B 仍 outcome=NULL（不按 task 批量标）', () => {
    const b = { ...db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(apTwoB.approval_id) };
    assert.equal(b.outcome, null);
    assert.deepEqual(qState('two-b'), { state: 'pending_sign', version: 6 });
  });
  const rSignTwoB = await call(baseUrl, 'POST', '/v1/sign', { token: token1.token, body: { approval_id: apTwoB.approval_id, version: 6 } });
  await check('B 仍可签 → 200（旧行为会因批量标 reject 而 400）', () => expect(rSignTwoB, 200));

  const readDangling = await call(baseUrl, 'GET', '/v1/object/dangling', { token: token1.token });
  await check('悬空件（有交接、无待签）→ 不给 approve', () => {
    assert.equal(readDangling.status, 200);
    assert.equal(readDangling.body.available_actions.some((a) => a.action_id === 'approve'), false);
  });

  // ── F-B：bot 不得替别人改件 ────────────────────────────────────
  console.log('\nF-B · bot 的持有者闸');
  const rBotForeign = await handoff(
    db,
    ontology,
    { bot_id: 'b.u2', domain_id: DOM, task_id: 't-foreign' },
    { object_ref: 'held-u1', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: '替别人改件' }
  );
  await check('u2 的 bot 对 holder=u1 的件 submit → 403 PERMISSION_DENIED', () => {
    assert.equal(rBotForeign.ok, false);
    assert.equal(rBotForeign.error.code, 'PERMISSION_DENIED');
    assert.equal(rBotForeign.error.message, '件不在你手上');
  });

  // ── N-A / N-B ──────────────────────────────────────────────────
  console.log('\nN-A / N-B');
  const rClosedReject = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: 'ap_closed_1', version: 3, reason_code: 'MISSING_DOC' },
  });
  await check('N-A 该状态无退回动作 → 400 且消息不带状态值', () => {
    expect(rClosedReject, 400, 'INVALID_ARG');
    assert.equal(rClosedReject.body.error.message, '该状态无退回动作');
  });
  const readOrphanBot = await call(baseUrl, 'GET', '/v1/object/orphan-bot', { token: token1.token });
  await check('N-B 无主 bot 交的单按「本人」处理 → 不给 approve（有未决待签也不给）', () => {
    assert.equal(readOrphanBot.status, 200);
    assert.equal(readOrphanBot.body.available_actions.some((a) => a.action_id === 'approve'), false);
  });

  // ── K-1：持有者闸对人与 bot 同一把 ──────────────────────────────
  //   三向：① org 持有 + 持有者名下 bot 动 → 403（件在人手上，人自己动）；
  //        ② bot 持有 + 该 bot 主人动 → 200；③ bot 持有 + 非主人 org 动 → 403（下方 bot 凭据段另有 HTTP 面断言）。
  console.log('\nK-1 · 持有者闸统一');
  const rForeignOrg = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token2.token,
    body: submitBody('held-by-bot', 't-held-bot', 'u2'),
  });
  await check('u2（signer）对 holder=b.ofU1 的件 submit → 403 PERMISSION_DENIED', () =>
    expect(rForeignOrg, 403, 'PERMISSION_DENIED'));
  // ① org 持有只许本人：u1 持有 viewer-obj，u1 名下的 b.own（owner=u1）也不许动
  const rOwnerBotOnOrgHeld = await handoff(
    db,
    ontology,
    { bot_id: 'b.own', domain_id: DOM, task_id: 't-owner-bot' },
    { object_ref: 'viewer-obj', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: '主人名下 bot 动主人手上的件' }
  );
  await check('K-1 ① org 持有 + 持有者名下 bot 动 → PERMISSION_DENIED「件不在你手上」· 件不动', () => {
    assert.equal(rOwnerBotOnOrgHeld.ok, false, JSON.stringify(rOwnerBotOnOrgHeld));
    assert.equal(rOwnerBotOnOrgHeld.error.code, 'PERMISSION_DENIED');
    assert.equal(rOwnerBotOnOrgHeld.error.message, '件不在你手上');
    assert.deepEqual(qState('viewer-obj'), { state: 'assigned', version: 0 });
  });
  // ② bot 持有只许该 bot 或其主人：held-by-bot 由 b.ofU1（owner=u1）持有，u1 本人动得
  const rOwnerOnBotHeld = await handoff(
    db,
    ontology,
    { org_id: 'u1', domain_id: DOM, task_id: 't-owner-on-bot' },
    { object_ref: 'held-by-bot', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: 'bot 主人动自己 bot 持有的件' }
  );
  await check('K-1 ② bot 持有 + 该 bot 主人（u1）动 → 200 · 件到 u2', () => {
    assert.equal(rOwnerOnBotHeld.ok, true, JSON.stringify(rOwnerOnBotHeld));
    assert.deepEqual(qState('held-by-bot'), { state: 'pending_sign', version: 1 });
    assert.equal(db.prepare("SELECT holder_ref FROM object_state WHERE object_ref = 'held-by-bot'").get().holder_ref, 'u2');
  });
  const rFresh = await handoff(
    db,
    ontology,
    { bot_id: 'b.triage', domain_id: DOM, task_id: 't-fresh' },
    { object_ref: 'fresh', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: '无主件认领' }
  );
  await check('无主件只许分派类动作接：submit（去向含 org）→ PERMISSION_DENIED「件不在你手上」· 件不动', () => {
    assert.equal(rFresh.ok, false);
    assert.equal(rFresh.error.code, 'PERMISSION_DENIED');
    // 拒绝文案点名 pickupPolicy 判失败的那一项：无主 draft 直接 submit 的失败项是 to_orgs（去向含 org）
    assert.ok(rFresh.error.message.startsWith('件不在你手上'), `文案须以「件不在你手上」开头：${rFresh.error.message}`);
    assert.match(rFresh.error.message, /去向含 org/, `文案须点名 to_orgs 失败项：${rFresh.error.message}`);
    assert.deepEqual(qState('fresh'), { state: 'assigned', version: 0 });
    assert.equal(db.prepare("SELECT holder_kind, holder_ref FROM object_state WHERE object_ref = 'fresh'").get().holder_kind, null);
  });

  // ── K-4：身份声明冲突守卫（ctx.actor 与 ctx.bot_id / ctx.org_id 并给且矛盾）──────
  //   HTTP 面传不了原型属性，原型链变体（Object.create({kind:'org',ref:'u1'})）在 bridge/test/l1.mjs 守。
  console.log('\nK-4 · 身份声明冲突');
  const rSplitBot = await handoff(
    db,
    ontology,
    { actor: { kind: 'bot', ref: 'b.own' }, bot_id: 'b.retired-or-absent', domain_id: DOM, task_id: 't-split-bot' },
    { object_ref: 'viewer-obj', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: '分裂上下文' }
  );
  await check('ctx.actor=bot 与 ctx.bot_id 不一致 → PERMISSION_DENIED「身份声明冲突」（先于在册/状态校验）', () => {
    assert.equal(rSplitBot.ok, false);
    assert.equal(rSplitBot.error.code, 'PERMISSION_DENIED');
    assert.equal(rSplitBot.error.message, '身份声明冲突');
  });
  const rSplitOrg = await handoff(
    db,
    ontology,
    { org_id: 'u2', actor: { kind: 'org', ref: 'u1' }, domain_id: DOM, task_id: 't-split-org' },
    { object_ref: 'viewer-obj', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: '分裂上下文' }
  );
  await check('ctx.org_id=u2 与 ctx.actor=org/u1 不一致 → PERMISSION_DENIED「身份声明冲突」· 件不动', () => {
    assert.equal(rSplitOrg.ok, false);
    assert.equal(rSplitOrg.error.code, 'PERMISSION_DENIED');
    assert.equal(rSplitOrg.error.message, '身份声明冲突');
    assert.deepEqual(qState('viewer-obj'), { state: 'assigned', version: 0 });
  });
  const rBothIds = await handoff(
    db,
    ontology,
    { bot_id: 'b.own', org_id: 'u1', domain_id: DOM, task_id: 't-both-ids' },
    { object_ref: 'viewer-obj', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: '双身份并给' }
  );
  await check('ctx.bot_id 与 ctx.org_id 并给 → PERMISSION_DENIED「身份声明冲突」', () => {
    assert.equal(rBothIds.ok, false);
    assert.equal(rBothIds.error.code, 'PERMISSION_DENIED');
    assert.equal(rBothIds.error.message, '身份声明冲突');
  });

  // ── K-1b：无主件认领判据不依赖动作数组顺序 ────────────────────────
  //   把正本动作数组前两条对调（submit 排到 reroute 前）另建一份本体 + 独立库：
  //   「首个动作」口径下无主件会变成只许 submit；结构判（去向全是 bot · 不去 org · 非签字）下判据不变。
  console.log('\nK-1b · 换序正本回归（无主件认领不依赖动作顺序）');
  await check('K-1b 动作数组换序后：无主 draft 仍拒 submit（403 件不在你手上）· 仍可 reroute（200）', async () => {
    const EXPORT = JSON.parse(fs.readFileSync(ONTOLOGY, 'utf8'));
    assert.equal(EXPORT.actions[0].action_id, 'reroute', `正本首个动作须为 reroute，实得 ${EXPORT.actions[0].action_id}（换序前提变了就该同批改本判据）`);
    assert.equal(EXPORT.actions[1].action_id, 'submit', `正本次个动作须为 submit，实得 ${EXPORT.actions[1].action_id}`);
    const swapped = buildOntology({ ...EXPORT, actions: [EXPORT.actions[1], EXPORT.actions[0], ...EXPORT.actions.slice(2)] }, '<swapped>');
    assert.equal([...swapped.actions.values()][0].action_id, 'submit', '换序未生效：首个动作仍是 reroute');

    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-http-k1b-'));
    const dbFileB = path.join(tmpB, 'k1b.db');
    migrate(dbFileB);
    const dbB = openDb(dbFileB);
    try {
      dbB.exec(`
        INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
        INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
        INSERT INTO org_node VALUES ('u1','${DOM}','user','甲',  'o1','manual','${T}',NULL);
        INSERT INTO org_node VALUES ('u2','${DOM}','user','乙',  'o1','manual','${T}',NULL);
        INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
        INSERT INTO role_grant VALUES ('u2','${DOM}','signer','${T}','admin',NULL);
        INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.triage','o1','active',NULL,'${T}');
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('holderless-a','${DOM}','tech-dev','draft',1,NULL,NULL,'${T}');
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('holderless-b','${DOM}','tech-dev','draft',1,NULL,NULL,'${T}');
      `);
      const rSubmit = await handoff(
        dbB,
        swapped,
        { bot_id: 'b.triage', domain_id: DOM, task_id: 't-k1b-submit' },
        { object_ref: 'holderless-a', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1, summary: '换序后无主件 submit' }
      );
      assert.equal(rSubmit.ok, false, `无主件 submit 应拒：${JSON.stringify(rSubmit)}`);
      assert.equal(rSubmit.error.code, 'PERMISSION_DENIED');
      assert.ok(rSubmit.error.message.startsWith('件不在你手上'), `换序后文案仍以「件不在你手上」开头：${rSubmit.error.message}`);
      assert.match(rSubmit.error.message, /去向含 org/, `换序后文案仍点名 to_orgs 失败项：${rSubmit.error.message}`);
      assert.deepEqual({ ...dbB.prepare('SELECT state, version, holder_kind FROM object_state WHERE object_ref = ?').get('holderless-a') },
        { state: 'draft', version: 1, holder_kind: null });

      const rReroute = await handoff(
        dbB,
        swapped,
        { bot_id: 'b.triage', domain_id: DOM, task_id: 't-k1b-reroute' },
        { object_ref: 'holderless-b', action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 1, summary: '换序后无主件 reroute' }
      );
      assert.equal(rReroute.ok, true, `无主件 reroute 应放行：${JSON.stringify(rReroute)}`);
      assert.equal(rReroute.version, 2);
      assert.deepEqual({ ...dbB.prepare('SELECT state, version, holder_kind, holder_ref FROM object_state WHERE object_ref = ?').get('holderless-b') },
        { state: 'assigned', version: 2, holder_kind: 'bot', holder_ref: 'b.triage' });
    } finally {
      dbB.close();
      fs.rmSync(tmpB, { recursive: true, force: true });
    }
  });

  // ── K-2：签核授权要现今仍在 ────────────────────────────────────
  console.log('\nK-2 · 撤权后的旧待签');
  const sRevoke = await call(baseUrl, 'POST', '/v1/handoff', { token: token2.token, body: submitBody('revoke-obj', 't-revoke', 'u1') });
  await check('u2 把 revoke-obj 交给 u1 → 200（u1 有一张待签）', () => expect(sRevoke, 200));
  const apRevoke = pendingOf('t-revoke');
  db.exec(`DELETE FROM role_grant WHERE org_id = 'u1' AND domain_id = '${DOM}' AND role = 'signer';
           INSERT INTO role_grant VALUES ('u1','${DOM}','viewer','${T}','admin',NULL);`);
  const rDemotedSign = await call(baseUrl, 'POST', '/v1/sign', { token: token1.token, body: { approval_id: apRevoke.approval_id, version: 1 } });
  await check('只剩 viewer 的原 signer 直打 /v1/sign → 403 PERMISSION_DENIED', () =>
    expect(rDemotedSign, 403, 'PERMISSION_DENIED'));
  db.exec(`DELETE FROM role_grant WHERE org_id = 'u1' AND domain_id = '${DOM}' AND role = 'viewer';
           INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);`);
  const rRestoredSign = await call(baseUrl, 'POST', '/v1/sign', { token: token1.token, body: { approval_id: apRevoke.approval_id, version: 1 } });
  await check('授权恢复后同一张待签 → 200（证明 403 来自授权而非状态）', () => expect(rRestoredSign, 200));

  // ── K-3：组织节点退役后旧 token 失效 ────────────────────────────
  console.log('\nK-3 · 离职即失效');
  db.exec(`UPDATE org_node SET retired_at = '${T}' WHERE org_id = 'u2'`);
  const rRetiredToken = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: token2.token });
  await check('org_node 退役后旧 token → 401 IDENTITY_NOT_MAPPED', () => expect(rRetiredToken, 401, 'IDENTITY_NOT_MAPPED'));
  db.exec('UPDATE org_node SET retired_at = NULL WHERE org_id = ' + "'u2'");
  const rRevivedToken = await call(baseUrl, 'GET', '/v1/object/tech-self', { token: token2.token });
  await check('复职后同一 token → 200（证明拦的是退役而非验签）', () => expect(rRevivedToken, 200));

  // ── 判据 7：同情形两入口同码 + 码可在文档里查 ────────────────────
  console.log('\n判据 7 · 同码且可查');
  const missRead = await call(baseUrl, 'GET', '/v1/object/nope-1', { token: token1.token });
  const missWrite = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { object_ref: 'nope-1', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: 'x', task_id: 't-x' },
  });
  await check('对象不存在：GET 与 POST 同码 ANCHOR_NOT_FOUND（404 / 404）', () => {
    expect(missRead, 404, 'ANCHOR_NOT_FOUND');
    expect(missWrite, 404, 'ANCHOR_NOT_FOUND');
  });
  // R2-R1-03 回归探针：handoff「跨域已存在」分支（此前仅有「不存在」探针，缺跨域存在单独探针）
  const rCrossWrite = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: submitBody('other-x', 't-cross-x', 'u2'),
  });
  await check('handoff 跨域已存在 ref 与不存在 ref 同码 404 ANCHOR_NOT_FOUND（不泄露存在性）', () => {
    expect(rCrossWrite, 404, 'ANCHOR_NOT_FOUND');
    expect(missWrite, 404, 'ANCHOR_NOT_FOUND');
  });
  const unauth = await call(baseUrl, 'POST', '/v1/handoff', { body: {} });
  await check('无 token：两个入口都是 401 UNAUTHENTICATED', () => {
    expect(unauth, 401, 'UNAUTHENTICATED');
    assert.equal(r401.body.error.code, unauth.body.error.code);
  });
  await check('回执里出现过的每个码都能在 ontology/ERROR-CODES.md 查到', () => {
    const doc = fs.readFileSync(ERR_DOC, 'utf8');
    const uniq = [...new Set(codes)];
    const missing = uniq.filter((c) => !doc.includes(c));
    assert.deepEqual(missing, [], `文档缺这些码：${missing.join(' · ')}`);
    assert.ok(uniq.length >= 6, `码种类偏少（${uniq.length}），判据 7 的覆盖不足`);
  });
  // 判据 7 补：两处表格必须逐条对应——键集合互含 + status / retryable 同值。
  // 上面那条只核「回执里出现过的码在文档可查」，守不住表格增删与列漂移（实测删任一码、改 status 全绿）。
  await check('ERR 表与 ERROR-CODES.md 键集合互含，且 status · retryable 同值', () => {
    const doc = fs.readFileSync(ERR_DOC, 'utf8');
    const src = fs.readFileSync(ERR_SRC, 'utf8');

    const fromCode = new Map();
    for (const m of src.matchAll(/^ {2}([A-Z_]+): \{ status: (\d+), retryable: (true|false) \},$/gm)) {
      fromCode.set(m[1], { status: Number(m[2]), retryable: m[3] === 'true' });
    }
    const fromDoc = new Map();
    for (const m of doc.matchAll(/^\| `([A-Z_]+)` \| (\d+) \| (是|否) \|/gm)) {
      fromDoc.set(m[1], { status: Number(m[2]), retryable: m[3] === '是' });
    }

    assert.ok(fromCode.size > 0, 'ERR 表解析为空——两处格式变了就该改这条正则，别让它静默空转');
    assert.ok(fromDoc.size > 0, 'ERROR-CODES 解析为空——两处格式变了就该改这条正则，别让它静默空转');

    const onlyCode = [...fromCode.keys()].filter((k) => !fromDoc.has(k));
    const onlyDoc = [...fromDoc.keys()].filter((k) => !fromCode.has(k));
    assert.deepEqual(onlyCode, [], `ERR 表有、文档缺：${onlyCode.join(' · ')}`);
    assert.deepEqual(onlyDoc, [], `文档有、ERR 表缺：${onlyDoc.join(' · ')}`);

    const drift = [];
    for (const [k, a] of fromCode) {
      const b = fromDoc.get(k);
      if (a.status !== b.status || a.retryable !== b.retryable) {
        drift.push(`${k}: 代码 ${a.status}/${a.retryable} ≠ 文档 ${b.status}/${b.retryable}`);
      }
    }
    assert.deepEqual(drift, [], `三列漂移：${drift.join(' · ')}`);
  });
  await check('错误回执都带 retryable 布尔', () => {
    for (const r of [r401, rForge, rExp, rCross, rSelfSign, missRead, r503, rBotSign]) {
      assert.equal(typeof r.body.error.retryable, 'boolean', `${r.body.error.code} 缺 retryable`);
    }
  });

  // ── 判据 7 补二：错误码表 5 码补守卫断言（此前只在表里、无 HTTP 面断言）────────────
  // 四码此前无任何 HTTP 面断言（TOKEN_SECRET_NOT_SET 在 identity 单测守）；每条同时核 code 与 retryable === false。
  // BODY_TOO_LARGE 此前根本送不到调用方：readJson 超限即 req.destroy()，socket 先断、413 后写，
  // 实测 fetch 只见 UND_ERR_SOCKET——改为停收丢 chunk 后 413 才真正落盘（所有者裁 V1-c）。
  // call() 收进本条回调内再包一层 try/catch：socket 层异常（UND_ERR_SOCKET 一类）只让这一条红，
  // 不至于冒到顶层把整件进程带崩、连末行读数都出不来。
  await check('BODY_TOO_LARGE：POST /v1/object 体 ≥ 64×1024+1 字节 → 413 · retryable=false', async () => {
    let rTooLarge;
    try {
      rTooLarge = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: 'x'.repeat(64 * 1024 + 1) });
    } catch (e) {
      assert.fail('call 抛错：' + (e?.message ?? e));
    }
    expect(rTooLarge, 413, 'BODY_TOO_LARGE');
    assert.equal(rTooLarge.body.error.retryable, false);
  });

  // 64KiB 边界两枚：证明上限判据是「> limit」而非「>= limit」（65537 → 413 那条只证超限，不证恰等于放行）
  // A：恰 65535 字节（limit-1）· 合法建单体（前导空格补齐；readJson 会 trim，空白不计语义）→ 200
  const bodyA = JSON.stringify({ object_ref: 'b64-ok', domain_id: DOM, object_type: 'tech-dev' });
  await check('边界 A：POST /v1/object 恰 65535 字节（limit-1）合法 JSON → 200 · 码非 BODY_TOO_LARGE/INVALID_JSON', async () => {
    let rA;
    try {
      rA = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: ' '.repeat(65535 - bodyA.length) + bodyA });
    } catch (e) {
      assert.fail('call 抛错：' + (e?.message ?? e));
    }
    expect(rA, 200);
    assert.ok(!['BODY_TOO_LARGE', 'INVALID_JSON'].includes(rA.body?.error?.code), `不该出现体层码：${rA.body?.error?.code}`);
  });
  // B：恰 65536 字节（== limit）· 非法 JSON → 400 INVALID_JSON（若判据写成 >= limit 这里会是 413）
  await check('边界 B：POST /v1/object 恰 65536 字节（== limit）非法 JSON → 400 INVALID_JSON · retryable=false', async () => {
    let rB;
    try {
      rB = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: 'x'.repeat(64 * 1024) });
    } catch (e) {
      assert.fail('call 抛错：' + (e?.message ?? e));
    }
    expect(rB, 400, 'INVALID_JSON');
    assert.equal(rB.body.error.retryable, false);
  });
  const rBadJson = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: '{bad' });
  const rScalarJson = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: '123' });
  const rArrayJson = await call(baseUrl, 'POST', '/v1/object', { token: token1.token, raw: '[]' });
  await check('INVALID_JSON：POST 体 {bad / 标量 / 数组 → 400 · retryable=false · 文案固定不透 parse 文本', () => {
    expect(rBadJson, 400, 'INVALID_JSON');
    expect(rScalarJson, 400, 'INVALID_JSON');
    expect(rArrayJson, 400, 'INVALID_JSON');
    for (const r of [rBadJson, rScalarJson, rArrayJson]) {
      assert.equal(r.body.error.retryable, false);
      assert.equal(r.body.error.message, '请求体不是合法 JSON 对象');
      assert.ok(!/Expected|position|JSON.parse|Unexpected token/i.test(r.body.error.message), `回执透出 parse 文本：${r.body.error.message}`);
    }
  });
  const rSplit = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { object_ref: 'tech-null', action_id: 'submit', to: ['u2', 'u3'], verdict: 'pass', expected_version: 0, summary: 'x', task_id: 't-split' },
  });
  await check('SPLIT_NOT_SUPPORTED：POST /v1/handoff to=[u2,u3] → 400 · retryable=false', () => {
    expect(rSplit, 400, 'SPLIT_NOT_SUPPORTED');
    assert.equal(rSplit.body.error.retryable, false);
  });

  // R5-S-2 回归探针：handoff HTTP 面类型闸先于存在性/域查询——非字符串 object_ref 直接 400
  // INVALID_ARG（同 createObject 口径），不触 domainOfObject 查库、不落账；数字 / 数组 / 对象 / null / 空串同闸。
  const handoffBadRef = async (objectRef) =>
    call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: { object_ref: objectRef, action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 0, summary: 'x', task_id: 't-type-gate' },
    });
  const hNumRef = await handoffBadRef(12345);
  const hArrRef = await handoffBadRef(['a', 'b']);
  const hObjRef = await handoffBadRef({ ref: 'tech-self' });
  const hNullRef = await handoffBadRef(null);
  const hBlankRef = await handoffBadRef('   ');
  await check('R5-S-2 非字符串 object_ref（数字/数组/对象/null/空串）→ 400 INVALID_ARG · retryable=false', () => {
    for (const [label, r] of [
      ['数字', hNumRef],
      ['数组', hArrRef],
      ['对象', hObjRef],
      ['null', hNullRef],
      ['空串', hBlankRef],
    ]) {
      expect(r, 400, 'INVALID_ARG');
      assert.equal(r.body.error.retryable, false, `${label} ref 不可重试`);
    }
  });
  // 专用新件：不借前面用例推进过的对象（CAS 先于业务校验，版本不符会先回 STATE_CONFLICT 而到不了去向判定）
  mkObject('dn-obj', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
  const rNoDownstream = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { object_ref: 'dn-obj', action_id: 'submit', to: 'nonexistent-bot', verdict: 'pass', expected_version: 0, summary: 'x', task_id: 't-nodown' },
  });
  await check('DOWNSTREAM_NOT_FOUND：合法 token + 存在对象，to 不在 allowed_handoffs → 404 · retryable=false', () => {
    expect(rNoDownstream, 404, 'DOWNSTREAM_NOT_FOUND');
    assert.equal(rNoDownstream.body.error.retryable, false);
  });

  // ── 发卡入口：POST /v1/card（卡 nonce 一次性 + 发群三例）──────────────────────────────
  console.log('\n发卡入口 · POST /v1/card');
  let fakeCardContent = null;
  let fakeCardMsgUrl = null;
  let fakeChatProbes = 0;
  let fakeMsgCalls = 0;
  const maxGroupChatId = 'oc_' + 'a'.repeat(125);
  const fakeCard = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (d) => (buf += d));
    req.on('end', () => {
      const u = String(req.url);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (u.includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-fake-card' }));
        return;
      }
      if (u.startsWith('/open-apis/im/v1/chats/')) {
        fakeChatProbes++;
        if (u === '/open-apis/im/v1/chats/oc_group_in' || u === `/open-apis/im/v1/chats/${maxGroupChatId}`) {
          res.end(JSON.stringify({ code: 0, data: { chat_mode: 'group' } }));
        } else if (u === '/open-apis/im/v1/chats/oc_p2p_only') {
          res.end(JSON.stringify({ code: 0, data: { chat_mode: 'p2p' } }));
        } else {
          res.end(JSON.stringify({ code: 99992356, msg: 'not a valid open_chat_id or not exists' }));
        }
        return;
      }
      fakeMsgCalls++;
      fakeCardMsgUrl = u;
      fakeCardContent = buf;
      res.end(JSON.stringify({ code: 0, data: { message_id: 'om_card_1' } }));
    });
  });
  await new Promise((r) => fakeCard.listen(0, '127.0.0.1', r));
  // RP-17 M2：环回假 Gate 兜底放行（dev-pass 桩）。
  const fakeGate = await startFakeGate();
  process.env.SOFAGENT_EGRESS_GATE_URL = fakeGate.url;
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  process.env.FEISHU_BASE = `http://127.0.0.1:${fakeCard.address().port}`;

  const nonceBeforeCard = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rCardOk = await call(baseUrl, 'POST', '/v1/card', { token: token1.token, body: { approval_id: 'ap_orphan_1' } });
  await check('本人发卡 → 200 {ok,nonce,reject_nonce} · nonce +2（签/退各一枚）· 飞书收到含 header.title 的卡片', () => {
    assert.equal(rCardOk.status, 200, JSON.stringify(rCardOk.body));
    assert.equal(rCardOk.body.ok, true);
    assert.ok(rCardOk.body.nonce, '回执须带 nonce');
    // 本体声明了 SIGNER_REJECTED → 「拒绝」按钮出、退回信封独立发号（两枚 nonce 同 approval）
    assert.ok(rCardOk.body.reject_nonce, `本体声明 SIGNER_REJECTED 时回执须带 reject_nonce：${JSON.stringify(rCardOk.body)}`);
    assert.notEqual(rCardOk.body.reject_nonce, rCardOk.body.nonce, '两枚 nonce 不得同号');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nonceBeforeCard + 2);
    const two = db.prepare("SELECT action FROM nonce WHERE approval_id = 'ap_orphan_1' ORDER BY action").all().map((r) => r.action);
    assert.deepEqual(two, ['reject', 'sign'], `同 approval 名下应一 sign 一 reject，实得 ${JSON.stringify(two)}`);
    assert.ok(fakeCardContent, '假飞书应收到一次发消息请求');
    const card = JSON.parse(JSON.parse(fakeCardContent).content);
    assert.ok(card?.header?.title?.content, `卡片须有 header.title：${JSON.stringify(card).slice(0, 160)}`);
    const btns = card.elements.find((e) => e.tag === 'action')?.actions ?? [];
    assert.equal(btns.length, 2, `应两枚按钮（同意 / 拒绝），实得 ${btns.length}`);
    assert.equal(btns[0].text.content, '同意', '签字按钮文案须是「同意」');
    assert.equal(btns[1].text.content, '拒绝', '退回按钮文案须是「拒绝」');
    assert.equal(btns[1].value.action, 'reject', '「拒绝」按钮 value.action 须是 reject（此前两枚同包 sign，点拒绝落 accept）');
    assert.equal(btns[1].value.nonce, rCardOk.body.reject_nonce);
  });

  // 发群三例：合法 oc_ 200 · bot 不在群/p2p 403 且不发号 · 非法 receive_id 400 INVALID_ARG
  const nonceBeforeGroup = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rCardGroup = await call(baseUrl, 'POST', '/v1/card', {
    token: token1.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_group_in' },
  });
  await check('发群：带合法 oc_... → 200 {message_id,nonce} · 飞书收到 receive_id_type=chat_id 与群 id', async () => {
    assert.equal(rCardGroup.status, 200, JSON.stringify(rCardGroup.body));
    assert.equal(rCardGroup.body.ok, true);
    assert.equal(rCardGroup.body.message_id, 'om_card_1');
    assert.ok(rCardGroup.body.nonce, '回执须带 nonce');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nonceBeforeGroup + 2);
    assert.ok(fakeCardMsgUrl.includes('receive_id_type=chat_id'), `URL 应含 receive_id_type=chat_id，实得 ${fakeCardMsgUrl}`);
    assert.equal(JSON.parse(fakeCardContent).receive_id, 'oc_group_in', '发群目标须是入参 receive_id');
    // 仅含 manual 映射、无个人 feishu identity 的现役 signer（u2）：带合法 receive_id 发群 200，不带仍 404
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM identity WHERE org_id = 'u2' AND im_source = 'feishu'").get().n, 0);
    const apU2Hold = pendingOf('t-hold');
    assert.ok(apU2Hold?.approval_id, 'u2 应有 t-hold 待签');
    const rManualGroup = await call(baseUrl, 'POST', '/v1/card', {
      token: token2.token,
      body: { approval_id: apU2Hold.approval_id, receive_id: 'oc_group_in' },
    });
    assert.equal(rManualGroup.status, 200, JSON.stringify(rManualGroup.body));
    assert.equal(rManualGroup.body.ok, true);
    assert.equal(JSON.parse(fakeCardContent).receive_id, 'oc_group_in');
    const rManualPersonal = await call(baseUrl, 'POST', '/v1/card', {
      token: token2.token,
      body: { approval_id: apU2Hold.approval_id },
    });
    expect(rManualPersonal, 404, 'ANCHOR_NOT_FOUND');
  });

  const nonceBeforeNoChat = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const msgBeforeNoChat = fakeMsgCalls;
  const rCardNotInChat = await call(baseUrl, 'POST', '/v1/card', {
    token: token1.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_0000000000000000000000000000000' },
  });
  const rCardP2pChat = await call(baseUrl, 'POST', '/v1/card', {
    token: token1.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_p2p_only' },
  });
  db.exec(`
    INSERT INTO org_node VALUES ('u9','${OTHER}','user','域外人','o9','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u9','${OTHER}','signer','${T}','admin',NULL);
    INSERT INTO identity VALUES ('manual','u9','${OTHER}','u9','${T}',NULL);
  `);
  const token9 = tok('u9');
  assert.equal(token9.ok, true);
  const probesBeforeAuthGroup = fakeChatProbes;
  const rCardViewerGroup = await call(baseUrl, 'POST', '/v1/card', {
    token: token3.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_group_in' },
  });
  const rCardOtherGroup = await call(baseUrl, 'POST', '/v1/card', {
    token: token2.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_group_in' },
  });
  const rCardCrossDomainGroup = await call(baseUrl, 'POST', '/v1/card', {
    token: token9.token,
    body: { approval_id: 'ap_orphan_1', receive_id: 'oc_group_in' },
  });
  // R5-S-1 回归探针：缺失 approval_id 与跨域存在件同码同文案，不得凭 403/404 配对枚举；
  // 跨域（token9）缺失件与跨域存在件响应逐字段一致；本域（token1）缺失件同样不回 404 存在性信号。
  const rCardCrossMiss = await call(baseUrl, 'POST', '/v1/card', {
    token: token9.token,
    body: { approval_id: 'ap_no_such_xxxx', receive_id: 'oc_group_in' },
  });
  const rCardSelfMiss = await call(baseUrl, 'POST', '/v1/card', {
    token: token1.token,
    body: { approval_id: 'ap_no_such_xxxx' },
  });
  const rSignCrossMiss = await call(baseUrl, 'POST', '/v1/sign', {
    token: token9.token,
    body: { approval_id: 'ap_no_such_xxxx', version: 1 },
  });
  const rSignSelfMiss = await call(baseUrl, 'POST', '/v1/sign', {
    token: token1.token,
    body: { approval_id: 'ap_no_such_xxxx', version: 1 },
  });
  const rRejectCrossMiss = await call(baseUrl, 'POST', '/v1/reject', {
    token: token9.token,
    body: { approval_id: 'ap_no_such_xxxx', version: 1, reason_code: 'MISSING_DOC' },
  });
  const rRejectSelfMiss = await call(baseUrl, 'POST', '/v1/reject', {
    token: token1.token,
    body: { approval_id: 'ap_no_such_xxxx', version: 1, reason_code: 'MISSING_DOC' },
  });
  await check('发群拒办：bot 不在群 / p2p 会话 → 403 CHAT_NOT_ALLOWED · retryable=false · nonce 表不增行', () => {
    expect(rCardNotInChat, 403, 'CHAT_NOT_ALLOWED');
    assert.equal(rCardNotInChat.body.error.retryable, false);
    expect(rCardP2pChat, 403, 'CHAT_NOT_ALLOWED');
    assert.equal(rCardP2pChat.body.error.retryable, false);
    expect(rCardViewerGroup, 403, 'PERMISSION_DENIED');
    assert.equal(rCardViewerGroup.body.error.message, '该域无签核授权', 'R7-R6-02：回执不得拼内部 org_id / domain_id');
    assert.ok(!rCardViewerGroup.body.error.message.includes('u3'), `回执透出内部 org_id：${rCardViewerGroup.body.error.message}`);
    assert.ok(!rCardViewerGroup.body.error.message.includes(DOM), `回执透出内部 domain_id：${rCardViewerGroup.body.error.message}`);
    expect(rCardOtherGroup, 404, 'ANCHOR_NOT_FOUND');
    expect(rCardCrossDomainGroup, 403, 'DOMAIN_MISMATCH');
    assert.equal(fakeChatProbes, probesBeforeAuthGroup, '鉴权未过（含跨域）不得触网探群');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nonceBeforeNoChat, '探群失败不得写 nonce 表');
    assert.equal(fakeMsgCalls, msgBeforeNoChat, '探群失败不得发消息');
  });

  await check('R5-S-1 缺失 approval_id 与跨域存在件同码同文案 → 403 DOMAIN_MISMATCH（三路由 · 不回 404 存在性信号）', () => {
    expect(rCardCrossMiss, 403, 'DOMAIN_MISMATCH');
    expect(rCardSelfMiss, 403, 'DOMAIN_MISMATCH');
    expect(rSignCrossMiss, 403, 'DOMAIN_MISMATCH');
    expect(rSignSelfMiss, 403, 'DOMAIN_MISMATCH');
    expect(rRejectCrossMiss, 403, 'DOMAIN_MISMATCH');
    expect(rRejectSelfMiss, 403, 'DOMAIN_MISMATCH');
    // 跨域缺失件与跨域存在件响应不可区分：code 与固定文案一致（除入参 id 回显外无差异）
    assert.equal(rCardCrossMiss.body.error.code, rCardCrossDomainGroup.body.error.code);
    assert.equal(rCardCrossMiss.body.error.message, rCardCrossDomainGroup.body.error.message);
    for (const r of [rCardCrossMiss, rCardSelfMiss, rSignCrossMiss, rSignSelfMiss, rRejectCrossMiss, rRejectSelfMiss]) {
      assert.equal(r.body.error.retryable, false);
    }
  });

  // R7-R6-01：approval_id 形状闸先于查库/域判定——数字/数组/对象/布尔/null/空白串 × sign/reject/card 三路径
  // 一律 400 INVALID_ARG 固定文案，不落 500 INTERNAL 兜底、不落 403 DOMAIN_MISMATCH 与缺失件混淆。
  const badApprovalIds = [123, [1, 2], { a: 1 }, true, null, '   '];
  const approvalCases = badApprovalIds.flatMap((bad) => [
    ['/v1/sign', { approval_id: bad, version: 1 }],
    ['/v1/reject', { approval_id: bad, version: 1, reason_code: 'MISSING_DOC' }],
    ['/v1/card', { approval_id: bad }],
  ]);
  await check('R7-R6-01 approval_id 非法形状 × 三路径 → 400 INVALID_ARG 固定文案（不触库、不落 500/403）', async () => {
    for (const [route, body] of approvalCases) {
      const r = await call(baseUrl, 'POST', route, { token: token1.token, body });
      expect(r, 400, 'INVALID_ARG');
      assert.equal(r.body.error.message, 'approval_id 须为非空字符串', `${route} 形状 ${JSON.stringify(body.approval_id)} 文案不符`);
      assert.equal(r.body.error.retryable, false);
    }
  });

  // R8：回执固定文案，不回显内部 org_id / approval_id
  db.exec(`INSERT INTO approval VALUES ('ap_u2_card', 994, '${DOM}','sign','task','t-u2-card','u2','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL)`);
  await check('card 无 feishu 映射 → ANCHOR_NOT_FOUND · 文案不带 org_id', async () => {
    const r = await call(baseUrl, 'POST', '/v1/card', { token: token2.token, body: { approval_id: 'ap_u2_card' } });
    expect(r, 404, 'ANCHOR_NOT_FOUND');
    assert.equal(r.body.error.message, 'identity 无 feishu 映射');
    assert.ok(!r.body.error.message.includes('u2'), `回执透出内部 org_id：${r.body.error.message}`);
  });
  await check('todo 越权读他人队列 → PERMISSION_DENIED · 文案不带 org_id', async () => {
    const r = await call(baseUrl, 'GET', '/v1/todo?org=u3', { token: token2.token });
    expect(r, 403, 'PERMISSION_DENIED');
    assert.equal(r.body.error.message, '只能读本人的待签队列');
    assert.ok(!r.body.error.message.includes('u2'), `回执透出内部 org_id：${r.body.error.message}`);
    assert.ok(!r.body.error.message.includes('u3'), `回执透出 asked org：${r.body.error.message}`);
  });

  const nonceBeforeBadRecv = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const probesBeforeBadRecv = fakeChatProbes;
  const msgBeforeBadRecv = fakeMsgCalls;
  await check('发群入参闸：非 oc_ / 裸 oc_ / 超 128 字符 / 含空白路径符 / 非字符串 / null / 空串 → 400 INVALID_ARG', async () => {
    for (const bad of [
      'ou_xxx',
      'oc_',
      '',
      'oc_a b',
      'oc_a/b',
      'oc_a?x=1',
      'oc_' + 'a'.repeat(126),
      'oc_' + 'a'.repeat(500),
      null,
      123,
      {},
      ['oc_x'],
    ]) {
      const rBad = await call(baseUrl, 'POST', '/v1/card', {
        token: token1.token,
        body: { approval_id: 'ap_orphan_1', receive_id: bad },
      });
      expect(rBad, 400, 'INVALID_ARG');
      assert.equal(rBad.body.error.retryable, false);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nonceBeforeBadRecv, '入参拒发不得写 nonce');
    assert.equal(fakeChatProbes, probesBeforeBadRecv, '入参拒发不得探群');
    assert.equal(fakeMsgCalls, msgBeforeBadRecv, '入参拒发不得发消息');
    // 128 字符边界放行
    const rMaxGroup = await call(baseUrl, 'POST', '/v1/card', {
      token: token1.token,
      body: { approval_id: 'ap_orphan_1', receive_id: maxGroupChatId },
    });
    assert.equal(rMaxGroup.status, 200, JSON.stringify(rMaxGroup.body));
    assert.equal(rMaxGroup.body.ok, true);
    assert.equal(JSON.parse(fakeCardContent).receive_id, maxGroupChatId);
  });

  const rCardViewer = await call(baseUrl, 'POST', '/v1/card', { token: token3.token, body: { approval_id: 'ap_orphan_1' } });
  await check('viewer 发卡 → 403 PERMISSION_DENIED（角色先于「是不是本人」）', () => {
    assert.equal(rCardViewer.status, 403);
    assert.equal(rCardViewer.body.error?.code, 'PERMISSION_DENIED');
  });

  const rCardOther = await call(baseUrl, 'POST', '/v1/card', { token: token2.token, body: { approval_id: 'ap_orphan_1' } });
  await check('非本人的待签 → 404 ANCHOR_NOT_FOUND（不泄露存在但不是你的）', () => {
    assert.equal(rCardOther.status, 404);
    assert.equal(rCardOther.body.error?.code, 'ANCHOR_NOT_FOUND');
  });

  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  const rCardNoCfg = await call(baseUrl, 'POST', '/v1/card', { token: token1.token, body: { approval_id: 'ap_orphan_1' } });
  await check('无凭证 → 503 FEISHU_NOT_CONFIGURED（不 mock 发送）', () => {
    assert.equal(rCardNoCfg.status, 503);
    assert.equal(rCardNoCfg.body.error?.code, 'FEISHU_NOT_CONFIGURED');
  });
  await new Promise((r) => fakeCard.close(r));
  await fakeGate.close();
  delete process.env.SOFAGENT_EGRESS_GATE_URL;
  delete process.env.FEISHU_BASE;

  // ── 判据 13：端口 schema 与 HTTP 同形 ──────────────────────────
  console.log('\n判据 13 · 端口 schema');
  const m = await import('../../bridge/src/ports.mjs');
  await check('schemas 三端口仍在（另含 M3 七件工具 schema）', () => {
    const keys = Object.keys(m.schemas).sort();
    for (const k of ['gate', 'ledger', 'ontology']) assert.ok(keys.includes(k), `缺端口 schema ${k}`);
  });
  await check('ledger 入参字段 = handoff_record 实际列（不维护两份）', () => {
    const cols = db.prepare('PRAGMA table_info(handoff_record)').all().map((c) => c.name).sort();
    const fields = Object.keys(m.schemas.ledger.input.properties).sort();
    assert.deepEqual(fields, cols);
  });

  // ── 判据 12 + C3：gate fail-closed · 实现名拼错不落默认 ──────────
  console.log('\n判据 12 / C3 · 门控 fail-closed');
  process.env.SOFAGENT_GATE_IMPL = 'http';
  process.env.SOFAGENT_GATE_URL = 'http://127.0.0.1:9/gate'; // 9 = discard，必然连不上
  const hp = await import('../../bridge/src/ports.mjs?impl=http');
  await check('实现切到 http 且不可达 → allow=false + GATE_UNAVAILABLE', async () => {
    const gate = await hp.ports.gate.check({
      action_id: 'submit',
      object_ref: 'tech-self',
      domain_id: DOM,
      actor_kind: 'org',
      actor_ref: 'u1',
      state: 'assigned',
    });
    assert.equal(gate.allow, false);
    assert.equal(gate.code, 'GATE_UNAVAILABLE');
    assert.equal(gate.retryable, true);
  });
  process.env.SOFAGENT_GATE_IMPL = 'htpp'; // 拼错
  const hp2 = await import('../../bridge/src/ports.mjs?impl=typo');
  await check('C3 gate 实现名拼错 → 仍 fail-closed（不落回 stub 放行）', async () => {
    const gate = await hp2.ports.gate.check({
      action_id: 'submit',
      object_ref: 'tech-self',
      domain_id: DOM,
      actor_kind: 'org',
      actor_ref: 'u1',
      state: 'assigned',
    });
    assert.equal(gate.allow, false);
    assert.equal(gate.code, 'GATE_UNAVAILABLE');
  });
  process.env.SOFAGENT_LEDGER_IMPL = 'nope';
  let ledgerThrew = false;
  try {
    await import('../../bridge/src/ports.mjs?impl=ledger-typo');
  } catch {
    ledgerThrew = true;
  }
  await check('C3 ledger 实现名拼错 → 直接抛（不静默落回 local）', () => {
    assert.equal(ledgerThrew, true);
  });
  delete process.env.SOFAGENT_GATE_IMPL;
  delete process.env.SOFAGENT_GATE_URL;
  delete process.env.SOFAGENT_LEDGER_IMPL;
  // ── M1 遗留 #6：GATE_DENY 的 HTTP 面（403 · 不可重试 · 不落账）──────────
  console.log('\nM2 · GATE_DENY 403（HTTP 面）');
  // RP-15 M2（先建后判）：gateCli 先调 `s1a task ensure` 再 `gate run`；fake 的 ensure 子命令回单行
  // {"id":"<26 位 ULID>","inserted":true} 并退 0，gate run 走原 veto 逻辑（rc=2 + verdict=veto）。
  const fakeVeto = path.join(tmp, 'fake-veto.mjs');
  fs.writeFileSync(
    fakeVeto,
    `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { console.log(JSON.stringify({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', inserted: true })); process.exit(0); }
console.log('action=deny verdict=veto');
process.exit(2);`
  );
  const gateServer = path.join(tmp, 'gate-server.mjs');
  fs.writeFileSync(
    gateServer,
    `import { openDb } from ${JSON.stringify(path.join(REPO, 'apps/bridge/src/lib.mjs'))};
import { loadOntology } from ${JSON.stringify(path.join(REPO, 'apps/bridge/src/ontology.mjs'))};
import { createConsoleServer } from ${JSON.stringify(path.join(REPO, 'apps/console/src/server.mjs'))};
const [dbFile, ontoFile] = process.argv.slice(2);
const db = openDb(dbFile);
const server = createConsoleServer({ db, ontology: loadOntology(ontoFile) });
server.listen(0, '127.0.0.1', () => console.log('PORT=' + server.address().port));
`
  );
  const child = spawn(process.execPath, [gateServer, dbFile, ONTOLOGY], {
    env: {
      ...process.env,
      SOFAGENT_GATE_IMPL: 'cli',
      SOFAGENT_S1A_BIN: fakeVeto,
      SOFAGENT_S1A_HOME: tmp,
      SOFAGENT_S1A_CRITERIA: path.join(tmp, 'criteria'),
      S1A_GATE_PROVIDER: 'self',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const vetoPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('门控子服务 5s 未起')), 5000);
    child.stdout.on('data', (d) => {
      const m = String(d).match(/PORT=(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  const hfBeforeDeny = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  const rDeny = await call(`http://127.0.0.1:${vetoPort}`, 'POST', '/v1/handoff', {
    token: token1.token,
    body: submitBody('deny-obj', 't-deny', 'u1'),
  });
  child.kill('SIGKILL');
  await check('门控 veto → POST /v1/handoff 403 GATE_DENY · 不可重试 · 不落账', () => {
    expect(rDeny, 403, 'GATE_DENY');
    assert.equal(rDeny.body.error.retryable, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, hfBeforeDeny);
  });

  // ── M3.5：/v1/facts · /v1/adopt（产品面接线）────────────────────────
  console.log('\nM3.5 · facts / adopt');
  const rFacts = await call(baseUrl, 'GET', `/v1/facts?domain_id=${DOM}`, { token: token1.token });
  await check('GET /v1/facts → 200 · readonly=true · 计数与 reason_top 齐', () => {
    expect(rFacts, 200);
    assert.equal(rFacts.body.readonly, true);
    assert.equal(typeof rFacts.body.objects, 'number');
    assert.ok(Array.isArray(rFacts.body.reason_top));
  });
  // R6：跨域 facts 固定文案——不回显 org_id / 所问 domain_id，不凭文案差异枚举授权域
  const rFactsCross = await call(baseUrl, 'GET', `/v1/facts?domain_id=${DOM}`, { token: token9.token });
  await check('R6 跨域 GET /v1/facts → 403 DOMAIN_MISMATCH · 固定文案 · 不含 org/domain 回显', () => {
    expect(rFactsCross, 403, 'DOMAIN_MISMATCH');
    assert.equal(rFactsCross.body.error.message, '该域不在你的授权范围');
    assert.ok(!rFactsCross.body.error.message.includes('u9'), `回执透出 org_id：${rFactsCross.body.error.message}`);
    assert.ok(!rFactsCross.body.error.message.includes(DOM), `回执透出所问 domain_id：${rFactsCross.body.error.message}`);
  });
  const rAdoptMiss = await call(baseUrl, 'POST', '/v1/adopt', { token: token1.token, body: { candidate_id: 'mc_nope' } });
  await check('POST /v1/adopt 未知候选 → 404 ANCHOR_NOT_FOUND（不 2xx）', () => expect(rAdoptMiss, 404, 'ANCHOR_NOT_FOUND'));

  // ── P0-3：handoff / adopt 入参形态闸（附.6.2 P0）──────────────────────────
  //   修前：task_id=123 → 200 落账数字；task_id=[] / {} → 500 INTERNAL（bind SQLite 参数炸）；
  //        summary=[] / dsh_session_id=[] 同族 500；adopt candidate_id=123 → 404 且畸形值原样进日志。
  //   判据：畸形一律 400 INVALID_ARG，不触库不落账；合法字符串形态行为不变。
  console.log('\nP0-3 · handoff / adopt 入参形态闸');
  {
    const ref = 'p03-obj'; // 专用夹具：u1 持有 · assigned v0；submit 去向含 u1，成功路径推到 v1
    mkObject(ref, DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
    const before = qState(ref);
    const hfBefore = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
    const good = { object_ref: ref, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: '形态闸对照', task_id: 't-p03-ok' };
    const post = (patch) => call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: { ...good, ...patch } });
    const cases = [
      ['task_id=123', { task_id: 123 }],
      ['task_id=[]', { task_id: [] }],
      ['task_id={}', { task_id: {} }],
      ['task_id=""', { task_id: '' }],
      ['summary=123', { summary: 123 }],
      ['summary=[]', { summary: [] }],
      ['summary={}', { summary: {} }],
      ['dsh_session_id=[]', { dsh_session_id: [] }],
      ['dsh_session_id=1', { dsh_session_id: 1 }],
      ['dsh_session_id={}', { dsh_session_id: {} }],
    ];
    for (const [label, patch] of cases) {
      const r = await post(patch);
      await check(`handoff ${label} → 400 INVALID_ARG（不 500 · 不落账）`, () => {
        expect(r, 400, 'INVALID_ARG');
        assert.deepEqual(qState(ref), before, `${label}：对象状态被动了`);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, hfBefore, `${label}：handoff_record 落账了`);
      });
    }
    const rAdoptType = await call(baseUrl, 'POST', '/v1/adopt', { token: token1.token, body: { candidate_id: 123 } });
    const rAdoptArr = await call(baseUrl, 'POST', '/v1/adopt', { token: token1.token, body: { candidate_id: [] } });
    await check('adopt candidate_id=123 / [] → 400 INVALID_ARG（不是 404，不进候选查询）', () => {
      expect(rAdoptType, 400, 'INVALID_ARG');
      expect(rAdoptArr, 400, 'INVALID_ARG');
    });
    const rRejectSum = await call(baseUrl, 'POST', '/v1/reject', { token: token1.token, body: { approval_id: 'ap_whatever_p03', reason_code: 'MISSING_DOC', version: 0, summary: 123 } });
    await check('reject summary=123 → 400 INVALID_ARG（形态闸先于域判定）', () => expect(rRejectSum, 400, 'INVALID_ARG'));
    // 合法形态对照：字符串 task_id / dsh_session_id=null 照常 200（证明闸没把正常请求拦掉）
    const rOk = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: { ...good, task_id: 't-p03-str', dsh_session_id: null } });
    await check('handoff task_id 为字符串 · dsh_session_id=null → 200（合法形态不受影响）', () => {
      expect(rOk, 200);
      assert.equal(rOk.body.version, 1, JSON.stringify(rOk.body));
    });

    // ── 同族补闸：形态闸下沉 lib.handoff 入口 + NUL 拒收 ──
    //   修前：to / action_id 传无 toPrimitive 对象 → 500 INTERNAL（lib 模板串 `${to}` 炸）；
    //        task_id / summary / dsh_session_id 含 U+0000 → 200 落账（SQLite length() 在 NUL 处截断，对账漏）；
    //        lib.handoff 直调 task_id=123 → ok=true 落账 "123.0"（闸只在 server 层）；
    //        dsh_session_id="   " 照写 task_link（注释写「当未设」与实现不符）。
    //   判据：对象形态与 NUL 一律 400 INVALID_ARG 且 hf +0；直调 ok=false INVALID_ARG 且 hf +0；
    //        纯空白 dsh_session_id 归未设 → 200 且 task_link 不写该串。
    const tlCount = (sess) => db.prepare('SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = ?').get(sess).n;
    const r2cases = [
      ['to={toString:"u1"}', { to: { toString: 'u1' } }],
      ['action_id={toString:"submit"}', { action_id: { toString: 'submit' } }],
      ['task_id="a\\u0000b"', { task_id: 'a\u0000b' }],
      ['summary="a\\u0000b"', { summary: 'a\u0000b' }],
      ['dsh_session_id="a\\u0000b"', { dsh_session_id: 'a\u0000b' }],
    ];
    r2cases.forEach(([, patch], i) => { mkObject(`p03-r2-${i}`, DOM, 'tech-dev', 'assigned', 0, 'org', 'u1'); });
    for (const [i, [label, patch]] of r2cases.entries()) {
      const ref = `p03-r2-${i}`;
      const st = qState(ref);
      const h0 = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
      const r = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: { ...good, object_ref: ref, task_id: `t-p03-r2-${i}`, ...patch } });
      await check(`handoff ${label} → 400 INVALID_ARG（不 500 · 不落账）`, () => {
        expect(r, 400, 'INVALID_ARG');
        assert.deepEqual(qState(ref), st, `${label}：对象状态被动了`);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, h0, `${label}：handoff_record 落账了`);
      });
    }
    await check('handoff dsh_session_id 含 NUL → task_link 零行', () => {
      assert.equal(tlCount('a\u0000b'), 0, 'NUL 串写进了 task_link');
    });
    // 纯空白 dsh_session_id：归未设 → handoff 照常成功，但不把 "   " 写进 task_link（走 sessionOfTask 回落）
    mkObject('p03-r2-blank', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
    const rBlank = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: { ...good, object_ref: 'p03-r2-blank', task_id: 't-p03-r2-blank', dsh_session_id: '   ' } });
    await check('handoff dsh_session_id="   " → 200 · task_link 不写该串（空白归未设）', () => {
      expect(rBlank, 200);
      assert.equal(tlCount('   '), 0, '纯空白串写进了 task_link');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link WHERE task_id = ?').get('t-p03-r2-blank').n, 0, '空白串回落后仍绑了 task_link');
    });
    // lib.handoff 直调（不经 server）：入口闸须接住非字符串 task_id，不落账
    mkObject('p03-r2-direct', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
    const hDirect = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
    const rDirect = await handoff(db, ontology, { org_id: 'u1', domain_id: DOM, task_id: 123 }, { object_ref: 'p03-r2-direct', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: '直调形态闸' });
    await check('lib.handoff 直调 task_id=123 → ok=false INVALID_ARG · hf +0（闸下沉 lib 入口）', () => {
      assert.equal(rDirect.ok, false, JSON.stringify(rDirect));
      assert.equal(rDirect.error?.code, 'INVALID_ARG', JSON.stringify(rDirect));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, hDirect, '直调落账了');
    });

    // ── 补闸：NUL 闸求值位 + sign/reject 路由 NUL ──
    //   修前：to=[{toString:"u1"}]（数组元素无 toPrimitive）→ 500 INTERNAL——lib 入口 NUL 闸的字符串拼接
    //        先于 SPLIT 判定，数组隐式 toString 遇无 toPrimitive 元素即炸；基线同请求 400 SPLIT_NOT_SUPPORTED。
    //        /v1/sign approval_id="ap_x\u0000y" → 403 DOMAIN_MISMATCH（过 trim 闸直抵 getApproval 查库）；
    //        /v1/reject summary 含 NUL 先过 server 形态闸（再靠 lib 入口闸兜底）。
    //   判据：数组 to 一律先落 SPLIT_NOT_SUPPORTED 且 hf +0；sign/reject 的 approval_id / summary 含 NUL → 400 INVALID_ARG，
    //        approval 行不动（不触库、不落账）。
    mkObject('p03-r3-split', DOM, 'tech-dev', 'assigned', 0, 'org', 'u1');
    const hSplit0 = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
    const rSplitObj = await call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: { ...good, object_ref: 'p03-r3-split', task_id: 't-p03-r3-split', to: [{ toString: 'u1' }] },
    });
    await check('handoff to=[{toString:"u1"}] → 400 SPLIT_NOT_SUPPORTED（NUL 闸在 SPLIT 之后，不 500 · hf +0）', () => {
      expect(rSplitObj, 400, 'SPLIT_NOT_SUPPORTED');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, hSplit0, 'SPLIT 形态落账了');
      assert.deepEqual(qState('p03-r3-split'), { state: 'assigned', version: 0 }, 'SPLIT 形态对象状态被动了');
    });
    const apRow = () => ({ ...db.prepare('SELECT * FROM approval WHERE approval_id = ?').get('ap_orphan_1') });
    const apBefore = apRow();
    const rSignNul = await call(baseUrl, 'POST', '/v1/sign', { token: token1.token, body: { approval_id: 'ap_orphan_1\u0000x', version: 1 } });
    const rRejectNul = await call(baseUrl, 'POST', '/v1/reject', { token: token1.token, body: { approval_id: 'ap_orphan_1\u0000x', version: 1, reason_code: 'MISSING_DOC' } });
    await check('/v1/sign · /v1/reject approval_id 含 NUL → 400 INVALID_ARG · approval 不动（先于 getApproval）', () => {
      expect(rSignNul, 400, 'INVALID_ARG');
      expect(rRejectNul, 400, 'INVALID_ARG');
      assert.deepEqual(apRow(), apBefore, 'approval_id 含 NUL 的 sign/reject 动了 approval 行');
    });
    const rRejectSumNul = await call(baseUrl, 'POST', '/v1/reject', { token: token1.token, body: { approval_id: 'ap_orphan_1', version: 1, reason_code: 'MISSING_DOC', summary: 'a\u0000b' } });
    await check('/v1/reject summary 含 NUL → 400 INVALID_ARG · approval 不动', () => {
      expect(rRejectSumNul, 400, 'INVALID_ARG');
      assert.deepEqual(apRow(), apBefore, 'summary 含 NUL 的 reject 动了 approval 行');
    });

    // ── /v1/card approval_id 含 NUL 过 trim 闸直抵 getApproval 查库 ──
    //   修前（7213772）：403 DOMAIN_MISMATCH · prepare +3（鉴权 2 + getApproval 1）——sign/reject r3 已补闸，card 是独立 if 块漏修。
    //   判据：400 INVALID_ARG · prepare +2（= 纯鉴权，getApproval 未触）· approval 行不动。
    //   计数手法：主 server 句柄 servers[0].db 就地包 prepare（try/finally 还原），不动 serve() 与其他用例。
    //   阳性对照：合法但库内走得到 getApproval 的 id 须 +3 ≥ NUL 路径 +2 ——证明计数器活着、差的那一次就是 getApproval。
    {
      const sdb = servers[0].db; // baseUrl 那台（serve(ontology) 先于 serve(null)）
      const origPrepare = sdb.prepare.bind(sdb);
      let prepareCount = 0;
      sdb.prepare = (sql) => {
        prepareCount++;
        return origPrepare(sql);
      };
      try {
        prepareCount = 0;
        const rCardNul = await call(baseUrl, 'POST', '/v1/card', { token: token1.token, body: { approval_id: 'ap_orphan_1\u0000x', message_title: 't', message_body: 'b' } });
        const cardNulPrepares = prepareCount;
        prepareCount = 0;
        const rCardMiss = await call(baseUrl, 'POST', '/v1/card', { token: token1.token, body: { approval_id: 'ap_no_such_id_r4', message_title: 't', message_body: 'b' } });
        const cardMissPrepares = prepareCount;
        await check('r4 · /v1/card approval_id 含 NUL → 400 INVALID_ARG', () => {
          expect(rCardNul, 400, 'INVALID_ARG');
          assert.equal(rCardNul.body?.error?.message, 'approval_id 含 NUL 字节（U+0000）', 'NUL 文案须与 sign/reject 同款');
        });
        await check('r4 · /v1/card NUL 请求 prepare 数 = 纯鉴权（不触 getApproval）', () => {
          assert.equal(cardMissPrepares, 3, `对照失效：合法不存在 id 应 +3（鉴权 2 + getApproval 1），实得 +${cardMissPrepares}`);
          assert.equal(cardNulPrepares, cardMissPrepares - 1, `NUL 路径应比对照少 1 次 prepare（getApproval），实得 NUL +${cardNulPrepares} / 对照 +${cardMissPrepares}`);
          assert.equal(cardNulPrepares, 2, `NUL 路径 prepare 应 = 纯鉴权 2，实得 +${cardNulPrepares}`);
        });
        await check('r4 · /v1/card NUL 后 approval 表不变', () => {
          assert.deepEqual(apRow(), apBefore, 'approval_id 含 NUL 的 card 动了 approval 行');
        });
      } finally {
        delete sdb.prepare; // 去掉实例覆盖，恢复原型方法（不污染后续用例）
      }
    }
  }

  // ── M3：/v1/precheck（bot 只提示，不落账）────────────────────────────
  console.log('\nM3 · precheck');
  const rPre = await call(baseUrl, 'POST', '/v1/precheck', { token: token1.token, body: { object_ref: 'tech-self' } });
  await check('POST /v1/precheck → 200 · required 数组 · judgement_lines 与 capacity 齐', () => {
    expect(rPre, 200);
    assert.equal(Array.isArray(rPre.body.required), true);
    assert.equal(typeof rPre.body.judgement_lines, 'number');
    assert.equal(rPre.body.capacity, 50);
  });
  // R2-R1-03 回归探针：precheck「跨域已存在 / 不存在」成对断言（此前仅探本域 tech-self 200）
  const rPreCross = await call(baseUrl, 'POST', '/v1/precheck', { token: token1.token, body: { object_ref: 'other-x' } });
  const rPreMiss = await call(baseUrl, 'POST', '/v1/precheck', { token: token1.token, body: { object_ref: 'no-such-ref-x' } });
  await check('precheck 跨域已存在与不存在同码 404 ANCHOR_NOT_FOUND（不泄露存在性）', () => {
    expect(rPreCross, 404, 'ANCHOR_NOT_FOUND');
    expect(rPreMiss, 404, 'ANCHOR_NOT_FOUND');
  });

  // ── RP-13 FIX-01：precheck 带 action_id 语义路回归 ──────────────────────
  // 覆盖：不带 action_id 旧七键严格集 · 合法 action_id 新键齐/分数不外露 · 三键不合 400 ·
  //       三个 fail-closed env 回落（no-bin/no-home/no-tau，stub 未 spawn）· dry-run 假想序。
  // 键集契约：非 dry-run 八新键（rank_id/method/skip_reason/n_semantic/required_semantic/
  //   required_semantic_ids/required_top/stale_ids）；required_ranked 仅 dry-run 出现。
  console.log('\nM3 · precheck action_id 语义路（FIX-01）');
  const PRECHECK_BASE_KEYS = ['ok', 'object_ref', 'domain_id', 'reason_code', 'required', 'judgement_lines', 'capacity'];
  const PRECHECK_NEW_KEYS = ['rank_id', 'method', 'skip_reason', 'n_semantic', 'required_semantic', 'required_semantic_ids', 'required_top', 'stale_ids'];
  const PRECHECK_DRY_KEY = 'required_ranked';
  // 递归扫响应键名：语义路分数（score / score_rrf）不外露到 HTTP 面。
  const assertNoScoreLeak = (body, where) => {
    const leak = [];
    const walk = (v, path) => {
      if (v && typeof v === 'object') {
        for (const [k, val] of Object.entries(v)) {
          if (/score/i.test(k)) leak.push(`${where}.${k}`);
          walk(val, `${where}.${k}`);
        }
      }
    };
    walk(body, where);
    assert.deepEqual(leak, [], `响应外露分数键：${leak.join(', ')}`);
  };

  // 夹具：临时 SKILL.md 三行判据；precheck 经 SOFAGENT_SKILLS_PATH 读到（与默认 .sofagent/SKILL.md 同口径）。
  const precheckFixture = fs.mkdtempSync(path.join(tmp, 'precheck-'));
  const fixtureSkill = path.join(precheckFixture, 'SKILL.md');
  const fixtureLines = [
    '- [RV001] 须补 报销单号与金额字段核对 · approval_id=APR-001 · 2026-01-05',
    '- [RV002] 须补 审批人职务与权限说明 · approval_id=APR-002 · 2026-01-06',
    '- [RV003] 须补 合同份数与骑缝章核验 · approval_id=APR-003 · 2026-01-07',
  ];
  fs.writeFileSync(fixtureSkill, fixtureLines.join('\n') + '\n');
  // 自建夹具对象：tech-dev/assigned（tech-self 经前面交接用例已转 pending_sign，三键口径会错位）。
  db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('fix01-self','${DOM}','tech-dev','assigned',0,'org','u1','${T}')`);
  const fixtureIds = fixtureLines.map((l) => lineSha12(l));
  const staleId = 'stale-id-000000';
  const pFixture = precheck(db, { domain_id: DOM, skills_path: fixtureSkill });

  // stub s1a 脚本：console 以 `node <bin> memory-rank ...` 调起；起步先落 marker 文件。
  // fail-closed 分支 stub 未被 spawn 时 marker 不存在，据此证明未执行。
  // FIX-02：stub-mode sidecar 文件支持 ok（正常）/ exit（rc=7 非零退出）/ hang（挂起等超时）；
  //         模式走文件不透 env（子进程 env 白名单不继承父进程）；正常路径另向 stderr 写一行
  //         15 字段 H6 JSON，并把同一字节落 sidecar 供逐字转写断言。
  const stubBin = path.join(precheckFixture, 'memory-rank-stub.mjs');
  const stubMarker = path.join(precheckFixture, 'stub-ran.marker');
  const stubH6Line = path.join(precheckFixture, 'stub-h6.line');
  const stubModeFile = path.join(precheckFixture, 'stub-mode');
  const stubScript = `
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const dry = argv.includes('--dry-run');
const home = process.env.S1A_HOME || '.';
let mode = 'ok';
try { mode = fs.readFileSync(path.join(home, 'stub-mode'), 'utf8').trim() || 'ok'; } catch { mode = 'ok'; }
fs.writeFileSync(path.join(home, 'stub-ran.marker'), JSON.stringify(argv));
fs.writeFileSync(path.join(home, 'stub-env.json'), JSON.stringify(process.env));
if (mode === 'hang') {
  setTimeout(() => {}, 5000);
} else {
  const body = {
    rank_id: 'rank-fix01-001',
    method: 'noul-rank',
    n_semantic: ${fixtureIds.length + 1},
    dry_run: dry,
    reason: null,
    ids: [${[fixtureIds[2], fixtureIds[0], fixtureIds[1]].map((i) => `'${i}'`).join(',')}, '${staleId}'],
  };
  console.log(JSON.stringify(body));
  const h6 = {
    rank_id: 'rank-fix01-001',
    bot: opt('--bot'),
    tenant: opt('--tenant'),
    task_key: opt('--task-key'),
    method: 'noul-rank',
    corpus: null,
    candidates: ${fixtureIds.length},
    requests: ${fixtureIds.length},
    failures: 0,
    returned: ${fixtureIds.length},
    duration_ms: 1,
    reason: null,
    dup_sha12: 0,
    deadline_hit: false,
    dry_run: dry,
  };
  const line = JSON.stringify(h6) + '\\n';
  fs.writeFileSync(path.join(home, 'stub-h6.line'), line);
  process.stderr.write(line);
  if (mode === 'exit') process.exit(7);
}
`;
  fs.writeFileSync(stubBin, stubScript);

  // env 原值快照：本段所有 env 修改在 finally 恢复，避免污染后续用例。
  const PRECHECK_ENV_KEYS = [
    'SOFAGENT_S1A_BIN',
    'SOFAGENT_S1A_HOME',
    'SOFAGENT_MEMORY_RANK_TAU',
    'SOFAGENT_MEMORY_RANK_DRY_RUN',
    'SOFAGENT_SKILLS_PATH',
    'SOFAGENT_MEMORY_RANK_TIMEOUT_MS',
    'SOFAGENT_S1A_DECIDER_CMD_MEMORY',
    'S1A_CRITERIA_DIR',
    'S1A_DECIDER_CMD',
    'S1A_DECIDER_TIMEOUT_MEMORY_MS',
  ];
  const envSnapshot = PRECHECK_ENV_KEYS.map((k) => [k, process.env[k]]);
  const restorePrecheckEnv = () => {
    for (const [k, v] of envSnapshot) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    // ① 不带 action_id：响应键集合严格等于旧七键，任一新键都不出现。
    await check('FIX-01 不带 action_id：键集合严格等于旧七键 · 不含 rank_id/method/skip_reason/n_semantic/required_semantic/required_semantic_ids/required_top/required_ranked/stale_ids', () => {
      expect(rPre, 200);
      assert.deepEqual(Object.keys(rPre.body).sort(), [...PRECHECK_BASE_KEYS].sort());
      for (const k of [...PRECHECK_NEW_KEYS, PRECHECK_DRY_KEY]) {
        assert.ok(!Object.prototype.hasOwnProperty.call(rPre.body, k), `不应出现新键 ${k}`);
      }
    });

    // ② 合法 action_id（三键命中 transitions）：stub 正常返回，200 含新键，分数不外露。
    process.env.SOFAGENT_SKILLS_PATH = fixtureSkill;
    process.env.SOFAGENT_S1A_BIN = stubBin;
    process.env.SOFAGENT_S1A_HOME = precheckFixture;
    process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
    delete process.env.SOFAGENT_MEMORY_RANK_DRY_RUN;
    delete process.env.SOFAGENT_MEMORY_RANK_TIMEOUT_MS;
    // FIX-03 O-1：父进程预埋禁键与超时键，供子进程 env 白名单隔离断言读取。
    process.env.SOFAGENT_S1A_DECIDER_CMD_MEMORY = stubBin;
    process.env.S1A_CRITERIA_DIR = '/tmp/leak-criteria';
    process.env.S1A_DECIDER_CMD = 'leak-gate-cmd';
    process.env.S1A_DECIDER_TIMEOUT_MEMORY_MS = '4321';
    fs.rmSync(stubMarker, { force: true });
    fs.rmSync(stubH6Line, { force: true });
    fs.rmSync(stubModeFile, { force: true });
    fs.rmSync(path.join(precheckFixture, 'stub-env.json'), { force: true });
    // G1-c：临时捕获进程 stderr（console.error 经 process.stderr.write 落盘），finally 还原。
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let capturedStderr = '';
    process.stderr.write = (chunk, ...rest) => {
      capturedStderr += String(chunk);
      return origStderrWrite(chunk, ...rest);
    };
    let rPreOk;
    try {
      rPreOk = await call(baseUrl, 'POST', '/v1/precheck', {
        token: token1.token,
        body: { object_ref: 'fix01-self', action_id: 'submit' },
      });
    } finally {
      process.stderr.write = origStderrWrite;
    }
    await check('FIX-01 合法 action_id：200 · 八新键齐（required_ranked 仅 dry-run 出现）· method=noul-rank · skip_reason=null · 分数不外露', () => {
      expect(rPreOk, 200);
      assert.deepEqual(Object.keys(rPreOk.body).sort(), [...PRECHECK_BASE_KEYS, ...PRECHECK_NEW_KEYS].sort());
      assert.ok(!Object.prototype.hasOwnProperty.call(rPreOk.body, PRECHECK_DRY_KEY), '非 dry-run 不应带 required_ranked');
      assert.equal(rPreOk.body.method, 'noul-rank');
      assert.equal(rPreOk.body.skip_reason, null);
      assert.equal(typeof rPreOk.body.n_semantic, 'number');
      for (const k of ['required_top', 'stale_ids', 'required_semantic', 'required_semantic_ids']) {
        assert.ok(Array.isArray(rPreOk.body[k]), `${k} 须为数组`);
      }
      assert.equal(rPreOk.body.required_semantic.length, rPreOk.body.required_semantic_ids.length);
      // stale_ids：stub 返回的文件外条目（TOCTOU 丢弃并记日志）
      assert.deepEqual(rPreOk.body.stale_ids, [staleId]);
      // required_top 是规则路三 id 的 RRF 重排：集合恒等（与文件序同集），不保留文件下标序
      assert.deepEqual([...rPreOk.body.required_top].sort(), [...fixtureIds].sort());
      assertNoScoreLeak(rPreOk.body, 'precheck-ok');
      assert.ok(fs.existsSync(stubMarker), '合法路径 stub 应被 spawn（marker 存在）');
      // FIX-08 O-2：stub argv 须带 --object-ref，且其下一项严格等于本次入参 fix01-self（非空）。
      const markerArgv = JSON.parse(fs.readFileSync(stubMarker, 'utf8'));
      const refIdx = markerArgv.indexOf('--object-ref');
      assert.ok(refIdx >= 0, 'stub argv 应含 --object-ref');
      assert.equal(markerArgv[refIdx + 1], 'fix01-self', '--object-ref 下一项须严格等于本次入参 fix01-self（非空）');
    });

    // FIX-03 O-1：子进程 env 走显式白名单——禁键（S1A_CRITERIA_DIR / S1A_DECIDER_CMD）与父进程
    // 所有 SOFAGENT_* 不泄漏进子进程；必含 S1A_HOME / S1A_DECIDER_CMD_MEMORY / PATH 且值正确。
    await check('FIX-03 O-1：子进程 env 白名单隔离 · 禁键/父进程 SOFAGENT_* 不泄漏 · 必含 S1A_HOME/S1A_DECIDER_CMD_MEMORY/PATH 且值正确', () => {
      const envFile = path.join(precheckFixture, 'stub-env.json');
      assert.ok(fs.existsSync(envFile), 'stub env sidecar 应存在');
      const childEnv = JSON.parse(fs.readFileSync(envFile, 'utf8'));
      const childKeys = Object.keys(childEnv);
      // 禁键：判据目录与门控 decider cmd 不得透进子进程
      for (const k of ['S1A_CRITERIA_DIR', 'S1A_DECIDER_CMD']) {
        assert.ok(!childKeys.includes(k), `子进程 env 不应含 ${k}`);
      }
      // 父进程所有 SOFAGENT_* 一律不进子进程（含 BIN / HOME / TAU / TOKEN_SECRET 等）
      for (const k of Object.keys(process.env)) {
        if (k.startsWith('SOFAGENT_')) {
          assert.ok(!childKeys.includes(k), `子进程 env 不应含父进程 ${k}`);
        }
      }
      // 必含键与值
      for (const k of ['S1A_HOME', 'S1A_DECIDER_CMD_MEMORY', 'PATH']) {
        assert.ok(childKeys.includes(k), `子进程 env 应含 ${k}`);
      }
      assert.equal(childEnv.S1A_HOME, precheckFixture);
      assert.equal(childEnv.S1A_DECIDER_CMD_MEMORY, stubBin);
      assert.equal(childEnv.S1A_DECIDER_TIMEOUT_MEMORY_MS, '4321');
    });

    // FIX-02 G1-c：stderr 逐行原样转写 stub 15 字段 H6 行；console 自身 H6 键集严格 12 字段且值与响应一致。
    await check('FIX-02 G1-c：stderr 逐行原样转写 stub 15 字段 H6 · console H6 键集严格 12 字段 · 关键值与响应一致', () => {
      const STUB_H6_KEYS = ['rank_id', 'bot', 'tenant', 'task_key', 'method', 'corpus', 'candidates', 'requests',
        'failures', 'returned', 'duration_ms', 'reason', 'dup_sha12', 'deadline_hit', 'dry_run'];
      const CONSOLE_H6_KEYS = ['rank_id', 'required_before', 'required_after', 'spawn_ms', 'dry_run', 'skip_reason',
        'reason', 'deadline_hit', 'stale_ids', 'n_semantic_only', 'required_semantic_ids', 'n_all'];
      // stub sidecar 即 stub 写入 stderr 的原始字节：断言捕获文本整行逐字包含（不仅解析）。
      assert.ok(fs.existsSync(stubH6Line), 'stub H6 sidecar 应存在');
      const stubLine = fs.readFileSync(stubH6Line, 'utf8').trim();
      assert.ok(stubLine.length > 0, 'stub H6 行非空');
      assert.ok(capturedStderr.includes(stubLine), 'stderr 须逐行原样转写 stub 15 字段 JSON 行（整行逐字）');
      const stubH6 = JSON.parse(stubLine);
      assert.deepEqual(Object.keys(stubH6).sort(), [...STUB_H6_KEYS].sort());
      // console 自身 H6 行：键集合严格等于 12 字段。
      const parsedLines = [];
      for (const l of capturedStderr.split('\n')) {
        const t = l.trim();
        if (!t) continue;
        try { parsedLines.push(JSON.parse(t)); } catch { /* 非 JSON 行已原样转写 */ }
      }
      const consoleH6 = parsedLines.find(
        (j) => Object.keys(j).sort().join(',') === [...CONSOLE_H6_KEYS].sort().join(',')
      );
      assert.ok(consoleH6, '捕获文本中应存在 console 自身 12 字段 H6 行');
      assert.deepEqual(Object.keys(consoleH6).sort(), [...CONSOLE_H6_KEYS].sort());
      assert.ok(typeof consoleH6.rank_id === 'string' && consoleH6.rank_id.length > 0, 'rank_id 非空');
      assert.equal(consoleH6.skip_reason, null);
      assert.equal(consoleH6.dry_run, false);
      assert.equal(consoleH6.stale_ids, 1);
      assert.equal(consoleH6.n_semantic_only, rPreOk.body.required_semantic_ids.length);
      assert.equal(consoleH6.n_all, pFixture.all_ids.length);
      assert.ok(Array.isArray(consoleH6.required_before), 'required_before 为数组');
      assert.ok(Array.isArray(consoleH6.required_after), 'required_after 为数组');
      assert.equal(typeof consoleH6.spawn_ms, 'number');
    });

    // ③ 三键校验不合：approve 不在 tech-dev/assigned 的 transitions → 400 INVALID_ARG，响应无九键。
    const rPreBad = await call(baseUrl, 'POST', '/v1/precheck', {
      token: token1.token,
      body: { object_ref: 'fix01-self', action_id: 'approve' },
    });
    await check('FIX-01 三键校验不合（approve 不命中 tech-dev/assigned transitions）→ 400 INVALID_ARG · 响应无九键', () => {
      expect(rPreBad, 400, 'INVALID_ARG');
      for (const k of [...PRECHECK_NEW_KEYS, PRECHECK_DRY_KEY]) {
        assert.ok(!Object.prototype.hasOwnProperty.call(rPreBad.body, k), `400 响应不应出现 ${k}`);
      }
    });

    // ④ 三个 fail-closed env 回落：BIN / HOME / TAU 任一空串 → 不 spawn，200 · rule-only · required 原序。
    const failClosed = [
      { env: 'SOFAGENT_S1A_BIN', skip: 'no-bin' },
      { env: 'SOFAGENT_S1A_HOME', skip: 'no-home' },
      { env: 'SOFAGENT_MEMORY_RANK_TAU', skip: 'no-tau' },
    ];
    for (const { env, skip } of failClosed) {
      process.env.SOFAGENT_S1A_BIN = stubBin;
      process.env.SOFAGENT_S1A_HOME = precheckFixture;
      process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
      process.env[env] = '';
      fs.rmSync(stubMarker, { force: true });
      const rPreFc = await call(baseUrl, 'POST', '/v1/precheck', {
        token: token1.token,
        body: { object_ref: 'fix01-self', action_id: 'submit' },
      });
      await check(`FIX-01 fail-closed ${skip}：200 · method=rule-only · required 原序不动 · stub 未 spawn`, () => {
        expect(rPreFc, 200);
        assert.equal(rPreFc.body.method, 'rule-only');
        assert.equal(rPreFc.body.skip_reason, skip);
        assert.deepEqual(rPreFc.body.required, pFixture.required);
        assert.ok(!Object.prototype.hasOwnProperty.call(rPreFc.body, PRECHECK_DRY_KEY), 'fail-closed 不带 required_ranked');
        assert.deepEqual(rPreFc.body.required_top, pFixture.ids.slice(0, 5));
        assert.ok(!fs.existsSync(stubMarker), `${skip} 分支 stub 不应被执行（marker 不存在）`);
      });
    }

    // ⑤ dry-run：合法 stub + 三 env，required 不动（规则序），假想序落 required_ranked，rank_id 非空，无 score。
    process.env.SOFAGENT_S1A_BIN = stubBin;
    process.env.SOFAGENT_S1A_HOME = precheckFixture;
    process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
    process.env.SOFAGENT_MEMORY_RANK_DRY_RUN = '1';
    fs.rmSync(stubMarker, { force: true });
    const rPreDry = await call(baseUrl, 'POST', '/v1/precheck', {
      token: token1.token,
      body: { object_ref: 'fix01-self', action_id: 'submit' },
    });
    await check('FIX-01 dry-run：200 · required 原序不动 · required_ranked=stub 假想序（与规则序不同）· rank_id 非空 · 无 score', () => {
      expect(rPreDry, 200);
      assert.deepEqual(rPreDry.body.required, pFixture.required);
      assert.ok(Array.isArray(rPreDry.body.required_ranked), 'dry-run 须带 required_ranked');
      assert.notDeepEqual(rPreDry.body.required_ranked, pFixture.ids, '假想序应与规则序不同');
      assert.ok(typeof rPreDry.body.rank_id === 'string' && rPreDry.body.rank_id.length > 0, 'rank_id 须非空');
      assert.equal(rPreDry.body.method, 'noul-rank');
      assert.equal(rPreDry.body.skip_reason, null);
      assertNoScoreLeak(rPreDry.body, 'precheck-dry');
    });

    // ⑥ FIX-02 G1-a：无本体实例（nullUrl，serve(null)）→ rule-only · skip_reason=no-ontology · required 原序 · stub 未 spawn。
    process.env.SOFAGENT_SKILLS_PATH = fixtureSkill;
    process.env.SOFAGENT_S1A_BIN = stubBin;
    process.env.SOFAGENT_S1A_HOME = precheckFixture;
    process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
    delete process.env.SOFAGENT_MEMORY_RANK_DRY_RUN;
    fs.rmSync(stubMarker, { force: true });
    fs.rmSync(stubH6Line, { force: true });
    const rPreNoOnto = await call(nullUrl, 'POST', '/v1/precheck', {
      token: token1.token,
      body: { object_ref: 'fix01-self', action_id: 'submit' },
    });
    await check('FIX-02 G1-a 无本体：200 · method=rule-only · skip_reason=no-ontology · required/required_top 原序 · 无 required_ranked · stub 未 spawn · 无 score', () => {
      expect(rPreNoOnto, 200);
      assert.equal(rPreNoOnto.body.method, 'rule-only');
      assert.equal(rPreNoOnto.body.skip_reason, 'no-ontology');
      assert.deepEqual(rPreNoOnto.body.required, pFixture.required);
      assert.deepEqual(rPreNoOnto.body.required_top, pFixture.ids.slice(0, 5));
      assert.ok(!Object.prototype.hasOwnProperty.call(rPreNoOnto.body, PRECHECK_DRY_KEY), 'no-ontology 不带 required_ranked');
      assert.ok(!fs.existsSync(stubMarker), 'no-ontology 分支 stub 不应被执行（marker 不存在）');
      assertNoScoreLeak(rPreNoOnto.body, 'precheck-no-ontology');
    });

    // ⑦ FIX-02 G1-b：CLI 非零退出注入（stub-mode=exit，rc=7）→ rule-only · skip_reason=null · 原序不动。
    process.env.SOFAGENT_SKILLS_PATH = fixtureSkill;
    process.env.SOFAGENT_S1A_BIN = stubBin;
    process.env.SOFAGENT_S1A_HOME = precheckFixture;
    process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
    fs.writeFileSync(stubModeFile, 'exit');
    delete process.env.SOFAGENT_MEMORY_RANK_DRY_RUN;
    fs.rmSync(stubMarker, { force: true });
    fs.rmSync(stubH6Line, { force: true });
    const rPreExit = await call(baseUrl, 'POST', '/v1/precheck', {
      token: token1.token,
      body: { object_ref: 'fix01-self', action_id: 'submit' },
    });
    await check('FIX-02 G1-b CLI 非零退出：200 · method=rule-only · skip_reason=null · required/required_top 原序 · 无 required_ranked · 无 score', () => {
      expect(rPreExit, 200);
      assert.equal(rPreExit.body.method, 'rule-only');
      assert.equal(rPreExit.body.skip_reason, null);
      assert.deepEqual(rPreExit.body.required, pFixture.required);
      assert.deepEqual(rPreExit.body.required_top, pFixture.ids.slice(0, 5));
      assert.ok(!Object.prototype.hasOwnProperty.call(rPreExit.body, PRECHECK_DRY_KEY), '退出注入不带 required_ranked');
      assertNoScoreLeak(rPreExit.body, 'precheck-exit');
    });

    // ⑧ FIX-02 G1-b：CLI 超时注入（stub-mode=hang，150ms 超时）→ 200 rule-only · 合理时间返回不挂死 · 原序。
    process.env.SOFAGENT_SKILLS_PATH = fixtureSkill;
    process.env.SOFAGENT_S1A_BIN = stubBin;
    process.env.SOFAGENT_S1A_HOME = precheckFixture;
    process.env.SOFAGENT_MEMORY_RANK_TAU = '0.5';
    fs.writeFileSync(stubModeFile, 'hang');
    process.env.SOFAGENT_MEMORY_RANK_TIMEOUT_MS = '150';
    delete process.env.SOFAGENT_MEMORY_RANK_DRY_RUN;
    fs.rmSync(stubMarker, { force: true });
    fs.rmSync(stubH6Line, { force: true });
    const tHang = Date.now();
    const rPreHang = await call(baseUrl, 'POST', '/v1/precheck', {
      token: token1.token,
      body: { object_ref: 'fix01-self', action_id: 'submit' },
    });
    const hangMs = Date.now() - tHang;
    await check('FIX-02 G1-b CLI 超时：200 · method=rule-only · skip_reason=null · required 原序 · 无 required_ranked · 合理时间内返回不挂死 · 无 score', () => {
      expect(rPreHang, 200);
      assert.equal(rPreHang.body.method, 'rule-only');
      assert.equal(rPreHang.body.skip_reason, null);
      assert.deepEqual(rPreHang.body.required, pFixture.required);
      assert.ok(!Object.prototype.hasOwnProperty.call(rPreHang.body, PRECHECK_DRY_KEY), '超时注入不带 required_ranked');
      assert.ok(hangMs < 5000, `超时用例应在预算内返回（实得 ${hangMs}ms）`);
      assertNoScoreLeak(rPreHang.body, 'precheck-hang');
    });
  } finally {
    restorePrecheckEnv();
    fs.rmSync(precheckFixture, { recursive: true, force: true });
  }

  // ── V1 卡 A：POST /v1/object（建即草稿）──────────────────────────────
  console.log('\n建单 · 建即草稿');
  const rNew = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-a-1', domain_id: DOM, object_type: 'tech-dev', summary: '新建单' },
  });
  await check('A-1 POST /v1/object → 200 · state=draft · version=1 · 持有人=建单人', () => {
    expect(rNew, 200);
    assert.equal(rNew.body.state, 'draft');
    assert.equal(rNew.body.version, 1);
    assert.deepEqual(rNew.body.holder, { kind: 'org', ref: 'u1' });
  });
  const rDup = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-a-1', domain_id: DOM, object_type: 'tech-dev' },
  });
  await check('A-2 重复 object_ref → 409 OBJECT_EXISTS（同名不覆盖）', () => expect(rDup, 409, 'OBJECT_EXISTS'));
  const rCrossCreate = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-a-2', domain_id: OTHER, object_type: 'tech-dev' },
  });
  await check('A-3 跨域建单（u1 只在 dom.tech）→ 403 PERMISSION_DENIED', () => expect(rCrossCreate, 403, 'PERMISSION_DENIED'));
  // R2-R1-01 回归探针：本域凭据对他域已存在 ref 建单 → 404（与不存在同出口），不凭 409/200 差异探测存在性
  const rCrossExists = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'other-x', domain_id: DOM, object_type: 'tech-dev' },
  });
  await check('A-4 跨域已存在 ref 建单 → 404 ANCHOR_NOT_FOUND（409 仅留同域重名）', () =>
    expect(rCrossExists, 404, 'ANCHOR_NOT_FOUND'));
  // R3-建议1 回归探针：入参类型闸——非字符串 object_ref / domain_id / object_type 降 400 INVALID_ARG，不 String() 收敛后落库
  const rNumRef = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 12345, domain_id: DOM, object_type: 'tech-dev' },
  });
  await check('A-5 数字 object_ref → 400 INVALID_ARG（typeof 闸，非字符串不落库）', () =>
    expect(rNumRef, 400, 'INVALID_ARG'));
  const rNumType = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-a-5', domain_id: DOM, object_type: 7 },
  });
  await check('A-5b 数字 object_type → 400 INVALID_ARG（同闸覆盖 domain_id / object_type）', () =>
    expect(rNumType, 400, 'INVALID_ARG'));

  // ── V1 卡 B：task_link 的 HTTP 面 ────────────────────────────────────
  console.log('\ntask_link · 带锚 handoff 落行');
  const rAnchor = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { ...submitBody('bk-anchor', 't-bk-anchor', 'u2'), dsh_session_id: 's-http-bk' },
  });
  const rNoAnchor = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: submitBody('bk-noanchor', 't-bk-noanchor', 'u2'),
  });
  await check('B-1 带锚 handoff → task_link 有行；无锚 handoff → 200 且 task_link 无行', () => {
    expect(rAnchor, 200);
    expect(rNoAnchor, 200);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-http-bk'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE task_id = 't-bk-noanchor'").get().n, 0);
  });

  // A-1b：viewer 也能建单（与 A-1 成对：holder 写死成常量时两条都会红）
  const rViewerCreate = await call(baseUrl, 'POST', '/v1/object', {
    token: token3.token,
    body: { object_ref: 'mk-a-3', domain_id: DOM, object_type: 'tech-dev' },
  });
  await check('A-1b viewer(u3) 建单 → 200 · holder.ref === 建单人 u3', () => {
    expect(rViewerCreate, 200);
    assert.equal(rViewerCreate.body.holder.ref, 'u3', JSON.stringify(rViewerCreate.body.holder));
  });

  // ── POST /v1/object 的 summary 落成单据标题 ─────────────────────────────
  //     此前接口收了 summary 却不落库：卡面与待签列表只剩 `mk-a-1` 这种机器编号。
  //     四态：有 → 落 title 并随 GET 带回；空 / 非字符串 → null；超长 → 截到 120；端到端：待签列表与卡面都带标题。
  console.log('\nTL · 建单 summary → 单据标题');
  const rReadA1 = await call(baseUrl, 'GET', '/v1/object/mk-a-1', { token: token1.token });
  await check('TL-1 建单带 summary → 200 回 title · GET /v1/object 带回同一个 title', () => {
    assert.equal(rNew.body.title, '新建单', `建单回执须带 title：${JSON.stringify(rNew.body).slice(0, 200)}`);
    expect(rReadA1, 200);
    assert.equal(rReadA1.body.title, '新建单');
    assert.equal(db.prepare("SELECT title FROM object_state WHERE object_ref = 'mk-a-1'").get().title, '新建单');
  });
  await check('TL-2 不带 summary / 空白 summary → title 为 null（键在，不存空串）', () => {
    assert.equal(rViewerCreate.body.title, null, '不带 summary 的建单（A-1b）title 应为 null');
    assert.equal('title' in rViewerCreate.body, true, '键须在（调用方不必判 undefined）');
    assert.equal(db.prepare("SELECT title FROM object_state WHERE object_ref = 'mk-a-3'").get().title, null);
  });
  const rBlankTitle = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-tl-blank', domain_id: DOM, object_type: 'tech-dev', summary: '  \n ', note: 1 },
  });
  await check('TL-2b 空白 summary → 建单照成 · title 为 null（不因标题洗空而拒单）', () => {
    expect(rBlankTitle, 200);
    assert.equal(rBlankTitle.body.title, null);
  });
  const rLongTitle = await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: 'mk-tl-long', domain_id: DOM, object_type: 'tech-dev', summary: '长'.repeat(200) },
  });
  await check('TL-3 summary 超 120 码位 → 落库截到 120 · 不加省略号', () => {
    expect(rLongTitle, 200);
    assert.equal([...rLongTitle.body.title].length, 120);
    assert.equal(rLongTitle.body.title.endsWith('…'), false);
    assert.equal(db.prepare("SELECT title FROM object_state WHERE object_ref = 'mk-tl-long'").get().title, '长'.repeat(120));
  });
  // 端到端：带标题建单 → 提交签字 → 待签人（u2）的待签列表与飞书卡都写标题，不写机器编号
  const TL_REF = 'mk-tl-e2e';
  await call(baseUrl, 'POST', '/v1/object', {
    token: token1.token,
    body: { object_ref: TL_REF, domain_id: DOM, object_type: 'tech-dev', summary: '王五的服务器采购申请' },
  });
  const rTlSubmit = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: { ...submitBody(TL_REF, 't-tl-e2e', 'u2'), expected_version: 1 },
  });
  const rTlTodo = await call(baseUrl, 'GET', '/v1/todo', { token: token2.token });
  await check('TL-4 提交签字后，待签人的待签列表带 title（Console「标题」列的数据源）', () => {
    expect(rTlSubmit, 200);
    assert.equal(rTlTodo.status, 200, JSON.stringify(rTlTodo.body));
    const row = (rTlTodo.body.sign ?? []).find((x) => x.object_ref === TL_REF);
    assert.ok(row, `u2 的待签里应有 ${TL_REF}：${JSON.stringify(rTlTodo.body.sign ?? []).slice(0, 200)}`);
    assert.equal(row.title, '王五的服务器采购申请', '待签列表须带 title');
    // 没标题的待签 title 是 null（不是 undefined）：页面回落编号靠这一列判
    const noTitle = (rTlTodo.body.sign ?? []).find((x) => x.title === null);
    assert.ok(noTitle, '库里没标题的待签 title 应为 null（键在）');
  });
  {
    // 假飞书：只看发出去的卡面
    let sent = null;
    const fakeTl = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(req.url).includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-fake-tl' }));
          return;
        }
        sent = JSON.parse(JSON.parse(raw).content);
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_tl_1' } }));
      });
    });
    await new Promise((r) => fakeTl.listen(0, '127.0.0.1', r));
    const fakeGateTl = await startFakeGate();
    process.env.SOFAGENT_EGRESS_GATE_URL = fakeGateTl.url;
    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    process.env.FEISHU_BASE = `http://127.0.0.1:${fakeTl.address().port}`;
    // u2 此前没有飞书映射（夹具只给了 u1）：发卡按 signer 反查收件人，补一行 user_id 形态的映射
    db.prepare("INSERT OR IGNORE INTO identity VALUES ('feishu','ou_tl_u2',?,?,?,NULL)").run(DOM, 'u2', T);
    const tlApproval = pendingOf('t-tl-e2e');
    const rTlCard = await call(baseUrl, 'POST', '/v1/card', { token: token2.token, body: { approval_id: tlApproval.approval_id } });
    await new Promise((r) => fakeTl.close(r));
    await fakeGateTl.close();
    delete process.env.SOFAGENT_EGRESS_GATE_URL;
    delete process.env.FEISHU_BASE;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    await check('TL-5 待签人发卡 → 卡标题「待你签：<类型名> · <单据标题>」· 正文写交件人与说明 · 编号进小字行', () => {
      assert.equal(rTlCard.status, 200, JSON.stringify(rTlCard.body));
      assert.ok(sent, '假飞书应收到一次发消息请求');
      assert.equal(sent.header.title.content, '待你签：技术开发对象（新单） · 王五的服务器采购申请');
      const body = sent.elements[0].text.content;
      assert.match(body, /^\*\*王五的服务器采购申请\*\*/, '正文首行是标题');
      assert.match(body, /【提交内容】来自 甲：t-tl-e2e 提交签字/, '正文写是谁交来的（org_node.name，不是 org_id）、交了什么说明（§3.7 新形）');
      assert.equal(sent.elements.find((e) => e.tag === 'note').elements[0].content, `${TL_REF} · v2 · 本卡只能用一次`, '编号与版本进小字行');
      assert.equal(JSON.stringify(sent.header).includes(TL_REF), false, '标题位不写机器编号');
    });
  }

  // B-2：同一 task 被两个会话抢 → 后来的那个整段回滚（task_link / session_link / version 都不留痕）
  const dupBody = (ref, task, sid) => ({
    object_ref: ref,
    action_id: 'submit',
    to: 'u2',
    verdict: 'pass',
    expected_version: 1,
    summary: `${task} 抢占演示`,
    task_id: task,
    dsh_session_id: sid,
  });
  const rDupA = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: dupBody('bk-dup-a', 't-dup', 's-A') });
  const rDupB = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: dupBody('bk-dup-b', 't-dup', 's-B') });
  await check('B-2 同一 task 被 s-B 抢 → 409 STATE_CONFLICT · s-B 的 task_link/session_link 零行 · 第二对象 version 仍 1', () => {
    expect(rDupA, 200);
    expect(rDupB, 409, 'STATE_CONFLICT');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-B'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_link WHERE dsh_session_id = 's-B'").get().n, 0);
    assert.equal(db.prepare("SELECT version FROM object_state WHERE object_ref = 'bk-dup-b'").get().version, 1);
  });

  // ── D-PRIME：畸形请求行不得带崩进程（D-e'）────────────────────────
  console.log('\nD-PRIME · 畸形请求行');
  const badPort = Number(new URL(baseUrl).port);
  const rawReply = await new Promise((resolve) => {
    const sock = net.connect(badPort, '127.0.0.1', () => sock.write('POST http://[::1 HTTP/1.1\r\nHost: x\r\n\r\n'));
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      sock.destroy();
      resolve(buf);
    });
    sock.on('error', () => resolve(buf));
    setTimeout(() => {
      sock.destroy();
      resolve(buf);
    }, 3000);
  });
  await check("D-PRIME 畸形请求行（POST http://[::1）→ 400 · 进程仍在 · 后续 GET / 仍 200", async () => {
    assert.match(rawReply, /^HTTP\/1\.1 400/, `实得：${JSON.stringify(rawReply.slice(0, 40))}`);
    assert.match(rawReply, /INVALID_ARG/, '应由本进程回 INVALID_ARG（不是被连坐退出）');
    const after = await call(baseUrl, 'GET', '/');
    assert.equal(after.status, 200, '进程没被畸形请求带崩');
  });

  // ── bot 凭据 HTTP 通道（判据 1..4 + 两道附加守卫）──────────────────────
  //    口径：bot 只能推进自己手上（或自己名下 org 持有）的件；凭据的域由 token 钉死；
  //    退役后旧凭据当轮失效（verifyToken 每请求查 bot_binding）；bot 凭据只用于 POST /v1/handoff。
  console.log('\nbot 凭据 · 持件的 HTTP 通道');
  db.exec(`
    INSERT INTO bot_binding VALUES ('bd7','${DOM}','b.retire','u1','active',NULL,'${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('bot-held','${DOM}','tech-dev','assigned',1,'bot','b.triage','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('bot-held2','${DOM}','tech-dev','assigned',1,'bot','b.triage','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('bot-other','${DOM}','tech-dev','assigned',1,'bot','b.u2','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('bot-retire','${DOM}','tech-dev','assigned',1,'bot','b.retire','${T}');
  `);
  const issueBot = (botId, domainId = DOM) => issueBotToken(db, { bot_id: botId, domain_id: domainId });
  const tTriage = issueBot('b.triage');
  const tRetire = issueBot('b.retire');
  const botTok = tTriage.ok ? tTriage.token : 'no-bot-token';
  const retireTok = tRetire.ok ? tRetire.token : 'no-bot-token';
  const botSubmit = (ref, to, task = 't-bot', expectedVersion = 1) => ({
    object_ref: ref,
    action_id: 'submit',
    to,
    verdict: 'pass',
    expected_version: expectedVersion,
    summary: 'bot 提交签字',
    task_id: task,
  });

  const rBotBadTo = await call(baseUrl, 'POST', '/v1/handoff', { token: botTok, body: botSubmit('bot-held', 'nowhere') });
  await check('bot 凭据判据 4 bot 提交到本体未声明的去向 → 404 DOWNSTREAM_NOT_FOUND（加通道不放宽 to）', () =>
    expect(rBotBadTo, 404, 'DOWNSTREAM_NOT_FOUND'));

  const rBotOk = await call(baseUrl, 'POST', '/v1/handoff', { token: botTok, body: botSubmit('bot-held', 'u1') });
  await check('bot 凭据判据 1 bot 提交自己手上的件 → 200 · version 2 · 生成待签（signer=u1）', () => {
    expect(rBotOk, 200);
    assert.equal(rBotOk.body.version, 2, JSON.stringify(rBotOk.body));
    const ap = db
      .prepare("SELECT signer_org_id, outcome FROM approval WHERE target_id = 't-bot' AND kind = 'sign' ORDER BY seq DESC LIMIT 1")
      .get();
    assert.ok(ap, 'submit 应生成一条待签');
    assert.equal(ap.signer_org_id, 'u1');
    assert.equal(ap.outcome, null);
    assert.equal(db.prepare("SELECT holder_kind, holder_ref FROM object_state WHERE object_ref = 'bot-held'").get().holder_ref, 'u1');
  });

  const rBotCross = await call(baseUrl, 'POST', '/v1/handoff', { token: botTok, body: botSubmit('bot-other', 'u1', 't-cross') });
  await check('bot 凭据判据 2 bot A 提交 bot B 持有的件 → 403 PERMISSION_DENIED · 件不动', () => {
    expect(rBotCross, 403, 'PERMISSION_DENIED');
    assert.equal(rBotCross.body.error.message, '件不在你手上');
    assert.equal(db.prepare("SELECT version FROM object_state WHERE object_ref = 'bot-other'").get().version, 1);
  });

  db.prepare("UPDATE bot_binding SET status = 'retired' WHERE bot_id = 'b.retire'").run();
  const hopsBeforeRetire = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  const rRetired = await call(baseUrl, 'POST', '/v1/handoff', { token: retireTok, body: botSubmit('bot-retire', 'u1', 't-retire') });
  await check('bot 凭据判据 3 bot 退役后旧凭据 → 403 PERMISSION_DENIED · 零落账', () => {
    expect(rRetired, 403, 'PERMISSION_DENIED');
    assert.equal(rRetired.body.error.message, 'bot 凭据失效');
    assert.ok(!String(rRetired.body.error.message).includes('retired'), `回执透出状态号：${rRetired.body.error.message}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n, hopsBeforeRetire, '不得落交接');
    assert.equal(db.prepare("SELECT version FROM object_state WHERE object_ref = 'bot-retire'").get().version, 1);
  });

  const rHumanOnBotHeld = await call(baseUrl, 'POST', '/v1/handoff', {
    token: token1.token,
    body: botSubmit('bot-held2', 'u1', 't-human-on-bot'),
  });
  await check('K-1 ③ bot 持件对非主人也关着：u1（signer）提交 holder=b.triage 的件 → 403', () =>
    expect(rHumanOnBotHeld, 403, 'PERMISSION_DENIED'));

  const rBotRead = await call(baseUrl, 'GET', '/v1/object/bot-held2', { token: botTok });
  await check('bot 凭据不得用于读接口 → 403（其余接口仍是人的）', () =>
    expect(rBotRead, 403, 'PERMISSION_DENIED'));

  // ── C1 · 三只读视图域过滤（SOF-R2-01）────────────────────────────────────
  //    此前三视图直接全库扫：单域 token 能读到别域的滞留对象 / 待派发件 / 孤儿会话路径。
  //    判据分三向：① u1（只有 DOM 授权）打三视图，每行回查库里的 domain_id 都必须是 DOM；
  //    ② u9（只有 OTHER 授权）打三视图，每行回查都只能是 OTHER（反向也守，证明不是按域硬编码），且 other-x / s-other-orphan 对其可见；
  //    ③ 空 role_grant 的 token 打三视图 → items:[] / live_sessions:0（fail-closed，不回落全库）。
  //    域归属一律按行主键回查库（object_ref → object_state.domain_id · dsh_session_id → session_link.domain_id · receipt_id → handoff_record.domain_id），
  //    不拿响应 JSON 做子串匹配——holder 形如 "bot:b.triage"、对象名形如 bot-other 都会误伤。
  //    阳性对照（施工时实测）：把 server.mjs 三处 `[...myDomains]` 改成不传参（回退全库扫）→ ① 必红并点名 other-x 的域 dom.other。
  console.log('\nC1 · 三只读视图域过滤');
  const threeViews = ['/v1/stuck', '/v1/running', '/v1/orphans'];
  // 就地补一条 OTHER 域未派发交接：放在前面所有用例之后，不会再被 doctor/重发用例标掉；
  // 这样三视图各自都有一条 OTHER 行可被「回退全库扫」泄漏出来（阳性对照三条视图都该红）。
  db.exec(`
    INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref,
      verdict, reason_code, summary, rule_digest, version_before, version_after, state_before, state_after, dispatched_at, ts)
      VALUES ('rc_other_undispatched', 80, '${OTHER}','t-other','other-run',
        'org','o9','bot','b.triage','pass',NULL,'x','sha:other-undispatched',1,2,'assigned','pending_sign',NULL,'${T}');
    -- R1-02：/v1/running 的聋子假绿面——DOM 域也补一条未派发交接，供 C1-① 断 u1 的 running 非空且逐行回查 = DOM；
    -- 此前前面用例已把 DOM 的未派发行全标掉，C1-① 只查 stuck 非空，running() 回空也能全绿。
    INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref,
      verdict, reason_code, summary, rule_digest, version_before, version_after, state_before, state_after, dispatched_at, ts)
      VALUES ('rc_dom_undispatched', 79, '${DOM}','t-dom-undisp','tech-undisp',
        'bot','b.triage','org','u1','pass',NULL,'x','sha:dom-undispatched',0,1,'assigned','pending_sign',NULL,'${T}');
  `);
  const rowsOf = (p, r) => (p === '/v1/running' ? r.body.undispatched : r.body.items) ?? [];
  /** 每行回查它真实所属的域；回查不到（主键不在库里）记 '?'，同样算错 */
  const domainOfRows = (p, rows) =>
    rows.map((row) => {
      if (p === '/v1/stuck') return db.prepare('SELECT domain_id FROM object_state WHERE object_ref = ?').get(row.object_ref)?.domain_id ?? '?';
      if (p === '/v1/running') return db.prepare('SELECT domain_id FROM handoff_record WHERE receipt_id = ?').get(row.receipt_id)?.domain_id ?? '?';
      return db.prepare('SELECT domain_id FROM session_link WHERE dsh_session_id = ?').get(row.dsh_session_id)?.domain_id ?? '?';
    });
  const c1U1 = {};
  for (const p of threeViews) c1U1[p] = await call(baseUrl, 'GET', p, { token: token1.token });
  await check('C1-① u1（仅 DOM 授权）打三视图：每行回查 domain_id 都 = DOM（零 OTHER 行）· /v1/running 非空', () => {
    const leaked = [];
    for (const p of threeViews) {
      const r = c1U1[p];
      assert.equal(r.status, 200, `${p} → ${r.status}：${JSON.stringify(r.body)}`);
      rowsOf(p, r).forEach((row, i) => {
        const d = domainOfRows(p, [row])[0];
        if (d !== DOM) leaked.push(`${p}[${i}] ${JSON.stringify(row)} → 域 ${d}`);
      });
    }
    assert.deepEqual(leaked, [], `跨域泄漏 ${leaked.length} 行：${leaked.join(' | ')}`);
    // R1-02：running 视图必须真有 DOM 行（空数组即「视图聋了」，逐行域回查的循环会假绿）
    const runRows = rowsOf('/v1/running', c1U1['/v1/running']);
    assert.ok(runRows.length > 0, 'u1 的 /v1/running 不得为空（应含 DOM 未派发交接 rc_dom_undispatched）');
    assert.ok(
      runRows.every((row) => domainOfRows('/v1/running', [row])[0] === DOM),
      `u1 的 /v1/running 混入非 ${DOM} 行：${JSON.stringify(runRows)}`
    );
    assert.ok(runRows.map((x) => x.receipt_id).includes('rc_dom_undispatched'), `u1 的 /v1/running 应含 rc_dom_undispatched，实得 ${JSON.stringify(runRows.map((x) => x.receipt_id))}`);
  });
  await check('C1-① 对照：u1 的 stuck 非空且全 DOM、库内确有 OTHER 行（证明上面那条不是「本来就空」的假绿）', () => {
    const stuckRows = rowsOf('/v1/stuck', c1U1['/v1/stuck']);
    assert.ok(stuckRows.length > 0, 'u1 的 stuck 应有 DOM 行（夹具 holder 非空且 >24h）');
    const stuckDomains = domainOfRows('/v1/stuck', stuckRows);
    assert.ok(
      stuckDomains.every((d) => d === DOM),
      `u1 的 stuck 混入非 ${DOM} 行：${stuckRows.map((x, i) => `${x.object_ref}@${stuckDomains[i]}`).filter((s) => !s.endsWith('@' + DOM)).join(' | ')}`
    );
    const otherStuck = db.prepare("SELECT COUNT(*) AS n FROM object_state WHERE domain_id = ? AND holder_ref IS NOT NULL").get(OTHER).n;
    assert.ok(otherStuck >= 2, `OTHER 域应至少有 other-x / other-run 两条 holder 非空行，实得 ${otherStuck}`);
    const otherOrphan = db.prepare("SELECT COUNT(*) AS n FROM session_link WHERE domain_id = ? AND binding_id IS NULL").get(OTHER).n;
    assert.equal(otherOrphan, 1, 'OTHER 域应有一条孤儿会话 s-other-orphan');
    const otherUndispatched = db.prepare("SELECT COUNT(*) AS n FROM handoff_record WHERE domain_id = ? AND dispatched_at IS NULL").get(OTHER).n;
    assert.equal(otherUndispatched, 1, 'OTHER 域应有一条未派发交接 rc_other_undispatched');
  });
  await check('C1-② u9（仅 OTHER 授权）打三视图：每行回查 domain_id 都 = OTHER（零 DOM 行）· other-x 与 s-other-orphan 对其可见 · running 含 rc_other_undispatched', async () => {
    for (const p of threeViews) {
      const r = await call(baseUrl, 'GET', p, { token: token9.token });
      assert.equal(r.status, 200, `${p} → ${r.status}：${JSON.stringify(r.body)}`);
      const rows = rowsOf(p, r);
      const bad = rows.map((row, i) => [row, domainOfRows(p, [row])[0], i]).filter(([, d]) => d !== OTHER);
      assert.deepEqual(bad, [], `${p} 泄漏非 OTHER 行：${JSON.stringify(bad)}`);
    }
    const stuck9 = await call(baseUrl, 'GET', '/v1/stuck', { token: token9.token });
    const refs9 = rowsOf('/v1/stuck', stuck9).map((x) => x.object_ref);
    assert.ok(refs9.includes('other-x') && refs9.includes('other-run'), `u9 的 stuck 应见 other-x / other-run，实得 ${JSON.stringify(refs9)}`);
    const orph9 = await call(baseUrl, 'GET', '/v1/orphans', { token: token9.token });
    assert.deepEqual(rowsOf('/v1/orphans', orph9).map((x) => x.dsh_session_id), ['s-other-orphan']);
    // R1-02：u9 的 /v1/running 必须含 OTHER 的未派发交接（空即视图聋了），且不得混入 DOM 的那条
    const run9 = await call(baseUrl, 'GET', '/v1/running', { token: token9.token });
    assert.equal(run9.status, 200, JSON.stringify(run9.body));
    const rc9 = rowsOf('/v1/running', run9).map((x) => x.receipt_id);
    assert.ok(rc9.includes('rc_other_undispatched'), `u9 的 /v1/running 应含 rc_other_undispatched，实得 ${JSON.stringify(rc9)}`);
    assert.ok(!rc9.includes('rc_dom_undispatched'), `u9 的 /v1/running 泄漏 DOM 行：${JSON.stringify(rc9)}`);
  });
  await check('C1-③ 空 role_grant token 打三视图 → 200 且 items:[] / undispatched:[] / live_sessions:0（fail-closed 不回落全库）', async () => {
    db.exec(`
      INSERT INTO org_node VALUES ('u0','${DOM}','user','无授权','o1','manual','${T}',NULL);
      INSERT INTO identity VALUES ('manual','u0','${DOM}','u0','${T}',NULL);
    `);
    const token0 = tok('u0');
    assert.equal(token0.ok, true, `签 u0 的 token 失败：${JSON.stringify(token0)}`);
    const s0 = await call(baseUrl, 'GET', '/v1/stuck', { token: token0.token });
    const r0 = await call(baseUrl, 'GET', '/v1/running', { token: token0.token });
    const o0 = await call(baseUrl, 'GET', '/v1/orphans', { token: token0.token });
    assert.equal(s0.status, 200, JSON.stringify(s0.body));
    assert.deepEqual(s0.body.items, []);
    assert.equal(r0.status, 200, JSON.stringify(r0.body));
    assert.deepEqual(r0.body.undispatched, []);
    assert.equal(r0.body.live_sessions, 0);
    assert.equal(o0.status, 200, JSON.stringify(o0.body));
    assert.deepEqual(o0.body.items, []);
  });

  // ── C6 · 畸形百分号编码 + 兜底 INTERNAL 不透 e.message（SOF-R2-06）──────────
  //    raw socket：fetch 会把 `%E0%A4%A` 规范化，必须裸发请求行才能真打到 decodeURIComponent。
  //    关库后打任一接口 → 500 INTERNAL，文案恒「内部错误」，不含驱动异常文本（database is not open / 库路径）。
  console.log('\nC6 · 畸形编码与兜底 INTERNAL');
  const rawHttp = (url, rawPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const sock = net.connect(u.port, u.hostname, () => {
        sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\n${Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join('')}\r\n`);
      });
      let buf = '';
      sock.on('data', (d) => (buf += d.toString('utf8')));
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
  const bodyOf = (text) => {
    const i = text.indexOf('\r\n\r\n');
    return { status: Number(text.split(' ')[1]), body: JSON.parse(text.slice(i + 4) || 'null') };
  };
  await check('C6-① raw GET /v1/object/%E0%A4%A → 400 INVALID_ARG（URIError 被接住，不冒成 500）', async () => {
    const r = bodyOf(await rawHttp(baseUrl, '/v1/object/%E0%A4%A', { authorization: `Bearer ${token1.token}` }));
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'INVALID_ARG');
    assert.equal(r.body.error.retryable, false);
  });
  await check('C6-② raw GET /v1/object/%（裸百分号）→ 400 INVALID_ARG', async () => {
    const r = bodyOf(await rawHttp(baseUrl, '/v1/object/%', { authorization: `Bearer ${token1.token}` }));
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'INVALID_ARG');
  });
  await check('C6-③ 关库后打 /v1/stuck → 500 INTERNAL · 文案恒「内部错误」· 不含 e.message / 库路径 · retryable=false', async () => {
    // 单独起一个 server 持自己的库句柄，关掉它不影响 baseUrl；用完从 servers 摘掉，
    // 否则外层 finally 会再 close 一次已关的句柄（node:sqlite 抛 ERR_INVALID_STATE）。
    const deadUrl = await serve(ontology);
    const dead = servers.pop();
    dead.db.close();
    try {
      const r = await call(deadUrl, 'GET', '/v1/stuck', { token: token1.token });
      assert.equal(r.status, 500, JSON.stringify(r.body));
      assert.equal(r.body.error.code, 'INTERNAL');
      assert.equal(r.body.error.message, '内部错误');
      assert.equal(r.body.error.retryable, false);
      const blob = JSON.stringify(r.body);
      assert.ok(!/database is not open|\.db\b|sqlite|SQLITE/i.test(blob), `兜底回执透了内部文本：${blob}`);
    } finally {
      await new Promise((r) => dead.server.close(r));
    }
  });

  // ── UI ①：Console 页面（public/index.html）的每条 URL 真打一遍 ──────────────
  //    此前页面还在打 /api/*，而服务端对 /api/* 一律回 404「已迁到 /v1/*」——
  //    页面按钮全是死的，而「测试全绿」：因为没有任何判据真打过页面里的 URL。
  //    判据：① 页面里不再出现 /api/ ② 页面里的 URL 集合就是这六条 ③ 每条带 token 真打都不是 404，
  //    且响应含该 URL 的预期键（todo 的 sign/rework · stuck/orphans 的 items · running 的 undispatched）。
  console.log('\nUI ① · Console 页面每条 URL');
  const pageHtml = fs.readFileSync(path.join(REPO, 'apps', 'console', 'public', 'index.html'), 'utf8');
  const pageUrls = [...new Set([...pageHtml.matchAll(/['"`](\/v1\/[A-Za-z0-9_/-]+)/g)].map((m) => m[1]))].sort();
  await check('页面不再打 /api/*（旧前缀服务端一律 404）', () => {
    const stale = [...new Set([...pageHtml.matchAll(/['"`](\/api\/[^'"`]*)/g)].map((m) => m[1]))];
    assert.deepEqual(stale, [], `页面仍在打旧前缀：${stale.join(' · ')}`);
  });
  await check('页面 URL 集合 = {todo, stuck, running, orphans, sign, reject}', () => {
    assert.deepEqual(pageUrls, ['/v1/orphans', '/v1/reject', '/v1/running', '/v1/sign', '/v1/stuck', '/v1/todo']);
  });
  await check('页面每条 URL 带 token 真打：都非 404，且响应含该 URL 的预期键', async () => {
    // 被真打的 URL 一律从页面源码现取（不在这里再抄一份：抄一份就等于页面改了这里也绿）
    const expectedKeys = {
      '/v1/todo': ['sign', 'rework'],
      '/v1/stuck': ['items'],
      '/v1/running': ['undispatched', 'live_sessions'],
      '/v1/orphans': ['items'],
    };
    const readUrls = pageUrls.filter((u) => u !== '/v1/sign' && u !== '/v1/reject');
    assert.deepEqual(readUrls, ['/v1/orphans', '/v1/running', '/v1/stuck', '/v1/todo'], '读接口集合变了就该同批改本判据');
    // /v1/sign 造一张真待签：页面点「签收」走的就是这条 POST（body 只带 approval_id / outcome / version）
    await call(baseUrl, 'POST', '/v1/object', {
      token: token1.token,
      body: { object_ref: 'ui-page-obj', domain_id: DOM, object_type: 'tech-dev' },
    });
    await call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: { ...submitBody('ui-page-obj', 't-ui-page', 'u2'), expected_version: 1 },
    });
    for (const u of readUrls) {
      const r = await call(baseUrl, 'GET', u, { token: token1.token });
      assert.notEqual(r.status, 404, `${u} 仍是 404（页面按钮死）：${JSON.stringify(r.body)}`);
      assert.equal(r.status, 200, `${u} → ${r.status}：${JSON.stringify(r.body)}`);
      for (const k of expectedKeys[u]) {
        assert.ok(k in r.body, `${u} 响应缺 ${k}：${JSON.stringify(r.body)}`);
      }
    }
    // 签字那条：页面登录人（u2）签 u1 交来的单 → 200（若页面仍打 /api/sign，这条 POST 必是 404）
    const apUi = db
      .prepare("SELECT approval_id, version_before FROM approval WHERE target_id = 't-ui-page' AND outcome IS NULL ORDER BY seq DESC LIMIT 1")
      .get();
    assert.ok(apUi, '应有一张待签');
    assert.ok(pageUrls.includes('/v1/sign'), '页面须有签字 URL');
    const rUiSign = await call(baseUrl, 'POST', '/v1/sign', { token: token2.token, body: { approval_id: apUi.approval_id, outcome: 'accept', version: apUi.version_before } });
    assert.notEqual(rUiSign.status, 404, `/v1/sign 仍是 404（签收按钮死）：${JSON.stringify(rUiSign.body)}`);
    assert.equal(rUiSign.status, 200, JSON.stringify(rUiSign.body));
  });

  // ── UI ②：Console 拒绝闭环 + 回执提示保留 ───────────────────────────────
  console.log('\nUI ② · Console 拒绝闭环与回执提示保留');
  await check('UI ②-① 页面源码守卫：sendReject 走 /v1/reject · 零 reload() · doSign/sendReject 向 load() 传回执 · 无 click→load 直绑', () => {
    const sendRejectBlock = pageHtml.match(/async\s+function\s+sendReject\b[\s\S]*?\n\}/);
    assert.ok(sendRejectBlock, 'index.html 缺 sendReject 函数');
    const sendRejectSrc = sendRejectBlock[0];
    assert.match(sendRejectSrc, /if\s*\(\s*!token\(\)\s*\)/, 'sendReject 入口须先检令牌');
    assert.match(sendRejectSrc, /fetch\(\s*['"`]\/v1\/reject['"`]/, 'sendReject 须走 POST /v1/reject');
    assert.doesNotMatch(sendRejectSrc, /\/v1\/sign/, 'sendReject 不得再打 /v1/sign');
    assert.doesNotMatch(sendRejectSrc, /\boutcome\b/, 'sendReject 请求体不得带 outcome');
    assert.match(sendRejectSrc, /item\.object_ref/, 'sendReject 回执须取 item.object_ref（/v1/reject 响应无 object_ref）');
    assert.doesNotMatch(sendRejectSrc, /body\.object_ref/, 'sendReject 不得读不存在的 body.object_ref');
    assert.match(sendRejectSrc, /\bload\(\s*[^)\s]+[^)]*\)/, 'sendReject 成功须向 load(...) 传回执消息');
    assert.match(sendRejectSrc, /catch\s*\([^)]*\)\s*\{[\s\S]*?\.disabled\s*=\s*false/, 'sendReject 的 catch 分支须恢复按钮可用');

    const reloadCalls = pageHtml.match(/\breload\s*\(/g);
    assert.equal(reloadCalls, null, `全文件不得残留未定义的 reload() 调用（命中 ${reloadCalls?.length ?? 0} 处）`);

    const doSignBlock = pageHtml.match(/async\s+function\s+doSign\b[\s\S]*?\n\}/);
    assert.ok(doSignBlock, 'index.html 缺 doSign 函数');
    const doSignSrc = doSignBlock[0];
    assert.match(doSignSrc, /\bload\(\s*[^)\s]+[^)]*\)/, 'doSign 成功须向 load(...) 传回执消息');
    assert.doesNotMatch(doSignSrc, /\bload\(\s*\)/, 'doSign 不得无参调用 load() 覆盖回执');

    const rawClickLoad = pageHtml.match(/addEventListener\(\s*['"]click['"]\s*,\s*load\s*\)/g);
    assert.equal(rawClickLoad, null, '不得直接 addEventListener("click", load) 把 Event 当回执传入');
  });

  await check('UI ②-② 页面拒绝契约真打：POST /v1/reject → 200 · reason_counted · outcome=reject · reason_count 真实落账 · version 为整数', async () => {
    await call(baseUrl, 'POST', '/v1/object', {
      token: token1.token,
      body: { object_ref: 'ui-reject-obj', domain_id: DOM, object_type: 'tech-dev', summary: 'UI 拒绝契约单' },
    });
    await call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: { ...submitBody('ui-reject-obj', 't-ui-reject', 'u2'), expected_version: 1 },
    });
    const rTodoUi = await call(baseUrl, 'GET', '/v1/todo', { token: token2.token });
    assert.equal(rTodoUi.status, 200, JSON.stringify(rTodoUi.body));
    const item = (rTodoUi.body.sign ?? []).find((x) => x.object_ref === 'ui-reject-obj');
    assert.ok(item, `待签列表应含 ui-reject-obj：${JSON.stringify(rTodoUi.body.sign)}`);
    assert.ok(Number.isInteger(item.version), `item.version 应为整数：${JSON.stringify(item)}`);

    const rcBefore = db
      .prepare("SELECT hits, last_seen_at FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'")
      .get(DOM);
    const rUiReject = await call(baseUrl, 'POST', '/v1/reject', {
      token: token2.token,
      body: { approval_id: item.approval_id, reason_code: 'MISSING_DOC', version: item.version },
    });
    assert.equal(rUiReject.status, 200, JSON.stringify(rUiReject.body));
    assert.equal(rUiReject.body.ok, true);
    assert.equal(rUiReject.body.reason_counted, true, JSON.stringify(rUiReject.body));
    assert.ok(
      Number.isInteger(rUiReject.body.reason_hits) && rUiReject.body.reason_hits >= 1,
      `reason_hits 应 >= 1：${JSON.stringify(rUiReject.body)}`
    );
    assert.ok(
      Number.isInteger(rUiReject.body.version),
      `version 应为整数避免渲染 undefined：${JSON.stringify(rUiReject.body)}`
    );
    assert.equal(rUiReject.body.version, item.version + 1);
    const apAfter = db.prepare('SELECT outcome FROM approval WHERE approval_id = ?').get(item.approval_id);
    assert.equal(apAfter?.outcome, 'reject', `approval.outcome 应为 reject：${JSON.stringify(apAfter)}`);

    const rcAfter = db
      .prepare("SELECT hits, last_seen_at FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'")
      .get(DOM);
    assert.ok(rcAfter, 'reason_count 表应有 MISSING_DOC 真实落账');
    if (rUiReject.body.reason_candidate) {
      assert.equal(rcAfter.hits, 0, '攒满成候选后 reason_count.hits 应提出即清零');
      const mc = db
        .prepare('SELECT candidate_id, evidence_json FROM memory_candidate WHERE candidate_id = ?')
        .get(rUiReject.body.reason_candidate.candidate_id);
      assert.ok(mc, 'memory_candidate 应有新候选行');
      assert.equal(JSON.parse(mc.evidence_json).approval_id, item.approval_id, '候选出处应指向本次退回 approval_id');
    } else {
      assert.equal(rcAfter.hits, (rcBefore?.hits ?? 0) + 1, 'reason_count.hits 应递增 1');
    }
  });

  // ── 丙线 preview_readout（0132 已签 · dev-pass 夹具，夹具不充真实读数） ──
  console.log('\n丙线 · preview_readout 只读响应字段');
  const pvSeed = (ref) =>
    db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${ref}', '${DOM}', 'tech-dev', 'assigned', 0, 'org', 'u1', '${T}');`);
  const pvBody = (ref, task, extra = {}) => ({
    object_ref: ref, action_id: 'submit', to: 'u1', verdict: 'pass',
    expected_version: 0, summary: '丙线夹具交接', task_id: task, ...extra,
  });
  await check('丙线 有数据：响应带规范化 preview_readout（top ≤3 · surprise 0–1 · 无权重）', async () => {
    pvSeed('pv-obj-1');
    const r = await call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: pvBody('pv-obj-1', 't-pv-1', {
        preview_readout: { top: ['pending_sign 待签', 'assigned 改派', 'closed 收口'], surprise: 0.42 },
      }),
    });
    expect(r, 200);
    assert.deepEqual(r.body.preview_readout, { top: ['pending_sign 待签', 'assigned 改派', 'closed 收口'], surprise: 0.42 });
    assert.ok(!('weight' in r.body.preview_readout), '回执不得透出权重');
    // 零漂移：回执既有字段不变；action/verdict 不进回执
    assert.equal(r.body.version, 1);
    assert.deepEqual(r.body.next, { queue: 'pending_sign', assignee: 'u1' });
    assert.ok(!('action' in r.body) && !('verdict' in r.body), '回执不得带 action/verdict');
  });
  await check('丙线 无数据：preview_readout 整键省略（不是 null / 空对象）', async () => {
    pvSeed('pv-obj-2');
    const r = await call(baseUrl, 'POST', '/v1/handoff', { token: token1.token, body: pvBody('pv-obj-2', 't-pv-2') });
    expect(r, 200);
    assert.ok(!('preview_readout' in r.body), `无数据不得带 preview_readout：${JSON.stringify(r.body)}`);
  });
  await check('丙线 坏输入 fail-safe：畸形读数整键省略，handoff 仍成功 · 判定/状态不变', async () => {
    const bad = [
      { top: 'not-array', surprise: 0.4 },
      { top: ['a', 'b', 'c', 'd'], surprise: 0.4 },
      { top: ['a', 5], surprise: 0.4 },
      { top: ['a', ''], surprise: 0.4 },
      { top: ['a', 'b'], surprise: NaN },
      { top: ['a', 'b'], surprise: 1.2 },
      { top: ['a', 'b'], surprise: -0.1 },
    ];
    for (let i = 0; i < bad.length; i++) {
      const ref = `pv-obj-b${i}`;
      pvSeed(ref);
      const r = await call(baseUrl, 'POST', '/v1/handoff', {
        token: token1.token,
        body: pvBody(ref, `t-pv-b${i}`, { preview_readout: bad[i] }),
      });
      expect(r, 200);
      assert.ok(!('preview_readout' in r.body), `坏读数不得带键：${JSON.stringify(bad[i])}`);
      assert.equal(r.body.version, 1);
      assert.deepEqual(r.body.next, { queue: 'pending_sign', assignee: 'u1' });
    }
  });
  await check('丙线 展示行口径：共享正本成形，飞书/Console 同一格式', () => {
    const line = formatPreviewReadoutLine({ top: ['待签', '改派'], surprise: 0.1234 });
    assert.equal(line, '预演：下一状态 1) 待签 2) 改派 · 惊讶度 0.12');
    assert.equal(formatPreviewReadoutLine(null), '');
    assert.equal(formatPreviewReadoutLine(undefined), '');
  });
  await check('丙线 Console 页面：preview_line 渲染分支就位；当前无读数源，待签行不下发该行', async () => {
    assert.ok(pageHtml.includes('preview_line'), 'index.html 须读 row.preview_line 渲染预演行');
    assert.ok(pageHtml.includes('preview'), 'index.html 须有预演行样式位');
    const rTodo = await call(baseUrl, 'GET', '/v1/todo', { token: token1.token });
    expect(rTodo, 200);
    for (const row of rTodo.body.sign ?? []) assert.ok(!('preview_line' in row), '无读数源时下发行属越界');
  });

  // ── 正本 reroute(draft→assigned) 端到端闭环：建草稿 → 改派 bot → bot 提交 u1 → u1 可见非自签自 approve ──
  console.log('\n正本 reroute(draft) · 建草稿 → 改派 bot → 非自签自待签');
  await check('正本 reroute(draft→assigned) 端到端：u1 建草稿 → reroute 给 b.triage → bot(t2) submit 给 u1 → u1 读见带 approval_id 的 approve', async () => {
    const DRAFT_REF = 'draft-reroute-e2e';
    const rCreate = await call(baseUrl, 'POST', '/v1/object', {
      token: token1.token,
      body: { object_ref: DRAFT_REF, domain_id: DOM, object_type: 'tech-dev', summary: '草稿改派端到端单' },
    });
    expect(rCreate, 200);
    assert.equal(rCreate.body.state, 'draft');
    assert.equal(rCreate.body.version, 1);

    const rReroute = await call(baseUrl, 'POST', '/v1/handoff', {
      token: token1.token,
      body: {
        object_ref: DRAFT_REF,
        action_id: 'reroute',
        to: 'b.triage',
        verdict: 'pass',
        expected_version: 1,
        summary: '草稿改派给三线处理',
        task_id: 't-draft-reroute',
      },
    });
    expect(rReroute, 200);
    assert.equal(rReroute.body.version, 2, JSON.stringify(rReroute.body));
    assert.deepEqual(qState(DRAFT_REF), { state: 'assigned', version: 2 });
    assert.deepEqual(
      { ...db.prepare('SELECT holder_kind, holder_ref FROM object_state WHERE object_ref = ?').get(DRAFT_REF) },
      { holder_kind: 'bot', holder_ref: 'b.triage' }
    );

    assert.ok(botTok.startsWith('t2.'), `b.triage 票须为 t2 bot 票，实得 ${botTok.slice(0, 6)}`);
    const rBotSub = await call(baseUrl, 'POST', '/v1/handoff', {
      token: botTok,
      body: {
        object_ref: DRAFT_REF,
        action_id: 'submit',
        to: 'u1',
        verdict: 'pass',
        expected_version: 2,
        summary: '三线提交给 u1 签字',
        task_id: 't-draft-reroute',
      },
    });
    expect(rBotSub, 200);
    assert.equal(rBotSub.body.version, 3, JSON.stringify(rBotSub.body));
    assert.deepEqual(qState(DRAFT_REF), { state: 'pending_sign', version: 3 });

    const rReadU1 = await call(baseUrl, 'GET', `/v1/object/${DRAFT_REF}`, { token: token1.token });
    expect(rReadU1, 200);
    assert.equal(rReadU1.body.state, 'pending_sign');
    assert.equal(rReadU1.body.version, 3);
    const approveAct = (rReadU1.body.available_actions ?? []).find((a) => a.action_id === 'approve');
    assert.ok(approveAct, `u1 应可见 approve（非自签自）：${JSON.stringify(rReadU1.body.available_actions)}`);
    assert.ok(typeof approveAct.approval_id === 'string' && approveAct.approval_id.length > 0, `approve 须带 approval_id：${JSON.stringify(approveAct)}`);
    const apDb = pendingOf('t-draft-reroute');
    assert.equal(approveAct.approval_id, apDb?.approval_id, '读接口 approval_id 须与待签表一致');
  });

} finally {
  for (const { server, db: sdb } of servers) {
    await new Promise((r) => server.close(r));
    sdb.close();
  }
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
console.log(
  `末行读数：判据 4·5·6·7·9·10·12·13 + C1·C2·C3·C5·C6·F1·F4·F-A·F-B·N-A·N-B·K-1·K-2·K-3·M2-GATE_DENY·D-PRIME·M3-PRECHECK·M3.5-FACTS-ADOPT·P0-3-形态闸·V1-A-B·B-2·A-1b·UI-URL·UI-发群·UI-拒绝闭环·K-4·K-1b·REROUTE-DRAFT · ${pass} 条通过 · ${fail} 条失败 · token TTL ${TOKEN_TTL_SECONDS} 秒`
);
process.exit(fail === 0 ? 0 : 1);
