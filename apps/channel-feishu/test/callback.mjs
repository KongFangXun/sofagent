// apps/channel-feishu/test/callback.mjs · 飞书回调打桩
// 覆盖：验签（原文 body）· 时间窗 · 重放 · 跨前缀 · 加密体 · 口令只定位不签 · 内核失败不吞 nonce · 过期 · 摘要含版本 · open_id 不作身份 · 超限体 413 送达
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/channel-feishu/test/callback.mjs
// 不用真凭证：本脚本自设 FEISHU_ENCRYPT_KEY / SOFAGENT_TOKEN_SECRET（缺则拒，不内置默认值）。
// 退出码：0 全过 · 1 有红 · 3 未判（seal 未装，落链类判据 not-measured）
// 测试态：resolveBase 生产态只收 https://，本件用 http 本机 mock，单跑也须钉 NODE_ENV=test。
process.env.NODE_ENV ??= 'test';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

import { migrate } from '../../db/migrate.mjs';
import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { createFeishuRouter, digestParams, handleHostEvent, runKernel } from '../src/callback.mjs';
import { verifyCallback } from '../src/verify.mjs';
import { bindSession } from '../src/session.mjs';
import { startFakeGate } from './fake-gate.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');

// 测试专用密钥：只在本件内自设，不读外层环境（⑧.1 的 m15 教训）
const KEY = 'm2-stub-encrypt-key';
const SECRET = 'm2-stub-token-secret';
process.env.FEISHU_ENCRYPT_KEY = KEY;
process.env.SOFAGENT_TOKEN_SECRET = SECRET;

let pass = 0;
let fail = 0;
let nm = 0; // not-measured：缺外部依赖（seal）导致判据不可测，单列不计红，末尾以 rc=3 退
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    if (e?.nm === true) {
      nm++;
      console.log(`  ○ ${name}\n      not-measured：${e.message.split('\n')[0]}`);
      return;
    }
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-feishu-'));
const dbFile = path.join(tmp, 'm2.db');
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
const FU = 'fu1'; // 飞书 user_id（夹具占位，非真人）
const db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','甲','o1','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('feishu','${FU}','${DOM}','u1','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.triage','o1','active',NULL,'${T}');
  INSERT INTO session_link VALUES ('s1','${DOM}','bd1','/work/x','sofagent','${T}',NULL,NULL);
  INSERT INTO session_link VALUES ('s-end','${DOM}','bd1','/work/x','sofagent','${T}','${T}',NULL);
`);
// 他域（R1-09 跨域改卡面回归夹具）：d2 自己的域 · 自己域核签人 u2（飞书 fu2），与 DOM 无任何授权关系
const DOM2 = 'dom.other';
const FU2 = 'fu2';
db.exec(`
  INSERT INTO domain VALUES ('${DOM2}','他域','o2','${T}');
  INSERT INTO org_node VALUES ('o2','${DOM2}','dept','他域部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','${DOM2}','user','乙','o2','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u2','${DOM2}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('feishu','${FU2}','${DOM2}','u2','${T}',NULL);
`);
// OD-04 夹具：同一飞书账号 fu-dual 跨域双绑（u1/DOM 与 u2/DOM2）——全局口径下两行歧义 → null，按 approval 域收窄后各取本域行
const FUD = 'fu-dual';
db.exec(`
  INSERT INTO identity VALUES ('feishu','${FUD}','${DOM}','u1','${T}',NULL);
  INSERT INTO identity VALUES ('feishu','${FUD}','${DOM2}','u2','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd2','${DOM2}','b.triage','o2','active',NULL,'${T}');
`);

const REFS = ['DEV-0001','DEV-0002','DEV-0003','DEV-0004','DEV-0005','DEV-0006','DEV-0007','DEV-0008','DEV-0009','DEV-0010','DEV-0011','DEV-0012','DEV-0013','DEV-0014','DEV-0015','DEV-0016','DEV-0017','DEV-0018','DEV-0019','DEV-0020','DEV-0021','DEV-0022','DEV-0023','DEV-0024','DEV-0025','DEV-0026','DEV-0027','DEV-0028'];
const approvalOf = {};
REFS.forEach((ref, i) => {
  const task = `t-${i + 1}`;
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${ref}','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_${i + 1}', ${i + 1}, '${DOM}', '${task}', '${ref}',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_${i + 1}', ${i + 1}, '${DOM}','sign','task','${task}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  approvalOf[ref] = { approval_id: `ap_${i + 1}`, task, params: { object_ref: ref, expected_version: 1 } };
});

const ontology = loadOntology(ONTOLOGY);

// ── seal 夹具（链路要 seal_link 有行就必须先有链）：临时 git 仓 + HMAC + 2 条记录 ──
const SEAL_BIN = preparePrivateSeal(tmp);
process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
const sealReady = fs.existsSync(SEAL_BIN);
let sealHome = null;
if (sealReady) {
  sealHome = path.join(tmp, 'sealrepo');
  fs.mkdirSync(sealHome, { recursive: true });
  // 预置走 `record --event`（与 ledgerLocal.seal 同一条命令）：一条事件恰一条记录，不依赖 seal 规则集对 diff 命中几条
  fs.writeFileSync(path.join(sealHome, '.gitignore'), '.seal/\n');
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = sealHome;
  process.env.SEAL_HMAC_KEY = 'm2-callback-hmac-key'; // 必须早于预置记录：链分叉就验不回 ok
  const git = (...a) => execFileSync('git', ['-C', sealHome, ...a], { stdio: 'ignore' });
  git('init', '-q', '.');
  git('add', '-A');
  git('-c', 'user.email=c@l', '-c', 'user.name=c', 'commit', '-qm', 'i');
  for (const subject of ['preset-1', 'preset-2']) {
    const ev = JSON.stringify({ surface: 'approval', action: 'record', subject, verdict: 'pass' });
    execFileSync(process.execPath, [SEAL_BIN, 'record', '--event', ev], { cwd: sealHome, stdio: 'ignore' });
  }
  console.log(`  seal：${SEAL_BIN} · 已预置 2 条历史记录（record --event ×2）`);
} else {
  console.log(`  seal 未装（${SEAL_BIN}）：落链 / 链归属判据单列 not-measured（本件退 3）`);
}

// ── 回调体与签名（飞书口径：sha256(timestamp + nonce + encryptKey + 原文 body)）──
const signOf = (raw, ts, nonce) =>
  crypto.createHash('sha256').update(`${ts}${nonce}${KEY}`, 'utf8').update(Buffer.from(raw, 'utf8')).digest('hex');

/** 卡片值（判定部分 = action / params / expected_version；nonce 另带） */
function cardValueOf(ref, nonce, { action = 'sign', expectedVersion = 1, approvalId } = {}) {
  return {
    action,
    approval_id: approvalId === undefined ? approvalOf[ref].approval_id : approvalId,
    params: approvalOf[ref].params,
    expected_version: expectedVersion,
    nonce,
    display: { object_ref: ref },
  };
}

const eventOf = (ref, nonce, opts) => ({
  schema: '2.0',
  header: { event_type: 'card.action.trigger' },
  event: { operator: { user_id: FU }, action: { value: cardValueOf(ref, nonce, opts) } },
});

const textEventOf = (text) => ({
  schema: '2.0',
  event: { operator: { user_id: FU }, message: { text } },
});

function encryptBody(obj) {
  const key = crypto.createHash('sha256').update(KEY, 'utf8').digest();
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return JSON.stringify({ encrypt: Buffer.concat([iv, enc]).toString('base64') });
}

// 两个服务：正常（有本体）与「未装本体」——同一份库，验「内核失败不吞 nonce」
function serve(onto) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const handled = await createFeishuRouter({ db, ontology: onto })(req, res);
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"ok":false,"code":"NOT_FOUND"}');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}
const live = await serve(ontology);
const noOnto = await serve(null);
// RP-17 M2：环回假 Gate 兜底放行（dev-pass 桩）；fail-closed / 拦截路径另测。
const fakeGate = await startFakeGate();
process.env.SOFAGENT_EGRESS_GATE_URL = fakeGate.url;

async function post(port, raw, { ts = Math.floor(Date.now() / 1000), nonce = 'nc_head', sig = null } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/feishu/callback`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': String(ts),
      'x-lark-request-nonce': nonce,
      'x-lark-signature': sig ?? signOf(raw, ts, nonce),
    },
    body: raw,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 由断言判红 */
  }
  return { status: res.status, body: json };
}
const postLive = (raw, opts) => post(live.port, raw, opts);

/** 宿主转发入口：只带 X-Host-Token，不发飞书三件套（该路由不走验签） */
async function postHost(raw, { token, port = live.port } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== undefined) headers['x-host-token'] = token;
  const res = await fetch(`http://127.0.0.1:${port}/feishu/host-event`, { method: 'POST', headers, body: raw });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON 由断言判红 */
  }
  return { status: res.status, body: json };
}

const q = (sql, ...p) => db.prepare(sql).get(...p);
const outcomeOf = (ref) => q('SELECT outcome FROM approval WHERE approval_id = ?', approvalOf[ref].approval_id).outcome;
const stateOf = (ref) => ({ ...q('SELECT state, version FROM object_state WHERE object_ref = ?', ref) });
const consumedOf = (n) => q('SELECT consumed_at FROM nonce WHERE nonce = ?', n)?.consumed_at ?? null;
// messageId：发卡成功时回填到该 nonce 行的消息号（迁移 0005）。缺省 null = 老库未回填形态（handleCard 一律零 PATCH）。
const issueNonce = (n, ref, { action = 'sign', params = approvalOf[ref].params, expectedVersion = 1, expiresAt = null, messageId = null, domain = DOM } = {}) =>
  db
    .prepare('INSERT INTO nonce (nonce, domain_id, approval_id, action, params_digest, issued_at, expires_at, message_id) VALUES (?,?,?,?,?,?,?,?)')
    .run(n, domain, approvalOf[ref].approval_id, action, digestParams({ action, params, expected_version: expectedVersion }), T, expiresAt, messageId);

console.log(`\n回调打桩：key=${KEY} · 时间窗 ±300 秒 · 原文 body 验签 · 口令只定位不签`);

try {
  // ① 合法回调 → 200 且真落账
  issueNonce('nc_ok', 'DEV-0001');
  const rOk = await postLive(JSON.stringify(eventOf('DEV-0001', 'nc_ok')));
  await check('合法回调 → 200 · approval=accept · 对象 closed', () => {
    assert.equal(rOk.status, 200, JSON.stringify(rOk.body));
    assert.equal(outcomeOf('DEV-0001'), 'accept');
    assert.deepEqual(stateOf('DEV-0001'), { state: 'closed', version: 2 });
    assert.ok(consumedOf('nc_ok'), 'nonce 应已消费');
  });

  // ② 原文改一个字节 → 401，不落账
  issueNonce('nc_tamper', 'DEV-0002');
  const raw2 = JSON.stringify(eventOf('DEV-0002', 'nc_tamper'));
  const ts2 = Math.floor(Date.now() / 1000);
  const sig2 = signOf(raw2, ts2, 'nc_tamper');
  const rTamper = await postLive(raw2.replace('DEV-0002', 'DEV-0003'), { ts: ts2, nonce: 'nc_tamper', sig: sig2 });
  await check('原文改一字 → 401 TOKEN_INVALID · approval 零写', () => {
    assert.equal(rTamper.status, 401);
    assert.equal(rTamper.body.code, 'TOKEN_INVALID');
    assert.equal(outcomeOf('DEV-0002'), null);
    assert.equal(outcomeOf('DEV-0003'), null);
    assert.equal(consumedOf('nc_tamper'), null, '验签失败不得消费 nonce');
  });

  // ③ timestamp 偏 6 分钟 → 401，不落账
  issueNonce('nc_old', 'DEV-0003');
  const rOld = await postLive(JSON.stringify(eventOf('DEV-0003', 'nc_old')), { ts: Math.floor(Date.now() / 1000) - 360 });
  await check('timestamp 偏 6 分钟 → 401 TOKEN_INVALID · approval 零写', () => {
    assert.equal(rOld.status, 401);
    assert.equal(rOld.body.code, 'TOKEN_INVALID');
    assert.equal(outcomeOf('DEV-0003'), null);
  });

  // ④ 同 nonce 重放 → 409，账不增
  issueNonce('nc_replay', 'DEV-0004');
  const replayRaw = JSON.stringify(eventOf('DEV-0004', 'nc_replay'));
  const first = await postLive(replayRaw);
  const approvalCount1 = q('SELECT COUNT(*) AS n FROM approval').n;
  const second = await postLive(replayRaw);
  await check('同 nonce 重放 → 409 STATE_CONFLICT · approval 行数不增', () => {
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.code, 'STATE_CONFLICT');
    assert.equal(q('SELECT COUNT(*) AS n FROM approval').n, approvalCount1);
    assert.equal(q('SELECT version FROM object_state WHERE object_ref = ?', 'DEV-0004').version, 2);
  });

  // ⑤ 跨前缀同名 ref → 不误签；旧口令「我认」一律不再识别（口令只认「同意」）
  const rCross = await postLive(JSON.stringify(textEventOf('同意 other-domain/DEV-0005')));
  await check('同意 other-domain/DEV-0005 → 404 ANCHOR_NOT_FOUND · 跨域口令不误签', () => {
    assert.equal(rCross.status, 404, JSON.stringify(rCross.body));
    assert.equal(rCross.body.code, 'ANCHOR_NOT_FOUND');
    assert.equal(outcomeOf('DEV-0005'), null);
    assert.deepEqual(stateOf('DEV-0005'), { state: 'pending_sign', version: 1 });
  });
  const rCrossOld = await postLive(JSON.stringify(textEventOf(`我认 ${DOM}/DEV-0007`)));
  await check('旧口令「我认」→ 404 · 不再是签署口令', () => {
    assert.equal(rCrossOld.status, 404, JSON.stringify(rCrossOld.body));
    assert.equal(rCrossOld.body.code, 'ANCHOR_NOT_FOUND');
    assert.equal(consumedOf('nc_text'), null, '旧口令不得烧卡');
  });

  // ⑥ 加密事件体（encrypt 字段）→ 解出后照常落账
  issueNonce('nc_enc', 'DEV-0006');
  const rEnc = await postLive(encryptBody(eventOf('DEV-0006', 'nc_enc')));
  await check('加密体（AES-256-CBC）→ 200 · 落账', () => {
    assert.equal(rEnc.status, 200, JSON.stringify(rEnc.body));
    assert.equal(outcomeOf('DEV-0006'), 'accept');
  });

  // R3-建议-2：解密失败对外给统一文案，不带 crypto 库消息（细节只进服务端日志）
  const badEncRaw = JSON.stringify({ encrypt: '!!!not-base64!!!' });
  const badEncTs = Math.floor(Date.now() / 1000);
  const badEnc = verifyCallback(
    badEncRaw,
    {
      'x-lark-request-timestamp': String(badEncTs),
      'x-lark-request-nonce': 'nc_badenc',
      'x-lark-signature': signOf(badEncRaw, badEncTs, 'nc_badenc'),
    },
    Date.now()
  );
  await check('加密体解不开 → TOKEN_INVALID 固定文案，不透 crypto 库消息', () => {
    assert.equal(badEnc.ok, false);
    assert.equal(badEnc.code, 'TOKEN_INVALID');
    assert.equal(badEnc.message, '加密体解不开（解密失败）');
  });

  // R4-O-b：验签密钥未设 → 500 FEISHU_KEY_NOT_SET 固定文案，不透底层异常文本
  const savedKey = process.env.FEISHU_ENCRYPT_KEY;
  delete process.env.FEISHU_ENCRYPT_KEY;
  const rNoKey = await postLive(JSON.stringify({}));
  process.env.FEISHU_ENCRYPT_KEY = savedKey;
  await check('密钥未设置 → 500 FEISHU_KEY_NOT_SET 固定文案，不透底层异常', () => {
    assert.equal(rNoKey.status, 500);
    assert.equal(rNoKey.body.code, 'FEISHU_KEY_NOT_SET');
    assert.equal(rNoKey.body.message, '验签密钥未设置');
  });

  // R4-O-b：请求流错误（socket 中途断开）→ 413 固定文案，不透 socket/驱动异常文本
  const reqStream = new EventEmitter();
  reqStream.url = '/feishu/callback';
  reqStream.method = 'POST';
  let streamBody = null;
  const resStream = { writeHead() {}, end(b) { streamBody = JSON.parse(b); } };
  const routerStream = createFeishuRouter({ db, ontology });
  const streamP = routerStream(reqStream, resStream);
  reqStream.emit('error', Object.assign(new Error('socket hang up at 0x7f...'), { code: 'E_SOCKET' }));
  await streamP;
  await check('请求流错误 → 413 固定文案，不透底层异常', () => {
    assert.equal(streamBody.code, 'E_SOCKET');
    assert.equal(streamBody.message, '请求体读取失败');
  });

  // ⑦ K-1：口令不带 nonce → 只定位不签（4xx + 待签摘要）
  issueNonce('nc_text', 'DEV-0007', { params: { object_ref: 'DEV-0007', expected_version: 1 } });
  const rTextNoNonce = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/DEV-0007`)));
  await check('口令不带 nonce → 400 · 回报待签摘要 · approval 仍 NULL、对象不动', () => {
    assert.equal(rTextNoNonce.status, 400, JSON.stringify(rTextNoNonce.body));
    assert.equal(rTextNoNonce.body.need, 'nonce');
    assert.equal(rTextNoNonce.body.pending.approval_id, approvalOf['DEV-0007'].approval_id);
    assert.equal(rTextNoNonce.body.pending.expected_version, 1);
    assert.equal(outcomeOf('DEV-0007'), null);
    assert.deepEqual(stateOf('DEV-0007'), { state: 'pending_sign', version: 1 });
    assert.equal(consumedOf('nc_text'), null);
  });

  // ⑧ K-1 正向：口令带 nonce → 转同一把锁（handleCard）后落账
  const rTextWithNonce = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/DEV-0007 nc_text`)));
  await check('口令带 nonce → 200（走 handleCard，nonce 被消费）', () => {
    assert.equal(rTextWithNonce.status, 200, JSON.stringify(rTextWithNonce.body));
    assert.equal(outcomeOf('DEV-0007'), 'accept');
    assert.ok(consumedOf('nc_text'));
  });

  // ⑧b 真飞书实测缺口：ref 含 `#`（ticket#847219）口令定位不到 → parse 字符集须收 `#`
  //     夹具独立手插（seq 99），不进 REFS：REFS 第 29 位起被 ⑰ 系列手插用例占用
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('ticket#847219','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_99', 99, '${DOM}', 't-99', 'ticket#847219',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_99', 99, '${DOM}','sign','task','t-99','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  approvalOf['ticket#847219'] = { approval_id: 'ap_99', task: 't-99', params: { object_ref: 'ticket#847219', expected_version: 1 } };
  issueNonce('nc_hash', 'ticket#847219');
  const rHashNoNonce = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/ticket#847219`)));
  await check('ref 含 # 不带 nonce → 400 只定位 · 回报的是该单（不是 ANCHOR_NOT_FOUND）', () => {
    assert.equal(rHashNoNonce.status, 400, JSON.stringify(rHashNoNonce.body));
    assert.equal(rHashNoNonce.body.pending.object_ref, 'ticket#847219');
    assert.equal(consumedOf('nc_hash'), null);
  });
  const rHashWithNonce = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/ticket#847219 nc_hash`)));
  await check('ref 含 # 带 nonce → 200 落账 · nonce 消费', () => {
    assert.equal(rHashWithNonce.status, 200, JSON.stringify(rHashWithNonce.body));
    assert.equal(outcomeOf('ticket#847219'), 'accept');
    assert.ok(consumedOf('nc_hash'));
  });

  // ⑨ K-2：内核失败不得吞 nonce；补好本体后同卡可再签
  issueNonce('nc_null', 'DEV-0008');
  const nullRaw = JSON.stringify(eventOf('DEV-0008', 'nc_null'));
  const rNull1 = await post(noOnto.port, nullRaw);
  await check('K-2 未装本体点卡 → 5xx INTERNAL 固定文案 · nonce.consumed_at 仍 NULL', () => {
    assert.ok(rNull1.status >= 500, `实得 ${rNull1.status} ${JSON.stringify(rNull1.body)}`);
    assert.equal(rNull1.body.code, 'INTERNAL');
    assert.equal(rNull1.body.message, '内部错误', '回执不得透底层 e.message');
    assert.equal(consumedOf('nc_null'), null);
    assert.equal(outcomeOf('DEV-0008'), null);
  });
  const rNull2 = await postLive(nullRaw);
  await check('K-2 同卡补上本体后重签 → 200（卡没被烧掉）', () => {
    assert.equal(rNull2.status, 200, JSON.stringify(rNull2.body));
    assert.equal(outcomeOf('DEV-0008'), 'accept');
  });

  // ⑩ N-1：过期卡 → 409（本版不强制时效，只对显式写了 expires_at 的行判）
  issueNonce('nc_expired', 'DEV-0009', { expiresAt: '2026-12-01T00:00:00Z' });
  const rExpired = await postLive(JSON.stringify(eventOf('DEV-0009', 'nc_expired')));
  await check('N-1 已过期 nonce → 409 STATE_CONFLICT · 不落账', () => {
    assert.equal(rExpired.status, 409);
    assert.equal(rExpired.body.code, 'STATE_CONFLICT');
    assert.equal(outcomeOf('DEV-0009'), null);
    assert.equal(consumedOf('nc_expired'), null);
  });

  // ⑪ N-6：approval_id 显式 null 视同缺 → 以 nonce 行为准
  issueNonce('nc_nullap', 'DEV-0010');
  const rNullAp = await postLive(JSON.stringify(eventOf('DEV-0010', 'nc_nullap', { approvalId: null })));
  await check('N-6 approval_id 显式 null → 以 nonce 行为准，200', () => {
    assert.equal(rNullAp.status, 200, JSON.stringify(rNullAp.body));
    assert.equal(outcomeOf('DEV-0010'), 'accept');
  });

  // ⑫ N-3：只改 expected_version（不动 params）→ 摘要不符 → 400
  issueNonce('nc_ver', 'DEV-0011');
  const rBadVer = await postLive(JSON.stringify(eventOf('DEV-0011', 'nc_ver', { expectedVersion: 2 })));
  await check('N-3 改 expected_version → 400 摘要不符 · 不落账', () => {
    assert.equal(rBadVer.status, 400);
    assert.equal(rBadVer.body.code, 'INVALID_ARG');
    assert.equal(outcomeOf('DEV-0011'), null);
    assert.equal(consumedOf('nc_ver'), null);
  });
  // ⑬ N-2：卡片不带 expected_version → 400（不接受兜底成当前版本）
  issueNonce('nc_nover', 'DEV-0012', { expectedVersion: null, params: { object_ref: 'DEV-0012' } });
  const rNoVer = await postLive(
    JSON.stringify({
      schema: '2.0',
      event: {
        operator: { user_id: FU },
        action: { value: { action: 'sign', approval_id: approvalOf['DEV-0012'].approval_id, params: { object_ref: 'DEV-0012' }, nonce: 'nc_nover' } },
      },
    })
  );
  await check('N-2 缺 expected_version → 400 · 不落账 · nonce 已释放', () => {
    assert.equal(rNoVer.status, 400, JSON.stringify(rNoVer.body));
    assert.equal(rNoVer.body.code, 'INVALID_ARG');
    assert.equal(outcomeOf('DEV-0012'), null);
    assert.equal(consumedOf('nc_nover'), null);
  });

  // ⑭ K-2（三轮）：事件只带 open_id、不带 user_id → 401，open_id 不作身份。
  //     即使 open_id 的字符串恰是别人的 user_id（fu1 已映射）也须 401——否则等于凭字段名冒名。
  issueNonce('nc_openid', 'DEV-0010', { params: { object_ref: 'DEV-0010', expected_version: 1 } });
  const rOpenId = await postLive(
    JSON.stringify({
      schema: '2.0',
      event: {
        operator: { open_id: FU },
        action: { value: { action: 'sign', approval_id: approvalOf['DEV-0010'].approval_id, params: { object_ref: 'DEV-0010' }, expected_version: 1, nonce: 'nc_openid' } },
      },
    })
  );
  await check('K-2 只有 open_id（值=已映射的 user_id）→ 401 IDENTITY_NOT_MAPPED · approval 不变 · nonce 不消费', () => {
    assert.equal(rOpenId.status, 401, JSON.stringify(rOpenId.body));
    assert.equal(rOpenId.body.code, 'IDENTITY_NOT_MAPPED');
    assert.match(rOpenId.body.message, /身份串由网关塞入/);
    assert.equal(q('SELECT outcome FROM approval WHERE approval_id = ?', approvalOf['DEV-0010'].approval_id).outcome, 'accept', '已签过的单不得被改动');
    assert.equal(q('SELECT version FROM object_state WHERE object_ref = ?', 'DEV-0010').version, 2);
    assert.equal(consumedOf('nc_openid'), null);
  });

  // R7-R6-02：user_id 存在但 identity 表无映射 → 401 IDENTITY_NOT_MAPPED 固定文案，回执不带身份串
  const rNoMap = await postLive(
    JSON.stringify({
      schema: '2.0',
      event: { operator: { user_id: 'fu_nomap' }, action: { value: cardValueOf('DEV-0017', 'nc_nomap') } },
    })
  );
  await check('未映射身份串 → 401 IDENTITY_NOT_MAPPED · 文案不带 imUserId', () => {
    assert.equal(rNoMap.status, 401, JSON.stringify(rNoMap.body));
    assert.equal(rNoMap.body.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(rNoMap.body.message, 'identity 无映射');
    assert.ok(!rNoMap.body.message.includes('fu_nomap'), `回执透出内部身份串：${rNoMap.body.message}`);
  });

  // ── OD-04：卡片回调按 approval 所在域解 identity（同账号跨域双绑不再被全局歧义吃掉）──
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('DEV-0073','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_73', 73, '${DOM}', 't-73', 'DEV-0073',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_73', 73, '${DOM}','sign','task','t-73','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('DEV-0074','${DOM2}','tech-dev','pending_sign',1,'org','u2','${T}');
    INSERT INTO handoff_record VALUES ('rc_74', 74, '${DOM2}', 't-74', 'DEV-0074',
      'bot','b.triage','org','u2','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_74', 74, '${DOM2}','sign','task','t-74','u2','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  approvalOf['DEV-0073'] = { approval_id: 'ap_73', task: 't-73', params: { object_ref: 'DEV-0073', expected_version: 1 } };
  approvalOf['DEV-0074'] = { approval_id: 'ap_74', task: 't-74', params: { object_ref: 'DEV-0074', expected_version: 1 } };
  issueNonce('nc_od04_d1', 'DEV-0073');
  issueNonce('nc_od04_d2', 'DEV-0074', { domain: DOM2 });
  const od04CardEvent = (approvalId, nonce, ref) => ({
    schema: '2.0', header: { event_type: 'card.action.trigger' },
    event: { operator: { user_id: FUD }, action: { value: { action: 'sign', approval_id: approvalId, params: { object_ref: ref, expected_version: 1 }, expected_version: 1, nonce } } },
  });

  const rOd04d1 = await postLive(JSON.stringify(od04CardEvent('ap_73', 'nc_od04_d1', 'DEV-0073')));
  await check('OD-04 双绑 · DOM 卡回调按本域解 identity → 200 落账（全局歧义不再误拒）', () => {
    assert.equal(rOd04d1.status, 200, JSON.stringify(rOd04d1.body));
    assert.equal(outcomeOf('DEV-0073'), 'accept');
  });

  const rOd04d2 = await postLive(JSON.stringify(od04CardEvent('ap_74', 'nc_od04_d2', 'DEV-0074')));
  await check('OD-04 双绑 · DOM2 卡回调按本域解 identity → 200 落账', () => {
    assert.equal(rOd04d2.status, 200, JSON.stringify(rOd04d2.body));
    assert.equal(outcomeOf('DEV-0074'), 'accept');
  });

  issueNonce('nc_od04_cross', 'DEV-0073');
  const rOd04cross = await postLive(JSON.stringify({
    schema: '2.0', header: { event_type: 'card.action.trigger' },
    event: { operator: { user_id: FU2 }, action: { value: { action: 'sign', approval_id: 'ap_73', params: { object_ref: 'DEV-0073', expected_version: 1 }, expected_version: 1, nonce: 'nc_od04_cross' } } },
  }));
  await check('OD-04 跨域：他域身份点本域卡 → 401 IDENTITY_NOT_MAPPED · nonce 不消费', () => {
    assert.equal(rOd04cross.status, 401, JSON.stringify(rOd04cross.body));
    assert.equal(rOd04cross.body.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(consumedOf('nc_od04_cross'), null);
  });

  const rOd04text = await postLive(JSON.stringify({
    schema: '2.0', event: { operator: { user_id: FUD }, message: { text: '同意' } },
  }));
  await check('OD-04 纯消息回调（无 approval_id）双绑仍全局歧义 → 401 IDENTITY_NOT_MAPPED', () => {
    assert.equal(rOd04text.status, 401, JSON.stringify(rOd04text.body));
    assert.equal(rOd04text.body.code, 'IDENTITY_NOT_MAPPED');
  });

  // ── OD-04 回退全局分支夹具：approval 查不到 / approval_id 非字符串 → 回退全局口径，不误按空域误拒 ──
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('DEV-0075','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_75', 75, '${DOM}', 't-75', 'DEV-0075',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_75', 75, '${DOM}','sign','task','t-75','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('DEV-0076','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
    INSERT INTO handoff_record VALUES ('rc_76', 76, '${DOM}', 't-76', 'DEV-0076',
      'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
    INSERT INTO approval VALUES ('ap_76', 76, '${DOM}','sign','task','t-76','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
  `);
  approvalOf['DEV-0075'] = { approval_id: 'ap_75', task: 't-75', params: { object_ref: 'DEV-0075', expected_version: 1 } };
  approvalOf['DEV-0076'] = { approval_id: 'ap_76', task: 't-76', params: { object_ref: 'DEV-0076', expected_version: 1 } };
  const od04FallbackEvent = (approvalId, nonce, ref) => ({
    schema: '2.0', header: { event_type: 'card.action.trigger' },
    event: { operator: { user_id: FU }, action: { value: { action: 'sign', approval_id: approvalId, params: { object_ref: ref, expected_version: 1 }, expected_version: 1, nonce } } },
  });

  issueNonce('nc_od04_missing', 'DEV-0075');
  const rOd04missing = await postLive(JSON.stringify(od04FallbackEvent('ap_ghost_missing', 'nc_od04_missing', 'DEV-0075')));
  await check('OD-04 回退：approval_id 指向不存在的 approval 行 → 回退全局单行身份（不误按空域误拒），nonce/approval 不符 → 400', () => {
    assert.equal(rOd04missing.status, 400, JSON.stringify(rOd04missing.body));
    assert.equal(rOd04missing.body.code, 'INVALID_ARG');
    assert.equal(consumedOf('nc_od04_missing'), null, '400 出口不消费 nonce');
    assert.equal(outcomeOf('DEV-0075'), null, '不落账');
  });

  issueNonce('nc_od04_nonstr', 'DEV-0076');
  const rOd04nonstr = await postLive(JSON.stringify(od04FallbackEvent(7, 'nc_od04_nonstr', 'DEV-0076')));
  await check('OD-04 回退：approval_id 为非字符串 → 回退全局单行身份，nonce/approval 不符 → 400', () => {
    assert.equal(rOd04nonstr.status, 400, JSON.stringify(rOd04nonstr.body));
    assert.equal(rOd04nonstr.body.code, 'INVALID_ARG');
    assert.equal(consumedOf('nc_od04_nonstr'), null, '400 出口不消费 nonce');
    assert.equal(outcomeOf('DEV-0076'), null, '不落账');
  });

  // R7-R6-02：审批在 approval 表已不存在 → ANCHOR_NOT_FOUND 固定文案，回执不带 approvalId。
  // nonce.approval_id 有外键约束，孤儿审批行无法经 HTTP 夹具造出；直调 runKernel 覆盖该缺失分支。
  const rGhostKernel = await runKernel(db, ontology, {
    orgId: 'u1',
    domainId: DOM,
    approvalId: 'ap_ghost_kernel',
    action: 'sign',
    expectedVersion: 1,
  });
  await check('签字请求不存在 → ANCHOR_NOT_FOUND · 文案不带 approvalId', () => {
    assert.equal(rGhostKernel.ok, false);
    assert.equal(rGhostKernel.error.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rGhostKernel.error.message, '签字请求不存在');
    assert.ok(!rGhostKernel.error.message.includes('ap_ghost_kernel'), `回执透出内部 approvalId：${rGhostKernel.error.message}`);
  });
  // ⑭ bindSession 接线：带会话锚（event.context.dsh_session_id）的卡片点击 → 绑定 + 落链
  issueNonce('nc_bind', 'DEV-0013');
  const bindEvent = {
    schema: '2.0',
    event: {
      operator: { user_id: FU },
      context: { dsh_session_id: 's-cb' },
      action: { value: cardValueOf('DEV-0013', 'nc_bind') },
    },
  };
  const rBind = await postLive(JSON.stringify(bindEvent));
  await check('回调带会话锚 → 200 · bind.ok · task_link 1 行 · seal_link 1 行 chain=ok', () => {
    assert.equal(rBind.status, 200, JSON.stringify(rBind.body));
    assert.equal(rBind.body.bind?.ok, true, JSON.stringify(rBind.body.bind));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-cb'").get().n, 1);
    if (!sealReady) throw Object.assign(new Error(`seal 未装（${SEAL_BIN}）：落链无法测量`), { nm: true });
    const link = db.prepare("SELECT * FROM seal_link WHERE dsh_session_id = 's-cb'").get();
    assert.ok(link, 'seal_link 应有 1 行');
    assert.equal(link.verified_chain, 'ok');
  });
  await check('不带会话锚的回调不绑（不造 id）：已有 task_link 行数不变', () => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    assert.ok(before >= 1);
    // 前面 ①–⑬ 的事件都没带 context，故 task_link 只应有 s-cb 这 1 行
    assert.equal(before, 1, `不带锚的事件不得写 task_link（实得 ${before} 行）`);
  });


  // ⑮ anchor 非字符串（{} / 123 / ["x"]）→ 视同无锚：不绑、不烧卡、签署照常 200
  {
    const before = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const results = [];
    for (const [ref, bad] of [
      ['DEV-0014', {}],
      ['DEV-0015', 123],
      ['DEV-0016', ['x']],
    ]) {
      issueNonce(`nc_bad_${ref}`, ref);
      results.push(
        await postLive(
          JSON.stringify({
            schema: '2.0',
            event: { operator: { user_id: FU }, context: { dsh_session_id: bad }, action: { value: cardValueOf(ref, `nc_bad_${ref}`) } },
          })
        )
      );
    }
    await check('⑮ 非字符串锚（{} / 123 / ["x"]）→ 不绑 · 不烧卡 · 三单均 200', () => {
      for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, before, '不得因坏锚新增 task_link');
      assert.equal(outcomeOf('DEV-0014'), 'accept');
      assert.equal(outcomeOf('DEV-0015'), 'accept');
      assert.equal(outcomeOf('DEV-0016'), 'accept');
    });
  }

  // ⑮b bindSession 抛错：500 + 卡不烧（nonce 释放）→ 修好后同一张卡可重试
  {
    issueNonce('nc_bindboom', 'DEV-0020');
    const rawB = JSON.stringify({
      schema: '2.0',
      event: { operator: { user_id: FU }, context: { dsh_session_id: 's-boom' }, action: { value: cardValueOf('DEV-0020', 'nc_bindboom') } },
    });
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO task_link')) throw new Error('boom: task_link');
      return origPrepare(sql);
    };
    let first;
    try {
      first = await postLive(rawB);
    } finally {
      db.prepare = origPrepare;
    }
    const consumedAfter = consumedOf('nc_bindboom');
    const retry = await postLive(rawB);
    await check('⑮b bind 抛错 → 500 · nonce 已释放 · 复原后重试 200（卡没烧）', () => {
      assert.equal(first.status, 500, JSON.stringify(first.body));
      assert.equal(first.body.code, 'INTERNAL');
      assert.equal(consumedAfter, null, 'nonce 必须释放');
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(outcomeOf('DEV-0020'), 'accept');
    });
  }

  // ⑮c 幽灵 task（approval 在、没有交接跳）→ 404 · task_link 零残留 · nonce 释放
  {
    db.exec("DELETE FROM handoff_record WHERE task_id = 't-17'");
    issueNonce('nc_ghost', 'DEV-0017');
    const rGhost = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: { operator: { user_id: FU }, context: { dsh_session_id: 's-ghost' }, action: { value: cardValueOf('DEV-0017', 'nc_ghost') } },
      })
    );
    await check('⑮c 幽灵 task 带锚 → 404 ANCHOR_NOT_FOUND · task_link 零残留 · nonce 释放', () => {
      assert.equal(rGhost.status, 404, JSON.stringify(rGhost.body));
      assert.equal(rGhost.body.code, 'ANCHOR_NOT_FOUND');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-ghost'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_link WHERE dsh_session_id = 's-ghost'").get().n, 0);
      assert.equal(consumedOf('nc_ghost'), null);
    });
  }

  // ⑮d 绑定失败但签署成功：链能落，但必须说清「链证归属既有会话」
  {
    const pre = bindSession(db, { dsh_session_id: 's-occupy', domain_id: DOM, task_id: 't-18' });
    assert.equal(pre.ok, true, JSON.stringify(pre));
    issueNonce('nc_occupy', 'DEV-0018');
    const rOcc = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: { operator: { user_id: FU }, context: { dsh_session_id: 's-fresh' }, action: { value: cardValueOf('DEV-0018', 'nc_occupy') } },
      })
    );
    await check('⑮d task 已被占 → 200 · bind.ok=false(retryable=false) · seal 归既有会话 · 回执带 warning', () => {
      assert.equal(rOcc.status, 200, JSON.stringify(rOcc.body));
      assert.equal(rOcc.body.bind?.ok, false, JSON.stringify(rOcc.body.bind));
      assert.equal(rOcc.body.bind.retryable, false);
      assert.ok(rOcc.body.bind.reason);
      if (!sealReady) throw Object.assign(new Error('seal 未装：链归属无法测量'), { nm: true });
      assert.equal(rOcc.body.result.seal.session_id, 's-occupy');
      assert.match(String(rOcc.body.warning), /链证归属既有会话 s-occupy/);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE task_id = 't-18'").get().n, 1);
    });
  }

  // ⑮e 口令路径带锚 → 绑定成功（覆盖攻面 1 的正向）
  {
    issueNonce('nc_textbind', 'DEV-0019', { params: { object_ref: 'DEV-0019', expected_version: 1 } });
    const rText = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: { operator: { user_id: FU }, context: { dsh_session_id: 's-text' }, message: { text: `同意 ${DOM}/DEV-0019 nc_textbind` } },
      })
    );
    await check('⑮e 口令路径带锚 → 200 · bind.ok=true · task_link 归属该锚', () => {
      assert.equal(rText.status, 200, JSON.stringify(rText.body));
      assert.equal(rText.body.bind?.ok, true, JSON.stringify(rText.body.bind));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-text'").get().n, 1);
    });
  }

  // ⑯ 锚守门加严：ZWSP / NBSP / NUL 中缀 / 控制字符 / 257 字符 → 视同无锚
  {
    const beforeSession = db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n;
    const beforeTask = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const cases = [
      ['DEV-0021', '\u200b'], // 只有 ZWSP
      ['DEV-0022', '\u00a0'], // 只有 NBSP
      ['DEV-0023', 'a\u0000b'], // NUL 中缀
      ['DEV-0024', 'a\u0007b'], // 控制字符
      ['DEV-0025', 'x'.repeat(257)], // 超长
      ['DEV-0028', '\ud83d'], // 孤立代理（非 well-formed UTF-16）
    ];
    const results = [];
    for (const [ref, bad] of cases) {
      issueNonce(`nc_bad2_${ref}`, ref);
      results.push(
        await postLive(
          JSON.stringify({
            schema: '2.0',
            event: { operator: { user_id: FU }, context: { dsh_session_id: bad }, action: { value: cardValueOf(ref, `nc_bad2_${ref}`) } },
          })
        )
      );
    }
    await check('⑯ ZWSP / NBSP / NUL 中缀 / 控制字符 / 257 字符 / 孤立代理锚 → 不绑 · 不烧卡 · 六单均 200 · session_link 零新增', () => {
      for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n, beforeSession);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, beforeTask);
    });
  }

  // ⑯b 已结束会话不复用：sign 照走，但绑定被拒、链落不了（no-session）、不出 warning
  {
    issueNonce('nc_ended', 'DEV-0026');
    const rEnded = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: { operator: { user_id: FU }, context: { dsh_session_id: 's-end' }, action: { value: cardValueOf('DEV-0026', 'nc_ended') } },
      })
    );
    await check('⑯b 已结束会话 → 200 · bind.ok=false(STATE_CONFLICT) · seal no-session · 无 warning', () => {
      assert.equal(rEnded.status, 200, JSON.stringify(rEnded.body));
      assert.equal(rEnded.body.bind?.ok, false, JSON.stringify(rEnded.body.bind));
      assert.equal(rEnded.body.bind.code, 'STATE_CONFLICT');
      assert.match(String(rEnded.body.bind.message), /会话已结束/);
      assert.equal(rEnded.body.bind.retryable, false);
      assert.equal(rEnded.body.result.seal.written, false);
      assert.equal(rEnded.body.result.seal.reason, 'no-session');
      assert.equal('warning' in rEnded.body, false, JSON.stringify(rEnded.body));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_link WHERE dsh_session_id = 's-end'").get().n, 0);
    });
  }

  // ⑯c 成功路径不许多出 warning 字段
  {
    issueNonce('nc_clean', 'DEV-0027');
    const rClean = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: { operator: { user_id: FU }, context: { dsh_session_id: 's-ok' }, action: { value: cardValueOf('DEV-0027', 'nc_clean') } },
      })
    );
    await check('⑯c bind.ok=true → 回执无 warning 字段', () => {
      assert.equal(rClean.status, 200, JSON.stringify(rClean.body));
      assert.equal(rClean.body.bind?.ok, true);
      assert.equal('warning' in rClean.body, false, JSON.stringify(rClean.body));
    });
  }

  // ⑰ IM 三元组推导锚（宿主塞入位：card.action.trigger 原生不带 chat_id/root_id，由 dsh 网关塞进 ev.context）
  //     无 context.dsh_session_id 时按 { channel, open_chat_id, open_message_id ?? root_id } 推导（消息级）
  {
    const before = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0029','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_29', 29, '${DOM}', 't-29', 'DEV-0029',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_29', 29, '${DOM}','sign','task','t-29','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0029'] = { approval_id: 'ap_29', task: 't-29', params: { object_ref: 'DEV-0029', expected_version: 1 } };
    issueNonce('nc_derive', 'DEV-0029');
    const rDerive = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: {
          operator: { user_id: FU },
          context: { open_chat_id: 'oc_dsh', root_id: 'om_topic_a', open_message_id: 'om_a' }, // 宿主塞入位：root 与 message 同时给，取 message
          action: { value: cardValueOf('DEV-0029', 'nc_derive') },
        },
      })
    );
    await check('⑰ 无 context.dsh_session_id，按三元组推导（消息级，root/message 同给取 message）→ 200 · bind.ok · task_link +1 · seal_link chain=ok', () => {
      assert.equal(rDerive.status, 200, JSON.stringify(rDerive.body));
      assert.equal(rDerive.body.bind?.ok, true, JSON.stringify(rDerive.body.bind));
      assert.equal(rDerive.body.bind.dsh_session_id, 'feishu:oc_dsh:om_a');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, before + 1);
      assert.equal(db.prepare("SELECT task_id FROM task_link WHERE dsh_session_id = 'feishu:oc_dsh:om_a'").get()?.task_id, 't-29');
      if (!sealReady) throw Object.assign(new Error(`seal 未装（${SEAL_BIN}）：落链无法测量`), { nm: true });
      const link = db.prepare("SELECT * FROM seal_link WHERE dsh_session_id = 'feishu:oc_dsh:om_a'").get();
      assert.ok(link, 'seal_link 应有 1 行');
      assert.equal(link.verified_chain, 'ok');
    });

    // ⑰-b 同 task 换一条消息（同话题）第二签 → 409 STATE_CONFLICT · nonce 已释放 · task_link 行数不变
    //     消息级下同话题两条消息锚不同，task 已绑第一条 ⇒ 第二条走「task 已绑会话」闸
    issueNonce('nc_derive2', 'DEV-0029');
    const taskLinkBefore = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const sessionLinkBefore = db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n;
    const rDerive2 = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: {
          operator: { user_id: FU },
          context: { open_chat_id: 'oc_dsh', root_id: 'om_topic_a', open_message_id: 'om_b' }, // 同 task，同话题，另一条消息
          action: { value: cardValueOf('DEV-0029', 'nc_derive2') },
        },
      })
    );
    await check('⑰-b 同 task 换消息（同话题）第二签 → 409 STATE_CONFLICT · nonce 已释放 · task_link / session_link 行数不变', () => {
      assert.equal(rDerive2.status, 409, JSON.stringify(rDerive2.body));
      assert.equal(rDerive2.body.code, 'STATE_CONFLICT');
      // bind 子对象须真带失败因：光看顶层码分不清「会话冲突闸」与「版本冲突」，两条路径同码
      assert(rDerive2.body.bind && rDerive2.body.bind.ok === false, 'bind 子对象须存在且 ok=false');
      assert.equal(rDerive2.body.bind.code, 'STATE_CONFLICT', 'bind.code 须为 STATE_CONFLICT');
      assert(/task 已绑会话/.test(rDerive2.body.bind.message), 'bind.message 须带「task 已绑会话」');
      assert.equal(consumedOf('nc_derive2'), null, 'nonce 必须释放');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, taskLinkBefore);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n, sessionLinkBefore);
    });

    // ⑰-c 仅 chat_id（无 root / message）→ 推导不出 → 不绑不造 · task_link 0 新增 · 签署照常 200
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0030','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_30', 30, '${DOM}', 't-30', 'DEV-0030',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_30', 30, '${DOM}','sign','task','t-30','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0030'] = { approval_id: 'ap_30', task: 't-30', params: { object_ref: 'DEV-0030', expected_version: 1 } };
    const before30 = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const linkBefore = db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n;
    issueNonce('nc_chatonly', 'DEV-0030');
    const rChatOnly = await postLive(
      JSON.stringify({
        schema: '2.0',
        event: {
          operator: { user_id: FU },
          context: { open_chat_id: 'oc_dsh' }, // 只有 chat，没有 root / message
          action: { value: cardValueOf('DEV-0030', 'nc_chatonly') },
        },
      })
    );
    await check('⑰-c 仅 chat_id → 推导不出 → 不绑不造 · task_link 0 新增 · 签署照常 200', () => {
      assert.equal(rChatOnly.status, 200, JSON.stringify(rChatOnly.body));
      assert.equal(rChatOnly.body.bind, null, JSON.stringify(rChatOnly.body));
      assert.equal(outcomeOf('DEV-0030'), 'accept');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, before30);
      // 只断言「本用例没新增」，不断言 ⑰ 落了哪行——否则本用例与 ⑰ 夹具耦合，单跑即假红
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n, linkBefore);
    });
  }

  // ⑱ 宿主转发入口 POST /feishu/host-event：信任边界 = dsh 服务器 + 共享密钥，不走飞书验签
  //     dsh 消费长连接后把 context 塞好（dsh_session_id / root_id）再转发；密钥未设时路由 503。
  {
    const HOST_TOKEN = 'm2-stub-host-token'; // 测试专用，只在本件内设，不读外层环境
    process.env.SOFAGENT_HOST_TOKEN = HOST_TOKEN;

    const hostBody = (ref, nonce, context) =>
      JSON.stringify({
        schema: '2.0',
        event: {
          type: 'im.message.receive_v1',
          operator: { user_id: FU },
          context,
          message: { text: `同意 ${DOM}/${ref} ${nonce}` },
        },
      });

    // ⑱ 带正确 token + dsh 塞锚 → 200 · bind.ok · task_link +1
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0031','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_31', 31, '${DOM}', 't-31', 'DEV-0031',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_31', 31, '${DOM}','sign','task','t-31','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0031'] = { approval_id: 'ap_31', task: 't-31', params: { object_ref: 'DEV-0031', expected_version: 1 } };
    issueNonce('nc_host1', 'DEV-0031');
    const before31 = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const rHost = await postHost(hostBody('DEV-0031', 'nc_host1', { dsh_session_id: 'feishu:oc_x:om_root' }), { token: HOST_TOKEN });
    await check('⑱ 正确 X-Host-Token + dsh 塞锚 → 200 · bind.ok · task_link +1', () => {
      assert.equal(rHost.status, 200, JSON.stringify(rHost.body));
      assert.equal(rHost.body.bind?.ok, true, JSON.stringify(rHost.body.bind));
      assert.equal(rHost.body.bind.dsh_session_id, 'feishu:oc_x:om_root');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, before31 + 1);
      assert.equal(outcomeOf('DEV-0031'), 'accept');
    });

    // ⑱-b 错 token → 401 HOST_TOKEN_INVALID · 不碰库（nonce 不消费、不签名）
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0032','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_32', 32, '${DOM}', 't-32', 'DEV-0032',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_32', 32, '${DOM}','sign','task','t-32','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0032'] = { approval_id: 'ap_32', task: 't-32', params: { object_ref: 'DEV-0032', expected_version: 1 } };
    issueNonce('nc_host2', 'DEV-0032');
    const snap32 = {
      task: db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n,
      sess: db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n,
      state: db.prepare("SELECT state, version FROM object_state WHERE object_ref = 'DEV-0032'").get(),
    };
    const rBad = await postHost(hostBody('DEV-0032', 'nc_host2', { dsh_session_id: 'feishu:oc_x:om_root' }), { token: 'wrong-token' });
    await check('⑱-b 错 X-Host-Token → 401 HOST_TOKEN_INVALID · 不碰库', () => {
      assert.equal(rBad.status, 401, JSON.stringify(rBad.body));
      assert.equal(rBad.body.code, 'HOST_TOKEN_INVALID');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, snap32.task);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_link').get().n, snap32.sess);
      assert.equal(consumedOf('nc_host2'), null, 'nonce 不得被消费');
      assert.equal(outcomeOf('DEV-0032'), null, '不得签名');
      assert.deepEqual(
        db.prepare("SELECT state, version FROM object_state WHERE object_ref = 'DEV-0032'").get(),
        snap32.state,
        '对象状态不得变'
      );
    });

    // ⑱-c 缺 SOFAGENT_HOST_TOKEN → 503 HOST_TOKEN_NOT_SET（不静默放行）
    //     独立单 + 独立 nonce：不与 ⑱-b 共状态，免前序用例污染把它连带拖红（⑰-c 的旧病灶）
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0034','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_34', 34, '${DOM}', 't-34', 'DEV-0034',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_34', 34, '${DOM}','sign','task','t-34','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0034'] = { approval_id: 'ap_34', task: 't-34', params: { object_ref: 'DEV-0034', expected_version: 1 } };
    issueNonce('nc_host4', 'DEV-0034');
    delete process.env.SOFAGENT_HOST_TOKEN;
    const rNoKey = await postHost(hostBody('DEV-0034', 'nc_host4', { dsh_session_id: 'feishu:oc_x:om_root' }), { token: 'any' });
    await check('⑱-c 未设 SOFAGENT_HOST_TOKEN → 503 HOST_TOKEN_NOT_SET · nonce 不消费', () => {
      assert.equal(rNoKey.status, 503, JSON.stringify(rNoKey.body));
      assert.equal(rNoKey.body.code, 'HOST_TOKEN_NOT_SET');
      assert.equal(consumedOf('nc_host4'), null, '缺密钥时 nonce 不得被消费');
      assert.equal(outcomeOf('DEV-0034'), null, '缺密钥时不得签名');
    });
    process.env.SOFAGENT_HOST_TOKEN = HOST_TOKEN;

    // ⑱-d 正确 token 但 ev.context 无锚 → 200 · bind=null（与 ⑰-c 同口径）
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0033','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_33', 33, '${DOM}', 't-33', 'DEV-0033',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_33', 33, '${DOM}','sign','task','t-33','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0033'] = { approval_id: 'ap_33', task: 't-33', params: { object_ref: 'DEV-0033', expected_version: 1 } };
    issueNonce('nc_host3', 'DEV-0033');
    const before33 = db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n;
    const rNoAnchor = await postHost(hostBody('DEV-0033', 'nc_host3', {}), { token: HOST_TOKEN });
    await check('⑱-d 正确 token 但 context 无锚 → 200 · bind=null · task_link 0 新增', () => {
      assert.equal(rNoAnchor.status, 200, JSON.stringify(rNoAnchor.body));
      assert.equal(rNoAnchor.body.bind, null, JSON.stringify(rNoAnchor.body));
      assert.equal(outcomeOf('DEV-0033'), 'accept');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_link').get().n, before33);
    });

    delete process.env.SOFAGENT_HOST_TOKEN; // 收尾清场：不让后续用例意外看到本密钥

    // ⑱-e 卡 C-A3：host-event 路由处理完后打一行 JSON 请求日志（route / type / nonce 前 8 位 / action / status / ms），
    //      不含 token、密钥、完整 value。此前 console 对 host-event 零请求日志，飞书「点了没反应」事后无从追溯点击是否到达。
    {
      const HOST_TOKEN_LOG = 'm2-stub-host-token-log';
      process.env.SOFAGENT_HOST_TOKEN = HOST_TOKEN_LOG;
      db.exec(`
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-0035','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
        INSERT INTO handoff_record VALUES ('rc_35', 35, '${DOM}', 't-35', 'DEV-0035',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_35', 35, '${DOM}','sign','task','t-35','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      approvalOf['DEV-0035'] = { approval_id: 'ap_35', task: 't-35', params: { object_ref: 'DEV-0035', expected_version: 1 } };
      issueNonce('nc_hostlog_abcd1234efgh', 'DEV-0035', { messageId: 'om_hostlog' });
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.map(String).join(' ')); };
      let rLog;
      try {
        rLog = await postHost(
          JSON.stringify({
            schema: '2.0',
            header: { event_type: 'card.action.trigger' },
            event: { type: 'card.action.trigger', operator: { user_id: FU }, context: { open_message_id: 'om_hostlog' }, action: { value: cardValueOf('DEV-0035', 'nc_hostlog_abcd1234efgh') } },
          }),
          { token: HOST_TOKEN_LOG }
        );
      } finally {
        console.log = origLog;
      }
      await check('⑱-e host-event 点击 → 回执 200 带 toast · 打 1 行 JSON 请求日志（route/nonce 前 8 位/action/status）· 不含 token 与完整 nonce', () => {
        assert.equal(rLog.status, 200, JSON.stringify(rLog.body));
        assert.equal(rLog.body.toast?.type, 'success', '宿主转发的点击同样带 toast');
        const logLine = lines.find((l) => l.includes('"route":"feishu/host-event"'));
        assert.ok(logLine, `须打 host-event 请求日志，实得 ${JSON.stringify(lines)}`);
        const j = JSON.parse(logLine);
        assert.equal(j.route, 'feishu/host-event');
        assert.equal(j.type, 'card.action.trigger');
        assert.equal(j.nonce, 'nc_hostl', 'nonce 只留前 8 位');
        assert.equal(j.action, 'sign');
        assert.equal(j.status, 200);
        assert.equal(typeof j.ms, 'number');
        assert.ok(typeof j.ts === 'string' && j.ts.endsWith('Z'));
        assert.equal(logLine.includes(HOST_TOKEN_LOG), false, '日志不得含宿主密钥');
        assert.equal(logLine.includes('nc_hostlog_abcd1234efgh'), false, '日志不得含完整 nonce');
        assert.equal(logLine.includes('user_id'), false, '日志不含 operator / value 原文');
      });
      delete process.env.SOFAGENT_HOST_TOKEN;
    }
  }

  // ⑲ 签后改卡面（PATCH 已发消息）——「落账在前、改卡面在后」是本节唯一的不变量。
  //     夹具用 card.action.trigger 按钮事件（operator_id + action.value + context.open_message_id）驱动，
  //     不用文本口令：文本路径没有「被点的那张卡」，拿它做夹具等于没测。
  {
    // 40–42 是成功侧（㉕–㉘）；43–46 是失败侧（㉙–㉟）：同一批夹具形态，各自独立单号互不串状态
    const FIX5 = ['DEV-0040', 'DEV-0041', 'DEV-0042', 'DEV-0043', 'DEV-0044', 'DEV-0045', 'DEV-0046'];
    FIX5.forEach((ref, i) => {
      const n = 40 + i;
      db.exec(`
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('${ref}','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
        INSERT INTO handoff_record VALUES ('rc_${n}', ${n}, '${DOM}', 't-${n}', '${ref}',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_${n}', ${n}, '${DOM}','sign','task','t-${n}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      approvalOf[ref] = { approval_id: `ap_${n}`, task: `t-${n}`, params: { object_ref: ref, expected_version: 1 } };
    });

    // fake 飞书：取票 0 + PATCH 1。每次 PATCH 都记一行，包含「抵达这一刻库里的 outcome」
    //   —— ㉘ 的观测点就在这里：把 PATCH 挪到内核调用之前，这列必然是 null。
    const patchLog = [];
    let patchFail = false;
    let watchRef = null;
    // 每张卡「此刻的卡面」：按 message_id 存，成功的 PATCH 后写覆盖先写——与真飞书同形。
    //   patchLog 只记到达顺序，看不出终态；双击场景要看的就是终态（㉙-b）。
    const cardFace = new Map();
    /**
     * 等第 n 次 PATCH 抵达（卡 C-A2 起改卡面为 fire-and-forget：PATCH 在 HTTP 响应**之后**才发出，
     * 回执回来那一刻 patchLog 可能还没记到）。断言语义不变——仍是「PATCH 必须发出 / 抵达时库里已落账 / 卡面终态」，
     * 只是观测点从「响应返回时」改为「等到它发出（上限 3s）」。等到即回 true；超时回 false 由调用方的断言判红。
     */
    const waitPatched = async (n, ms = 3000) => {
      const until = Date.now() + ms;
      while (patchLog.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      return patchLog.length >= n;
    };
    /** 等「某张卡被改成某标题」：卡面终态类断言用（结果卡 / 未通过卡写的是同一张 message_id） */
    const waitFace = async (messageId, ms = 3000) => {
      const until = Date.now() + ms;
      while (!cardFace.has(messageId) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      return cardFace.get(messageId);
    };
    /** 「零 PATCH」类断言的负向观测：等一个后台窗口再判——PATCH 在响应后才发出，响应返回那一刻没记到不算数 */
    const settlePatches = () => new Promise((r) => setTimeout(r, 150));
    const fakeFeishu = http.createServer((req, res) => {
      let buf = '';
      req.on('data', (d) => (buf += d));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (String(req.url).includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 't-patch' }));
          return;
        }
        patchLog.push({ method: req.method, url: String(req.url), raw: buf, outcomeAtArrival: watchRef ? outcomeOf(watchRef) : 'unwatched' });
        if (!patchFail) cardFace.set(decodeURIComponent(String(req.url).split('/').pop()), JSON.parse(JSON.parse(buf).content));
        res.end(JSON.stringify(patchFail ? { code: 99991, msg: 'patch refused' } : { code: 0, data: { message_id: 'om_patched' } }));
      });
    });
    await new Promise((r) => fakeFeishu.listen(0, '127.0.0.1', r));
    process.env.FEISHU_BASE = `http://127.0.0.1:${fakeFeishu.address().port}`;
    process.env.FEISHU_APP_ID = 'app-id-for-test';
    process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';

    /** 发一次点击并返回 {status, body}；messageId 为 undefined 时连 context 都不给。每次请求头的 nonce 随机，不撞重放窗 */
    const failClick = async (value, messageId, tag = crypto.randomBytes(6).toString('hex'), user = FU) => {
      const ts = Math.floor(Date.now() / 1000);
      const raw = JSON.stringify({ schema: '2.0', event: { operator: { user_id: user }, context: { open_message_id: messageId }, action: { value } } });
      const res = await fetch(`http://127.0.0.1:${live.port}/feishu/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': String(ts), 'x-lark-request-nonce': tag, 'x-lark-signature': signOf(raw, ts, tag) },
        body: raw,
      });
      return { status: res.status, body: await res.json() };
    };
    /** patchLog[from] 那次 PATCH 发出的卡面 */
    const lastPatch = (from) => {
      const p = patchLog[from];
      return p ? { method: p.method, url: p.url, card: JSON.parse(JSON.parse(p.raw).content) } : null;
    };

    /** 按钮事件；messageId 为 undefined 时连 context 都不给（等于「网关没塞」） */
    const clickOf = (ref, nonce, messageId) => ({
      schema: '2.0',
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { user_id: FU },
        ...(messageId === undefined ? {} : { context: { open_message_id: messageId } }),
        action: { value: cardValueOf(ref, nonce) },
      },
    });

    // ㉔ 结果态卡（纯函数）：无按钮、标题「已同意/已拒绝：<ref>」、两态文案 + 操作人。
    //     现口径：有标题写标题（没标题回落编号）；版本挪小字行；正文操作人写人名（没传 operatorName 才回落 org_id）。
    await check('㉔ 结果态卡：无按钮 · 标题「已同意/已拒绝：<标题或编号>」· 版本进小字行 · accept 绿 / reject 红 + 操作人写人名', async () => {
      const { toFeishuCardDone } = await import('../src/card.mjs');
      const acc = toFeishuCardDone({ object_ref: 'DEV-0040', version: 3, outcome: 'accept', by: 'u1', title: '差旅报销单', operatorName: '李强' });
      const rej = toFeishuCardDone({ object_ref: 'DEV-0040', version: 3, outcome: 'reject', by: 'u1' });
      for (const shell of [acc, rej]) {
        assert.deepEqual(Object.keys(shell).sort(), ['config', 'elements', 'header']);
      assert.ok(
        !(shell.elements ?? []).some((e) => e?.tag === 'action'),
        '结果态卡不得含 action 模块——留按钮等于让一张已消费的卡继续可点'
      );
      assert.doesNotMatch(JSON.stringify(shell), /已签：|已认可|已退回/, '审批文案不得残留旧词');
    }
    assert.equal(acc.header.title.content, '已同意：差旅报销单');
    assert.equal(rej.header.title.content, '已拒绝：DEV-0040', '没标题回落编号');
    assert.equal(acc.header.template, 'green');
    assert.equal(rej.header.template, 'red');
    assert.match(JSON.stringify(acc), /已同意/);
    assert.match(JSON.stringify(rej), /已拒绝/);
    assert.equal(acc.elements[0].text.content, '已同意 · 操作人 李强。', '正文操作人写人名，不写机器号');
    assert.equal(rej.elements[0].text.content, '已拒绝 · 操作人 u1。', '没传 operatorName 才回落 org_id');
    const note = acc.elements.find((e) => e.tag === 'note');
    assert.equal(note.elements[0].content, 'DEV-0040 · v3', '编号与版本进小字行');
    });

    // ㉕ 落账 + PATCH 成功 → 200；回执不再带 card_update（卡 C-A2：PATCH 后台落，不进回执）· PATCH 打 /messages/om_a
    watchRef = 'DEV-0040';
    issueNonce('nc_p1', 'DEV-0040', { messageId: 'om_a' });
    const idx40 = patchLog.length;
    const rPatch = await postLive(JSON.stringify(clickOf('DEV-0040', 'nc_p1', 'om_a')));
    await waitPatched(idx40 + 1);
    await check('㉕ 落账 + PATCH 成功 → 200 · 回执无 card_update · PATCH 打 /messages/om_a', () => {
      assert.equal(rPatch.status, 200, JSON.stringify(rPatch.body));
      assert.equal(rPatch.body.card_update, undefined, '卡 C-A2：改卡面 fire-and-forget，回执不再带 card_update');
      assert.equal(patchLog.length, idx40 + 1);
      const p = patchLog[idx40];
      assert.equal(p.method, 'PATCH');
      assert.ok(p.url.endsWith('/open-apis/im/v1/messages/om_a'), p.url);
      const sent = JSON.parse(p.raw);
      assert.equal(typeof sent.content, 'string', 'body.content 必须是 JSON 串（飞书不收嵌套对象）');
      assert.match(sent.content, /已同意：DEV-0040/, sent.content);
      assert.doesNotMatch(sent.content, /（v1）/, '版本号挪小字行，标题不再带括号版本');
      assert.equal(outcomeOf('DEV-0040'), 'accept');
      assert.ok(consumedOf('nc_p1'));
    });

    // ㉖ PATCH 失败 → 仍 200 · 回执无 card_update（失败只进日志）· 不回滚签署
    watchRef = 'DEV-0041';
    patchFail = true;
    issueNonce('nc_p2', 'DEV-0041', { messageId: 'om_b' });
    const idx41 = patchLog.length;
    const rPatchFail = await postLive(JSON.stringify(clickOf('DEV-0041', 'nc_p2', 'om_b')));
    await waitPatched(idx41 + 1);
    patchFail = false;
    await check('㉖ PATCH 失败 → 仍 200 · 签署不回滚（outcome 仍 accept）· 回执无 card_update', () => {
      assert.equal(rPatchFail.status, 200, JSON.stringify(rPatchFail.body));
      assert.equal(rPatchFail.body.card_update, undefined, '卡 C-A2：PATCH 失败不进回执，只进服务端日志');
      assert.equal(rPatchFail.body.result?.ok, true, '签署本身必须仍报成功');
      assert.equal(outcomeOf('DEV-0041'), 'accept', '改卡面失败不得回滚签署');
      assert.ok(consumedOf('nc_p2'));
      assert.equal(patchLog.length, idx41 + 1, 'PATCH 确实发过一次（只是被拒）');
    });

    // ㉗ 无 message_id → 200 · 不调 PATCH · 回执无 card_update
    issueNonce('nc_p3', 'DEV-0042');
    const idxNoMsg = patchLog.length;
    const rNoMsg = await postLive(JSON.stringify(clickOf('DEV-0042', 'nc_p3', undefined)));
    await settlePatches();
    await check('㉗ 无 message_id → 200 · 不调 PATCH（请求数 0 增）· 回执无 card_update', () => {
      assert.equal(rNoMsg.status, 200, JSON.stringify(rNoMsg.body));
      assert.equal(patchLog.length, idxNoMsg, '没有 message_id 时不得发 PATCH');
      assert.equal(rNoMsg.body.card_update, undefined, JSON.stringify(rNoMsg.body.card_update));
      assert.equal(outcomeOf('DEV-0042'), 'accept');
    });

    // ㉘ 落账在前：PATCH 抵达那一刻，库里该 approval 已经是 accept
    await check('㉘ PATCH 抵达时库里已是 accept（把 PATCH 挪到内核之前，这条必红）', () => {
      assert.equal(patchLog[idx40]?.outcomeAtArrival, 'accept', `签字路径 PATCH 到时 outcome=${patchLog[idx40]?.outcomeAtArrival}`);
      assert.equal(patchLog[idx41]?.outcomeAtArrival, 'accept', 'PATCH 失败那次也须是落账之后才发的');
    });

    // ㉘-b 签成了但那次 PATCH 没改成（㉖ 的卡，卡面还停在「待签」带按钮）：飞书恢复后再点 →
    //      仍 409（nonce 已用，不重复签），但要把结果卡补上——否则这张卡永远是一张
    //      「可点、点了只回 409」的待签卡，人永远不知道其实已经签成了。
    //      补写的是**结果卡**（按库里的 outcome），不是「未通过」：库说签成了，卡面就得说签成了。
    {
      const before = patchLog.length;
      const stateBefore = db.prepare("SELECT state, version, holder_ref FROM object_state WHERE object_ref = 'DEV-0041'").get();
      const hopsBefore = db.prepare('SELECT COUNT(*) AS n FROM handoff_record WHERE object_ref = ?').get('DEV-0041').n;
      const rAgain = await failClick(cardValueOf('DEV-0041', 'nc_p2'), 'om_b', 'nc_repatch2');
      const arrived = await waitPatched(before + 1);
      await check('㉘-b 签成但改卡面失败 → 恢复后再点：仍 409 · 补写「已同意」· 卡面不再是待签', () => {
        assert.equal(rAgain.status, 409, JSON.stringify(rAgain.body));
        assert.equal(rAgain.body.code, 'STATE_CONFLICT');
        assert.equal(rAgain.body.card_update, undefined, '回执结构不变');
        assert.ok(arrived, '要补写一次结果卡（PATCH 在响应后发出，须等到）');
        assert.equal(patchLog.length, before + 1, '要补写一次结果卡');
        const p = lastPatch(before);
        assert.ok(p.url.endsWith('/open-apis/im/v1/messages/om_b'), p.url);
        assert.equal(p.card.header.title.content, '已同意：DEV-0041');
        assert.equal(cardFace.get('om_b')?.header.title.content, '已同意：DEV-0041', '卡面终态须是结果卡');
        assert.equal(outcomeOf('DEV-0041'), 'accept', '补写卡面不得再动库');
        assert.deepEqual(
          db.prepare("SELECT state, version, holder_ref FROM object_state WHERE object_ref = 'DEV-0041'").get(),
          stateBefore,
          '补写卡面不得再动对象状态'
        );
        assert.equal(
          db.prepare('SELECT COUNT(*) AS n FROM handoff_record WHERE object_ref = ?').get('DEV-0041').n,
          hopsBefore,
          '重放不得再落一跳交接'
        );
      });
    }

    // ㉙–㉜ 点后必改卡面·失败侧：此前失败路径卡面纹丝不动——点过期卡回 409，卡上什么都不显示，
    //     人只看到「点了没反应」。三类同域失败（已用过 / 已过期 / 版本不对）都得把原卡改成「未通过」，
    //     且 HTTP 状态码与回执 code 一律不变（改卡面是附加动作，不是协议变更）。
    //     未知 nonce（㉜）：库里无行即无域可判，不得凭卡面自带 display 改任意 message_id（R1-03 跨域改卡面）→ 零 PATCH。
    {
      // ㉙ 已用过：同一张卡再点 → 409 不变 · 卡面仍是「已同意」。
      //     这张卡的 nonce 已消费、审批已决 = 上一次点击签成了，这张卡该是结果卡。
      //     重放按库里的**事实**补写**同一张结果卡**（幂等）——绝不能贴「未通过」：
      //     手滑再点一下就把绿色「已同意」盖成灰色「未通过」，人会以为签失败了（库里其实是 accept）。
      //     此前这里恰恰把「盖成未通过」写成了判据；中间一版又改成「不发 PATCH」，那会漏掉 ㉘-b。
      const idxUsed = patchLog.length;
      const faceBefore = JSON.stringify(cardFace.get('om_a'));
      const rUsed = await failClick(cardValueOf('DEV-0040', 'nc_p1'), 'om_a', 'nc_used2');
      await waitPatched(idxUsed + 1);
      await check('㉙ 已签成的卡再点 → 仍 409 STATE_CONFLICT · 补写的是同一张结果卡 · 卡面终态仍是「已同意」· 库不动', () => {
        assert.equal(rUsed.status, 409, JSON.stringify(rUsed.body));
        assert.equal(rUsed.body.code, 'STATE_CONFLICT');
        assert.equal(rUsed.body.card_update, undefined, '回执结构不变：失败回执不带 card_update');
        assert.equal(patchLog.length, idxUsed + 1, '重放会补写一次（幂等）');
        const p = lastPatch(idxUsed);
        assert.equal(p.card.header.title.content, '已同意：DEV-0040', '补写的必须是结果卡，不得是「未通过」');
        assert.equal(p.card.header.template, 'green');
        assert.equal(JSON.stringify(cardFace.get('om_a')), faceBefore, '卡面终态与重放前一字不差');
        assert.equal(outcomeOf('DEV-0040'), 'accept', '失败点击不得改动已落账的结果');
      });

      // ㉙-b 另一枚未消费的 nonce 点同一对象（审批已决、对象已推进）：走内核拒绝出口，这张卡贴「未通过」；
      //      上一张卡的「已同意」不受影响（两张卡两个 message_id，各管各的卡面）。
      //      内核原话是版本过期（CAS 版本闸先于「请求已决」闸），这里照抄不替它改写。
      issueNonce('nc_p1b', 'DEV-0040', { messageId: 'om_a2' });
      const idxDecided = patchLog.length;
      const rDecided = await failClick(cardValueOf('DEV-0040', 'nc_p1b'), 'om_a2', 'nc_decided2');
      await waitPatched(idxDecided + 1);
      await check('㉙-b 另一枚 nonce 点已决审批 → 409 · 这张卡贴「未通过 · 版本过期」· 原「已同意」卡不受影响', () => {
        assert.equal(rDecided.status, 409, JSON.stringify(rDecided.body));
        assert.equal(rDecided.body.code, 'STATE_CONFLICT');
        assert.equal(patchLog.length, idxDecided + 1);
        const p = lastPatch(idxDecided);
        assert.ok(p.url.endsWith('/open-apis/im/v1/messages/om_a2'), p.url);
        assert.equal(p.card.header.title.content, '这张卡办不了：DEV-0040');
        assert.match(p.card.elements[0].text.content, /版本过期：期望 1，当前 2/, '内核原话照给，放正文');
        assert.equal(p.card.elements.find((e) => e.tag === 'note').elements[0].content, 'DEV-0040 · v1 · STATE_CONFLICT', '错误码进小字行');
        assert.equal(cardFace.get('om_a')?.header.title.content, '已同意：DEV-0040', '另一张卡的卡面不得被改');
        assert.equal(outcomeOf('DEV-0040'), 'accept');
        assert.equal(consumedOf('nc_p1b'), null, '内核拒绝须释放 nonce');
      });

      // ㉚ 版本不对（所有者真机踩到的那种）：卡钉 v1、对象已是 v3 → 409 · 原卡改「未通过」
      db.exec(`UPDATE object_state SET version = 3 WHERE object_ref = 'DEV-0043'`);
      issueNonce('nc_p5', 'DEV-0043', { messageId: 'om_e' });
      const idxStale = patchLog.length;
      const rStale = await failClick(cardValueOf('DEV-0043', 'nc_p5'), 'om_e', 'nc_stale2');
      await waitPatched(idxStale + 1);
      await check('㉚ 版本过期（卡 v1 · 对象 v3）→ 仍 409 · 原卡改「未通过」· nonce 释放（释放后仍可再点，仍是 409）', () => {
        assert.equal(rStale.status, 409, JSON.stringify(rStale.body));
        assert.equal(rStale.body.code, 'STATE_CONFLICT');
        assert.equal(consumedOf('nc_p5'), null, '内核拒绝须释放 nonce');
        const p = lastPatch(idxStale);
        assert.equal(p.card.header.title.content, '这张卡办不了：DEV-0043', p.card.header.title.content);
        assert.match(p.card.elements[0].text.content, /^原因：这张卡对不上现在这一版/, '正文第一句是错误码的人话，不是码本身');
        assert.doesNotMatch(p.card.elements[0].text.content, /STATE_CONFLICT/, '错误码挪小字行，不留在正文');
        assert.equal(p.card.elements.find((e) => e.tag === 'note').elements[0].content, 'DEV-0043 · v1 · STATE_CONFLICT', '错误码进小字行');
        assert.match(p.card.elements[0].text.content, /版本过期：期望 1，当前 3/, '原因须是内核原话');
      });

      // ㉛ 已过期 → 409 不变 · 原卡改「未通过」（未消费，PATCH 只此一次）
      issueNonce('nc_p6', 'DEV-0044', { expiresAt: '2026-12-01T00:00:00Z', messageId: 'om_f' });
      const idxExp = patchLog.length;
      const rExp = await failClick(cardValueOf('DEV-0044', 'nc_p6'), 'om_f', 'nc_exp2');
      await waitPatched(idxExp + 1);
      await check('㉛ 已过期卡 → 仍 409 STATE_CONFLICT · 原卡改「未通过」', () => {
        assert.equal(rExp.status, 409, JSON.stringify(rExp.body));
        assert.equal(consumedOf('nc_p6'), null);
        assert.equal(patchLog.length, idxExp + 1);
        assert.equal(q("SELECT message_id FROM nonce WHERE nonce = 'nc_p6'").message_id, 'om_f', 'R1-09 ③：同域过期 nonce 指本卡 message_id 仍 409 + PATCH 1（保住原行为）');
        const p = lastPatch(idxExp);
        assert.ok(p.url.endsWith('/open-apis/im/v1/messages/om_f'), p.url);
        assert.equal(p.card.header.title.content, '这张卡办不了：DEV-0044', p.card.header.title.content);
        assert.match(p.card.elements[0].text.content, /^原因：这张卡对不上现在这一版/, '正文先给人话');
        assert.equal(p.card.elements.find((e) => e.tag === 'note').elements[0].content, 'DEV-0044 · v1 · STATE_CONFLICT', '错误码进小字行');
      });

      // ㉜ 未知编号：nonce 行不存在 → 无域可判 → 零 PATCH（R1-03：跨域者可用未知 nonce + 任意 message_id 改别域卡面）
      const idxGhost = patchLog.length;
      const ghost = { action: 'sign', params: { object_ref: 'DEV-0040', expected_version: 1 }, expected_version: 1, nonce: 'nc_ghost_never_issued', display: { object_ref: 'DEV-0040', version: 1 } };
      const rGhost = await failClick(ghost, 'om_g', 'nc_ghost2');
      await settlePatches(); // 零 PATCH 判据须等一个后台窗口：fire-and-forget 下「此刻没发」不等于「不会发」
      await check('㉜ 未知 nonce → 仍 404 ANCHOR_NOT_FOUND · 零 PATCH（无域可判不得改卡面）', () => {
        assert.equal(rGhost.status, 404, JSON.stringify(rGhost.body));
        assert.equal(rGhost.body.code, 'ANCHOR_NOT_FOUND');
        assert.equal(patchLog.length, idxGhost, '未知 nonce 不得发 PATCH');
        assert.equal(cardFace.get('om_g'), undefined, '任意 message_id 的卡面不得被改');
      });

      // ㉝ 无 message_id 的失败点击 → 不发 PATCH、回执不变（网关没塞消息号时无从改起）
      //     版本过期的造法与所有者真机情形同形：卡钉 v1，库里对象已推进（不是改卡面版本——那会先撞摘要锁）
      db.exec(`UPDATE object_state SET version = 4 WHERE object_ref = 'DEV-0045'`);
      issueNonce('nc_p7', 'DEV-0045');
      const idxNoId = patchLog.length;
      const rNoId = await failClick(cardValueOf('DEV-0045', 'nc_p7'), undefined, 'nc_noid');
      await settlePatches();
      await check('㉝ 失败但无 message_id → 仍 409 STATE_CONFLICT · 不发 PATCH · 回执不带 card_update', () => {
        assert.equal(rNoId.status, 409, JSON.stringify(rNoId.body));
        assert.equal(rNoId.body.code, 'STATE_CONFLICT');
        assert.equal(patchLog.length, idxNoId, '没有 message_id 时不得发 PATCH');
        assert.equal(rNoId.body.card_update, undefined);
      });

      // ㉝-b–e R1-09（message_id 绑定 · 迁移 0005）：跨域身份先在 approval 域解不开 → 401 IDENTITY_NOT_MAPPED · 零 PATCH · nonce 不消费（㉝-b/㉝-c）；
      //      未回填（NULL）的老行一律零 PATCH；同域已消费 nonce 指另一张卡 message_id → 403 CARD_MISMATCH 零 PATCH（㉝-e）。
      //      （同域过期 nonce 指本卡 message_id → 仍 409 + PATCH 1 见 ㉛；跨域过期/已消费指他域卡面正是残余-A/B 两种形态。）
      issueNonce('nc_d2_exp', 'DEV-0044', { domain: DOM2, expiresAt: '2026-12-01T00:00:00Z', messageId: 'om_d2_own' });
      const idxD2A = patchLog.length;
      const rD2A = await failClick(cardValueOf('DEV-0044', 'nc_d2_exp'), 'om_d1_victim', 'nc_d2a', FU2);
      await settlePatches();
      await check('㉝-b R1-09 跨域 ✗ 他域身份点本域过期卡 → 401 IDENTITY_NOT_MAPPED · 零 PATCH · nonce 不消费', () => {
        assert.equal(rD2A.status, 401, JSON.stringify(rD2A.body));
        assert.equal(rD2A.body.code, 'IDENTITY_NOT_MAPPED');
        assert.equal(patchLog.length, idxD2A, '对不上号的 message_id 不得发 PATCH');
        assert.equal(cardFace.get('om_d1_victim'), undefined, '他域卡面纹丝不动');
      });
      issueNonce('nc_d2_used', 'DEV-0044', { domain: DOM2, messageId: 'om_d2_own2' });
      db.prepare("UPDATE nonce SET consumed_at = ? WHERE nonce = 'nc_d2_used'").run(T);
      const idxD2B = patchLog.length;
      const rD2B = await failClick(cardValueOf('DEV-0044', 'nc_d2_used'), 'om_d1_victim2', 'nc_d2b', FU2);
      await settlePatches();
      await check('㉝-c R1-09 跨域 ✗ 他域身份点本域已消费卡 → 401 IDENTITY_NOT_MAPPED · 零 PATCH · 他域卡面不动', () => {
        assert.equal(rD2B.status, 401, JSON.stringify(rD2B.body));
        assert.equal(rD2B.body.code, 'IDENTITY_NOT_MAPPED');
        assert.equal(patchLog.length, idxD2B, '已消费 nonce 也不得指他域 message_id 改卡面');
        assert.equal(cardFace.get('om_d1_victim2'), undefined, '他域卡面纹丝不动');
      });
      // 老库未回填（message_id NULL）：不做不匹配判定（码不变），但一律零 PATCH（宁停原样）
      issueNonce('nc_legacy_exp', 'DEV-0044', { expiresAt: '2026-12-01T00:00:00Z' });
      const idxLeg = patchLog.length;
      const rLeg = await failClick(cardValueOf('DEV-0044', 'nc_legacy_exp'), 'om_legacy_any', 'nc_leg');
      await settlePatches();
      await check('㉝-d 未回填（message_id NULL）过期 nonce → 仍 409 STATE_CONFLICT · 零 PATCH（宁停原样）', () => {
        assert.equal(rLeg.status, 409, JSON.stringify(rLeg.body));
        assert.equal(rLeg.body.code, 'STATE_CONFLICT');
        assert.equal(patchLog.length, idxLeg, '未回填的行不得发 PATCH');
        assert.equal(cardFace.get('om_legacy_any'), undefined, '任何 message_id 的卡面都不得被改');
      });
      // 同域已消费 nonce 指另一张卡的 message_id → 403（replay 只能补写回本卡，不能拿旧卡改别的卡面）
      const idxReuse = patchLog.length;
      const rReuse = await failClick(cardValueOf('DEV-0040', 'nc_p1'), 'om_a_other', 'nc_reuse');
      await settlePatches();
      await check('㉝-e 同域已消费 nonce 指另一张卡 message_id → 403 CARD_MISMATCH · 零 PATCH', () => {
        assert.equal(rReuse.status, 403, JSON.stringify(rReuse.body));
        assert.equal(rReuse.body.code, 'CARD_MISMATCH');
        assert.equal(patchLog.length, idxReuse, '不得拿旧卡改别的卡面');
        assert.equal(cardFace.get('om_a_other'), undefined);
        assert.equal(cardFace.get('om_a')?.header.title.content, '已同意：DEV-0040', '原卡面不动');
      });

      // ㉝-f R1-12 回归（功能）：文本口令路径没有「被点的那张卡」——发卡成功后 message_id 已回填到 nonce 行，
      //      用户按提示补「同意 <domain>/<ref> <nonce>」必须仍 200 落账，而不是被点击绑定闸拦成 403 CARD_MISMATCH。
      //      夹具形态同 sendCard 回填后的行（message_id 非空）；文本路径无消息可 PATCH → 卡面零 PATCH。
      db.exec(`
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-0049','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
        INSERT INTO handoff_record VALUES ('rc_49', 49, '${DOM}', 't-49', 'DEV-0049',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_49', 49, '${DOM}','sign','task','t-49','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      approvalOf['DEV-0049'] = { approval_id: 'ap_49', task: 't-49', params: { object_ref: 'DEV-0049', expected_version: 1 } };
      issueNonce('nc_text_mid', 'DEV-0049', { messageId: 'om_text_sent' });
      const boundRow = q('SELECT message_id FROM nonce WHERE nonce = ?', 'nc_text_mid');
      const idxText = patchLog.length;
      const rTextMid = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/DEV-0049 nc_text_mid`)));
      await settlePatches();
      await check('㉝-f R1-12 文本口令带已回填 message_id 的 nonce → 200 · outcome=accept · 卡面零 PATCH', () => {
        assert.equal(boundRow?.message_id, 'om_text_sent', '夹具须是 sendCard 回填后的行（message_id 非空）');
        assert.equal(rTextMid.status, 200, JSON.stringify(rTextMid.body));
        assert.equal(rTextMid.body.ok, true);
        assert.equal(rTextMid.body.card_update, undefined, '文本路径无消息可改卡面');
        assert.equal(outcomeOf('DEV-0049'), 'accept');
        assert.ok(consumedOf('nc_text_mid'), '文本口令带正确 nonce 应消费该 nonce');
        assert.equal(patchLog.length, idxText, '文本口令路径不得发 PATCH');
      });

      // ㉞ 改失败卡面这一次 PATCH 自己失败 → HTTP 状态码与回执原样（不得升级成 500，也不得吞成 200）
      db.exec(`UPDATE object_state SET version = 4 WHERE object_ref = 'DEV-0046'`);
      issueNonce('nc_p8', 'DEV-0046', { messageId: 'om_h' });
      const idxPf = patchLog.length;
      patchFail = true;
      const rPf = await failClick(cardValueOf('DEV-0046', 'nc_p8'), 'om_h', 'nc_pf');
      const pfArrived = await waitPatched(idxPf + 1);
      patchFail = false;
      await check('㉞ 失败点击 + 改卡面也失败 → 仍 409 STATE_CONFLICT · 回执不带 card_update · 不抛 500', () => {
        assert.equal(rPf.status, 409, JSON.stringify(rPf.body));
        assert.equal(rPf.body.code, 'STATE_CONFLICT');
        assert.equal(rPf.body.card_update, undefined);
        assert.ok(pfArrived, 'PATCH 须发过一次（只是被拒）');
        assert.equal(patchLog.length, idxPf + 1, 'PATCH 须发过一次（只是被拒）');
        assert.equal(consumedOf('nc_p8'), null, '内核拒绝须释放 nonce');
      });

      // ㉟ 「未通过」卡是终态：不留任何旧词，不带按钮，颜色置灰
      await check('㉟ 未通过卡文案：无「我认 / 不认 / 已签 / 待签」残留 · header 置灰 · 无 action 模块', () => {
        const p = lastPatch(idxStale);
        const text = JSON.stringify(p.card);
        assert.doesNotMatch(text, /我认|不认|已签：|已认可|已退回|待签：|待你签：/);
        assert.doesNotMatch(text, /未通过：/, '「未通过：」旧标题词不得残留（现口径是「这张卡办不了：」）');
        assert.equal(p.card.header.template, 'grey');
        assert.deepEqual(Object.keys(p.card).sort(), ['config', 'elements', 'header']);
      });
    }

    // ㊱–㊳ toFeishuCardFailed 纯函数形状（与结果态卡同壳：三键 · 无 action · 不抛以外的输入一律拒）
    {
      const { toFeishuCardFailed } = await import('../src/card.mjs');
      const ok = toFeishuCardFailed({ object_ref: 'X-1', version: 2, code: 'STATE_CONFLICT', message: '版本过期：期望 2，当前 3' });
      await check('㊱ toFeishuCardFailed → 三键壳 · 标题「这张卡办不了：<标题或编号>」· 正文先给人话再带 message 原文 · 错误码进小字行', () => {
        assert.deepEqual(Object.keys(ok).sort(), ['config', 'elements', 'header']);
        assert.equal(ok.header.template, 'grey');
        assert.equal(ok.header.title.content, '这张卡办不了：X-1', '没标题回落编号');
        assert.doesNotMatch(ok.elements[0].text.content, /STATE_CONFLICT/, '错误码不留在正文');
        assert.equal(ok.elements.find((e) => e.tag === 'note').elements[0].content, 'X-1 · v2 · STATE_CONFLICT', '错误码进小字行');
        assert.match(ok.elements[0].text.content, /^原因：这张卡对不上现在这一版/, '正文先给人话');
        assert.match(ok.elements[0].text.content, /版本过期：期望 2，当前 3/);
        assert.ok(!(ok.elements ?? []).some((e) => e?.tag === 'action'));
      });
      await check('㊲ 缺 object_ref / 缺 code → 抛（调用方 bug 明着崩，不拼半张卡）', () => {
        assert.throws(() => toFeishuCardFailed({ version: 1, code: 'X' }), /缺 object_ref/);
        assert.throws(() => toFeishuCardFailed({ object_ref: 'X', version: 1 }), /缺 code/);
      });
      await check('㊳ version 非整数 → 小字行不带版本号（未知编号时取不到版本，不写「vNaN」）', () => {
        const noVer = toFeishuCardFailed({ object_ref: 'X', version: null, code: 'ANCHOR_NOT_FOUND' });
        assert.equal(noVer.header.title.content, '这张卡办不了：X');
        assert.equal(noVer.elements.find((e) => e.tag === 'note').elements[0].content, 'X · ANCHOR_NOT_FOUND', '小字行不写 vNaN');
        assert.doesNotMatch(noVer.elements[0].text.content, /NaN|undefined|null/);
      });
    }

    // ㊴–㊵ 并发输家出口（CAS `changes=0`）：出厂单进程从读 nonce 行到 CAS 之间没有 await，这一支到不了
    //     （实测：200 击 dL273=0 / dL239=199）；多进程共库时才可达。这里用 prepare 拦截把 CAS
    //     判成「已被别人抢走」，等价于输家的视角。口径必须与「已用过」出口一致——
    //     审批已决 ⇒ 补写结果卡（赢家那次改卡面可能没改成，卡面会永远停在待签）；
    //     审批未决 ⇒ 不动（赢家尚在途；若其改卡面被拒，卡面停在待签，下一次点击由「已用过」出口按库里结果补写；替它贴等于对一张未决的单写结果）。
    {
      db.exec(`
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-0047','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
        INSERT INTO handoff_record VALUES ('rc_47', 47, '${DOM}', 't-47', 'DEV-0047',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_47', 47, '${DOM}','sign','task','t-47','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-0048','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
        INSERT INTO handoff_record VALUES ('rc_48', 48, '${DOM}', 't-48', 'DEV-0048',
          'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_48', 48, '${DOM}','sign','task','t-48','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      approvalOf['DEV-0047'] = { approval_id: 'ap_47', task: 't-47', params: { object_ref: 'DEV-0047', expected_version: 1 } };
      approvalOf['DEV-0048'] = { approval_id: 'ap_48', task: 't-48', params: { object_ref: 'DEV-0048', expected_version: 1 } };
      issueNonce('nc_cas1', 'DEV-0047', { messageId: 'om_cas' });
      issueNonce('nc_cas2', 'DEV-0048', { messageId: 'om_cas2' });
      // 47 的审批已决（赢家已落账）：只动审批行、留着 nonce 未消费——正是输家那一侧看到的样子
      // approval 有 CHECK：outcome 与 decided_at 必须同生同灭，故一并写
      db.prepare("UPDATE approval SET outcome = 'accept', decided_at = ? WHERE approval_id = 'ap_47'").run(T);

      const origPrepare = db.prepare.bind(db);
      let casForceFail = false;
      db.prepare = (sql) => {
        const stmt = origPrepare(sql);
        // 只拦 CAS 那一句（`SET consumed_at = ?`）；releaseNonce 是 `SET consumed_at = NULL`，不得误拦
        if (casForceFail && typeof sql === 'string' && sql.includes('SET consumed_at = ?')) {
          return { run: () => ({ changes: 0 }) };
        }
        return stmt;
      };
      let rCas1;
      let rCas2;
      let idxCas1;
      let idxCas2;
      try {
        casForceFail = true;
        idxCas1 = patchLog.length;
        rCas1 = await failClick(cardValueOf('DEV-0047', 'nc_cas1'), 'om_cas', 'nc_cas_a');
        casForceFail = false;
      } finally {
        db.prepare = origPrepare;
      }
      // 先等 ㊴ 那次补写抵达，再取 ㊵ 的基线：否则 ㊴ 的后台 PATCH 会在 ㊵ 的计数窗口里落，判成「未决也改了卡面」
      await waitPatched(idxCas1 + 1);
      const origPrepare2 = db.prepare.bind(db);
      db.prepare = (sql) => {
        const stmt = origPrepare2(sql);
        if (casForceFail && typeof sql === 'string' && sql.includes('SET consumed_at = ?')) {
          return { run: () => ({ changes: 0 }) };
        }
        return stmt;
      };
      try {
        casForceFail = true;
        idxCas2 = patchLog.length;
        rCas2 = await failClick(cardValueOf('DEV-0048', 'nc_cas2'), 'om_cas2', 'nc_cas_b');
        casForceFail = false;
      } finally {
        db.prepare = origPrepare2;
      }
      await settlePatches(); // ㊵ 的「未决不动卡面」是负向判据：须等后台窗口过了再判
      await check('㊴ 并发输家出口（CAS changes=0）· 审批已决 → 仍 409 · 补写结果卡「已同意」· 库不动', () => {
        assert.equal(rCas1.status, 409, JSON.stringify(rCas1.body));
        assert.equal(rCas1.body.code, 'STATE_CONFLICT');
        assert.equal(patchLog.length, idxCas1 + 1, '已决时必须补写一次结果卡');
        const p = lastPatch(idxCas1);
        assert.ok(p.url.endsWith('/open-apis/im/v1/messages/om_cas'), p.url);
        assert.equal(p.card.header.title.content, '已同意：DEV-0047');
        assert.equal(cardFace.get('om_cas')?.header.title.content, '已同意：DEV-0047', '卡面终态须是结果卡');
        assert.equal(outcomeOf('DEV-0047'), 'accept', '补写卡面不得再动库');
      });
      await check('㊵ 并发输家出口（CAS changes=0）· 审批未决 → 仍 409 · 不动卡面（不替赢家贴结果）', () => {
        assert.equal(rCas2.status, 409, JSON.stringify(rCas2.body));
        assert.equal(rCas2.body.code, 'STATE_CONFLICT');
        assert.equal(patchLog.length, idxCas2, '未决时不得改卡面');
        assert.equal(cardFace.get('om_cas2'), undefined, '这张卡一次都不该被改');
        assert.equal(outcomeOf('DEV-0048'), null, '未决审批不得被写');
      });
    }

    // ⑳ 卡面说人话 · 点击后卡面的料从哪来（三级：display 优先 → 库查回落 → 编号兜底）
    //     · 签署路径不动：以下每条都先断言状态码 / code / outcome / nonce 消费，再断言卡面；
    //     · display 不入 digestParams，所以「改卡上的标题」不构成篡改——旧 nonce 照样验得过（反向守卫）；
    //     · display 随按钮 value 走，等于公开面：不得夹带 token / secret。
    {
      // 夹具：DEV-0050~53，handoff 带交件人与说明；单据 title 由 B 块迁移建列后才查得到，
      //       本提交内 titleOf 查不到列即回空串（回落 display / 编号）——判据只认「display 优先」这一级，
      //       库查回落那一级等 B 落地后由 ㊾ 补（查不到列时该条必须仍过）。
      const FIX8 = ['DEV-0050', 'DEV-0051', 'DEV-0052', 'DEV-0053'];
      FIX8.forEach((ref, i) => {
        const n = 50 + i;
        db.exec(`
          INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
            VALUES ('${ref}','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
          INSERT INTO handoff_record VALUES ('rc_${n}', ${n}, '${DOM}', 't-${n}', '${ref}',
            'bot','b.triage','org','u1','pass',NULL,'发票齐全','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
          INSERT INTO approval VALUES ('ap_${n}', ${n}, '${DOM}','sign','task','t-${n}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
        `);
        approvalOf[ref] = { approval_id: `ap_${n}`, task: `t-${n}`, params: { object_ref: ref, expected_version: 1 } };
      });
      /** 带展示料的卡片值：digest 只吃 action / params / expected_version，display 加键不影响 nonce 行上的摘要 */
      const shownValueOf = (ref, nonce, display) => ({
        action: 'sign',
        approval_id: approvalOf[ref].approval_id,
        params: approvalOf[ref].params,
        expected_version: 1,
        nonce,
        display: { object_ref: ref, version: 1, actions: [], ...display },
      });
      const titleOfCard = (messageId) => cardFace.get(messageId)?.header?.title?.content;
      const bodyOfCard = (messageId) => cardFace.get(messageId)?.elements?.[0]?.text?.content;
      const noteOfCard = (messageId) => cardFace.get(messageId)?.elements?.find((e) => e.tag === 'note')?.elements?.[0]?.content;

      // ㊶ 签署成功：标题取自卡上的 display（①级），操作人取 org_node.name（u1 → 甲）
      issueNonce('nc_f8_1', 'DEV-0050', { messageId: 'om_f8_1' });
      const r50 = await failClick(shownValueOf('DEV-0050', 'nc_f8_1', { title: '张三的差旅报销', type_name: '技术开发对象（新单）', submitter_name: 'b.triage', note: '发票齐全' }), 'om_f8_1', 'nc_f8_tag1');
      await waitFace('om_f8_1');
      await check('㊶ 签成 → 结果卡标题取卡上 display 的标题 · 正文操作人是人名（org_node.name）', () => {
        assert.equal(r50.status, 200, JSON.stringify(r50.body));
        assert.equal(outcomeOf('DEV-0050'), 'accept');
        assert.equal(titleOfCard('om_f8_1'), '已同意：张三的差旅报销', '标题取自 display，不写机器编号');
        assert.equal(bodyOfCard('om_f8_1'), '已同意 · 操作人 甲。', '操作人写人名：u1 在 org_node 里叫「甲」');
        assert.equal(noteOfCard('om_f8_1'), 'DEV-0050 · v1', '编号与版本进小字行');
      });

      // ㊷ 内核拒绝（版本过期，所有者真机那条）：未通过卡标题取 display，错误码进小字行、正文先给人话
      db.exec(`UPDATE object_state SET version = 3 WHERE object_ref = 'DEV-0051'`);
      issueNonce('nc_f8_2', 'DEV-0051', { messageId: 'om_f8_2' });
      const r51 = await failClick(shownValueOf('DEV-0051', 'nc_f8_2', { title: '李四的采购申请' }), 'om_f8_2', 'nc_f8_tag2');
      await waitFace('om_f8_2');
      await check('㊷ 内核拒绝 → 未通过卡标题取 display · 正文先给人话 · 错误码进小字行 · nonce 释放', () => {
        assert.equal(r51.status, 409, JSON.stringify(r51.body));
        assert.equal(r51.body.code, 'STATE_CONFLICT');
        assert.equal(consumedOf('nc_f8_2'), null, '内核拒绝须释放 nonce');
        assert.equal(titleOfCard('om_f8_2'), '这张卡办不了：李四的采购申请');
        assert.match(bodyOfCard('om_f8_2'), /^原因：这张卡对不上现在这一版/, '正文第一句是码的人话');
        assert.doesNotMatch(bodyOfCard('om_f8_2'), /STATE_CONFLICT/, '错误码不留在正文');
        assert.equal(noteOfCard('om_f8_2'), 'DEV-0051 · v1 · STATE_CONFLICT', '错误码进小字行');
      });

      // ㊸ 缺料回落：卡上没塞标题 → 标题位回落编号（B 前库里也没有 title），小字行不带空段
      issueNonce('nc_f8_3', 'DEV-0052', { messageId: 'om_f8_3' });
      const r52 = await failClick(cardValueOf('DEV-0052', 'nc_f8_3'), 'om_f8_3', 'nc_f8_tag3');
      await waitFace('om_f8_3');
      await check('㊸ 卡上无展示料 → 标题回落编号 · 小字行不带空段 · 旧卡（发卡时没塞料）仍办得成', () => {
        assert.equal(r52.status, 200, JSON.stringify(r52.body));
        assert.equal(outcomeOf('DEV-0052'), 'accept');
        assert.equal(titleOfCard('om_f8_3'), '已同意：DEV-0052', '没标题回落编号');
        assert.equal(noteOfCard('om_f8_3'), 'DEV-0052 · v1');
        assert.equal(bodyOfCard('om_f8_3'), '已同意 · 操作人 甲。');
      });

      // ㊹ 反向守卫：卡上的 display 标题被改 → 旧 nonce 仍验得过（display 不入摘要），卡面按改后的显示
      issueNonce('nc_f8_4', 'DEV-0053', { messageId: 'om_f8_4' });
      const r53 = await failClick(shownValueOf('DEV-0053', 'nc_f8_4', { title: '标题被人改过' }), 'om_f8_4', 'nc_f8_tag4');
      await waitFace('om_f8_4');
      await check('㊹ 改卡上的 display 标题 → 旧 nonce 仍验得过并签成（display 不入摘要）· 卡面按卡上所载显示', () => {
        assert.equal(r53.status, 200, JSON.stringify(r53.body));
        assert.equal(outcomeOf('DEV-0053'), 'accept');
        assert.equal(titleOfCard('om_f8_4'), '已同意：标题被人改过');
      });

      // ㊺ 安全守卫：display 是公开面，不得夹带 token / secret；回传的 display 里塞了也不得上屏、不得进回执
      //     夹带的值取得短：长串会被卡面 120 截断切成前缀，「不含整串」的断言就假过了。
      issueNonce('nc_f8_5', 'DEV-0050', { messageId: 'om_f8_5' });
      const r50b = await failClick(
        shownValueOf('DEV-0050', 'nc_f8_5', { title: 'T', token: 'TK9', secret: 'SC9', nonce: 'NN9' }),
        'om_f8_5',
        'nc_f8_tag5'
      );
      await waitFace('om_f8_5');
      await check('㊺ display 夹带 token / secret / 假 nonce → 不上屏 · 不进回执 · 签署只认 value.nonce', () => {
        // DEV-0050 的审批已由 ㊶ 签成：这一击是「另一枚未消费 nonce 点已决审批」→ 走内核拒绝出口，409
        assert.equal(r50b.status, 409, JSON.stringify(r50b.body));
        assert.equal(r50b.body.code, 'STATE_CONFLICT');
        assert.equal(titleOfCard('om_f8_5'), '这张卡办不了：T', '这一击走的是内核拒绝出口');
        const face = JSON.stringify(cardFace.get('om_f8_5'));
        for (const leak of ['TK9', 'SC9', 'NN9', 'token', 'secret']) {
          assert.equal(face.includes(leak), false, `display 上的 ${leak} 不得上屏`);
        }
        assert.equal(JSON.stringify(r50b.body).includes('TK9'), false, '回执不得回显 display');
      });

      // ㊻ 库查回落（②级）：卡上没塞标题（旧卡）→ 取 object_state.title；成功 / 内核拒绝 / 已用过补写三条路都认
      const FIX8B = ['DEV-0054', 'DEV-0055', 'DEV-0056'];
      FIX8B.forEach((ref, i) => {
        const n = 54 + i;
        db.exec(`
          INSERT INTO object_state (object_ref, domain_id, object_type, title, state, version, holder_kind, holder_ref, updated_at)
            VALUES ('${ref}','${DOM}','tech-dev','库里给的标题${i}','pending_sign',1,'org','u1','${T}');
          INSERT INTO handoff_record VALUES ('rc_${n}', ${n}, '${DOM}', 't-${n}', '${ref}',
            'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
          INSERT INTO approval VALUES ('ap_${n}', ${n}, '${DOM}','sign','task','t-${n}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
        `);
        approvalOf[ref] = { approval_id: `ap_${n}`, task: `t-${n}`, params: { object_ref: ref, expected_version: 1 } };
      });
      issueNonce('nc_f8_6', 'DEV-0054', { messageId: 'om_f8_6' });
      const r54 = await failClick(cardValueOf('DEV-0054', 'nc_f8_6'), 'om_f8_6', 'nc_f8_tag6');
      await waitFace('om_f8_6');
      await check('㊻-a 签成 · 卡上无标题 → 结果卡标题取库里的 title', () => {
        assert.equal(r54.status, 200, JSON.stringify(r54.body));
        assert.equal(titleOfCard('om_f8_6'), '已同意：库里给的标题0');
        assert.equal(noteOfCard('om_f8_6'), 'DEV-0054 · v1');
      });
      db.exec(`UPDATE object_state SET version = 3 WHERE object_ref = 'DEV-0055'`);
      issueNonce('nc_f8_7', 'DEV-0055', { messageId: 'om_f8_7' });
      const r55 = await failClick(cardValueOf('DEV-0055', 'nc_f8_7'), 'om_f8_7', 'nc_f8_tag7');
      await waitFace('om_f8_7');
      await check('㊻-b 内核拒绝 · 卡上无标题 → 未通过卡标题取库里的 title', () => {
        assert.equal(r55.status, 409, JSON.stringify(r55.body));
        assert.equal(titleOfCard('om_f8_7'), '这张卡办不了：库里给的标题1');
        assert.equal(noteOfCard('om_f8_7'), 'DEV-0055 · v1 · STATE_CONFLICT');
      });
      // 已用过出口补写：DEV-0054 已由 ㊻-a 签成，同一枚 nonce 再点 → 补写结果卡，标题仍取得到
      //     （同一张卡 message_id 复用：等的是「新一次 PATCH 抵达」，不是等卡面出现）
      const idx54b = patchLog.length;
      const r54b = await failClick(cardValueOf('DEV-0054', 'nc_f8_6'), 'om_f8_6', 'nc_f8_tag6b');
      await waitPatched(idx54b + 1);
      await check('㊻-c 已用过补写结果卡 · 卡上无标题 → 标题仍取库里的 title', () => {
        assert.equal(r54b.status, 409, JSON.stringify(r54b.body));
        assert.equal(lastPatch(idx54b)?.card.header.title.content, '已同意：库里给的标题0', '补写那次 PATCH 带的就是库里的 title');
        assert.equal(titleOfCard('om_f8_6'), '已同意：库里给的标题0');
      });
      // ㊼ display 优先于库：卡上塞了标题就用卡上的，不被库值盖掉（卡是那一刻看到的，库可能已改）
      issueNonce('nc_f8_8', 'DEV-0056', { messageId: 'om_f8_8' });
      const r56 = await failClick(shownValueOf('DEV-0056', 'nc_f8_8', { title: '卡上写的标题' }), 'om_f8_8', 'nc_f8_tag8');
      await waitFace('om_f8_8');
      await check('㊼ 卡上有标题 → 优先于库里的 title（display 优先）', () => {
        assert.equal(r56.status, 200, JSON.stringify(r56.body));
        assert.equal(titleOfCard('om_f8_8'), '已同意：卡上写的标题');
      });
    }

    // ㉑ 飞书点卡「拒绝」落账后同口径调用 recordReason（失败隔离 · 同意不记账 · 攒满 3 次出候选 · 时钟同源 · 重放不双记）
    {
      const REJ_REFS = ['DEV-0060', 'DEV-0061', 'DEV-0062', 'DEV-0063', 'DEV-0064', 'DEV-0065', 'DEV-0066'];
      REJ_REFS.forEach((ref, i) => {
        const n = 60 + i;
        db.exec(`
          INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
            VALUES ('${ref}','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
          INSERT INTO handoff_record VALUES ('rc_${n}', ${n}, '${DOM}', 't-${n}', '${ref}',
            'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
          INSERT INTO approval VALUES ('ap_${n}', ${n}, '${DOM}','sign','task','t-${n}','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
        `);
        approvalOf[ref] = { approval_id: `ap_${n}`, task: `t-${n}`, params: { object_ref: ref, expected_version: 1 } };
      });

      const rcOf = () =>
        db.prepare("SELECT hits, last_seen_at FROM reason_count WHERE domain_id = ? AND reason_code = 'SIGNER_REJECTED'").get(DOM);

      // ㉑-① 飞书点卡「拒绝」成功后：reason_count 表 SIGNER_REJECTED hits +1，回执 reason_counted=true, reason_hits>=1
      const beforeRc1 = rcOf()?.hits ?? 0;
      issueNonce('nc_rej_1', 'DEV-0060', { action: 'reject', messageId: 'om_rej_1' });
      const rRej1 = await failClick(cardValueOf('DEV-0060', 'nc_rej_1', { action: 'reject' }), 'om_rej_1', 'nc_rej_tag1');
      await waitFace('om_rej_1');
      await check('㉑-① 飞书点卡「拒绝」成功 → reason_count SIGNER_REJECTED hits +1 · reason_counted=true · reason_hits>=1', () => {
        assert.equal(rRej1.status, 200, JSON.stringify(rRej1.body));
        assert.equal(rRej1.body.ok, true);
        assert.equal(outcomeOf('DEV-0060'), 'reject');
        assert.deepEqual(stateOf('DEV-0060'), { state: 'assigned', version: 2 });
        assert.equal(rRej1.body.reason_counted, true, JSON.stringify(rRej1.body));
        assert.equal(rRej1.body.reason_hits, beforeRc1 + 1, JSON.stringify(rRej1.body));
        assert.ok(rRej1.body.reason_hits >= 1);
        assert.equal(rRej1.body.reason_candidate, null);
        assert.equal(rcOf()?.hits, beforeRc1 + 1);
        assert.equal(rRej1.body.card_update, undefined, '卡 C-A2：改卡面后台落，回执不带 card_update');
        assert.equal(cardFace.get('om_rej_1')?.header?.title?.content, '已拒绝：DEV-0060');
      });

      // ㉑-② 飞书点卡「拒绝」攒满 3 次（3 张独立待签单）：第 3 次生成 pending memory_candidate、hits 提出即清零为 0、回执带 candidate_id
      issueNonce('nc_rej_2', 'DEV-0061', { action: 'reject', messageId: 'om_rej_2' });
      const rRej2 = await failClick(cardValueOf('DEV-0061', 'nc_rej_2', { action: 'reject' }), 'om_rej_2', 'nc_rej_tag2');
      issueNonce('nc_rej_3', 'DEV-0062', { action: 'reject', messageId: 'om_rej_3' });
      const rRej3 = await failClick(cardValueOf('DEV-0062', 'nc_rej_3', { action: 'reject' }), 'om_rej_3', 'nc_rej_tag3');
      await check('㉑-② 飞书点卡「拒绝」攒满 3 次 → 生成 pending 候选（SIGNER_REJECTED）· hits 提出即清零 · 回执带 candidate_id', () => {
        assert.equal(rRej2.status, 200, JSON.stringify(rRej2.body));
        assert.equal(rRej2.body.reason_counted, true);
        assert.equal(rRej2.body.reason_hits, 2);
        assert.equal(rRej2.body.reason_candidate, null);

        assert.equal(rRej3.status, 200, JSON.stringify(rRej3.body));
        assert.equal(outcomeOf('DEV-0062'), 'reject');
        assert.equal(rRej3.body.reason_counted, true, JSON.stringify(rRej3.body));
        assert.equal(rRej3.body.reason_hits, 3);
        const cid = rRej3.body.reason_candidate?.candidate_id;
        assert.ok(typeof cid === 'string' && cid.length > 0, `回执须带 reason_candidate.candidate_id：${JSON.stringify(rRej3.body)}`);
        assert.equal(rcOf()?.hits, 0, '候选提出后 reason_count.hits 应提出即清零为 0');
        const cand = db.prepare('SELECT * FROM memory_candidate WHERE candidate_id = ?').get(cid);
        assert.ok(cand, `memory_candidate 应有候选 ${cid}`);
        assert.equal(cand.status, 'pending');
        assert.equal(cand.reason_code, 'SIGNER_REJECTED');
        assert.equal(cand.domain_id, DOM);
        assert.equal(JSON.parse(cand.evidence_json).approval_id, approvalOf['DEV-0062'].approval_id);
      });

      // ㉑-③ 飞书点卡「同意」（action='sign'）成功后：reason_count 不增行、回执不含 reason_counted 等键
      const rcRowsBeforeSign = db.prepare('SELECT COUNT(*) AS n FROM reason_count').get().n;
      const rcSnapBeforeSign = rcOf();
      issueNonce('nc_sign_nr', 'DEV-0063', { action: 'sign', messageId: 'om_sign_nr' });
      const rSignNr = await failClick(cardValueOf('DEV-0063', 'nc_sign_nr', { action: 'sign' }), 'om_sign_nr', 'nc_sign_nr_tag');
      await check('㉑-③ 飞书点卡「同意」（action=sign）成功 → reason_count 不增行 · 回执不含 reason_counted 键', () => {
        assert.equal(rSignNr.status, 200, JSON.stringify(rSignNr.body));
        assert.equal(outcomeOf('DEV-0063'), 'accept');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reason_count').get().n, rcRowsBeforeSign);
        assert.deepEqual(rcOf(), rcSnapBeforeSign);
        for (const k of ['reason_counted', 'reason_hits', 'reason_candidate', 'reason_count_error']) {
          assert.equal(k in rSignNr.body, false, `sign 回执不得附带 ${k}：${JSON.stringify(rSignNr.body)}`);
        }
      });

      // ㉑-④ 记忆写失败隔离：reason_count 写抛错（触发器）与 !counted.ok 均不得回滚退回、不得阻断 PATCH、仍返 200
      issueNonce('nc_rej_fail1', 'DEV-0064', { action: 'reject', messageId: 'om_rej_fail1' });
      let rRejFail1;
      db.exec(`
        CREATE TRIGGER trg_fail_reason_count BEFORE INSERT ON reason_count
        BEGIN
          SELECT RAISE(ABORT, 'simulated reason_count insert error');
        END;
      `);
      try {
        rRejFail1 = await failClick(cardValueOf('DEV-0064', 'nc_rej_fail1', { action: 'reject' }), 'om_rej_fail1', 'nc_rej_fail1_tag');
      } finally {
        db.exec('DROP TRIGGER IF EXISTS trg_fail_reason_count');
      }
      await waitFace('om_rej_fail1');
      await check('㉑-④ 记忆写抛错隔离（触发器报错）→ 仍 200 · outcome=reject · reason_counted=false · 回执脱敏收敛 · 卡面仍改成「已拒绝」', () => {
        assert.equal(rRejFail1.status, 200, JSON.stringify(rRejFail1.body));
        assert.equal(rRejFail1.body.ok, true);
        assert.equal(outcomeOf('DEV-0064'), 'reject', '记账抛错不得回滚已落账的退回');
        assert.deepEqual(stateOf('DEV-0064'), { state: 'assigned', version: 2 });
        assert.equal(rRejFail1.body.reason_counted, false, JSON.stringify(rRejFail1.body));
        assert.deepEqual(
          rRejFail1.body.reason_count_error,
          { code: 'MEMORY_WRITE_FAILED', message: '记忆记账失败' },
          JSON.stringify(rRejFail1.body)
        );
        const errText = JSON.stringify(rRejFail1.body.reason_count_error);
        assert.doesNotMatch(errText, /ERR_SQLITE_ERROR|SQLITE|reason_count|simulated|trg_fail/i, '不得透出底层驱动码、表名或触发器细节');
        assert.equal(rRejFail1.body.card_update, undefined, '卡 C-A2：改卡面后台落，回执不带 card_update');
        assert.equal(cardFace.get('om_rej_fail1')?.header?.title?.content, '已拒绝：DEV-0064', '记账抛错不得阻断卡面 PATCH（后台仍落）');
      });

      // ㉑-④b recordReason 返回 !counted.ok（非抛错分支）同样失败隔离
      issueNonce('nc_rej_fail2', 'DEV-0065', { action: 'reject', messageId: 'om_rej_fail2' });
      const origPrepareRej = db.prepare.bind(db);
      db.prepare = (sql) => {
        if (typeof sql === 'string' && sql.includes('SELECT 1 AS x FROM approval WHERE approval_id = ?')) {
          return { get: () => undefined };
        }
        return origPrepareRej(sql);
      };
      let rRejFail2;
      try {
        rRejFail2 = await failClick(cardValueOf('DEV-0065', 'nc_rej_fail2', { action: 'reject' }), 'om_rej_fail2', 'nc_rej_fail2_tag');
      } finally {
        db.prepare = origPrepareRej;
      }
      await waitFace('om_rej_fail2');
      await check('㉑-④b recordReason 返回 !ok 隔离 → 仍 200 · outcome=reject · reason_counted=false · reason_count_error=ANCHOR_NOT_FOUND · 卡面仍改成「已拒绝」', () => {
        assert.equal(rRejFail2.status, 200, JSON.stringify(rRejFail2.body));
        assert.equal(rRejFail2.body.ok, true);
        assert.equal(outcomeOf('DEV-0065'), 'reject');
        assert.equal(rRejFail2.body.reason_counted, false, JSON.stringify(rRejFail2.body));
        assert.equal(rRejFail2.body.reason_count_error?.code, 'ANCHOR_NOT_FOUND');
        assert.ok(typeof rRejFail2.body.reason_count_error?.message === 'string' && rRejFail2.body.reason_count_error.message.length > 0);
        assert.equal(rRejFail2.body.card_update, undefined, '卡 C-A2：改卡面后台落，回执不带 card_update');
        assert.equal(cardFace.get('om_rej_fail2')?.header?.title?.content, '已拒绝：DEV-0065', 'recordReason !ok 不得阻断卡面 PATCH（后台仍落）');
      });

      // ㉑-⑤ 时钟透传：显式注入 now → reason_count.last_seen_at 与 nonce.consumed_at 严格一致（无时钟漂移）
      const fixedIso = '2026-12-06T08:30:45.123Z';
      const fixedNow = Date.parse(fixedIso);
      issueNonce('nc_rej_clock', 'DEV-0066', { action: 'reject', messageId: 'om_rej_clock' });
      const prevHostToken = process.env.SOFAGENT_HOST_TOKEN;
      process.env.SOFAGENT_HOST_TOKEN = 'm2-stub-clock-token';
      let rRejClock;
      try {
        rRejClock = await handleHostEvent(
          db,
          ontology,
          JSON.stringify({
            schema: '2.0',
            event: {
              operator: { user_id: FU },
              context: { open_message_id: 'om_rej_clock' },
              action: { value: cardValueOf('DEV-0066', 'nc_rej_clock', { action: 'reject' }) },
            },
          }),
          { 'x-host-token': 'm2-stub-clock-token' },
          fixedNow
        );
      } finally {
        if (prevHostToken === undefined) delete process.env.SOFAGENT_HOST_TOKEN;
        else process.env.SOFAGENT_HOST_TOKEN = prevHostToken;
      }
      await waitFace('om_rej_clock');
      await check('㉑-⑤ 拒绝记账时钟透传 → reason_count.last_seen_at 与 nonce.consumed_at 严格一致', () => {
        assert.equal(rRejClock.status, 200, JSON.stringify(rRejClock.payload));
        assert.equal(rRejClock.payload.reason_counted, true, JSON.stringify(rRejClock.payload));
        assert.equal(consumedOf('nc_rej_clock'), fixedIso);
        assert.equal(rcOf()?.last_seen_at, fixedIso, 'recordReason 必须复用 handleCard 同源 now');
        assert.equal(rcOf()?.last_seen_at, consumedOf('nc_rej_clock'));
        assert.equal(cardFace.get('om_rej_clock')?.header?.title?.content, '已拒绝：DEV-0066');
      });

      // ㉑-⑥ 同卡重放不双记（已消费 reject nonce 重放 → 409 · reason_count 与候选数均不增 · 卡面保持已拒绝）
      const rcBeforeReplay = rcOf();
      const candCountBeforeReplay = db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n;
      const idxRejReplay = patchLog.length;
      const rRejReplay = await failClick(cardValueOf('DEV-0066', 'nc_rej_clock', { action: 'reject' }), 'om_rej_clock', 'nc_rej_replay_tag');
      await waitPatched(idxRejReplay + 1); // 已用过出口会补写同一张结果卡：等它落完再判卡面终态
      await check('㉑-⑥ 已拒绝卡片同 nonce 重放 → 409 STATE_CONFLICT · reason_count 不双记 · 候选不增 · 卡面保持已拒绝', () => {
        assert.equal(rRejReplay.status, 409, JSON.stringify(rRejReplay.body));
        assert.equal(rRejReplay.body.code, 'STATE_CONFLICT');
        assert.deepEqual(rcOf(), rcBeforeReplay, '同卡重放不得重复记账或改写 last_seen_at');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n, candCountBeforeReplay);
        for (const k of ['reason_counted', 'reason_hits', 'reason_candidate', 'reason_count_error']) {
          assert.equal(k in rRejReplay.body, false, `重放 409 回执不得附带 ${k}`);
        }
        assert.equal(cardFace.get('om_rej_clock')?.header?.title?.content, '已拒绝：DEV-0066');
      });
    }

    await new Promise((r) => fakeFeishu.close(r));
    delete process.env.FEISHU_BASE;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }

  // ㉓ 卡 C-A1：点击路径回执带飞书 toast（即时反馈）；文本口令路径不带（文本无 toast 概念）
  //     背景：PATCH 卡面要先过 egress gate 再等飞书（10s 超时），串在响应前最坏 20s+ 才回，人看到「点了同意没反应」。
  //     现改：toast 随 HTTP 回执即到，PATCH 后台落。状态码与 code / message 一律不变。
  {
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0070','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_70', 70, '${DOM}', 't-70', 'DEV-0070',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_70', 70, '${DOM}','sign','task','t-70','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0070'] = { approval_id: 'ap_70', task: 't-70', params: { object_ref: 'DEV-0070', expected_version: 1 } };

    // ① 点「同意」签成 → 200 · toast.type=success · content=已同意 · 原 ok/result 字段保留
    issueNonce('nc_toast_ok', 'DEV-0070');
    const rToastOk = await postLive(JSON.stringify(eventOf('DEV-0070', 'nc_toast_ok')));
    await check('㉓-① 点卡签成 → 200 · toast.type=success · content「已同意」· ok/result 原字段保留', () => {
      assert.equal(rToastOk.status, 200, JSON.stringify(rToastOk.body));
      assert.equal(rToastOk.body.toast?.type, 'success', JSON.stringify(rToastOk.body.toast));
      assert.equal(rToastOk.body.toast?.content, '已同意');
      assert.equal(rToastOk.body.ok, true, '原有 ok 字段不动');
      assert.equal(rToastOk.body.result?.ok, true, '原有 result 字段不动');
      assert.equal(outcomeOf('DEV-0070'), 'accept');
    });

    // ② 同一张卡再点 → 409 STATE_CONFLICT · toast.type=error · content 含「已经处理」
    const rToastUsed = await postLive(JSON.stringify(eventOf('DEV-0070', 'nc_toast_ok')));
    await check('㉓-② 已用过的卡再点 → 409 · toast.type=error · content 含「已经处理」· code 不变', () => {
      assert.equal(rToastUsed.status, 409, JSON.stringify(rToastUsed.body));
      assert.equal(rToastUsed.body.code, 'STATE_CONFLICT', '状态码与 code 不变（测试依赖）');
      assert.equal(rToastUsed.body.message, '该卡片已用过', 'message 不变');
      assert.equal(rToastUsed.body.toast?.type, 'error', JSON.stringify(rToastUsed.body.toast));
      assert.match(rToastUsed.body.toast?.content ?? '', /已经处理/);
    });

    // ③ 文本口令路径（viaText）签成 → 200 落账，但回执**不含** toast 字段
    db.exec(`
      INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES ('DEV-0071','${DOM}','tech-dev','pending_sign',1,'org','u1','${T}');
      INSERT INTO handoff_record VALUES ('rc_71', 71, '${DOM}', 't-71', 'DEV-0071',
        'bot','b.triage','org','u1','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
      INSERT INTO approval VALUES ('ap_71', 71, '${DOM}','sign','task','t-71','u1','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
    `);
    approvalOf['DEV-0071'] = { approval_id: 'ap_71', task: 't-71', params: { object_ref: 'DEV-0071', expected_version: 1 } };
    issueNonce('nc_toast_text', 'DEV-0071');
    const rToastText = await postLive(JSON.stringify(textEventOf(`同意 ${DOM}/DEV-0071 nc_toast_text`)));
    await check('㉓-③ 文本口令签成 → 200 落账 · 回执不含 toast 字段（文本无 toast 概念）', () => {
      assert.equal(rToastText.status, 200, JSON.stringify(rToastText.body));
      assert.equal(outcomeOf('DEV-0071'), 'accept');
      assert.equal('toast' in rToastText.body, false, JSON.stringify(rToastText.body));
    });

    // ④ 内核拒绝 → toast 用内核原话；404 未知 nonce → toast「卡片不存在或已失效」
    issueNonce('nc_toast_stale', 'DEV-0070');
    const rToastStale = await postLive(JSON.stringify(eventOf('DEV-0070', 'nc_toast_stale')));
    await check('㉓-④ 内核拒绝 → 409 · toast.type=error · content 是内核原话（版本过期）', () => {
      assert.equal(rToastStale.status, 409, JSON.stringify(rToastStale.body));
      assert.equal(rToastStale.body.toast?.type, 'error');
      assert.match(rToastStale.body.toast?.content ?? '', /版本过期/, JSON.stringify(rToastStale.body.toast));
    });
    const rToastGhost = await postLive(JSON.stringify(eventOf('DEV-0070', 'nc_toast_never_issued')));
    await check('㉓-⑤ 未知 nonce → 404 · toast.type=error · content「卡片不存在或已失效」', () => {
      assert.equal(rToastGhost.status, 404, JSON.stringify(rToastGhost.body));
      assert.equal(rToastGhost.body.toast?.type, 'error');
      assert.equal(rToastGhost.body.toast?.content, '卡片不存在或已失效');
    });

    // ⑥ 卡 C 收口：跨域点击（DOM2 的 org 签的卡，dom.tech 的 fu1 来点）→ 403 DOMAIN_MISMATCH
    //    域闸前置于一切改卡面分支（R1-03）：回执 toast 说人话，卡面零 PATCH。
    //    ⑲ 的 fakeFeishu / patchLog 已随其块关闭，这里自建最小 PATCH 桩观测「零 PATCH」（与 ⑲ 同形：取票 + PATCH 记行）。
    {
      db.exec(`
        INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
          VALUES ('DEV-0072','${DOM2}','tech-dev','pending_sign',1,'org','u2','${T}');
        INSERT INTO handoff_record VALUES ('rc_72', 72, '${DOM2}', 't-72', 'DEV-0072',
          'bot','b.triage','org','u2','pass',NULL,'提交签字','sha:x',0,1,'assigned','pending_sign','${T}','${T}', NULL);
        INSERT INTO approval VALUES ('ap_72', 72, '${DOM2}','sign','task','t-72','u2','${T}','x',NULL,NULL,NULL,'sha:ev',1,NULL);
      `);
      approvalOf['DEV-0072'] = { approval_id: 'ap_72', task: 't-72', params: { object_ref: 'DEV-0072', expected_version: 1 } };
      // 他域 nonce 指他域卡面（message_id 已回填）：若域闸漏了，这一击就能改 DOM2 的卡
      issueNonce('nc_xdom', 'DEV-0072', { domain: DOM2, messageId: 'om_xdom' });

      const patchLog = [];
      const xdomFeishu = http.createServer((req, res) => {
        let buf = '';
        req.on('data', (d) => (buf += d));
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          if (String(req.url).includes('tenant_access_token')) {
            res.end(JSON.stringify({ code: 0, tenant_access_token: 't-xdom' }));
            return;
          }
          patchLog.push({ method: req.method, url: String(req.url), raw: buf });
          res.end(JSON.stringify({ code: 0, data: { message_id: 'om_xdom' } }));
        });
      });
      await new Promise((r) => xdomFeishu.listen(0, '127.0.0.1', r));
      process.env.FEISHU_BASE = `http://127.0.0.1:${xdomFeishu.address().port}`;
      process.env.FEISHU_APP_ID = 'app-id-for-test';
      process.env.FEISHU_APP_SECRET = 'dummy_secret_for_test';
      const settlePatches = () => new Promise((r) => setTimeout(r, 150));

      // fu1（只有 dom.tech 身份）点 DOM2 的卡；带 open_message_id 等于「真点了那张已回填的卡」
      const clickXdom = {
        schema: '2.0',
        header: { event_type: 'card.action.trigger' },
        event: { operator: { user_id: FU }, context: { open_message_id: 'om_xdom' }, action: { value: cardValueOf('DEV-0072', 'nc_xdom') } },
      };
      const idxXdom = patchLog.length;
      const rXdom = await postLive(JSON.stringify(clickXdom));
      await settlePatches(); // 零 PATCH 是负向判据：PATCH 在响应后才发出，须等后台窗口过了再判
      await check('㉓-⑥ 跨域点他域卡 → 401 IDENTITY_NOT_MAPPED · 零 PATCH · nonce 不消费 · 审批不动', () => {
        assert.equal(rXdom.status, 401, JSON.stringify(rXdom.body));
        assert.equal(rXdom.body.code, 'IDENTITY_NOT_MAPPED');
        assert.equal(patchLog.length, idxXdom, `域闸漏了：发出了 ${patchLog.length - idxXdom} 次 PATCH`);
        assert.equal(consumedOf('nc_xdom'), null, '跨域点击不得消费 nonce');
        assert.equal(outcomeOf('DEV-0072'), null, '他域审批不得被动');
      });

      await new Promise((r) => xdomFeishu.close(r));
      delete process.env.FEISHU_BASE;
      delete process.env.FEISHU_APP_ID;
      delete process.env.FEISHU_APP_SECRET;
    }
  }

  // ㉒ 超限体 413 真送达（净收紧）：此前 readBody 超限即 req.destroy()，socket 先断、413 后写，
  //     客户端只见 UND_ERR_SOCKET / ECONNRESET。改为停收丢 chunk（不 pause 不 destroy）后，413 必须稳定送达。
  //     覆盖 72KB / 256KB / 512KB / 2MB 四档：请求越大越容易在对端还没写完时就 RST，四档全过才算稳。
  //     用 http.request 而非 fetch：fetch 遇 socket 层异常直接 reject，看不到 status；这里要的是「status 真是 413」。
  {
    const postRaw = (bytes) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: live.port, method: 'POST', path: '/feishu/callback', headers: { 'content-type': 'application/json', 'content-length': bytes.length } },
          (res) => {
            let buf = '';
            res.on('data', (d) => (buf += d));
            res.on('end', () => {
              let json = null;
              try {
                json = JSON.parse(buf);
              } catch {
                /* 非 JSON 由断言判红 */
              }
              resolve({ status: res.statusCode, body: json });
            });
          }
        );
        req.on('error', reject);
        req.end(bytes);
      });
    for (const [label, size] of [['72KB', 72 * 1024], ['256KB', 256 * 1024], ['512KB', 512 * 1024], ['2MB', 2 * 1024 * 1024]]) {
      const r = await postRaw(Buffer.alloc(size, 0x78));
      await check(`㉒ 超限体 ${label} → 413 BODY_TOO_LARGE（不断连、不 RST）`, () => {
        assert.equal(r.status, 413, `status 实得 ${r.status}（body=${JSON.stringify(r.body)}）`);
        assert.equal(r.body?.code, 'BODY_TOO_LARGE', `code 实得 ${r.body?.code}`);
      });
    }
  }

} finally {
  await new Promise((r) => live.server.close(r));
  await new Promise((r) => noOnto.server.close(r));
  await fakeGate.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail > 0 ? '有红' : nm > 0 ? '未判' : '全绿'}：${pass} 通过 · ${fail} 失败${nm ? ` · ${nm} 未判` : ''} · 验签走原文 body · 5 分钟窗`);
process.exit(fail > 0 ? 1 : nm > 0 ? 3 : 0);
