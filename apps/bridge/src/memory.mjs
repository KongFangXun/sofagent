// apps/bridge/src/memory.mjs · 记忆闭环四段（口径见 `AGENTS.md` §7 `POST /v1/adopt` 行）：事实 / 候选 / 三闸 / 采纳
// 三条铁律：案例不自动升级为判据 · 每条判据有出处（approval_id + reason_code）· 与本体同构。
// bot 只做 precheck 提示，从不写判据；写判据只有一条路：核签人调 adopt()。
//
// 阈值：判据 5 的「回放冲突率阈值」在真实 10 单数据到位前是 not-measured（所有者裁 D1/D7）。
//   故 runGates/adopt 一律要求调用方显式传 conflictRateThreshold；不传即 fail-closed（候选不生效）。

import fs from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { reasonCodeProblem } from './lib.mjs';

/** 攒到几次提候选（同一 reason_code 攒 3 次，提出即清零；表定义见 `apps/db/migrations/0003_memory.sql`） */
export const CANDIDATE_THRESHOLD = 3;
/** 判据文件容量（判据 6） */
export const SKILL_MAX_LINES = 50;

/**
 * 缺省判据件落点：`SOFAGENT_SKILLS_PATH` > `./.sofagent/SKILL.md`（cwd 相对，与 `console.db` 同口径）。
 * 不再是源码树里的 `skill/bot.sofagent/SKILL.md`：那是随仓分发的模板，不是运行时状态——
 * 此前按 `__dirname` 定位，生产上一次采纳就写脏安装目录（git 跟踪件被改，`up` 即脏）。
 * 读时解析（不是模块加载时定死），调用方换环境变量即时生效。
 * Default judgement file: SOFAGENT_SKILLS_PATH, else ./.sofagent/SKILL.md (cwd-relative like the db).
 * The in-repo skill file is a distributed template, never runtime state. Resolved on each call.
 */
export function defaultSkillPath() {
  const fromEnv = (process.env.SOFAGENT_SKILLS_PATH || '').trim();
  return fromEnv || path.resolve('.sofagent', 'SKILL.md');
}

/** 必红样本用的行格式：`- [CODE] 须补 <要求> · approval_id=<id> · <YYYY-MM-DD>` */
const LINE_RE = /^- \[([A-Z0-9_]+)\] 须补 (.+?) · approval_id=(\S+) · (\d{4}-\d{2}-\d{2})$/;

/**
 * 行 sha12（冻结 spec，与 s1a `memory-rank.lineSha12` 逐字对齐）：
 * trim → 去掉末尾 ` · YYYY-MM-DD` 整段 → sha256 → 前 12 位 hex。
 * 算法只写这一处（两路 RRF 融合的 lines_by_id 覆盖口径）；跨仓对拍见 apps/console/test/memory-rrf.mjs 的 G1-e 用例。
 */
export function lineSha12(line) {
  const noDate = String(line).trim().replace(/ · \d{4}-\d{2}-\d{2}$/, '');
  return createHash('sha256').update(noDate, 'utf8').digest('hex').slice(0, 12);
}

const nowIso = (now) => new Date(now).toISOString();
const day = (iso) => String(iso ?? '').slice(0, 10);

/** 判据文件的采纳记录行（只读；不解析别的段落） */
function readSkillLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => LINE_RE.test(l));
}

/** 判据文件整体重写：保留抬头，只替换采纳记录段 */
function writeSkillLines(file, lines) {
  const header = [
    '# bot.sofagent · 采纳写判据（M3 记忆闭环）',
    '',
    '本文件是采纳后的判据容器：只有核签人采纳才往这里加一行，机器只读它做 `precheck` 提示，从不写它；容量 ≤50 行，写满时淘汰最旧一条并把它退回候选池（不静默删）。',
    '',
    '## 1. 采纳记录',
    '',
    '<!-- 每行格式：- [REASON_CODE] 须补 <字段/要求> · approval_id=<id> · <YYYY-MM-DD> -->',
  ];
  // 原子替换：先写同目录临时文件（跨文件系统 rename 不原子，所以必须同目录），
  // 写完 fsync 再 rename —— 跨进程的读方（bot 的 precheck）永远看到「旧全文」或「新全文」，
  // 不会读到空文件或半截文件（实测过 0 行 1829 次 / 52 行 8 次）。
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, [...header, ...lines, ''].join('\n'));
      fs.fsyncSync(fd); // 掉电不丢判据：rename 之前必须落盘
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true }); // 失败不留 .tmp-* 垃圾
    } catch {
      /* 清不掉也不掩盖原始错误 */
    }
    throw e;
  }
}

/**
 * 段一 · 事实派生：全部从现有表实算，**不落盘**（判据 1 的重放就以这份事实为基线）。
 */
export function deriveFacts(db, { domain_id: domainId = null } = {}) {
  const where = domainId ? 'WHERE domain_id = ?' : '';
  const args = domainId ? [domainId] : [];
  const one = (sql) => db.prepare(sql).get(...args)?.n ?? 0;
  const reasonTop = db
    .prepare(
      `SELECT reason_code, hits FROM reason_count ${where} ORDER BY hits DESC, reason_code ASC LIMIT 5`
    )
    .all(...args);
  const pending = db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM memory_candidate ${where} GROUP BY status ORDER BY status`
    )
    .all(...args);
  return {
    // 只读：不改任何表、不写任何文件
    readonly: true,
    objects: one(`SELECT COUNT(*) AS n FROM object_state ${where}`),
    handoffs: one(`SELECT COUNT(*) AS n FROM handoff_record ${where}`),
    approvals: one(`SELECT COUNT(*) AS n FROM approval ${where}`),
    rejects: one(`SELECT COUNT(*) AS n FROM approval ${where ? `${where} AND` : 'WHERE'} outcome = 'reject'`),
    reason_top: reasonTop.map((r) => ({ ...r })),
    candidates: Object.fromEntries(pending.map((r) => [r.status, r.n])),
  };
}

/**
 * 段二 · 候选生成：同一 reason_code 记一次；攒满 3 次 → 生成一张 pending 候选并把计数清零。
 * 「提出即清零」是台账口径：候选提出后重新攒，不把同一批证据反复提成新候选。
 * R21：reason_code 入口重跑本体闭集闸（不依赖上游先验）——进程内直调也不得把未过闭集的串写进台账。
 */
export function recordReason(db, { domain_id: domainId, reason_code: reasonCode, approval_id: approvalId, ontology, now = Date.now(), threshold = CANDIDATE_THRESHOLD } = {}) {
  if (!domainId || !reasonCode || !approvalId) {
    return { ok: false, code: 'INVALID_ARG', message: 'recordReason 缺 domain_id / reason_code / approval_id（出处必填）' };
  }
  // R21：闭集闸与 rejectApproval/handoff 同口径；本体未装或 reason_code 不在闭集 → INVALID_ARG 固定文案
  const badReason = reasonCodeProblem(ontology, reasonCode);
  if (badReason) {
    return { ok: false, code: 'INVALID_ARG', message: badReason };
  }
  if (!Number.isInteger(threshold) || threshold < 1) {
    // R15：阈值实得值不进回执；细节进日志，INVALID_ARG code 保留
    console.error(`threshold 须为正整数: ${threshold}`);
    return { ok: false, code: 'INVALID_ARG', message: 'threshold 须为正整数' };
  }
  // 出处必须在库：不存在的 approval_id 等于凭空的「证据」，先拒再记账（否则计数被污染）
  if (!db.prepare('SELECT 1 AS x FROM approval WHERE approval_id = ?').get(approvalId)) {
    // R14：内部 approval_id 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`出处不在库: ${approvalId}`);
    return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '出处不在库' };
  }
  const at = nowIso(now);
  db.prepare(
    `INSERT INTO reason_count (domain_id, reason_code, hits, last_seen_at)
     VALUES (?,?,1,?)
     ON CONFLICT(domain_id, reason_code) DO UPDATE SET hits = hits + 1, last_seen_at = excluded.last_seen_at`
  ).run(domainId, reasonCode, at);
  const hits = db.prepare('SELECT hits FROM reason_count WHERE domain_id = ? AND reason_code = ?').get(domainId, reasonCode).hits;

  if (hits < threshold) return { ok: true, hits, candidate: null };

  const evidence = JSON.stringify({ approval_id: approvalId, reason_code: reasonCode });
  // id 一律 CSPRNG：内部 id 可预测等于把主键交给攻击者（禁入清单同款要求）
  const candidateId = `mc_${String(db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n + 1).padStart(6, '0')}_${randomBytes(3).toString('hex')}`;
  const ins = db
    .prepare(
      `INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at)
       VALUES (?,?,?,?,?, 'pending', 'pending', ?)
       ON CONFLICT DO NOTHING`
    )
    .run(candidateId, domainId, reasonCode, evidence, hits, at);
  if (ins.changes === 0) {
    // 同域同 reason_code 已有 pending 候选（部分唯一索引挡住）：不重复生成，计数照涨
    return { ok: true, hits, candidate: null, deduped: true };
  }
  // 提出即清零
  db.prepare('UPDATE reason_count SET hits = 0 WHERE domain_id = ? AND reason_code = ?').run(domainId, reasonCode);
  return { ok: true, hits, candidate: { candidate_id: candidateId, evidence: { approval_id: approvalId, reason_code: reasonCode } } };
}

/**
 * 段三 · 三闸：回放（重放同一批事实）/ 冲突（回放冲突率）/ 陈旧（证据太旧）。
 * conflictRateThreshold 为 null ⇒ 阈值 not-measured ⇒ 回放闸 fail-closed（D7：阈值未定不放行）。
 */
export function runGates(db, candidate, { conflictRateThreshold = null, staleDays = 90, now = Date.now() } = {}) {
  const ev = JSON.parse(candidate.evidence_json ?? '{}');
  const ap = ev.approval_id ? db.prepare('SELECT * FROM approval WHERE approval_id = ?').get(ev.approval_id) : null;

  const replayTotal = Number(candidate.replay_total ?? 0);
  const replayConflict = Number(candidate.replay_conflict ?? 0);
  const rate = replayTotal > 0 ? replayConflict / replayTotal : 0;

  // 阈值只有两种可接受形态：null（not-measured）或 [0,1] 的有限数。
  // NaN / '0.5' / -1 / 1.5 一律视为「阈值不合法」→ fail-closed（比大小会把 '0.5' 比成 false 放行）。
  const given = conflictRateThreshold;
  const validThreshold =
    typeof given === 'number' && Number.isFinite(given) && given >= 0 && given <= 1 ? given : undefined;
  // R15：阈值实得值不进回执；细节进日志，blocked 判定保留
  if (validThreshold === undefined && given !== null && given !== undefined) {
    console.error(`阈值不合法: ${String(given)}`);
  }
  const replay =
    given === null || given === undefined
      ? { verdict: 'blocked', threshold: null, reason: '阈值 not-measured（真实 10 单到位前 fail-closed）', rate }
      : validThreshold === undefined
        ? { verdict: 'blocked', threshold: null, reason: '阈值不合法（须 0..1 的有限数）⇒ fail-closed', rate }
        : { verdict: rate > validThreshold ? 'blocked' : 'pass', threshold: validThreshold, rate };

  const conflict = replayTotal === 0 ? { verdict: 'not-measured', rate: null } : { verdict: 'pass', rate };

  const stale = ap
    ? Date.parse(ap.requested_at) + staleDays * 86_400_000 < now
      ? { verdict: 'blocked', reason: `证据早于 ${staleDays} 天`, requested_at: ap.requested_at }
      : { verdict: 'pass', requested_at: ap.requested_at }
    : { verdict: 'blocked', reason: '证据不在库（approval 缺失）' };

  const verdict = replay.verdict === 'blocked' || stale.verdict === 'blocked' ? 'blocked' : 'pass';
  return { replay, conflict, stale, verdict };
}

/**
 * 该域**在职且未撤权**角色集合：JOIN org_node 过滤 `retired_at`，再过滤 `revoked_at`
 * （与 identity.mjs rolesOf 对 revoked 的口径同形）。人已退役或授权已撤，role_grant 留着也不能再签——
 * 否则退役 / 撤权只是一句注释。
 */
function rolesOf(db, orgId, domainId) {
  return new Set(
    db
      .prepare(
        `SELECT g.role FROM role_grant g JOIN org_node o ON o.org_id = g.org_id
          WHERE g.org_id = ? AND g.domain_id = ? AND o.retired_at IS NULL AND g.revoked_at IS NULL`
      )
      .all(orgId, domainId)
      .map((r) => r.role)
  );
}

/**
 * 段四 · 采纳：只有核签人（signer/admin）能采纳；无出处不许生效；三闸不过不许生效；
 * 写判据文件 ≤50 行，超限把最旧一条退回候选池（不静默删，判据 6）。
 */
export function adopt(db, { org_id: orgId, candidate_id: candidateId, skills_path: skillsPath = null, field = '补齐材料', conflictRateThreshold = null, now = Date.now() } = {}) {
  skillsPath = skillsPath || defaultSkillPath();

  // 角色先于候选查询（R1-04）：此前先按 candidate_id 查库再查角色，无 role_grant 的调用方
  // 能凭 403 / 409 / 404 三码差异枚举候选 id 是否存在及其状态。现在先算调用方在职的核签域集合：
  // 一个核签域都没有（无授权 / 仅 viewer / 已退役 / 已撤权）→ 一律 403，连候选表都不碰。
  // revoked_at 必须过滤：撤权只写 revoked_at 不删行，不过滤就等于撤权无效——被撤的核签人照样能采纳。
  const reviewDomains = new Set(
    db
      .prepare(
        `SELECT DISTINCT g.domain_id FROM role_grant g JOIN org_node o ON o.org_id = g.org_id
          WHERE g.org_id = ? AND o.retired_at IS NULL AND g.revoked_at IS NULL AND g.role IN ('signer', 'admin')`
      )
      .all(orgId)
      .map((r) => r.domain_id)
  );
  const deny = () => {
    const node = db.prepare('SELECT retired_at FROM org_node WHERE org_id = ?').get(orgId);
    return {
      ok: false,
      code: 'PERMISSION_DENIED',
      message: node?.retired_at ? '核签人已退役' : '只有核签人（signer / admin）能采纳',
    };
  };
  if (reviewDomains.size === 0) return deny();

  // 候选查询按核签域收窄（R1-10）：此前先按 candidate_id 查全表再判域，跨域 signer 能按
  // 「他域存在的候选 → 403 / 不存在的候选 → 404」之差枚举他域 candidate_id。现在只在本人核签域内查：
  // 域外候选与不存在的候选走同一出口（404 ANCHOR_NOT_FOUND，同码同句式）——对任何调用方，
  // 「不在我核签域的候选」与「压根不存在的候选」不可区分；同核签域 signer 的 409 / 找不到 404 口径不变。
  const domains = [...reviewDomains];
  const cand = db
    .prepare(`SELECT * FROM memory_candidate WHERE candidate_id = ? AND domain_id IN (${domains.map(() => '?').join(',')})`)
    .get(candidateId, ...domains);
  if (!cand) {
    // R15：内部 candidate_id 不进回执；细节进日志，ANCHOR_NOT_FOUND code 保留
    console.error(`候选不存在: ${candidateId}`);
    return { ok: false, code: 'ANCHOR_NOT_FOUND', message: '候选不存在' };
  }
  if (cand.status !== 'pending') {
    // R15：status 枚举不进回执；细节进日志，STATE_CONFLICT code 保留
    console.error(`候选已终结: ${cand.status}`);
    return { ok: false, code: 'STATE_CONFLICT', message: '候选已终结' };
  }

  // 判据 4：出处缺一不可
  let ev;
  try {
    ev = JSON.parse(cand.evidence_json);
  } catch {
    ev = null;
  }
  if (!ev?.approval_id || !ev?.reason_code) {
    return { ok: false, code: 'INVALID_ARG', message: '候选无出处（approval_id + reason_code 缺一），不许生效' };
  }
  // field 是判据行里唯一的自由文本位：不得带行分隔符「 · 」与方括号（否则读者会把夹带的
  // 「approval_id=… · 日期」段误读成另一条判据的出处），不得带换行/控制字符，长度设上限。
  // 控制字符按整段收：C0（U+0000–U+001F）· DEL · C1（U+0080–U+009F，含 NEL/CSI）· 行段分隔符 U+2028/2029
  // ——后者虽会被 LINE_RE 的 `.`（无 u 旗标时不吃 U+2028/2029）挡在写行前，但形态闸先拒才不会让候选走到闸决（R1 反例：HEAD 上 C1 过闸并把候选决掉）。
  // 判与写用同一份归一值（NFKC）：NBSP 包裹的中点、全角等号/方括号归一后就是 ASCII 分隔符，
  // 闸判原值就会漏、写又写原值——precheck 读回的与闸判的不是同一回事。
  // 控制字符对**原始** f 判：trim() 会剥掉两端的 TAB/VT/FF，判 trim 后的值等于放它们过闸再原样落盘。
  // 返回 { ok: true, value } 或 { ok: false, message }；写行用 value，不用原始 field。
  const fieldProblem = (f) => {
    if (typeof f !== 'string') return { ok: false, message: 'field 须为字符串' };
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(f)) return { ok: false, message: 'field 不得含「 · 」、方括号、「approval_id=」、换行或控制字符' };
    const v = f.trim().normalize('NFKC');
    if (!v) return { ok: false, message: 'field 去空白后不得为空' };
    if (v.length > 64) return { ok: false, message: `field 过长（${v.length} > 64）` };
    if (/ · |\[|\]|approval_id=/.test(v)) return { ok: false, message: 'field 不得含「 · 」、方括号、「approval_id=」、换行或控制字符' };
    return { ok: true, value: v };
  };
  const fp = fieldProblem(field);
  if (!fp.ok) return { ok: false, code: 'INVALID_ARG', message: fp.message };
  const fieldNorm = fp.value;

  // 事务边界：本轮所有写（淘汰 INSERT / 判据文件 / 采纳 UPDATE）同生共死。
  // 调用方已在事务内（isTransaction）则不嵌套 —— SQLite 不支持嵌套 BEGIN。
  const ownTx = !db.isTransaction;
  if (ownTx) db.exec('BEGIN IMMEDIATE');
  try {
    const gates = runGates(db, cand, { conflictRateThreshold, now });
    if (gates.verdict !== 'pass') {
      db.prepare("UPDATE memory_candidate SET status = 'rejected', gate_verdict = 'blocked', decided_at = ?, decided_by = ? WHERE candidate_id = ?").run(
        nowIso(now),
        orgId,
        candidateId
      );
      if (ownTx) db.exec('COMMIT');
      return { ok: false, code: 'GATE_UNAVAILABLE', message: `三闸未过：${JSON.stringify(gates)}`, gates };
    }

    const lines = readSkillLines(skillsPath);
    const line = `- [${ev.reason_code}] 须补 ${fieldNorm} · approval_id=${ev.approval_id} · ${day(nowIso(now))}`;
    if (!LINE_RE.test(line)) {
      if (ownTx) db.exec('ROLLBACK');
      // R14：判据行内容（含 approval_id / field 自由文本）不进回执；细节进日志，INVALID_ARG code 保留
      console.error(`判据行格式不符: ${line}`);
      return { ok: false, code: 'INVALID_ARG', message: '判据行格式不符' };
    }

  const evictions = [];
  const next = [...lines, line];
  while (next.length > SKILL_MAX_LINES) {
    const old = next.shift(); // 最旧一条
    const m = old.match(LINE_RE);
    // 淘汰不静默：被淘汰的那条退回候选池（同一 reason_code 重新可被采纳）。
    // 同域同 reason_code 已有 pending 时不再 INSERT（部分唯一索引会硬撞），
    // 但也不装作退了 —— 回执里写明 skipped_reason，让人看得见这条没进池。
    const pendingExists = Boolean(
      db
        .prepare("SELECT 1 AS x FROM memory_candidate WHERE domain_id = ? AND reason_code = ? AND status = 'pending'")
        .get(cand.domain_id, m[1])
    );
    const vid = `mc_evict_${String(db.prepare('SELECT COUNT(*) AS n FROM memory_candidate').get().n + 1).padStart(6, '0')}_${randomBytes(3).toString('hex')}`;
    if (pendingExists) {
      evictions.push({ reason_code: m[1], approval_id: m[3], candidate_id: null, skipped_reason: 'pending-exists' });
      continue;
    }
    const ins = db
      .prepare(
        `INSERT INTO memory_candidate (candidate_id, domain_id, reason_code, evidence_json, hits, gate_verdict, status, created_at)
         VALUES (?,?,?,?,0,'pending','pending',?)
         ON CONFLICT(candidate_id) DO NOTHING`
      )
      .run(vid, cand.domain_id, m[1], JSON.stringify({ approval_id: m[3], reason_code: m[1] }), nowIso(now));
    evictions.push(
      ins.changes === 0
        ? { reason_code: m[1], approval_id: m[3], candidate_id: null, skipped_reason: 'id-taken' }
        : { reason_code: m[1], approval_id: m[3], candidate_id: vid }
    );
  }
    writeSkillLines(skillsPath, next); // 抛错由下面 catch 统一 ROLLBACK（writeSkillLines 自己清 tmp）
    db.prepare("UPDATE memory_candidate SET status = 'adopted', gate_verdict = 'pass', decided_at = ?, decided_by = ? WHERE candidate_id = ?").run(
      nowIso(now),
      orgId,
      candidateId
    );
    if (ownTx) db.exec('COMMIT');
    return { ok: true, line, lines: next.length, evictions, evicted: evictions.at(-1) ?? null, gates };
  } catch (e) {
    if (ownTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 事务已结束 */
      }
    }
    throw e;
  }
}

/**
 * precheck：bot 只提示。已采纳的判据会让这里多要字段（判据 2 的可观测点）。
 */
export function precheck(db, { domain_id: domainId, reason_code: reasonCode = null, skills_path: skillsPath = null } = {}) {
  const lines = readSkillLines(skillsPath || defaultSkillPath());
  // all_ids 按 sha12 去重（文件序留首，与 hits 去重同口径）；n_all = 唯一判据 id 数；
  // lines_by_id 覆盖所有唯一 id（RRF 融合的 lines_by_id 覆盖口径）。
  const seenAll = new Set();
  const allIds = [];
  const linesById = {};
  for (const line of lines) {
    const id = lineSha12(line);
    if (seenAll.has(id)) continue;
    seenAll.add(id);
    allIds.push(id);
    linesById[id] = line.match(LINE_RE)[2];
  }
  const hits = reasonCode ? lines.filter((l) => l.match(LINE_RE)[1] === reasonCode) : lines;
  // RRF 融合口径：命中项先按 sha12 去重再 map；`required` 与 `ids` 同序同长。
  const seen = new Set();
  const deduped = [];
  for (const line of hits) {
    const id = lineSha12(line);
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(line);
  }
  const ids = deduped.map((l) => lineSha12(l));
  return {
    domain_id: domainId,
    reason_code: reasonCode,
    required: deduped.map((l) => l.match(LINE_RE)[2]),
    judgement_lines: lines.length,
    capacity: SKILL_MAX_LINES,
    ids,
    all_ids: allIds,
    lines_by_id: linesById,
  };
}
