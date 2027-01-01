// apps/channel-feishu/test/card-readability.test.mjs · RP-26 K-08 卡面五段可读性 + 三纯函数 + B9 验签口径不变
// 覆盖（卡 §⑧ B/C 判据）：
//   B1 四段标题按序出现 · B2 去前缀 · B3 request_reason 空整段省略 · B4/B5 Bot 自述 vs 人名前缀
//   B6 本体未装不写状态 · B7 state 位机器码原文且不越本体词表 · B7b 无 sign 动作只写拒绝分支
//   B8 role_grant 无行写「签字人」 · B9 digestParams 与信封五键改前改后逐字相等（冻结样本）
//   B10 121 码位截断 · B11 同意/拒绝两词与按钮 value 回传形 · C1-C6 三纯函数
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');
const FREEZE = '/tmp/rp26-k08-envelope/base.json';

const { openDb } = await import('../../bridge/src/lib.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { digestParams } = await import('../src/callback.mjs');
const {
  buildCard, toFeishuCard, cleanCardText, CARD_TEXT_MAX,
  currentStateOf, nextStateOf, splitRequestReason,
} = await import('../src/card.mjs');

const ontology = loadOntology(ONTOLOGY);
const T0 = '2026-12-31T00:00:00Z';

function card(over = {}) {
  return buildCard({
    object_ref: 'ticket#K08', version: 3,
    actions: [{ action: 'sign', label: '同意' }, { action: 'reject', label: '拒绝' }],
    nonce: 'nc_k08_0001',
    title: '预算审批', typeName: '技术开发对象（新单）', submitterName: 'worker-1', note: '已完成部署',
    ...over,
  });
}
const rejectEnv = () => buildCard({ object_ref: 'ticket#K08', version: 3, action: 'reject', nonce: 'nc_k08_r001' });
const text = (shell) => shell.elements[0].text.content;
const full = { requestReason: 'org:o1 交接：需你批预算', signerRole: 'finance_signer', currentState: 'pending_sign', nextState: 'closed', fromKind: 'bot' };

function seededDb({ state = 'pending_sign', roleRows = true } = {}) {
  const db = openDb(':memory:');
  ensureCollabSchema(db);
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    ${roleRows ? `INSERT INTO role_grant VALUES ('u1','d1','signer','${T0}','admin',NULL);` : ''}
    INSERT INTO object_state VALUES ('ticket#K08','d1','tech-dev','预算审批','${state}',2,'bot','worker-1','${T0}');
  `);
  return db;
}

test('B1 四段标题按【这是什么】【为什么找你】【提交内容】【签了会怎样】顺序出现', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full }));
  const idx = ['【这是什么】', '【为什么找你】', '【提交内容】', '【签了会怎样】'].map((h) => t.indexOf(h));
  assert.ok(idx.every((i) => i >= 0), `缺段：${JSON.stringify(idx)}`);
  assert.ok(idx[0] < idx[1] && idx[1] < idx[2] && idx[2] < idx[3], `顺序错：${JSON.stringify(idx)}`);
});

test('B2 「为什么找你」含角色与正文，不含 `${kind}:${ref} 交接：` 前缀', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full }));
  assert.ok(t.includes('finance_signer'));
  assert.ok(t.includes('需你批预算'));
  assert.equal(t.includes('org:o1 交接：'), false);
  assert.ok(t.includes('【为什么找你】签字人（finance_signer） · 需你批预算'));
});

test('B3 request_reason=null → 「为什么找你」整段不出现，其余三段在', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, requestReason: null }));
  assert.equal(t.indexOf('【为什么找你】'), -1);
  for (const h of ['【这是什么】', '【提交内容】', '【签了会怎样】']) assert.ok(t.includes(h));
  assert.equal(text(toFeishuCard(card(), { ...full, requestReason: '' })).includes('【为什么找你】'), false);
});

test('B4 from_kind=bot → 「提交内容」含「Bot 自述：已完成部署」', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, fromKind: 'bot' }));
  assert.ok(t.includes('【提交内容】来自 Bot 自述：已完成部署'));
});

test('B5 from_kind=org, from_ref=张三 → 「提交内容」含「张三：」，不含 Bot 自述', () => {
  const t = text(toFeishuCard(card({ submitterName: '张三' }), { rejectCard: rejectEnv(), ...full, fromKind: 'org' }));
  assert.ok(t.includes('【提交内容】来自 张三：已完成部署'));
  assert.equal(t.includes('Bot 自述'), false);
});

test('B6 本体未装（currentState/nextState 缺）→ 「这是什么」只含类型名，不含状态与下一态', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), requestReason: 'org:o1 交接：需你批预算', signerRole: 'signer', fromKind: 'bot' }));
  const seg = t.split('\n').find((l) => l.startsWith('【这是什么】'));
  assert.equal(seg, '【这是什么】技术开发对象（新单）。');
  assert.equal(t.includes('当前状态'), false);
  assert.equal(t.includes('等你处理后进入'), false);
  // nextStateOf(null, …) 亦回 null → 「签了会怎样」无「同意 →」
  assert.equal(nextStateOf(null, 'pending_sign'), null);
});

test('B7 state 位写机器码原文；卡面 state 字面 ∈ objects.get(id).states', () => {
  const stateAfter = 'pending_sign';
  const next = nextStateOf(ontology, stateAfter);
  assert.equal(next, 'closed');
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, currentState: 'pending_sign', nextState: next }));
  assert.ok(t.includes('当前状态「pending_sign」'));
  assert.ok(t.includes('等你处理后进入「closed」'));
  assert.ok(t.includes('同意 → closed'));
  // 卡面出现的 state 字面不越本体词表
  const vocab = ontology.objects.get('tech-dev').states;
  const mentioned = ['pending_sign', 'closed', 'approved', '已批准', '已关闭'].filter((s) => t.includes(s));
  for (const s of mentioned) assert.ok(vocab.includes(s), `卡面出现非本体 state：${s}`);
  assert.equal(['approved', '已批准', '已关闭'].some((s) => t.includes(s)), false);
});

test('B7b signActionFrom 返 null（下一态空）→ 「签了会怎样」只写拒绝分支', () => {
  assert.equal(nextStateOf(ontology, 'closed'), null);
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, nextState: null }));
  const seg = t.split('\n').find((l) => l.startsWith('【签了会怎样】'));
  assert.equal(seg, '【签了会怎样】拒绝 → 退回 worker-1，附原因码。');
  assert.equal(t.includes('同意 →'), false);
  assert.equal(text(toFeishuCard(card(), { ...full, nextState: null })).includes('等你处理后进入'), false);
});

test('B8 role_grant 无行（signerRole=null）→ 写「签字人」不带角色括号', () => {
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, signerRole: null }));
  assert.ok(t.includes('【为什么找你】签字人 · 需你批预算'));
  assert.equal(t.includes('签字人（'), false);
});

test('B9 验签口径不变：digestParams 与信封五键与冻结样本逐字相等；按钮 value 回传形与基线同形', () => {
  const frozen = JSON.parse(fs.readFileSync(FREEZE, 'utf8'));
  const input = { object_ref: 'ticket#K08-FREEZE', version: 3, actions: [{ action: 'sign', label: '同意' }, { action: 'reject', label: '拒绝' }], nonce: 'nc_k08_freeze_sample_0001', action: 'sign', title: '冻结样例', typeName: '技术开发对象（新单）', submitterName: '甲', note: '部署完成待签' };
  const env = buildCard(input);
  assert.equal(JSON.stringify(env), frozen.envelope_string);
  assert.equal(digestParams(env), frozen.digest);
  assert.equal(digestParams(buildCard({ object_ref: input.object_ref, version: 3, action: 'reject', nonce: 'nc_k08_freeze_reject_0001' })), frozen.reject_digest);
  // 五键恰为 action/params/expected_version/display/nonce
  assert.deepEqual(Object.keys(env), ['action', 'params', 'expected_version', 'display', 'nonce']);
  // 按钮 value 整包回传形：同意塞签字信封、拒绝塞退回信封
  const c = card();
  const r = rejectEnv();
  const btns = toFeishuCard(c, { rejectCard: r, ...full }).elements[1].actions;
  assert.equal(JSON.stringify(btns[0].value), JSON.stringify(c));
  assert.equal(JSON.stringify(btns[1].value), JSON.stringify(r));
});

test('B10 request_reason 121 码位 → 经 cleanCardText 截断为 120 + 「…」', () => {
  const long = `org:o1 交接：${'需'.repeat(120)}`;
  assert.equal([...splitRequestReason(long)].length, 120);
  assert.equal(cleanCardText(splitRequestReason(long)).length > CARD_TEXT_MAX, false);
  const over = `${'x'.repeat(CARD_TEXT_MAX + 1)}`;
  const cut = cleanCardText(over);
  assert.equal([...cut].length, CARD_TEXT_MAX + 1);
  assert.ok(cut.endsWith('…'));
  const t = text(toFeishuCard(card(), { rejectCard: rejectEnv(), ...full, requestReason: over }));
  assert.equal(t.includes('x'.repeat(CARD_TEXT_MAX) + '…'), true);
});

test('B11 「同意」「拒绝」两词逐字在；按钮 label 不动', () => {
  const shell = toFeishuCard(card(), { rejectCard: rejectEnv(), ...full });
  const labels = shell.elements[1].actions.map((b) => b.text.content);
  assert.deepEqual(labels, ['同意', '拒绝']);
  assert.ok(text(shell).includes('同意 →'));
  assert.ok(text(shell).includes('拒绝 →'));
});

test('C1-C3 splitRequestReason：去前缀 / 无前缀原串 / null·undefined·空串回空串', () => {
  assert.equal(splitRequestReason('org:o1 交接：需你批预算'), '需你批预算');
  assert.equal(splitRequestReason('bot:b7 交接：已完成部署'), '已完成部署');
  assert.equal(splitRequestReason('无前缀文本'), '无前缀文本');
  assert.equal(splitRequestReason('a:b 文本无交接词'), 'a:b 文本无交接词');
  assert.equal(splitRequestReason(null), '');
  assert.equal(splitRequestReason(undefined), '');
  assert.equal(splitRequestReason(''), '');
  assert.equal(splitRequestReason(42), '');
});

test('C4 currentStateOf：有行返 state 列原值；无行 null；db=null null', () => {
  const db = seededDb({ state: 'pending_sign' });
  assert.equal(currentStateOf(db, 'ticket#K08'), 'pending_sign');
  assert.equal(currentStateOf(db, 'ticket#none'), null);
  assert.equal(currentStateOf(db, ''), null);
  assert.equal(currentStateOf(null, 'ticket#K08'), null);
  assert.equal(currentStateOf({}, 'ticket#K08'), null);
});

test('C5 nextStateOf：走 signActionFrom；null / 空 / 未装一律 null', () => {
  assert.equal(nextStateOf(ontology, 'pending_sign'), 'closed');
  assert.equal(nextStateOf(ontology, 'closed'), null);
  assert.equal(nextStateOf(ontology, ''), null);
  assert.equal(nextStateOf(ontology, null), null);
  assert.equal(nextStateOf(null, 'pending_sign'), null);
  assert.equal(nextStateOf({}, 'pending_sign'), null);
  // 不读 action_id、不查 transitions：探针本体只实现 signActionFrom
  let called = 0;
  const probe = { signActionFrom(s) { called++; return s === 'x' ? { to_state: 'y' } : null; } };
  assert.equal(nextStateOf(probe, 'x'), 'y');
  assert.equal(called, 1);
  assert.equal(nextStateOf({ actions: new Map([['a', { to_state: 'z' }]]), transitions: [] }, 'x'), null);
});

test('C6 三纯函数无副作用：不写 db、不调 fetch', () => {
  const db = seededDb();
  const before = db.prepare('SELECT COUNT(*) AS n FROM object_state').get().n;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('三纯函数不得调 fetch'); };
  try {
    currentStateOf(db, 'ticket#K08'); nextStateOf(ontology, 'pending_sign'); splitRequestReason('org:o1 交接：x');
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM object_state').get().n, before);
  // 源码级（卡 C6 原文三模式）：三函数体内无 fetch / .run( / .insert(（RegExp.exec 是读不算写，不在模式内）
  const src = fs.readFileSync(path.join(HERE, '..', 'src', 'card.mjs'), 'utf8');
  const s = src.indexOf('export function currentStateOf');
  const e = src.indexOf('function noteLine');
  const code = src.slice(s, e);
  for (const pat of [/\bfetch\b/, /\.run\(/, /\.insert\(/, /\bdb\.exec\b/]) {
    assert.equal(pat.test(code), false, `三函数体含写口 ${pat}`);
  }
});
