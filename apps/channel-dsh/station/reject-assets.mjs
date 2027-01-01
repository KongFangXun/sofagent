#!/usr/bin/env node
/**
 * reject-assets.mjs · 退回理由资产化 CLI（不做 Web 视图）
 *
 * 子命令：
 *   stats [--days N] [--all]                     只读（mode=ro）统计 approval / handoff_record / object_state 与独立补标库
 *   label --approval <id> --code <码> [--note]    只读校验主仓 approval 存在且码在八码闭集；只写独立 labels.db 不改主仓表
 *   reject --approval <id> --code <码> [--text]   人显式触发：用待签 signer 本人 token 调官方 POST /v1/reject
 *   propose [--days N] [--create-draft]          默认仅 stdout 提案文本（零库写）；--create-draft 经 createObject 建 rule-change 草稿
 *
 * 纪律：纯文本解析 env（禁 shell source）；绝不打印 token / SOFAGENT_TOKEN_SECRET；桥永不自动调用本工具代老板退回。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDb, createObject } from '../../bridge/src/lib.mjs';
import { issueToken } from '../../bridge/src/identity.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';

export const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const OPC_REASON_CODES = Object.freeze([
  'TESTS_FAIL', 'REVIEW_FAIL', 'DOC_DRIFT', 'SCOPE_OUT', 'WIRING_UNREG', 'ONTO_CONFLICT', 'NEED_PROOF', 'SIGNER_REJECTED',
]);

/** 仅允许本机回环 http URL（127.0.0.1 / localhost），禁用户名密码与非回环地址，防 signer token 外送 */
function loopbackHttpBase(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return null; }
  if (u.protocol !== 'http:') return null;
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
  if (u.username !== '' || u.password !== '') return null;
  return String(raw).replace(/\/+$/, '');
}
export const DEFAULTS = {
  consoleDb: '/opt/sofagent/.sofagent/console.db',
  labelsDb: '/var/lib/sofagent/station-bridge/reject-labels.db',
  envFile: '/etc/sofagent/env',
  ontology: '/opt/sofagent/ontology/export.json',
  consoleUrl: 'http://127.0.0.1:8787',
};

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const cleanOpts = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));
const nowIso = () => new Date().toISOString();

export function defaultPaths(envLike = process.env) {
  return {
    consoleDb: envLike.CONSOLE_DB || envLike.CONSOLE_DB_PATH || DEFAULTS.consoleDb,
    labelsDb: envLike.STATION_LABELS_DB || DEFAULTS.labelsDb,
    envFile: envLike.ENV_FILE || DEFAULTS.envFile,
    ontology: envLike.ONTOLOGY_PATH || DEFAULTS.ontology,
    consoleUrl: envLike.STATION_CONSOLE_URL || DEFAULTS.consoleUrl,
  };
}

/** 纯文本 KEY=VALUE 解析（支持 export 前缀与单/双引号；不执行任何命令、不展开 $） */
export function parseEnvText(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function readEnvFile(envFile) {
  return parseEnvText(fs.readFileSync(envFile, 'utf8'));
}

function openLabelsReadOnly(labelsDbPath) {
  if (!nonEmpty(labelsDbPath) || !fs.existsSync(labelsDbPath)) return null;
  const db = new DatabaseSync(labelsDbPath, { readOnly: true });
  try {
    db.prepare('SELECT 1 FROM labels LIMIT 1').get();
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * 只读统计（labelsDb 存在才只读打开，不存在绝不建库）。
 * 一次通过率粗略口径：分子 = 同一 task_id 的 approval 中 0 次 reject 且 ≥1 次 accept 的任务数；
 * 分母 = 至少有 1 次已决（accept 或 reject）approval 的任务数；平均返工次数 = Σ 每任务 reject 次数 / 分母。
 */
export function computeStats(opts = {}) {
  const paths = { ...defaultPaths(opts.envLike || {}), ...cleanOpts(opts) };
  const days = opts.all ? null : Number(opts.days ?? 30);
  if (days !== null && (!Number.isFinite(days) || days <= 0)) return { ok: false, code: 'INVALID_ARG', message: '--days 须为正数' };
  const cutoff = days === null ? null : new Date(Date.now() - days * 86400000).toISOString();

  let db;
  try {
    db = new DatabaseSync(paths.consoleDb, { readOnly: true });
  } catch (e) {
    return { ok: false, code: 'DB_OPEN_FAILED', message: `无法只读打开主仓库：${e.code || e.message}` };
  }
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(approval)').all().map((r) => r.name));
    const timeExpr = cols.has('requested_at') ? 'COALESCE(decided_at, requested_at)' : (cols.has('created_at') ? 'created_at' : null);
    const hasReasonText = cols.has('reason_text');
    const where = cutoff && timeExpr ? `WHERE ${timeExpr} >= ?` : '';
    const params = cutoff && timeExpr ? [cutoff] : [];
    const rows = db.prepare(
      `SELECT approval_id, domain_id, target_id AS task_id, signer_org_id, outcome, reason_code, ${hasReasonText ? 'reason_text' : "NULL AS reason_text"}, requested_at, decided_at FROM approval ${where}`
    ).all(...params);
    let hoCols = new Set();
    try { hoCols = new Set(db.prepare('PRAGMA table_info(handoff_record)').all().map((r) => r.name)); } catch { /* 无表时样本回落空 */ }
    // 退回样本：优先 approval.reason_text；为空则取同 task_id（同域）verdict=reject 且 summary 非空的最近一条 handoff_record.summary 并标注来源
    const sampleOf = (r) => {
      if (nonEmpty(r.reason_text)) return { text: String(r.reason_text).slice(0, 80), source: 'approval.reason_text' };
      if (hoCols.has('summary') && hoCols.has('task_id') && hoCols.has('verdict')) {
        try {
          const domCond = r.domain_id !== undefined && hoCols.has('domain_id') ? ' AND domain_id = ?' : '';
          const p = domCond ? [r.task_id, r.domain_id] : [r.task_id];
          const ord = hoCols.has('seq') ? 'seq DESC' : 'rowid DESC';
          const ho = db.prepare(`SELECT summary FROM handoff_record WHERE task_id = ? AND verdict = 'reject' AND summary IS NOT NULL AND TRIM(summary) <> ''${domCond} ORDER BY ${ord} LIMIT 1`).get(...p);
          if (ho && nonEmpty(ho.summary)) return { text: String(ho.summary).slice(0, 80), source: 'handoff_record.summary' };
        } catch { /* 样本读取失败不阻塞统计 */ }
      }
      return null;
    };

    let taskTypeRows = [];
    try {
      taskTypeRows = db.prepare('SELECT h.task_id AS task_id, o.object_type AS object_type FROM handoff_record h JOIN object_state o ON o.object_ref = h.object_ref GROUP BY h.task_id').all();
    } catch { /* 无关联表时回落 unknown */ }
    const typeByTask = new Map(taskTypeRows.map((r) => [r.task_id, r.object_type || 'unknown']));

    let handoffCount = 0;
    try { handoffCount = db.prepare('SELECT count(*) AS n FROM handoff_record').get().n; } catch { /* ignore */ }
    let objectCount = 0;
    const objectTypes = [];
    try {
      objectCount = db.prepare('SELECT count(*) AS n FROM object_state').get().n;
      objectTypes.push(...db.prepare('SELECT object_type, count(*) AS n FROM object_state GROUP BY object_type ORDER BY object_type').all().map((r) => ({ object_type: r.object_type, count: r.count })));
    } catch { /* ignore */ }

    const total = rows.length;
    const accept = rows.filter((r) => r.outcome === 'accept').length;
    const reject = rows.filter((r) => r.outcome === 'reject').length;
    const pending = rows.filter((r) => r.outcome === null || r.outcome === undefined).length;

    const reasonMap = new Map();
    const reasonSamples = new Map();
    for (const r of rows) {
      if (r.outcome !== 'reject' || !nonEmpty(r.reason_code)) continue;
      reasonMap.set(r.reason_code, (reasonMap.get(r.reason_code) || 0) + 1);
      if (!reasonSamples.has(r.reason_code)) reasonSamples.set(r.reason_code, []);
      if (reasonSamples.get(r.reason_code).length < 3) {
        const smp = sampleOf(r);
        if (smp) reasonSamples.get(r.reason_code).push(smp);
      }
    }
    const nativeReasons = [...reasonMap.entries()]
      .map(([code, count]) => ({
        code, count, share: reject ? Number((count / reject).toFixed(4)) : 0,
        tag: code === 'SIGNER_REJECTED' ? '通用/未细分' : null,
        samples: reasonSamples.get(code) || [],
      }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

    // 独立补标口径（绝不混入 nativeReasons）
    let labeledReasons = [];
    let labelsTotal = 0;
    const ldb = openLabelsReadOnly(paths.labelsDb);
    if (ldb) {
      try {
        const lwhere = cutoff ? 'WHERE labeled_at >= ?' : '';
        const lrows = ldb.prepare(`SELECT reason_code, count(*) AS count FROM labels ${lwhere} GROUP BY reason_code ORDER BY count DESC, reason_code ASC`).all(...(cutoff ? [cutoff] : []));
        labelsTotal = ldb.prepare(`SELECT count(*) AS n FROM labels ${lwhere}`).get(...(cutoff ? [cutoff] : [])).n;
        labeledReasons = lrows.map((r) => ({ code: r.reason_code, count: r.count }));
      } finally { ldb.close(); }
    }

    // 按 object_type 与 task_id 聚合
    const byTask = new Map();
    for (const r of rows) {
      if (r.outcome !== 'accept' && r.outcome !== 'reject') continue;
      const ot = typeByTask.get(r.task_id) || 'unknown';
      if (!byTask.has(r.task_id)) byTask.set(r.task_id, { object_type: ot, accept: 0, reject: 0 });
      const b = byTask.get(r.task_id);
      if (r.outcome === 'accept') b.accept += 1; else b.reject += 1;
    }
    const groupBuckets = new Map();
    for (const b of byTask.values()) {
      if (!groupBuckets.has(b.object_type)) groupBuckets.set(b.object_type, { tasks: 0, firstPass: 0, rejects: 0 });
      const g = groupBuckets.get(b.object_type);
      g.tasks += 1;
      if (b.reject === 0 && b.accept > 0) g.firstPass += 1;
      g.rejects += b.reject;
    }
    const summarize = (g) => ({
      denominator_tasks: g.tasks,
      numerator_first_pass_tasks: g.firstPass,
      first_pass_rate: g.tasks ? Number((g.firstPass / g.tasks).toFixed(4)) : null,
      avg_rework_count: g.tasks ? Number((g.rejects / g.tasks).toFixed(2)) : 0,
    });
    const byObjectType = Object.fromEntries([...groupBuckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, g]) => [k, summarize(g)]));
    const overall = summarize([...groupBuckets.values()].reduce((acc, g) => ({ tasks: acc.tasks + g.tasks, firstPass: acc.firstPass + g.firstPass, rejects: acc.rejects + g.rejects }), { tasks: 0, firstPass: 0, rejects: 0 }));

    return {
      ok: true,
      range: { days, all: days === null, cutoff },
      total, accept, reject, pending,
      nativeReasons,
      labeledReasons,
      labelsTotal,
      ledgerCounts: { handoffRecords: handoffCount, objectStates: objectCount, objectTypes },
      byObjectType,
      overall,
      methodology: '一次通过率分子=同一 task_id 下 0 次 reject 且 ≥1 次 accept 的任务数，分母=至少 1 次已决(accept/reject) approval 的任务数（按 task_id 粗口径，未做跨对象多票去重）；平均返工次数=Σ每任务 reject 次数/分母。原生 reason_code 与 labels.db 人工补标分开统计。',
    };
  } catch (e) {
    return { ok: false, code: 'STATS_QUERY_FAILED', message: String(e?.message || e).slice(0, 200) };
  } finally {
    db.close();
  }
}

export function formatStatsText(s) {
  const lines = [
    `退回资产统计 · 窗口=${s.range.all ? '全部' : `近${s.range.days}天`} · 审批记录 total=${s.total} accept=${s.accept} reject=${s.reject} pending=${s.pending}`,
    `整体一次通过率=${s.overall.first_pass_rate ?? 'N/A'} (${s.overall.numerator_first_pass_tasks}/${s.overall.denominator_tasks}) · 平均返工=${s.overall.avg_rework_count} 次`,
    `原生 reason_code 分布（主仓 approval 表）：${s.nativeReasons.length ? s.nativeReasons.map((r) => `${r.code}=${r.count}${r.tag ? `(${r.tag})` : ''}`).join(' · ') : '（无 reject 记录）'}`,
    `人工补标分布（独立 labels.db，非原表数据）：${s.labeledReasons.length ? s.labeledReasons.map((r) => `${r.code}=${r.count}`).join(' · ') : '（无补标数据）'}`,
    `按 object_type 一次通过率/平均返工：${Object.entries(s.byObjectType).map(([k, v]) => `${k}=${v.first_pass_rate ?? 'N/A'}(${v.numerator_first_pass_tasks}/${v.denominator_tasks}) 返工${v.avg_rework_count}`).join(' · ') || '（无已决任务）'}`,
    `口径说明：${s.methodology}`,
  ];
  return lines.join('\n');
}

/** 人工补标：只写独立 labels.db（绝不修改主仓表）；写前只读校验 approval_id 存在且 code 命中八码闭集，失败不建 labels.db */
export function labelApproval(opts = {}) {
  const paths = { ...defaultPaths(opts.envLike || {}), ...cleanOpts(opts) };
  if (!nonEmpty(paths.approvalId)) return { ok: false, code: 'INVALID_ARG', message: '--approval 不能为空' };
  if (!REASON_CODE_RE.test(String(paths.code || '')) || !OPC_REASON_CODES.includes(paths.code)) {
    return { ok: false, code: 'INVALID_REASON_CODE', message: 'reason_code 形态不符或不在八码闭集内' };
  }
  let cdb = null;
  try {
    cdb = new DatabaseSync(paths.consoleDb, { readOnly: true });
    const found = cdb.prepare('SELECT 1 AS x FROM approval WHERE approval_id = ?').get(paths.approvalId);
    if (!found) return { ok: false, code: 'APPROVAL_NOT_FOUND', message: 'approval_id 在主仓 approval 表中不存在，拒绝写入幽灵标签' };
  } catch (e) {
    return { ok: false, code: 'DB_READ_FAILED', message: `只读校验主仓 approval 失败：${String(e?.message || e).slice(0, 120)}` };
  } finally {
    if (cdb) { try { cdb.close(); } catch { /* ignore */ } }
  }
  try {
    fs.mkdirSync(path.dirname(path.resolve(paths.labelsDb)), { recursive: true });
    const db = new DatabaseSync(paths.labelsDb);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS labels (approval_id TEXT PRIMARY KEY, reason_code TEXT NOT NULL, note TEXT, labeled_at TEXT NOT NULL)');
      const labeledAt = nowIso();
      db.prepare(
        `INSERT INTO labels (approval_id, reason_code, note, labeled_at) VALUES (?,?,?,?)
         ON CONFLICT(approval_id) DO UPDATE SET reason_code=excluded.reason_code, note=excluded.note, labeled_at=excluded.labeled_at`
      ).run(paths.approvalId, paths.code, typeof paths.note === 'string' ? paths.note : '', labeledAt);
      return { ok: true, label: { approval_id: paths.approvalId, reason_code: paths.code, note: paths.note ?? '', labeled_at: labeledAt } };
    } finally { db.close(); }
  } catch (e) {
    return { ok: false, code: 'LABEL_WRITE_FAILED', message: String(e?.message || e).slice(0, 200) };
  }
}

const HARDEN_HINTS = {
  TESTS_FAIL: '在 GATE_PROFILES 与 STATION_GATE_PROFILE_PATH 中为对应仓显式配置测试命令组；代码改动票门禁 rc≠0 一律拦截并触发限次返工，release-batch 无测试命令 fail-closed。',
  REVIEW_FAIL: '送审摘要强制附检查证据与差异范围说明；review 未过原因码结构化落库并纳入周度复盘。',
  DOC_DRIFT: '在相关仓 profile 命令组中加入文档一致性检查（如 check-docs 或接口契约核对），文档漂移不过门不送签。',
  SCOPE_OUT: '建单时按标题前缀与 execution.directory 固化 object_type 与范围锚点，范围外改动标 SCOPE_OUT 并退回。',
  WIRING_UNREG: '发版/迭代送审前增加接线注册核对命令（端口、路由、插件清单逐项核验），未挂载不送审。',
  ONTO_CONFLICT: 'rule-change 送审前强制真实执行 check-ontology 七门校验；本体对象类型与状态闭集冲突 fail-closed。',
  NEED_PROOF: '报告必须含可复核命令、rc 与产物路径；缺证据票标 NEED_PROOF 拦截，禁止无证据直送老板签。',
};

export function buildProposal(stats) {
  const top = (stats.nativeReasons || []).find((r) => r.code !== 'SIGNER_REJECTED' && r.count > 0);
  if (!top) return { found: false, code: null, text: '暂无足够退回数据提炼判据（非 SIGNER_REJECTED 原因码无记录）。' };
  const hint = HARDEN_HINTS[top.code] || '将该原因码的高频触发条件固化为对应 object_type 的确定性送审前检查命令。';
  const lines = [
    `[判据] 基于退回资产的硬门禁加固提案：${top.code}`,
    `证据窗口：${stats.range.all ? '全部历史' : `近 ${stats.range.days} 天`}；原生 reject 总数=${stats.reject}；${top.code} 出现 ${top.count} 次（占原生 reject ${(top.share * 100).toFixed(1)}%）。`,
    `提案对象类型：rule-change；拟约束目标：dev-task / release-batch（及存量 tech-dev）。`,
    `拟加固硬门禁建议：${hint}`,
    `需老板审批提示：本件仅为 rule-change 草稿，绝不自动 submit 或生效；须老板审阅并签收后方可修改门控判据，并由 reject-assets stats 复核退回率变化。`,
  ];
  return { found: true, code: top.code, count: top.count, text: lines.join('\n'), title: lines[0] };
}

export function runPropose(opts = {}) {
  const stats = computeStats(opts);
  if (!stats.ok) return stats;
  const p = buildProposal(stats);
  const baseOut = { ok: true, created: false, found: p.found, code: p.code, draftText: p.text };
  if (!opts.createDraft || !p.found) return baseOut;

  const paths = { ...defaultPaths(opts.envLike || {}), ...cleanOpts(opts) };
  const objectRef = `rule-change:reject-gate:${p.code}`;
  let db;
  try {
    const ontology = loadOntology(paths.ontology);
    db = openDb(paths.consoleDb, { applySchema: false });
    const existing = db.prepare('SELECT object_ref, state FROM object_state WHERE object_ref = ?').get(objectRef);
    if (existing) return { ...baseOut, existed: true, created: false, object_ref: objectRef, state: existing.state, message: '已存在同名草稿（未新建），未重复创建（防撞车）' };
    let orgRow = null;
    try { orgRow = db.prepare("SELECT org_id, domain_id FROM role_grant WHERE role IN ('signer','admin') AND revoked_at IS NULL ORDER BY rowid LIMIT 1").get(); } catch { /* fallback */ }
    const orgId = opts.orgId || orgRow?.org_id || 'u1';
    const domainId = opts.domainId || orgRow?.domain_id || 'd1';
    const r = createObject(db, ontology, { org_id: orgId, domain_id: domainId }, {
      object_ref: objectRef, domain_id: domainId, object_type: 'rule-change', summary: p.title.slice(0, 110),
    });
    if (!r.ok) return { ...baseOut, ok: false, code: r.error?.code || 'CREATE_OBJECT_FAILED', message: r.error?.message || '建草稿失败' };
    return { ...baseOut, created: true, existed: false, object_ref: objectRef, state: 'draft', object_type: 'rule-change', org_id: orgId };
  } catch (e) {
    return { ...baseOut, ok: false, code: 'PROPOSE_DRAFT_FAILED', message: String(e?.message || e).slice(0, 200) };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

/** 人触发的官方退回（桥永不调用）：从只读库查待签版本与 signer identity，用 signer 本人 token 调 /v1/reject */
export async function runReject(opts = {}) {
  const paths = { ...defaultPaths(opts.envLike || {}), ...cleanOpts(opts) };
  const approvalId = paths.approvalId;
  const baseUrl = loopbackHttpBase(opts.url || paths.consoleUrl);
  if (!baseUrl) return { ok: false, code: 'INVALID_URL', message: '退回目标 URL 非法：仅允许 http://127.0.0.1 或 http://localhost（禁凭据、禁非回环地址），未发出任何请求' };
  if (!nonEmpty(approvalId)) return { ok: false, code: 'INVALID_ARG', message: '--approval 不能为空' };
  if (!REASON_CODE_RE.test(String(paths.code || '')) || !OPC_REASON_CODES.includes(paths.code)) {
    return { ok: false, code: 'INVALID_REASON_CODE', message: 'reason_code 形态不符或不在八码闭集内' };
  }

  let db;
  let ap;
  let version;
  try {
    db = new DatabaseSync(paths.consoleDb, { readOnly: true });
    ap = db.prepare('SELECT approval_id, domain_id, target_id, signer_org_id, outcome, version_before FROM approval WHERE approval_id = ?').get(approvalId);
    if (!ap) return { ok: false, code: 'APPROVAL_NOT_FOUND', message: 'approval 不存在' };
    if (ap.outcome !== null) return { ok: false, code: 'ALREADY_DECIDED', message: '该 approval 已决，不能重复退回' };
    const objRow = db.prepare(
      `SELECT o.version FROM object_state o JOIN handoff_record h ON h.object_ref = o.object_ref
       WHERE h.domain_id = ? AND h.task_id = ? AND h.version_after = ? AND h.to_kind = 'org' AND h.verdict = 'pass' ORDER BY h.seq DESC LIMIT 1`
    ).get(ap.domain_id, ap.target_id, ap.version_before);
    version = Number.isInteger(objRow?.version) ? objRow.version : ap.version_before;
  } catch (e) {
    return { ok: false, code: 'DB_READ_FAILED', message: String(e?.message || e).slice(0, 200) };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }

  let envVars = {};
  try {
    envVars = fs.existsSync(paths.envFile) ? readEnvFile(paths.envFile) : {};
  } catch (e) {
    return { ok: false, code: 'ENV_READ_FAILED', message: '读取 env 文件失败（不输出内容）' };
  }
  const secret = envVars.SOFAGENT_TOKEN_SECRET || (opts.envLike || process.env).SOFAGENT_TOKEN_SECRET;
  if (!nonEmpty(secret)) return { ok: false, code: 'TOKEN_SECRET_NOT_SET', message: 'SOFAGENT_TOKEN_SECRET 未在 env 文件或环境中配置' };

  // 用 signer_org_id 本人的有效 identity 签发短期 token（issueToken 只读查 mapped，绝不代签 sign）
  let token = null;
  const idb = new DatabaseSync(paths.consoleDb, { readOnly: true });
  const prevSecret = process.env.SOFAGENT_TOKEN_SECRET;
  try {
    const idRow = idb.prepare(
      `SELECT im_source, im_userid FROM identity WHERE org_id = ? AND retired_at IS NULL
       ORDER BY CASE im_source WHEN 'feishu' THEN 0 WHEN 'manual' THEN 1 ELSE 2 END, length(im_userid) DESC LIMIT 1`
    ).get(ap.signer_org_id);
    if (!idRow) return { ok: false, code: 'SIGNER_IDENTITY_MISSING', message: '待签 signer 无可用未退役 identity，拒绝退回' };
    process.env.SOFAGENT_TOKEN_SECRET = secret;
    const tok = issueToken(idb, { im_source: idRow.im_source, im_userid: idRow.im_userid });
    if (!tok?.ok || !tok.token || tok.claims?.org_id !== ap.signer_org_id) {
      return { ok: false, code: tok?.error?.code || 'TOKEN_ISSUE_FAILED', message: 'issueToken 签发失败或身份归属不一致' };
    }
    token = tok.token;
  } finally {
    if (prevSecret === undefined) delete process.env.SOFAGENT_TOKEN_SECRET;
    else process.env.SOFAGENT_TOKEN_SECRET = prevSecret;
    idb.close();
  }

  const warnLine = `将以待签人 ${ap.signer_org_id} 本人身份退回 approval ${approvalId} 并落账归属本人`;
  if (typeof opts.logger === 'function') opts.logger(warnLine);
  else if (opts.logger && typeof opts.logger.warn === 'function') opts.logger.warn(warnLine);
  else process.stderr.write(`${warnLine}\n`);

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  try {
    const body = { approval_id: approvalId, reason_code: paths.code, version, summary: nonEmpty(paths.text) ? paths.text : `签字人退回（${paths.code}）` };
    const res = await fetchImpl(`${baseUrl}/v1/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j?.ok) {
      const code = j?.error?.code || j?.code || `HTTP_${res.status}`;
      const msg = j?.error?.message || j?.message || '官方 /v1/reject 拒绝';
      return { ok: false, code, status: res.status, message: String(msg).slice(0, 200) };
    }
    // 回执只含白名单字段，绝不回带 token 或请求头
    return { ok: true, approval_id: approvalId, reason_code: paths.code, signer_org_id: ap.signer_org_id, version, response: { ok: true, state_after: j.state_after ?? null, next: j.next ?? null, receipt_id: j.receipt_id ?? null } };
  } catch (e) {
    return { ok: false, code: 'HTTP_REQUEST_FAILED', message: String(e?.message || e).slice(0, 200) };
  }
}

export function parseCliArgs(argv) {
  const valueFlags = new Set(['--days', '--approval', '--code', '--text', '--note', '--url', '--labels-db', '--console-db', '--env-file', '--ontology', '--org']);
  const boolFlags = new Set(['--all', '--dry-run', '--create-draft']);
  const sub = argv[0];
  if (!['stats', 'label', 'reject', 'propose'].includes(sub || '')) {
    throw new Error('用法：reject-assets.mjs <stats|label|reject|propose> [flags]');
  }
  const o = { sub };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (boolFlags.has(a)) {
      o[{ '--all': 'all', '--dry-run': 'dryRun', '--create-draft': 'createDraft' }[a]] = true;
    } else if (valueFlags.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} 缺值`);
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      o[key] = v;
    } else throw new Error(`未知参数：${a}`);
  }
  return o;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let out;
  try {
    const o = parseCliArgs(argv);
    const common = {
      consoleDb: o.consoleDb, labelsDb: o.labelsDb, envFile: o.envFile, ontology: o.ontology,
      days: o.days !== undefined ? Number(o.days) : undefined, all: o.all === true,
      envLike: deps.envLike || process.env,
    };
    if (o.sub === 'stats') {
      const s = computeStats(common);
      if (!s.ok) { process.stderr.write(`✗ ${s.code}: ${s.message}\n`); return 1; }
      const text = formatStatsText(s);
      process.stdout.write(`${text}\nJSON:\n${JSON.stringify(s, null, 2)}\n`);
      return 0;
    }
    if (o.sub === 'label') {
      const r = labelApproval({ ...common, approvalId: o.approval, code: o.code, note: o.note });
      if (!r.ok) { process.stderr.write(`✗ ${r.code}: ${r.message}\n`); return 1; }
      process.stdout.write(`${JSON.stringify(r)}\n`);
      return 0;
    }
    if (o.sub === 'propose') {
      const r = runPropose({ ...common, createDraft: o.createDraft === true && o.dryRun !== true, orgId: o.org });
      if (!r.ok) { process.stderr.write(`✗ ${r.code}: ${r.message}\n`); return 1; }
      if (r.existed) process.stdout.write('已存在同名草稿（未新建）\n');
      process.stdout.write(`${r.draftText}\n`);
      process.stdout.write(`RESULT: ${JSON.stringify({ ok: r.ok, found: r.found, created: r.created, existed: r.existed || false, object_ref: r.object_ref || null, state: r.state || null, message: r.message || null })}\n`);
      return 0;
    }
    if (o.sub === 'reject') {
      const r = await runReject({ ...common, url: o.url, approvalId: o.approval, code: o.code, text: o.text, fetchImpl: deps.fetchImpl });
      if (!r.ok) { process.stderr.write(`✗ ${r.code}: ${r.message}\n`); return 1; }
      process.stdout.write(`✓ 退回成功 ${JSON.stringify(r)}\n`);
      return 0;
    }
    return 2;
  } catch (e) {
    process.stderr.write(`✗ CLI_USAGE 或运行错误：${String(e?.message || e).slice(0, 200)}\n`);
    return e?.message?.startsWith('用法') || e?.message?.startsWith('未知参数') || e?.message?.includes('缺值') ? 2 : 1;
  }
}

const __rp = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const __self = __rp(fileURLToPath(import.meta.url));
const __argv1 = process.argv[1] ? __rp(process.argv[1]) : '';
if (__argv1 === __self) process.exitCode = await main();
