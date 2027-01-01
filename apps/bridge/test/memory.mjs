// apps/bridge/test/memory.mjs · M3 记忆闭环七条判据的读数落点
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/bridge/test/memory.mjs
// 判据 1 只测「夹具重放」段；真实 10 单段 not-measured（所有者裁 D1）。
// 判据 5 的阈值 in production 是 null → fail-closed；本件用显式夹具阈值演示「能拦/能放」两面。
// 退出码：0 全过 · 1 有红

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { openDb } from '../src/lib.mjs';
import { CANDIDATE_THRESHOLD, SKILL_MAX_LINES, adopt, deriveFacts, precheck, recordReason, runGates, defaultSkillPath } from '../src/memory.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const REPO_SKILL = path.join(REPO, 'skill', 'bot.sofagent', 'SKILL.md');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-mem-'));
const dbFile = path.join(tmp, 'mem.db');
const skill = path.join(tmp, 'SKILL.md');
fs.writeFileSync(skill, '# t\n');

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

// 落点锁（只读，不跑写路径）：adopt / precheck 的缺省判据件不得落在源码树里。
// 此前缺省是 `skill/bot.sofagent/SKILL.md`（按 __dirname 定位的 git 跟踪件）——
// 生产上一次采纳就写脏安装目录，m35 测试还得「开工备份、收工还原」替它擦。
// Default-path lock, read-only: the default judgement file must never sit in the source tree.
// It used to be the git-tracked skill file, so one adopt in production dirtied the install.
{
  const repoSkillBefore = fs.readFileSync(REPO_SKILL, 'utf8');
  const savedEnv = process.env.SOFAGENT_SKILLS_PATH;
  delete process.env.SOFAGENT_SKILLS_PATH;
  const def = defaultSkillPath();
  process.env.SOFAGENT_SKILLS_PATH = skill;
  const viaEnv = defaultSkillPath();
  if (savedEnv === undefined) delete process.env.SOFAGENT_SKILLS_PATH;
  else process.env.SOFAGENT_SKILLS_PATH = savedEnv;

  await check('缺省判据件落点是 gitignore 的运行时目录，不是 git 跟踪的源码树件', () => {
    // 口径是「git 跟不跟踪」，不是「在不在仓目录下」：.sofagent/ 与 console.db 同目录、同 ignore。
    assert.equal(def, path.resolve('.sofagent', 'SKILL.md'), `缺省落点：${def}`);
    assert.notEqual(def, REPO_SKILL, '缺省落点仍是仓内分发模板');
  });
  await check('SOFAGENT_SKILLS_PATH 可显式指定落点（与 console.db 同口径：缺省 cwd 相对）', () => {
    assert.equal(viaEnv, skill);
  });
  await check('仓内 SKILL.md 未被本测试触碰（逐字未变）', () => {
    assert.equal(fs.readFileSync(REPO_SKILL, 'utf8'), repoSkillBefore);
  });
}

migrate(dbFile);
let db = openDb(dbFile);
const T = '2026-12-04T00:00:00Z';
const DOM = 'dom.tech';
// R21：recordReason 入口闭集闸夹具——与 rejectApproval/handoff 同口径的本体小样
const ONTO = { reject_reasons: [{ code: 'MISSING_DOC' }] };
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','技术开发','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','技术开发部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','核签人','o1','manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u2','${DOM}','user','旁观者','o1','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO role_grant VALUES ('u2','${DOM}','viewer','${T}','admin',NULL);
`);
// 4 张带 reason_code 的退回单（判据 1 的夹具：同一 reason_code 攒 3 次成候选，第 4 单不重复生成）
const AP = [];
for (let i = 1; i <= 4; i++) {
  const id = `ap_m${i}`;
  db.prepare(
    `INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id,
       requested_at, request_reason, outcome, reason_code, decided_at, evidence_digest, version_before)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, i, DOM, 'sign', 'task', `t-m${i}`, 'u1', new Date().toISOString(), 'x', 'reject', 'MISSING_DOC', new Date().toISOString(), 'sha:e', 1);
  AP.push(id);
}

console.log('\n记忆闭环：事实 / 候选 / 三闸 / 采纳');

try {
  // 段一：事实派生只读
  await check('事实派生只读（readonly=true · 表数不受影响）', () => {
    const f = deriveFacts(db, { domain_id: DOM });
    assert.equal(f.readonly, true);
    assert.equal(f.approvals, 4);
    assert.equal(f.rejects, 4);
  });

  // 判据 1（夹具段）+ 判据 7：攒 3 次成候选、提出即清零、第 4 单不重复生成
  const r1 = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[0], ontology: ONTO });
  const r2 = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[1], ontology: ONTO });
  const r3 = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[2], ontology: ONTO });
  const r4 = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[3], ontology: ONTO });
  await check(`判据 1（夹具段）：第 ${CANDIDATE_THRESHOLD} 次成候选 · 提出即清零 · 第 4 单不重复生成`, () => {
    assert.equal(r2.candidate, null);
    assert.ok(r3.candidate, '第 3 次应成候选');
    assert.equal(r4.candidate, null, '第 4 单不得再生成候选');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_candidate WHERE status = 'pending'").get().n, 1);
    assert.equal(db.prepare("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'").get(DOM).hits, 1);
  });

  const cand = db.prepare("SELECT * FROM memory_candidate WHERE status = 'pending'").get();

  // 判据 2：采纳前后 precheck 的可观测差异
  const before = precheck(db, { domain_id: DOM, reason_code: 'MISSING_DOC', skills_path: skill });
  const adopted = adopt(db, {
    org_id: 'u1',
    candidate_id: cand.candidate_id,
    skills_path: skill,
    field: '发票扫描件',
    conflictRateThreshold: 0.5,
  });
  const after = precheck(db, { domain_id: DOM, reason_code: 'MISSING_DOC', skills_path: skill });
  await check('判据 2：采纳后 precheck 多要该字段（采纳前 [] → 采纳后 [发票扫描件]）', () => {
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    assert.deepEqual(before.required, []);
    assert.deepEqual(after.required, ['发票扫描件']);
  });

  // 判据 4：无出处不许生效
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_noev', ?, 'WRONG_OWNER', '{}', 3, 'pending', 'pending', ?)"
  ).run(DOM, T);
  const rNoEv = adopt(db, { org_id: 'u1', candidate_id: 'mc_noev', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('判据 4：无出处（缺 approval_id + reason_code）→ 不许生效', () => {
    assert.equal(rNoEv.ok, false);
    assert.equal(rNoEv.code, 'INVALID_ARG');
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_noev'").get().status, 'pending');
  });

  // 判据 3：非核签人不能采纳
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_role', ?, 'AMOUNT_MISMATCH', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[1], reason_code: 'AMOUNT_MISMATCH' }), T);
  const rRole = adopt(db, { org_id: 'u2', candidate_id: 'mc_role', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('判据 3：viewer 采纳 → PERMISSION_DENIED（403）', () => {
    assert.equal(rRole.ok, false);
    assert.equal(rRole.code, 'PERMISSION_DENIED');
  });

  // R1-04 回归（adopt 403 顺序）：零域用户（有 identity、无任何 role_grant）打「存在的候选」与「不存在的候选」
  //   → 均 403 PERMISSION_DENIED，逐字同体（先核核签域、连候选表都不碰；不按 403/409/404 泄候选存在与状态）。
  db.exec(`
    INSERT INTO org_node VALUES ('u0','${DOM}','user','零域用户','o1','manual','${T}',NULL);
  `);
  const rZeroExists = adopt(db, { org_id: 'u0', candidate_id: 'mc_role', skills_path: skill, conflictRateThreshold: 0.5 });
  const rZeroNope = adopt(db, { org_id: 'u0', candidate_id: 'mc_absent_zero', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('R1-04 回归：零域用户打存在 / 不存在候选 → 均 403 PERMISSION_DENIED 同码同体 · 候选仍 pending', () => {
    assert.equal(rZeroExists.ok, false);
    assert.equal(rZeroExists.code, 'PERMISSION_DENIED');
    assert.equal(rZeroNope.ok, false);
    assert.equal(rZeroNope.code, 'PERMISSION_DENIED');
    assert.deepEqual(rZeroExists, rZeroNope, '存在 / 不存在候选的拒绝回执须逐字相同');
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_role'").get().status, 'pending');
  });

  // R1-10 回归（跨域候选存在性枚举）：跨域 signer 打他域「存在」候选与「不存在」候选走同一出口
  //   （404 ANCHOR_NOT_FOUND，同码同句式仅回显入参 id）——查询按核签域收窄，域外候选视同不存在。
  db.exec(`
    INSERT INTO domain VALUES ('dom.other','他域','o2','${T}');
    INSERT INTO org_node VALUES ('o2','dom.other','dept','他域部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u9','dom.other','user','外域核签人','o2','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u9','dom.other','signer','${T}','admin',NULL);
  `);
  const rCrossExists = adopt(db, { org_id: 'u9', candidate_id: 'mc_role', skills_path: skill, conflictRateThreshold: 0.5 });
  const rCrossNope = adopt(db, { org_id: 'u9', candidate_id: 'mc_absent_cross', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('R1-10 回归：跨域 signer 打他域存在 / 不存在候选 → 均 404 ANCHOR_NOT_FOUND 同码 · 不再 403/404 枚举', () => {
    assert.equal(rCrossExists.ok, false);
    assert.equal(rCrossExists.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rCrossNope.ok, false);
    assert.equal(rCrossNope.code, 'ANCHOR_NOT_FOUND');
    assert.equal(rCrossExists.message, '候选不存在');
    assert.equal(rCrossNope.message, '候选不存在');
    for (const leak of ['mc_role', 'mc_absent_cross']) {
      assert.ok(!rCrossExists.message.includes(leak) && !rCrossNope.message.includes(leak), `回执不得回显 candidate_id「${leak}」`);
    }
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_role'").get().status, 'pending', '跨域不得动他域候选');
  });

  // 判据 5：阈值 not-measured（null）→ fail-closed；给了夹具阈值才按冲突率判
  const mc = db.prepare("SELECT * FROM memory_candidate WHERE candidate_id = 'mc_role'").get();
  const gNull = runGates(db, mc, { conflictRateThreshold: null });
  db.prepare("UPDATE memory_candidate SET replay_total = 10, replay_conflict = 8 WHERE candidate_id = 'mc_role'").run();
  const mc2 = db.prepare("SELECT * FROM memory_candidate WHERE candidate_id = 'mc_role'").get();
  const gHigh = runGates(db, mc2, { conflictRateThreshold: 0.5 });
  const rBlocked = adopt(db, { org_id: 'u1', candidate_id: 'mc_role', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('判据 5：阈值 null → blocked（fail-closed）· 冲突率 0.8 > 0.5 → 驳回候选池', () => {
    assert.equal(gNull.verdict, 'blocked');
    assert.equal(gNull.replay.threshold, null);
    assert.equal(gHigh.verdict, 'blocked');
    assert.equal(rBlocked.ok, false);
    assert.equal(rBlocked.code, 'GATE_UNAVAILABLE');
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_role'").get().status, 'rejected');
  });

  // R15：候选已终结（非 pending）再采纳 → 固定文案，status 枚举 / candidate_id 不进回执
  const rResolved = adopt(db, { org_id: 'u1', candidate_id: 'mc_role', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('R15：已决候选再采纳 → STATE_CONFLICT「候选已终结」· 回执不含 candidate_id / status', () => {
    assert.equal(rResolved.ok, false);
    assert.equal(rResolved.code, 'STATE_CONFLICT');
    assert.equal(rResolved.message, '候选已终结');
    for (const leak of ['mc_role', 'rejected']) {
      assert.ok(!String(rResolved.message).includes(leak), `回执不得回显「${leak}」: ${rResolved.message}`);
    }
  });

  // 判据 6：容量 ≤50，超限淘汰到候选池（不静默删）
  fs.writeFileSync(
    skill,
    ['# t', '', '## 采纳记录', ''].concat(
      Array.from({ length: SKILL_MAX_LINES }, (_, i) => `- [OLD_${i}] 须补 旧${i} · approval_id=ap_old${i} · 2026-01-01`)
    ).join('\n') + '\n'
  );
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_cap', ?, 'MISSING_DOC', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'MISSING_DOC' }), T);
  const rCap = adopt(db, { org_id: 'u1', candidate_id: 'mc_cap', skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
  const linesNow = precheck(db, { domain_id: DOM, skills_path: skill }).judgement_lines;
  await check(`判据 6：容量 ≤${SKILL_MAX_LINES} 行 · 超限淘汰最旧一条并退回候选池（不静默删）`, () => {
    assert.equal(rCap.ok, true, JSON.stringify(rCap));
    assert.ok(rCap.evicted, '应有淘汰');
    assert.equal(linesNow, SKILL_MAX_LINES);
    const back = db.prepare('SELECT candidate_id FROM memory_candidate WHERE candidate_id = ?').get(rCap.evicted.candidate_id);
    assert.ok(back, `被淘汰的那条必须回到候选池（实得 ${JSON.stringify(rCap.evicted)} · 池内 ${db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n} 行）`);
  });

  // 判据 7：重启后计数不丢、候选不重复生成
  const hitsBefore = db.prepare("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'").get(DOM).hits;
  const candsBefore = db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n;
  db.close();
  db = openDb(dbFile);
  const f2 = deriveFacts(db, { domain_id: DOM });
  const rDup = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[0], ontology: ONTO });
  await check('判据 7：重启后计数一致 · 同 reason_code 候选不重复生成', () => {
    const hitsAfter = db.prepare("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'").get(DOM).hits;
    assert.equal(hitsAfter, hitsBefore + 1, '重启后应在原计数上加 1（不归零）');
    assert.equal(rDup.candidate, null, '已有 pending 时不得再生成');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n, candsBefore);
    assert.equal(f2.readonly, true);
  });
  // R1-A2：淘汰回池时同域同 reason_code 已有 pending → 不 INSERT，但回执说清
  fs.writeFileSync(
    skill,
    ['# t', '', '## 采纳记录', ''].concat(
      Array.from({ length: SKILL_MAX_LINES }, (_, i) => `- [DUP_7] 须补 旧${i} · approval_id=ap_old${i} · 2026-01-01`)
    ).join('\n') + '\n'
  );
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_dup_pending', ?, 'DUP_7', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'DUP_7' }), T);
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_evictby', ?, 'MISSING_DOC', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'MISSING_DOC' }), T);
  let rEvict = null;
  let threw = false;
  try {
    rEvict = adopt(db, { org_id: 'u1', candidate_id: 'mc_evictby', skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
  } catch {
    threw = true;
  }
  await check('R1-A2：50 行同 reason_code + 已有 pending → adopt 不抛 · evicted.skipped_reason=pending-exists', () => {
    assert.equal(threw, false, '不得抛（部分唯一索引不能把进程带走）');
    assert.equal(rEvict.ok, true, JSON.stringify(rEvict));
    assert.equal(rEvict.evicted.skipped_reason, 'pending-exists');
    assert.equal(rEvict.evicted.candidate_id, null);
    assert.equal(precheck(db, { domain_id: DOM, skills_path: skill }).judgement_lines, SKILL_MAX_LINES);
  });

  // R1-B2：退役核签人不能采纳（role_grant 还在也不算数）
  db.exec(`INSERT INTO org_node VALUES ('u3','${DOM}','user','退役者','o1','manual','${T}','${T}')`);
  db.exec(`INSERT INTO role_grant VALUES ('u3','${DOM}','signer','${T}','admin',NULL)`);
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_retired', ?, 'RETIRED_CASE', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'RETIRED_CASE' }), T);
  const rRetired = adopt(db, { org_id: 'u3', candidate_id: 'mc_retired', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('R1-B2：退役核签人 → PERMISSION_DENIED「核签人已退役」· 候选仍 pending', () => {
    assert.equal(rRetired.ok, false);
    assert.equal(rRetired.code, 'PERMISSION_DENIED');
    assert.match(String(rRetired.message), /核签人已退役/);
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_retired'").get().status, 'pending');
  });

  // P0-4：撤权核签人不能采纳——撤权只写 role_grant.revoked_at 不删行，不过滤该列就等于撤权无效。
  //   修前：u4 被 revoke 后 POST /v1/adopt 仍 200 ok:true，候选 adopted、判据文件多写一行。
  db.exec(`INSERT INTO org_node VALUES ('u4','${DOM}','user','被撤权者','o1','manual','${T}',NULL)`);
  db.exec(`INSERT INTO role_grant VALUES ('u4','${DOM}','signer','${T}','admin',NULL)`);
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_revoked', ?, 'REVOKED_CASE', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'REVOKED_CASE' }), T);
  // 对照：撤权前同一人能采纳（证明拦住的是 revoked_at，不是别的闸）
  const mcCtl = 'mc_revoked_ctl';
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES (?, ?, 'REVOKED_CTL', ?, 3, 'pending', 'pending', ?)"
  ).run(mcCtl, DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'REVOKED_CTL' }), T);
  const rCtl = adopt(db, { org_id: 'u4', candidate_id: mcCtl, skills_path: skill, conflictRateThreshold: 0.5 });
  const skillBefore = fs.readFileSync(skill, 'utf8'); // 对照组写完之后再拍基线：下面只比撤权后那一笔
  db.exec(`UPDATE role_grant SET revoked_at = '${T}' WHERE org_id = 'u4'`);
  const rRevoked = adopt(db, { org_id: 'u4', candidate_id: 'mc_revoked', skills_path: skill, conflictRateThreshold: 0.5 });
  await check('P0-4：撤权核签人 → PERMISSION_DENIED · 候选仍 pending · 判据文件不变（撤权前同人可采纳）', () => {
    assert.equal(rCtl.ok, true, `前置：撤权前须能采纳 ${JSON.stringify(rCtl)}`);
    assert.equal(rRevoked.ok, false);
    assert.equal(rRevoked.code, 'PERMISSION_DENIED');
    const mc = db.prepare("SELECT status, decided_by FROM memory_candidate WHERE candidate_id = 'mc_revoked'").get();
    assert.equal(mc.status, 'pending');
    assert.equal(mc.decided_by, null);
    assert.equal(fs.readFileSync(skill, 'utf8'), skillBefore, '撤权后判据文件不得多写一行');
  });

  // R1-C2：阈值非法一律 fail-closed；recordReason 的 threshold 非正整数即拒
  const mcT = db.prepare("SELECT * FROM memory_candidate WHERE candidate_id = 'mc_retired'").get();
  const badThresholds = [NaN, '0.5', -1, 1.5];
  const gateOut = badThresholds.map((t) => runGates(db, mcT, { conflictRateThreshold: t }));
  const rBadRecord = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: AP[0], ontology: ONTO, threshold: 0 });
  await check('R1-C2：NaN / "0.5" / -1 / 1.5 阈值 → blocked 且 reason 含「阈值不合法」· threshold=0 → INVALID_ARG', () => {
    for (const g of gateOut) {
      assert.equal(g.replay.verdict, 'blocked');
      assert.equal(g.replay.threshold, null);
      assert.match(String(g.replay.reason), /阈值不合法/);
      for (const leak of ['NaN', '0.5', '-1', '1.5']) {
        assert.ok(!String(g.replay.reason).includes(leak), `reason 不得回显阈值实得值「${leak}」: ${g.replay.reason}`);
      }
    }
    assert.equal(rBadRecord.ok, false);
    assert.equal(rBadRecord.code, 'INVALID_ARG');
    assert.ok(!rBadRecord.message.includes('0'), '回执不得回显阈值数字: ' + rBadRecord.message);
  });

  // R1-D2：出处不在库 → 拒，且计数不涨
  const hitsBeforeFake = db.prepare("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'").get(DOM)?.hits ?? 0;
  const rFakeAp = recordReason(db, { domain_id: DOM, reason_code: 'MISSING_DOC', approval_id: 'ap_does_not_exist', ontology: ONTO });
  await check('R1-D2：假 approval_id → ANCHOR_NOT_FOUND「出处不在库」· reason_count 不涨', () => {
    assert.equal(rFakeAp.ok, false);
    assert.equal(rFakeAp.code, 'ANCHOR_NOT_FOUND');
    assert.match(String(rFakeAp.message), /出处不在库/);
    assert.ok(!String(rFakeAp.message).includes('ap_does_not_exist'), '回执不得回显 approval_id: ' + rFakeAp.message);
    const after = db.prepare("SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = 'MISSING_DOC'").get(DOM)?.hits ?? 0;
    assert.equal(after, hitsBeforeFake);
  });

  // R21-B7：recordReason 入口闭集闸——未过闭集的 reason_code 进程内直调也拒，且不写台账
  const rUnknown = recordReason(db, { domain_id: DOM, reason_code: 'NOT_IN_CLOSET', approval_id: AP[0], ontology: ONTO });
  const rBadForm = recordReason(db, { domain_id: DOM, reason_code: 'bad-code', approval_id: AP[0], ontology: ONTO });
  await check('R21-B7：闭集闸——不在闭集/形态不符 → INVALID_ARG 固定文案 · 台账不写', () => {
    assert.equal(rUnknown.ok, false);
    assert.equal(rUnknown.code, 'INVALID_ARG');
    assert.equal(rUnknown.message, 'reason_code 不在本体拒因闭集内');
    assert.ok(!rUnknown.message.includes('NOT_IN_CLOSET'), '回执不回显原值: ' + rUnknown.message);
    assert.equal(rBadForm.ok, false);
    assert.equal(rBadForm.code, 'INVALID_ARG');
    assert.match(rBadForm.message, /reason_code 形态不符/);
    const leaked = db.prepare("SELECT COUNT(*) AS n FROM reason_count WHERE reason_code IN ('NOT_IN_CLOSET','bad-code')").get().n;
    assert.equal(leaked, 0, '未过闭集的串不得进 reason_count');
  });

  // R14：判据行格式不符 → 固定文案，行内容（approval_id / field 自由文本）不进回执
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_linefmt', ?, 'BAD_CODE', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'bad-code' }), T);
  const rLineFmt = adopt(db, { org_id: 'u1', candidate_id: 'mc_linefmt', skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
  await check('R14：判据行格式不符 → INVALID_ARG「判据行格式不符」· 回执不含 approval_id / field / reason_code', () => {
    assert.equal(rLineFmt.ok, false);
    assert.equal(rLineFmt.code, 'INVALID_ARG');
    assert.equal(rLineFmt.message, '判据行格式不符');
    for (const leak of [AP[0], 'bad-code', '发票扫描件']) {
      assert.ok(!String(rLineFmt.message).includes(leak), `回执不得回显行内细节「${leak}」: ${rLineFmt.message}`);
    }
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_linefmt'").get().status, 'pending', '格式不符回滚，候选仍 pending');
  });

  // ── R1 二轮：N-2 多条淘汰回执可见（evictions 数组）──────────────────
  const writeN = (n) => {
    fs.writeFileSync(
      skill,
      ['# t', '', '## 采纳记录', ''].concat(
        Array.from({ length: n }, (_, i) => `- [R${String(i).padStart(3, '0')}] 须补 旧${i} · approval_id=ap_r${i} · 2026-01-01`)
      ).join('\n') + '\n'
    );
  };
  writeN(60);
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_r000_pending', ?, 'R000', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'R000' }), T);
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_n2', ?, 'MISSING_DOC', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'MISSING_DOC' }), T);
  const rN2 = adopt(db, { org_id: 'u1', candidate_id: 'mc_n2', skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
  await check('N-2：60 行预置 → 一次采纳淘汰 11 条 · evictions[0] 记 pending-exists · 其余 10 条有 candidate_id', () => {
    assert.equal(rN2.ok, true, JSON.stringify(rN2));
    assert.equal(rN2.evictions.length, 11);
    assert.equal(rN2.evictions[0].skipped_reason, 'pending-exists');
    assert.equal(rN2.evictions[0].reason_code, 'R000');
    for (const e of rN2.evictions.slice(1)) assert.ok(e.candidate_id, `第 2..11 条必须真进池：${JSON.stringify(e)}`);
    assert.deepEqual(Object.keys(rN2.evicted).sort(), Object.keys(rN2.evictions.at(-1)).sort(), 'evicted 兼容字段应等于最后一条');
  });

  // ── R1 二轮：N-1 写失败要能把本轮 INSERT 一起回滚 ─────────────────────
  writeN(60);
  const evictBefore = db.prepare("SELECT COUNT(*) AS n FROM memory_candidate WHERE candidate_id LIKE 'mc_evict_%'").get().n;
  db.prepare(
    "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES ('mc_ro', ?, 'MISSING_DOC', ?, 3, 'pending', 'pending', ?)"
  ).run(DOM, JSON.stringify({ approval_id: AP[0], reason_code: 'MISSING_DOC' }), T);
  const dir = path.dirname(skill);
  fs.chmodSync(dir, 0o555);
  let roThrew = false;
  let roRes = null;
  try {
    roRes = adopt(db, { org_id: 'u1', candidate_id: 'mc_ro', skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
  } catch {
    roThrew = true;
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  await check('N-1：判据文件写不进去 → 抛/拒 · 本轮 mc_evict_* 不在 · 候选仍 pending · 无 .tmp-* 残留', () => {
    assert.ok(roThrew || roRes?.ok === false, `应抛或回 ok:false：${JSON.stringify(roRes)}`);
    const evictAfter = db.prepare("SELECT COUNT(*) AS n FROM memory_candidate WHERE candidate_id LIKE 'mc_evict_%'").get().n;
    assert.equal(evictAfter, evictBefore, '淘汰 INSERT 必须随写失败一起回滚');
    assert.equal(db.prepare("SELECT status FROM memory_candidate WHERE candidate_id = 'mc_ro'").get().status, 'pending');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), [], '不得留 .tmp-* 垃圾');
  });

  // ── R1 二轮：N-1 并发读：写方按原子替换，读方只许看到完整 50 或 60 行 ──
  writeN(60);
  const childScript = path.join(tmp, 'reader.mjs');
  fs.writeFileSync(
    childScript,
    `import { precheck } from ${JSON.stringify(path.join(HERE, '..', 'src', 'memory.mjs'))};
const file = process.argv[2];
const counts = new Map();
const end = Date.now() + 3000;
let ready = false;
while (Date.now() < end) {
  const n = precheck(null, { domain_id: 'dom.tech', skills_path: file }).judgement_lines;
  counts.set(n, (counts.get(n) ?? 0) + 1);
  // 首读已落才通知父进程开写：否则子进程 node 启动慢于父进程的固定 sleep，头一次 adopt 会把基线 60 盖成 50，读方只见到 50（时序偶红）
  if (!ready) { ready = true; console.log('READY'); }
}
console.log(JSON.stringify({ counts: Object.fromEntries(counts), total: [...counts.values()].reduce((a, b) => a + b, 0) }));
`
  );
  const reader = spawn(process.execPath, [childScript, skill], { stdio: ['ignore', 'pipe', 'inherit'] });
  let outBuf = '';
  // 读者首读信号：收到 READY 行再开写，基线 60 必被读到；不再靠固定 200ms sleep 赌子进程启动
  const readerReady = new Promise((resolve) => {
    const onData = (d) => {
      outBuf += d;
      if (outBuf.includes('READY')) {
        reader.off('stdout', onData);
        resolve();
      }
    };
    reader.stdout.on('data', onData);
  });
  const readerDone = new Promise((r) => reader.on('exit', r));
  await readerReady;
  const sip = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 1; i <= 200; i++) {
    db.prepare(
      "INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at) VALUES (?, ?, ?, ?, 3, 'pending', 'pending', ?)"
    ).run(`mc_cm_${i}`, DOM, `CM_${i}`, JSON.stringify({ approval_id: AP[0], reason_code: `CM_${i}` }), T);
    adopt(db, { org_id: 'u1', candidate_id: `mc_cm_${i}`, skills_path: skill, field: '发票扫描件', conflictRateThreshold: 0.5 });
    Atomics.wait(sip, 0, 0, 10); // 摊到 ~2s，保证与读方重叠
  }
  await readerDone;
  const dist = JSON.parse(outBuf.trim().split('\n').at(-1));
  await check('N-1 并发：200 次采纳期间读方只见 50 或 60 行（无空文件/半截）', () => {
    const keys = Object.keys(dist.counts).map(Number).sort((a, b) => a - b);
    assert.deepEqual(keys, [50, 60], `只许出现 50/60，实得 ${JSON.stringify(dist.counts)}`);
    assert.ok(dist.total > 50, `读次数太少，测试无意义：${dist.total}`);
  });

} finally {
  try {
    db.close();
  } catch {
    /* 已关 */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 判据 1(夹具)/2/3/4/5/6/7 · 阈值 not-measured 口径`);
process.exit(fail === 0 ? 0 : 1);
