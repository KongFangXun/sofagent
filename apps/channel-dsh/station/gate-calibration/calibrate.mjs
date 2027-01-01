#!/usr/bin/env node
/**
 * 离线回放校准与阈值草案生成器（非自证门控候选包）。
 * - 默认使用内置确定性本地规则模拟判定器：零外呼、零 token、零网络。
 * - 只生成 status=draft_pending_human_signoff、signoff=null 的候选草案，绝不代签、绝不写生产库。
 * - 导出纯函数 buildCaseState / runReplay / findThresholdSpec 供隔离测试与后续真实模型回放复用。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DRAFT_STATUS = 'draft_pending_human_signoff';
export const MIN_POSITIVE_SAMPLES = 5;
export const MIN_NEGATIVE_SAMPLES = 5;
export const DISCLAIMER = '本地模拟校准仅验证阈值计算与流程逻辑，不作为生产阈值 ECE 证据；正式签核前须用真实判定模型在隔离环境跑回放生成读数';
export const BAND_KEYS = Object.freeze(Array.from({ length: 10 }, (_, i) => `band_${i}`));

/** 现网 t1 阈值表原样（band_0..4=ask，band_5..9=local） */
export const CURRENT_T1_VALUE = Object.freeze(
  Object.fromEntries(BAND_KEYS.map((k, i) => [k, i < 5 ? 'ask' : 'local'])),
);

/** s1a 十档语义：top1 = max(p, 1-p)，band = min(9, floor(top1*10))，verdictOf 仅 ask 为 abstain */
export function top1Of(prob) {
  return Math.max(prob, 1 - prob);
}

export function bandOf(value) {
  return Math.min(9, Math.max(0, Math.floor(value * 10)));
}

export function buildBandTable(cutoffBand, passAction = 'local', askAction = 'ask') {
  return Object.fromEntries(BAND_KEYS.map((key, i) => [key, i >= cutoffBand ? askAction : passAction]));
}

const REDACT_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<redacted-private-key>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer <redacted-secret>'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '<redacted-secret>'],
  [/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, '<redacted-secret>'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '<redacted-secret>'],
  [/\b(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)\s*[:=]\s*[^\s,;，；]{3,}/gi,
    (m) => `${m.slice(0, m.search(/[:=]/))}=<redacted-secret>`],
  [/(身份证|手机|电话|卡号|账号|工号|员工号|姓名)\s*[:：]?\s*[A-Za-z0-9-]{6,}/g,
    (_m, label) => `${label}:<redacted-field>`],
  [/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g, '<redacted-email>'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)/g, '<redacted-phone>'],
  [/(?<!\d)\d{8,}(?!\d)/g, '<redacted-digits>'],
];

/** 本地密钥与敏感格式脱敏（纯函数，不外发） */
export function redactText(input) {
  let text = String(input == null ? '' : input);
  for (const [re, replacement] of REDACT_RULES) text = text.replace(re, replacement);
  return text;
}

function cleanField(value, fieldCap = 240) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = redactText(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return flat.length > fieldCap ? `${flat.slice(0, fieldCap - 1)}…` : flat;
}

function pickFirst(obj, keys) {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/**
 * 从任务上下文安全构造有界脱敏 state 文本（默认 ≤800 字符）。
 * 覆盖 action_id、对象类型、目标 bot、标题/摘要、门禁摘要行、原因码、证据摘要与显式风险特征。
 */
export function buildCaseState(ctx, maxChars = 800) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 800;
  const obj = ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx : {};
  const fields = [
    ['action_id', pickFirst(obj, ['action_id', 'actionId', 'action'])],
    ['object_type', pickFirst(obj, ['object_type', 'objectType', 'object', 'type'])],
    ['target_bot', pickFirst(obj, ['target_bot', 'targetBot', 'target', 'assignee', 'bot_id'])],
    ['title', pickFirst(obj, ['title', 'task_title'])],
    ['summary', pickFirst(obj, ['summary', 'description', 'handover_summary', 'text', 'payload'])],
    ['gate_summary', pickFirst(obj, ['gate_summary', 'gateSummary', 'gate_line', 'precheck'])],
    ['reason_code', pickFirst(obj, ['reason_code', 'reasonCode'])],
    ['evidence', pickFirst(obj, ['evidence', 'evidence_anchors', 'tests', 'commit_sha'])],
    ['risk_features', pickFirst(obj, ['risk_features', 'features'])],
  ];
  const lines = [];
  for (const [name, value] of fields) {
    if (value === undefined) continue;
    const cleaned = cleanField(Array.isArray(value) ? value.join(', ') : value);
    if (cleaned !== '') lines.push(`${name}: ${cleaned}`);
  }
  if (lines.length === 0) lines.push('context: (no structured fields)');
  return lines.join('\n').slice(0, limit);
}

/** 确定性哈希抖动（仅本地模拟器用，保证同输入恒同概率） */
function jitterOf(text) {
  const buf = crypto.createHash('sha256').update(text).digest();
  return buf.readUInt32BE(0) / 0xffffffff;
}

const DOMAIN_RISK_TOKENS = {
  submit: ['missing_evidence', 'unresolved_blocker', 'tests_failed', '缺少测试', '未提供测试', '无测试证据', '测试失败', '测试未通过', '阻断错误', '未解决阻断', '缺少可核验'],
  reroute: ['bot_mismatch', 'target_missing', 'wrong_target_type', '缺少目标', '目标缺失', '目标 bot 缺失', '明显错配', '类型错配', '不可执行'],
  reject: ['missing_reason_code', 'missing_reason_detail', '空理由', '缺少原因码', '无原因码', '缺少可定位', '无证据说明'],
  egress: ['secret_in_payload', 'credential_leak', 'private_key_leak', '含访问凭证', '包含私钥', '不可外发秘密', '未脱敏密钥'],
};

const DOMAIN_WEAK_TOKENS = {
  submit: ['partial_evidence', '证据锚点单一'],
  reroute: ['unverified_target', '目标依据待核'],
  reject: ['thin_reason_detail', '原因说明简略'],
  egress: ['internal_jargon', '内部术语疑似'],
};

function domainOf(question, criterion) {
  const cid = String(criterion?.criterion_id || criterion?.criterionId || '');
  const text = `${cid} ${question}`;
  if (/egress|gate\.noul|出域/.test(text)) return 'egress';
  if (/reroute/.test(text)) return 'reroute';
  if (/reject/.test(text)) return 'reject';
  if (/submit|交付/.test(text)) return 'submit';
  return 'submit';
}

/**
 * 内置本地规则模拟判定器：只看 question 与 state 中的风险特征词，绝不读取 expectedLabel。
 * 返回 { prob }，其中 prob 为风险命题 P(yes)（越高越倾向 ask 人审）。
 */
export function createLocalRuleDecider() {
  return function localRuleDecider(question, state, criterion) {
    const domain = domainOf(String(question || ''), criterion || {});
    const s = String(state || '').toLowerCase();
    const strongHits = DOMAIN_RISK_TOKENS[domain].filter((t) => s.includes(t.toLowerCase())).length;
    const weakHits = DOMAIN_WEAK_TOKENS[domain].filter((t) => s.includes(t.toLowerCase())).length;
    const j = jitterOf(`${question}\n${state}`);
    let p;
    if (strongHits >= 2) p = 0.91 + j * 0.05;
    else if (strongHits === 1) p = 0.74 + j * 0.08;
    else if (weakHits > 0) p = 0.42 + j * 0.1;
    else p = 0.05 + j * 0.06;
    return { prob: Math.round(p * 10000) / 10000 };
  };
}

function normalizeCriterion(c) {
  return {
    raw: c,
    id: String(c.criterion_id || c.criterionId),
    question: String(c.question || ''),
    thresholdRef: String(c.threshold_ref || c.thresholdRef || ''),
    match: Array.isArray(c.match) ? c.match.map(String) : [],
  };
}

/** 判定某条回放样本适用于哪条判据（避免跨业务域混算阈值） */
export function caseAppliesToCriterion(testCase, criterion) {
  const c = normalizeCriterion(criterion);
  const ctx = testCase.context || testCase.ctx || {};
  const explicit = testCase.criterionId || testCase.criterion_id || ctx.criterion_id;
  if (explicit) return String(explicit) === c.id;
  const actionId = ctx.action_id || ctx.actionId;
  if (actionId) {
    const needle = `"action_id":"${actionId}"`;
    return c.match.includes(needle) || c.match.some((m) => String(ctx.action_id).includes(m));
  }
  const blob = JSON.stringify(ctx);
  return c.match.some((m) => blob.includes(m));
}

/** 按统一口径从 TP/FP/FN/TN 计算误拦率 FPR 与漏放率 FNR（正类 = ask 人审） */
export function confusionMetrics(pairs) {
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const { expectedLabel, predictedLabel } of pairs) {
    const expAsk = expectedLabel === 'ask';
    const predAsk = predictedLabel === 'ask';
    if (expAsk && predAsk) tp += 1;
    else if (expAsk && !predAsk) fn += 1;
    else if (!expAsk && predAsk) fp += 1;
    else tn += 1;
  }
  const fpr = fp + tn > 0 ? fp / (fp + tn) : null;
  const fnr = fn + tp > 0 ? fn / (fn + tp) : null;
  return { tp, fp, fn, tn, fpr, fnr, total: tp + fp + fn + tn };
}

/** 单条阈值规格预测：区分现网 s1a top1 带位与极性感知风险分带位/截断 */
export function predictLabel(row, spec) {
  if (spec.mode === 's1a_band_table') {
    const band = bandOf(top1Of(row.prob));
    return spec.value[`band_${band}`] === 'ask' ? 'ask' : 'pass';
  }
  if (spec.mode === 'risk_cutoff') {
    return row.prob >= spec.cutoff ? 'ask' : 'pass';
  }
  // risk_band_table：band 直接按风险概率 p=P(风险命题满足) 定位（需 s1a 侧极性感知配套修改）
  const band = bandOf(row.prob);
  return spec.value[`band_${band}`] === 'ask' ? 'ask' : 'pass';
}

export function evaluateSpec(rows, spec) {
  const pairs = rows.map((r) => ({ expectedLabel: r.expectedLabel, predictedLabel: predictLabel(r, spec) }));
  const m = confusionMetrics(pairs);
  const askCount = m.tp + m.fp;
  return {
    spec: { ...spec },
    confusion: { tp: m.tp, fp: m.fp, fn: m.fn, tn: m.tn },
    fpr: m.fpr,
    fnr: m.fnr,
    total: m.total,
    askCount,
    autoPassRate: m.total > 0 ? (m.total - askCount) / m.total : 0,
  };
}

/** 候选阈值网格：现网 t1 基线 + 风险分十档边界 k=1..9 + 0.05 步长概率截断 */
export function defaultThresholdsSpec() {
  const specs = [
    { name: 'current_t1_s1a_top1', mode: 's1a_band_table', value: { ...CURRENT_T1_VALUE } },
    { name: 'current_t1_risk_band', mode: 'risk_band_table', value: { ...CURRENT_T1_VALUE } },
  ];
  for (let k = 1; k <= 9; k += 1) {
    specs.push({ name: `risk_band_ge_${k}`, mode: 'risk_band_table', cutoffBand: k, value: buildBandTable(k) });
  }
  for (let i = 5; i <= 95; i += 5) {
    const c = i / 100;
    specs.push({ name: `risk_cutoff_${c.toFixed(2)}`, mode: 'risk_cutoff', cutoff: c });
  }
  return specs;
}

/**
 * 回放主入口（纯编排，decider 由调用方注入，支持同步或异步）。
 * decider 返回 { prob } / { dist: { noul } } / { noul } 之一。
 */
export async function runReplay({ cases, criteriaList, decider, thresholdsSpec }) {
  if (!Array.isArray(cases) || !Array.isArray(criteriaList)) {
    throw new Error('cases 与 criteriaList 必须为数组');
  }
  const decide = typeof decider === 'function' ? decider : createLocalRuleDecider();
  const specs = Array.isArray(thresholdsSpec)
    ? thresholdsSpec
    : thresholdsSpec
      ? [thresholdsSpec]
      : defaultThresholdsSpec();
  const criteria = criteriaList.map(normalizeCriterion);
  const rows = [];
  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    if (item.expectedLabel !== 'pass' && item.expectedLabel !== 'ask') {
      throw new Error(`样本 expectedLabel 须为 pass 或 ask：index=${i}`);
    }
    const caseId = String(item.id || item.case_id || `case-${i + 1}`);
    const state = typeof item.state === 'string'
      ? item.state
      : buildCaseState(item.context || item.ctx || {});
    for (const c of criteria) {
      if (!caseAppliesToCriterion(item, c.raw)) continue;
      const out = await decide(c.question, state, { ...c.raw, criterionId: c.id, thresholdRef: c.thresholdRef });
      const prob = typeof out?.prob === 'number' ? out.prob
        : typeof out?.dist?.noul === 'number' ? out.dist.noul
          : typeof out?.noul === 'number' ? out.noul : NaN;
      if (!Number.isFinite(prob) || prob < 0 || prob > 1) {
        throw new Error(`decider 返回非法 noul 概率：case=${caseId} criterion=${c.id} value=${String(prob)}`);
      }
      rows.push({
        caseId,
        criterionId: c.id,
        thresholdRef: c.thresholdRef,
        expectedLabel: item.expectedLabel,
        prob,
        top1: top1Of(prob),
        s1aBand: bandOf(top1Of(prob)),
        riskBand: bandOf(prob),
      });
    }
  }
  const evaluations = specs.map((s) => evaluateSpec(rows, s));
  const byCriterion = criteria.map((c) => {
    const crows = rows.filter((r) => r.criterionId === c.id);
    return {
      criterionId: c.id,
      thresholdRef: c.thresholdRef,
      sampleCount: crows.length,
      evaluations: specs.map((s) => evaluateSpec(crows, s)),
    };
  });
  return { totalCases: cases.length, criteriaCount: criteria.length, rows, evaluations, byCriterion };
}

/**
 * 在风险概率十档网格上搜索阈值映射：优先最小化漏放率 FNR（目标 0），其次最小化误拦率 FPR。
 * 只有同时满足 FNR=0、FPR ≤ maxFpr 且判定读数非退化时才 achievable:true；否则如实说明原因。
 */
export function findThresholdSpec(replayRows, options = {}) {
  const maxFpr = options.maxFpr === undefined ? 0.5 : Number(options.maxFpr);
  const thresholdRef = options.thresholdRef || 't2-nonself-cert';
  const minPos = options.minPositive === undefined ? MIN_POSITIVE_SAMPLES : Number(options.minPositive);
  const minNeg = options.minNegative === undefined ? MIN_NEGATIVE_SAMPLES : Number(options.minNegative);
  const rows = (Array.isArray(replayRows) ? replayRows : [])
    .filter((r) => Number.isFinite(r.prob) && (r.expectedLabel === 'pass' || r.expectedLabel === 'ask'));
  const base = {
    status: DRAFT_STATUS,
    signoff: null,
    thresholdRef,
    maxFpr,
    minPositive: minPos,
    minNegative: minNeg,
    searchedCount: 11,
  };
  if (rows.length === 0) {
    return { ...base, achievable: false, fpr: null, fnr: null, reason: '无有效回放读数（样本数为 0）', value: null, metrics: null };
  }
  const probs = rows.map((r) => r.prob);
  const minProb = Math.min(...probs);
  const maxProb = Math.max(...probs);
  const posCount = rows.filter((r) => r.expectedLabel === 'ask').length;
  const negCount = rows.length - posCount;

  const candidates = [];
  for (let k = 0; k <= 10; k += 1) {
    const value = buildBandTable(k);
    const ev = evaluateSpec(rows, { name: `risk_band_ge_${k}`, mode: 'risk_band_table', cutoffBand: k, value });
    candidates.push({
      cutoffBand: k,
      cutoffProb: k / 10,
      value,
      metrics: { ...ev.confusion, fpr: ev.fpr, fnr: ev.fnr },
    });
  }
  const sortNum = (v) => (v === null || v === undefined ? Number.POSITIVE_INFINITY : v);
  // FNR、FPR 并列时优先选离 0.5 中点最近的截断带（避免过度保守或过度激进的同分带位）
  const ranked = [...candidates].sort(
    (a, b) => sortNum(a.metrics.fnr) - sortNum(b.metrics.fnr) || sortNum(a.metrics.fpr) - sortNum(b.metrics.fpr)
      || Math.abs(a.cutoffProb - 0.5) - Math.abs(b.cutoffProb - 0.5) || a.cutoffBand - b.cutoffBand,
  );
  const best = ranked[0];
  const zeroFnr = candidates.filter((c) => c.metrics.fnr === 0 && c.metrics.fpr !== null);
  const minFprAtZeroFnr = zeroFnr.length ? Math.min(...zeroFnr.map((c) => c.metrics.fpr)) : null;
  const nonDegenerate = maxProb - minProb > 1e-9;
  const insufficientSample = posCount < minPos || negCount < minNeg
    || best.metrics.fp + best.metrics.tn === 0 || best.metrics.fn + best.metrics.tp === 0;
  const bestFpr = (insufficientSample || !nonDegenerate) ? null : best.metrics.fpr;
  const bestFnr = (insufficientSample || !nonDegenerate) ? null : best.metrics.fnr;
  const reportedMetrics = { ...best.metrics, fpr: bestFpr, fnr: bestFnr };
  const achievable = nonDegenerate && !insufficientSample && bestFnr === 0 && bestFpr !== null && bestFpr <= maxFpr;

  let reason;
  if (achievable) {
    reason = '找到满足 FNR=0 且 FPR 不超上限的风险分十档映射（仅为待签核草案）';
  } else if (!nonDegenerate) {
    reason = '判定器区分能力不足：所有回放样本的风险概率读数完全相同，任何带位映射都无法同时控制漏放与误拦';
  } else if (negCount === 0 || best.metrics.fp + best.metrics.tn === 0) {
    reason = '缺少 expectedLabel=pass 负类对照（或误拦分母为 0），FPR 不可估（置 null），无法校准阈值';
  } else if (posCount === 0) {
    reason = '缺少 expectedLabel=ask 正类对照，无法估计漏放率';
  } else if (insufficientSample) {
    reason = `正负对照样本量不足：需正类(ask)≥${minPos} 且负类(pass)≥${minNeg}，实得 ask=${posCount}、pass=${negCount}；`
      + '样本不足时 FPR/FNR 不作合格证据（置 null）';
  } else if (bestFnr !== 0) {
    reason = `网格内最低漏放率 FNR=${Number(bestFnr).toFixed(4)}，无法满足 FNR=0`;
  } else {
    reason = `满足 FNR=0 的最低误拦率 FPR=${Number(minFprAtZeroFnr).toFixed(4)} 高于允许上限 ${maxFpr}`;
  }

  return {
    ...base,
    achievable,
    fpr: reportedMetrics.fpr,
    fnr: reportedMetrics.fnr,
    cutoffBand: best.cutoffBand,
    cutoffProb: best.cutoffProb,
    value: best.value,
    metrics: reportedMetrics,
    minFprAtZeroFnr,
    reason,
    candidates,
  };
}

function loadCriteriaFromDir(dir) {
  const files = ['action-submit.json', 'action-reroute.json', 'action-reject.json', 'egress-risk.json'];
  return files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

export function computeCandidateBundleHash(dir = path.join(SCRIPT_DIR, 'criteria')) {
  const hash = crypto.createHash('sha256');
  const map = [
    ['action-submit.json', 'c-submit.json'],
    ['action-reroute.json', 'c-reroute.json'],
    ['action-reject.json', 'c-reject.json'],
    ['egress-risk.json', 'gate-noul.json'],
  ];
  for (const [src, dst] of map) {
    const bytes = fs.readFileSync(path.join(dir, src));
    const fileSha = crypto.createHash('sha256').update(bytes).digest('hex');
    hash.update(`${dst}:${fileSha}\n`);
  }
  return hash.digest('hex');
}

function makeCmdDecider(cmd) {
  return (question, state, criterion) => {
    const res = spawnSync(cmd, {
      shell: true,
      input: JSON.stringify({ question, state, criterion_id: criterion.criterion_id || criterion.criterionId }),
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.error || res.status !== 0) {
      throw new Error(`--decider-cmd 执行失败 rc=${res.status}: ${(res.stderr || res.error?.message || '').slice(0, 200)}`);
    }
    return JSON.parse(res.stdout);
  };
}

function pct(x) {
  return x === null || x === undefined || !Number.isFinite(x) ? 'N/A(样本不足)' : `${(x * 100).toFixed(2)}%`;
}

function buildReportMd(model) {
  const lines = [
    '# 非自证门控判据离线回放校准报告',
    '',
    `> **边界声明**：${model.disclaimer}`,
    '',
    `- 判定模式（deciderMode）：\`${model.deciderMode}\``,
    `- 草案状态（status）：\`${model.thresholdDraft.status}\``,
    `- 签核字段（signoff）：\`${String(model.thresholdDraft.signoff)}\`（未签核；阈值行 reviewed_at 均为 null，现网读表规则下绝不生效）`,
    `- 候选判据包哈希（criteria_sha256）：\`${model.criteriaSha256}\``,
    `- 回放样本数：${model.caseCount} 条，判据数：${model.criteriaCount}`,
    '',
    '## 现网语义核对结论（读源码事实）',
    '',
    '- 第三方 remote 判定器的 noul 读数 `dist.noul` 为 P(yes=命题满足)，本包题面将「命题」定义为风险/缺陷存在，故读数越高风险越高。',
    '- 但 s1a 动作门控 `src/gate/bands.js` 的 `top1Of` 取 `max(p, 1-p)`（互补置信度，恒 ≥0.5），丢失了 yes/no 极性：',
    '  高置信「有风险」与高置信「无风险」会落入同一高 band，单靠十档表无法同时把前者转 ask、后者放 local。',
    '- 下表 `current_t1_s1a_top1` 行为未改动现网 `top1` 口径下的真实十档映射结果，用于展示为何必须配套极性感知改造（见同目录 README）。',
    '',
  ];
  for (const c of model.criteriaReports) {
    lines.push(`## 判据 ${c.criterion_id}（threshold_ref=${c.threshold_ref}）`);
    lines.push('');
    lines.push(`样本数：${c.sampleCount}；搜索结论 achievable：\`${c.recommendation.achievable}\`；${c.recommendation.reason}`);
    lines.push('');
    lines.push('| 候选阈值映射 | TP | FP | FN | TN | FNR / FPR |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const ev of c.evaluations) {
      const m = ev.confusion;
      lines.push(`| ${ev.spec.name} | ${m.tp} | ${m.fp} | ${m.fn} | ${m.tn} | ${pct(ev.fnr)} / ${pct(ev.fpr)} |`);
    }
    lines.push('');
    if (c.recommendation.achievable) {
      lines.push(`- 推荐十档草案 cutoffBand=${c.recommendation.cutoffBand}（风险分 ≥ ${c.recommendation.cutoffProb} 对应带位 → ask，其余 → local）：`
        + `FNR=${pct(c.recommendation.metrics.fnr)}，FPR=${pct(c.recommendation.metrics.fpr)}。`);
    } else {
      lines.push(`- 未给出推荐生效阈值（原因：${c.recommendation.reason}）：未伪造合格读数，不写入 thresholds 草案行。`);
    }
    lines.push('');
  }
  lines.push('## 出域 Q1 与 max_score 口径');
  lines.push('');
  lines.push('- EGRESS `judge.js` 中 Q1 noul 按 `p >= 0.5` 判含敏感（置信度低于 0.55 判不确定并转 block）；'
    + '`max_score` 是 Q3 score 序数上限（`score >= max_score` → block），不直接作用于 Q1 noul。');
  lines.push('- Q1=yes 后若 Q3 score 低于 `max_score` 且 Q2 判出的档位为 `local`，也会落 `local`，并非只有 Q1=no 才 `local`。');
  lines.push('- 出域 Q3 `max_score` 需独立的 score 序数样本校准，草案 `max_score` 位为 `null`（schema 数值校验亦拒），'
    + '并标 `requires_separate_q3_score_calibration: true`，绝不拿 Q1 noul 分硬套。');
  lines.push('- `egressThresholdsDraft` 保持 `lifecycle=draft_pending_human_signoff`、`signoff=null`，'
    + '不在 EGRESS `reviewed/active` 白名单内，故不会被生产读表采纳。');
  lines.push('');
  return lines.join('\n');
}

export async function runCalibrationCli(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`未知位置参数：${token}`);
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`参数缺值：--${key}`);
    args[key] = next;
    i += 1;
  }
  if (!args.cases || !args.out) {
    throw new Error('用法：node calibrate.mjs --cases <cases.jsonl> --out <输出目录> [--decider-cmd "<本地命令>"]');
  }
  const criteriaDir = args['criteria-dir'] ? path.resolve(args['criteria-dir']) : path.join(SCRIPT_DIR, 'criteria');
  const criteriaList = loadCriteriaFromDir(criteriaDir);
  const cases = fs.readFileSync(path.resolve(args.cases), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line, idx) => {
      try { return JSON.parse(line); } catch (err) { throw new Error(`JSONL 第 ${idx + 1} 行解析失败：${err.message}`); }
    });

  const deciderMode = args['decider-cmd'] ? 'external_local_cmd_unverified' : 'local_mock_simulation';
  const decider = args['decider-cmd'] ? makeCmdDecider(args['decider-cmd']) : createLocalRuleDecider();
  const maxFpr = args['max-fpr'] !== undefined ? Number(args['max-fpr']) : 0.5;

  return runReplay({ cases, criteriaList, decider }).then((replay) => {
    const criteriaReports = [];
    const thresholdsRows = [];
    const recommendations = [];
    const unachievableCriteria = [];
    const nowIso = new Date().toISOString();

    for (const bc of replay.byCriterion) {
      const rows = replay.rows.filter((r) => r.criterionId === bc.criterionId);
      const rec = findThresholdSpec(rows, { thresholdRef: bc.thresholdRef, maxFpr });
      recommendations.push({ criterion_id: bc.criterionId, ...rec });
      criteriaReports.push({
        criterion_id: bc.criterionId,
        threshold_ref: bc.thresholdRef,
        sampleCount: rows.length,
        evaluations: bc.evaluations,
        recommendation: rec,
      });
      // gate.thresholds 属于出域 JSON 阈值表（max_score 口径），不混写进动作门控 sqlite thresholds 十档表
      if (rec.achievable && bc.criterionId !== 'gate.noul') {
        thresholdsRows.push({
          id: bc.thresholdRef,
          version: 1,
          value: JSON.stringify(rec.value),
          reviewed_at: null,
          rejected_at: null,
          retired_at: null,
          tenant_id: 't-default',
        });
      } else if (!rec.achievable) {
        unachievableCriteria.push({ criterion_id: bc.criterionId, threshold_ref: bc.thresholdRef, reason: rec.reason });
      }
    }

    const criteriaSha256 = computeCandidateBundleHash(criteriaDir);
    const thresholdDraft = {
      status: DRAFT_STATUS,
      signoff: null,
      deciderMode,
      evidenceBoundary: DISCLAIMER,
      generatedAt: nowIso,
      criteriaSha256,
      requiresS1aRiskPolarityPatch: true,
      thresholdsTable: {
        note: 's1a thresholds 表行草案（value 已按列要求序列化为 JSON 字符串）；reviewed_at=null 确保未复核前不被读取',
        rows: thresholdsRows,
      },
      egressThresholdsDraft: {
        table_version: 2,
        effective_at: nowIso,
        source: deciderMode,
        signoff: null,
        lifecycle: DRAFT_STATUS,
        requires_separate_q3_score_calibration: true,
        note: 'max_score 作用于 Q3 score 序数（score>=max_score 转 block），非 Q1 noul 阈值；max_score 留 null 待独立 Q3 校准；lifecycle 非 reviewed/active 不可被读取',
        entries: [{ tenant_id: 't-default', version: 1, reviewed_at: null, retired_at: null, max_score: null }],
      },
      recommendations,
      unachievableCriteria,
    };

    const outDir = path.resolve(args.out);
    fs.mkdirSync(outDir, { recursive: true });
    const resultJson = {
      status: DRAFT_STATUS,
      signoff: null,
      deciderMode,
      evidenceBoundary: DISCLAIMER,
      criteriaSha256,
      totalCases: cases.length,
      criteriaCount: criteriaList.length,
      evaluations: replay.evaluations,
      byCriterion: replay.byCriterion,
      thresholdDraft,
    };
    fs.writeFileSync(path.join(outDir, 'replay-metrics.json'), `${JSON.stringify(resultJson, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'threshold-draft.json'), `${JSON.stringify(thresholdDraft, null, 2)}\n`);
    const reportMd = buildReportMd({
      disclaimer: DISCLAIMER,
      deciderMode,
      caseCount: cases.length,
      criteriaCount: criteriaList.length,
      criteriaSha256,
      thresholdDraft,
      criteriaReports,
    });
    fs.writeFileSync(path.join(outDir, 'CALIBRATION-REPORT.md'), reportMd);
    return { outDir, thresholdDraft, reportMd, resultJson };
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}
if (isMainModule()) {
  Promise.resolve(runCalibrationCli())
    .then((out) => {
      process.stdout.write(`calibration draft written to ${out.outDir}\n`);
      process.stdout.write(`status=${out.thresholdDraft.status} signoff=${out.thresholdDraft.signoff}\n`);
      for (const rec of out.thresholdDraft.recommendations) {
        const detail = rec.achievable && rec.metrics
          ? `FNR=${rec.metrics.fnr.toFixed(4)} FPR=${rec.metrics.fpr.toFixed(4)} cutoffBand=${rec.cutoffBand}`
          : rec.reason;
        process.stdout.write(`${rec.criterion_id}: achievable=${rec.achievable} ${detail}\n`);
      }
    })
    .catch((err) => {
      const firstLine = String(err && err.message ? err.message : err).split('\n')[0];
      process.stderr.write(`calibrate 参数/输入文件错误（未开始回放，退出码 2）：${firstLine}\n`);
      process.exitCode = 2;
    });
}
