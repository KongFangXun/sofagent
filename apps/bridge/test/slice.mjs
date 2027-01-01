// apps/bridge/test/slice.mjs · R3 切片：五跳交接链，逐步断言 + 三账对账
// 对象：夹具 tickets.csv 的 ticket#847219（category_mismatch=True → misrouted）
// 跑法：node apps/bridge/test/slice.mjs   退出码 0 = 五判据全过 · 1 有红 · 3 = seal 未装 not-measured
//
// 断言只照 templates/data-model.md §4 写；跑不过就红，不改断言迁就实现。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { openDb, getObject, handoff, sign } from '../src/lib.mjs';
import { loadOntology } from '../src/ontology.mjs';
import { preparePrivateSeal } from './seal-snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'tickets.csv');

// ── 本体：四个动作（交集/收口分工写在 sign 上）──────────────────────────
// 动作 id 用 templates/data-model.md §4 的字面名：reroute · submit · reject · approve(sign)
const EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['misrouted', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['misrouted'], to_state: 'assigned',
      when: '工单 category_mismatch=True 时改派到三线', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign',
      when: '处理完成且发票齐全时提交签字', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'reject', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'assigned',
      when: '判据不成立或缺件时退回上一环', to: { bots: [], orgs: [] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true,
      when: '签字人确认结论', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'reroute', from: 'misrouted', to: 'assigned' },
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'reject', from: 'pending_sign', to: 'assigned' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
  // 拒因闭集：内核按本体 reject_reasons 判 reason_code，夹具不声明则 fail-closed 一律拒
  reject_reasons: [{ code: 'MISSING_DOC', label: '材料不全' }],
};

// ── 夹具：读 CSV，取对象那一条 ───────────────────────────────────
function readCsv(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const cells = l.split(',');
    assert.equal(cells.length, head.length, `夹具行列数不符：${l}`);
    return Object.fromEntries(head.map((h, i) => [h, cells[i]]));
  });
}

const rows = readCsv(FIXTURE);
assert.equal(rows.length, 20, `夹具应为 20 数据行，实得 ${rows.length}`);
console.log(`\n夹具：${path.relative(process.cwd(), FIXTURE)}（${rows.length} 数据行）`);

const TICKET = '847219';
const t = rows.find((r) => r.ticket_id === TICKET);
assert.ok(t, `夹具里没有 ticket#${TICKET}`);
// 入口定在 misrouted 的理由就写在这条夹具事实里，不是人为构造
assert.equal(t.category_mismatch, 'True', `ticket#${TICKET} 应 category_mismatch=True，实得 ${t.category_mismatch}`);

const REF = `ticket#${TICKET}`;
const TASK = '01JTASK847219';
const DOMAIN = 'd1';
const T0 = '2026-11-29T00:00:00Z';
console.log(`对象：${REF} · category=${t.category} · priority=${t.priority} · 派给 agent ${t.assigned_agent_id} · mismatch=True → misrouted`);

// ── 库与种子 ─────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-slice-'));
const ontoFile = path.join(tmp, 'export.json');
fs.writeFileSync(ontoFile, JSON.stringify(EXPORT, null, 2));
const ontology = loadOntology(ontoFile);

// ── M1.5 seal 落链夹具：临时 git 仓 + HMAC 密钥 + 先落一条记录 ───────────
// seal 的链要 ≥2 条记录才可验（1 条恒 insufficient），故先造一条历史记录。
// 用 `record --event` 预置（与 ledgerLocal.seal 同一条命令，一条事件恰一条记录），不再靠改 workflow 命中规则。
const SEAL_BIN = preparePrivateSeal(tmp);
process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
let sealReady = false;
let sealHome = null;
if (fs.existsSync(SEAL_BIN)) {
  sealHome = path.join(tmp, 'sealrepo');
  fs.mkdirSync(path.join(sealHome, '.github', 'workflows'), { recursive: true });
  const wf = path.join(sealHome, '.github', 'workflows', 'demo.yml');
  fs.writeFileSync(wf, 'name: demo\non: push\njobs: {}\n');
  const git = (...a) => execFileSync('git', ['-C', sealHome, ...a], { stdio: 'ignore' });
  git('init', '-q', '.');
  git('add', '-A');
  git('-c', 'user.email=slice@local', '-c', 'user.name=slice', 'commit', '-qm', 'init');
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = sealHome;
  process.env.SEAL_HMAC_KEY = process.env.SEAL_HMAC_KEY ?? 'slice-m15-hmac-key';
  execFileSync(
    process.execPath,
    [SEAL_BIN, 'record', '--event', JSON.stringify({ surface: 'approval', action: 'record', subject: 'preset-1', verdict: 'pass' })],
    { cwd: sealHome, stdio: 'ignore' }
  );
  sealReady = true;
  console.log(`seal：${SEAL_BIN} · cwd=${sealHome} · 已预置 1 条历史记录（record --event）`);
} else {
  // 缺 seal = not-measured：本件四判据里「落链 ok」不可测，不许退 0 假绿（与 m15 / callback / session 同口径 rc=3）
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`not-measured：seal 未装（${SEAL_BIN}）：本跑判据不可测`);
  process.exit(3);
}

const db = openDb(':memory:');
db.exec(`
  INSERT INTO domain VALUES ('${DOMAIN}','售后','o1','${T0}');
  INSERT INTO org_node VALUES ('o1','${DOMAIN}','dept','售后部',NULL,'manual','${T0}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOMAIN}','user','李强','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOMAIN}','signer','${T0}','admin',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOMAIN}','b.intake','o1','active',NULL,'${T0}');
  INSERT INTO bot_binding VALUES ('bd2','${DOMAIN}','b.triage','o1','active',NULL,'${T0}');
  INSERT INTO session_link VALUES ('s1','${DOMAIN}','bd1','/work/d1','sofagent','${T0}',NULL,NULL);
  INSERT INTO task_link VALUES ('s1','${DOMAIN}','${TASK}','${T0}');
  INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('${REF}','${DOMAIN}','tech-dev','misrouted',0,NULL,NULL,'${T0}');
`);

// 三个入口：两条 bot 会话 + 一个人（人只有 org_id，没有 bot_id）
const ctxIntake = { bot_id: 'b.intake', domain_id: DOMAIN, task_id: TASK };
const ctxTriage = { bot_id: 'b.triage', domain_id: DOMAIN, task_id: TASK };
const ctxU1 = { org_id: 'u1', domain_id: DOMAIN, task_id: TASK };

const q = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);
const state = () => q('SELECT state, version, holder_kind, holder_ref FROM object_state WHERE object_ref = ?', REF);
const accounts = () => ({
  handoff: q('SELECT COUNT(*) AS n FROM handoff_record WHERE object_ref = ?', REF).n,
  approval: q("SELECT COUNT(*) AS n FROM approval WHERE target_kind = 'task' AND target_id = ?", TASK).n,
  version: state().version,
});

/** 每步统一打一行读数：步 · 状态 · version · 落的账 */
function line(step, extra) {
  const s = state();
  console.log(
    `步 ${step} · ${s.state} · v${s.version} · holder=${s.holder_kind ?? '-'}:${s.holder_ref ?? '-'}` +
      ` · 账 handoff=${accounts().handoff}/approval=${accounts().approval}${extra ? ' · ' + extra : ''}`
  );
}

// ── 步 0：起始 ───────────────────────────────────────────────────
console.log('\n── 五跳链 ──');
const o0 = getObject(db, ontology, ctxIntake, { object_ref: REF });
assert.equal(o0.ok, true, JSON.stringify(o0));
assert.equal(o0.state, 'misrouted');
assert.equal(o0.version, 0);
assert.equal(o0.holder, null);
assert.deepEqual(o0.available_actions.map((a) => a.action_id), ['reroute']);
line(0, '起始');

// ── 步 1：b.intake handoff reroute → b.triage ────────────────────
const r1 = await handoff(db, ontology, ctxIntake, {
  object_ref: REF, action_id: 'reroute', to: 'b.triage', verdict: 'pass', expected_version: 0,
  summary: `工单 category=${t.category} 却派给 agent ${t.assigned_agent_id}，改派三线`,
});
assert.equal(r1.ok, true, `步 1 失败：${JSON.stringify(r1)}`);
assert.equal(r1.version, 1);
{
  const s = state();
  assert.equal(s.state, 'assigned', '步 1 后状态应为 assigned');
  assert.equal(s.version, 1, '步 1 后 version 应为 1');
  assert.equal(s.holder_kind, 'bot');
  assert.equal(s.holder_ref, 'b.triage', '步 1 后持有者应为 b.triage');
  assert.equal(accounts().handoff, 1, '步 1 后 handoff_record 应落 1 条');
  const h = q('SELECT * FROM handoff_record WHERE receipt_id = ?', r1.receipt_id);
  assert.equal(h.from_kind, 'bot');
  assert.equal(h.from_ref, 'b.intake');
  assert.equal(h.to_kind, 'bot');
  assert.equal(h.to_ref, 'b.triage');
  assert.equal(h.verdict, 'pass');
  assert.equal(h.task_id, TASK);
  assert.equal(h.version_before, 0);
  assert.equal(h.version_after, 1);
  assert.equal(h.state_before, 'misrouted');
  assert.equal(h.state_after, 'assigned');
  assert.equal(h.dispatched_at, null, '交给 bot 待派发 → dispatched_at 为 NULL（doctor 据此重发）');
}
line(1, 'reroute pass b.intake→b.triage');
// 步 1 的读数当场留档：判据 ① 只看「走完一跳之后」的三项，不与后来的 v5 混算
const snap1 = { ...state(), handoff: accounts().handoff };

// ── 步 2：b.triage handoff submit → u1 ──────────────────────────
const r2 = await handoff(db, ontology, ctxTriage, {
  object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 1,
  summary: '已定责，提交签字',
});
assert.equal(r2.ok, true, `步 2 失败：${JSON.stringify(r2)}`);
assert.equal(r2.version, 2);
assert.deepEqual(r2.next, { queue: 'pending_sign', assignee: 'u1' });
{
  const s = state();
  assert.equal(s.state, 'pending_sign');
  assert.equal(s.version, 2);
  assert.equal(s.holder_kind, 'org');
  assert.equal(s.holder_ref, 'u1', '步 2 后件在人手上');
  const aps = all('SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 1, '步 2 转人 → 起 1 条待签');
  assert.equal(aps[0].kind, 'sign');
  assert.equal(aps[0].target_id, TASK);
  assert.equal(aps[0].signer_org_id, 'u1');
  assert.equal(aps[0].outcome, null);
  assert.equal(aps[0].version_before, 2);
  assert.match(aps[0].evidence_digest, /^sha256:[0-9a-f]{64}$/);
  const h = q('SELECT * FROM handoff_record WHERE receipt_id = ?', r2.receipt_id);
  assert.equal(h.dispatched_at !== null, true, '交给人生效即刻到手 → dispatched_at 已填');
}
line(2, 'submit pass b.triage→u1，起待签');

// ── 步 3：u1 handoff reject → prev（b.triage）────────────────────
const h2 = q('SELECT * FROM handoff_record WHERE version_before = 1');
const r3 = await handoff(db, ontology, ctxU1, {
  object_ref: REF, action_id: 'reject', to: 'prev', verdict: 'reject', expected_version: 2,
  reason_code: 'MISSING_DOC', summary: '缺发票，退回三线补件',
  // 模型不可填 from_*：这里故意伪造，必须被运行时 ctx 覆盖
  from_kind: 'bot', from_ref: 'b.forged',
});
assert.equal(r3.ok, true, `步 3 失败：${JSON.stringify(r3)}`);
assert.equal(r3.version, 3);
{
  const h3 = q('SELECT * FROM handoff_record WHERE receipt_id = ?', r3.receipt_id);
  assert.equal(h3.from_kind, 'org', '步 3 的 from 是人：from_kind=org');
  assert.equal(h3.from_ref, 'u1');
  assert.equal(h3.verdict, 'reject');
  assert.equal(h3.reason_code, 'MISSING_DOC');
  assert.equal(h3.to_ref, h2.from_ref, `退回目标应等于步 2 的发起者：${h3.to_ref} vs ${h2.from_ref}`);
  assert.equal(h3.to_kind, 'bot');
  assert.equal(h3.to_ref, 'b.triage');
  const s = state();
  assert.equal(s.state, 'assigned');
  assert.equal(s.version, 3);
  assert.equal(s.holder_ref, 'b.triage', '退回后件回到上一环');
  const aps = all('SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 1, '待改队列不落表：退回不新增 approval');
  assert.equal(aps[0].outcome, 'reject', '退回同事务把未决 approval 标 reject');
  assert.equal(aps[0].reason_code, 'MISSING_DOC');
  assert.ok(aps[0].decided_at);
}
line(3, 'reject u1→prev(b.triage)，未决 approval 已标 reject');

// ── 步 4：b.triage handoff submit → u1（补件重提）─────────────────
const r4 = await handoff(db, ontology, ctxTriage, {
  object_ref: REF, action_id: 'submit', to: 'u1', verdict: 'pass', expected_version: 3,
  summary: '补齐发票，重新提交签字',
});
assert.equal(r4.ok, true, `步 4 失败：${JSON.stringify(r4)}`);
assert.equal(r4.version, 4);
{
  const s = state();
  assert.equal(s.state, 'pending_sign');
  assert.equal(s.version, 4);
  assert.equal(s.holder_ref, 'u1');
  const aps = all('SELECT * FROM approval ORDER BY seq');
  assert.equal(aps.length, 2, '步 4 再转人 → 新起 1 条待签');
  assert.equal(aps[1].outcome, null);
  assert.equal(aps[1].version_before, 4);
  assert.equal(aps[1].signer_org_id, 'u1');
}
line(4, 'submit pass b.triage→u1，新起待签');

// ── 步 5：u1 sign(accept) → closed ──────────────────────────────
const ap2 = q('SELECT * FROM approval ORDER BY seq DESC LIMIT 1');
const r5 = await sign(db, ontology, ctxU1, { approval_id: ap2.approval_id, expected_version: 4 });
assert.equal(r5.ok, true, `步 5 失败：${JSON.stringify(r5)}`);
assert.equal(r5.state, 'closed');
assert.equal(r5.version, 5);
{
  const s = state();
  assert.equal(s.state, 'closed');
  assert.equal(s.version, 5);
  assert.equal(s.holder_kind, null, '收口后无持有者');
  assert.equal(s.holder_ref, null);
  const ap = q('SELECT * FROM approval WHERE approval_id = ?', ap2.approval_id);
  assert.equal(ap.outcome, 'accept');
  assert.ok(ap.decided_at);
  assert.ok(ap.signer_org_id, '签字人必须留痕：signer_org_id 非空');
  assert.equal(accounts().handoff, 4, '签字收口不写 handoff_record');
}
line(5, 'sign(accept) u1 → closed');

// ── 三账对账（L2 ④）─────────────────────────────────────────────
console.log('\n── 三账对账 ──');
{
  const hs = all('SELECT * FROM handoff_record ORDER BY seq');
  const aps = all('SELECT * FROM approval ORDER BY seq');
  const s = state();

  assert.equal(hs.length, 4, `handoff_record 应为 4 条，实得 ${hs.length}`);
  assert.equal(aps.length, 2, `approval 应为 2 条，实得 ${aps.length}`);
  assert.equal(s.version, 5, `object_state.version 应为 5，实得 ${s.version}`);

  // 按 task_id 关联一致：三处指向同一个任务、同一个对象
  assert.deepEqual([...new Set(hs.map((h) => h.task_id))], [TASK], 'handoff_record 的 task_id 应唯一且等于本任务');
  assert.deepEqual([...new Set(hs.map((h) => h.object_ref))], [REF], 'handoff_record 的 object_ref 应唯一且等于本对象');
  assert.deepEqual([...new Set(aps.map((a) => a.target_id))], [TASK], 'approval 的 target_id 应唯一且等于本任务');
  assert.deepEqual([...new Set(aps.map((a) => a.signer_org_id))], ['u1']);
  assert.deepEqual(hs.map((h) => h.seq), [1, 2, 3, 4], 'handoff seq 应连续 1..4');
  // 版本链首尾相接：每条的 version_after = 下一条的 version_before，最后一条接 object_state
  assert.deepEqual(hs.map((h) => [h.version_before, h.version_after]), [[0, 1], [1, 2], [2, 3], [3, 4]]);
  assert.equal(hs.at(-1).version_after + 1, s.version);
  // 两条 approval 各自钉在某一跳之后的版本上：2（步 2 后）与 4（步 4 后）
  assert.deepEqual(aps.map((a) => a.version_before), [2, 4]);
  assert.deepEqual(aps.map((a) => a.outcome), ['reject', 'accept']);

  // seal_link：M1.5 起不再是豁免项（见下方 ⑤ 的断言）
  const seal = q('SELECT COUNT(*) AS n FROM seal_link').n;
  console.log(`handoff_record=${hs.length} · approval=${aps.length} · object_state.version=${s.version} · seal_link=${seal}`);
}

// ── L2 四条逐条读数 ─────────────────────────────────────────────
console.log('\n── L2 五条 ──');
const hs = all('SELECT * FROM handoff_record ORDER BY seq');
const aps = all('SELECT * FROM approval ORDER BY seq');
const s = state();
const crit = [
  ['① 走完一跳 handoff',
    snap1.state === 'assigned' && snap1.version === 1 && snap1.holder_ref === 'b.triage' && snap1.handoff === 1,
    `步 1 后 object_state=assigned/v1/holder=b.triage · handoff_record 1 条`],
  ['② 人签一次有痕',
    aps.some((a) => a.outcome === 'accept' && a.signer_org_id !== '' && a.decided_at !== null),
    `approval 有 outcome=accept 且 signer_org_id=${aps.at(-1).signer_org_id}`],
  ['③ 退一次上一环收到',
    hs[2].to_ref === hs[1].from_ref && aps[0].outcome === 'reject',
    `步 3 to_ref=${hs[2].to_ref} = 步 2 from_ref=${hs[1].from_ref} · approval#1=${aps[0].outcome}`],
  ['④ 三账对得上',
    hs.length === 4 && aps.length === 2 && s.version === 5,
    `handoff 4 · approval 2 · version 5`],
];
let red = 0;
for (const [name, ok, reading] of crit) {
  if (!ok) red++;
  console.log(`${ok ? '通过' : 'FAIL'} · ${name} · ${reading}`);
}
{
  // ⑤ seal 落链（M1.5 关豁免）：接了 seal 就要求 ok + 区间来自 seal 账本；没接就要求显式 unverifiable
  const link = q('SELECT * FROM seal_link');
  const sealInfo = r5.seal ?? {};
  let ok;
  let reading;
  if (sealReady) {
    const trailLast = JSON.parse(
      execFileSync(process.execPath, [SEAL_BIN, 'trail', '--json'], { cwd: sealHome, encoding: 'utf8' })
        .trim()
        .split('\n')
        .at(-1)
    );
    ok = !!link && link.verified_chain === 'ok' && link.seq_from === trailLast.seq && link.seq_to === trailLast.seq;
    reading = `seal_link=1 行 · chain=${link?.verified_chain} · seq ${link?.seq_from}-${link?.seq_to}（seal 账本末条 seq=${trailLast.seq}）`;
  } else {
    ok = !link && sealInfo.verified_chain === 'unverifiable';
    reading = `seal 未接 · seal_link=${link ? 1 : 0} 行 · 回执 chain=${sealInfo.verified_chain}（显式降级，未落假 ok）`;
  }
  if (!ok) red++;
  console.log(`${ok ? '通过' : 'FAIL'} · ⑤ seal_link · ${reading}`);
}

db.close();
fs.rmSync(tmp, { recursive: true, force: true });

// 本夹具的签字落链走 `record --event`：签字事件作为一条显式记录进 seal 链，不审 git diff，
// 故工作树干净与否都恰产一条新记录，⑤ 据此能验到 chain=ok。无会话锚不落链那一形态在 apps/bridge/test/m15.mjs 判据 1 末条。
console.log(`\n${red === 0 ? '五判据全过（致命 0）' : 'FAIL ' + red + ' 条'}`);
process.exit(red === 0 ? 0 : 1);
