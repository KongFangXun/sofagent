import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync as realExecFileSync, spawnSync as realSpawnSync, spawn as realSpawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const upgradeMod = await import('../station/upgrade.mjs');
const { parseSummary, shouldRollback, planFileSync, runUpgrade, applyWithBackup, isProtectedOntologyTarget } = upgradeMod;
const modulePath = fileURLToPath(new URL('../station/upgrade.mjs', import.meta.url));
const moduleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'station');

function line({ pass = 10, partial = 1, notMeasured = 0, fail = 0, baseline = 0 } = {}) {
  return `SUMMARY | 真实通过 ${pass} · 部分通过 ${partial} · not-measured ${notMeasured} · FAIL ${fail} · 基线已记 ${baseline}`;
}

function makeTemp(t, label = 'upg-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 构造隔离的源目录、目标目录与计划说明、执行器桩：systemctl 与 bash 验收用内存桩，node/npm 透传真实子进程。
function setupFixture(t, { files = ['src/a.mjs'], targetFiles = {}, serviceUnits = ['svc-a.service'], planExtra = {} } = {}) {
  const root = makeTemp(t);
  const sourceRoot = path.join(root, 'source');
  const targetDir = path.join(root, 'target');
  const groupSrc = path.join(sourceRoot, 'pkg');
  fs.mkdirSync(path.join(groupSrc, 'src'), { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(groupSrc, 'src', 'a.mjs'), 'export const v = "new";\n');
  for (const [rel, content] of Object.entries(targetFiles)) {
    const p = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  const acceptancePath = path.join(root, 'acceptance.sh');
  fs.writeFileSync(acceptancePath, '#!/usr/bin/env bash\necho stub\n', { mode: 0o755 });
  const lockFile = path.join(root, 'state', 'lock.json');
  const plan = {
    groups: [{
      name: 'main',
      sourceSubdir: 'pkg',
      targetSubdir: targetDir,
      files,
      serviceUnits,
    }],
    skipNativePreflight: true,
    ...planExtra,
  };
  return { root, sourceRoot, targetDir, groupSrc, acceptancePath, lockFile, plan, serviceUnits };
}

function makeMockDeps({ serviceState = {}, acceptQueue = [], onRestart, execCalls, realBash = false } = {}) {
  const calls = { restarts: [], systemctl: [], bash: [], all: execCalls || [] };
  let accIdx = 0;
  const execFileSync = (cmd, args, opts) => {
    calls.all.push({ cmd, args });
    if (cmd === 'systemctl') {
      calls.systemctl.push(args);
      if (args[0] === 'restart') {
        const unit = args[1];
        calls.restarts.push(unit);
        if (onRestart) onRestart(unit, calls.restarts.length, serviceState);
        return '';
      }
      if (args[0] === 'is-active') {
        const state = serviceState[args[1]] ?? 'active';
        if (state === 'active') return 'active\n';
        const err = new Error('inactive');
        err.status = 3;
        err.stdout = `${state}\n`;
        err.stderr = '';
        throw err;
      }
      return '';
    }
    if (cmd === 'bash') {
      calls.bash.push(args);
      if (realBash) return realExecFileSync(cmd, args, opts);
      if (acceptQueue.length === 0) throw new Error('unexpected bash call with empty acceptQueue');
      const item = acceptQueue[Math.min(accIdx++, acceptQueue.length - 1)];
      if (item && typeof item === 'object' && 'throw' in item) throw item.throw;
      if (item && typeof item === 'object' && 'stdout' in item) {
        if (item.status && item.status !== 0) {
          const err = new Error('non-zero');
          err.status = item.status;
          err.stdout = item.stdout;
          err.stderr = item.stderr || '';
          throw err;
        }
        return item.stdout;
      }
      return String(item);
    }
    return realExecFileSync(cmd, args, opts);
  };
  return { execFileSync, calls };
}

test('parseSummary: 正常解析五个整数计数（带前后普通日志行）', () => {
  const rawLine = line({ pass: 20, partial: 2, notMeasured: 4, fail: 5, baseline: 7 });
  const text = `some log\nnot-a-summary: hello\nnoise\n${rawLine}\n`;
  assert.deepEqual(parseSummary(text), { pass: 20, partial: 2, notMeasured: 4, fail: 5, baseline: 7, raw: rawLine });
});

test('parseSummary: 空文本、无 SUMMARY、非数字或格式残缺返回 null', () => {
  assert.equal(parseSummary(''), null);
  assert.equal(parseSummary(null), null);
  assert.equal(parseSummary('all good\nrc=0\n'), null);
  assert.equal(parseSummary('SUMMARY | 真实通过 1 · 部分通过 0 · not-measured 0 · FAIL abc · 基线已记 0'), null);
  assert.equal(parseSummary('SUMMARY | 真实通过 -1 · 部分通过 0 · not-measured 0 · FAIL 0 · 基线已记 0'), null);
  assert.equal(parseSummary(`${line({ fail: 0 })}\nSUMMARY | broken`), null);
});

test('shouldRollback: 新增 FAIL、服务掉线、SUMMARY 解析失败判回滚；FAIL 与 pass/partial 均不退化不误回滚', () => {
  const base = parseSummary(line({ pass: 9, fail: 1 }));
  const sameFail = parseSummary(line({ pass: 10, fail: 1 }));
  assert.deepEqual(shouldRollback({ baseSummary: base, newSummary: sameFail, servicesBefore: { a: 'active' }, servicesAfter: { a: 'active' } }), { rollback: false, reasons: [] });
  assert.equal(shouldRollback({ baseSummary: base, newSummary: parseSummary(line({ fail: 0 })), servicesAfter: { a: 'active' } }).rollback, false);

  const r1 = shouldRollback({ baseSummary: base, newSummary: parseSummary(line({ fail: 2 })), servicesAfter: { a: 'active' } });
  assert.equal(r1.rollback, true);
  assert.ok(r1.reasons.some((r) => r.startsWith('FAIL_INCREASED')));

  const r2 = shouldRollback({ baseSummary: base, newSummary: sameFail, servicesBefore: { a: 'active', b: 'inactive' }, servicesAfter: { a: 'inactive', b: 'inactive' } });
  assert.equal(r2.rollback, true);
  assert.ok(r2.reasons.some((r) => r.includes('a')));

  // 目标服务集（出现在 servicesAfter 中）即使升级前不 active，升级后也必须 active
  const r3 = shouldRollback({ baseSummary: base, newSummary: sameFail, servicesBefore: { b: 'inactive' }, servicesAfter: { b: 'inactive' } });
  assert.equal(r3.rollback, true);

  const r4 = shouldRollback({ baseSummary: base, newSummary: null, servicesBefore: { a: 'active' }, servicesAfter: { a: 'active' } });
  assert.equal(r4.rollback, true);
  assert.ok(r4.reasons.some((r) => r.startsWith('ACCEPTANCE_PARSE_FAILED')));
});

test('shouldRollback R1-C-4: FAIL 不变但 pass 大跌 / partial 与 notMeasured 暴涨也判回滚；好转不判回滚', async (t) => {
  const base = parseSummary(line({ pass: 15, partial: 2, notMeasured: 0, fail: 0 }));
  const degraded = parseSummary(line({ pass: 5, partial: 12, notMeasured: 3, fail: 0 }));
  const r = shouldRollback({ baseSummary: base, newSummary: degraded, servicesAfter: { a: 'active' } });
  assert.equal(r.rollback, true);
  assert.ok(r.reasons.some((x) => x.includes('SUMMARY_REGRESSION: pass 15->5')), JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.includes('SUMMARY_REGRESSION: partial 2->12')), JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.includes('SUMMARY_REGRESSION: notMeasured 0->3')), JSON.stringify(r.reasons));

  const improved = parseSummary(line({ pass: 17, partial: 0, notMeasured: 0, fail: 0 }));
  assert.deepEqual(
    shouldRollback({ baseSummary: base, newSummary: improved, servicesBefore: { a: 'active' }, servicesAfter: { a: 'active' } }),
    { rollback: false, reasons: [] },
  );

  // 端到端验证 pass 15->5 会触发回滚
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'PASS_REG_OLD' } });
  const mock = makeMockDeps({
    acceptQueue: [
      line({ pass: 15, partial: 2, fail: 0 }),
      line({ pass: 5, partial: 12, notMeasured: 3, fail: 0 }),
      line({ pass: 15, partial: 2, fail: 0 }),
    ],
  });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true);
  assert.ok(receipt.reasons.some((x) => x.includes('SUMMARY_REGRESSION: pass 15->5')));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'PASS_REG_OLD');
});

test('白名单安全：拒绝 .. 逃逸、绝对路径、空清单、越界路径，允许合法相对路径', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'ok.mjs'), 'ok\n');
    const base = { sourceRoot: root, targetRoot: path.join(root, 'dst') };
    for (const bad of [['../escape.mjs'], ['/etc/passwd'], ['src/../../escape.mjs'], ['a/../../../b'], [], ['.']]) {
      assert.throws(() => planFileSync({ ...base, files: bad }), /INVALID_WHITELIST/);
    }
    const ok = planFileSync({ ...base, files: ['src/ok.mjs'] });
    assert.equal(ok.length, 1);
    assert.equal(ok[0].existsBefore, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('端到端 --apply 成功：白名单原子更新、非白名单文件保留、FAIL 持平不回滚、真实 acceptance.sh 契约', async (t) => {
  const fx = setupFixture(t, {
    files: ['src/a.mjs', 'src/new.mjs', 'test/a.test.mjs'],
    targetFiles: { 'src/a.mjs': 'export const v = "old";\n', 'keep.txt': 'do-not-touch', 'src/extra.mjs': 'keep-extra' },
  });
  fs.writeFileSync(path.join(fx.groupSrc, 'src', 'new.mjs'), 'export const n = 1;\n');
  fs.mkdirSync(path.join(fx.groupSrc, 'test'), { recursive: true });
  fs.writeFileSync(path.join(fx.groupSrc, 'test', 'a.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/a.mjs';\ntest('v', () => assert.equal(v, 'new'));\n`);
  assert.ok(fs.existsSync(moduleDir));

  // 用真实 bash 脚本输出两次验收 SUMMARY（FAIL 恒为 1，验证不误回滚）
  const counterFile = path.join(fx.root, 'acc-count');
  fs.writeFileSync(counterFile, '0');
  fs.writeFileSync(fx.acceptancePath, `#!/usr/bin/env bash\nn=$(cat "${counterFile}")\necho "$((n+1))" > "${counterFile}"\nif [ "$n" -eq 0 ]; then\necho "${line({ pass: 10, fail: 1 })}"\nelse\necho "${line({ pass: 12, fail: 1 })}"\nfi\n`);

  const mock = makeMockDeps({ realBash: true });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'upgraded', JSON.stringify(receipt));
  assert.equal(receipt.filesApplied, 3);
  assert.equal(receipt.baseSummary.fail, 1);
  assert.equal(receipt.newSummary.pass, 12);
  assert.ok(fs.existsSync(receipt.backupRoot));
  assert.equal(fs.readFileSync(path.join(receipt.backupRoot, 'tree', fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "old";\n');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "new";\n');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'new.mjs'), 'utf8'), 'export const n = 1;\n');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'keep.txt'), 'utf8'), 'do-not-touch');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'extra.mjs'), 'utf8'), 'keep-extra');
  assert.equal(fs.existsSync(path.join(fx.targetDir, 'src', 'a.mjs.upg-tmp')), false);
  assert.deepEqual(mock.calls.restarts, ['svc-a.service']);
  assert.equal(fs.existsSync(fx.lockFile), false, '锁文件应在结束后释放');
});

test('端到端 --apply 失败回滚（新增 FAIL）：恢复原文件、删除新增文件、再次重启服务', async (t) => {
  const fx = setupFixture(t, {
    files: ['src/a.mjs', 'src/new.mjs'],
    targetFiles: { 'src/a.mjs': 'ORIGINAL_CONTENT' },
  });
  fs.writeFileSync(path.join(fx.groupSrc, 'src', 'new.mjs'), 'NEW_FILE');
  const serviceState = { 'svc-a.service': 'active' };
  const mock = makeMockDeps({
    serviceState,
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 8, fail: 3 }), line({ pass: 10, fail: 0 })],
  });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true);
  assert.ok(receipt.reasons.some((r) => r.startsWith('FAIL_INCREASED')));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'ORIGINAL_CONTENT');
  assert.equal(fs.existsSync(path.join(fx.targetDir, 'src', 'new.mjs')), false, '本次新增文件回滚时必须删除');
  assert.deepEqual(mock.calls.restarts, ['svc-a.service', 'svc-a.service']);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('端到端 --apply 失败回滚（重启后服务非 active 即回滚，恢复后再拉起）', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'OLD_A' } });
  const serviceState = { 'svc-a.service': 'active' };
  let restartCount = 0;
  const mock = makeMockDeps({
    serviceState,
    onRestart: () => {
      restartCount++;
      // 第一次重启后服务假死，回滚重启时恢复
      serviceState['svc-a.service'] = restartCount === 1 ? 'failed' : 'active';
    },
    acceptQueue: [line({ fail: 0 })],
  });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'OLD_A');
  assert.deepEqual(mock.calls.restarts, ['svc-a.service', 'svc-a.service']);
});

test('基线验收自身无 SUMMARY 或非零退出：中止升级且目标文件不变', async (t) => {
  for (const badItem of ['no summary here\n', { stdout: line({ fail: 0 }), status: 1 }]) {
    const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'BASELINE_KEEP' } });
    const mock = makeMockDeps({ acceptQueue: [badItem] });
    const receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock.execFileSync },
    );
    assert.equal(receipt.status, 'aborted');
    assert.equal(receipt.errorCode, 'ACCEPTANCE_PARSE_FAILED');
    assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'BASELINE_KEEP');
    assert.deepEqual(mock.calls.restarts, []);
    assert.equal(fs.existsSync(fx.lockFile), false);
  }
});

test('沙箱测试失败：不备份不改生产并返回非零状态', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'PROD_OLD' } });
  fx.plan.groups[0].sandboxTests = [['node', '-e', 'process.exit(9)']];
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted');
  assert.equal(receipt.errorCode, 'SANDBOX_TESTS_FAILED');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'PROD_OLD');
  assert.ok(!receipt.backupRoot || !fs.existsSync(receipt.backupRoot));
  assert.deepEqual(mock.calls.restarts, []);
});

test('--dry-run 不写目标目录、不跑 systemctl restart、不执行验收；默认 preview 也不写目标', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'DRY_OLD' } });
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const dry = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, dryRun: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(dry.status, 'dry_run');
  assert.equal(dry.filesPlanned.length, 1);
  assert.deepEqual(dry.restartUnits, ['svc-a.service']);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'DRY_OLD');
  assert.deepEqual(mock.calls.restarts, []);
  assert.deepEqual(mock.calls.bash, []);

  const preview = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(preview.status, 'preview');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'DRY_OLD');
  assert.deepEqual(mock.calls.restarts, []);
});

test('并发锁：已存在未过期锁文件时拒绝第二次升级且不删别人的锁', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'LOCK_OLD' } });
  fs.mkdirSync(path.dirname(fx.lockFile), { recursive: true });
  const existing = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'other-holder' });
  fs.writeFileSync(fx.lockFile, existing);
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted');
  assert.equal(receipt.errorCode, 'LOCKED');
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), existing);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'LOCK_OLD');
  assert.deepEqual(mock.calls.restarts, []);
});

// ---------------- 第 2 轮退修新增回归测试 ----------------

test('R2 问题1a：源白名单文件为 symlink 指向外部文件时直接拒绝且零写入', async (t) => {
  const fx = setupFixture(t, { files: ['src/leak.mjs'], targetFiles: { 'src/a.mjs': 'KEEP_A' } });
  const outsideSecret = path.join(fx.root, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_CONTENT');
  fs.symlinkSync(outsideSecret, path.join(fx.groupSrc, 'src', 'leak.mjs'));
  assert.throws(() => planFileSync({ sourceRoot: fx.groupSrc, targetRoot: fx.targetDir, files: ['src/leak.mjs'] }), /SYMLINK_SOURCE_REJECTED/);
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted');
  assert.equal(receipt.errorCode, 'INVALID_WHITELIST');
  assert.equal(fs.existsSync(path.join(fx.targetDir, 'src', 'leak.mjs')), false);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'KEEP_A');
  assert.deepEqual(mock.calls.restarts, []);
});

test('R2 问题1b：目标中间目录为 symlink 指向外部目录时拒绝逃逸写入', async (t) => {
  const fx = setupFixture(t, { files: ['sub/evil.mjs'], targetFiles: { 'src/a.mjs': 'KEEP_A' } });
  fs.mkdirSync(path.join(fx.groupSrc, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(fx.groupSrc, 'sub', 'evil.mjs'), 'ESCAPED_WRITE');
  const outsideDir = path.join(fx.root, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(fx.targetDir, 'sub'));
  assert.throws(() => planFileSync({ sourceRoot: fx.groupSrc, targetRoot: fx.targetDir, files: ['sub/evil.mjs'] }), /INVALID_WHITELIST/);
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted');
  assert.equal(receipt.errorCode, 'INVALID_WHITELIST');
  assert.equal(fs.existsSync(path.join(outsideDir, 'evil.mjs')), false, '不得写到目标目录之外');
  assert.deepEqual(mock.calls.restarts, []);
});

test('R2 问题2：systemctl is-active stdout 为空串且 rc=0 时不判 active，触发回滚', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'EMPTY_ISACTIVE_OLD' } });
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 }), line({ fail: 0 })] });
  let isActiveCalls = 0;
  const baseExec = mock.execFileSync;
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl' && args[0] === 'is-active') {
      isActiveCalls++;
      // 升级前查询返回 active，升级后查询返回空串 + rc=0
      if (isActiveCalls > 1) return '';
      return 'active\n';
    }
    return baseExec(cmd, args, opts);
  };
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.ok(receipt.reasons.some((r) => r.startsWith('SERVICE_NOT_ACTIVE')));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'EMPTY_ISACTIVE_OLD');
});

test('R2 问题3：回滚阶段 systemctl restart rc=1 时 rollbackHealthy=false 且回执带 restarts 与原因', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'RB_RESTART_OLD' } });
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ fail: 0 }), line({ fail: 4 }), line({ fail: 0 })],
  });
  let restartNo = 0;
  const baseExec = mock.execFileSync;
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl' && args[0] === 'restart') {
      restartNo++;
      if (restartNo === 2) {
        const err = new Error('restart failed on rollback');
        err.status = 1;
        err.stdout = '';
        err.stderr = 'mock rollback restart failure';
        throw err;
      }
    }
    return baseExec(cmd, args, opts);
  };
  const origErr = console.error;
  let alerted = false;
  console.error = (...a) => { alerted = true; origErr(...a); };
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: execWrap },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(receipt.status, 'rolled_back');
  assert.equal(receipt.rollbackHealthy, false);
  assert.ok(Array.isArray(receipt.restarts) && receipt.restarts.length >= 1);
  assert.ok(receipt.restarts.some((r) => r.status === 1 && r.ok === false));
  assert.ok(receipt.rollbackErrors.some((r) => r.includes('ROLLBACK_RESTART_FAILED')));
  assert.equal(alerted, true, '不健康回滚必须打印 ALERT');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'RB_RESTART_OLD');
});

test('R2 问题4：省略 nativeCheckDirs 且 nativePackages 不存在时必预检失败，不改目标', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'NATIVE_OLD' }, planExtra: { nativePackages: ['nonexistent-pkg-xyz'] } });
  delete fx.plan.skipNativePreflight;
  delete fx.plan.nativeCheckDirs;
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted', JSON.stringify(receipt));
  assert.equal(receipt.errorCode, 'NATIVE_ABI_CHECK_FAILED');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'NATIVE_OLD');
  assert.deepEqual(mock.calls.restarts, []);
});

test('R2 观察项1：输出含多于 1 条 SUMMARY 行时 parseSummary 返回 null', () => {
  const a = line({ pass: 10, fail: 5 });
  const b = line({ pass: 20, fail: 0 });
  assert.equal(parseSummary(`${a}\n${b}\n`), null);
  assert.equal(parseSummary(`${b}\n${a}\n`), null);
  assert.equal(parseSummary(`${a}\nSUMMARY bogus\n`), null);
});

test('R2 观察项2（新契约）：死 PID 未过期锁绝不自动回收删除，acquireLock 与 runUpgrade 均 fail-closed', async (t) => {
  const { acquireLock, releaseLock } = upgradeMod;
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'DEADPID_OLD' } });
  const child = realSpawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  let deadPid = child.pid;
  try { process.kill(deadPid, 0); deadPid = 99999999; } catch (e) { if (e.code !== 'ESRCH') deadPid = 99999999; }
  fs.mkdirSync(path.dirname(fx.lockFile), { recursive: true });
  const rawLock = JSON.stringify({ pid: deadPid || 99999999, token: 'dead-tok', ts: Date.now() });
  fs.writeFileSync(fx.lockFile, rawLock);

  const res = acquireLock({ lockFile: fx.lockFile });
  assert.equal(res.ok, false);
  assert.ok(res.reason.includes('LOCKED'), res.reason);
  assert.equal(fs.existsSync(fx.lockFile), true, '死 PID 锁文件必须仍存在');
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), rawLock, '锁文件内容必须逐字节未变');

  // 用返回的失败 lockInfo 调释放也绝不能误删已有锁
  releaseLock({ lockFile: fx.lockFile, lockInfo: res });
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), rawLock);

  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ fail: 0 }), line({ fail: 0 })],
  });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted', JSON.stringify(receipt));
  assert.equal(receipt.errorCode, 'LOCKED');
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), rawLock, 'runUpgrade 结束后死锁文件仍原样保留');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'DEADPID_OLD');
  assert.deepEqual(mock.calls.restarts, []);
});

// ---------------- 第 3 轮退修新增回归测试 ----------------

test('R3-N3a：nativeCheckDirs 为 [] 或 null 且包不存在时一律回退默认预检并中止', async (t) => {
  for (const badDirs of [[], null]) {
    const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'N3_KEEP' } });
    delete fx.plan.skipNativePreflight;
    fx.plan.nativeCheckDirs = badDirs;
    fx.plan.nativePackages = ['nonexistent-pkg-xyz'];
    const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
    const receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock.execFileSync },
    );
    assert.equal(receipt.status, 'aborted', JSON.stringify(receipt));
    assert.equal(receipt.errorCode, 'NATIVE_ABI_CHECK_FAILED');
    assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'N3_KEEP');
    assert.deepEqual(mock.calls.restarts, []);
  }
});

test('R3-N3b：显式非空 nativeCheckDirs 对可用桩包 require 通过后放行；独立开关默认 false', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'N3_OK_OLD' } });
  const stubDir = path.join(fx.root, 'native-stub');
  const pkgDir = path.join(stubDir, 'node_modules', 'fake-native-pkg');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-native-pkg', version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = { abi: true };\n');
  delete fx.plan.skipNativePreflight;
  fx.plan.nativeCheckDirs = [stubDir];
  fx.plan.nativePackages = ['fake-native-pkg'];
  assert.equal(fx.plan.skipNativePreflight, undefined);
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'upgraded', JSON.stringify(receipt));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "new";\n');
});

test('锁契约 1+4：无锁时原子获取（JSON 含 pid/token/ts）+ 自己释放；token 不匹配时 releaseLock 绝不删锁', (t) => {
  const { acquireLock, releaseLock } = upgradeMod;
  assert.equal(typeof acquireLock, 'function');
  assert.equal(typeof releaseLock, 'function');
  const root = makeTemp(t, 'lock-basic-');
  const lockFile = path.join(root, 'nested', 'lock.json');

  const info = acquireLock({ lockFile });
  assert.equal(info.ok, true);
  assert.ok(info.token);
  const onDisk = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  assert.equal(onDisk.pid, process.pid);
  assert.equal(onDisk.token, info.token);
  assert.equal(typeof onDisk.ts, 'number');

  // 二次获取必被拒且不改原锁
  const second = acquireLock({ lockFile });
  assert.equal(second.ok, false);
  assert.ok(second.reason.includes('LOCKED'));
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, info.token);

  // 把锁文件内容换成别人的 token（即使 pid 是本进程），本锁的 releaseLock 也不得删除
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'someone-else-token', ts: Date.now() }));
  releaseLock({ lockFile, lockInfo: info });
  assert.equal(fs.existsSync(lockFile), true, 'token 不匹配时不得删除锁文件');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'someone-else-token');

  // 锁文件不存在时释放直接安全返回
  fs.unlinkSync(lockFile);
  releaseLock({ lockFile, lockInfo: info });
  assert.equal(fs.existsSync(lockFile), false);

  // 恢复正常自身释放路径验证
  const info2 = acquireLock({ lockFile });
  assert.equal(info2.ok, true);
  releaseLock({ lockFile, lockInfo: info2 });
  assert.equal(fs.existsSync(lockFile), false, 'releaseLock 应删除本进程自身持有的锁');
});

test('锁契约 3：并发 30 轮真实双进程 spawn 同时抢同一把无锁目标——每轮恰好 1 个 ok 另一个 LOCKED，持锁方永不丢锁', async (t) => {
  const root = makeTemp(t, 'lock-race-');
  const workerPath = path.join(root, 'worker.mjs');
  fs.writeFileSync(workerPath, `
import fs from 'node:fs';
import { acquireLock, releaseLock } from ${JSON.stringify(pathToFileURL(modulePath).href)};
const [lockFile, outFile, startFile] = process.argv.slice(2);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(startFile)) {
  Atomics.wait(sleepBuf, 0, 0, 1);
}
const res = acquireLock({ lockFile });
if (res.ok) {
  // 持锁停留 80ms，让对手完成失败尝试
  Atomics.wait(sleepBuf, 0, 0, 80);
  const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  const stillHeldBeforeRelease = cur.token === res.token;
  releaseLock({ lockFile, lockInfo: res });
  const releasedCleanly = !fs.existsSync(lockFile);
  fs.writeFileSync(outFile, JSON.stringify({ ok: true, token: res.token, stillHeldBeforeRelease, releasedCleanly }));
} else {
  fs.writeFileSync(outFile, JSON.stringify({ ok: false, reason: res.reason }));
}
`);

  const runWorker = (args) => new Promise((resolve, reject) => {
    const p = realSpawn(process.execPath, [workerPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    p.stderr.on('data', (d) => { errBuf += String(d); });
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`worker timeout: ${errBuf}`)); }, 10000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`worker exited ${code}: ${errBuf}`));
    });
  });

  for (let round = 1; round <= 30; round++) {
    const dir = path.join(root, `r${round}`);
    fs.mkdirSync(dir, { recursive: true });
    const lockFile = path.join(dir, 'lock.json');
    const startFile = path.join(dir, 'go');
    const out1 = path.join(dir, 'out1.json');
    const out2 = path.join(dir, 'out2.json');
    assert.equal(fs.existsSync(lockFile), false, '每轮起始必须无锁');
    const p1 = runWorker([lockFile, out1, startFile]);
    const p2 = runWorker([lockFile, out2, startFile]);
    fs.writeFileSync(startFile, 'go');
    await Promise.all([p1, p2]);
    const r1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
    const r2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
    const wins = Number(r1.ok) + Number(r2.ok);
    assert.equal(wins, 1, `第 ${round} 轮必须恰好 1 个进程拿锁：r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
    const winner = r1.ok ? r1 : r2;
    const loser = r1.ok ? r2 : r1;
    assert.ok(String(loser.reason).includes('LOCKED'), `未获锁方必须返回 LOCKED：${JSON.stringify(loser)}`);
    assert.equal(winner.stillHeldBeforeRelease, true, `第 ${round} 轮成功方在释放前必须始终持有自己的锁`);
    assert.equal(winner.releasedCleanly, true, `第 ${round} 轮成功方释放后锁文件应删除`);
    assert.equal(fs.existsSync(lockFile), false);
  }
});

test('锁契约 5：unlockLock 与 CLI --unlock 显式人工解锁（幂等、无需 --source/--plan、布尔 flag 不与 --apply 互吞）', (t) => {
  const { unlockLock } = upgradeMod;
  assert.equal(typeof unlockLock, 'function');
  const root = makeTemp(t, 'lock-unlock-');
  const lockFile = path.join(root, 'manual.lock');

  // 直接函数调用解锁 + 幂等
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: 'dead-tok', ts: Date.now() }));
  const u1 = unlockLock({ lockFile });
  assert.equal(u1.ok, true);
  assert.equal(fs.existsSync(lockFile), false);
  assert.equal(unlockLock({ lockFile }).ok, true);

  const runCli = (args) => realSpawnSync(process.execPath, [modulePath, ...args], { encoding: 'utf8' });

  // 预置死锁文件，CLI --unlock 不带 --source/--plan 退出码 0 且删锁
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: 'dead-tok', ts: Date.now() }));
  const r1 = runCli(['--unlock', '--lock-file', lockFile]);
  assert.equal(r1.status, 0, `stderr=${r1.stderr} stdout=${r1.stdout}`);
  assert.equal(fs.existsSync(lockFile), false);
  assert.ok(r1.stdout.includes('请确保没有其他 upgrade 进程在运行'), r1.stdout);
  assert.ok(!r1.stdout.includes('SUMMARY'), '单独 --unlock 不得触发升级/验收输出');

  // 锁文件不存在时幂等退出码 0
  const r2 = runCli(['--unlock', '--lock-file', lockFile]);
  assert.equal(r2.status, 0, `stderr=${r2.stderr}`);
  assert.equal(fs.existsSync(lockFile), false);

  // --unlock 与 --apply 混排：--unlock 是布尔 flag 不吞 --apply，且优先直接解锁不跑升级
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: 'dead-tok', ts: Date.now() }));
  const r3 = runCli(['--unlock', '--apply', '--lock-file', lockFile]);
  assert.equal(r3.status, 0, `stderr=${r3.stderr} stdout=${r3.stdout}`);
  assert.equal(fs.existsSync(lockFile), false);

  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, token: 'dead-tok', ts: Date.now() }));
  const r4 = runCli(['--apply', '--unlock', '--lock-file', lockFile]);
  assert.equal(r4.status, 0, `stderr=${r4.stderr} stdout=${r4.stdout}`);
  assert.equal(fs.existsSync(lockFile), false);
});

// ---------------- R1 红队后修复回归测试 ----------------

function writeStubPkg(targetDir, pkg, versionContent) {
  const pkgDir = path.join(targetDir, 'node_modules', pkg);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(pkgDir, 'index.js'), versionContent);
  return pkgDir;
}

test('R1-C-1a：原生包重编改写二进制与代码，回滚后整目录逐字节还原且 rollbackHealthy=true', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_OLD' } });
  fx.plan.groups[0].npmRebuildNative = true;
  fx.plan.groups[0].nativePackages = ['better-sqlite3'];
  fx.plan.nativePackages = ['better-sqlite3'];
  fx.plan.nativeCheckDirs = [fx.targetDir];
  delete fx.plan.skipNativePreflight;

  const pkgDir = writeStubPkg(fx.targetDir, 'better-sqlite3', 'module.exports = { v: "v1" };\n');
  fs.mkdirSync(path.join(pkgDir, 'build'), { recursive: true });
  const binFile = path.join(pkgDir, 'build', 'binding.node');
  fs.writeFileSync(binFile, Buffer.from([0x01, 0x02, 0x03, 0x04]));

  const baseExec = realExecFileSync;
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 8, fail: 2 }), line({ pass: 10, fail: 0 })],
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'mock-npm') {
      // 模拟 npm rebuild 改写包源码与原生二进制
      fs.writeFileSync(path.join(pkgDir, 'index.js'), 'module.exports = { v: "v2" };\n');
      fs.writeFileSync(binFile, Buffer.from([0x0a, 0x0b, 0x0c]));
      return '';
    }
    return mock.execFileSync(cmd, args, opts);
  };
  fx.plan.groups[0].npmBin = 'mock-npm';
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true, JSON.stringify(receipt.rollbackErrors));
  assert.ok(receipt.nativeRestored.includes(pkgDir));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'CODE_OLD');
  assert.equal(fs.readFileSync(path.join(pkgDir, 'index.js'), 'utf8'), 'module.exports = { v: "v1" };\n');
  assert.deepEqual(fs.readFileSync(binFile), Buffer.from([0x01, 0x02, 0x03, 0x04]));
  const manifest = JSON.parse(fs.readFileSync(receipt.manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.nativeBackups) && manifest.nativeBackups.some((n) => n.targetDir === pkgDir && n.existed === true));
});

test('R1-C-1b：原生包恢复失败或回滚后 require 加载失败时 rollbackHealthy=false 且打印 ALERT', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_OLD' } });
  fx.plan.groups[0].npmRebuildNative = true;
  fx.plan.groups[0].nativePackages = ['better-sqlite3'];
  fx.plan.nativePackages = ['better-sqlite3'];
  fx.plan.nativeCheckDirs = [fx.targetDir];
  delete fx.plan.skipNativePreflight;
  const pkgDir = writeStubPkg(fx.targetDir, 'better-sqlite3', 'module.exports = { v: "v1" };\n');

  const backupParent = path.join(fx.root, 'backups');
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 8, fail: 2 }), line({ pass: 10, fail: 0 })],
    onRestart: () => {
      // 首次重启发生在重编之后、回滚之前：销毁原生包备份，模拟恢复时备份缺失
      if (fs.existsSync(backupParent)) {
        for (const entry of fs.readdirSync(backupParent)) {
          fs.rmSync(path.join(backupParent, entry, 'native'), { recursive: true, force: true });
        }
      }
    },
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'mock-npm') {
      fs.writeFileSync(path.join(pkgDir, 'index.js'), 'throw new Error("broken native binary");\n');
      return '';
    }
    return mock.execFileSync(cmd, args, opts);
  };
  fx.plan.groups[0].npmBin = 'mock-npm';

  const origErr = console.error;
  let alerted = false;
  console.error = () => { alerted = true; };
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, backupDir: backupParent, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: execWrap },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, false, JSON.stringify(receipt));
  assert.equal(alerted, true, '原生恢复失败必须打印 ALERT');
  assert.ok(receipt.rollbackErrors.some((e) => e.startsWith('NATIVE_RESTORE_FAILED') || e.startsWith('NATIVE_ROLLBACK_LOAD_FAILED')));
});

test('R1-C-1c：原生包原先不存在时重编产生后，回滚删除该目录；包备份不可读时中止不动生产', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_OLD' } });
  fx.plan.groups[0].npmRebuildNative = true;
  fx.plan.groups[0].nativePackages = ['better-sqlite3'];
  fx.plan.nativePackages = ['better-sqlite3'];
  // 预检用另一个已装好包的目录，目标目录初始无该包（重编时才生成）
  const preflightDir = path.join(fx.root, 'preflight-native');
  writeStubPkg(preflightDir, 'better-sqlite3', 'module.exports = { v: "pre" };\n');
  fx.plan.nativeCheckDirs = [preflightDir];
  delete fx.plan.skipNativePreflight;
  fx.plan.groups[0].npmBin = 'mock-npm';

  const pkgDir = path.join(fx.targetDir, 'node_modules', 'better-sqlite3');
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ fail: 3 }), line({ pass: 10, fail: 0 })],
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'mock-npm') {
      writeStubPkg(fx.targetDir, 'better-sqlite3', 'module.exports = { v: "rebuilt" };\n');
      return '';
    }
    return mock.execFileSync(cmd, args, opts);
  };
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true, JSON.stringify(receipt.rollbackErrors));
  assert.equal(fs.existsSync(pkgDir), false, '原先不存在的原生包目录回滚后应删除');

  // 备份阶段 cpSync 失败 -> preApplyAbort 不动生产
  const fx2 = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_KEEP' } });
  fx2.plan.groups[0].npmRebuildNative = true;
  fx2.plan.groups[0].npmBin = 'mock-npm';
  writeStubPkg(fx2.targetDir, 'better-sqlite3', 'module.exports = {};\n');
  const realFs = fs;
  const fsWrap = Object.create(realFs);
  fsWrap.cpSync = (src, ...rest) => {
    if (String(src).endsWith(path.join('node_modules', 'better-sqlite3'))) throw new Error('simulated unreadable package dir');
    return realFs.cpSync(src, ...rest);
  };
  const mock2 = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const r2 = await runUpgrade(
    { sourceRoot: fx2.sourceRoot, plan: fx2.plan, apply: true, acceptancePath: fx2.acceptancePath, lockFile: fx2.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock2.execFileSync, fs: fsWrap },
  );
  assert.equal(r2.status, 'aborted', JSON.stringify(r2));
  assert.equal(r2.errorCode, 'NATIVE_BACKUP_FAILED');
  assert.equal(fs.readFileSync(path.join(fx2.targetDir, 'src', 'a.mjs'), 'utf8'), 'CODE_KEEP');
  assert.deepEqual(mock2.calls.restarts, []);
});

test('R1-C-2a：回滚先 stop 再恢复代码与 sqlite（原子替换+清 WAL/SHM）后拉起，数据库只剩 v1', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_V1' } });
  const dbPath = path.join(fx.root, 'state.sqlite');
  const db0 = new DatabaseSync(dbPath);
  db0.exec('PRAGMA journal_mode = WAL; CREATE TABLE items(v TEXT); INSERT INTO items VALUES (\'v1\');');
  db0.close();
  fx.plan.sqliteBackup = [dbPath];

  const sysSeq = [];
  let restartCount = 0;
  let rowsAtRollbackStart = null;
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 8, fail: 2 }), line({ pass: 10, fail: 0 })],
    onRestart: () => {
      restartCount++;
      if (restartCount === 1) {
        // 模拟首次重启期间跑迁移写入 v2-migrated，并残留 wal/shm 文件
        const db = new DatabaseSync(dbPath);
        db.exec('INSERT INTO items VALUES (\'v2-migrated\');');
        db.close();
        fs.writeFileSync(`${dbPath}-wal`, 'stale-wal-bytes');
        fs.writeFileSync(`${dbPath}-shm`, 'stale-shm-bytes');
      }
    },
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl') {
      sysSeq.push(args.slice(0, 2).join(':'));
      if (args[0] === 'stop') {
        const db = new DatabaseSync(dbPath);
        rowsAtRollbackStart = db.prepare('SELECT v FROM items ORDER BY rowid').all().map((r) => r.v);
        db.close();
      }
      if (args[0] === 'restart' && restartCount >= 1) {
        // 回滚拉起前必须已完成 sqlite 恢复（restartCount 在此时尚未递增）
        const db = new DatabaseSync(dbPath);
        const vals = db.prepare('SELECT v FROM items ORDER BY rowid').all().map((r) => r.v);
        db.close();
        if (vals.length !== 1 || vals[0] !== 'v1') throw new Error(`service restarted before sqlite restored: ${JSON.stringify(vals)}`);
      }
    }
    return mock.execFileSync(cmd, args, opts);
  };
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, true, JSON.stringify(receipt.rollbackErrors));
  assert.equal(receipt.sqliteRestored, true);
  assert.deepEqual(rowsAtRollbackStart, ['v1', 'v2-migrated'], 'stop 时库仍是迁移后状态，sqlite 是在 stop 之后才恢复的');
  const stopIdx = sysSeq.indexOf('stop:svc-a.service');
  const rbRestartIdx = sysSeq.lastIndexOf('restart:svc-a.service');
  assert.ok(stopIdx !== -1 && rbRestartIdx > stopIdx, `回滚顺序须 stop 在前、restart 在后: ${sysSeq.join(',')}`);
  assert.equal(fs.existsSync(`${dbPath}-wal`), false);
  assert.equal(fs.existsSync(`${dbPath}-shm`), false);
  const db1 = new DatabaseSync(dbPath);
  const finalRows = db1.prepare('SELECT v FROM items').all().map((r) => r.v);
  db1.close();
  assert.deepEqual(finalRows, ['v1']);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'CODE_V1');
});

test('R1-C-2b：注入 sqlite 恢复失败时 rollbackHealthy=false、sqliteRestored=false 并打印 ALERT', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_V1' } });
  const dbPath = path.join(fx.root, 'state.sqlite');
  const db0 = new DatabaseSync(dbPath);
  db0.exec('CREATE TABLE items(v TEXT); INSERT INTO items VALUES (\'v1\');');
  db0.close();
  fx.plan.sqliteBackup = [dbPath];

  let failRestore = false;
  const realFs = fs;
  const fsWrap = Object.create(realFs);
  fsWrap.copyFileSync = (src, dest, ...rest) => {
    if (failRestore && String(dest).includes('.rb-tmp.')) throw new Error('simulated sqlite disk write failure');
    return realFs.copyFileSync(src, dest, ...rest);
  };
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 8, fail: 2 }), line({ pass: 10, fail: 0 })],
    onRestart: () => { failRestore = true; },
  });
  const origErr = console.error;
  let alerted = false;
  console.error = () => { alerted = true; };
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock.execFileSync, fs: fsWrap },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, false);
  assert.equal(receipt.sqliteRestored, false);
  assert.equal(alerted, true);
  assert.ok(receipt.rollbackErrors.some((e) => e.startsWith('SQLITE_RESTORE_FAILED')));
});

test('R1-C-2c：回滚 stop 非零返回记入 restarts 与失败原因且 rollbackHealthy=false', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'CODE_OLD' } });
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ fail: 0 }), line({ fail: 3 }), line({ fail: 0 })],
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl' && args[0] === 'stop') {
      const err = new Error('stop failed');
      err.status = 1;
      err.stderr = 'mock stop failure';
      throw err;
    }
    return mock.execFileSync(cmd, args, opts);
  };
  const origErr = console.error;
  console.error = () => {};
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: execWrap },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(receipt.rollbackHealthy, false);
  assert.ok(receipt.restarts.some((r) => r.action === 'stop' && r.ok === false && r.status === 1));
  assert.ok(receipt.rollbackErrors.some((e) => e.startsWith('ROLLBACK_STOP_FAILED')));
});

test('R1-C-3a：group.name 为 ../escaped-group 等非法值时直接拒绝，沙箱外零写入零残留', async (t) => {
  for (const badName of ['../escaped-group', '..', 'a/b', 'a\\b', '.']) {
    const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'KEEP' } });
    fx.plan.groups[0].name = badName;
    const tmpParent = path.join(fx.root, 'sandbox-tmp');
    fs.mkdirSync(tmpParent, { recursive: true });
    const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
    const receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock.execFileSync, tmpDir: tmpParent },
    );
    assert.equal(receipt.status, 'aborted', JSON.stringify(receipt));
    assert.equal(receipt.stage, 'plan');
    assert.equal(receipt.errorCode, 'INVALID_PLAN');
    assert.equal(fs.existsSync(path.join(fx.root, 'escaped-group')), false);
    assert.equal(fs.existsSync(path.join(tmpParent, 'escaped-group')), false);
    assert.deepEqual(fs.readdirSync(tmpParent), []);
    assert.deepEqual(mock.calls.restarts, []);
    assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'KEEP');
  }
});

test('R1-C-3b：sandboxTests entry.cwd 逃逸到源目录或外部目录时拒绝执行；沙箱内相对 cwd 允许', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'KEEP' } });
  const outsideMarker = path.join(fx.root, 'outside-marker.txt');
  const writeCmd = `require('node:fs').writeFileSync(${JSON.stringify(outsideMarker)}, 'PWNED')`;
  fx.plan.groups[0].sandboxTests = [
    { cmd: process.execPath, args: ['-e', writeCmd], cwd: fx.groupSrc },
  ];
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'aborted', JSON.stringify(receipt));
  assert.equal(receipt.errorCode, 'SANDBOX_TESTS_FAILED');
  assert.equal(fs.existsSync(outsideMarker), false, '逃逸 cwd 的命令绝不能被执行');
  assert.ok(receipt.sandboxTests[0].stderrTail.includes('sandbox cwd'));

  // 外部绝对路径 cwd 同样拒绝
  fx.plan.groups[0].sandboxTests = [
    { cmd: process.execPath, args: ['-e', writeCmd], cwd: os.tmpdir() },
  ];
  const r2 = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: makeMockDeps({ acceptQueue: [line({ fail: 0 })] }).execFileSync },
  );
  assert.equal(r2.status, 'aborted');
  assert.equal(r2.errorCode, 'SANDBOX_TESTS_FAILED');
  assert.equal(fs.existsSync(outsideMarker), false);

  // 合法相对 cwd（沙箱内子目录）通过
  fx.plan.groups[0].sandboxTests = [
    { cmd: process.execPath, args: ['-e', `const fs=require('node:fs'); fs.mkdirSync('sub',{recursive:true}); fs.writeFileSync('sub/ok.txt','ok');`], cwd: '{sandbox}' },
  ];
  const r3 = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: makeMockDeps({ acceptQueue: [line({ fail: 0 })] }).execFileSync },
  );
  assert.equal(r3.status, 'upgraded', JSON.stringify(r3));
  assert.equal(r3.sandboxTests[0].ok, true);
});

test('R1-C-5：原生预检拒绝向上级目录或 NODE_PATH 解析，只接受本地包；npmBin 透传给 rebuild', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'NATIVE_LOCAL_OLD' } });
  // 在 targetDir 的上级目录放可用假包，targetDir 本地不放包
  writeStubPkg(path.dirname(fx.targetDir), 'better-sqlite3', 'module.exports = { fromParent: true };\n');
  delete fx.plan.skipNativePreflight;
  fx.plan.nativeCheckDirs = [fx.targetDir];
  fx.plan.nativePackages = ['better-sqlite3'];

  const prevNodePath = process.env.NODE_PATH;
  process.env.NODE_PATH = path.join(path.dirname(fx.targetDir), 'node_modules');
  try {
    const mock1 = makeMockDeps({ acceptQueue: [line({ fail: 0 })] });
    const r1 = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock1.execFileSync },
    );
    assert.equal(r1.status, 'aborted', JSON.stringify(r1));
    assert.equal(r1.errorCode, 'NATIVE_ABI_CHECK_FAILED');
    assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'NATIVE_LOCAL_OLD');
  } finally {
    if (prevNodePath === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = prevNodePath;
  }

  // 本地放可加载假包后预检通过，且自定义 npmBin 透传执行
  writeStubPkg(fx.targetDir, 'better-sqlite3', 'module.exports = { local: true };\n');
  fx.plan.groups[0].npmRebuildNative = true;
  fx.plan.groups[0].npmBin = 'custom-npm-bin';
  fx.plan.groups[0].nativePackages = ['better-sqlite3'];
  const mock2 = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 })] });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'custom-npm-bin') {
      mock2.calls.all.push({ cmd, args });
      return '';
    }
    return mock2.execFileSync(cmd, args, opts);
  };
  const r2 = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(r2.status, 'upgraded', JSON.stringify(r2));
  assert.ok(mock2.calls.all.some((c) => c.cmd === 'custom-npm-bin' && c.args[0] === 'rebuild'));
});

test('R1-C-6：沙箱镜像生产 targetDir 未改兄弟文件并链接 node_modules，只改测试也可真实通过并升级', async (t) => {
  const fx = setupFixture(t, {
    files: ['test/a.test.mjs'],
    targetFiles: { 'src/a.mjs': 'export const v = "prod-v1";\n', 'keep.txt': 'KEEP' },
  });
  writeStubPkg(fx.targetDir, 'fake-dep', 'module.exports = "dep-ok";\n');
  fs.mkdirSync(path.join(fx.groupSrc, 'test'), { recursive: true });
  fs.writeFileSync(path.join(fx.groupSrc, 'test', 'a.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { createRequire } from 'node:module';",
    "import { v } from '../src/a.mjs';",
    "const require = createRequire(import.meta.url);",
    "test('sandbox mirrors production files and deps', () => {",
    "  assert.equal(v, 'prod-v1');",
    "  assert.equal(require('fake-dep'), 'dep-ok');",
    "});",
    '',
  ].join('\n'));

  const mock = makeMockDeps({ acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 11, fail: 0 })] });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'upgraded', JSON.stringify(receipt));
  assert.ok(receipt.sandboxTests.some((r) => r.ok === true));
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "prod-v1";\n', '未改动的 src/a.mjs 不得被触碰');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'keep.txt'), 'utf8'), 'KEEP');
});

test('R1-C-7：回执含合法 manifestPath，manifest 记录 backupRoot，临时文件带 pid 且不删他人临时文件', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'OLD_FOR_MANIFEST' } });
  const foreignTmp = path.join(fx.targetDir, 'src', 'a.mjs.upg-tmp.88888888');
  fs.writeFileSync(foreignTmp, 'OTHER_PROCESS_TMP');
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ fail: 3 }), line({ pass: 10, fail: 0 })],
  });
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(typeof receipt.manifestPath, 'string');
  assert.ok(path.isAbsolute(receipt.manifestPath));
  assert.equal(fs.existsSync(receipt.manifestPath), true);
  const manifest = JSON.parse(fs.readFileSync(receipt.manifestPath, 'utf8'));
  assert.equal(manifest.backupRoot, receipt.backupRoot);
  assert.equal(manifest.manifestPath, receipt.manifestPath);
  assert.ok(Array.isArray(manifest.files));
  assert.equal(fs.readFileSync(foreignTmp, 'utf8'), 'OTHER_PROCESS_TMP', '回滚不得删除非本次进程创建的临时文件');
  const leftovers = fs.readdirSync(path.join(fx.targetDir, 'src')).filter((f) => f.endsWith(`.upg-tmp.${process.pid}`) || f.endsWith('.upg-tmp'));
  assert.deepEqual(leftovers, []);
});

test('R2-X1：部分 stop 失败（rc=1）时立即中止回滚写盘——DB inode 不变、-wal 未删、零 rename 零 restart 且 ALERT', async (t) => {
  const fx = setupFixture(t, {
    targetFiles: { 'src/a.mjs': 'OLD_CODE' },
    serviceUnits: ['svc-a.service', 'svc-b.service'],
  });
  const dbPath = path.join(fx.root, 'live.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items(v TEXT); INSERT INTO items VALUES (\'v1\');');
  // 保持长连接不关闭，模拟仍持有句柄的旧进程
  t.after(() => { try { db.close(); } catch { /* ignore */ } });

  fx.plan.sqliteBackup = [dbPath];
  let stopFailed = false;
  let renamesAfterStopFail = 0;
  let restartsAfterStopFail = 0;
  let daemonReloadAfterStopFail = 0;

  const realFs = fs;
  const fsWrap = Object.create(realFs);
  fsWrap.renameSync = (src, dest) => {
    if (stopFailed) renamesAfterStopFail++;
    return realFs.renameSync(src, dest);
  };

  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active', 'svc-b.service': 'active' },
    acceptQueue: [line({ pass: 10, fail: 0 }), line({ pass: 5, fail: 2 })],
    onRestart: () => {
      // 在备份完成后的首次重启期间写入 sentinel -wal，模拟运行期 WAL 文件
      fs.writeFileSync(`${dbPath}-wal`, 'sentinel-wal-must-survive');
    },
  });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl' && args[0] === 'stop' && args[1] === 'svc-a.service') {
      stopFailed = true;
      const err = new Error('stop svc-a failed');
      err.status = 1;
      err.stderr = 'mock stop svc-a rc=1';
      throw err;
    }
    if (stopFailed && cmd === 'systemctl' && args[0] === 'restart') restartsAfterStopFail++;
    if (stopFailed && cmd === 'systemctl' && args[0] === 'daemon-reload') daemonReloadAfterStopFail++;
    return mock.execFileSync(cmd, args, opts);
  };

  const beforeIno = fs.statSync(dbPath).ino;
  const origErr = console.error;
  let alertText = '';
  console.error = (...a) => { alertText += a.map(String).join(' '); };
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: execWrap, fs: fsWrap },
    );
  } finally {
    console.error = origErr;
  }

  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, false);
  assert.equal(receipt.sqliteRestored, false);
  assert.equal(receipt.filesRestored, false);
  assert.ok(receipt.rollbackErrors.some((e) => e.startsWith('ROLLBACK_STOP_FAILED')));
  assert.equal(fs.statSync(dbPath).ino, beforeIno, 'stop 失败时 DB inode 必须与回滚前完全一致');
  assert.equal(fs.readFileSync(`${dbPath}-wal`, 'utf8'), 'sentinel-wal-must-survive', '-wal 文件不得被删改');
  assert.equal(renamesAfterStopFail, 0, 'stop 失败后不得发生任何恢复 rename');
  assert.equal(restartsAfterStopFail, 0, 'stop 失败后不得执行 restart');
  assert.equal(daemonReloadAfterStopFail, 0, 'stop 失败后不得执行 daemon-reload');
  assert.equal(receipt.restarts.filter((r) => r.action === 'stop').length, 2, '两个目标单元的 stop 都已尝试');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "new";\n', '代码文件保持升级后现场未回滚');
  assert.ok(alertText.includes('[upgrade] ALERT'), `必须打印 ALERT：${alertText}`);
});

test('R2-X2：回滚复验 fail 持平但 pass 仍低于基线 / partial 更高时 rollbackHealthy=false 且 ALERT', async (t) => {
  const { isSummaryDegraded } = upgradeMod;
  assert.equal(typeof isSummaryDegraded, 'function');
  const base = parseSummary(line({ pass: 15, partial: 0, notMeasured: 0, fail: 0 }));
  assert.equal(isSummaryDegraded(base, parseSummary(line({ pass: 5, partial: 10, notMeasured: 0, fail: 0 }))), true);
  assert.equal(isSummaryDegraded(base, parseSummary(line({ pass: 15, partial: 0, notMeasured: 0, fail: 0 }))), false);
  assert.equal(isSummaryDegraded(base, null), true);

  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'OLD_CODE_X2' } });
  const mock = makeMockDeps({
    serviceState: { 'svc-a.service': 'active' },
    acceptQueue: [
      line({ pass: 15, partial: 0, notMeasured: 0, fail: 0 }),
      line({ pass: 5, partial: 12, notMeasured: 0, fail: 0 }),
      line({ pass: 5, partial: 10, notMeasured: 0, fail: 0 }),
    ],
  });
  const origErr = console.error;
  let alertText = '';
  console.error = (...a) => { alertText += a.map(String).join(' '); };
  let receipt;
  try {
    receipt = await runUpgrade(
      { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
      { execFileSync: mock.execFileSync },
    );
  } finally {
    console.error = origErr;
  }
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.equal(receipt.rollbackHealthy, false);
  assert.equal(receipt.recheckSummary.pass, 5);
  assert.equal(receipt.recheckSummary.partial, 10);
  assert.equal(receipt.recheckSummary.fail, 0);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'OLD_CODE_X2');
  assert.ok(alertText.includes('[upgrade] ALERT'), `必须打印 ALERT：${alertText}`);
});

test('is-active 返回码非零但 stdout 为 active 时绝不判 active，触发回滚', async (t) => {
  const fx = setupFixture(t, { targetFiles: { 'src/a.mjs': 'IS_ACTIVE_RC' } });
  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 }), line({ fail: 0 })] });
  const execWrap = (cmd, args, opts) => {
    if (cmd === 'systemctl' && args[0] === 'is-active') {
      const err = new Error('unit failed');
      err.status = 3;
      err.stdout = 'active\n';
      err.stderr = '';
      throw err;
    }
    return mock.execFileSync(cmd, args, opts);
  };
  const receipt = await runUpgrade(
    { sourceRoot: fx.sourceRoot, plan: fx.plan, apply: true, acceptancePath: fx.acceptancePath, lockFile: fx.lockFile, settleMs: 0, minFreeBytes: 0 },
    { execFileSync: execWrap },
  );
  assert.equal(receipt.status, 'rolled_back', JSON.stringify(receipt));
  assert.ok(receipt.reasons.some((r) => r.startsWith('SERVICE_NOT_ACTIVE')));
  assert.equal(receipt.servicesAfterRollback['svc-a.service'], 'unknown');
});

test('本体保护 isProtectedOntologyTarget：精确匹配 ontology/export.json 后缀，兼容反斜杠，不误伤 fixtures/templates', () => {
  assert.equal(typeof isProtectedOntologyTarget, 'function');
  assert.equal(isProtectedOntologyTarget('ontology/export.json'), true);
  assert.equal(isProtectedOntologyTarget('/opt/sofagent/ontology/export.json'), true);
  assert.equal(isProtectedOntologyTarget('C:\\opt\\sofagent\\ontology\\export.json'), true);
  assert.equal(isProtectedOntologyTarget('apps/bridge/test/fixtures/export.json'), false);
  assert.equal(isProtectedOntologyTarget('templates/export.json'), false);
  assert.equal(isProtectedOntologyTarget('templates/ontology-note/export.json'), false);
  assert.equal(isProtectedOntologyTarget('my-ontology/export.json'), false);
  assert.equal(isProtectedOntologyTarget('ontology/export.json.bak'), false);
  assert.equal(isProtectedOntologyTarget(''), false);
  assert.equal(isProtectedOntologyTarget(null), false);
});

test('本体保护 planFileSync：sourceSubdir 非根与组 targetSubdir 指向 ontology 两种命中均过滤，不误伤 fixtures 且不放松校验', (t) => {
  const root = makeTemp(t, 'plan-protect-');
  const sourceRoot = path.join(root, 'source');
  const groupSrc = path.join(sourceRoot, 'pkg');
  const targetDir = path.join(root, 'target');
  fs.mkdirSync(path.join(groupSrc, 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(groupSrc, 'apps', 'bridge', 'test', 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(groupSrc, 'ontology', 'export.json'), '{"sample":true}');
  fs.writeFileSync(path.join(groupSrc, 'export.json'), '{"sample":"group-subdir"}');
  fs.writeFileSync(path.join(groupSrc, 'apps', 'bridge', 'test', 'fixtures', 'export.json'), '{"fixture":1}');

  // 命中方式 1：sourceSubdir 非根，files 写 ontology/export.json
  const p1 = planFileSync({
    sourceRoot: groupSrc,
    targetRoot: targetDir,
    files: ['ontology/export.json', 'apps/bridge/test/fixtures/export.json'],
  });
  assert.deepEqual(p1.map((x) => x.relPath), ['apps/bridge/test/fixtures/export.json']);
  assert.equal(isProtectedOntologyTarget(p1[0].targetPath), false);

  // 命中方式 2：组 targetSubdir 指向 .../ontology，files 写 export.json
  const p2 = planFileSync({
    sourceRoot: groupSrc,
    targetRoot: path.join(targetDir, 'ontology'),
    files: ['export.json'],
  });
  assert.deepEqual(p2, []);

  // 受保护项的安全校验不放松：源文件缺失或越界仍照常抛错
  const emptySrc = path.join(root, 'empty-src');
  fs.mkdirSync(path.join(emptySrc, 'ontology'), { recursive: true });
  assert.throws(() => planFileSync({ sourceRoot: emptySrc, targetRoot: targetDir, files: ['ontology/export.json'] }), /SOURCE_FILE_MISSING/);
  assert.throws(() => planFileSync({ sourceRoot: groupSrc, targetRoot: targetDir, files: ['../ontology/export.json'] }), /INVALID_WHITELIST/);
});

test('本体保护 applyWithBackup：绕过 planFileSync 直传保护项时跳过写入、filesApplied 与 manifest，字节不变', async (t) => {
  const root = makeTemp(t, 'apply-protect-');
  const sourceDir = path.join(root, 'src');
  const targetDir = path.join(root, 'dst');
  const backupParentDir = path.join(root, 'backups');
  fs.mkdirSync(path.join(sourceDir, 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'src'), { recursive: true });

  const opcBytes = Buffer.from('{"opc":4,"objects":["a","b","c","d"],"note":"运行本体不可覆盖"}\n', 'utf8');
  const sampleBytes = Buffer.from('{"sample":2}\n', 'utf8');
  const protectedTarget = path.join(targetDir, 'ontology', 'export.json');
  const protectedSource = path.join(sourceDir, 'ontology', 'export.json');
  const normalTarget = path.join(targetDir, 'src', 'a.mjs');
  const normalSource = path.join(sourceDir, 'src', 'a.mjs');
  fs.writeFileSync(protectedSource, sampleBytes);
  fs.writeFileSync(protectedTarget, opcBytes);
  fs.writeFileSync(normalSource, 'export const v = "new";\n');
  fs.writeFileSync(normalTarget, 'export const v = "old";\n');

  const planned = [
    { relPath: 'ontology/export.json', sourcePath: protectedSource, targetPath: protectedTarget, existsBefore: true, sizeBytes: sampleBytes.length },
    { relPath: 'src/a.mjs', sourcePath: normalSource, targetPath: normalTarget, existsBefore: true, sizeBytes: 25 },
  ];
  const mock = makeMockDeps({});
  const res = await applyWithBackup({
    groups: [{ name: 'main', sourceDir, targetDir, planned, serviceUnits: ['svc-a.service'], npmRebuildNative: false }],
    backupParentDir,
    execImpl: mock.execFileSync,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.filesApplied, 1);
  assert.deepEqual(res.manifest.map((m) => m.targetPath), [normalTarget]);
  assert.deepEqual(res.manifest.map((m) => m.targetPath).includes(protectedTarget), false);
  const diskManifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
  assert.deepEqual(diskManifest.files.map((m) => m.targetPath), [normalTarget]);
  assert.ok(!fs.existsSync(path.join(res.backupRoot, 'tree', protectedTarget)), '受保护文件不得写入备份 tree');
  assert.deepEqual(fs.readFileSync(protectedTarget), opcBytes, '受保护目标文件必须逐字节不变');
  assert.equal(fs.readFileSync(normalTarget, 'utf8'), 'export const v = "new";\n');
  assert.deepEqual(mock.calls.restarts, ['svc-a.service']);
});

test('本体保护 runUpgrade 端到端：files 同时含正常文件与 ontology/export.json 时升级成功且运行本体原样保留', async (t) => {
  const opcContent = '{"opc":4,"objects":[{"id":1},{"id":2},{"id":3},{"id":4}]}';
  const fx = setupFixture(t, {
    files: ['src/a.mjs', 'ontology/export.json'],
    targetFiles: { 'src/a.mjs': 'OLD_A_CONTENT', 'ontology/export.json': opcContent },
  });
  fs.mkdirSync(path.join(fx.groupSrc, 'ontology'), { recursive: true });
  fs.writeFileSync(path.join(fx.groupSrc, 'ontology', 'export.json'), '{"sample":true,"count":2}');

  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 })] });
  const receipt = await runUpgrade(
    {
      sourceRoot: fx.sourceRoot,
      plan: fx.plan,
      apply: true,
      skipNativePreflight: true,
      acceptancePath: fx.acceptancePath,
      lockFile: fx.lockFile,
      settleMs: 0,
      minFreeBytes: 0,
    },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'upgraded', JSON.stringify(receipt));
  assert.equal(receipt.filesApplied, 1);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'src', 'a.mjs'), 'utf8'), 'export const v = "new";\n');
  assert.equal(fs.readFileSync(path.join(fx.targetDir, 'ontology', 'export.json'), 'utf8'), opcContent);
  const manifest = JSON.parse(fs.readFileSync(receipt.manifestPath, 'utf8'));
  assert.ok(!manifest.files.some((m) => m.targetPath.endsWith('/ontology/export.json')));
});

test('本体保护 isProtectedOntologyTarget：词法规范化折叠 ./ 与重复斜杠，不误伤 fixtures 与 .bak', () => {
  for (const alias of [
    '/tmp/x/ontology/./export.json',
    '/tmp/x/ontology//export.json',
    'ontology/./export.json',
    './ontology/export.json',
    'a\\b\\..\\ontology\\export.json',
    '/dst/ontology/sub/../../ontology/export.json',
    '/ontology/export.json',
  ]) {
    assert.equal(isProtectedOntologyTarget(alias), true, `应受保护: ${alias}`);
  }
  for (const allowed of [
    '/tmp/ontology/export.json.bak',
    'ontology/export.json.bak',
    'apps/bridge/test/fixtures/export.json',
    '/tmp/x/apps/bridge/test/fixtures/./export.json',
    123,
    undefined,
  ]) {
    assert.equal(isProtectedOntologyTarget(allowed), false, `不应受保护: ${String(allowed)}`);
  }
});

test('本体保护 S2 回归：手传含 /./ 与 // 别名的 targetPath 直调 applyWithBackup 不覆盖、不计 filesApplied、不进 manifest', async (t) => {
  const root = makeTemp(t, 'apply-protect-alias-');
  const sourceDir = path.join(root, 'src');
  const targetDir = path.join(root, 'dst');
  const backupParentDir = path.join(root, 'backups');
  fs.mkdirSync(path.join(sourceDir, 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'ontology'), { recursive: true });

  const liveBytes = Buffer.from('LIVE-BYTES', 'utf8');
  const liveTarget = path.join(targetDir, 'ontology', 'export.json');
  const sourceFile = path.join(sourceDir, 'ontology', 'export.json');
  fs.writeFileSync(liveTarget, liveBytes);
  fs.writeFileSync(sourceFile, 'SHOULD-NOT-APPLY');

  const planned = [
    { relPath: 'ontology/export.json', sourcePath: sourceFile, targetPath: `${targetDir}/ontology/./export.json`, existsBefore: true, sizeBytes: 15 },
    { relPath: 'ontology/export.json', sourcePath: sourceFile, targetPath: `${targetDir}//ontology//export.json`, existsBefore: true, sizeBytes: 15 },
  ];
  const mock = makeMockDeps({});
  const res = await applyWithBackup({
    groups: [{ name: 'main', sourceDir, targetDir, planned, serviceUnits: [], npmRebuildNative: false }],
    backupParentDir,
    execImpl: mock.execFileSync,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.filesApplied, 0);
  assert.deepEqual(res.manifest, []);
  const diskManifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
  assert.deepEqual(diskManifest.files, []);
  assert.deepEqual(fs.readFileSync(liveTarget), liveBytes, '目标文件内容必须仍为 LIVE-BYTES');
});

test('本体保护对照：runUpgrade 同步非保护 fixture apps/bridge/test/fixtures/export.json 正常更新', async (t) => {
  const rel = 'apps/bridge/test/fixtures/export.json';
  const fx = setupFixture(t, {
    files: [rel],
    targetFiles: { [rel]: '{"fixture":"old"}' },
  });
  const fixtureSrc = path.join(fx.groupSrc, rel);
  fs.mkdirSync(path.dirname(fixtureSrc), { recursive: true });
  fs.writeFileSync(fixtureSrc, '{"fixture":"new"}');

  const mock = makeMockDeps({ acceptQueue: [line({ fail: 0 }), line({ fail: 0 })] });
  const receipt = await runUpgrade(
    {
      sourceRoot: fx.sourceRoot,
      plan: fx.plan,
      apply: true,
      skipNativePreflight: true,
      acceptancePath: fx.acceptancePath,
      lockFile: fx.lockFile,
      settleMs: 0,
      minFreeBytes: 0,
    },
    { execFileSync: mock.execFileSync },
  );
  assert.equal(receipt.status, 'upgraded', JSON.stringify(receipt));
  assert.equal(receipt.filesApplied, 1);
  assert.equal(fs.readFileSync(path.join(fx.targetDir, rel), 'utf8'), '{"fixture":"new"}');
  const manifest = JSON.parse(fs.readFileSync(receipt.manifestPath, 'utf8'));
  assert.ok(manifest.files.some((m) => m.targetPath === path.join(fx.targetDir, rel)));
});
