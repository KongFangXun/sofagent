// apps/bridge/test/l1.mjs · L1 回归：内核四件的行为契约
// 判据（`templates/data-model.md` §4）：CAS 冲突 · 退回 prev · 签字版本过期 · 跨域拒绝，
// 外加五跳链路与三账对账（handoff 4 · approval 2 · version 5）。
// 跑法：node apps/bridge/test/l1.mjs  退出码 0 = 全绿

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

import { openDb, createObject, getObject, handoff, sign, rejectApproval } from '../src/lib.mjs';
import { loadOntology, OntologyError } from '../src/ontology.mjs';
import { normalizePreviewReadout, formatPreviewReadoutLine } from '../src/preview-readout.mjs';

// ── 夹具：§4 契约里那一组对象与动作 ───────────────────────────────
const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['misrouted', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['misrouted'], to_state: 'assigned',
      when: '工单 category_mismatch=True 时改派到三线', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign',
      when: '处理完成且发票齐全时提交签字', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'reject_back', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'assigned',
      when: '判据不成立或缺件时退回上一环', to: { bots: [], orgs: [] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true,
      when: '签字人确认结论', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'reroute', from: 'misrouted', to: 'assigned' },
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'reject_back', from: 'pending_sign', to: 'assigned' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  // 拒因闭集：内核按本体 reject_reasons 判 reason_code，夹具不声明则 fail-closed 一律拒
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-l1-'));
const ontoFile = path.join(tmp, 'export.json');
fs.writeFileSync(ontoFile, JSON.stringify(EXPORT, null, 2));
// seal 子进程的 cwd 钉到 tmp（与 m15 / slice 同口径）：ports.ledger.seal 未设 SOFAGENT_SEAL_CWD 时回落 process.cwd()，
// 脏树上跑 l1 会把 seal 的 `.seal/trail.jsonl` 落到仓根（CI「运行态零残留」当场红）。
process.env.SOFAGENT_SEAL_CWD = tmp;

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
const digest = (t) => 'sha256:' + createHash('sha256').update(t, 'utf8').digest('hex');
const q = (db, sql, ...p) => db.prepare(sql).get(...p);
const all = (db, sql, ...p) => db.prepare(sql).all(...p);

// ── ① ontology：坏输入必须报错，不静默降级 ───────────────────────
console.log('\n① ontology 读取');
await check('export.json 可读，动作/对象/转移齐', async () => {
  const o = loadOntology(ontoFile);
  assert.equal(o.objects.size, 1);
  assert.equal(o.actions.size, 4);
  assert.equal(o.transitions.length, 4);
  assert.equal(o.actionsFrom('misrouted').length, 1);
  assert.equal(o.signActionFrom('pending_sign').action_id, 'approve');
});
await check('文件缺失 → ONTOLOGY_NOT_FOUND', async () => {
  assert.throws(() => loadOntology(path.join(tmp, 'nope.json')), (e) => e instanceof OntologyError && e.code === 'ONTOLOGY_NOT_FOUND');
});
await check('JSON 坏 → ONTOLOGY_INVALID', async () => {
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{ not json');
  assert.throws(() => loadOntology(bad), (e) => e.code === 'ONTOLOGY_INVALID');
});
await check('缺 actions → ONTOLOGY_INVALID', async () => {
  const bad = path.join(tmp, 'noaction.json');
  fs.writeFileSync(bad, JSON.stringify({ objects: EXPORT.objects, transitions: [] }));
  assert.throws(() => loadOntology(bad), (e) => e.code === 'ONTOLOGY_INVALID');
});
await check('rule_digest = sha256(when)，由服务端算', async () => {
  const o = loadOntology(ontoFile);
  assert.equal(o.digestOf('reroute'), digest(EXPORT.actions[0].when));
});

// ── ①′ 类型洗白：非布尔 sign / 非数组去向不得静默归一 ──────
// `sign: a.sign === true` 对 "true"/1/{} 静默归 false → 签字动作洗成普通交接 → handoff 直推收口态、待签悬空。
// 判据：出现就得是布尔；缺省等价 false（契约允许不写）。去向同理：出现就得是字符串数组。
console.log('\n①′ 类型洗白');
const wash = (patch) => {
  const doc = structuredClone(EXPORT);
  const approve = doc.actions.find((a) => a.action_id === 'approve');
  Object.assign(approve, patch);
  const f = path.join(tmp, `wash-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(doc));
  return f;
};
for (const [label, value] of [['"true"', 'true'], ['1', 1], ['{}', {}], ['"yes"', 'yes'], ['null', null]]) {
  await check(`sign=${label} → ONTOLOGY_INVALID（不洗成 false）`, async () => {
    assert.throws(() => loadOntology(wash({ sign: value })), (e) => e.code === 'ONTOLOGY_INVALID' && /\.sign 须是布尔/.test(e.message));
  });
}
await check('sign 缺省（非终态动作）→ 通过且等价 false', async () => {
  const doc = structuredClone(EXPORT);
  delete doc.actions.find((a) => a.action_id === 'approve').sign;
  // approve 进终态 closed：缺 sign 必须拒（见下一条）；这里先证非终态动作缺省仍合法——
  // 加一条从 closed 出发的占位动作，让 closed 不再是终态，整份本体才合法
  delete doc.actions.find((a) => a.action_id === 'reject_back').sign;
  doc.actions.push({ action_id: 'park', object_id: 'ticket', from_states: ['closed'], to_state: 'closed',
    when: '占位让 closed 不再是终态', to: { bots: [], orgs: [] } });
  doc.transitions.push({ object_id: 'ticket', action_id: 'park', from: 'closed', to: 'closed' });
  const f = path.join(tmp, 'wash-absent.json');
  fs.writeFileSync(f, JSON.stringify(doc));
  const o = loadOntology(f);
  assert.equal(o.actions.get('reject_back').sign, false);
  assert.equal(o.actions.get('approve').sign, false);
});
await check('sign 缺省（推进到终态的动作）→ ONTOLOGY_INVALID：漏写等于开裸写口', async () => {
  const doc = structuredClone(EXPORT);
  delete doc.actions.find((a) => a.action_id === 'approve').sign;
  const f = path.join(tmp, 'wash-absent-terminal.json');
  fs.writeFileSync(f, JSON.stringify(doc));
  assert.throws(() => loadOntology(f), (e) => e.code === 'ONTOLOGY_INVALID' && /终态 closed/.test(e.message) && /漏写 sign/.test(e.message));
});
await check('sign=false 显式且推进到终态 → ONTOLOGY_INVALID（写错也拒，不只拒漏写）', async () => {
  assert.throws(() => loadOntology(wash({ sign: false })), (e) => e.code === 'ONTOLOGY_INVALID' && /终态 closed/.test(e.message));
});
await check('sign=false 显式（非终态动作）→ 通过且为 false', async () => {
  const doc = structuredClone(EXPORT);
  doc.actions.find((a) => a.action_id === 'reject_back').sign = false;
  const f = path.join(tmp, 'wash-false-nonterm.json');
  fs.writeFileSync(f, JSON.stringify(doc));
  assert.equal(loadOntology(f).actions.get('reject_back').sign, false);
});
for (const [label, patch] of [
  ['orgs="u1"', { to: { bots: [], orgs: 'u1' } }],
  ['bots=1', { to: { bots: 1, orgs: [] } }],
  ['orgs=[1]', { to: { bots: [], orgs: [1] } }],
  ['orgs=[""]', { to: { bots: [], orgs: [''] } }],
  ['to="u1"', { to: 'u1' }],
  ['to=[{kind:"x"}]', { to: [{ kind: 'x', ref: 'u1' }] }],
  ['to=[{kind:"org"}]', { to: [{ kind: 'org' }] }],
]) {
  await check(`${label} → ONTOLOGY_INVALID（去向不洗白）`, async () => {
    assert.throws(() => loadOntology(wash(patch)), (e) => e.code === 'ONTOLOGY_INVALID' && /\.to/.test(e.message));
  });
}
await check('to 数组写法 [{kind,ref}] 仍通过且拆成 to_bots/to_orgs', async () => {
  const o = loadOntology(wash({ to: [{ kind: 'bot', ref: 'b.x' }, { kind: 'org', ref: 'u9' }] }));
  assert.deepEqual(o.actions.get('approve').to_bots, ['b.x']);
  assert.deepEqual(o.actions.get('approve').to_orgs, ['u9']);
});
await check('to 缺省 → 通过且两名单为空', async () => {
  const doc = structuredClone(EXPORT);
  delete doc.actions.find((a) => a.action_id === 'approve').to;
  const f = path.join(tmp, 'wash-to-absent.json');
  fs.writeFileSync(f, JSON.stringify(doc));
  const o = loadOntology(f);
  assert.deepEqual(o.actions.get('approve').to_bots, []);
  assert.deepEqual(o.actions.get('approve').to_orgs, []);
});

// ── 库与种子 ────────────────────────────────────────────────────
const ontology = loadOntology(ontoFile);
const db = openDb(':memory:');
const T = '2026-11-29T00:00:00Z';
const REF = 'ticket#847219';
const TASK = '01JTASK847219';
db.exec(`
  INSERT INTO domain VALUES ('d1','售后','o1','${T}');
  INSERT INTO domain VALUES ('d2','财务','o9','${T}');
  INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','d1','user','李强','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','d1','user','王五','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('o9','d2','dept','财务部',NULL,'manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','d1','signer','${T}','admin',NULL);
  INSERT INTO bot_binding VALUES ('bd1','d1','b.intake','o1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd2','d1','b.triage','o1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd3','d2','b.triage','o9','active',NULL,'${T}');
  INSERT INTO session_link VALUES ('s1','d1','bd1','/work/d1','sofagent','${T}',NULL,NULL);
  INSERT INTO task_link VALUES ('s1','d1','${TASK}','${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('${REF}','d1','tech-dev','misrouted',0,NULL,NULL,'${T}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('ref-d2','d2','tech-dev','assigned',1,'bot','b.triage','${T}');
`);

const ctxIntake = { bot_id: 'b.intake', domain_id: 'd1', task_id: TASK };
const ctxTriage = { bot_id: 'b.triage', domain_id: 'd1', task_id: TASK };
const ctxU1 = { org_id: 'u1', domain_id: 'd1', task_id: TASK };
const ctxU2 = { org_id: 'u2', domain_id: 'd1', task_id: TASK };

// ── ② 读接口给候选 ──────────────────────────────────────────────
console.log('\n② get_object 给出候选');
await check('state=misrouted v=0，可用动作=[reroute]', async () => {
  const o = getObject(db, ontology, ctxIntake, { object_ref: REF });
  assert.equal(o.ok, true);
  assert.equal(o.state, 'misrouted');
  assert.equal(o.version, 0);
  assert.deepEqual(o.available_actions.map((a) => a.action_id), ['reroute']);
  assert.deepEqual(o.allowed_handoffs[0].to_bots, ['b.triage']);
});
await check('对象不存在 → ANCHOR_NOT_FOUND', async () => {
  const o = getObject(db, ontology, ctxIntake, { object_ref: 'ticket#nope' });
  assert.equal(o.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal(o.error.retryable, false);
});
await check('跨域读 → DOMAIN_MISMATCH · 文案不带 domain_id', async () => {
  const o = getObject(db, ontology, { bot_id: 'b.intake', domain_id: 'd2' }, { object_ref: REF });
  assert.equal(o.error.code, 'DOMAIN_MISMATCH');
  assert.equal(o.error.message, '对象不在本域');
  assert.ok(!o.error.message.includes('d1'), `回执透出内部 domain_id：${o.error.message}`);
  assert.ok(!o.error.message.includes('d2'), `回执透出 ctx domain：${o.error.message}`);
});

// ── ③ 五跳链路：handoff × 4 + sign × 1 ──────────────────────────
console.log('\n③ 五跳链路（契约见 templates/data-model.md §4）');
let r1;
await check('步 1 reroute pass → b.triage，v1', async () => {
  r1 = await handoff(db, ontology, ctxIntake, {
    object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass',
    expected_version: 0, summary: '派错人，改派三线',
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.match(r1.receipt_id, /^rc_/);
  assert.equal(r1.version, 1);
  assert.deepEqual(r1.next, { queued_dispatch: 'b.triage' });
});
await check('步 1 落账：委派给 bot → dispatched_at 为 NULL（待派发）', async () => {
  const h = q(db, 'SELECT * FROM handoff_record WHERE receipt_id = ?', r1.receipt_id);
  assert.equal(h.version_before, 0);
  assert.equal(h.version_after, 1);
  assert.equal(h.state_before, 'misrouted');
  assert.equal(h.state_after, 'assigned');
  assert.equal(h.to_kind, 'bot');
  assert.equal(h.dispatched_at, null);
  assert.equal(h.rule_digest, digest(EXPORT.actions[0].when));
});

// CAS 冲突
await check('CAS：旧版本 → STATE_CONFLICT（retryable=true，带 holder）', async () => {
  const r = await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: 'x',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'STATE_CONFLICT');
  assert.equal(r.error.retryable, true);
  assert.equal(r.error.holder, 'b.triage');
});
await check('CAS 先于业务校验：旧版本 + 非法去向仍报 STATE_CONFLICT', async () => {
  const r = await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'nobody', verdict: 'pass', expected_version: 0, summary: 'x',
  });
  assert.equal(r.error.code, 'STATE_CONFLICT');
  assert.equal(r.error.retryable, true);
});
await check('CAS 先于业务校验：旧版本 + 状态不允许的动作仍报 STATE_CONFLICT', async () => {
  const r = await handoff(db, ontology, ctxIntake, {
    object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 0, summary: 'x',
  });
  assert.equal(r.error.code, 'STATE_CONFLICT');
});

await check('步 2 submit pass → u1，v2，起待签', async () => {
  const r = await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass',
    expected_version: 1, summary: '已定责，提交签字',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.version, 2);
  assert.deepEqual(r.next, { queue: 'pending_sign', assignee: 'u1' });
});
await check('步 2 落账：approval 1 条，未决，version_before=2，带 evidence_digest', async () => {
  const aps = all(db, 'SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 1);
  assert.equal(aps[0].outcome, null);
  assert.equal(aps[0].kind, 'sign');
  assert.equal(aps[0].signer_org_id, 'u1');
  assert.equal(aps[0].version_before, 2);
  assert.match(aps[0].evidence_digest, /^sha256:[0-9a-f]{64}$/);
});
await check('交付给人 → dispatched_at 已填（不需重发）', async () => {
  const h = q(db, 'SELECT * FROM handoff_record WHERE version_before = 1');
  assert.ok(h.dispatched_at);
});

// 退回
await check('reject 时 to 只能是 prev：指定具体人 → INVALID_ARG', async () => {
  const r = await handoff(db, ontology, ctxU1, {
    object_ref: REF, action_id: 'reject_back', to: 'u2', verdict: 'reject',
    expected_version: 2, reason_code: 'MISSING_DOC', summary: '缺发票',
  });
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.equal(r.error.retryable, false);
});
await check('reject 缺 reason_code → INVALID_ARG', async () => {
  const r = await handoff(db, ontology, ctxU1, {
    object_ref: REF, action_id: 'reject_back', to: 'prev', verdict: 'reject',
    expected_version: 2, summary: '缺发票',
  });
  assert.equal(r.error.code, 'INVALID_ARG');
});
let r3;
await check('步 3 退回 prev → b.triage，v3；from 是人（from_kind=org）', async () => {
  r3 = await handoff(db, ontology, ctxU1, {
    object_ref: REF, action_id: 'reject_back', to: 'prev', verdict: 'reject',
    expected_version: 2, reason_code: 'MISSING_DOC', summary: '缺发票',
    from_kind: 'bot', from_ref: 'b.forged', // 模型不可填：必须被运行时 ctx 覆盖
  });
  assert.equal(r3.ok, true, JSON.stringify(r3));
  assert.equal(r3.version, 3);
  const h = q(db, 'SELECT * FROM handoff_record WHERE receipt_id = ?', r3.receipt_id);
  assert.equal(h.from_kind, 'org');
  assert.equal(h.from_ref, 'u1');
  assert.equal(h.to_kind, 'bot');
  assert.equal(h.to_ref, 'b.triage');
  assert.equal(h.verdict, 'reject');
  assert.equal(h.state_before, 'pending_sign');
  assert.equal(h.state_after, 'assigned');
});
await check('步 3 同事务多写一件：该 task 未决 approval 被标 reject', async () => {
  const aps = all(db, 'SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 1, '待改队列不落表，故仍只有 1 条');
  assert.equal(aps[0].outcome, 'reject');
  assert.equal(aps[0].reason_code, 'MISSING_DOC');
  assert.ok(aps[0].decided_at);
});
await check('退回后 holder 是上一环（b.triage），状态 assigned', async () => {
  const o = getObject(db, ontology, ctxTriage, { object_ref: REF });
  assert.equal(o.state, 'assigned');
  assert.equal(o.version, 3);
  assert.deepEqual(o.holder, { kind: 'bot', ref: 'b.triage' });
});

await check('步 4 再提交 → u1，v4，新起一条待签', async () => {
  const r = await handoff(db, ontology, ctxTriage, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass',
    expected_version: 3, summary: '补齐发票，重新提交',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.version, 4);
  const aps = all(db, 'SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 2);
  assert.equal(aps[1].outcome, null);
  assert.equal(aps[1].version_before, 4);
});

// ── ④ 签字 ──────────────────────────────────────────────────────
console.log('\n④ sign 只处理 accept');
const ap2 = q(db, 'SELECT * FROM approval ORDER BY seq DESC LIMIT 1');
await check('签字版本过期 → STATE_CONFLICT（retryable=true）', async () => {
  const r = await sign(db, ontology, ctxU1, { approval_id: ap2.approval_id, expected_version: 3 });
  assert.equal(r.error.code, 'STATE_CONFLICT');
  assert.equal(r.error.retryable, true);
});
await check('非本人队列 → PERMISSION_DENIED', async () => {
  const r = await sign(db, ontology, ctxU2, { approval_id: ap2.approval_id, expected_version: 4 });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.retryable, false);
});
await check('跨域签字 → DOMAIN_MISMATCH · 文案不带 domain_id', async () => {
  const r = await sign(db, ontology, { org_id: 'u1', domain_id: 'd2', task_id: TASK }, { approval_id: ap2.approval_id, expected_version: 4 });
  assert.equal(r.error.code, 'DOMAIN_MISMATCH');
  assert.equal(r.error.message, '签字请求不在本域');
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
  assert.ok(!r.error.message.includes('d2'), `回执透出 ctx domain：${r.error.message}`);
});
await check('sign 不收 reject：退回走 handoff', async () => {
  const r = await sign(db, ontology, ctxU1, { approval_id: ap2.approval_id, expected_version: 4, outcome: 'reject' });
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.match(r.error.message, /handoff/);
});

// R8：错误回执固定文案，不回显内部 approvalId / org_id / domain_id / actor ref
await check('sign 审批不存在 → ANCHOR_NOT_FOUND · 文案不带 approvalId', async () => {
  const r = await sign(db, ontology, ctxU1, { approval_id: 'ap_ghost_l1', expected_version: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal(r.error.message, '签字请求不存在');
  assert.ok(!r.error.message.includes('ap_ghost_l1'), `回执透出内部 approvalId：${r.error.message}`);
});
await check('reject 审批不存在 → ANCHOR_NOT_FOUND · 文案不带 approvalId', async () => {
  const r = await rejectApproval(db, ontology, { org_id: 'u1', domain_id: 'd1', task_id: TASK }, { approval_id: 'ap_ghost_l1', reason_code: 'MISSING_DOC', expected_version: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ANCHOR_NOT_FOUND');
  assert.equal(r.error.message, '签字请求不存在');
  assert.ok(!r.error.message.includes('ap_ghost_l1'), `回执透出内部 approvalId：${r.error.message}`);
});
await check('建单无授权角色 → PERMISSION_DENIED · 文案不带 org/domain', async () => {
  const r = createObject(db, ontology, { org_id: 'u2', domain_id: 'd1' }, { object_ref: 'ticket#new', domain_id: 'd1', object_type: 'ticket' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, '该域无授权角色');
  assert.ok(!r.error.message.includes('u2'), `回执透出内部 org_id：${r.error.message}`);
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
});
await check('handoff 只读授权 → PERMISSION_DENIED · 文案不带 actor/domain', async () => {
  const r = await handoff(db, ontology, ctxU2, { object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, '只有只读授权，不得发起交接');
  assert.ok(!r.error.message.includes('u2'), `回执透出内部 actor ref：${r.error.message}`);
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
});
await check('handoff 跨域 → PERMISSION_DENIED · 文案不带 domain_id', async () => {
  const r = await handoff(db, ontology, { bot_id: 'b.triage', domain_id: 'd2', task_id: TASK }, { object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 0, summary: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, '对象不在本域');
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
  assert.ok(!r.error.message.includes('d2'), `回执透出 ctx domain：${r.error.message}`);
});
await check('handoff 不收签字动作：approve 只能走 sign', async () => {
  const r = await handoff(db, ontology, ctxU1, {
    object_ref: REF, action_id: 'approve', to: 'u1', verdict: 'pass', expected_version: 4, summary: 'x',
  });
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.match(r.error.message, /sign/);
});
// 正本里 approve.to 为空，上面那条会被去向闸兜住；闸的正确性不能靠「to 恰好为空」。
// 这里把 to 填成合法去向，证明挡住 handoff 的是 sign=true 本身（version 不动 · 待签不悬空）。
await check('签字动作 to 非空时 handoff 仍拒（挡它的是 sign，不是空去向）', async () => {
  const doc = structuredClone(EXPORT);
  Object.assign(doc.actions.find((a) => a.action_id === 'approve'), { to: { bots: [], orgs: ['u1'] } });
  const f = path.join(tmp, 'sign-with-to.json');
  fs.writeFileSync(f, JSON.stringify(doc));
  const onto2 = loadOntology(f);
  assert.deepEqual(onto2.actions.get('approve').to_orgs, ['u1'], '前置：去向已非空');
  const r = await handoff(db, onto2, ctxU1, {
    object_ref: REF, action_id: 'approve', to: 'u1', verdict: 'pass', expected_version: 4, summary: 'x',
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.match(r.error.message, /走 sign/);
  assert.equal(q(db, 'SELECT version FROM object_state WHERE object_ref = ?', REF).version, 4, '版本不得动');
  assert.equal(q(db, 'SELECT outcome FROM approval WHERE approval_id = ?', ap2.approval_id).outcome, null, '待签不得被裁决');
});
await check('步 5 sign(accept) → closed，v5，holder 清空', async () => {
  const r = await sign(db, ontology, ctxU1, { approval_id: ap2.approval_id, expected_version: 4 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.state, 'closed');
  assert.equal(r.version, 5);
  const o = getObject(db, ontology, ctxU1, { object_ref: REF });
  assert.equal(o.state, 'closed');
  assert.equal(o.version, 5);
  assert.equal(o.holder, null);
  assert.deepEqual(o.available_actions.map((a) => a.action_id), []);
});
await check('同事务两件：approval 已 accept 且有 decided_at', async () => {
  const ap = q(db, 'SELECT * FROM approval WHERE approval_id = ?', ap2.approval_id);
  assert.equal(ap.outcome, 'accept');
  assert.ok(ap.decided_at);
});
await check('已决审批再签 → INVALID_ARG · 文案不带 outcome 枚举', async () => {
  db.exec(`
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('DEC-1','d1','tech-dev','assigned',1,'org','u1','${T}');
    INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref, verdict, reason_code, summary, rule_digest, version_before, version_after, state_before, state_after, dispatched_at, ts)
      VALUES ('rc-dec', 10, 'd1', 't-dec', 'DEC-1', 'bot', 'b.triage', 'org', 'u1', 'pass', NULL, 'x', 'sha:h', 0, 1, 'assigned', 'assigned', '${T}', '${T}');
    INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, evidence_digest, version_before, decided_at)
      VALUES ('ap-dec', 10, 'd1', 'sign', 'task', 't-dec', 'u1', '${T}', 'x', 'accept', 'sha:ev', 1, '${T}');
  `);
  const r = await sign(db, ontology, ctxU1, { approval_id: 'ap-dec', expected_version: 1 });
  assert.equal(r.error.code, 'INVALID_ARG');
  assert.equal(r.error.message, '该审批已终结');
  assert.ok(!/accept|reject/.test(r.error.message ?? ''), `回执透出 outcome 枚举：${r.error.message}`);
  // 探针夹具不落账：对账段只认五跳链路的 4 条交接 / 2 条审批 / seq 1..4
  db.exec("DELETE FROM approval WHERE approval_id = 'ap-dec'; DELETE FROM handoff_record WHERE receipt_id = 'rc-dec'; DELETE FROM object_state WHERE object_ref = 'DEC-1';");
});
await check('签过的版本再签 → STATE_CONFLICT', async () => {
  const r = await sign(db, ontology, ctxU1, { approval_id: ap2.approval_id, expected_version: 5 });
  assert.equal(r.error.code, 'STATE_CONFLICT');
});

// ── ⑤ 三账对账（templates/data-model.md §4） ─────────────────────
console.log('\n⑤ 三账对账');
const hf = q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n;
const ap = q(db, 'SELECT COUNT(*) AS n FROM approval').n;
const ver = q(db, `SELECT version FROM object_state WHERE object_ref = '${REF}'`).version;
await check(`handoff_record = 4（实得 ${hf}）`, () => assert.equal(hf, 4));
await check(`approval = 2（实得 ${ap}）`, () => assert.equal(ap, 2));
await check(`object_state.version = 5（实得 ${ver}）`, () => assert.equal(ver, 5));
await check('seq 连续 1..4，无空洞', async () => {
  const seqs = all(db, 'SELECT seq FROM handoff_record ORDER BY seq').map((r) => r.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4]);
});

// ── ⑥ 跨域写拒绝 ────────────────────────────────────────────────
console.log('\n⑥ 跨域写入拒绝');
await check('跨域 handoff → PERMISSION_DENIED 且不落账', async () => {
  const before = q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n;
  const r = await handoff(db, ontology, { bot_id: 'b.triage', domain_id: 'd2', task_id: TASK }, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'x',
  });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n, before);
});

// ── ⑦ 身份校验：ctx 注入不等于可信 ──────────────────────────────
console.log('\n⑦ 退役 bot 不得发起交接');
await check('bot_binding.status=retired 时 handoff → PERMISSION_DENIED · 文案不带 actor ref/状态号', async () => {
  const before = q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n;
  db.exec("UPDATE bot_binding SET status = 'retired', retired_at = '2026-11-29T00:00:00Z' WHERE bot_id = 'b.triage'");
  const r = await handoff(db, ontology, { bot_id: 'b.triage', domain_id: 'd1', task_id: TASK }, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'x',
  });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, 'bot 凭据已退役，不得发起交接');
  assert.ok(!r.error.message.includes('retired'), `回执透出状态号：${r.error.message}`);
  assert.ok(!r.error.message.includes('b.triage'), `回执透出 actor ref：${r.error.message}`);
  assert.equal(q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n, before);
  db.exec("UPDATE bot_binding SET status = 'active', retired_at = NULL WHERE bot_id = 'b.triage'");
});
await check('handoff 未在册 bot → PERMISSION_DENIED · 文案不带 actor ref/domain', async () => {
  const r = await handoff(db, ontology, { bot_id: 'b.ghost', domain_id: 'd1', task_id: TASK }, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 0, summary: 'x',
  });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, 'bot 未在册');
  assert.ok(!r.error.message.includes('b.ghost'), `回执透出 actor ref：${r.error.message}`);
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
});
await check('handoff 会话跨域 → STATE_CONFLICT · 文案不带 domain_id', async () => {
  const before = q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n;
  const r = await handoff(db, ontology, { bot_id: 'b.triage', domain_id: 'd2', task_id: TASK, dsh_session_id: 's1' }, {
    object_ref: 'ref-d2', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1, summary: 'x',
  });
  assert.equal(r.error.code, 'STATE_CONFLICT');
  assert.equal(r.error.message, '会话不在本域');
  assert.ok(!r.error.message.includes('d1'), `回执透出内部 domain_id：${r.error.message}`);
  assert.ok(!r.error.message.includes('d2'), `回执透出 ctx domain：${r.error.message}`);
  assert.equal(q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n, before);
});
// 原型链上的 kind / ref 不算身份声明：ctx.actor 只在原型上带身份（自有属性没有）→ 视同未注入，不许回落成「按 actor 动手」。
//   HTTP 面（JSON body）传不了原型属性，这条只能在 lib 级守。
await check('ctx.actor 的 kind/ref 只在原型链上 → 视同未注入身份（PERMISSION_DENIED）· 不落账', async () => {
  const before = q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n;
  const ghost = Object.create({ kind: 'bot', ref: 'b.triage' });
  const r = await handoff(db, ontology, { actor: ghost, domain_id: 'd1', task_id: TASK }, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'x',
  });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, '运行时未注入身份（ctx.bot_id / ctx.org_id）');
  assert.equal(q(db, 'SELECT COUNT(*) AS n FROM handoff_record').n, before);
});
await check('ctx.actor 原型链身份与 ctx.bot_id 并给且不一致 → PERMISSION_DENIED「身份声明冲突」（原型身份不被采纳为动手身份）', async () => {
  const ghost = Object.create({ kind: 'bot', ref: 'b.triage' });
  const r = await handoff(db, ontology, { actor: ghost, bot_id: 'b.ghost', domain_id: 'd1', task_id: TASK }, {
    object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 5, summary: 'x',
  });
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.equal(r.error.message, '身份声明冲突', `实得：${r.error.message}`);
});

// ── ⑧ 建单带标题：POST /v1/object 收了 summary 却不落库，卡面与待签列表才只剩机器编号 ──
//     落库口径：trim · 剔控制字符 · NFKC 归一（与卡面显示层相反——卡面不改写人写的标点，落库要归一，
//     否则全角半角两种写法在库里是两个标题）· 洗完为空存 NULL · 超 120 码位截断。
//     getObject / readState 把 title 带出来（没标题是 null，不是 undefined——JSON 序列化后键仍在）。
console.log('\n⑧ 建单带标题');
{
  const mk = (ref, summary) => createObject(db, ontology, { org_id: 'u1', domain_id: 'd1' }, { object_ref: ref, object_type: 'ticket', summary });
  await check('有 summary → 落 title（trim · NFKC）· getObject 带出', async () => {
    const r = mk('ticket#T1', '  王五的差旅报销（新单）  ');
    assert.equal(r.ok, true, JSON.stringify(r.error ?? r));
    assert.equal(q(db, 'SELECT title FROM object_state WHERE object_ref = ?', 'ticket#T1').title, '王五的差旅报销(新单)', 'NFKC 把全角括号归成半角');
    assert.equal(r.title, '王五的差旅报销(新单)');
    assert.equal(getObject(db, ontology, { org_id: 'u1', domain_id: 'd1' }, { object_ref: 'ticket#T1' }).title, '王五的差旅报销(新单)');
  });
  await check('summary 带换行与控制字符 → 剔除后落库（标题里不许有第二行）', async () => {
    const r = mk('ticket#T2', '采购申请\n\u0000甲：乙\u007f');
    assert.equal(r.ok, true);
    assert.equal(q(db, 'SELECT title FROM object_state WHERE object_ref = ?', 'ticket#T2').title, '采购申请甲:乙', '换行与控制字符剔除；全角冒号随 NFKC 归半角');
  });
  await check('summary 缺省 / 空白 / 非字符串 → title 存 NULL（不存空串，不出「undefined」）', async () => {
    for (const [ref, s] of [['ticket#T3', undefined], ['ticket#T4', '  \n '], ['ticket#T5', 123], ['ticket#T6', null]]) {
      const r = mk(ref, s);
      assert.equal(r.ok, true, `${ref}：${JSON.stringify(r.error ?? r)}`);
      assert.equal(q(db, 'SELECT title FROM object_state WHERE object_ref = ?', ref).title, null, `${ref} 库里应为 NULL`);
      assert.equal(r.title, null, `${ref}：getObject 的 title 应为 null`);
      assert.equal('title' in r, true, `${ref}：键须在（不因缺料而消失）`);
    }
  });
  await check('summary 超 120 码位 → 截到 120（不加省略号：那是显示层的事）', async () => {
    const r = mk('ticket#T7', '长'.repeat(200));
    assert.equal(r.ok, true);
    const t = q(db, 'SELECT title FROM object_state WHERE object_ref = ?', 'ticket#T7').title;
    assert.equal([...t].length, 120);
    assert.equal(t.endsWith('…'), false, '库里不存省略号');
    // 按码位截：emoji 不被切成半个
    const e = mk('ticket#T8', '😀'.repeat(130));
    assert.equal(e.ok, true);
    const et = q(db, 'SELECT title FROM object_state WHERE object_ref = ?', 'ticket#T8').title;
    assert.equal([...et].length, 120);
    assert.equal(et.isWellFormed(), true);
  });
}

// ── ⑨ openDb busy_timeout 与双进程写锁等待 ──────────────────────────────
//   在线服务与 CLI 共用同一 SQLite 文件库时，遇短暂并发写锁须等待而非瞬间炸 SQLITE_BUSY。
//   `node:sqlite` 同进程是同步阻塞的，须由子进程持 `BEGIN IMMEDIATE` 写锁 150ms 后提交，才能真实复现跨进程锁竞争。
console.log('\n⑨ openDb busy_timeout 与双进程写锁等待');
await check('openDb 缺省 busy_timeout=5000 · 支持自定义与边界 · 非法参数抛 RangeError', async () => {
  const dDefault = openDb(':memory:');
  try {
    assert.equal(q(dDefault, 'PRAGMA busy_timeout').timeout, 5000);
  } finally {
    dDefault.close();
  }
  for (const ms of [0, 1200, 600000]) {
    const d = openDb(':memory:', { busyTimeoutMs: ms });
    try {
      assert.equal(q(d, 'PRAGMA busy_timeout').timeout, ms, `busyTimeoutMs=${ms}`);
    } finally {
      d.close();
    }
  }
  for (const bad of [-1, 1.5, '5000', NaN, Infinity, -Infinity, 700000, null]) {
    assert.throws(
      () => openDb(':memory:', { busyTimeoutMs: bad }),
      (e) => e instanceof RangeError,
      `非法 busyTimeoutMs=${String(bad)} 须抛 RangeError`
    );
  }
});
await check('双进程写锁竞争：缺省 busy_timeout 等待 150ms 写锁后落库，busyTimeoutMs=0 立即抛 SQLITE_BUSY', async () => {
  const lockTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-lock-'));
  const lockDbFile = path.join(lockTmp, 'lock.db');
  const initDb = openDb(lockDbFile);
  initDb.close();

  const childScript = `
    import { DatabaseSync } from 'node:sqlite';
    const [file, holdMs] = process.argv.slice(1);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec("BEGIN IMMEDIATE; INSERT INTO domain VALUES ('d_child','child',NULL,'2026-12-12T00:00:00Z');");
    process.stdout.write('LOCKED\\n');
    setTimeout(() => {
      db.exec('COMMIT');
      db.close();
    }, Number(holdMs));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, lockDbFile, '150'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childErr = '';
  child.stderr.on('data', (chunk) => { childErr += chunk.toString(); });
  const childDone = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });

  try {
    await new Promise((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('LOCKED\n')) resolve();
      });
      childDone.then((code) => reject(new Error(`子进程在发出 LOCKED 前退出 code=${code} err=${childErr}`)));
    });

    // 对照组：busyTimeoutMs=0 遇同一子进程持锁立即抛 database is locked（SQLITE_BUSY）
    assert.throws(
      () => {
        let d0;
        try {
          d0 = openDb(lockDbFile, { busyTimeoutMs: 0 });
          d0.exec("INSERT INTO domain VALUES ('d_fail','fail',NULL,'2026-12-12T00:00:00Z')");
        } finally {
          d0?.close();
        }
      },
      /database is locked|SQLITE_BUSY/i,
      'busyTimeoutMs=0 遇子进程写锁须立即抛 database is locked'
    );

    // 实验组：缺省 openDb（5000ms）等待同一子进程提交后写入成功
    const dWait = openDb(lockDbFile);
    try {
      dWait.exec("INSERT INTO domain VALUES ('d_ok','ok',NULL,'2026-12-12T00:00:00Z')");
      const ids = all(dWait, 'SELECT domain_id FROM domain ORDER BY domain_id').map((r) => r.domain_id);
      assert.deepEqual(ids, ['d_child', 'd_ok']);
    } finally {
      dWait.close();
    }

    const code = await childDone;
    assert.equal(code, 0, `子进程异常退出 code=${code} err=${childErr}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await childDone.catch(() => {});
    fs.rmSync(lockTmp, { recursive: true, force: true });
  }
});

// ── ⑩ 跨域锚：两域同 task_id 时，签字 / 退回 / seal 会话解析都只认本域 ────────────────────
//   approval 的 UNIQUE 不含 domain_id（schema 定死，不改 DDL），所以两域同 task 的待签要走不同版本才能并存；
//   域 B 那条「更高 seq 的 org 行」用 X40 原语造：bot 在 assigned 时 `submit to=prev verdict=reject`——
//   prev 解析成人即 to_kind='org'，而 reject 分支不 INSERT approval，于是绕开了 UNIQUE。
//   修前：域 A 签自己的单，回执 object_ref 却是域 B 的对象，域 B 的件被签闭；域 B 退回会把域 A 同版本待签一起标 reject。
console.log('\n⑩ 跨域锚：两域同 task_id');
{
  const ontoFile2 = path.join(tmp, 'export-two.json');
  const EXPORT2 = structuredClone(EXPORT);
  EXPORT2.actions.find((a) => a.action_id === 'submit').to = { bots: [], orgs: ['u1', 'u2'] };
  fs.writeFileSync(ontoFile2, JSON.stringify(EXPORT2, null, 2));
  const onto2 = loadOntology(ontoFile2);
  const dbX = openDb(':memory:');
  dbX.exec(`
    INSERT INTO domain VALUES ('dA','甲域','o1','${T}');
    INSERT INTO domain VALUES ('dB','乙域','o9','${T}');
    INSERT INTO org_node VALUES ('o1','dA','dept','甲部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('o9','dB','dept','乙部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','dB','user','乙签','o9','manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u2','dA','user','甲签','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','dB','signer','${T}','admin',NULL);
    INSERT INTO role_grant VALUES ('u2','dA','signer','${T}','admin',NULL);
    INSERT INTO bot_binding VALUES ('bd1','dA','b.triage','o1','active',NULL,'${T}');
    INSERT INTO bot_binding VALUES ('bd9','dB','b.triage','o9','active',NULL,'${T}');
  `);
  const TASK2 = '01JTASK2DOMAINS';
  const cxA = (b) => (b ? { bot_id: 'b.triage', domain_id: 'dA', task_id: TASK2 } : { org_id: 'u2', domain_id: 'dA', task_id: TASK2 });
  const cxB = (b) => (b ? { bot_id: 'b.triage', domain_id: 'dB', task_id: TASK2 } : { org_id: 'u1', domain_id: 'dB', task_id: TASK2 });
  const seed = (ref, dom) =>
    dbX.prepare(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES (?,?,'ticket','misrouted',0,NULL,NULL,?)`).run(ref, dom, T);

  // 域 A：夹具 assigned v3 持有人 b.triage → submit 给 u2 → v4，apA.version_before=4（org 行 seq 较低）
  dbX.prepare(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('oA','dA','ticket','assigned',3,'bot','b.triage','${T}')`).run();
  let rA = await handoff(dbX, onto2, cxA(true), { object_ref: 'oA', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 3, summary: '甲域交签' });
  assert.equal(rA.ok, true, JSON.stringify(rA));
  // 域 B：reroute v1 → submit v2 → u1 退回 v3 → bot「submit to=prev verdict=reject」v4（org 行 seq 更高）
  seed('oB', 'dB');
  let rB = await handoff(dbX, onto2, cxB(true), { object_ref: 'oB', action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 0, summary: 'x' });
  assert.equal(rB.ok, true, JSON.stringify(rB));
  rB = await handoff(dbX, onto2, cxB(true), { object_ref: 'oB', action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1, summary: '乙域交签' });
  assert.equal(rB.ok, true, JSON.stringify(rB));
  rB = await handoff(dbX, onto2, cxB(false), { object_ref: 'oB', action_id: 'reject_back', to: 'prev', verdict: 'reject', expected_version: 2, reason_code: 'MISSING_DOC', summary: '退回' });
  assert.equal(rB.ok, true, JSON.stringify(rB));
  rB = await handoff(dbX, onto2, cxB(true), { object_ref: 'oB', action_id: 'submit', to: 'prev', verdict: 'reject', reason_code: 'MISSING_DOC', expected_version: 3, summary: 'X40 原语' });
  assert.equal(rB.ok, true, JSON.stringify(rB));
  // 前置自证：域 B 的 v4 org 行 seq 确实更高
  const orgRows = all(dbX, `SELECT seq, object_ref FROM handoff_record WHERE task_id = ? AND to_kind = 'org' AND version_after = 4 ORDER BY seq`, TASK2);
  assert.deepEqual(orgRows.map((x) => x.object_ref), ['oA', 'oB'], '前置：域 A 的 org 行 seq 须低于域 B');

  await check('X39：域 A 签自己的待签，锚到本域对象；域 B 同 task 同版本 seq 更高的件不动', async () => {
    const apA = q(dbX, "SELECT * FROM approval WHERE domain_id = 'dA' AND outcome IS NULL");
    assert.ok(apA, '前置：域 A 待签须在');
    assert.equal(apA.version_before, 4);
    const r = await sign(dbX, onto2, cxA(false), { approval_id: apA.approval_id, expected_version: 4 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.object_ref, 'oA', `锚到了别域对象：${r.object_ref}`);
    assert.equal(r.state, 'closed');
    assert.equal(q(dbX, "SELECT state FROM object_state WHERE object_ref = 'oA'").state, 'closed');
    assert.equal(q(dbX, "SELECT state FROM object_state WHERE object_ref = 'oB'").state, 'pending_sign', '域 B 的件被越域签闭');
    assert.equal(q(dbX, "SELECT version FROM object_state WHERE object_ref = 'oB'").version, 4);
  });
  await check('X39（/v1/reject 同根）：rejectApproval 锚到本域对象，不退别域的件', async () => {
    // 再造一张域 A 待签（assigned v5 → v6；(task, v4) 已被上面那张占住，UNIQUE 不含 domain_id）
    dbX.prepare(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('oA2','dA','ticket','assigned',5,'bot','b.triage','${T}')`).run();
    const s1 = await handoff(dbX, onto2, cxA(true), { object_ref: 'oA2', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 5, summary: '甲域交签 2' });
    assert.equal(s1.ok, true, JSON.stringify(s1));
    const apA2 = q(dbX, "SELECT * FROM approval WHERE domain_id = 'dA' AND outcome IS NULL");
    const r = await rejectApproval(dbX, onto2, cxA(false), { approval_id: apA2.approval_id, reason_code: 'MISSING_DOC', expected_version: 6 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(q(dbX, "SELECT state FROM object_state WHERE object_ref = 'oA2'").state, 'assigned', '退回须落在本域 oA2');
    assert.equal(q(dbX, "SELECT state FROM object_state WHERE object_ref = 'oB'").state, 'pending_sign', '域 B 的件被越域退回');
    assert.equal(q(dbX, 'SELECT outcome FROM approval WHERE approval_id = ?', apA2.approval_id).outcome, 'reject');
  });
  await check('X41：域 B 退回自己 v8 的件，域 A 同版本待签不被标 reject', async () => {
    // 域 A 再起一张 v8 待签（oA3）；域 B 的 oB 推到同版本 v8。版本数只能取偶数：approval UNIQUE 不含 domain_id，
    // (task, v2/v4/v6) 已被前面几张占住，B 对象每轮「退回 +1 · X40 原语 +1」只能落在偶数版上
    dbX.prepare(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('oA3','dA','ticket','assigned',7,'bot','b.triage','${T}')`).run();
    const s3 = await handoff(dbX, onto2, cxA(true), { object_ref: 'oA3', action_id: 'submit', to: 'u2', verdict: 'pass', expected_version: 7, summary: '甲域交签 3' });
    assert.equal(s3.ok, true, JSON.stringify(s3));
    const apA3 = q(dbX, "SELECT * FROM approval WHERE domain_id = 'dA' AND outcome IS NULL");
    assert.equal(apA3.version_before, 8);
    // 域 B：oB v4 → u1 退回 v5 → bot X40 → v6 → u1 退回 v7 → bot X40 → v8（pending_sign，不产 approval）
    for (const [ver, who] of [[4, false], [5, true], [6, false], [7, true]]) {
      const rb = await handoff(dbX, onto2, cxB(who), {
        object_ref: 'oB', action_id: who ? 'submit' : 'reject_back',
        to: who ? 'prev' : 'prev', verdict: 'reject', reason_code: 'MISSING_DOC', expected_version: ver, summary: `乙域 v${ver}`,
      });
      assert.equal(rb.ok, true, JSON.stringify(rb));
    }
    assert.equal(q(dbX, "SELECT version FROM object_state WHERE object_ref = 'oB'").version, 8);
    assert.equal(q(dbX, "SELECT state FROM object_state WHERE object_ref = 'oB'").state, 'pending_sign');
    // 现在 u1 退回自己 v8 的件：UPDATE approval 只许命中域 B 的待签，域 A 同 v8 的 apA3 不动
    const r = await handoff(dbX, onto2, cxB(false), { object_ref: 'oB', action_id: 'reject_back', to: 'prev', verdict: 'reject', expected_version: 8, reason_code: 'MISSING_DOC', summary: '乙域退回 v8' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(q(dbX, 'SELECT outcome FROM approval WHERE approval_id = ?', apA3.approval_id).outcome, null, '域 A 同版本待签被别域退回标 reject');
  });
  await check('X44：sessionOfTask 按域解析——别域同 task_id 的会话不当作本域会话', async () => {
    // 只在域 B 绑一条同 task_id 的会话；域 A 的 oA3 签字后 seal 阶段应回 no-session，而不是拿域 B 的会话去落链
    dbX.exec(`
      INSERT INTO session_link VALUES ('s-x44','dB','bd9','/work/db','sofagent','${T}',NULL,NULL);
      INSERT INTO task_link VALUES ('s-x44','dB','${TASK2}','${T}');
    `);
    const before = q(dbX, 'SELECT COUNT(*) AS n FROM seal_link').n;
    const apA4 = q(dbX, "SELECT * FROM approval WHERE domain_id = 'dA' AND outcome IS NULL");
    assert.ok(apA4, '前置：域 A 仍有待签（上一条留下的 oA3）');
    const r = await sign(dbX, onto2, cxA(false), { approval_id: apA4.approval_id, expected_version: apA4.version_before });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.seal?.written, false, `不该落链：${JSON.stringify(r.seal)}`);
    assert.equal(r.seal?.reason, 'no-session', `应按域解析为无会话：${JSON.stringify(r.seal)}`);
    assert.equal(q(dbX, 'SELECT COUNT(*) AS n FROM seal_link').n, before, 'seal_link 不该新增');
  });
  dbX.close();
}

// ── ⑪ 丙线 preview_readout（0132 已签 · dev-pass 夹具，夹具不充真实读数） ──
console.log('\n⑪ preview_readout 只读响应字段');
{
  const dbP = openDb(':memory:');
  dbP.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','李强','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T}','admin',NULL);
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('ticket#PV1','d1','tech-dev','assigned',0,'org','u1','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('ticket#PV2','d1','tech-dev','assigned',0,'org','u1','${T}');
  `);
  // 每条交接用独立 task_id：approval 唯一键含 target_id，同 task 同版本不可重复建待签
  const pvHandoff = (ref, extra, taskId) => handoff(dbP, ontology, { org_id: 'u1', domain_id: 'd1', task_id: taskId }, {
    object_ref: ref, action_id: 'submit', to: 'u1', verdict: 'pass',
    expected_version: 0, summary: '丙线夹具交接', ...extra,
  });

  await check('丙线 有数据：回执带规范化 preview_readout（top ≤3 · surprise 0–1 · 无权重）', async () => {
    const r = await pvHandoff('ticket#PV1', {
      preview_readout: { top: ['pending_sign 待签', 'assigned 改派', 'closed 收口'], surprise: 0.42 },
    }, `${TASK}-pv1`);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.preview_readout, { top: ['pending_sign 待签', 'assigned 改派', 'closed 收口'], surprise: 0.42 });
    assert.ok(!('weight' in r.preview_readout), '回执不得透出权重');
    // 零漂移：既有回执字段不变，action/verdict 不进回执
    assert.equal(r.version, 1);
    assert.deepEqual(r.next, { queue: 'pending_sign', assignee: 'u1' });
    assert.ok(!('action' in r) && !('verdict' in r), '回执不得带 action/verdict');
    // gate_trace 键集不扩
    assert.ok(r.gate_trace === null || ['impl', 'provider', 'calls'].every((k) => k in r.gate_trace));
  });

  await check('丙线 无数据：preview_readout 整键省略（不是 null / 空对象）', async () => {
    const r = await pvHandoff('ticket#PV2', {}, `${TASK}-pv2`);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(!('preview_readout' in r), `无数据不得带键：${JSON.stringify(r)}`);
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
      const ref = `ticket#PVB${i}`;
      dbP.prepare(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
        VALUES (?, 'd1','tech-dev','assigned',0,'org','u1','${T}')`).run(ref);
      const r = await pvHandoff(ref, { preview_readout: bad[i] }, `${TASK}-pvb${i}`);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.ok(!('preview_readout' in r), `坏读数不得带键：${JSON.stringify(bad[i])}`);
      assert.equal(r.version, 1);
      assert.deepEqual(r.next, { queue: 'pending_sign', assignee: 'u1' });
    }
  });

  await check('丙线 规范化 + 成行正本：坏形态 → null；行格式 1) 2) 3) · 惊讶度 0.xx', () => {
    assert.deepEqual(normalizePreviewReadout({ top: ['甲', '乙'], surprise: 0.5 }), { top: ['甲', '乙'], surprise: 0.5 });
    assert.equal(normalizePreviewReadout(null), null);
    assert.equal(normalizePreviewReadout({ top: ['甲'], surprise: 2 }), null);
    assert.equal(
      formatPreviewReadoutLine({ top: ['待签', '改派', '收口'], surprise: 0.42 }),
      '预演：下一状态 1) 待签 2) 改派 3) 收口 · 惊讶度 0.42'
    );
    assert.equal(formatPreviewReadoutLine(null), '');
    assert.equal(formatPreviewReadoutLine(undefined), '');
  });
  dbP.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
db.close();

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
