// apps/channel-feishu/test/card.mjs · 卡片构建 / 发号 / 下发拒办 / 与回调同源
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/channel-feishu/test/card.mjs
// 自设测试密钥（不读外层环境，不用 ?? 回落）；不碰真凭证：无凭证时必须拒，不 mock。
// 退出码：0 全过 · 1 有红
// 测试态：resolveBase 生产态只收 https://，本件用 http 本机 mock，单跑也须钉 NODE_ENV=test（⑪′ 块内临时切 production 验拒）。
process.env.NODE_ENV ??= 'test';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { openDb, rejectApproval } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { digestParams, createFeishuRouter } from '../src/callback.mjs';
import {
  assertBotInChat,
  buildCard,
  issueNonceRow,
  newNonce,
  patchCardMessage,
  resolveFeishuReceive,
  sendCard,
  sendFeishuCard,
  toFeishuCard,
  toFeishuCardDone,
  toFeishuCardFailed,
  cleanCardText,
  escapeLarkMd,
  CODE_PLAIN,
  codePlain,
  displayNameOf, resolveBase } from '../src/card.mjs';
import { startFakeGate } from './fake-gate.mjs';
import { normalizePreviewReadout, formatPreviewReadoutLine } from '../../bridge/src/preview-readout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');

const KEY = 'm2-card-encrypt-key';
process.env.FEISHU_ENCRYPT_KEY = KEY;
process.env.SOFAGENT_TOKEN_SECRET = 'm2-card-token-secret';
delete process.env.FEISHU_APP_ID;
delete process.env.FEISHU_APP_SECRET;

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-card-'));
const dbFile = path.join(tmp, 'card.db');
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
const FU = 'fu1';
const db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','甲','o1','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('feishu','${FU}','${DOM}','u1','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.triage','o1','active',NULL,'${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('CARD-1','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
  INSERT INTO handoff_record VALUES ('rc_c1', 1, '${DOM}', 't-card', 'CARD-1',
    'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_c1', 1, '${DOM}','sign','task','t-card','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
`);
const approval = {
  approval_id: 'ap_c1',
  object_ref: 'CARD-1',
  version: 1,
  domain_id: DOM,
  signer_org_id: 'u1',
};
const signed = (raw, ts, nonce) =>
  crypto.createHash('sha256').update(`${ts}${nonce}${KEY}`, 'utf8').update(Buffer.from(raw, 'utf8')).digest('hex');

const ontology = loadOntology(ONTOLOGY);

// RP-17 M2：环回假 Gate 兜底放行（dev-pass 桩）；fail-closed / 拦截路径由专门用例切换档位。
const fakeGate = await startFakeGate();
process.env.SOFAGENT_EGRESS_GATE_URL = fakeGate.url;

console.log('\n卡片：载荷形状 · 发号 · 无凭证拒发 · 与回调同源');

try {
  // ① 载荷形状（params 只许两个键）
  const card = buildCard({ object_ref: 'CARD-1', version: 1, actions: [{ action: 'sign', label: '同意' }], nonce: 'nc_shape' });
  await check('buildCard → 五个键齐 · params 只有 {object_ref, expected_version}', () => {
    assert.deepEqual(Object.keys(card).sort(), ['action', 'display', 'expected_version', 'nonce', 'params']);
    assert.deepEqual(Object.keys(card.params).sort(), ['expected_version', 'object_ref']);
    assert.equal(card.action, 'sign');
    assert.equal(card.expected_version, 1);
    assert.equal(card.display.object_ref, 'CARD-1');
  });

  // ② 发号：写 nonce 行，字段齐全，expires_at 默认 NULL
  const c2 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  const issued = issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_c1', card: c2 });
  await check('issueNonceRow → nonce 行六字段齐 · expires_at 默认 NULL', () => {
    assert.equal(issued.ok, true, JSON.stringify(issued));
    const row = db.prepare('SELECT * FROM nonce WHERE nonce = ?').get(c2.nonce);
    assert.equal(row.domain_id, DOM);
    assert.equal(row.approval_id, 'ap_c1');
    assert.equal(row.action, 'sign');
    assert.match(row.params_digest, /^sha256:[0-9a-f]{64}$/);
    assert.ok(row.issued_at);
    assert.equal(row.expires_at, null);
    assert.equal(row.consumed_at, null);
  });

  // ③ 摘要同源：卡片的 params_digest 必须等于 callback 的 digestParams
  await check('card 与 callback 的 digestParams 同源（同一函数算出的值一致）', () => {
    const row = db.prepare('SELECT params_digest FROM nonce WHERE nonce = ?').get(c2.nonce);
    assert.equal(row.params_digest, digestParams(c2));
  });

  // ④ ttl 生效：给了 ttlMs 才有 expires_at（本版不强制时效，只对写了的值判）
  const c3 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  const issuedTtl = issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_c1', card: c3, ttlMs: 60_000 });
  await check('issueNonceRow ttlMs=60000 → expires_at 是未来时刻', () => {
    assert.equal(issuedTtl.ok, true);
    assert.ok(Date.parse(issuedTtl.expires_at) > Date.now());
  });

  // ⑤ 无凭证：拒发且不写 nonce（不 mock、不静默降级）
  const before = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rNoCfg = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('无凭证 sendCard → FEISHU_NOT_CONFIGURED · nonce 行数不变（不 mock 发送）', () => {
    assert.equal(rNoCfg.ok, false);
    assert.equal(rNoCfg.code, 'FEISHU_NOT_CONFIGURED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, before);
  });

  // ⑥ 有凭证但缺 approval → INVALID_ARG（在触网之前拒）
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  const rNoAp = await sendCard({ db, ontology, approval: null, receive_id: FU });
  await check('有凭证但缺 approval → INVALID_ARG（不触网）', () => {
    assert.equal(rNoAp.ok, false);
    assert.equal(rNoAp.code, 'INVALID_ARG');
  });
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;

  // ⑥b Gate fail-closed：拦截 / 不可达 / 未配置 → 不发号、不触飞书（RP-17 M2）
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  fakeGate.deny();
  const nBeforeBlock = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rBlock = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('Gate 返回 block → EGRESS_BLOCKED · 不写 nonce · 不触飞书', () => {
    assert.equal(rBlock.ok, false);
    assert.equal(rBlock.code, 'EGRESS_BLOCKED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeBlock);
  });
  fakeGate.allow();

  fakeGate.setDown(true);
  const nBeforeGateDown = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rGateDown = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('Gate 503 不可用 → EGRESS_BLOCKED · 不写 nonce · 不触飞书', () => {
    assert.equal(rGateDown.ok, false);
    assert.equal(rGateDown.code, 'EGRESS_BLOCKED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeGateDown);
  });
  fakeGate.setDown(false);

  const savedGateUrl = process.env.SOFAGENT_EGRESS_GATE_URL;
  delete process.env.SOFAGENT_EGRESS_GATE_URL;
  const nBeforeNoGate = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rNoGate = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('Gate 未配置 → EGRESS_BLOCKED · 不写 nonce · 不触飞书', () => {
    assert.equal(rNoGate.ok, false);
    assert.equal(rNoGate.code, 'EGRESS_BLOCKED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeNoGate);
  });
  process.env.SOFAGENT_EGRESS_GATE_URL = savedGateUrl;

  // ⑥c Gate 回包脱敏文本为空（strip/summarize）⇒ fail-closed 收口 block，不回退原卡面正文
  fakeGate.allow();
  fakeGate.setText('');
  const nBeforeEmpty = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rEmpty = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('Gate 脱敏文本为空 → EGRESS_BLOCKED · 不写 nonce · 不上行原始正文', () => {
    assert.equal(rEmpty.ok, false);
    assert.equal(rEmpty.code, 'EGRESS_BLOCKED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeEmpty);
  });
  fakeGate.setText(null);

  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;

  // ⑦ 端到端同源：卡片过回调 → 200（形状 / 摘要 / 动作 / 版本四处都对得上才可能签成）
  const c4 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_c1', card: c4 });
  const event = { schema: '2.0', event: { operator: { user_id: FU }, action: { value: c4 } } };
  const raw = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const server = http.createServer(async (req, res) => {
    const handled = await createFeishuRouter({ db, ontology })(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/feishu/callback`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': String(ts),
      'x-lark-request-nonce': 'nc_head',
      'x-lark-signature': signed(raw, ts, 'nc_head'),
    },
    body: raw,
  });
  const body = await res.json();
  await new Promise((r) => server.close(r));
  await check('卡片过回调 → 200 · approval accept（两边摘要同源）', () => {
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(db.prepare("SELECT outcome FROM approval WHERE approval_id = 'ap_c1'").get().outcome, 'accept');
  });

  // ⑨ F-1：发送失败即销号（假飞书：取票成功、发消息 code≠0）
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  const fake = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        String(req.url).includes('tenant_access_token')
          ? { code: 0, tenant_access_token: 't-fake' }
          : { code: 230001, msg: 'receive_id invalid' }
      )
    );
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  process.env.FEISHU_BASE = `http://127.0.0.1:${fake.address().port}`;
  const nBeforeFail = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rSendFail = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('F-1 假飞书 code≠0 → ok:false · 回执无 nonce 键 · nonce 行数不变（已销号）', () => {
    assert.equal(rSendFail.ok, false);
    assert.equal(rSendFail.code, 'FEISHU_SEND_FAILED');
    // R6：上游 body.msg 不进回执；固定文案，不透上游原文
    assert.equal(rSendFail.message, '发卡失败：飞书接口返回错误');
    assert.ok(!rSendFail.message.includes('receive_id invalid'), `回执透出上游 msg：${rSendFail.message}`);
    assert.equal('nonce' in rSendFail, false, `失败回执不得带 nonce：${JSON.stringify(rSendFail)}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeFail);
  });

  // ⑩ F-1：不可达同样销号
  await new Promise((r) => fake.close(r));
  const nBeforeDown = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rDown = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('F-1 飞书不可达 → ok:false · 无 nonce 键 · 行数不变', () => {
    assert.equal(rDown.ok, false);
    assert.equal('nonce' in rDown, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeDown);
  });

  // R7-R6-02：待签单查不到交接记录 → ANCHOR_NOT_FOUND 固定文案，回执不带 approval_id
  const rGhostHop = await sendCard({
    db,
    ontology,
    approval: { approval_id: 'ap_ghost_hop', version: 1, domain_id: DOM, signer_org_id: 'u1' },
    receive_id: FU,
  });
  await check('待签单无交接记录 → ANCHOR_NOT_FOUND · 文案不带 approval_id', () => {
    assert.equal(rGhostHop.ok, false);
    assert.equal(rGhostHop.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rGhostHop.message, '待签单查不到对应交接记录');
    assert.ok(!rGhostHop.message.includes('ap_ghost_hop'), `回执透出 approval_id：${rGhostHop.message}`);
  });

  // ⑪ FEISHU_BASE 只许 http(s)://
  process.env.FEISHU_BASE = 'ftp://evil.example';
  const nBeforeBadBase = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rBadBase = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('FEISHU_BASE 非 http(s) → 拒发 · 不写 nonce', () => {
    assert.equal(rBadBase.ok, false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeBadBase);
  });
  delete process.env.FEISHU_BASE;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;

  // ⑪′ 生产态 FEISHU_BASE=http:// → 拒（明文会把 secret 裸奔到链路）；测试态 / FEISHU_ALLOW_HTTP=1 才放行
  process.env.FEISHU_APP_ID = 'cli_test';
  process.env.FEISHU_APP_SECRET = 'sec_test';
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  process.env.FEISHU_BASE = 'http://plain.example';
  const rPlainProd = await sendCard({ db, ontology, approval, receive_id: FU });
  await check('生产态 FEISHU_BASE=http:// → 拒发（只收 https，不裸奔 secret）', () => {
    assert.equal(rPlainProd.ok, false);
    assert.equal(rPlainProd.code, 'FEISHU_UNREACHABLE');
    // R5-S-3：回执文案固定，不透 resolveBase 底层文本；配置守卫仍在（直接调 resolveBase 仍抛 https 口径）
    assert.equal(rPlainProd.message, '飞书接口暂不可达');
    assert.throws(() => resolveBase(), /只接受 https/);
  });
  process.env.FEISHU_ALLOW_HTTP = '1';
  await check('FEISHU_ALLOW_HTTP=1 → resolveBase 放行 http（本机 mock 显式开闸）', () => {
    assert.equal(resolveBase(), 'http://plain.example');
  });
  delete process.env.FEISHU_ALLOW_HTTP;
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedNodeEnv;
  delete process.env.FEISHU_BASE;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;

  // ⑫ F-3：同 nonce 发号两次 → STATE_CONFLICT（不抛）
  const c5 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  const firstIssue = issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_c1', card: c5 });
  const dupIssue = issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_c1', card: c5 });
  await check('F-3 同 nonce 二次发号 → STATE_CONFLICT（不抛）', () => {
    assert.equal(firstIssue.ok, true);
    assert.equal(dupIssue.ok, false);
    assert.equal(dupIssue.code, 'STATE_CONFLICT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce WHERE nonce = ?').get(c5.nonce).n, 1);
  });

  // ⑬ B：FK 失败不得报成「可重试的撞号」
  const cFk1 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  const nBeforeFk = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
  const rFkDomain = issueNonceRow(db, { domain_id: 'dom.ghost', approval_id: 'ap_c1', card: cFk1 });
  await check('B 域不存在 → ANCHOR_NOT_FOUND（不是 STATE_CONFLICT）· 行数不变 · 文案不带内部 id', () => {
    assert.equal(rFkDomain.ok, false);
    assert.equal(rFkDomain.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rFkDomain.message, '域或审批不存在');
    assert.ok(!rFkDomain.message.includes('dom.ghost'), `回执透出内部 domainId：${rFkDomain.message}`);
    assert.ok(!rFkDomain.message.includes('ap_c1'), `回执透出内部 approvalId：${rFkDomain.message}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeFk);
  });
  const cFk2 = buildCard({ object_ref: 'CARD-1', version: 1, nonce: newNonce() });
  const rFkApproval = issueNonceRow(db, { domain_id: DOM, approval_id: 'ap_ghost', card: cFk2 });
  await check('B 审批不存在 → ANCHOR_NOT_FOUND · 行数不变 · 文案不带内部 id', () => {
    assert.equal(rFkApproval.ok, false);
    assert.equal(rFkApproval.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rFkApproval.message, '域或审批不存在');
    assert.ok(!rFkApproval.message.includes('ap_ghost'), `回执透出内部 approvalId：${rFkApproval.message}`);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeFk);
  });

  // ⑭ E-3：成功路径（假飞书取票 0 + 发消息 0 带 message_id）
  let sentContent = null;
  const okSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (String(req.url).includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-ok' }));
      } else {
        sentContent = JSON.parse(body);
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_ok_1' } }));
      }
    });
  });
  await new Promise((r) => okSrv.listen(0, '127.0.0.1', r));
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  process.env.FEISHU_BASE = `http://127.0.0.1:${okSrv.address().port}`;
  const rSend = await sendCard({ db, ontology, approval, receive_id: FU });
  await new Promise((r) => okSrv.close(r));
  delete process.env.FEISHU_BASE;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  await check('E-3 成功回执带 nonce，且与库行、飞书收到的 content 三者相等', () => {
    assert.equal(rSend.ok, true, JSON.stringify(rSend));
    assert.equal(rSend.message_id, 'om_ok_1');
    assert.ok(rSend.nonce, '成功回执必须带 nonce');
    const row = db
      .prepare("SELECT nonce FROM nonce WHERE nonce = ? AND approval_id = 'ap_c1' AND consumed_at IS NULL")
      .get(rSend.nonce);
    assert.ok(row, '库内应有该 approval 名下未消费的这行 nonce');
    // 飞书收到的 content 须是卡协议壳（config/header/elements），nonce 藏在按钮 value 里
    const sent = JSON.parse(sentContent.content);
    assert.ok(sent.header?.title?.content, '飞书卡片须有 header.title（否则飞书 200621 parse card json err）');
    assert.ok(Array.isArray(sent.elements) && sent.elements.length >= 2, '卡须至少两段：正文 + 按钮');
    const btns = sent.elements.find((e) => e.tag === 'action')?.actions ?? [];
    assert.ok(btns.length >= 1, '卡须带按钮');
    assert.equal(btns[0].value.nonce, rSend.nonce, '飞书收到的按钮 value 里必须就是这枚 nonce');
    // R1-09：发卡成功拿到 message_id 后回填到发出过的 nonce 行（迁移 0005 的 message_id 列）
    const bound = db.prepare('SELECT message_id FROM nonce WHERE nonce = ?').get(rSend.nonce)?.message_id;
    assert.equal(bound, 'om_ok_1', `nonce 行应回填发卡返回的 message_id，实得 ${bound}`);
  });

  // ⑦-b toFeishuCard：内部信封 → 飞书卡协议壳（整包塞按钮 value，nonce 不上屏）
  await check('toFeishuCard → config/header/elements 三键 · 按钮含整包信封', () => {
    const c = buildCard({ object_ref: 'CARD-SHELL', version: 3, nonce: 'nc_shell' });
    const shell = toFeishuCard(c);
    assert.deepEqual(Object.keys(shell).sort(), ['config', 'elements', 'header']);
    assert.match(shell.header.title.content, /CARD-SHELL/);
    const btn = shell.elements.find((e) => e.tag === 'action').actions[0];
    assert.equal(btn.value.nonce, 'nc_shell');
    assert.equal(btn.value.params.object_ref, 'CARD-SHELL');
    assert.equal(btn.value.expected_version, 3);
    assert.ok(!('nonce' in shell.elements[0].text), 'nonce 不得上屏');
  });

  // ⑦-c 丙线预演行（0132 已签 · dev-pass 夹具，夹具不充真实读数）：共享正本成行，坏读数不落 display
  await check('预演行成形：3 项编号 + 惊讶度两位小数；无数据空串', () => {
    assert.equal(
      formatPreviewReadoutLine({ top: ['待签', '改派', '收口'], surprise: 0.42 }),
      '预演：下一状态 1) 待签 2) 改派 3) 收口 · 惊讶度 0.42'
    );
    assert.equal(formatPreviewReadoutLine(null), '');
    assert.equal(formatPreviewReadoutLine(undefined), '');
  });
  await check('飞书卡带预演一行（0132 口径）· 无权重 · 不进摘要信封', () => {
    const c = buildCard({
      object_ref: 'CARD-PV', version: 2, nonce: 'nc_pv',
      previewReadout: { top: ['pending_sign 待签', 'assigned 改派'], surprise: 0.1234 },
    });
    assert.deepEqual(c.display.preview_readout, { top: ['pending_sign 待签', 'assigned 改派'], surprise: 0.1234 });
    const shell = toFeishuCard(c);
    const div = shell.elements.find((e) => e.tag === 'div');
    // 下划线经 lark_md 转义为 &#95;，故按片段断言编号 / 候选 / 惊讶度
    assert.ok(div.text.content.includes('预演：下一状态'));
    assert.ok(div.text.content.includes('1) pending'));
    assert.ok(div.text.content.includes('2) assigned'));
    assert.ok(div.text.content.includes('惊讶度 0.12'));
    assert.ok(!/weight|权重/.test(JSON.stringify(shell)), '卡面不得透出权重');
    // preview_readout 只住 display，不进 params（摘要口径不变）
    assert.deepEqual(Object.keys(c.params).sort(), ['expected_version', 'object_ref']);
  });
  await check('卡无预演读数 → 不出预演行；坏读数不落 display、卡面省略该行', () => {
    const c0 = buildCard({ object_ref: 'CARD-PV0', version: 1, nonce: 'nc_pv0' });
    const shell0 = toFeishuCard(c0);
    assert.ok(!JSON.stringify(shell0).includes('预演：下一状态'), '无读数不得出预演行');
    const cb = buildCard({
      object_ref: 'CARD-PVB', version: 1, nonce: 'nc_pvb',
      previewReadout: { top: ['a', 'b', 'c', 'd'], surprise: 0.5 },
    });
    assert.ok(!('preview_readout' in cb.display), '坏读数不得落 display');
    assert.equal(normalizePreviewReadout({ top: ['a', 'b'], surprise: 2 }), null);
  });

  // ⑫ A：approval 表只有 target_id（task_id），object_ref 在 handoff_record 上。
  //     原生行直传即可，调用方不该手拼 `target_id AS object_ref`。
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  const rawApproval = db.prepare("SELECT * FROM approval WHERE approval_id = 'ap_c1'").get();
  let sentContentNative = null;
  const fakeNative = http.createServer((req, res) => {
    if (!String(req.url).includes('tenant_access_token')) {
      let buf = '';
      req.on('data', (d) => (buf += d));
      req.on('end', () => (sentContentNative = buf));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        String(req.url).includes('tenant_access_token')
          ? { code: 0, tenant_access_token: 't-fake' }
          : { code: 0, data: { message_id: 'om_native_row' } }
      )
    );
  });
  await new Promise((r) => fakeNative.listen(0, '127.0.0.1', r));
  process.env.FEISHU_BASE = `http://127.0.0.1:${fakeNative.address().port}`;
  const rNative = await sendCard({ db, ontology, approval: rawApproval, receive_id: FU });
  await new Promise((r) => fakeNative.close(r));
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  delete process.env.FEISHU_BASE;
  await check('A 入参不手拼：approval 原生行直传 sendCard → ok:true 且卡片带上 handoff_record 的 object_ref', () => {
    assert.equal('object_ref' in rawApproval, false, `approval 表不该有 object_ref 列：${Object.keys(rawApproval).join(',')}`);
    assert.equal(rNative.ok, true, JSON.stringify(rNative));
    assert.equal(rNative.message_id, 'om_native_row');
    assert.ok(String(sentContentNative ?? '').includes('CARD-1'), `卡片 content 应含 object_ref=CARD-1：${sentContentNative}`);
  });

  // ⑭ 同一 org 两行 feishu 身份（user_id 形态 + open_id 形态），取法必须确定
  //    且 receive_id_type 跟着值的形态走——拿 ou_ 的值去 user_id 端点会被飞书拒收。
  const T2 = '2026-12-09T00:00:00.000Z';
  // identity.org_id 有 FK 到 org_node，夹具只建了 o1/u1 ⇒ 先补一个 u3 再插身份行
  db.prepare("INSERT OR IGNORE INTO org_node VALUES ('u3','" + DOM + "','user','丙','o1','manual','" + T + "',NULL)").run();
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','b6fafgac','${DOM2}','u3','2026-12-09T02:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_654d6a87a3ee6e7e6318e05790c5dba4','${DOM2}','u3','2026-12-09T01:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  await check('两行身份 ① （ou_ 的 created_at 更早）→ 取非 ou_ 那行 + user_id', () => {
    const r = resolveFeishuReceive(db, 'u3');
    assert.deepEqual(r, { receive_id: 'b6fafgac', receive_id_type: 'user_id' }, JSON.stringify(r));
  });

  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_654d6a87a3ee6e7e6318e05790c5dba4','${DOM2}','u3','2026-12-09T01:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  await check('两行身份 ② 只有 ou_ 行 → receive_id_type=open_id', () => {
    const r = resolveFeishuReceive(db, 'u3');
    assert.deepEqual(r, { receive_id: 'ou_654d6a87a3ee6e7e6318e05790c5dba4', receive_id_type: 'open_id' }, JSON.stringify(r));
  });

  // ①′ 反序：① 的夹具对 ORDER BY 是盲的——identity 主键是 (im_source, im_userid)，不带 ORDER BY 时 sqlite 走主键
  //    索引按 im_userid 字典序吐行，'b6fafgac' < 'ou_…' ⇒ 先出谁与插入顺序无关，删掉 ORDER BY 也不红。这里让 ou_ 行
  //    先插（rowid 在前）、created_at 更早，非 ou_ 行换一个字典序排在 ou_ 之后的 user_id ⇒ ORDER BY 被删才会取到 ou_ 而红。
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_654d6a87a3ee6e7e6318e05790c5dba4','${DOM2}','u3','2026-12-09T00:30:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','z1b2c3d4','${DOM2}','u3','2026-12-09T03:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  await check('两行身份 ①′ 反序：ou_ 行先插（rowid 在前）且 created_at 更早 → 仍取非 ou_（z1b2c3d4，字典序在 ou_ 之后）', () => {
    const r = resolveFeishuReceive(db, 'u3');
    assert.deepEqual(r, { receive_id: 'z1b2c3d4', receive_id_type: 'user_id' }, JSON.stringify(r));
  });

  // 清回 ② 段结束时的状态：u3 只剩 ou_ 一行（后面 ⑮ 段依赖「只有 ou_ 行」）
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_654d6a87a3ee6e7e6318e05790c5dba4','${DOM2}','u3','2026-12-09T01:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();

  // ①″ 守 ORDER BY 末键 created_at：①′ 里「非 ou_ 优先」与「created_at 更早」同向，CASE 已定取谁，末键零守——只删它 ①′ 不红。
  // 这里两行同为非 ou_（CASE 同值），created_at 与字典序反向：z_early 先插（rowid 在前、created_at 更早）但字典序在 a_late 之后 ⇒
  // 取到谁只由 created_at 决定。删末键 ⇒ 主键索引按字典序吐 a_late ⇒ 红。
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','z_early','${DOM2}','u3','2026-12-09T01:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','a_late','${DOM2}','u3','2026-12-09T09:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  await check('两行身份 ①″ 同形态两行 created_at 与字典序反向 → 取 created_at 更早的 z_early（守 ORDER BY 末键）', () => {
    const r = resolveFeishuReceive(db, 'u3');
    assert.deepEqual(r, { receive_id: 'z_early', receive_id_type: 'user_id' }, JSON.stringify(r));
  });
  // 清回：⑮ 段依赖 u3 只剩 ou_ 一行，这段不能省
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();

  // ①‴ LIKE 通配误判（净收紧）：`LIKE 'ou_%'` 里 `_` 是单字符通配，`ouXuser` 会被当成 open_id 去排序；
  //     这里让 ou_open 更早、ouXuser 更晚——若 SQL 仍用 LIKE，两行 CASE 同为 1，按 created_at 取到 ou_open → 红。
  //     正确口径（substr(im_userid,1,3)='ou_'）只把 ou_open 当 open_id 排后，取到 ouXuser + user_id，与 JS 侧 startsWith 同口径。
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_open','${DOM2}','u3','2026-12-09T00:10:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ouXuser','${DOM2}','u3','2026-12-09T08:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();
  await check('①‴ LIKE 通配：较早 ou_open 与较晚 ouXuser 并存 → 取 { receive_id: ouXuser, receive_id_type: user_id }', () => {
    const r = resolveFeishuReceive(db, 'u3');
    assert.deepEqual(r, { receive_id: 'ouXuser', receive_id_type: 'user_id' }, JSON.stringify(r));
  });
  // 清回：⑮ 段依赖 u3 只剩 ou_ 一行，这段不能省
  db.prepare("DELETE FROM identity WHERE org_id = 'u3'").run();
  db.prepare(
    "INSERT INTO identity VALUES ('feishu','ou_654d6a87a3ee6e7e6318e05790c5dba4','${DOM2}','u3','2026-12-09T01:00:00.000Z',NULL)".replace(/\$\{DOM2\}/g, DOM)
  ).run();

  // ⑮ 发卡 URL 的 receive_id_type 与 body.receive_id 必须同源（不是写死 user_id）
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  let sentUrl = null;
  let sentBody = null;
  const fakeOpenId = http.createServer((req, res) => {
    if (!String(req.url).includes('tenant_access_token')) {
      sentUrl = String(req.url);
      let buf = '';
      req.on('data', (d) => (buf += d));
      req.on('end', () => (sentBody = buf));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        String(req.url).includes('tenant_access_token')
          ? { code: 0, tenant_access_token: 't-fake-open' }
          : { code: 0, data: { message_id: 'om_open_id' } }
      )
    );
  });
  await new Promise((r) => fakeOpenId.listen(0, '127.0.0.1', r));
  process.env.FEISHU_BASE = `http://127.0.0.1:${fakeOpenId.address().port}`;
  const recv = resolveFeishuReceive(db, 'u3');
  const rOpen = await sendCard({
    db,
    ontology,
    approval,
    receive_id: recv.receive_id,
    receive_id_type: recv.receive_id_type,
  });
  await new Promise((r) => fakeOpenId.close(r));
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  delete process.env.FEISHU_BASE;
  await check('两行身份 ③ open_id 形态发卡 → URL 带 receive_id_type=open_id 且 body.receive_id 是 ou_ 值', () => {
    assert.equal(rOpen.ok, true, JSON.stringify(rOpen));
    assert.ok(sentUrl.includes('receive_id_type=open_id'), `URL 应为 open_id：${sentUrl}`);
    assert.equal(JSON.parse(sentBody).receive_id, 'ou_654d6a87a3ee6e7e6318e05790c5dba4');
  });

  // ⑯ buildCard 缺字段即抛（不静默造半张卡）
  await check('buildCard 缺 version → throw', () => {
    assert.throws(() => buildCard({ object_ref: 'CARD-1', nonce: 'nc_x' }));
  });

  // ⑭-b 必红：卡上「拒绝」按钮必须真退回——此前两枚按钮同包 sign 信封，点「拒绝」落的是 accept
  const seqR = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM handoff_record').get().s;
  const apSeqR = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM approval').get().s;
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('CARD-R','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_r1', ${seqR}, '${DOM}', 't-card-r', 'CARD-R',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_r1', ${apSeqR}, '${DOM}','sign','task','t-card-r','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  const apReject = db.prepare("SELECT * FROM approval WHERE approval_id = 'ap_r1'").get();
  let sentReject = null;
  const okSrvR = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (String(req.url).includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-ok' }));
      } else {
        sentReject = JSON.parse(b);
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_r_1' } }));
      }
    });
  });
  await new Promise((r) => okSrvR.listen(0, '127.0.0.1', r));
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  process.env.FEISHU_BASE = `http://127.0.0.1:${okSrvR.address().port}`;
  const rSendR = await sendCard({ db, ontology, approval: apReject, receive_id: FU });
  await new Promise((r) => okSrvR.close(r));
  delete process.env.FEISHU_BASE;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  const btnsR = JSON.parse(sentReject?.content ?? '{}').elements?.find((e) => e.tag === 'action')?.actions ?? [];
  await check('⑭-a 发卡回执带 reject_nonce · 两枚按钮 value 各带自己的 nonce 与 action · 文案是「同意 / 拒绝」', () => {
    assert.equal(rSendR.ok, true, JSON.stringify(rSendR));
    assert.ok(rSendR.reject_nonce, '本体声明了 SIGNER_REJECTED 就该发退回信封');
    assert.equal(btnsR.length, 2, `应有两枚按钮，实得 ${btnsR.length}`);
    assert.equal(btnsR[0].value.action, 'sign');
    assert.equal(btnsR[0].value.nonce, rSendR.nonce);
    assert.equal(btnsR[0].text.content, '同意', '签字按钮文案须是「同意」——「我认」不是审批用语');
    assert.equal(btnsR[1].text.content, '拒绝', '退回按钮文案须是「拒绝」——「不认」不是审批用语');
    assert.equal(btnsR[1].value.action, 'reject', '「拒绝」按钮的 value.action 必须是 reject');
    assert.equal(btnsR[1].value.nonce, rSendR.reject_nonce);
    assert.notEqual(btnsR[0].value.nonce, btnsR[1].value.nonce, '两枚按钮不得共用一枚 nonce');
    // R1-09：同一张卡的两枚 nonce（同意 / 拒绝）回填同一个 message_id（同一消息号，故列上不设唯一）
    for (const n of [rSendR.nonce, rSendR.reject_nonce]) {
      const bound = db.prepare('SELECT message_id FROM nonce WHERE nonce = ?').get(n)?.message_id;
      assert.equal(bound, 'om_r_1', `nonce ${n} 应回填 om_r_1，实得 ${bound}`);
    }
  });
  await check('⑭-b 退回信封 params 仍只两键（拒因不在卡上带）', () => {
    assert.deepEqual(Object.keys(btnsR[1].value.params).sort(), ['expected_version', 'object_ref']);
  });
  // 点「拒绝」：走真回调
  // 点击事件带 open_message_id（被点那张卡的 message_id）——R1-09 起 handleCard 要拿它与 nonce 行的 message_id 比对
  const evR = { schema: '2.0', event: { operator: { user_id: FU }, context: { open_message_id: 'om_r_1' }, action: { value: btnsR[1]?.value } } };
  const rawR = JSON.stringify(evR);
  const tsR = Math.floor(Date.now() / 1000);
  const serverR = http.createServer(async (req, res) => {
    const handled = await createFeishuRouter({ db, ontology })(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((r) => serverR.listen(0, '127.0.0.1', r));
  const resR = await fetch(`http://127.0.0.1:${serverR.address().port}/feishu/callback`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': String(tsR),
      'x-lark-request-nonce': 'nc_head_r',
      'x-lark-signature': signed(rawR, tsR, 'nc_head_r'),
    },
    body: rawR,
  });
  const bodyR = await resR.json();
  await new Promise((r) => serverR.close(r));
  await check('⑭-c 点「拒绝」→ 200 · approval.outcome=reject · reason_code=SIGNER_REJECTED（HEAD 逻辑此处是 accept）', () => {
    assert.equal(resR.status, 200, JSON.stringify(bodyR));
    const row = db.prepare("SELECT outcome, reason_code FROM approval WHERE approval_id = 'ap_r1'").get();
    assert.equal(row.outcome, 'reject', `点「拒绝」落的是 ${row.outcome}`);
    assert.equal(row.reason_code, 'SIGNER_REJECTED');
    // 件回到上一环，版本 +1
    const st = db.prepare("SELECT state, version FROM object_state WHERE object_ref = 'CARD-R'").get();
    assert.equal(st.version, 2);
  });
  await check('⑭-d 点了「拒绝」后「同意」那枚不可再用（approval 已决，sign nonce 即使回传也 400）', () => {
    const used = db.prepare('SELECT COUNT(*) AS n FROM nonce WHERE approval_id = ? AND consumed_at IS NOT NULL').get('ap_r1').n;
    assert.equal(used, 1, `已消费 nonce 数应为 1（只点了一枚），实得 ${used}`);
    const evAgain = { schema: '2.0', event: { operator: { user_id: FU }, context: { open_message_id: 'om_r_1' }, action: { value: btnsR[0].value } } };
    const rawAgain = JSON.stringify(evAgain);
    const tsAgain = Math.floor(Date.now() / 1000);
    return (async () => {
      const srv = http.createServer(async (req, res) => {
        const handled = await createFeishuRouter({ db, ontology })(req, res);
        if (!handled) {
          res.writeHead(404);
          res.end('{}');
        }
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const resAgain = await fetch(`http://127.0.0.1:${srv.address().port}/feishu/callback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lark-request-timestamp': String(tsAgain),
          'x-lark-request-nonce': 'nc_head_r2',
          'x-lark-signature': signed(rawAgain, tsAgain, 'nc_head_r2'),
        },
        body: rawAgain,
      });
      const bodyAgain = await resAgain.json();
      await new Promise((r) => srv.close(r));
      assert.notEqual(resAgain.status, 200, `已决后再用 sign nonce 不得 200，实得 ${resAgain.status} ${JSON.stringify(bodyAgain)}`);
      assert.ok(['INVALID_ARG', 'STATE_CONFLICT'].includes(bodyAgain.code), `拒因应是已决/版本过期之一，实得 ${bodyAgain.code}`);
      assert.equal(db.prepare("SELECT outcome FROM approval WHERE approval_id = 'ap_r1'").get().outcome, 'reject');
    })();
  });
  // ⑮ 拒因闭集闸：用一张未决 approval 测（已决的会先命中「已决」）
  const seqRC = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM handoff_record').get().s;
  const apSeqRC = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM approval').get().s;
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('CARD-RC','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_rc1', ${seqRC}, '${DOM}', 't-card-rc', 'CARD-RC',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_rc1', ${apSeqRC}, '${DOM}','sign','task','t-card-rc','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  const ctxRC = { org_id: 'u1', domain_id: DOM, task_id: 't-card-rc' };
  const badR1 = await rejectApproval(db, ontology, ctxRC, { approval_id: 'ap_rc1', reason_code: 'NOT_IN_ONTOLOGY', expected_version: 1 });
  await check('⑮-a reason_code 不在本体闭集 → INVALID_ARG · approval 未决（此前任意串都能入账）', () => {
    assert.equal(badR1.ok, false);
    assert.equal(badR1.error.code, 'INVALID_ARG');
    assert.match(badR1.error.message, /闭集/);
    assert.equal(db.prepare("SELECT outcome FROM approval WHERE approval_id = 'ap_rc1'").get().outcome, null);
  });
  const badR2 = await rejectApproval(db, ontology, ctxRC, { approval_id: 'ap_rc1', reason_code: 'lower case', expected_version: 1 });
  await check('⑮-b reason_code 形态不符（小写+空格）→ INVALID_ARG', () => {
    assert.equal(badR2.ok, false);
    assert.equal(badR2.error.code, 'INVALID_ARG');
    assert.match(badR2.error.message, /形态/);
  });
  const noOntology = await rejectApproval(db, { reject_reasons: [] }, ctxRC, { approval_id: 'ap_rc1', reason_code: 'MISSING_DOC', expected_version: 1 });
  await check('⑮-c 本体未声明 reject_reasons → fail-closed 拒', () => {
    assert.equal(noOntology.ok, false);
    assert.match(noOntology.error.message, /未声明/);
  });
  const goodR = await rejectApproval(db, ontology, ctxRC, { approval_id: 'ap_rc1', reason_code: 'MISSING_DOC', expected_version: 1 });
  await check('⑮-d 闭集内合法码不误伤 → 退回成功且 reason_code 落原值', () => {
    assert.equal(goodR.ok, true, JSON.stringify(goodR));
    assert.equal(db.prepare("SELECT reason_code FROM approval WHERE approval_id = 'ap_rc1'").get().reason_code, 'MISSING_DOC');
  });
  // ⑯ 本体没声明 SIGNER_REJECTED → 不出「拒绝」按钮（不出点了必拒的按钮）
  const shellNoReject = toFeishuCard(buildCard({ object_ref: 'CARD-X', version: 1, actions: [{ action: 'sign', label: '同意' }, { action: 'reject', label: '拒绝' }], nonce: 'nc_x' }));
  await check('⑯ 无退回信封时卡上只剩「同意」一枚按钮（兜底文案同改）', () => {
    const b = shellNoReject.elements.find((e) => e.tag === 'action').actions;
    assert.equal(b.length, 1);
    assert.equal(b[0].value.action, 'sign');
    assert.equal(b[0].text.content, '同意');
    // 兜底按钮文案由 toFeishuCard 自带：调用方不给 actions 时也不得再出「我认」
    const fallback = toFeishuCard(buildCard({ object_ref: 'CARD-X', version: 1, actions: [], nonce: 'nc_x' }));
    const fb = fallback.elements.find((e) => e.tag === 'action').actions;
    assert.equal(fb.length, 1);
    assert.equal(fb[0].value.action, 'sign');
    assert.equal(fb[0].text.content, '同意', '兜底按钮文案须是「同意」');
    // 缺料回落编号——无标题时标题是编号本身，版本号挪到小字行，标题不再带「（v1）」
    assert.equal(fallback.header.title.content, '待你签：CARD-X', '缺料时标题回落编号（旧口径「待签：CARD-X（v1）」不再用）');
  });
  // ⑰ nonce 互换：sign nonce 配 reject 信封 / reject nonce 配 sign 信封 → 都 400，两枚都不消费
  const seqSW = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM handoff_record').get().s;
  const apSeqSW = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM approval').get().s;
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('CARD-SW','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_sw1', ${seqSW}, '${DOM}', 't-card-sw', 'CARD-SW',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_sw1', ${apSeqSW}, '${DOM}','sign','task','t-card-sw','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  const apSwap = db.prepare("SELECT * FROM approval WHERE approval_id = 'ap_sw1'").get();
  const okSrvSW = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(String(req.url).includes('tenant_access_token') ? { code: 0, tenant_access_token: 't-ok' } : { code: 0, data: { message_id: 'om_sw' } }));
    });
  });
  await new Promise((r) => okSrvSW.listen(0, '127.0.0.1', r));
  process.env.FEISHU_APP_ID = 'app-id-for-test';
  process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
  process.env.FEISHU_BASE = `http://127.0.0.1:${okSrvSW.address().port}`;
  const sentSW = await sendCard({ db, ontology, approval: apSwap, receive_id: FU });
  await new Promise((r) => okSrvSW.close(r));
  delete process.env.FEISHU_BASE;
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  const postCb = async (value, tag, messageId = 'om_sw') => {
    const raw = JSON.stringify({ schema: '2.0', event: { operator: { user_id: FU }, context: { open_message_id: messageId }, action: { value } } });
    const ts = Math.floor(Date.now() / 1000);
    const srv = http.createServer(async (req, res) => {
      const handled = await createFeishuRouter({ db, ontology })(req, res);
      if (!handled) { res.writeHead(404); res.end('{}'); }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/feishu/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': String(ts), 'x-lark-request-nonce': tag, 'x-lark-signature': signed(raw, ts, tag) },
      body: raw,
    });
    const body = await res.json();
    await new Promise((r) => srv.close(r));
    return { status: res.status, body };
  };
  const signEnv = { action: 'sign', params: { object_ref: 'CARD-SW', expected_version: 1 }, expected_version: 1, nonce: sentSW.nonce };
  const rejEnv = { action: 'reject', params: { object_ref: 'CARD-SW', expected_version: 1 }, expected_version: 1, nonce: sentSW.reject_nonce };
  // 互换：sign 的 nonce 配 reject 的壳；reject 的 nonce 配 sign 的壳
  const swap1 = await postCb({ ...rejEnv, nonce: sentSW.nonce }, 'nc_sw1');
  const swap2 = await postCb({ ...signEnv, nonce: sentSW.reject_nonce }, 'nc_sw2');
  await check('⑰-a nonce 互换（sign nonce 配 reject 壳 / reject nonce 配 sign 壳）→ 均 400 INVALID_ARG「action 与卡片不符」', () => {
    assert.equal(swap1.status, 400, JSON.stringify(swap1));
    assert.equal(swap1.body.code, 'INVALID_ARG');
    assert.match(swap1.body.msg ?? swap1.body.message ?? '', /action|卡片/);
    assert.equal(swap2.status, 400, JSON.stringify(swap2));
    assert.equal(swap2.body.code, 'INVALID_ARG');
  });
  await check('⑰-b 互换失败后两枚 nonce 都未消费 · approval 未决（可再用正确的信封点）', async () => {
    const used = db.prepare("SELECT COUNT(*) AS n FROM nonce WHERE approval_id = 'ap_sw1' AND consumed_at IS NOT NULL").get().n;
    assert.equal(used, 0, `互换不应消费任何一枚，实得已消费 ${used}`);
    assert.equal(db.prepare("SELECT outcome FROM approval WHERE approval_id = 'ap_sw1'").get().outcome, null);
    const okClick = await postCb(rejEnv, 'nc_sw3');
    assert.equal(okClick.status, 200, JSON.stringify(okClick));
    assert.equal(db.prepare("SELECT outcome, reason_code FROM approval WHERE approval_id = 'ap_sw1'").get().reason_code, 'SIGNER_REJECTED');
  });
  // ⑱ R1 回归：action 大小写/脏值 · approval_id 不匹配 · digest 篡改 → 全 400 且 sign nonce 不消费；之后合法点击仍可签成
  await check('⑱ 四锁对脏 action / 错 approval / 篡 digest 全拒且不消费 · 合法点击仍签成', async () => {
    const seqP = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM handoff_record').get().s;
    const apSeqP = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM approval').get().s;
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('CARD-P','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_p1', ${seqP}, '${DOM}', 't-card-p', 'CARD-P',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_p1', ${apSeqP}, '${DOM}','sign','task','t-card-p','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    const apP = db.prepare("SELECT * FROM approval WHERE approval_id = 'ap_p1'").get();
    const okSrvP = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(String(req.url).includes('tenant_access_token') ? { code: 0, tenant_access_token: 't-ok' } : { code: 0, data: { message_id: 'om_p' } })); }); });
    await new Promise((r) => okSrvP.listen(0, '127.0.0.1', r));
    process.env.FEISHU_APP_ID = 'app-id-for-test'; process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    process.env.FEISHU_BASE = `http://127.0.0.1:${okSrvP.address().port}`;
    const sentP = await sendCard({ db, ontology, approval: apP, receive_id: FU });
    await new Promise((r) => okSrvP.close(r));
    delete process.env.FEISHU_BASE; delete process.env.FEISHU_APP_ID; delete process.env.FEISHU_APP_SECRET;
    const envP = (over) => ({ action: 'sign', params: { object_ref: 'CARD-P', expected_version: 1 }, expected_version: 1, nonce: sentP.nonce, ...over });
    const results = [];
    const t = async (tag, value, expStatus, expCode) => {
      const r = await postCb(value, 'nc_p_' + results.length, 'om_p');
      const consumed = db.prepare('SELECT consumed_at FROM nonce WHERE nonce = ?').get(sentP.nonce)?.consumed_at;
      results.push({ tag, status: r.status, code: r.body?.code, consumed });
      assert.equal(r.status, expStatus, `${tag}：${JSON.stringify(r.body)}`);
      assert.equal(r.body?.code, expCode, tag);
      assert.equal(consumed, null, `${tag}：sign nonce 不应被消费`);
    };
    await t('action_REJECT_大写', envP({ action: 'REJECT' }), 400, 'INVALID_ARG');
    await t('action_Sign', envP({ action: 'Sign' }), 400, 'INVALID_ARG');
    await t('action_空串', envP({ action: '' }), 400, 'INVALID_ARG');
    await t('action_null', envP({ action: null }), 400, 'INVALID_ARG');
    await t('action_数组', envP({ action: ['sign'] }), 400, 'INVALID_ARG');
    await t('approval_不匹配', envP({ approval_id: 'ap_OTHER' }), 400, 'INVALID_ARG');
    await t('digest_篡改_params', envP({ params: { object_ref: 'CARD-P', expected_version: 2 } }), 400, 'INVALID_ARG');
    // 合法点击（多余键不入摘要，但信封本身合法）须仍能签成——证明上面 8 条没有误消费
    const okP = await postCb(envP({}), 'nc_p_ok', 'om_p');
    assert.equal(okP.status, 200, JSON.stringify(okP));
    assert.equal(okP.body.result.state, 'closed');
    assert.equal(results.length, 7);
    for (const x of results) { assert.equal(x.status, 400, x.tag); assert.equal(x.code, 'INVALID_ARG', x.tag); assert.equal(x.consumed, null, x.tag); }
  });
  // ㉕ patchCardMessage 走 PATCH …/messages/<id>，body.content 必须是 JSON **串**
  //     （飞书要字符串，嵌套对象会被拒）；无凭证按既有码拒，且不触网、不 mock。
  {
    const seen = [];
    let patchReply = null;
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', (d) => (buf += d));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(req.url).includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-patch' }));
        } else {
          seen.push({ method: req.method, url: String(req.url), body: buf });
          res.end(patchReply ?? JSON.stringify({ code: 0, data: { message_id: 'om_done_1' } }));
        }
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    process.env.FEISHU_BASE = `http://127.0.0.1:${srv.address().port}`;
    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    const rPatched = await patchCardMessage({
      message_id: 'om_done_1',
      card: toFeishuCardDone({ object_ref: 'CARD-1', version: 2, outcome: 'accept', by: 'u1' }),
    });
    // R6：改卡面上游 code≠0 → FEISHU_PATCH_FAILED · 固定文案，不透上游 msg
    patchReply = JSON.stringify({ code: 12345, msg: 'card content invalid' });
    const rPatchFail = await patchCardMessage({
      message_id: 'om_done_1',
      card: toFeishuCardDone({ object_ref: 'CARD-1', version: 2, outcome: 'accept', by: 'u1' }),
    });
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    const seenBeforeNoCfg = seen.length;
    const rNoCfg = await patchCardMessage({ message_id: 'om_done_1', card: { elements: [] } });
    await new Promise((x) => srv.close(x));
    delete process.env.FEISHU_BASE;
    await check('㉕ patchCardMessage → PATCH …/messages/<id> · body.content 是 JSON 串 · 无凭证拒且不触网；R6 上游 code≠0 固定文案不透 msg', () => {
      assert.equal(rPatched.ok, true, JSON.stringify(rPatched));
      assert.ok(seen.length >= 1, '成功 PATCH 必须触网');
      assert.equal(seen[0].method, 'PATCH');
      assert.ok(seen[0].url.endsWith('/open-apis/im/v1/messages/om_done_1'), seen[0].url);
      const sent = JSON.parse(seen[0].body);
      assert.equal(typeof sent.content, 'string', 'content 必须是 JSON 串');
      // 现口径：标题回落编号（「已同意：<标题>」，无标题回落编号），版本号挪小字行
      assert.match(sent.content, /已同意：CARD-1/, '结果态标题须是「已同意」（「已签」含义模糊）');
      assert.doesNotMatch(sent.content, /已认可|已签：|已退回/, '审批文案不得残留旧词');
      assert.equal(rPatchFail.ok, false, JSON.stringify(rPatchFail));
      assert.equal(rPatchFail.code, 'FEISHU_PATCH_FAILED');
      assert.equal(rPatchFail.message, '改卡面失败：飞书接口返回错误');
      assert.ok(!rPatchFail.message.includes('card content invalid'), `回执透出上游 msg：${rPatchFail.message}`);
      assert.equal(rNoCfg.ok, false);
      assert.equal(rNoCfg.code, 'FEISHU_NOT_CONFIGURED');
      assert.equal(seen.length, seenBeforeNoCfg, '无凭证时不得发 PATCH');
    });
  }

  // ── 卡面说人话 ─────────────────────────────────────────────
  // 背景：所有者真机看到 `待签：ticket#FIX06B（v3）`——机器编号直接怼给人，普通人看不懂。
  // 口径：标题位给「标题」（没标题回落编号）；类型 / 编号 / 版本 / 错误码挪小字行。
  // 上屏文本一律先 cleanCardText（去换行与控制字符 · trim · 120 码位截断；不做 NFKC——不改写人写的标点）；
  // lark_md 正文再过 escapeLarkMd 转实体；header.title 是 plain_text 不渲染 markdown，故只清洗不转义。

  console.log('\n卡面说人话（清洗 · 转义 · 人话码表 · 三构造器回落 · 旧信封兼容）');

  // ㉖ 清洗与转义
  await check('㉖-a cleanCardText：换行与控制字符（C0 / DEL / C1 / U+2028/2029）剔除 · trim · 不改写人写的标点', () => {
    assert.equal(cleanCardText('甲\n乙\r\n丙'), '甲乙丙');
    assert.equal(cleanCardText('a\u0000b\u007fc\u0085d\u2028e\u2029f'), 'abcdef');
    assert.equal(cleanCardText('a\tb'), 'ab');
    assert.equal(cleanCardText('  甲  '), '甲');
    // 显示层不做 NFKC：归一会把「（新单）」「，」「：」换成半角，人写的标题不该在最后一跳被改标点
    // （NFKC 是单据标题落库时的口径，见 apps/bridge/src/lib.mjs createObject）
    assert.equal(cleanCardText('技术开发（新单），甲：乙'), '技术开发（新单），甲：乙');
    assert.equal(cleanCardText('ＡＢ'), 'ＡＢ');
  });
  await check('㉖-b cleanCardText：非 string 一律回空串（不抛 · 不出「undefined」）· 去空白后为空回空串', () => {
    assert.equal(cleanCardText(null), '');
    assert.equal(cleanCardText(undefined), '');
    assert.equal(cleanCardText(123), '');
    assert.equal(cleanCardText({}), '');
    assert.equal(cleanCardText('  \n '), '');
  });
  await check('㉖-c cleanCardText：按码位截到 120 加「…」（emoji 不被切成半个）· 恰 120 不动', () => {
    assert.equal([...cleanCardText('字'.repeat(120))].length, 120);
    assert.equal(cleanCardText('字'.repeat(120)).includes('…'), false);
    assert.equal([...cleanCardText('字'.repeat(121))].length, 121);
    assert.ok(cleanCardText('字'.repeat(121)).endsWith('…'));
    const emoji = cleanCardText('😀'.repeat(130));
    assert.equal([...emoji].length, 121, `按码位应 121，实得 ${[...emoji].length}`);
    assert.equal(emoji.isWellFormed(), true, '不得出现孤立代理');
  });
  await check('㉖-d escapeLarkMd：`*` `_` `~` `[` `]` `<` `>` 转实体 · 普通文本原样 · 换行与控制字符先剔除', () => {
    assert.equal(escapeLarkMd('a*b_c~d[e]f<g>h'), 'a&#42;b&#95;c&sim;d&#91;e&#93;f&#60;g&#62;h');
    assert.equal(escapeLarkMd('你好，世界 2026'), '你好，世界 2026');
    assert.equal(escapeLarkMd('*加粗*\n<b>坏</b>\u0000'), '&#42;加粗&#42;&#60;b&#62;坏&#60;/b&#62;');
    assert.equal(escapeLarkMd(null), '');
    assert.equal(escapeLarkMd(''), '');
  });

  // 人话码表：点击后能到卡面的码给一句人能懂的话；未收录回落码本身（不抛 · 不 undefined）
  await check('㉖-e CODE_PLAIN：卡面可达的码都收录人话 · 未收录回落码本身', () => {
    for (const code of ['STATE_CONFLICT', 'ANCHOR_NOT_FOUND', 'INVALID_ARG', 'PERMISSION_DENIED', 'DOMAIN_MISMATCH', 'CARD_MISMATCH', 'SELF_APPROVAL', 'ONTOLOGY_NOT_SET', 'GATE_UNAVAILABLE', 'GATE_DENY', 'DOWNSTREAM_NOT_FOUND', 'IDENTITY_NOT_MAPPED', 'INTERNAL']) {
      assert.equal(typeof CODE_PLAIN[code], 'string', `码 ${code} 应收录人话`);
      assert.ok(CODE_PLAIN[code].length >= 4, `码 ${code} 的人话太短，不像给人看的`);
      assert.match(CODE_PLAIN[code], /[\u4e00-\u9fff]/, `码 ${code} 的人话须是中文`);
    }
    assert.equal(codePlain('BRAND_NEW_CODE'), 'BRAND_NEW_CODE');
    assert.equal(codePlain(''), '');
    assert.equal(codePlain(null), '');
    assert.equal(codePlain(undefined), '');
  });
  // R23/R22-1：GATE_UNAVAILABLE 仅显式 true 判瞬时；false 与一切非布尔（null/'false'/0/undefined）按不可重试保守处理
  await check('㉖-g codePlain GATE_UNAVAILABLE 按 retryable 分流：仅 true 瞬时 · 其余（false/非布尔/缺省）稳定无重试暗示', () => {
    for (const bad of [false, null, 'false', 0, undefined]) {
      assert.equal(codePlain('GATE_UNAVAILABLE', bad), '审批检查服务暂时连不上', JSON.stringify(bad));
      assert.ok(!codePlain('GATE_UNAVAILABLE', bad).includes('请稍后重试'), `非可重试取值 ${JSON.stringify(bad)} 不得带重试暗示`);
    }
    assert.equal(codePlain('GATE_UNAVAILABLE', true), '审批检查服务暂时连不上，请稍后重试');
    const stableCard = toFeishuCardFailed({ object_ref: 'X-1', version: 2, code: 'GATE_UNAVAILABLE', message: '门控服务不可达', retryable: false });
    assert.match(stableCard.elements[0].text.content, /审批检查服务暂时连不上/);
    assert.ok(!stableCard.elements[0].text.content.includes('请稍后重试'), '稳定故障卡面不得带重试暗示');
    const retryCard = toFeishuCardFailed({ object_ref: 'X-1', version: 2, code: 'GATE_UNAVAILABLE', message: '门控服务不可达，请稍后重试', retryable: true });
    assert.ok(retryCard.elements[0].text.content.includes('请稍后重试'));
  });
  // R23/R22-2：INTERNAL 标不可重试，卡面译本去重试暗示
  await check('㉖-h codePlain INTERNAL 译本无「请稍后重试」', () => {
    assert.equal(codePlain('INTERNAL'), '系统出了点问题');
    assert.ok(!codePlain('INTERNAL').includes('请稍后重试'));
  });
  await check('㉖-f codePlain 不落原型：`constructor` / `__proto__` / `toString` 当未收录，不抛', () => {
    assert.equal(codePlain('constructor'), 'constructor');
    assert.equal(codePlain('__proto__'), '__proto__');
    assert.equal(codePlain('toString'), 'toString');
    assert.equal(codePlain('hasOwnProperty'), 'hasOwnProperty');
  });

  // 人和 bot 的显示名：人取 org_node.name（退役也显示——名字是历史事实），查不到回落 org_id；
  // bot 没有名字列，不发明，原样显示 bot_id。不改 identity.mjs（身份判定与显示名是两回事）。
  db.prepare("INSERT OR IGNORE INTO org_node VALUES ('u8','" + DOM + "','user','在册人','o1','manual','" + T + "',NULL)").run();
  db.prepare("INSERT OR IGNORE INTO org_node VALUES ('u9','" + DOM + "','user','退役人','o1','manual','" + T + "','2026-12-05T00:00:00Z')").run();
  await check('㉖-g displayNameOf：在册与退役都显示人名 · 查不到回落 org_id · bot 原样回 bot_id · 无 db 不抛', () => {
    assert.equal(displayNameOf(db, 'org', 'u8'), '在册人');
    assert.equal(displayNameOf(db, 'org', 'u9'), '退役人', '退役的人也要显示名字');
    assert.equal(displayNameOf(db, 'org', 'u-ghost'), 'u-ghost', '查不到回落 org_id');
    assert.equal(displayNameOf(db, 'org', 'u1'), '甲', '夹具 u1 名为「甲」');
    assert.equal(displayNameOf(db, 'bot', 'b.triage'), 'b.triage', 'bot 不发明名字');
    assert.equal(displayNameOf(db, 'org', ''), '', '空 ref 回空串');
    assert.equal(displayNameOf(null, 'org', 'u1'), 'u1', '没有 db 时回落 org_id');
    assert.equal(displayNameOf(null, 'bot', 'b.x'), 'b.x');
  });

  // ㉗ 待签卡 toFeishuCard
  await check('㉗-a 待签卡有料：标题「待你签：<类型名> · <标题>」· 正文写来由 · 编号版本进小字行 · nonce 不上屏', () => {
    const c = buildCard({ object_ref: 'ticket#FIX06B', version: 3, nonce: 'nc_secret_t1', title: '张三的差旅报销', typeName: '技术开发对象（新单）', submitterName: 'b.triage', note: '发票齐全，请审批' });
    const shell = toFeishuCard(c);
    assert.equal(shell.header.title.content, '待你签：技术开发对象（新单） · 张三的差旅报销');
    assert.equal(shell.header.title.content, '待你签：技术开发对象（新单） · 张三的差旅报销', '全角括号不得被归一成半角');
    assert.equal(shell.elements[0].tag, 'div');
    assert.equal(shell.elements[0].text.tag, 'lark_md');
    const body = shell.elements[0].text.content;
    assert.doesNotMatch(body, /nonce 已绑定/, '「nonce 已绑定」是内部术语，不得上屏');
    assert.match(body, /张三的差旅报销/);
    assert.match(body, /b\.triage/, '正文须写是谁交来的');
    assert.match(body, /发票齐全，请审批/, '正文须带交接说明');
    // 只看展示位（正文 + 小字行）：nonce 藏在按钮 value 里随卡走，那是信封本体，不算上屏
    const shown = [body, JSON.stringify(shell.elements.filter((e) => e.tag !== 'action'))].join('\n');
    assert.equal(shown.includes('nc_secret_t1'), false, 'nonce 是秘密，不得出现在卡面展示位');
    const note = shell.elements.find((e) => e.tag === 'note');
    assert.ok(note, '编号与版本应放小字行（note 组件）');
    assert.equal(note.elements[0].tag, 'plain_text');
    assert.equal(note.elements[0].content, 'ticket#FIX06B · v3 · 本卡只能用一次', '编号与版本进小字行（§3.7 新卡面：小字行带「本卡只能用一次」）');
    assert.deepEqual(shell.elements.map((e) => e.tag), ['div', 'action', 'note'], '三段：正文 · 按钮 · 小字行');
  });
  await check('㉗-b 待签卡缺料：无标题回落编号 · 有标题无类型名只用标题 · 缺标题时类型名挪小字行', () => {
    const noTitle = toFeishuCard(buildCard({ object_ref: 'CARD-NO', version: 2, nonce: 'nc_t2' }));
    assert.equal(noTitle.header.title.content, '待你签：CARD-NO', '无标题回落编号');
    assert.equal(noTitle.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-NO · v2 · 本卡只能用一次', '编号与版本进小字行');
    const noType = toFeishuCard(buildCard({ object_ref: 'CARD-NT', version: 1, nonce: 'nc_t3', title: '只有标题' }));
    assert.equal(noType.header.title.content, '待你签：只有标题', '有标题没类型名：标题位就是标题');
    // 标题位规则唯一：有标题用标题，没标题回落编号。缺标题时类型名不拼进标题，挪小字行。
    const typeOnly = toFeishuCard(buildCard({ object_ref: 'CARD-NT', version: 1, nonce: 'nc_t3', title: '  \n ', typeName: '类' }));
    assert.equal(typeOnly.header.title.content, '待你签：CARD-NT', '标题洗完为空视同无标题：回落编号');
    assert.equal(typeOnly.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-NT · v1 · 类 · 本卡只能用一次', '缺标题时类型名挪小字行');
    const bothBlank = toFeishuCard(buildCard({ object_ref: 'CARD-NT', version: 1, nonce: 'nc_t3', title: '  \n ', typeName: ' ' }));
    assert.equal(bothBlank.header.title.content, '待你签：CARD-NT', '两样都空回落编号');
    assert.equal(bothBlank.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-NT · v1 · 本卡只能用一次', '无类型名时小字行不带空段');
  });
  await check('㉗-c 待签卡清洗与转义：标题（plain_text）去换行与控制字符但保留 `*` `<`；正文（lark_md）实体化', () => {
    const shell = toFeishuCard(buildCard({ object_ref: 'CARD-E', version: 1, nonce: 'nc_t4', title: '*加粗*<b>伪</b>\n换行\u0000', note: '<i>说明</i>*x*' }));
    assert.equal(shell.header.title.content, '待你签：*加粗*<b>伪</b>换行', 'plain_text 不渲染 markdown：只清洗，不转义');
    const body = shell.elements[0].text.content;
    assert.match(body, /&#60;i&#62;说明&#60;\/i&#62;&#42;x&#42;/, 'lark_md 正文须实体化');
    assert.doesNotMatch(body, /<i>/, '正文不得残留可渲染的标签');
    // 正文首行（`**${escapeLarkMd(title)}**`）：此前只守了 note 的实体化，标题这一行没有断言——
    // 实测把它换成 cleanCardText 后整件仍全绿（「测试绿了 ≠ 功能对了」）。
    assert.match(body, /&#42;/, '正文首行的标题须把 `*` 实体化（否则飞书当粗斜体吃掉）');
    assert.match(body, /&#60;/, '正文首行的标题须把 `<` 实体化（否则飞书当标签吃掉）');
    assert.doesNotMatch(body, /<b>/, '正文（含首行标题）不得残留可渲染的标签');
  });
  await check('㉗-d 待签卡超长标题：标题位截到 120 码位加「…」· 正文说明同样有上限', () => {
    const shell = toFeishuCard(buildCard({ object_ref: 'CARD-L', version: 1, nonce: 'nc_t5', title: '长'.repeat(200), note: '注'.repeat(300) }));
    const t = shell.header.title.content;
    // 标题位上限 120 码位：留 120 个原字再加「…」，共 121（与 cleanCardText 同口径）
    assert.equal([...t].length, [...'待你签：'].length + 121, `应截到 120 个原字加「…」，实得 ${[...t].length - 4}`);
    assert.ok(t.endsWith('…'));
    assert.equal(t.includes('长'.repeat(121)), false, '不得超出 120 个原字');
    // 有类型名前缀时前缀也占标题位：整条标题位仍不超上限（不是「标题先截短、再接类型名」）
    const withType = toFeishuCard(buildCard({ object_ref: 'CARD-L', version: 1, nonce: 'nc_t5', title: '长'.repeat(200), typeName: '类型' }));
    assert.equal([...withType.header.title.content].length, [...'待你签：'].length + 121, '带类型名前缀也整体截');
    assert.ok(withType.header.title.content.startsWith('待你签：类型 · 长'));
    const body = shell.elements[0].text.content;
    assert.equal(body.includes('注'.repeat(121)), false, '正文说明超长须截断');
    assert.match(body, /…/);
  });
  await check('㉗-e 旧信封兼容：没有新 display 键的旧卡（发卡时塞进按钮的整包）仍渲染成待签卡', () => {
    const legacy = { action: 'sign', params: { object_ref: 'OLD-1', expected_version: 1 }, expected_version: 1, nonce: 'nc_old', display: { object_ref: 'OLD-1', version: 1, actions: [{ action: 'sign', label: '同意' }] } };
    const shell = toFeishuCard(legacy);
    assert.deepEqual(Object.keys(shell).sort(), ['config', 'elements', 'header']);
    assert.equal(shell.header.title.content, '待你签：OLD-1');
    assert.equal(shell.elements[0].tag, 'div');
    assert.equal(shell.elements.find((e) => e.tag === 'action').actions[0].value.nonce, 'nc_old');
    assert.match(shell.elements.find((e) => e.tag === 'note').elements[0].content, /OLD-1/);
    // 只有 display、没有 params 的残信封也能渲染（编号取自 display）
    assert.match(toFeishuCard({ display: { object_ref: 'P-1', version: 9 } }).header.title.content, /P-1/);
  });
  await check('㉗-f buildCard：信封仍五键 · params 仍只两键 · display 料不入摘要 · 缺料不塞空键', () => {
    const a = buildCard({ object_ref: 'CARD-D', version: 1, nonce: 'nc_d1', title: '标题甲', typeName: '类型', submitterName: '甲', note: '说明' });
    const b = buildCard({ object_ref: 'CARD-D', version: 1, nonce: 'nc_d1', title: '标题乙' });
    const bare = buildCard({ object_ref: 'CARD-D', version: 1, nonce: 'nc_d1' });
    assert.deepEqual(Object.keys(a).sort(), ['action', 'display', 'expected_version', 'nonce', 'params'], '信封仍是五键');
    assert.deepEqual(Object.keys(a.params).sort(), ['expected_version', 'object_ref'], 'params 仍只两键');
    assert.deepEqual(Object.keys(bare.display), ['object_ref', 'version', 'actions'], '缺料时 display 形状与旧信封一字不差');
    assert.equal(a.display.title, '标题甲');
    assert.equal(a.display.type_name, '类型');
    assert.equal(a.display.submitter_name, '甲');
    assert.equal(a.display.note, '说明');
    assert.equal(digestParams(a), digestParams(b), 'display 的料不参与摘要——改标题不影响验签口径');
  });

  // ㉘ 结果卡 toFeishuCardDone
  await check('㉘-a 结果卡有料：标题「已同意：<标题>」· 正文「已同意 · 操作人 <人名>。」· 编号版本进小字行 · 无按钮', () => {
    const done = toFeishuCardDone({ object_ref: 'CARD-1', version: 2, outcome: 'accept', by: 'u1', title: '张三的差旅报销', operatorName: '甲' });
    assert.equal(done.header.title.content, '已同意：张三的差旅报销');
    assert.equal(done.header.template, 'green');
    assert.equal(done.elements[0].text.content, '已同意 · 操作人 甲。');
    const note = done.elements.find((e) => e.tag === 'note');
    assert.equal(note.elements[0].content, 'CARD-1 · v2', '编号与版本进小字行');
    assert.ok(!(done.elements ?? []).some((e) => e.tag === 'action'), '结果卡不得带按钮');
  });
  await check('㉘-b 结果卡缺料：回落编号 · 操作人回落 org_id · 无操作人不写空「操作人」· 拒绝仍红', () => {
    const rej = toFeishuCardDone({ object_ref: 'CARD-2', version: 3, outcome: 'reject', by: 'u7' });
    assert.equal(rej.header.title.content, '已拒绝：CARD-2');
    assert.equal(rej.elements[0].text.content, '已拒绝 · 操作人 u7。');
    assert.equal(rej.header.template, 'red');
    assert.equal(toFeishuCardDone({ object_ref: 'CARD-2', version: 3, outcome: 'accept' }).elements[0].text.content, '已同意。');
    assert.equal(toFeishuCardDone({ object_ref: 'CARD-2', version: 3, outcome: 'accept', operatorName: '  ' }).elements[0].text.content, '已同意。', '操作人洗完为空视同没有');
  });
  await check('㉘-c 结果卡清洗：标题保留 `*` 但去换行 · 正文操作人实体化 · 超长标题截断', () => {
    const done = toFeishuCardDone({ object_ref: 'X', version: 1, outcome: 'accept', by: 'u1', title: '*a*[b]\n', operatorName: '<甲>*乙*' });
    assert.equal(done.header.title.content, '已同意：*a*[b]');
    assert.equal(done.elements[0].text.content, '已同意 · 操作人 &#60;甲&#62;&#42;乙&#42;。');
    const long = toFeishuCardDone({ object_ref: 'X', version: 1, outcome: 'accept', title: '长'.repeat(200) });
    assert.equal([...long.header.title.content].length, [...'已同意：'].length + 121, '120 个原字加「…」');
    assert.ok(long.header.title.content.endsWith('…'));
  });

  // ㉙ 未通过卡 toFeishuCardFailed
  await check('㉙-a 未通过卡有料：标题「这张卡办不了：<标题>」· 正文「原因：<人话>」· 错误码与内核原话进小字行', () => {
    const failed = toFeishuCardFailed({ object_ref: 'CARD-1', version: 2, code: 'STATE_CONFLICT', message: '版本过期：期望 2，当前 3', title: '张三的差旅报销' });
    assert.equal(failed.header.title.content, '这张卡办不了：张三的差旅报销');
    assert.equal(failed.header.template, 'grey');
    const body = failed.elements[0].text.content;
    assert.match(body, /^原因：这张卡对不上现在这一版/, `正文须以「原因：<人话>」开头：${body}`);
    assert.doesNotMatch(body, /STATE_CONFLICT/, '错误码不得留在正文——挪小字行');
    const note = failed.elements.find((e) => e.tag === 'note');
    assert.equal(note.elements[0].content, 'CARD-1 · v2 · STATE_CONFLICT', '错误码进小字行，排障要用但不该是人读到的第一句');
    assert.match(body, /版本过期：期望 2，当前 3/, '内核原话照给（不替人改写），放正文第二行');
    assert.ok(!(failed.elements ?? []).some((e) => e.tag === 'action'), '未通过卡不得带按钮');
  });
  await check('㉙-b 未通过卡缺料：回落编号 · 未收录码回落码本身 · 无版本不写 vNaN · 无 message 只有人话', () => {
    const failed = toFeishuCardFailed({ object_ref: 'X-9', version: null, code: 'BRAND_NEW_CODE', message: '新码' });
    assert.equal(failed.header.title.content, '这张卡办不了：X-9');
    // 未收录的码回落码本身。它在 lark_md 里，`_` 须转实体（否则飞书当斜体吃掉），渲染后仍是原码——
    // 判据把实体还原回去比对，不要求原始串里裸着下划线。
    const rendered = failed.elements[0].text.content.split('\n')[0].replace(/&#(\d+);|&sim;/g, (m) => (m === '&sim;' ? '~' : String.fromCodePoint(Number(m.slice(2, -1)))));
    assert.equal(rendered, '原因：BRAND_NEW_CODE', '未收录的码回落码本身');
    assert.match(failed.elements[0].text.content, /新码/, 'message 原文照给');
    assert.doesNotMatch(JSON.stringify(failed), /NaN|undefined|null|vNaN/);
    // 无 message 时第一行只有人话全句（不出现空行、不出现「原因：」后接内核原话的残缺形态）
    const noMsg = toFeishuCardFailed({ object_ref: 'X', version: 1, code: 'ANCHOR_NOT_FOUND' }).elements[0].text.content;
    assert.equal(noMsg.split('\n')[0], '原因：找不到对应的单据，可能已被撤回或编号有误', '无 message 时只有人话');
    assert.equal(noMsg.split('\n').length, 2, '无 message 不出空行');
  });
  await check('㉙-c 未通过卡清洗与转义：标题去换行但保留字符 · 正文 message 实体化', () => {
    const failed = toFeishuCardFailed({ object_ref: 'X', version: 1, code: 'STATE_CONFLICT', message: '<b>坏</b>*x*\n', title: '[t]\n' });
    assert.equal(failed.header.title.content, '这张卡办不了：[t]');
    assert.match(failed.elements[0].text.content, /&#60;b&#62;坏&#60;\/b&#62;&#42;x&#42;/);
    assert.doesNotMatch(failed.elements[0].text.content, /<b>/);
  });

  // ㉚ display 塞料的安全守卫：display 随按钮 value 走，等于公开面——不得夹带 nonce / token / secret
  await check('㉚ display 安全：料只有展示四键 · 不带 nonce / token / secret 键 · 缺料不塞空键', () => {
    const c = buildCard({ object_ref: 'C', version: 1, nonce: 'nc_secret_1', title: 'T', typeName: '类型', submitterName: '甲', note: '说明' });
    assert.deepEqual(Object.keys(c.display).sort(), ['actions', 'note', 'object_ref', 'submitter_name', 'title', 'type_name', 'version'], 'display 键集合固定');
    for (const k of ['token', 'secret', 'nonce', 'app_secret', 'access_token']) assert.equal(k in c.display, false, `display 不得有 ${k} 键`);
    assert.equal(JSON.stringify(c.display).includes('nc_secret_1'), false, 'display 的值里也不得夹带 nonce');
    // 构造器侧守卫：display 上被塞了展示四键以外的键（token / secret / 假 nonce），渲染时不得上屏。
    // 夹带的值取得短（不会被 120 截断切成前缀、让「不含整串」的断言假过）；键名与值都查。
    const dirty = toFeishuCard({ ...c, display: { ...c.display, token: 'TK9', app_secret: 'SC9', nonce: 'NN9', operator: 'OP9' } });
    // 旧信封的 display 里也可能被塞料（按钮 value 是公开面）：结果卡 / 未通过卡只读自己声明的入参，不吃 display
    const doneDirty = toFeishuCardDone({ object_ref: 'C', version: 1, outcome: 'accept', by: 'u1', title: 'T', operatorName: '甲', display: { token: 'TK9' }, note: 'SC9' });
    const failDirty = toFeishuCardFailed({ object_ref: 'C', version: 1, code: 'INTERNAL', message: 'm', title: 'T', display: { token: 'TK9' }, operatorName: 'OP9' });
    const shownText = JSON.stringify([dirty.header, dirty.elements.filter((e) => e.tag !== 'action'), doneDirty, failDirty]);
    for (const leak of ['TK9', 'SC9', 'NN9', 'OP9', 'token', 'app_secret', 'operator']) {
      assert.equal(shownText.includes(leak), false, `display 上的非展示键不得上屏：${leak}`);
    }
  });

  // ㉛2 夹具：同一对象、由「人」（org）交出的一跳——卡面交件人该是人名，不是 org_id。
  //       卡面料的来源只有一处（sendCard 取产生这张待签的那一跳），所以卡面与信封 display 同源。
  const seqO = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM handoff_record').get().s;
  const apSeqO = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM approval').get().s;
  db.exec(`INSERT INTO handoff_record VALUES ('rc_c1b', ${seqO}, '${DOM}', 't-card-org', 'CARD-1',
    'org','u1','org','u1','pass',NULL,'人交的活','sha:x2',1,2,'assigned','pending_sign','${T}','${T}', NULL);
  INSERT INTO approval VALUES ('ap_c1org', ${apSeqO}, '${DOM}','sign','task','t-card-org','u1','${T}','x',NULL,NULL,NULL,'sha:ev2',1,NULL);`);
  const approvalOrg = { approval_id: 'ap_c1org', object_ref: 'CARD-1', version: 1, domain_id: DOM, signer_org_id: 'u1' };

  // ㉛–㉝ 发卡侧取料（sendCard）：卡面料的来源在发卡这一跳——单据标题 / 类型名 / 交件人 / 说明。
  //     夹具 CARD-1：object_type=tech-dev（本体名「技术开发对象（新单）」）· 交件人 b.triage · 说明「提交签字」；
  //     单据 title 列由 0004 迁移建，B 落地前这里查不到 → 标题回落编号（㉜），B 后由 B 的判据补「有 title」一支。
  {
    let sentShell = null;
    const srv8 = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(req.url).includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-ok' }));
          return;
        }
        sentShell = JSON.parse(JSON.parse(raw).content);
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_fix08_send' } }));
      });
    });
    await new Promise((r) => srv8.listen(0, '127.0.0.1', r));
    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    process.env.FEISHU_BASE = `http://127.0.0.1:${srv8.address().port}`;
    // 每次发卡都要一枚新 nonce：ap_c1 的 nonce 可发多枚（表对 approval_id 无唯一约束），用自增 seq 区分
    let seq8 = 800;
    const sendOnce = async (onto = ontology, ap = approval) => {
      db.prepare('DELETE FROM nonce WHERE approval_id = ?').run(ap.approval_id);
      const r = await sendCard({ db, ontology: onto, approval: ap, receive_id: FU, now: Date.now() + seq8++ });
      return { r, shell: sentShell };
    };
    const sentA = await sendOnce();
    await check('㉛ sendCard 发出的卡带料：类型名取本体中文名 · 正文写交件人与说明 · 料只在同意信封的 display 里', () => {
      assert.equal(sentA.r.ok, true, JSON.stringify(sentA.r));
      const shell = sentA.shell;
      const signBtn = shell.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'sign');
      assert.equal(signBtn.value.display.type_name, '技术开发对象（新单）', '类型名取本体 objects[].name，不是 tech-dev');
      assert.equal(signBtn.value.display.submitter_name, 'b.triage');
      assert.equal(signBtn.value.display.note, '提交签字');
      assert.equal('title' in signBtn.value.display, false, '单据没有标题时不塞空键（B 前查不到 title 列）');
      // 摘要口径不动：display 加键不入 digestParams，nonce 行上的摘要仍与信封判定部分一致
      assert.equal(db.prepare('SELECT params_digest FROM nonce WHERE nonce = ?').get(sentA.r.nonce).params_digest, digestParams(signBtn.value));
      // 「拒绝」那枚不带展示料（它不上屏，带料白占体积）
      const rejBtn = shell.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'reject');
      assert.deepEqual(Object.keys(rejBtn.value.display), ['object_ref', 'version', 'actions']);
    });
    const sentOrg = await sendOnce(ontology, approvalOrg);
    await check('㉛2 交件人是人（from_kind=org）→ 卡面写人名「甲」，不写 org_id「u1」；bot 仍原样写 bot_id', () => {
      const sentO = sentOrg.shell;
      assert.equal(sentOrg.r.ok, true, JSON.stringify(sentOrg.r));
      const signBtn = sentO.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'sign');
      assert.equal(signBtn.value.display.submitter_name, '甲', '人交的活：交件人取 org_node.name，不写 u1');
      const body = sentO.elements[0].text.content;
      assert.match(body, /【提交内容】来自 甲：人交的活/, `正文须写「来自 <人名>」：${body}`);
      assert.doesNotMatch(body, /来自 u1/, 'org_id 不上屏');
      // 两支不同：bot 没有名字列（㉛ 已守），这里钉住「不会因为改了一支而把另一支也改坏」
      const botBtn = sentA.shell.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'sign');
      assert.equal(botBtn.value.display.submitter_name, 'b.triage', 'bot 无 name 列，原样写 bot_id');
    });
    await check('㉜ 卡面（飞书实收的壳）：无标题回落编号 · 正文写来由 · 小字行编号版本', () => {
      const shell = sentA.shell;
      assert.equal(shell.header.title.content, '待你签：CARD-1', '单据没有标题：标题位回落编号');
      const body = shell.elements[0].text.content;
      assert.match(body, /【提交内容】来自 Bot 自述：提交签字/, '正文写是谁交来的、交了什么说明（§3.7：bot 交出标「Bot 自述」，不写 bot_id）');
      assert.equal(shell.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-1 · v1 · 技术开发对象（新单） · 本卡只能用一次', '缺标题时类型名挪小字行');
    });
    // 本体未装：类型名回落原标识（不发明），发卡照常
    const sentB = await sendOnce(null);
    await check('㉝ 本体未装 → 类型名回落原标识 tech-dev · 发卡照成 · 缺料的键不塞', () => {
      assert.equal(sentB.r.ok, true, JSON.stringify(sentB.r));
      const signBtn = sentB.shell.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'sign');
      assert.equal(signBtn.value.display.type_name, 'tech-dev', '查不到本体名回落 object_type 原值');
      assert.equal(sentB.shell.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-1 · v1 · tech-dev · 本卡只能用一次');
    });
    // ㉞ 单据有标题（0004 迁移建列后）：发卡带标题上屏——所有者真机那张 `待签：ticket#FIX06B（v3）` 该变成这样
    db.prepare("UPDATE object_state SET title = '张三的差旅报销' WHERE object_ref = 'CARD-1'").run();
    const sentT = await sendOnce();
    await check('㉞ 单据有标题 → 卡标题「待你签：<类型名> · <标题>」· 正文标题行 · 编号进小字行', () => {
      assert.equal(sentT.r.ok, true, JSON.stringify(sentT.r));
      const shell = sentT.shell;
      assert.equal(shell.header.title.content, '待你签：技术开发对象（新单） · 张三的差旅报销');
      const body = shell.elements[0].text.content;
      assert.match(body, /^\*\*张三的差旅报销\*\*/, '正文首行是标题');
      assert.equal(shell.elements.find((e) => e.tag === 'note').elements[0].content, 'CARD-1 · v1 · 本卡只能用一次', '有标题时类型名已在标题前缀，小字行不再重复');
      const signBtn = shell.elements.find((e) => e.tag === 'action').actions.find((a) => a.value?.action === 'sign');
      assert.equal(signBtn.value.display.title, '张三的差旅报销');
      // 摘要口径不因带标题而变：nonce 行上的摘要仍等于信封判定部分的摘要
      assert.equal(db.prepare('SELECT params_digest FROM nonce WHERE nonce = ?').get(sentT.r.nonce).params_digest, digestParams(signBtn.value));
    });
    // 标题在库里被 NFKC 归一过也不该在卡面再被改写：卡面只清洗、不归一（全角括号保持全角）
    db.prepare("UPDATE object_state SET title = '技术开发（新单）' WHERE object_ref = 'CARD-1'").run();
    const sentF = await sendOnce();
    await check('㉟ 库里的全角标点到卡面不被改写（卡面不做 NFKC）', () => {
      assert.equal(sentF.r.ok, true, JSON.stringify(sentF.r));
      assert.equal(sentF.shell.header.title.content, '待你签：技术开发对象（新单） · 技术开发（新单）');
    });
    db.prepare("UPDATE object_state SET title = NULL WHERE object_ref = 'CARD-1'").run();
    await new Promise((r) => srv8.close(r));
    delete process.env.FEISHU_BASE;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }

  // ── 发群：chat_id 放行 · 探群仅许 group · 探群失败不发号不发消息 ───────────
  console.log('\n发群（chat_id 放行 · p2p/不在群拒发且不发号）');
  {
    const probes = [];
    const sentMsgs = [];
    let fakeReqs = 0;
    let chatReply = () => ({ status: 200, body: JSON.stringify({ code: 0, data: { chat_mode: 'group' } }) });
    let tokenReply = () => ({ status: 200, body: JSON.stringify({ code: 0, tenant_access_token: 't-chat-ok' }) });
    const fakeChat = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        fakeReqs++;
        const u = String(req.url);
        if (u.includes('tenant_access_token')) {
          const rep = tokenReply();
          res.writeHead(rep.status, { 'content-type': 'application/json' });
          res.end(rep.body);
          return;
        }
        if (u.startsWith('/open-apis/im/v1/chats/')) {
          probes.push({ method: req.method, url: u, auth: req.headers['authorization'] });
          const rep = chatReply(u);
          res.writeHead(rep.status, { 'content-type': rep.contentType ?? 'application/json' });
          res.end(rep.body);
          return;
        }
        sentMsgs.push({ method: req.method, url: u, body: raw });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_chat_1' } }));
      });
    });
    await new Promise((r) => fakeChat.listen(0, '127.0.0.1', r));
    const chatPort = fakeChat.address().port;
    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    process.env.FEISHU_BASE = `http://127.0.0.1:${chatPort}`;

    // ㉑ chat_id 放行且发送 URL 含 receive_id_type=chat_id
    const nBeforeOk = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
    const rChatOk = await sendCard({
      db,
      ontology,
      approval,
      receive_id: 'oc_group_ok',
      receive_id_type: 'chat_id',
    });
    await check('发群 ㉑ chat_id 放行且发送 URL 含 receive_id_type=chat_id（先探群再发卡）', () => {
      assert.equal(rChatOk.ok, true, JSON.stringify(rChatOk));
      assert.equal(rChatOk.message_id, 'om_chat_1');
      assert.ok(rChatOk.nonce, '成功回执须带 nonce');
      assert.equal(probes.length, 1, `应探群 1 次，实得 ${probes.length}`);
      assert.equal(probes[0].method, 'GET');
      assert.equal(probes[0].url, '/open-apis/im/v1/chats/oc_group_ok');
      assert.equal(probes[0].auth, 'Bearer t-chat-ok');
      assert.equal(sentMsgs.length, 1, `应发消息 1 次，实得 ${sentMsgs.length}`);
      assert.ok(sentMsgs[0].url.includes('receive_id_type=chat_id'), `URL 应含 receive_id_type=chat_id：${sentMsgs[0].url}`);
      assert.equal(JSON.parse(sentMsgs[0].body).receive_id, 'oc_group_ok');
      assert.ok(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n > nBeforeOk, '发群成功应写 nonce');
    });

    // ㉒ chat_mode='p2p' 拒回 CHAT_NOT_ALLOWED 且 nonce 表行数不增、不发消息
    chatReply = () => ({ status: 200, body: JSON.stringify({ code: 0, data: { chat_mode: 'p2p' } }) });
    const nBeforeP2p = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
    const sentBeforeP2p = sentMsgs.length;
    const rP2p = await sendCard({
      db,
      ontology,
      approval,
      receive_id: 'oc_p2p_1',
      receive_id_type: 'chat_id',
    });
    await check('发群 ㉒ chat_mode=p2p 拒回 CHAT_NOT_ALLOWED · nonce 表行数不增 · 不发消息', () => {
      assert.equal(rP2p.ok, false, `p2p 不得放行：${JSON.stringify(rP2p)}`);
      assert.equal(rP2p.code, 'CHAT_NOT_ALLOWED', JSON.stringify(rP2p));
      // R6：上游 chat_mode 原文不进回执，文案固定
      assert.equal(rP2p.message, '目标会话不是群');
      assert.ok(!rP2p.message.includes('p2p'), `回执透出上游 chat_mode：${rP2p.message}`);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeP2p, '探群失败不得写 nonce 表');
      assert.equal(sentMsgs.length, sentBeforeP2p, '探群失败不得发消息');
    });

    // ㉓ 探群 code≠0（99992356）拒回 CHAT_NOT_ALLOWED 且不发号；同时覆盖非 2xx / 非 JSON / 路径编码 / 非法参数 / 取票失败 / 断网均不抛
    chatReply = () => ({ status: 200, body: JSON.stringify({ code: 99992356, msg: 'not a valid open_chat_id or not exists' }) });
    const nBeforeAbsent = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
    const sentBeforeAbsent = sentMsgs.length;
    const rAbsent = await sendCard({
      db,
      ontology,
      approval,
      receive_id: 'oc_absent_1',
      receive_id_type: 'chat_id',
    });
    await check('发群 ㉓ 探群 code≠0（99992356）拒回 CHAT_NOT_ALLOWED 且不发号；异常与编码均 fail-closed 不抛', async () => {
      assert.equal(rAbsent.ok, false, `不在群不得放行：${JSON.stringify(rAbsent)}`);
      assert.equal(rAbsent.code, 'CHAT_NOT_ALLOWED', JSON.stringify(rAbsent));
      // R6：上游 code / msg 不进回执，文案固定
      assert.equal(rAbsent.message, 'bot 不在目标群或群不可访问');
      assert.ok(!rAbsent.message.includes('99992356'), `回执透出上游 code：${rAbsent.message}`);
      assert.ok(!rAbsent.message.includes('not a valid open_chat_id'), `回执透出上游 msg：${rAbsent.message}`);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeAbsent, '探群失败不得写 nonce 表');
      assert.equal(sentMsgs.length, sentBeforeAbsent, '探群失败不得发消息');

      assert.equal(typeof assertBotInChat, 'function', 'card.mjs 须导出 assertBotInChat');
      // 路径穿越编码：必须走 encodeURIComponent
      const probeIdxBefore = probes.length;
      const rTrav = await assertBotInChat('oc_a/../b', 'app-id-for-test', 'dummy_secret_for_test');
      assert.equal(rTrav.ok, false);
      assert.equal(rTrav.code, 'CHAT_NOT_ALLOWED');
      assert.equal(probes[probeIdxBefore]?.url, '/open-apis/im/v1/chats/oc_a%2F..%2Fb', 'chat_id 必须 encodeURIComponent');
      // 路径段 '.' / '..' 与超 128 字符必须在触网前拦截；128 字符边界放行；sendCard('..') 零触网零写 nonce
      chatReply = () => ({ status: 200, body: JSON.stringify({ code: 0, data: { chat_mode: 'group' } }) });
      const reqsBeforeDot = fakeReqs;
      const rDot1 = await assertBotInChat('.', 'app', 'sec');
      const rDot2 = await assertBotInChat('..', 'app', 'sec');
      assert.equal(rDot1.ok, false);
      assert.equal(rDot1.code, 'CHAT_NOT_ALLOWED');
      assert.equal(rDot2.ok, false);
      assert.equal(rDot2.code, 'CHAT_NOT_ALLOWED');
      assert.equal(fakeReqs, reqsBeforeDot, "'.' 与 '..' 必须零触网拒回 CHAT_NOT_ALLOWED");
      const reqsBeforeOver = fakeReqs;
      const rOver = await assertBotInChat('oc_' + 'a'.repeat(126), 'app', 'sec');
      assert.equal(rOver.ok, false);
      assert.equal(rOver.code, 'CHAT_NOT_ALLOWED');
      assert.equal(fakeReqs, reqsBeforeOver, '129 字符（>128）chat_id 必须零触网拒回 CHAT_NOT_ALLOWED');
      const maxChatId = 'oc_' + 'a'.repeat(125);
      const reqsBeforeMax = fakeReqs;
      const rMax = await assertBotInChat(maxChatId, 'app', 'sec');
      assert.equal(rMax.ok, true, `128 字符边界应放行：${JSON.stringify(rMax)}`);
      assert.ok(fakeReqs > reqsBeforeMax, '128 字符边界应正常发起探群');
      assert.equal(probes[probes.length - 1]?.url, `/open-apis/im/v1/chats/${maxChatId}`);
      const reqsBeforeSendDot = fakeReqs;
      const nBeforeSendDot = db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n;
      const rSendDot = await sendCard({ db, ontology, approval, receive_id: '..', receive_id_type: 'chat_id' });
      assert.equal(rSendDot.ok, false);
      assert.equal(rSendDot.code, 'CHAT_NOT_ALLOWED');
      assert.equal(fakeReqs, reqsBeforeSendDot, "sendCard(receive_id='..') 必须零触网");
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, nBeforeSendDot, "sendCard(receive_id='..') 不得写 nonce 表");
      // HTTP 500
      chatReply = () => ({ status: 500, body: JSON.stringify({ code: 0, data: { chat_mode: 'group' } }) });
      const r500 = await assertBotInChat('oc_500', 'app-id-for-test', 'dummy_secret_for_test');
      assert.equal(r500.ok, false);
      assert.equal(r500.code, 'CHAT_NOT_ALLOWED');
      assert.equal(r500.message, '探群失败：飞书接口返回错误');
      // 非 JSON 响应体
      chatReply = () => ({ status: 200, contentType: 'text/html', body: '<html>bad gateway</html>' });
      const rHtml = await assertBotInChat('oc_html', 'app-id-for-test', 'dummy_secret_for_test');
      assert.equal(rHtml.ok, false);
      assert.equal(rHtml.code, 'CHAT_NOT_ALLOWED');
      assert.equal(rHtml.message, '探群响应非 JSON');
      // 取票失败
      tokenReply = () => ({ status: 200, body: JSON.stringify({ code: 10003, msg: 'invalid app' }) });
      const rTokFail = await assertBotInChat('oc_tok_fail', 'app-id-for-test', 'dummy_secret_for_test');
      assert.equal(rTokFail.ok, false);
      assert.equal(rTokFail.code, 'CHAT_NOT_ALLOWED');
      // R6：取票失败上游 msg 不进回执；走 catch 固定文案，不透 'invalid app'
      assert.equal(rTokFail.message, '探群失败：网络或服务暂不可用');
      assert.ok(!rTokFail.message.includes('invalid app'), `回执透出上游 msg：${rTokFail.message}`);
      assert.equal(rTokFail.code, 'CHAT_NOT_ALLOWED');
      // 非法参数（null / 空串 / 空白 / 数字 / 缺凭证）均不抛
      for (const bad of [null, undefined, '', '  ', 123, {}]) {
        const rBad = await assertBotInChat(bad, 'app-id-for-test', 'dummy_secret_for_test');
        assert.equal(rBad.ok, false);
        assert.equal(rBad.code, 'CHAT_NOT_ALLOWED');
      }
      const rNoCred = await assertBotInChat('oc_x', '', '');
      assert.equal(rNoCred.ok, false);
      assert.equal(rNoCred.code, 'CHAT_NOT_ALLOWED');
      // 断网（关闭 fake server 后再探）
      await new Promise((r) => fakeChat.close(r));
      const rDownChat = await assertBotInChat('oc_down', 'app-id-for-test', 'dummy_secret_for_test');
      assert.equal(rDownChat.ok, false);
      assert.equal(rDownChat.code, 'CHAT_NOT_ALLOWED');
      // R5-S-3：探群网络/驱动异常文本不进回执，文案固定；不含 errno / socket / fetch 驱动文本
      assert.equal(rDownChat.message, '探群失败：网络或服务暂不可用');
      assert.ok(!/ECONNREFUSED|fetch failed|socket hang up|UND_ERR/i.test(rDownChat.message), `回执透出驱动文本：${rDownChat.message}`);
    });

    if (fakeChat.listening) await new Promise((r) => fakeChat.close(r));
    delete process.env.FEISHU_BASE;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }

  // ── D-03：通用发送器 sendFeishuCard 凭据/参数校验 + 四档出域闸 ──────────
  {
    const shellCard = toFeishuCard(buildCard({
      object_ref: 'CARD-GATE', version: 2, actions: [{ action: 'sign', label: '同意' }], nonce: 'nc_gate',
    }));
    const feishuMsgs = [];
    const feishu = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(req.url).includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-gate' }));
        } else {
          feishuMsgs.push(JSON.parse(body));
          res.end(JSON.stringify({ code: 0, data: { message_id: 'om_gate_1' } }));
        }
      });
    });
    await new Promise((r) => feishu.listen(0, '127.0.0.1', r));
    const feishuBase = `http://127.0.0.1:${feishu.address().port}`;

    // 缺凭据 → FEISHU_NOT_CONFIGURED（不触网）
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
    await check('sendFeishuCard 缺凭据 → FEISHU_NOT_CONFIGURED', async () => {
      const r = await sendFeishuCard({ receive_id: FU, card: shellCard });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'FEISHU_NOT_CONFIGURED');
      assert.equal(feishuMsgs.length, 0);
    });

    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
    process.env.FEISHU_BASE = feishuBase;

    // 缺参 / 非法参 → INVALID_ARG（不抛）
    await check('sendFeishuCard 缺参 / 非法参 → INVALID_ARG', async () => {
      const cases = [
        { receive_id: '', card: shellCard },
        { receive_id: '   ', card: shellCard },
        { receive_id: FU, receive_id_type: 'bad_type', card: shellCard },
        { receive_id: FU, card: null },
        { receive_id: FU, card: 'not-an-object' },
      ];
      for (const args of cases) {
        const r = await sendFeishuCard(args);
        assert.equal(r.ok, false, JSON.stringify(r));
        assert.equal(r.code, 'INVALID_ARG');
      }
    });

    // block 档 → EGRESS_BLOCKED，假飞书零消息
    fakeGate.deny();
    await check('sendFeishuCard block 档 → EGRESS_BLOCKED · 不上行', async () => {
      const n = feishuMsgs.length;
      const r = await sendFeishuCard({ receive_id: FU, card: shellCard });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'EGRESS_BLOCKED');
      assert.equal(feishuMsgs.length, n);
    });

    // 脱敏文本为空 → EGRESS_BLOCKED，不上行
    fakeGate.allow();
    fakeGate.setText('');
    await check('sendFeishuCard 脱敏文本为空 → EGRESS_BLOCKED · 不上行', async () => {
      const n = feishuMsgs.length;
      const r = await sendFeishuCard({ receive_id: FU, card: shellCard });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'EGRESS_BLOCKED');
      assert.equal(feishuMsgs.length, n);
    });

    // strip 档：卡面被 gate.text 覆写（标题首行、正文余行），按钮 value / params 不动
    fakeGate.setText('脱敏标题行\n脱敏正文行');
    await check('sendFeishuCard strip 档 → 卡面覆写 · 按钮 value 不动', async () => {
      const r = await sendFeishuCard({ receive_id: FU, card: shellCard });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.message_id, 'om_gate_1');
      const sent = JSON.parse(feishuMsgs.at(-1).content);
      assert.equal(sent.header.title.content, '脱敏标题行');
      const bodyEl = sent.elements.find((e) => e.tag === 'div');
      assert.ok(bodyEl.text.content.includes('脱敏正文行'));
      const btn = sent.elements.find((e) => e.tag === 'action').actions[0];
      assert.equal(btn.value.nonce, 'nc_gate');
      assert.equal(btn.value.params.object_ref, 'CARD-GATE');
    });

    // local 档：原文放行，假飞书收 1 条并返 message_id
    fakeGate.setBand('local');
    await check('sendFeishuCard local 档 → 原文放行 · 返 message_id', async () => {
      const n = feishuMsgs.length;
      const r = await sendFeishuCard({ receive_id: FU, card: shellCard });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.message_id, 'om_gate_1');
      assert.equal(feishuMsgs.length, n + 1);
      const sent = JSON.parse(feishuMsgs.at(-1).content);
      assert.match(sent.header.title.content, /CARD-GATE/);
    });

    fakeGate.setText(null);
    fakeGate.allow();
    await new Promise((r) => feishu.close(r));
    delete process.env.FEISHU_BASE;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }


} finally {
  await fakeGate.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 参数只许两键 · 无凭证不 mock`);
process.exit(fail === 0 ? 0 : 1);
