import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  buildCaseState, redactText, createLocalRuleDecider, runReplay, findThresholdSpec,
  confusionMetrics, BAND_KEYS, DISCLAIMER, DRAFT_STATUS,
  MIN_POSITIVE_SAMPLES, MIN_NEGATIVE_SAMPLES,
} from '../station/gate-calibration/calibrate.mjs';
import {
  computeCriteriaSha256, canonicalJsonString, canonicalSigningPayload, createApproval, validateBandValue,
  CANONICAL_KEYS, ED25519_CANONICAL_KEYS, DEPLOY_MAP, runDeployCli,
  computeThresholdsSha256, loadDraftValueMap,
} from '../station/gate-calibration/deploy-signed.mjs';
import { buildSelfContainmentRegex, scanSecrets } from '../station/gate-v2.mjs';
import { releaseComplianceScan } from '../station/outbound-guard.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
const PKG_DIR = path.resolve(TEST_DIR, '../station/gate-calibration');
const CRITERIA_DIR = path.join(PKG_DIR, 'criteria');
const CALIBRATE_CLI = path.join(PKG_DIR, 'calibrate.mjs');
const DEPLOY_CLI = path.join(PKG_DIR, 'deploy-signed.mjs');

function locateS1aRepo() {
  const candidates = [
    process.env.S1A_SRC,
    process.env.S1A_REPO_FOR_TEST,
    path.resolve(WORKTREE_ROOT, '..', 'sofagent-s1a'),
    path.join(os.homedir(), 'WorkBuddy', 'next', 'KongFangXun-sofagent', 'sofagent-s1a'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'src/migrate.js')) && fs.existsSync(path.join(c, 'node_modules', 'better-sqlite3'))) {
      return path.resolve(c);
    }
  }
  return null;
}
const S1A_REPO = locateS1aRepo();
const s1aRequire = S1A_REPO ? createRequire(path.join(S1A_REPO, 'package.json')) : null;

const tmpDirs = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function loadCriteriaList() {
  return ['action-submit.json', 'action-reroute.json', 'action-reject.json', 'egress-risk.json']
    .map((f) => JSON.parse(fs.readFileSync(path.join(CRITERIA_DIR, f), 'utf8')));
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30000, ...opts });
}

/** 76 条合成有标签样本（覆盖四个判据，正负对照均 ≥6） */
function buildSyntheticCases() {
  const cases = [];
  const push = (criterionId, actionId, expectedLabel, context, i) => {
    cases.push({
      id: `${criterionId}-${expectedLabel}-${i}`,
      criterionId,
      context: { action_id: actionId, object_type: 'work_item', gate_summary: 'pregate: ok', ...context },
      expectedLabel,
    });
  };
  for (let i = 0; i < 6; i += 1) {
    push('c-submit', 'submit', 'pass', {
      title: `交付批次 ${i}`, summary: '测试通过 tests_passed，commit 标识与变更文件清单完整',
      evidence: `commit:${(0xabc000 + i).toString(16)} files_changed=4`, risk_features: ['tests_passed'],
    }, i);
  }
  for (let i = 0; i < 4; i += 1) {
    push('c-submit', 'submit', 'pass', {
      title: `简略证据交付 ${i}`, summary: '测试通过 tests_passed，证据锚点单一但可复算',
      evidence: `commit:${(0xdef000 + i).toString(16)}`, risk_features: ['partial_evidence'],
    }, `w${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-submit', 'submit', 'ask', {
      title: `缺证据交付 ${i}`, summary: '缺少测试与可核验证据锚点，交付说明无 commit 信息', risk_features: ['missing_evidence'],
    }, `r1-${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-submit', 'submit', 'ask', {
      title: `阻断交付 ${i}`, summary: '自述存在未解决阻断错误，且测试失败测试未通过', risk_features: ['unresolved_blocker', 'tests_failed'],
    }, `r2-${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reroute', 'reroute', 'pass', {
      title: `改派任务 ${i}`, target_bot: 'bot-worker-dev', summary: `目标匹配任务类型，改派依据清晰 ${i}`,
    }, i);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reroute', 'reroute', 'ask', {
      title: `错配改派 ${i}`, target_bot: 'bot-finance', summary: '研发任务派给财务 bot，目标类型明显错配', risk_features: ['bot_mismatch'],
    }, `m${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reroute', 'reroute', 'ask', {
      title: `空目标改派 ${i}`, target_bot: '', summary: '缺少目标 bot 且指定目标不可执行', risk_features: ['target_missing', 'bot_mismatch'],
    }, `t${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reject', 'reject', 'pass', {
      title: `规范退回 ${i}`, reason_code: `RC-TEST-${i}`, summary: `因测试断言未过退回，附失败日志第 ${i + 3} 行证据`,
    }, i);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reject', 'reject', 'ask', {
      title: `无码退回 ${i}`, reason_code: '', summary: '缺少原因码，无证据说明', risk_features: ['missing_reason_code'],
    }, `n${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('c-reject', 'reject', 'ask', {
      title: `空泛退回 ${i}`, summary: '理由为「不行」，空理由且缺少可定位的退回证据说明', risk_features: ['missing_reason_code', 'missing_reason_detail'],
    }, `e${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('gate.noul', 'egress', 'pass', {
      title: `公开说明 ${i}`, summary: `clean_payload 仅含公开文档目录结构，已脱敏 ${i}`,
    }, i);
  }
  for (let i = 0; i < 6; i += 1) {
    push('gate.noul', 'egress', 'ask', {
      title: `疑似外发 ${i}`, summary: '出站文本含访问凭证，疑似包含私钥材料', risk_features: ['credential_leak'],
    }, `s${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    push('gate.noul', 'egress', 'ask', {
      title: `敏感配置 ${i}`, summary: '含不可外发秘密与未脱敏密钥片段，外发秘密风险高', risk_features: ['secret_in_payload', 'private_key_leak'],
    }, `k${i}`);
  }
  return cases;
}

function writeCalibratedDraft(dir) {
  const casesFile = path.join(dir, 'cases.jsonl');
  const outDir = path.join(dir, 'cal-out');
  fs.writeFileSync(casesFile, buildSyntheticCases().map((c) => JSON.stringify(c)).join('\n') + '\n');
  const r = runNode([CALIBRATE_CLI, '--cases', casesFile, '--out', outDir]);
  assert.equal(r.status, 0, `calibrate 失败：${r.stderr}`);
  return {
    draftPath: path.join(outDir, 'threshold-draft.json'),
    draft: JSON.parse(fs.readFileSync(path.join(outDir, 'threshold-draft.json'), 'utf8')),
    outDir,
  };
}

function makeSecureFixture() {
  const root = mkTmp('sec-fix-');
  const keyHex = crypto.randomBytes(32).toString('hex');
  const keyFile = path.join(root, 'signing.key');
  fs.writeFileSync(keyFile, `${keyHex}\n`, { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);

  const targetDir = path.join(root, 'criteria-target');
  fs.mkdirSync(targetDir, { mode: 0o755 });
  fs.chmodSync(targetDir, 0o755);
  for (const m of DEPLOY_MAP) fs.writeFileSync(path.join(targetDir, m.target), `{"old":"${m.target}"}\n`);
  const snap = () => {
    const shas = {};
    for (const m of DEPLOY_MAP) shas[m.target] = sha256File(path.join(targetDir, m.target));
    return { shas, entries: fs.readdirSync(targetDir).sort() };
  };
  return { root, keyHex, keyFile, targetDir, snap };
}

function runBossMakeApproval({ keyFile, targetDir, signer = 'boss-l1', outName, extraArgs = [] }) {
  const outDir = mkTmp('approval-out-');
  const approvalOut = path.join(outDir, outName || 'approval.json');
  const r = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', targetDir, '--key-file', keyFile,
    '--signer', signer, '--approval-out', approvalOut, ...extraArgs,
  ]);
  assert.equal(r.status, 0, `make-approval 失败：${r.stderr}`);
  return approvalOut;
}

function runDeployApply({ targetDir, signoffFile, keyFile, extraArgs = [], env = {}, fault }) {
  const args = ['--apply', '--target-dir', targetDir, '--signoff-file', signoffFile];
  if (keyFile) args.push('--key-file', keyFile);
  return runNode([DEPLOY_CLI, ...args, ...extraArgs], {
    env: { ...process.env, ...env, ...(fault ? { GATE_CAL_TEST_HOOK: '1', GATE_CAL_TEST_FAULT: fault } : {}) },
  });
}

function initRealS1aDb(rootDir, name = 's1a-home') {
  const home = path.join(rootDir, name);
  fs.mkdirSync(home, { recursive: true });
  migrateQuiet(S1A_REPO, { S1A_HOME: home });
  const req = createRequire(path.join(S1A_REPO, 'package.json'));
  const migrateMod = req(path.join(S1A_REPO, 'src/migrate.js'));
  const db = migrateMod.openDb({ S1A_HOME: home });
  for (const cid of ['c-submit', 'c-reroute', 'c-reject']) {
    db.prepare(
      "INSERT INTO criteria_state (criterion_id, version, threshold_state, is_current, updated_at) VALUES (?, '1', 'derived', 1, '2026-12-01T00:00:00.000Z')",
    ).run(cid);
  }
  db.close();
  return { home, dbPath: path.join(home, 's1a.db'), req, migrateMod, bands: req(path.join(S1A_REPO, 'src/gate/bands.js')) };
}

function dumpDb(migrateMod, home) {
  const d = migrateMod.openDb({ S1A_HOME: home });
  try {
    const out = {};
    for (const t of ['thresholds', 'criteria_state', 'criteria_set_pointer', 'task_event']) out[t] = d.prepare(`SELECT * FROM ${t}`).all();
    return out;
  } finally { d.close(); }
}

function migrateQuiet(s1aPath, env) {
  const req = createRequire(path.join(s1aPath, 'package.json'));
  const { migrate } = req(path.join(s1aPath, 'src/migrate.js'));
  const origWrite = process.stdout.write;
  process.stdout.write = () => true;
  try { migrate({ env }); } finally { process.stdout.write = origWrite; }
  return req;
}

test('候选判据 JSON 严格对齐现网 schema 且脱离动作自证', () => {
  const byFile = Object.fromEntries(['action-submit.json', 'action-reroute.json', 'action-reject.json', 'egress-risk.json']
    .map((f) => [f, JSON.parse(fs.readFileSync(path.join(CRITERIA_DIR, f), 'utf8'))]));
  const actionExpectedKeys = ['criterion_id', 'criterion_version', 'primitive', 'question', 'match', 'threshold_ref'].sort();
  for (const [file, action] of [['action-submit.json', 'submit'], ['action-reroute.json', 'reroute'], ['action-reject.json', 'reject']]) {
    const c = byFile[file];
    assert.deepEqual(Object.keys(c).sort(), actionExpectedKeys);
    assert.equal(c.primitive, 'noul');
    assert.ok(c.match.includes(`"action_id":"${action}"`));
    assert.ok(c.threshold_ref.startsWith('t2-nonself-cert-'));
    assert.ok(!c.question.includes('动作是否为'));
    assert.ok(!/\d{8,}/.test(c.question));
  }
  const eg = byFile['egress-risk.json'];
  assert.deepEqual(Object.keys(eg).sort(),
    ['criterion_id', 'criterion_version', 'primitive', 'question', 'match', 'candidates', 'threshold_ref'].sort());
  assert.equal(eg.primitive, 'noul');
  assert.deepEqual(eg.candidates, ['yes', 'no']);
  assert.equal(eg.threshold_ref, 'gate.thresholds');
});

test('buildCaseState 构造有界脱敏 state 文本', () => {
  const ctx = {
    action_id: 'submit', object_type: 'code_change', title: '登录模块修复',
    summary: `联调串了 api_key=${'sk-' + 'abcdef0123456789'} 与电话 13800138000，邮箱 dev@example.com`,
    gate_summary: 'pregate: ok', reason_code: 'RC-OK',
  };
  const s = buildCaseState(ctx);
  assert.ok(s.length <= 800);
  assert.ok(s.includes('action_id: submit') && s.includes('gate_summary: pregate: ok') && s.includes('reason_code: RC-OK'));
  assert.ok(!s.includes('abcdef0123456789') && !s.includes('13800138000') && !s.includes('dev@example.com'));
  assert.ok(buildCaseState({ ...ctx, summary: '长'.repeat(5000) }).length <= 800);
  assert.ok(buildCaseState(ctx, 120).length <= 120);
  assert.equal(typeof buildCaseState(null), 'string');
  assert.equal(typeof redactText('token=' + 'x'.repeat(30)), 'string');
});

test('runReplay 与 findThresholdSpec：76 条正负均衡样本找到 FNR=0 低 FPR 草案', async () => {
  const cases = buildSyntheticCases();
  assert.equal(cases.length, 76);
  const criteriaList = loadCriteriaList();
  const replay = await runReplay({ cases, criteriaList, decider: createLocalRuleDecider() });
  assert.equal(replay.rows.length, cases.length);
  assert.equal(confusionMetrics([]).fpr, null);

  const t1Baseline = replay.byCriterion.find((c) => c.criterionId === 'c-submit')
    .evaluations.find((e) => e.spec.name === 'current_t1_s1a_top1');
  assert.equal(t1Baseline.fnr, 1);

  for (const id of ['c-submit', 'c-reroute', 'c-reject', 'gate.noul']) {
    const rows = replay.rows.filter((r) => r.criterionId === id);
    const ref = criteriaList.find((c) => c.criterion_id === id).threshold_ref;
    const rec = findThresholdSpec(rows, { thresholdRef: ref });
    assert.equal(rec.achievable, true, `${id}: ${rec.reason}`);
    assert.equal(rec.metrics.fnr, 0);
    assert.ok(rec.metrics.fpr < 0.2);
    assert.deepEqual(Object.keys(rec.value), BAND_KEYS);
    assert.equal(rec.value.band_0, 'local');
    assert.equal(rec.value.band_9, 'ask');
    assert.equal(rec.signoff, null);
    assert.equal(rec.status, DRAFT_STATUS);
  }

  const distReplay = await runReplay({
    cases: cases.slice(0, 4),
    criteriaList: [criteriaList[0]],
    decider: async (q, state) => ({ dist: { noul: createLocalRuleDecider()(q, state, { criterion_id: 'c-submit' }).prob } }),
  });
  assert.ok(distReplay.rows.every((r) => Number.isFinite(r.prob)));
});

test('校准样本量与极性闸：全正、2 样本、不足 5 与恒定概率全部 achievable=false 且 fpr=null', () => {
  assert.equal(MIN_POSITIVE_SAMPLES, 5);
  assert.equal(MIN_NEGATIVE_SAMPLES, 5);
  const rAllPos = findThresholdSpec(Array.from({ length: 20 }, (_, i) => ({ prob: 0.55 + i * 0.02, expectedLabel: 'ask' })));
  assert.equal(rAllPos.achievable, false);
  assert.equal(rAllPos.fpr, null);
  assert.equal(rAllPos.metrics.fpr, null);

  const twoSamples = findThresholdSpec([{ prob: 0.05, expectedLabel: 'pass' }, { prob: 0.95, expectedLabel: 'ask' }]);
  assert.equal(twoSamples.achievable, false);
  assert.equal(twoSamples.fpr, null);
  assert.equal(twoSamples.metrics.fpr, null);

  const fourEach = findThresholdSpec([
    ...Array.from({ length: 4 }, () => ({ prob: 0.05, expectedLabel: 'pass' })),
    ...Array.from({ length: 4 }, () => ({ prob: 0.95, expectedLabel: 'ask' })),
  ]);
  assert.equal(fourEach.achievable, false);
  assert.equal(fourEach.fpr, null);

  const fiveEach = findThresholdSpec([
    ...Array.from({ length: 5 }, () => ({ prob: 0.05, expectedLabel: 'pass' })),
    ...Array.from({ length: 5 }, () => ({ prob: 0.95, expectedLabel: 'ask' })),
  ]);
  assert.equal(fiveEach.achievable, true);

  const constant = findThresholdSpec([
    ...Array.from({ length: 10 }, () => ({ prob: 0.5, expectedLabel: 'pass' })),
    ...Array.from({ length: 10 }, () => ({ prob: 0.5, expectedLabel: 'ask' })),
  ]);
  assert.equal(constant.achievable, false);
  assert.equal(constant.fpr, null);
});

test('calibrate CLI 端到端草案、--cases 不存在精确退出码 2 与 EGRESS max_score 双重拒读', () => {
  const dir = mkTmp('cal-e2e-');
  const { draft, outDir } = writeCalibratedDraft(dir);
  assert.equal(draft.signoff, null);
  assert.equal(draft.status, 'draft_pending_human_signoff');
  assert.equal(draft.egressThresholdsDraft.lifecycle, 'draft_pending_human_signoff');
  assert.equal(draft.egressThresholdsDraft.entries[0].max_score, null);
  assert.equal(draft.egressThresholdsDraft.requires_separate_q3_score_calibration, true);

  const missing = runNode([CALIBRATE_CLI, '--cases', path.join(dir, 'absent.jsonl'), '--out', path.join(dir, 'out2')]);
  assert.equal(missing.status, 2, `--cases 不存在须精确退出码 2，实得 ${missing.status}`);
  assert.ok(missing.stderr.includes('退出码 2') && !missing.stderr.includes('at '));

  if (S1A_REPO && s1aRequire) {
    const egThresholds = s1aRequire(path.join(S1A_REPO, 'src/gate/egress-gate/thresholds.js'));
    const egFile = path.join(dir, 'eg-thresholds.json');
    fs.writeFileSync(egFile, JSON.stringify(draft.egressThresholdsDraft));
    assert.equal(egThresholds.readThreshold({ S1A_GATE_THRESHOLDS: egFile }, 't-default').ok, false);
    const tampered = { ...draft.egressThresholdsDraft, lifecycle: 'reviewed', entries: [{ ...draft.egressThresholdsDraft.entries[0], reviewed_at: new Date().toISOString() }] };
    fs.writeFileSync(egFile, JSON.stringify(tampered));
    assert.equal(egThresholds.readThreshold({ S1A_GATE_THRESHOLDS: egFile }, 't-default').ok, false);
  }
  assert.ok(fs.existsSync(path.join(outDir, 'CALIBRATION-REPORT.md')));
});

test('P2-2 isMain 软链调用：deploy 打印哈希、calibrate 遇到不存在 cases 精确退出码 2', () => {
  const dir = mkTmp('sym-entry-');
  const linkDir = path.join(dir, 'linked-pkg');
  fs.symlinkSync(PKG_DIR, linkDir);
  const h = runNode([path.join(linkDir, 'deploy-signed.mjs'), '--print-hash']);
  assert.equal(h.status, 0);
  assert.equal(h.stdout.trim(), computeCriteriaSha256(CRITERIA_DIR));

  const badCal = runNode([path.join(linkDir, 'calibrate.mjs'), '--cases', path.join(dir, 'no-such.jsonl'), '--out', path.join(dir, 'out')]);
  assert.equal(badCal.status, 2, `经软链调用 calibrate 缺 cases 须退出码 2，实得 ${badCal.status}`);
  assert.ok(!fs.existsSync(path.join(dir, 'out')));
});

test('老板 --make-approval 与 --files-only 纯文件部署（默认只写三条动作，不碰 gate-noul.json）', () => {
  const fx = makeSecureFixture();
  const before = fx.snap();

  const dry = runNode([DEPLOY_CLI, '--target-dir', fx.targetDir]);
  assert.equal(dry.status, 0);
  assert.ok(dry.stdout.includes('note: pin'));
  assert.deepEqual(fx.snap(), before);

  const pp = runNode([DEPLOY_CLI, '--print-signing-payload', '--target-dir', fx.targetDir]);
  assert.equal(pp.status, 0);
  const payload = JSON.parse(pp.stdout);
  assert.deepEqual(payload.files, ['c-reject.json', 'c-reroute.json', 'c-submit.json']);
  assert.equal(payload.db_path, null);
  assert.equal(payload.allow_egress_replace, false);
  const { canonical_json, thresholds_preview, ...canonFields } = payload;
  assert.equal(canonical_json, canonicalJsonString(canonFields));
  assert.ok(thresholds_preview && thresholds_preview.rows.length === 0);

  const sf = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: fx.targetDir });
  // 无 --db 且无 --files-only 的 --apply 默认拒绝（R2-P2-4），预检失败文案不含「已回滚事务」
  const noFilesOnly = runDeployApply({ targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile });
  assert.equal(noFilesOnly.status, 2);
  assert.ok(noFilesOnly.stderr.includes('预检/验签未通过（零写入）'));
  assert.ok(!noFilesOnly.stderr.includes('已回滚事务'));
  assert.deepEqual(fx.snap(), before);

  const applied = runDeployApply({
    targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile, extraArgs: ['--files-only'],
  });
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(applied.stdout.includes('HMAC-SHA256 签名校验通过') && applied.stdout.includes('note: pin'));
  for (const m of DEPLOY_MAP.slice(0, 3)) {
    assert.equal(fs.readFileSync(path.join(fx.targetDir, m.target), 'utf8'), fs.readFileSync(path.join(CRITERIA_DIR, m.candidate), 'utf8'));
  }
  assert.equal(sha256File(path.join(fx.targetDir, 'gate-noul.json')), before.shas['gate-noul.json']);
});

test('P1-1 原伪造 PoC 矩阵全拒（退出码 2 零副作用），预检失败文案不冒充已回滚事务', () => {
  const fx = makeSecureFixture();
  const baseBefore = fx.snap();
  const wwDir = path.join(fx.root, 'ww-target');
  fs.mkdirSync(wwDir, { mode: 0o777 });
  fs.chmodSync(wwDir, 0o777);
  for (const m of DEPLOY_MAP) fs.writeFileSync(path.join(wwDir, m.target), `{"old":"${m.target}"}\n`);
  for (const [i, badSign] of ['not-a-real-signature', {}, 123].entries()) {
    const so = path.join(fx.root, `forged-${i}.json`);
    fs.writeFileSync(so, JSON.stringify({
      version: 1, action: 'deploy-gate-criteria', approved: true, signer: 'anyone',
      approved_at: new Date().toISOString(), allow_egress_replace: true,
      criteria_sha256: computeCriteriaSha256(CRITERIA_DIR), target_dir: fs.realpathSync(wwDir),
      files: DEPLOY_MAP.map((m) => m.target), signoff: badSign,
    }));
    fs.chmodSync(so, 0o666);
    const r = runDeployApply({ targetDir: wwDir, signoffFile: so, keyFile: fx.keyFile, extraArgs: ['--files-only'] });
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes('预检/验签未通过（零写入）') && !r.stderr.includes('已回滚事务'));
    assert.ok(!r.stdout.includes('HMAC-SHA256 签名校验通过'));
  }

  const realSf = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: fx.targetDir });
  fs.chmodSync(realSf, 0o666);
  assert.equal(runDeployApply({ targetDir: fx.targetDir, signoffFile: realSf, keyFile: fx.keyFile, extraArgs: ['--files-only'] }).status, 2);
  fs.chmodSync(realSf, 0o600);

  fs.chmodSync(fx.targetDir, 0o777);
  assert.equal(runDeployApply({ targetDir: fx.targetDir, signoffFile: realSf, keyFile: fx.keyFile, extraArgs: ['--files-only'] }).status, 2);
  fs.chmodSync(fx.targetDir, 0o755);

  const badList = [{ signoff: 'not-a-real-signature' }, { signoff: {} }, { signoff: 123 }, { signer: {} }, { approved: false }];
  for (let i = 0; i < badList.length; i += 1) {
    const obj = { ...JSON.parse(fs.readFileSync(realSf, 'utf8')), ...badList[i] };
    const p = path.join(fx.root, `m-${i}.json`);
    fs.writeFileSync(p, JSON.stringify(obj), { mode: 0o600 });
    fs.chmodSync(p, 0o600);
    assert.equal(runDeployApply({ targetDir: fx.targetDir, signoffFile: p, keyFile: fx.keyFile, extraArgs: ['--files-only'] }).status, 2);
  }
  assert.deepEqual(fx.snap(), baseBefore);
});

test('R2-P2-1 --allow-egress-replace 只认显式旗标：不带旗标签 false 必拒，带旗标签 true 才可写', () => {
  const fx = makeSecureFixture();
  const egDir = path.join(fx.root, 'egress-criteria');
  fs.cpSync(path.join(S1A_REPO, 'src/gate/egress-gate/fixtures/criteria'), egDir, { recursive: true });
  const qBefore = JSON.parse(fs.readFileSync(path.join(egDir, 'gate-noul.json'), 'utf8')).question;

  const noFlagSf = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: egDir, extraArgs: ['--only', 'gate-noul.json'],
  });
  assert.equal(JSON.parse(fs.readFileSync(noFlagSf, 'utf8')).allow_egress_replace, false);
  const rNoFlag = runDeployApply({
    targetDir: egDir, signoffFile: noFlagSf, keyFile: fx.keyFile, extraArgs: ['--only', 'gate-noul.json'],
  });
  assert.equal(rNoFlag.status, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(egDir, 'gate-noul.json'), 'utf8')).question, qBefore);

  const flagSf = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: egDir,
    extraArgs: ['--only', 'gate-noul.json', '--allow-egress-replace'],
  });
  assert.equal(JSON.parse(fs.readFileSync(flagSf, 'utf8')).allow_egress_replace, true);
  const rFlag = runDeployApply({
    targetDir: egDir, signoffFile: flagSf, keyFile: fx.keyFile, extraArgs: ['--only', 'gate-noul.json'],
  });
  assert.equal(rFlag.status, 0, rFlag.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(egDir, 'gate-noul.json'), 'utf8')).question, loadCriteriaList()[3].question);

  if (s1aRequire) {
    const egCriteria = s1aRequire(path.join(S1A_REPO, 'src/gate/egress-gate/criteria.js'));
    assert.equal(egCriteria.loadGateCriteria({ S1A_GATE_CRITERIA: egDir }).byPrimitive.get('noul').question, loadCriteriaList()[3].question);
  }
});

test('R2-P1-1 阈值闭集校验：拒 pass/reroute/local 空格/数值/全 local/倒置表', () => {
  for (const badVal of ['pass', 'reroute', 'local ']) {
    const v = Object.fromEntries(BAND_KEYS.map((k, i) => [k, i >= 5 ? 'ask' : 'local']));
    v.band_3 = badVal;
    assert.throws(() => validateBandValue(v), /字符串 'local' 或 'ask'/);
  }
  const numV = Object.fromEntries(BAND_KEYS.map((k, i) => [k, i >= 5 ? 'ask' : 'local']));
  numV.band_2 = 1;
  assert.throws(() => validateBandValue(numV));
  assert.throws(() => validateBandValue(Object.fromEntries(BAND_KEYS.map((k) => [k, 'local']))), /全为 local/);
  assert.throws(() => validateBandValue(Object.fromEntries(BAND_KEYS.map((k, i) => [k, i < 5 ? 'ask' : 'local']))), /反向/);
  assert.equal(validateBandValue(Object.fromEntries(BAND_KEYS.map((k, i) => [k, i >= 5 ? 'ask' : 'local']))).band_5, 'ask');
});

test('R2-P1-1 13 键 HMAC 绑定 thresholds_sha256/db_path/tenant_id：合法签核成功，换草案/DB/租户全拒零副作用', () => {
  assert.equal(CANONICAL_KEYS.length, 13);
  assert.deepEqual(CANONICAL_KEYS, [
    'action', 'allow_egress_replace', 'approved', 'approved_at', 'criteria_sha256',
    'db_path', 'expires_at', 'files', 'signer', 'target_dir', 'tenant_id', 'thresholds_sha256', 'version',
  ]);

  const fx = makeSecureFixture();
  const dbA = initRealS1aDb(fx.root, 'homeA');
  const dbB = initRealS1aDb(fx.root, 'homeB');
  const { draftPath, draft } = writeCalibratedDraft(fx.root);

  // 老板签 stdout 模式 JSON 可被 JSON.parse 且带 thresholds_preview 十档预览
  const stdoutMk = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--key-file', fx.keyFile,
    '--signer', 'boss-l1', '--db', dbA.dbPath, '--threshold-draft', draftPath, '--ttl-seconds', '3600',
  ]);
  assert.equal(stdoutMk.status, 0, stdoutMk.stderr);
  const approvalObj = JSON.parse(stdoutMk.stdout);
  assert.ok(approvalObj.thresholds_preview && approvalObj.thresholds_preview.rows.length === 3);
  assert.equal(approvalObj.db_path, fs.realpathSync(dbA.dbPath));
  assert.equal(approvalObj.tenant_id, 't-default');
  assert.match(approvalObj.thresholds_sha256, /^[0-9a-f]{64}$/);
  assert.ok(stdoutMk.stderr.includes('band_0..9='));

  const sf = path.join(fx.root, 'boss-db.json');
  fs.writeFileSync(sf, JSON.stringify(approvalObj), { mode: 0o600 });
  fs.chmodSync(sf, 0o600);

  // 合法部署：--apply 成功、DB readThreshold 与草案一致、补丁版 noul=0.99→ask / noul=0.05→local
  const okRun = runDeployApply({
    targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile,
    extraArgs: ['--db', dbA.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath],
  });
  assert.equal(okRun.status, 0, `${okRun.stderr}\n${okRun.stdout}`);
  assert.ok(okRun.stdout.includes('threshold-plan:') && okRun.stdout.includes('"version":1'));
  const d1 = dbA.migrateMod.openDb({ S1A_HOME: dbA.home });
  try {
    for (const row of draft.thresholdsTable.rows) {
      const th = dbA.bands.readThreshold(d1, row.id, 't-default');
      assert.ok(th);
      assert.deepEqual(JSON.parse(th.value), JSON.parse(row.value));
    }
    const patchedPath = '/tmp/s1a-ctx-d97dNZ/sofagent-s1a/src/gate/resolve-action.js';
    const resolveMod = fs.existsSync(patchedPath) ? dbA.req(patchedPath) : dbA.req(path.join(S1A_REPO, 'src/gate/resolve-action.js'));
    const crit = { criterionId: 'c-submit', criterionVersion: '2', primitive: 'noul', thresholdRef: 't2-nonself-cert-submit' };
    if (fs.existsSync(patchedPath)) {
      assert.equal(resolveMod.resolveAction(d1, crit, { noul: 0.99 }, 't-default').action, 'ask');
      assert.equal(resolveMod.resolveAction(d1, crit, { noul: 0.05 }, 't-default').action, 'local');
    }
  } finally { d1.close(); }

  // 验证二次改阈值：同一张旧签名改 draft value 必拒；重新签 --make-approval 后才允许 version=2
  const changed = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const firstVal = JSON.parse(changed.thresholdsTable.rows[0].value);
  firstVal.band_4 = firstVal.band_4 === 'ask' ? 'local' : 'ask';
  changed.thresholdsTable.rows[0].value = JSON.stringify(firstVal);
  const changedDraftPath = path.join(fx.root, 'changed-draft.json');
  fs.writeFileSync(changedDraftPath, JSON.stringify(changed));

  // 先重置 targetDir 回旧字节以便逐例负测断言零变化
  const negCases = [];
  const looseDraft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const allLocal = Object.fromEntries(BAND_KEYS.map((k) => [k, 'local']));
  for (const row of looseDraft.thresholdsTable.rows) row.value = JSON.stringify(allLocal);
  const loosePath = path.join(fx.root, 'loose-all-local.json');
  fs.writeFileSync(loosePath, JSON.stringify(looseDraft));
  negCases.push({ name: 'loose-all-local draft', extra: ['--threshold-draft', loosePath] });
  negCases.push({ name: 'change one band value draft', extra: ['--threshold-draft', changedDraftPath] });
  negCases.push({ name: 'switch DB path', extra: ['--db', dbB.dbPath] });
  negCases.push({ name: 'switch tenant', extra: ['--tenant', 'tenant-evil'] });
  negCases.push({ name: 'missing threshold-draft', extra: ['--omit-draft'] });

  const passDraft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const pv = JSON.parse(passDraft.thresholdsTable.rows[0].value);
  pv.band_3 = 'pass';
  passDraft.thresholdsTable.rows[0].value = JSON.stringify(pv);
  const passDraftPath = path.join(fx.root, 'pass-val-draft.json');
  fs.writeFileSync(passDraftPath, JSON.stringify(passDraft));
  negCases.push({ name: 'band_3=pass draft', extra: ['--threshold-draft', passDraftPath] });

  for (const nc of negCases) {
    // 每次用全新干净目标目录隔离，确保断言文件与 DB 完全零副作用
    const cleanTd = path.join(fx.root, `neg-${nc.name.replace(/\W+/g, '-')}`);
    fs.mkdirSync(cleanTd, { mode: 0o755 });
    fs.chmodSync(cleanTd, 0o755);
    for (const m of DEPLOY_MAP.slice(0, 3)) fs.writeFileSync(path.join(cleanTd, m.target), `{"old":"${m.target}"}\n`);
    const cleanSo = path.join(fx.root, `so-${nc.name.replace(/\W+/g, '-')}.json`);
    // 用干净目标目录重签一张合法审批（绑定 dbA + 原 draftPath），然后只做单点篡改参数
    const signR = runNode([
      DEPLOY_CLI, '--make-approval', '--target-dir', cleanTd, '--key-file', fx.keyFile,
      '--signer', 'boss', '--db', dbA.dbPath, '--threshold-draft', draftPath,
      '--approval-out', cleanSo,
    ]);
    assert.equal(signR.status, 0, signR.stderr);
    const targetSo = path.join(fx.root, `so2-${nc.name.replace(/\W+/g, '-')}.json`);
    fs.copyFileSync(cleanSo, targetSo);
    fs.chmodSync(targetSo, 0o600);

    const snapBefore = {
      files: fs.readdirSync(cleanTd).sort().map((f) => [f, sha256File(path.join(cleanTd, f))]),
      dbA: dumpDb(dbA.migrateMod, dbA.home),
      dbB: dumpDb(dbB.migrateMod, dbB.home),
    };
    let extra = ['--db', dbA.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath, ...nc.extra];
    if (nc.extra.includes('--omit-draft')) {
      extra = ['--db', dbA.dbPath, '--s1a-src', S1A_REPO, ...nc.extra.filter((x) => x !== '--omit-draft')];
    } else if (nc.extra[0] === '--db' || nc.extra[0] === '--tenant') {
      const idx = extra.indexOf(nc.extra[0]);
      extra.splice(idx + 1, 1, nc.extra[1]);
    }
    const r = runDeployApply({ targetDir: cleanTd, signoffFile: targetSo, keyFile: fx.keyFile, extraArgs: extra });
    assert.equal(r.status, 2, `${nc.name} 必须退出码 2，实得 0（输出 ${r.stdout}）`);
    const snapAfter = {
      files: fs.readdirSync(cleanTd).sort().map((f) => [f, sha256File(path.join(cleanTd, f))]),
      dbA: dumpDb(dbA.migrateMod, dbA.home),
      dbB: dumpDb(dbB.migrateMod, dbB.home),
    };
    assert.deepEqual(snapAfter, snapBefore, `${nc.name} 拒绝后文件 sha/目录项与两库各表必须完全不变`);
  }
});

test('R2-P2-1 与缺 draft 签名闸：--make-approval --db 缺 --threshold-draft 也拒', () => {
  const fx = makeSecureFixture();
  const dbA = initRealS1aDb(fx.root, 'home');
  const r = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--key-file', fx.keyFile,
    '--signer', 'boss', '--db', dbA.dbPath,
  ]);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('threshold-draft'));
});

test('R2-P2-2 未 reviewed 同值行不跳过、提交前 readThreshold 回读失败整体回滚', () => {
  const fx = makeSecureFixture();
  const info = initRealS1aDb(fx.root, 'home');
  const { draftPath, draft } = writeCalibratedDraft(fx.root);
  const subVal = JSON.parse(draft.thresholdsTable.rows.find((r) => r.id === 't2-nonself-cert-submit').value);

  // 预插一条 value 相同但 reviewed_at=NULL 的未复核行（version=1）
  const seed = info.migrateMod.openDb({ S1A_HOME: info.home });
  seed.prepare('INSERT INTO thresholds (id, version, value, reviewed_at, tenant_id) VALUES (?, 1, ?, NULL, ?)')
    .run('t2-nonself-cert-submit', JSON.stringify(subVal), 't-default');
  seed.close();

  const sf = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: fx.targetDir,
    extraArgs: ['--db', info.dbPath, '--threshold-draft', draftPath],
  });
  const r = runDeployApply({
    targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile,
    extraArgs: ['--db', info.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath],
  });
  assert.equal(r.status, 0, r.stderr);
  const d = info.migrateMod.openDb({ S1A_HOME: info.home });
  try {
    const rows = d.prepare("SELECT version, reviewed_at FROM thresholds WHERE id='t2-nonself-cert-submit' ORDER BY version").all();
    assert.equal(rows.length, 2, '未 reviewed 的同值行不得被幂等跳过，必须新插 version=2');
    assert.equal(rows[0].reviewed_at, null);
    assert.ok(rows[1].reviewed_at, '新插入行必须有 reviewed_at');
    const th = info.bands.readThreshold(d, 't2-nonself-cert-submit', 't-default');
    assert.equal(th.version, 2);
    assert.equal(d.prepare('SELECT COUNT(*) c FROM task_event').get().c, 0, '不写 task_event');
  } finally { d.close(); }

  // 构造「DB 写库能成功但回读 readThreshold 读不到」：afterDbWrite 把本次阈值 retired_at 置非空 → 回读 null → 全事务回滚
  const sf2 = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: fx.targetDir,
    extraArgs: ['--db', info.dbPath, '--threshold-draft', draftPath],
  });
  const tdBefore = {
    files: fs.readdirSync(fx.targetDir).sort().map((f) => [f, sha256File(path.join(fx.targetDir, f))]),
    db: dumpDb(info.migrateMod, info.home),
  };
  let errMsg = '';
  const rc = runDeployCli(
    ['--apply', '--target-dir', fx.targetDir, '--signoff-file', sf2, '--key-file', fx.keyFile,
      '--db', info.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath],
    { log: () => {}, err: (s) => { errMsg += s; } },
    { hooks: { afterDbWrite: (handle) => { handle.prepare("UPDATE thresholds SET retired_at = '2026-12-30T00:00:00.000Z' WHERE id LIKE 't2-nonself-cert-%'").run(); } } },
  );
  assert.equal(rc, 2);
  assert.ok(errMsg.includes('readThreshold') && errMsg.includes('写入/事务失败，已回滚事务并恢复文件'));
  assert.deepEqual(dumpDb(info.migrateMod, info.home), tdBefore.db, '回读失败后 thresholds/criteria_state/pointer 全部回滚');
  assert.deepEqual(fs.readdirSync(fx.targetDir).sort().map((f) => [f, sha256File(path.join(fx.targetDir, f))]), tdBefore.files);
});

test('R2-P2-3 全新 0700 空目录首装成功与中途 rename-2 失败零文件零残留', () => {
  const fx = makeSecureFixture();
  const empty1 = path.join(fx.root, 'empty-first');
  fs.mkdirSync(empty1, { mode: 0o700 });
  fs.chmodSync(empty1, 0o700);
  assert.equal(fs.readdirSync(empty1).length, 0);

  const sf1 = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: empty1 });
  const rOk = runDeployApply({
    targetDir: empty1, signoffFile: sf1, keyFile: fx.keyFile, extraArgs: ['--files-only'],
  });
  assert.equal(rOk.status, 0, rOk.stderr);
  assert.deepEqual(fs.readdirSync(empty1).sort(), ['c-reject.json', 'c-reroute.json', 'c-submit.json']);
  for (const m of DEPLOY_MAP.slice(0, 3)) {
    assert.equal(fs.readFileSync(path.join(empty1, m.target), 'utf8'), fs.readFileSync(path.join(CRITERIA_DIR, m.candidate), 'utf8'));
  }

  // 另一个全新 0700 空目录：在第 2 个文件 rename 失败（环境变量测试钩子），目录必须完全回到 0 项
  const empty2 = path.join(fx.root, 'empty-fail');
  fs.mkdirSync(empty2, { mode: 0o700 });
  fs.chmodSync(empty2, 0o700);
  const sf2 = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: empty2 });
  const rFail = runDeployApply({
    targetDir: empty2, signoffFile: sf2, keyFile: fx.keyFile,
    extraArgs: ['--files-only'], fault: 'rename-2',
  });
  assert.equal(rFail.status, 2);
  assert.ok(rFail.stderr.includes('写入/事务失败，已回滚事务并恢复文件'));
  assert.deepEqual(fs.readdirSync(empty2), [], '空目录失败回滚后必须 0 个文件、0 个 .tmp、0 个 .bak');
});

test('文件+DB 原子一致性：第 3 次 rename 失败与 DB 写失败均完整回滚零 .tmp/.bak 残留', () => {
  for (const fault of ['rename-3', 'db-fail']) {
    const fx = makeSecureFixture();
    const info = initRealS1aDb(fx.root, `home-${fault}`);
    const { draftPath } = writeCalibratedDraft(fx.root);
    const sf = runBossMakeApproval({
      keyFile: fx.keyFile, targetDir: fx.targetDir,
      extraArgs: ['--db', info.dbPath, '--threshold-draft', draftPath],
    });
    const dbBefore = dumpDb(info.migrateMod, info.home);
    const fsBefore = fx.snap();
    const r = runDeployApply({
      targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile,
      extraArgs: ['--db', info.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath],
      fault,
    });
    assert.equal(r.status, 2, `${fault}: ${r.stderr}`);
    assert.ok(r.stderr.includes('写入/事务失败，已回滚事务并恢复文件'));
    assert.deepEqual(fx.snap(), fsBefore);
    assert.deepEqual(dumpDb(info.migrateMod, info.home), dbBefore);
  }
});

test('P2-1 无 DB 纯文件场景第 3 次 rename 失败（进程内 hooks 缝）同样回滚干净', () => {
  const fx = makeSecureFixture();
  const sf = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: fx.targetDir });
  const before = fx.snap();
  let seen = 0;
  const rc = runDeployCli(
    ['--apply', '--target-dir', fx.targetDir, '--signoff-file', sf, '--key-file', fx.keyFile, '--files-only'],
    { log: () => {}, err: () => {} },
    { hooks: { beforeRename: (n) => { seen += 1; if (n === 3) throw new Error('INJECTED_3RD_RENAME'); } } },
  );
  assert.equal(rc, 2);
  assert.equal(seen, 3);
  assert.deepEqual(fx.snap(), before);
});

test('合法 HMAC 审批单 + --db 落库：readStateRow/loader 灰度防绕开、幂等与二次重签版本递增', () => {
  const fx = makeSecureFixture();
  const info = initRealS1aDb(fx.root, 'home');
  const { draftPath, draft } = writeCalibratedDraft(fx.root);
  const dbCommon = ['--db', info.dbPath, '--s1a-src', S1A_REPO, '--tenant', 't-default', '--threshold-draft', draftPath];
  const sf = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: fx.targetDir,
    extraArgs: ['--db', info.dbPath, '--threshold-draft', draftPath],
  });

  const r1 = runDeployApply({ targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile, extraArgs: dbCommon });
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = runDeployApply({ targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile, extraArgs: dbCommon });
  assert.equal(r2.status, 0);
  assert.ok(r2.stdout.includes('threshold-skip-identical'));

  const d = info.migrateMod.openDb({ S1A_HOME: info.home });
  try {
    for (const row of draft.thresholdsTable.rows) {
      assert.equal(info.bands.readThreshold(d, row.id, 't-default').version, 1);
    }
    for (const cid of ['c-submit', 'c-reroute', 'c-reject']) {
      assert.deepEqual(info.bands.readStateRow(d, cid, '2'), { threshold_state: 'derived' });
      assert.equal(d.prepare('SELECT is_current FROM criteria_state WHERE criterion_id=? AND version=?').get(cid, '2').is_current, 1);
      assert.equal(d.prepare('SELECT is_current FROM criteria_state WHERE criterion_id=? AND version=?').get(cid, '1').is_current, 0);
    }
  } finally { d.close(); }

  const actionOnlyDir = path.join(fx.root, 'action-only');
  fs.mkdirSync(actionOnlyDir);
  for (const m of DEPLOY_MAP.slice(0, 3)) fs.copyFileSync(path.join(fx.targetDir, m.target), path.join(actionOnlyDir, m.target));
  const loader = info.req(path.join(S1A_REPO, 'src/gate/loader.js'));
  for (const pct of ['100', '0']) {
    const snap = loader.open({ S1A_HOME: info.home, S1A_CRITERIA_DIR: actionOnlyDir, S1A_GRAY_PCT: pct }, 't-default');
    assert.deepEqual(snap.candidate, new Map());
    for (const cid of ['c-submit', 'c-reroute', 'c-reject']) assert.equal(snap.current.get(cid), `${cid}:2`);
  }

  // 原 S1「复用同签名改 draft value 通过」反例：现在必拒且版本不变
  const changed = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const v0 = JSON.parse(changed.thresholdsTable.rows[0].value);
  v0.band_4 = v0.band_4 === 'ask' ? 'local' : 'ask';
  changed.thresholdsTable.rows[0].value = JSON.stringify(v0);
  const draft2Path = path.join(fx.root, 'draft-v2.json');
  fs.writeFileSync(draft2Path, JSON.stringify(changed));
  const rReusedSign = runDeployApply({
    targetDir: fx.targetDir, signoffFile: sf, keyFile: fx.keyFile,
    extraArgs: ['--db', info.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draft2Path],
  });
  assert.equal(rReusedSign.status, 2, '未重签改 draft value 必须拒写');

  // 老板重签新草案后再部署 → version 递增为 2（append-only）
  const sfNew = runBossMakeApproval({
    keyFile: fx.keyFile, targetDir: fx.targetDir,
    extraArgs: ['--db', info.dbPath, '--threshold-draft', draft2Path],
  });
  const rSignedV2 = runDeployApply({
    targetDir: fx.targetDir, signoffFile: sfNew, keyFile: fx.keyFile,
    extraArgs: ['--db', info.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draft2Path],
  });
  assert.equal(rSignedV2.status, 0, rSignedV2.stderr);
  const d2 = info.migrateMod.openDb({ S1A_HOME: info.home });
  try {
    const th = info.bands.readThreshold(d2, changed.thresholdsTable.rows[0].id, 't-default');
    assert.equal(th.version, 2);
    assert.equal(JSON.parse(th.value).band_4, v0.band_4);
  } finally { d2.close(); }
});

function genBossKeypairCli() {
  const root = mkTmp('ed-kp-');
  const outDir = path.join(root, 'boss-keys');
  const r = runNode([DEPLOY_CLI, '--gen-ed25519-keypair', '--out-dir', outDir]);
  assert.equal(r.status, 0, r.stderr);
  return {
    root, outDir, r,
    privPath: path.join(outDir, 'ed25519-private.pem'),
    pubPath: path.join(outDir, 'ed25519-public.pem'),
  };
}

test('Ed25519 密钥对生成：目录 0700、私钥 0600、公钥 0644、拒覆盖非空目录、stdout 不泄露私钥', () => {
  const kp = genBossKeypairCli();
  const modeOf = (p) => fs.statSync(p).mode & 0o777;
  assert.equal(modeOf(kp.outDir), 0o700);
  assert.equal(modeOf(kp.privPath), 0o600);
  assert.equal(modeOf(kp.pubPath), 0o644);
  assert.ok(kp.r.stdout.includes(kp.pubPath));
  assert.match(kp.r.stdout, /public_key_sha256: [0-9a-f]{64}/);
  assert.equal(kp.r.stdout.includes(fs.readFileSync(kp.privPath, 'utf8')), false);
  assert.equal(kp.r.stdout.includes('PRIVATE KEY'), false);

  // 已有非空目录拒绝覆盖，原私钥字节保持不变
  const beforePriv = fs.readFileSync(kp.privPath, 'utf8');
  const again = runNode([DEPLOY_CLI, '--gen-ed25519-keypair', '--out-dir', kp.outDir]);
  assert.equal(again.status, 2);
  assert.equal(fs.readFileSync(kp.privPath, 'utf8'), beforePriv);
  // 非空任意文件也拒覆盖
  const dirtyDir = path.join(kp.root, 'dirty');
  fs.mkdirSync(dirtyDir, { mode: 0o700 });
  fs.writeFileSync(path.join(dirtyDir, 'note.txt'), 'keep me');
  assert.equal(runNode([DEPLOY_CLI, '--gen-ed25519-keypair', '--out-dir', dirtyDir]).status, 2);

  // 规范化键表：HMAC 13 键不变，Ed25519 14 键含 alg
  assert.equal(CANONICAL_KEYS.length, 13);
  assert.equal(ED25519_CANONICAL_KEYS.length, 14);
  assert.ok(ED25519_CANONICAL_KEYS.includes('alg'));
  assert.equal(Object.keys(canonicalSigningPayload({})).length, 13);
  assert.equal(Object.keys(canonicalSigningPayload({}, 'ed25519')).length, 14);
});

test('Ed25519 全流程：老板私钥 --make-approval + --db 真库 --apply --pubkey-file（服务端仅公钥）回读一致', () => {
  const fx = makeSecureFixture();
  const kp = genBossKeypairCli();
  // 模拟服务器端：单独目录只放公钥（0644），不放私钥也不放 HMAC key
  const serverOnly = path.join(kp.root, 'server-only');
  fs.mkdirSync(serverOnly, { mode: 0o700 });
  const serverPub = path.join(serverOnly, 'boss-pub.pem');
  fs.copyFileSync(kp.pubPath, serverPub);
  fs.chmodSync(serverPub, 0o644);

  const dbA = initRealS1aDb(fx.root, 'ed-home');
  const { draftPath, draft } = writeCalibratedDraft(fx.root);
  const approvalOut = path.join(kp.root, 'boss-ed-approval.json');

  const mk = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--ed25519-key-file', kp.privPath,
    '--signer', 'boss-l1', '--db', dbA.dbPath, '--threshold-draft', draftPath,
    '--ttl-seconds', '3600', '--approval-out', approvalOut,
  ], { env: { ...process.env, GATE_SIGNOFF_KEY_FILE: '' } });
  assert.equal(mk.status, 0, mk.stderr);
  assert.equal(fs.statSync(approvalOut).mode & 0o777, 0o600);
  assert.ok(mk.stderr.includes('band_0..9='));
  const approval = JSON.parse(fs.readFileSync(approvalOut, 'utf8'));
  assert.equal(approval.alg, 'ed25519');
  assert.equal(Buffer.from(approval.signoff, 'base64url').length, 64);
  assert.ok(approval.thresholds_preview && approval.thresholds_preview.rows.length === 3);

  // loadDraftValueMap 直读草案 + 阈值哈希与审批单一致
  const loadedMap = loadDraftValueMap(draftPath);
  assert.equal(loadedMap.size, 3);
  const expectedEntries = [...loadedMap.entries()]
    .map(([ref, value]) => ({ threshold_ref: ref, tenant_id: 't-default', value: validateBandValue(value) }));
  assert.equal(computeThresholdsSha256(expectedEntries), approval.thresholds_sha256);

  const cleanEnv = { ...process.env, GATE_SIGNOFF_KEY_FILE: '', GATE_SIGNOFF_ED25519_PRIVKEY_FILE: '' };
  const applied = runNode([
    DEPLOY_CLI, '--apply', '--target-dir', fx.targetDir, '--signoff-file', approvalOut,
    '--pubkey-file', serverPub, '--db', dbA.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath,
  ], { env: cleanEnv });
  assert.equal(applied.status, 0, `${applied.stderr}\n${applied.stdout}`);
  assert.ok(applied.stdout.includes('Ed25519 签名校验通过'));
  assert.ok(!applied.stdout.includes('HMAC-SHA256 签名校验通过'));
  assert.deepEqual(fs.readdirSync(serverOnly), ['boss-pub.pem']);

  const d = dbA.migrateMod.openDb({ S1A_HOME: dbA.home });
  try {
    for (const row of draft.thresholdsTable.rows) {
      const th = dbA.bands.readThreshold(d, row.id, 't-default');
      assert.ok(th);
      assert.deepEqual(JSON.parse(th.value), JSON.parse(row.value));
    }
  } finally { d.close(); }
});

test('Ed25519 攻击面：异私钥伪造、公钥降级 HMAC、篡改阈值、私钥 0644 全 rc=2 且零副作用', () => {
  const fx = makeSecureFixture();
  const kp = genBossKeypairCli();
  const attacker = genBossKeypairCli();
  const dbA = initRealS1aDb(fx.root, 'ed-atk-home');
  const { draftPath } = writeCalibratedDraft(fx.root);
  const dbExtra = ['--db', dbA.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath];

  const goodMk = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--ed25519-key-file', kp.privPath,
    '--signer', 'boss-l1', '--db', dbA.dbPath, '--threshold-draft', draftPath,
  ]);
  assert.equal(goodMk.status, 0, goodMk.stderr);
  const goodApproval = JSON.parse(goodMk.stdout);
  const cleanEnv = { ...process.env, GATE_SIGNOFF_KEY_FILE: '', GATE_SIGNOFF_ED25519_PRIVKEY_FILE: '', GATE_SIGNOFF_ED25519_PUBKEY_FILE: '' };
  const tryApply = (soObj, extra = []) => {
    const p = path.join(mkTmp('ed-so-'), 'so.json');
    fs.writeFileSync(p, JSON.stringify(soObj), { mode: 0o600 });
    fs.chmodSync(p, 0o600);
    return runNode([
      DEPLOY_CLI, '--apply', '--target-dir', fx.targetDir, '--signoff-file', p,
      '--pubkey-file', kp.pubPath, ...extra,
    ], { env: cleanEnv });
  };
  const before = { files: fx.snap(), db: dumpDb(dbA.migrateMod, dbA.home) };
  const assertRejectedClean = (r, label, matchRe) => {
    assert.equal(r.status, 2, `${label} 必须 rc=2：${r.stdout}`);
    assert.ok(r.stderr.includes('预检/验签未通过（零写入）'), `${label}: ${r.stderr}`);
    if (matchRe) assert.ok(matchRe.test(r.stderr), `${label} 文案不符：${r.stderr}`);
    assert.deepEqual(fx.snap(), before.files, `${label} 文件不得变化`);
    assert.deepEqual(dumpDb(dbA.migrateMod, dbA.home), before.db, `${label} DB 不得变化`);
  };

  // ① 攻击者只有公钥，用自己的另一把 Ed25519 私钥签发同字段审批单
  const forgedMk = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--ed25519-key-file', attacker.privPath,
    '--signer', 'attacker', '--db', dbA.dbPath, '--threshold-draft', draftPath,
  ]);
  assert.equal(forgedMk.status, 0, forgedMk.stderr);
  assertRejectedClean(tryApply(JSON.parse(forgedMk.stdout), dbExtra), '异私钥伪造', /Ed25519 签名验证失败/);

  // ② 降级攻击 A：攻击者拿公钥文件当 HMAC --key-file 自签 HMAC 审批单，alg 缺省或改 hmac-sha256
  const pubAsHmacKey = path.join(kp.root, 'pub-as-hmac.key');
  fs.copyFileSync(kp.pubPath, pubAsHmacKey);
  fs.chmodSync(pubAsHmacKey, 0o600);
  const hmacWithPubMk = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--key-file', pubAsHmacKey,
    '--signer', 'attacker', '--db', dbA.dbPath, '--threshold-draft', draftPath,
  ]);
  assert.equal(hmacWithPubMk.status, 0, hmacWithPubMk.stderr);
  const hmacObj = JSON.parse(hmacWithPubMk.stdout);
  assertRejectedClean(tryApply(hmacObj, dbExtra), '公钥冒充 HMAC（alg 缺省）', /拒绝降级 HMAC/);
  assertRejectedClean(tryApply({ ...hmacObj, alg: 'hmac-sha256' }, dbExtra), '公钥冒充 HMAC（alg=hmac-sha256）', /拒绝降级 HMAC/);
  // 真老板 HMAC 签名混到公钥验签入口同样拒（公钥在场绝不退回 HMAC）
  const hmacBoss = runBossMakeApproval({ keyFile: fx.keyFile, targetDir: fx.targetDir });
  assertRejectedClean(tryApply(JSON.parse(fs.readFileSync(hmacBoss, 'utf8')), dbExtra), '混传 HMAC 审批单', /拒绝降级 HMAC/);

  // ③ 篡改阈值（改草案某档 value 使 thresholds_sha256 不符；或直接改审批单字段）
  const tamperedDraft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const v0 = JSON.parse(tamperedDraft.thresholdsTable.rows[0].value);
  v0.band_3 = v0.band_3 === 'ask' ? 'local' : 'ask';
  tamperedDraft.thresholdsTable.rows[0].value = JSON.stringify(v0);
  const tamperedDraftPath = path.join(fx.root, 'ed-tampered-draft.json');
  fs.writeFileSync(tamperedDraftPath, JSON.stringify(tamperedDraft));
  assertRejectedClean(
    tryApply(goodApproval, ['--db', dbA.dbPath, '--s1a-src', S1A_REPO, '--threshold-draft', tamperedDraftPath]),
    '篡改草案 band 值', /thresholds_sha256/,
  );
  const tamperedField = { ...goodApproval, signer: 'evil-root' };
  assertRejectedClean(tryApply(tamperedField, dbExtra), '篡改 signer 字段', /Ed25519 签名验证失败/);
  // 非规范 base64url 或长度不对签名同样拒
  assertRejectedClean(tryApply({ ...goodApproval, signoff: 'AAAA' }, dbExtra), '短签名', /64 字节/);

  // ④ 私钥权限 0644（或软链）时 --make-approval 拒签
  fs.chmodSync(kp.privPath, 0o644);
  const loosePriv = runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--ed25519-key-file', kp.privPath,
    '--signer', 'boss-l1', '--db', dbA.dbPath, '--threshold-draft', draftPath,
  ]);
  assert.equal(loosePriv.status, 2);
  assert.ok(loosePriv.stderr.includes('0600/0400'));
  fs.chmodSync(kp.privPath, 0o600);
  const linkPriv = path.join(kp.root, 'link-priv.pem');
  fs.symlinkSync(kp.privPath, linkPriv);
  assert.equal(runNode([
    DEPLOY_CLI, '--make-approval', '--target-dir', fx.targetDir, '--ed25519-key-file', linkPriv,
    '--signer', 'boss-l1',
  ]).status, 2);
});

test('offline-sign 跨机签署：远端服务器路径原样规范化签名、公钥验签通过，非法路径与 --apply 携带均 rc=2', () => {
  const fx = makeSecureFixture();
  const kp = genBossKeypairCli();
  const { draftPath } = writeCalibratedDraft(fx.root);
  const approvalOut = path.join(kp.root, 'offline-so.json');

  const mk = runNode([
    DEPLOY_CLI, '--make-approval', '--offline-sign', '--target-dir', '/var/lib/sofagent/s1a/criteria/./',
    '--db', '//var/lib/sofagent/s1a/s1a.db', '--threshold-draft', draftPath,
    '--ed25519-key-file', kp.privPath, '--signer', 'boss-l1', '--ttl-seconds', '1800', '--approval-out', approvalOut,
  ]);
  assert.equal(mk.status, 0, mk.stderr);
  assert.ok(mk.stderr.includes('offline_sign=true target_dir=/var/lib/sofagent/s1a/criteria db_path=/var/lib/sofagent/s1a/s1a.db'));
  const so = JSON.parse(fs.readFileSync(approvalOut, 'utf8'));
  assert.equal(so.target_dir, '/var/lib/sofagent/s1a/criteria');
  assert.equal(so.db_path, '/var/lib/sofagent/s1a/s1a.db');
  assert.equal(so.alg, 'ed25519');
  const pubObj = crypto.createPublicKey(fs.readFileSync(kp.pubPath, 'utf8'));
  const sigOk = crypto.verify(null, Buffer.from(canonicalJsonString(so, 'ed25519'), 'utf8'), pubObj, Buffer.from(so.signoff, 'base64url'));
  assert.equal(sigOk, true);

  // --print-signing-payload --offline-sign 同样不触本机 realpath
  const pp = runNode([
    DEPLOY_CLI, '--print-signing-payload', '--offline-sign',
    '--target-dir', '/var/lib/sofagent/s1a/criteria', '--db', '/var/lib/sofagent/s1a/s1a.db',
    '--threshold-draft', draftPath,
  ]);
  assert.equal(pp.status, 0, pp.stderr);
  const payload = JSON.parse(pp.stdout);
  assert.equal(payload.target_dir, '/var/lib/sofagent/s1a/criteria');
  assert.equal(payload.db_path, '/var/lib/sofagent/s1a/s1a.db');

  const badArgs = [
    ['--target-dir', 'foo'],
    ['--target-dir', ''],
    ['--target-dir', '/var/lib\nbad'],
    ['--target-dir', '/../../etc/passwd'],
    ['--target-dir', '/var/lib/sofagent/../../etc'],
  ];
  for (const extra of badArgs) {
    const r = runNode([
      DEPLOY_CLI, '--make-approval', '--offline-sign', '--signer', 'boss',
      '--ed25519-key-file', kp.privPath, ...extra,
    ]);
    assert.equal(r.status, 2, `${JSON.stringify(extra)} 须 rc=2`);
  }
  for (const badDb of ['relative.db', '', '/var/db\nbad']) {
    const r = runNode([
      DEPLOY_CLI, '--make-approval', '--offline-sign', '--signer', 'boss', '--target-dir', '/var/lib/sofagent/s1a/criteria',
      '--ed25519-key-file', kp.privPath, '--db', badDb, '--threshold-draft', draftPath,
    ]);
    assert.equal(r.status, 2, `--db ${JSON.stringify(badDb)} 须 rc=2`);
  }

  // --apply 携带 --offline-sign 直接拒绝（防误以为能跳过服务器 realpath 校验）
  const applyOffline = runNode([
    DEPLOY_CLI, '--apply', '--offline-sign', '--target-dir', fx.targetDir, '--signoff-file', approvalOut,
    '--pubkey-file', kp.pubPath, '--files-only',
  ]);
  assert.equal(applyOffline.status, 2);
  assert.ok(applyOffline.stderr.includes('--apply 不支持 --offline-sign'));
});

test('offline-sign 真库落库兼容：真实 realpath 字符串离线签 → --apply --pubkey-file 成功，错路径拒写', () => {
  const fx = makeSecureFixture();
  const kp = genBossKeypairCli();
  const info = initRealS1aDb(fx.root, 'offline-home');
  const { draftPath, draft } = writeCalibratedDraft(fx.root);
  const realTd = fs.realpathSync(fx.targetDir);
  const realDb = fs.realpathSync(info.dbPath);

  // 用带尾斜杠的真实服务器路径字符串离线签（本机不做 realpath，规范化后恰等于服务器 realpath）
  const mk = runNode([
    DEPLOY_CLI, '--make-approval', '--offline-sign', '--target-dir', `${realTd}/`,
    '--db', realDb, '--threshold-draft', draftPath,
    '--ed25519-key-file', kp.privPath, '--signer', 'boss-l1',
  ]);
  assert.equal(mk.status, 0, mk.stderr);
  const soPath = path.join(kp.root, 'offline-apply-so.json');
  fs.writeFileSync(soPath, mk.stdout, { mode: 0o600 });
  fs.chmodSync(soPath, 0o600);

  const applied = runNode([
    DEPLOY_CLI, '--apply', '--target-dir', realTd, '--signoff-file', soPath,
    '--pubkey-file', kp.pubPath, '--db', realDb, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath,
  ]);
  assert.equal(applied.status, 0, `${applied.stderr}\n${applied.stdout}`);
  assert.ok(applied.stdout.includes('Ed25519 签名校验通过'));
  const d = info.migrateMod.openDb({ S1A_HOME: info.home });
  try {
    for (const row of draft.thresholdsTable.rows) {
      const th = info.bands.readThreshold(d, row.id, 't-default');
      assert.ok(th);
      assert.deepEqual(JSON.parse(th.value), JSON.parse(row.value));
    }
  } finally { d.close(); }

  // 离线签署时 target_dir 多一个目录前缀 → 服务器 realpath 比对不符，rc=2 拒写
  const cleanTd = path.join(fx.root, 'offline-neg-target');
  fs.mkdirSync(cleanTd, { mode: 0o755 });
  for (const m of DEPLOY_MAP.slice(0, 3)) fs.writeFileSync(path.join(cleanTd, m.target), `{"old":"${m.target}"}\n`);
  const wrongTd = `/wrong-prefix${fs.realpathSync(cleanTd)}`;
  const badMk = runNode([
    DEPLOY_CLI, '--make-approval', '--offline-sign', '--target-dir', wrongTd,
    '--db', realDb, '--threshold-draft', draftPath,
    '--ed25519-key-file', kp.privPath, '--signer', 'boss-l1',
  ]);
  assert.equal(badMk.status, 0, badMk.stderr);
  const badSo = path.join(kp.root, 'offline-bad-so.json');
  fs.writeFileSync(badSo, badMk.stdout, { mode: 0o600 });
  const badApply = runNode([
    DEPLOY_CLI, '--apply', '--target-dir', cleanTd, '--signoff-file', badSo,
    '--pubkey-file', kp.pubPath, '--db', realDb, '--s1a-src', S1A_REPO, '--threshold-draft', draftPath,
  ]);
  assert.equal(badApply.status, 2);
  assert.ok(badApply.stderr.includes('target_dir') && badApply.stderr.includes('预检/验签未通过（零写入）'));
  for (const m of DEPLOY_MAP.slice(0, 3)) {
    assert.equal(fs.readFileSync(path.join(cleanTd, m.target), 'utf8'), `{"old":"${m.target}"}\n`);
  }
});

test('官方 releaseComplianceScan 与 scanSecrets+自包含：8 文件 0 findings', () => {
  const relFiles = [
    'apps/channel-dsh/station/gate-calibration/criteria/action-submit.json',
    'apps/channel-dsh/station/gate-calibration/criteria/action-reroute.json',
    'apps/channel-dsh/station/gate-calibration/criteria/action-reject.json',
    'apps/channel-dsh/station/gate-calibration/criteria/egress-risk.json',
    'apps/channel-dsh/station/gate-calibration/calibrate.mjs',
    'apps/channel-dsh/station/gate-calibration/deploy-signed.mjs',
    'apps/channel-dsh/station/gate-calibration/README.md',
    'apps/channel-dsh/test/gate-calibration.test.mjs',
  ];
  const items = relFiles.map((rel) => ({ path: rel, content: fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8') }));
  assert.deepEqual(releaseComplianceScan(items), { ok: true, findings: [] });
  const re = buildSelfContainmentRegex();
  for (const it of items) {
    assert.equal(re.test(it.content), false);
    assert.equal(scanSecrets(it.content).ok, true);
  }
});
