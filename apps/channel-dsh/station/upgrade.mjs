#!/usr/bin/env node
// Station 安全升级流水线：预检 -> 沙箱测试 -> 快照备份 -> 白名单原子同步 -> 最小重启 -> 验收 -> 失败自动回滚。
// 默认（无 --apply）只做预检、沙箱与计划预览，不写目标目录、不重启服务。
// 本体保护：任何目标路径命中 ontology/export.json（或以 /ontology/export.json 结尾）的文件永不参与同步、备份、manifest 与覆盖。
//
// plan.json 结构示例：
// {
//   "groups": [
//     {
//       "name": "main",
//       "sourceSubdir": "apps/channel-dsh",
//       "targetSubdir": "/opt/sofagent/apps/channel-dsh",
//       "files": ["src/forward.mjs", "README.md"],
//       "serviceUnits": ["dsh-feishu-forward.service"],
//       "npmRebuildNative": false,
//       "sandboxTests": [["node", "--test", "test/forward.test.mjs"]]
//     }
//   ],
//   "nativeCheckDirs": ["/opt/sofagent-s1a"], // 非非空数组时默认 ["/opt/sofagent-s1a"] 并合并 npmRebuildNative 组目标目录；跳过需显式 skipNativePreflight: true
//   "nativePackages": ["better-sqlite3"],
//   "acceptanceEnv": { "ENV_FILE": "/etc/sofagent/env" },
//   "systemdDaemonReload": false,
//   "settleMs": 5000,
//   "minFreeBytes": 2147483648,
//   "sqliteBackup": []
// }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync as nodeExecFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SUMMARY_RE = /^SUMMARY \| 真实通过 (\d+) · 部分通过 (\d+) · not-measured (\d+) · FAIL (\d+) · 基线已记 (\d+)$/;

export function parseSummary(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const lines = text.split(/\r?\n/);
  const summaryLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('SUMMARY')) summaryLines.push(trimmed);
  }
  // 多于一条 SUMMARY 视为输出歧义（防先打 FAIL 再补 FAIL 0 覆盖），一律拒绝
  if (summaryLines.length !== 1) return null;
  const lastSummaryLine = summaryLines[0];
  const m = SUMMARY_RE.exec(lastSummaryLine);
  if (!m) return null;
  const nums = m.slice(1, 6).map((s) => Number(s));
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return {
    pass: nums[0],
    partial: nums[1],
    notMeasured: nums[2],
    fail: nums[3],
    baseline: nums[4],
    raw: lastSummaryLine,
  };
}

function normalizeServiceStates(states) {
  if (!states) return {};
  if (Array.isArray(states)) {
    const out = {};
    for (const item of states) {
      if (typeof item === 'string') out[item] = 'active';
      else if (item && typeof item.unit === 'string') out[item.unit] = item.state ?? item.status;
    }
    return out;
  }
  return { ...states };
}

// 服务健康判据：servicesAfter 中出现的所有目标单元，以及 servicesBefore 中曾为 active 的单元，
// 在 servicesAfter 中必须全部为 'active'。这样即使某目标单元升级前就不 active，
// 只要它属于本次目标服务集（出现在 servicesAfter 中），升级后也必须拉起为 active。
export function isSummaryDegraded(baseSummary, curSummary) {
  if (!curSummary || typeof curSummary.fail !== 'number') return true;
  const baseVal = (k) => (baseSummary && typeof baseSummary[k] === 'number' ? baseSummary[k] : 0);
  if (curSummary.fail > baseVal('fail')) return true;
  if (typeof curSummary.pass === 'number' && curSummary.pass < baseVal('pass')) return true;
  if (typeof curSummary.partial === 'number' && curSummary.partial > baseVal('partial')) return true;
  if (typeof curSummary.notMeasured === 'number' && curSummary.notMeasured > baseVal('notMeasured')) return true;
  return false;
}

export function shouldRollback({ baseSummary, newSummary, servicesBefore = {}, servicesAfter = {}, targetUnits = [] } = {}) {
  const reasons = [];
  if (!newSummary || typeof newSummary.fail !== 'number') {
    reasons.push('ACCEPTANCE_PARSE_FAILED: new acceptance summary missing or unparseable');
  } else if (isSummaryDegraded(baseSummary, newSummary)) {
    const baseVal = (k) => (baseSummary && typeof baseSummary[k] === 'number' ? baseSummary[k] : 0);
    if (newSummary.fail > baseVal('fail')) {
      reasons.push(`FAIL_INCREASED: fail ${baseVal('fail')} -> ${newSummary.fail}`);
    }
    if (typeof newSummary.pass === 'number' && newSummary.pass < baseVal('pass')) {
      reasons.push(`SUMMARY_REGRESSION: pass ${baseVal('pass')}->${newSummary.pass}`);
    }
    if (typeof newSummary.partial === 'number' && newSummary.partial > baseVal('partial')) {
      reasons.push(`SUMMARY_REGRESSION: partial ${baseVal('partial')}->${newSummary.partial}`);
    }
    if (typeof newSummary.notMeasured === 'number' && newSummary.notMeasured > baseVal('notMeasured')) {
      reasons.push(`SUMMARY_REGRESSION: notMeasured ${baseVal('notMeasured')}->${newSummary.notMeasured}`);
    }
  }
  const before = normalizeServiceStates(servicesBefore);
  const after = normalizeServiceStates(servicesAfter);
  const checkUnits = new Set([...Object.keys(after), ...targetUnits]);
  for (const [unit, st] of Object.entries(before)) {
    if (st === 'active') checkUnits.add(unit);
  }
  for (const unit of checkUnits) {
    if (after[unit] !== 'active') {
      reasons.push(`SERVICE_NOT_ACTIVE: ${unit} state=${after[unit] ?? 'missing'}`);
    }
  }
  return { rollback: reasons.length > 0, reasons };
}

function assertInside(baseDir, targetPath, label) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(base + path.sep)) {
    const err = new Error(`INVALID_WHITELIST: ${label} escapes base directory: ${targetPath}`);
    err.code = 'INVALID_WHITELIST';
    throw err;
  }
  return resolved;
}

function lstatMaybe(p, fsImpl) {
  try {
    return fsImpl.lstatSync(p);
  } catch {
    return null;
  }
}

// 展开目标路径中已存在的最近祖先 realpath，再拼接尚不存在的尾部段；
// 若某一级已是符号链接则 realpathSync 一并解析，悬空链接抛 INVALID_WHITELIST。
function realPathResolvingAncestors(absPath, fsImpl) {
  let cur = path.resolve(absPath);
  const suffix = [];
  for (;;) {
    if (lstatMaybe(cur, fsImpl)) {
      let real;
      try {
        real = fsImpl.realpathSync(cur);
      } catch {
        throw Object.assign(new Error(`INVALID_WHITELIST: realpath failed for ${cur}`), { code: 'INVALID_WHITELIST' });
      }
      return path.resolve(real, ...suffix.reverse());
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    suffix.push(path.basename(cur));
    cur = parent;
  }
}

function assertRealPathInside(baseDir, targetPath, label, fsImpl) {
  assertInside(baseDir, targetPath, label);
  const realBase = realPathResolvingAncestors(baseDir, fsImpl);
  const realTarget = realPathResolvingAncestors(targetPath, fsImpl);
  assertInside(realBase, realTarget, label);
}

function validateRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
    throw Object.assign(new Error('INVALID_WHITELIST: empty or non-string file path'), { code: 'INVALID_WHITELIST' });
  }
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:[\\/]/.test(relPath) || relPath.startsWith('\\')) {
    throw Object.assign(new Error(`INVALID_WHITELIST: absolute path rejected: ${relPath}`), { code: 'INVALID_WHITELIST' });
  }
  if (relPath.split(/[\\/]/).includes('..')) {
    throw Object.assign(new Error(`INVALID_WHITELIST: parent traversal rejected: ${relPath}`), { code: 'INVALID_WHITELIST' });
  }
  return relPath;
}

// 运行本体保护判定：先归一分隔符并做纯词法规范化（折叠 ./ 与重复 /），再判等于 ontology/export.json 或以 /ontology/export.json 结尾。
export function isProtectedOntologyTarget(targetPath) {
  if (typeof targetPath !== 'string') return false;
  const normalized = path.posix.normalize(targetPath.replaceAll('\\', '/'));
  return normalized === 'ontology/export.json' || normalized.endsWith('/ontology/export.json');
}

// 纯规划与白名单安全校验：不写任何文件。返回每个非保护文件的源/目标绝对路径与覆盖前是否存在。
// 所有条目（含受保护项）均照常执行越界、重复、symlink 与源文件存在性校验，最后仅过滤受保护目标。
export function planFileSync({ sourceRoot, targetRoot, files, fsImpl = fs } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw Object.assign(new Error('INVALID_WHITELIST: files must be a non-empty array'), { code: 'INVALID_WHITELIST' });
  }
  if (typeof sourceRoot !== 'string' || !sourceRoot || typeof targetRoot !== 'string' || !targetRoot) {
    throw Object.assign(new Error('INVALID_WHITELIST: sourceRoot and targetRoot are required'), { code: 'INVALID_WHITELIST' });
  }
  if (!lstatMaybe(path.resolve(sourceRoot), fsImpl) || !fsImpl.existsSync(sourceRoot)) {
    throw Object.assign(new Error(`SOURCE_ROOT_MISSING: ${sourceRoot}`), { code: 'SOURCE_FILE_MISSING' });
  }
  const seen = new Set();
  const allPlanned = files.map((rel) => {
    validateRelPath(rel);
    const sourcePath = assertInside(sourceRoot, path.resolve(sourceRoot, rel), 'source');
    const targetPath = assertInside(targetRoot, path.resolve(targetRoot, rel), 'target');
    if (seen.has(targetPath)) {
      throw Object.assign(new Error(`INVALID_WHITELIST: duplicate target path ${rel}`), { code: 'INVALID_WHITELIST' });
    }
    seen.add(targetPath);
    const srcLstat = lstatMaybe(sourcePath, fsImpl);
    if (srcLstat && srcLstat.isSymbolicLink()) {
      throw Object.assign(new Error(`SYMLINK_SOURCE_REJECTED: source file is a symlink: ${sourcePath}`), { code: 'INVALID_WHITELIST' });
    }
    // 源与目标的真实父目录链均不得逃逸出各自 base 的 realpath
    assertRealPathInside(sourceRoot, sourcePath, 'source', fsImpl);
    assertRealPathInside(targetRoot, targetPath, 'target', fsImpl);
    if (!srcLstat || !srcLstat.isFile()) {
      throw Object.assign(new Error(`SOURCE_FILE_MISSING: ${sourcePath}`), { code: 'SOURCE_FILE_MISSING' });
    }
    return {
      relPath: rel,
      sourcePath,
      targetPath,
      existsBefore: fsImpl.existsSync(targetPath),
      sizeBytes: fsImpl.statSync(sourcePath).size,
    };
  });
  return allPlanned.filter((item) => !isProtectedOntologyTarget(item.targetPath));
}

function tail500(s) {
  return String(s ?? '').slice(-500);
}

function runCmd(execImpl, cmd, args, { timeoutMs = 120000, cwd, env } = {}) {
  try {
    const out = execImpl(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    });
    return { ok: true, status: 0, stdout: String(out ?? ''), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err?.status === 'number' ? err.status : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: tail500(err?.stderr ?? err?.message ?? String(err)),
    };
  }
}

function runAcceptanceCmd({ acceptancePath, acceptanceEnv, execImpl, timeoutMs = 180000 }) {
  const res = runCmd(execImpl, 'bash', [acceptancePath], { timeoutMs, env: acceptanceEnv });
  const summary = res.ok ? parseSummary(res.stdout) : null;
  return { ok: res.ok && summary !== null, summary, status: res.status, stdoutTail: tail500(res.stdout), stderrTail: tail500(res.stderr) };
}

function getServiceStates(units, execImpl) {
  const out = {};
  for (const unit of units) {
    const res = runCmd(execImpl, 'systemctl', ['is-active', unit], { timeoutMs: 15000 });
    const trimmed = res.stdout.trim();
    // 仅 stdout trim 后严格等于 active 且命令成功才算健康；空串或异常输出一律记为非健康
    out[unit] = (res.ok && trimmed === 'active') ? 'active' : (trimmed && trimmed !== 'active' ? trimmed : 'unknown');
  }
  return out;
}

function restartUnits(units, execImpl) {
  const results = [];
  for (const unit of units) {
    const res = runCmd(execImpl, 'systemctl', ['restart', unit], { timeoutMs: 60000 });
    results.push({ unit, ok: res.ok, status: res.status, stderrTail: res.stderr });
  }
  return results;
}

export function nativeLoadOk(dir, packages, execImpl, nodeBin, fsImpl = fs) {
  if (!dir || !fsImpl.existsSync(dir) || !fsImpl.statSync(dir).isDirectory()) {
    return { ok: false, stderrTail: `native check dir missing: ${dir}` };
  }
  // 严格本地解析：createRequire 解析后的 realpath 必须位于被检查目录 realpath 内部，
  // 禁止向上级目录 node_modules 查找，并清空 NODE_PATH 避免外部路径污染。
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { createRequire } = require('node:module');",
    "const base = fs.realpathSync(process.cwd());",
    "const req = createRequire(path.join(process.cwd(), '__native_check__.js'));",
    `const pkgs = ${JSON.stringify(packages)};`,
    'for (const p of pkgs) {',
    '  const resolved = fs.realpathSync(req.resolve(p));',
    '  if (!resolved.startsWith(base + path.sep)) {',
    "    console.error('NATIVE_PKG_OUTSIDE_DIR: ' + p + ' resolved to ' + resolved);",
    '    process.exit(4);',
    '  }',
    '  req(resolved);',
    '}',
  ].join('\n');
  const res = runCmd(execImpl, nodeBin, ['-e', script], { cwd: dir, timeoutMs: 30000, env: { NODE_PATH: '' } });
  return { ok: res.ok, stderrTail: String(res.stderr || res.stdout || '').slice(0, 500), stdoutTail: tail500(res.stdout) };
}

function assertValidGroupName(name) {
  if (
    typeof name !== 'string' || name.length === 0 || name === '.' || name === '..' ||
    name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')
  ) {
    throw Object.assign(new Error(`INVALID_PLAN: invalid group name: ${String(name)}`), { code: 'INVALID_PLAN' });
  }
  return name;
}

function validatePkgName(pkg) {
  if (typeof pkg !== 'string' || !pkg || pkg.startsWith('/') || pkg.startsWith('.') || pkg.includes('\\') || pkg.split('/').some((s) => !s || s === '.' || s === '..')) {
    throw new Error(`INVALID_NATIVE_PACKAGE: ${String(pkg)}`);
  }
  return pkg;
}

function findExistingDirForStatfs(startDir, fsImpl) {
  let cur = path.resolve(startDir);
  while (!fsImpl.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return process.cwd();
    cur = parent;
  }
  return cur;
}

function resolveSandboxCwd(cwdInput, groupSandbox, fsImpl) {
  const raw = cwdInput ? String(cwdInput).replaceAll('{sandbox}', groupSandbox) : groupSandbox;
  const resolved = path.resolve(groupSandbox, raw);
  const baseReal = fsImpl.realpathSync(groupSandbox);
  let cwdReal;
  try {
    cwdReal = fsImpl.realpathSync(resolved);
  } catch {
    throw new Error(`INVALID_SANDBOX_CWD: cwd does not exist: ${resolved}`);
  }
  if (cwdReal !== baseReal) assertInside(baseReal, cwdReal, 'sandbox cwd');
  return cwdReal;
}

// 沙箱预跑：先镜像生产 targetDir（排除 node_modules 与 .git），软链接 node_modules，
// 再用源目录白名单文件覆盖，真实预演「生产现状 + 本次改动」；finally 只清理 mktemp 返回的精确路径。
export function runSandboxTests({ plans, execImpl, fsImpl = fs, tmpDir = os.tmpdir(), nodeBin = process.execPath }) {
  const sandboxDir = fsImpl.mkdtempSync(path.join(tmpDir, 'station-upg-'));
  const results = [];
  let ok = true;
  try {
    for (const group of plans) {
      const name = assertValidGroupName(group.name || 'group');
      const groupSandbox = path.resolve(sandboxDir, name);
      assertInside(path.resolve(sandboxDir), groupSandbox, 'sandbox group');
      fsImpl.mkdirSync(groupSandbox, { recursive: true });
      const mirrorBase = group.targetDir && fsImpl.existsSync(group.targetDir) && fsImpl.statSync(group.targetDir).isDirectory()
        ? group.targetDir
        : group.sourceDir;
      if (mirrorBase && fsImpl.existsSync(mirrorBase)) {
        fsImpl.cpSync(mirrorBase, groupSandbox, {
          recursive: true,
          filter: (src) => {
            const b = path.basename(src);
            return b !== 'node_modules' && b !== '.git';
          },
        });
      }
      const targetNm = group.targetDir ? path.join(group.targetDir, 'node_modules') : null;
      if (targetNm && fsImpl.existsSync(targetNm) && !lstatMaybe(path.join(groupSandbox, 'node_modules'), fsImpl)) {
        fsImpl.symlinkSync(targetNm, path.join(groupSandbox, 'node_modules'), 'dir');
      }
      for (const item of group.planned) {
        const dest = assertInside(groupSandbox, path.join(groupSandbox, item.relPath), 'sandbox');
        fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
        fsImpl.copyFileSync(item.sourcePath, dest);
      }
      const tests = [];
      if (Array.isArray(group.sandboxTests) && group.sandboxTests.length > 0) {
        for (const entry of group.sandboxTests) {
          if (Array.isArray(entry) && entry.length > 0) {
            const [cmd, ...args] = entry.map(String);
            tests.push({ cmd, args: args.map((a) => a.replaceAll('{sandbox}', groupSandbox)), cwd: groupSandbox, rawCwd: null });
          } else if (entry && typeof entry.cmd === 'string') {
            const args = (entry.args || []).map((a) => String(a).replaceAll('{sandbox}', groupSandbox));
            tests.push({ cmd: entry.cmd, args, cwd: groupSandbox, rawCwd: entry.cwd });
          }
        }
      } else {
        const testFiles = group.planned
          .map((p) => path.join(groupSandbox, p.relPath))
          .filter((p) => p.endsWith('.test.mjs') || p.endsWith('.test.js'));
        if (testFiles.length > 0) {
          tests.push({ cmd: nodeBin, args: ['--test', ...testFiles], cwd: groupSandbox, rawCwd: null });
        }
        for (const item of group.planned) {
          if (/\.(mjs|cjs|js)$/.test(item.relPath)) {
            tests.push({ cmd: nodeBin, args: ['--check', path.join(groupSandbox, item.relPath)], cwd: groupSandbox, rawCwd: null });
          }
        }
      }
      for (const t of tests) {
        let cwd = t.cwd;
        if (t.rawCwd) {
          try {
            cwd = resolveSandboxCwd(t.rawCwd, groupSandbox, fsImpl);
          } catch (err) {
            const msg = String(err?.message || err).slice(0, 300);
            results.push({ group: group.name, cmd: t.cmd, args: t.args, cwd: String(t.rawCwd), ok: false, stdoutTail: '', stderrTail: msg, outputTail: msg });
            ok = false;
            continue;
          }
        }
        const res = runCmd(execImpl, t.cmd, t.args, { cwd, timeoutMs: 120000 });
        const outTail = tail500(res.stdout);
        results.push({ group: group.name, cmd: t.cmd, args: t.args, cwd, ok: res.ok, stdoutTail: outTail, stderrTail: res.stderr, outputTail: outTail || res.stderr });
        if (!res.ok) ok = false;
      }
    }
    return { ok, sandboxDir, results };
  } finally {
    if (sandboxDir && path.dirname(sandboxDir) === path.resolve(tmpDir) && path.basename(sandboxDir).startsWith('station-upg-')) {
      fsImpl.rmSync(sandboxDir, { recursive: true, force: true });
    }
  }
}

async function backupSqliteDatabases({ sqliteBackup, backupRoot, execImpl }) {
  if (!Array.isArray(sqliteBackup) || sqliteBackup.length === 0) return [];
  const outDir = path.join(backupRoot, 'sqlite');
  fs.mkdirSync(outDir, { recursive: true });
  const saved = [];
  for (let i = 0; i < sqliteBackup.length; i++) {
    const entry = sqliteBackup[i];
    const dbPath = typeof entry === 'string' ? entry : entry?.dbPath;
    if (!dbPath) continue;
    const dest = path.join(outDir, `db-${i}.sqlite`);
    let done = false;
    try {
      const sqlite = await import('node:sqlite');
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        await sqlite.backup(db, dest);
        done = true;
      } finally {
        db.close();
      }
    } catch {
      done = false;
    }
    if (!done) {
      const res = runCmd(execImpl, 'sqlite3', [dbPath, `.backup ${dest}`], { timeoutMs: 120000 });
      if (!res.ok) throw new Error(`SQLITE_BACKUP_FAILED: ${dbPath}: ${res.stderr}`);
    }
    saved.push({ dbPath, backupPath: dest });
  }
  return saved;
}

// 备份 + 原子同步 + 原生重编 + 重启。若中途失败，返回 ok:false 且带 manifest，由调用方触发回滚。
export async function applyWithBackup({
  groups,
  backupRoot: givenBackupRoot,
  backupParentDir = os.tmpdir(),
  execImpl = nodeExecFileSync,
  fsImpl = fs,
  nativePackages = ['better-sqlite3'],
  nodeBin = process.execPath,
  daemonReload = false,
  sqliteBackup = [],
} = {}) {
  fsImpl.mkdirSync(backupParentDir, { recursive: true });
  const backupRoot = givenBackupRoot || fsImpl.mkdtempSync(path.join(backupParentDir, 'station-backup-'));
  const manifest = [];
  const seenTargets = new Set();
  const errors = [];
  const restarts = [];
  let filesApplied = 0;

  const safePlannedByGroup = groups.map((g) => (g.planned || []).filter((item) => !isProtectedOntologyTarget(item?.targetPath)));

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    for (const item of safePlannedByGroup[gi]) {
      // 落盘前复核符号链接与真实路径边界（防规划后被替换）
      const srcLst = lstatMaybe(item.sourcePath, fsImpl);
      if (!srcLst || srcLst.isSymbolicLink()) {
        errors.push(`SYMLINK_SOURCE_REJECTED: ${item.sourcePath}`);
        continue;
      }
      try {
        assertRealPathInside(g.sourceDir, item.sourcePath, 'source', fsImpl);
        assertRealPathInside(g.targetDir, item.targetPath, 'target', fsImpl);
      } catch (err) {
        errors.push(String(err.message || err).slice(0, 300));
        continue;
      }
      if (seenTargets.has(item.targetPath)) continue;
      seenTargets.add(item.targetPath);
      const existed = fsImpl.existsSync(item.targetPath);
      const entry = { targetPath: item.targetPath, existed, backupPath: null };
      if (existed) {
        const bPath = path.join(backupRoot, 'tree', item.targetPath);
        fsImpl.mkdirSync(path.dirname(bPath), { recursive: true });
        fsImpl.copyFileSync(item.targetPath, bPath);
        entry.backupPath = bPath;
        entry.mode = fsImpl.statSync(item.targetPath).mode & 0o777;
      }
      manifest.push(entry);
    }
  }

  // 原生包整目录备份（在重编与代码写入之前完成）：失败则中止升级不动生产
  const nativeBackups = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    if (!g.npmRebuildNative) continue;
    const pkgList = Array.isArray(g.nativePackages) && g.nativePackages.length ? g.nativePackages : nativePackages;
    for (const pkg of pkgList) {
      try {
        validatePkgName(pkg);
        const pkgTargetDir = path.join(g.targetDir, 'node_modules', ...pkg.split('/'));
        const existed = fsImpl.existsSync(pkgTargetDir);
        const groupKey = assertValidGroupName(g.name || `group-${gi}`);
        const backupDir = path.join(backupRoot, 'native', groupKey, ...pkg.split('/'));
        if (existed) {
          fsImpl.mkdirSync(path.dirname(backupDir), { recursive: true });
          fsImpl.cpSync(pkgTargetDir, backupDir, { recursive: true });
        }
        nativeBackups.push({ group: groupKey, groupDir: g.targetDir, pkg, targetDir: pkgTargetDir, backupPath: existed ? backupDir : null, existed });
      } catch (err) {
        errors.push(`NATIVE_BACKUP_FAILED: ${pkg}: ${String(err?.message || err).slice(0, 200)}`);
      }
    }
  }

  let sqliteBackups = [];
  try {
    sqliteBackups = await backupSqliteDatabases({ sqliteBackup, backupRoot, execImpl });
  } catch (err) {
    errors.push(String(err?.message || err).slice(0, 300));
  }
  const manifestPath = path.join(backupRoot, 'manifest.json');
  const writeManifest = () => fsImpl.writeFileSync(manifestPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    backupRoot,
    manifestPath,
    files: manifest,
    nativeBackups,
    sqliteBackups,
  }, null, 2));
  writeManifest();

  if (errors.length > 0) {
    return { ok: false, preApplyAbort: true, errors, filesApplied, backupRoot, manifestPath, manifest, nativeBackups, sqliteBackups, restarts };
  }

  const ownTmpFiles = new Set();
  try {
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      for (const item of safePlannedByGroup[gi]) {
        assertRealPathInside(g.targetDir, item.targetPath, 'target', fsImpl);
        fsImpl.mkdirSync(path.dirname(item.targetPath), { recursive: true });
        assertRealPathInside(g.targetDir, item.targetPath, 'target', fsImpl);
        const tmpPath = `${item.targetPath}.upg-tmp.${process.pid}`;
        ownTmpFiles.add(tmpPath);
        fsImpl.copyFileSync(item.sourcePath, tmpPath);
        fsImpl.chmodSync(tmpPath, fsImpl.statSync(item.sourcePath).mode & 0o777);
        fsImpl.renameSync(tmpPath, item.targetPath);
        ownTmpFiles.delete(tmpPath);
        filesApplied++;
      }
      if (g.npmRebuildNative) {
        const pkgList = Array.isArray(g.nativePackages) && g.nativePackages.length ? g.nativePackages : nativePackages;
        const cwd = g.targetDir;
        const rebuild = runCmd(execImpl, g.npmBin || 'npm', ['rebuild', ...pkgList], { cwd, timeoutMs: 300000 });
        const check = rebuild.ok ? nativeLoadOk(cwd, pkgList, execImpl, nodeBin, fsImpl) : { ok: false, stderrTail: rebuild.stderr };
        if (!rebuild.ok || !check.ok) {
          errors.push(`NATIVE_REBUILD_FAILED: ${g.name}: ${tail500(rebuild.stderr || check.stderrTail)}`);
        }
      }
    }
    const allUnits = [...new Set(groups.flatMap((g) => g.serviceUnits || []))];
    if (allUnits.length > 0) {
      if (daemonReload) {
        const dr = runCmd(execImpl, 'systemctl', ['daemon-reload'], { timeoutMs: 30000 });
        restarts.push({ unit: '(daemon-reload)', ok: dr.ok, status: dr.status, stderrTail: dr.stderr });
        if (!dr.ok) errors.push(`DAEMON_RELOAD_FAILED: rc=${dr.status}`);
      }
      for (const r of restartUnits(allUnits, execImpl)) {
        restarts.push(r);
        if (!r.ok) errors.push(`RESTART_FAILED: ${r.unit} (rc=${r.status})`);
      }
    }
  } catch (err) {
    errors.push(`APPLY_EXCEPTION: ${String(err?.message || err).slice(0, 500)}`);
  } finally {
    for (const tmp of ownTmpFiles) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    try { writeManifest(); } catch { /* ignore */ }
  }

  return { ok: errors.length === 0, errors, filesApplied, backupRoot, manifestPath, manifest, nativeBackups, sqliteBackups, restarts };
}

export async function rollbackFromManifest({
  manifest = [],
  nativeBackups = [],
  sqliteBackups = [],
  groups = [],
  execImpl = nodeExecFileSync,
  fsImpl = fs,
  daemonReload = false,
  nativePackages = ['better-sqlite3'],
  nodeBin = process.execPath,
} = {}) {
  const errors = [];
  const restarts = [];
  const nativeRestored = [];
  const ownTmpFiles = new Set();
  const units = [...new Set(groups.flatMap((g) => g.serviceUnits || []))];

  // 1. 先停止本次全部目标服务单元；任一 stop 失败立即停止后续一切生产写盘与重启，保留现场防数据分裂写
  let stopFailed = false;
  for (const unit of units) {
    const res = runCmd(execImpl, 'systemctl', ['stop', unit], { timeoutMs: 60000 });
    const stopOk = res.ok && res.status === 0;
    restarts.push({ unit, action: 'stop', ok: stopOk, status: res.status, stderrTail: res.stderr });
    if (!stopOk) {
      stopFailed = true;
      errors.push(`ROLLBACK_STOP_FAILED: ${unit} (rc=${res.status})`);
    }
  }
  if (stopFailed) {
    return {
      errors,
      restarts,
      nativeRestored,
      nativeLoadOk: false,
      sqliteRestored: false,
      filesRestored: false,
      abortedStop: true,
    };
  }

  try {
    // 2. 恢复代码文件、删除本次新增文件
    let fileErrors = 0;
    for (const entry of manifest) {
      try {
        if (entry.existed) {
          const tmpPath = `${entry.targetPath}.upg-tmp.${process.pid}`;
          ownTmpFiles.add(tmpPath);
          fsImpl.copyFileSync(entry.backupPath, tmpPath);
          if (entry.mode) fsImpl.chmodSync(tmpPath, entry.mode);
          fsImpl.renameSync(tmpPath, entry.targetPath);
          ownTmpFiles.delete(tmpPath);
        } else if (fsImpl.existsSync(entry.targetPath)) {
          fsImpl.rmSync(entry.targetPath, { force: true });
        }
      } catch (err) {
        fileErrors++;
        errors.push(`ROLLBACK_FILE_FAILED: ${entry.targetPath}: ${String(err?.message || err).slice(0, 200)}`);
      }
    }

    // 3. 恢复原生包整目录，并对相关组做本地严格 require 复验
    for (const nb of nativeBackups) {
      try {
        fsImpl.rmSync(nb.targetDir, { recursive: true, force: true });
        if (nb.existed) {
          if (!nb.backupPath || !fsImpl.existsSync(nb.backupPath)) throw new Error('native package backup missing');
          fsImpl.mkdirSync(path.dirname(nb.targetDir), { recursive: true });
          fsImpl.cpSync(nb.backupPath, nb.targetDir, { recursive: true });
        }
        nativeRestored.push(nb.targetDir);
      } catch (err) {
        errors.push(`NATIVE_RESTORE_FAILED: ${nb.targetDir}: ${String(err?.message || err).slice(0, 200)}`);
      }
    }
    let nativeLoadHealthy = true;
    const checkedGroupDirs = new Set();
    for (const nb of nativeBackups) {
      if (checkedGroupDirs.has(nb.groupDir)) continue;
      checkedGroupDirs.add(nb.groupDir);
      const pkgList = nativeBackups.filter((item) => item.groupDir === nb.groupDir && item.existed).map((item) => item.pkg);
      if (pkgList.length === 0) continue;
      const chk = nativeLoadOk(nb.groupDir, pkgList, execImpl, nodeBin, fsImpl);
      if (!chk.ok) {
        nativeLoadHealthy = false;
        errors.push(`NATIVE_ROLLBACK_LOAD_FAILED: ${nb.groupDir}: ${tail500(chk.stderrTail)}`);
      }
    }

    // 4. 原子恢复 sqlite 库并清理旧 -wal/-shm 文件
    let sqliteRestored = true;
    for (const sb of sqliteBackups) {
      const tmpDb = `${sb.dbPath}.rb-tmp.${process.pid}`;
      ownTmpFiles.add(tmpDb);
      try {
        fsImpl.copyFileSync(sb.backupPath, tmpDb);
        fsImpl.renameSync(tmpDb, sb.dbPath);
        ownTmpFiles.delete(tmpDb);
        fsImpl.rmSync(`${sb.dbPath}-wal`, { force: true });
        fsImpl.rmSync(`${sb.dbPath}-shm`, { force: true });
      } catch (err) {
        sqliteRestored = false;
        errors.push(`SQLITE_RESTORE_FAILED: ${sb.dbPath}: ${String(err?.message || err).slice(0, 200)}`);
      }
    }

    // 5. 拉起本次目标服务单元
    if (units.length > 0 || daemonReload) {
      if (daemonReload) {
        const dr = runCmd(execImpl, 'systemctl', ['daemon-reload'], { timeoutMs: 30000 });
        restarts.push({ unit: '(daemon-reload)', ok: dr.ok, status: dr.status, stderrTail: dr.stderr });
        if (!dr.ok) errors.push(`ROLLBACK_DAEMON_RELOAD_FAILED: rc=${dr.status}`);
      }
      for (const r of restartUnits(units, execImpl)) {
        restarts.push(r);
        if (!r.ok) errors.push(`ROLLBACK_RESTART_FAILED: ${r.unit} (rc=${r.status})`);
      }
    }

    return { errors, restarts, nativeRestored, nativeLoadOk: nativeLoadHealthy, sqliteRestored, filesRestored: fileErrors === 0, abortedStop: false };
  } finally {
    for (const tmp of ownTmpFiles) {
      try { fsImpl.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

function buildPlans({ sourceRoot, targetRoot, plan, fsImpl }) {
  if (!plan || !Array.isArray(plan.groups) || plan.groups.length === 0) {
    throw Object.assign(new Error('INVALID_PLAN: plan.groups must be a non-empty array'), { code: 'INVALID_PLAN' });
  }
  const names = new Set();
  return plan.groups.map((g, idx) => {
    const name = g.name !== undefined && g.name !== null ? String(g.name) : `group-${idx}`;
    assertValidGroupName(name);
    if (names.has(name)) throw Object.assign(new Error(`INVALID_PLAN: duplicate group name ${name}`), { code: 'INVALID_PLAN' });
    names.add(name);
    const sourceDir = path.resolve(sourceRoot, g.sourceSubdir || '.');
    const targetDir = path.isAbsolute(g.targetSubdir || '')
      ? path.resolve(g.targetSubdir)
      : path.resolve(targetRoot || '/', g.targetSubdir || '');
    const planned = planFileSync({ sourceRoot: sourceDir, targetRoot: targetDir, files: g.files, fsImpl });
    const plannedRels = new Set(planned.map((p) => p.relPath));
    const skippedProtected = g.files.filter((rel) => !plannedRels.has(rel));
    return {
      name,
      sourceDir,
      targetDir,
      planned,
      skippedProtected,
      serviceUnits: Array.isArray(g.serviceUnits) ? g.serviceUnits.map(String) : [],
      npmRebuildNative: Boolean(g.npmRebuildNative || plan.npmRebuildNative),
      nativePackages: g.nativePackages || plan.nativePackages,
      npmBin: typeof (g.npmBin || plan.npmBin) === 'string' ? (g.npmBin || plan.npmBin) : undefined,
      sandboxTests: g.sandboxTests || plan.sandboxTests,
    };
  });
}

// fail-closed 互斥锁：只用 wx 原子创建锁文件，绝不自动回收/移动/删除任何已存在的锁。
// 遇到 EEXIST（无论持有者死/活、无论 TTL 是否过期）一律直接返回 LOCKED。
export function acquireLock({ lockFile, fsImpl = fs } = {}) {
  fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true });
  const pid = process.pid;
  const token = crypto.randomUUID();
  const ts = Date.now();
  const payload = JSON.stringify({ pid, token, ts });
  try {
    fsImpl.writeFileSync(lockFile, payload, { flag: 'wx' });
    return { ok: true, token, pid };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { ok: false, reason: `LOCKED: 锁文件已存在（请先确认无升级进程在运行后删除或用 --unlock 解锁）: ${lockFile}` };
    }
    throw err;
  }
}

// 只允许释放本进程刚创建的那把锁：核对 token 与 pid 均匹配后才删除。
export function releaseLock({ lockFile, lockInfo, fsImpl = fs } = {}) {
  if (!lockInfo?.ok || !lockInfo.token) return false;
  try {
    const cur = JSON.parse(fsImpl.readFileSync(lockFile, 'utf8'));
    if (cur && cur.token === lockInfo.token && cur.pid === process.pid) {
      fsImpl.unlinkSync(lockFile);
      return true;
    }
  } catch {
    // 锁已不存在或不可读时不做任何删除
  }
  return false;
}

// 显式人工解锁（--unlock）：不做升级、不跑预检，仅删除指定锁文件（不存在则幂等成功）。
export function unlockLock({ lockFile, fsImpl = fs } = {}) {
  try {
    fsImpl.unlinkSync(lockFile);
    return { ok: true, removed: true };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, removed: false };
    throw err;
  }
}

export async function runUpgrade(options = {}, deps = {}) {
  const fsImpl = deps.fs || fs;
  const execImpl = deps.execFileSync || nodeExecFileSync;
  const sleepImpl = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const statfsImpl = deps.statfsSync || fs.statfsSync;
  const tmpDir = deps.tmpDir || os.tmpdir();
  const nodeBin = options.nodeBin || process.execPath;
  const sourceRoot = options.sourceRoot;
  const plan = options.plan;
  const apply = Boolean(options.apply) && !options.dryRun;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const acceptancePath = options.acceptancePath || plan.acceptancePath || path.join(moduleDir, 'acceptance.sh');
  const nativePackages = Array.isArray(plan.nativePackages) && plan.nativePackages.length > 0 ? plan.nativePackages : ['better-sqlite3'];
  const daemonReload = Boolean(plan.systemdDaemonReload);
  const settleMs = options.settleMs ?? plan.settleMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? plan.timeoutMs ?? 180000;
  const targetRoot = options.targetRoot || '/';
  const baseReceipt = { nodeVersion: process.version, manifestPath: null };

  let groups;
  try {
    groups = buildPlans({ sourceRoot, targetRoot, plan, fsImpl });
  } catch (err) {
    return { ...baseReceipt, status: 'aborted', stage: 'plan', errorCode: err.code || 'INVALID_PLAN', message: String(err.message || err) };
  }

  const allUnits = [...new Set(groups.flatMap((g) => g.serviceUnits || []))];
  const summaryList = (list) => list.flatMap((g) => g.planned.map((p) => ({ relPath: p.relPath, sourcePath: p.sourcePath, targetPath: p.targetPath, existsBefore: p.existsBefore })));

  if (options.dryRun) {
    return {
      ...baseReceipt,
      status: 'dry_run',
      filesPlanned: summaryList(groups),
      backupsPlanned: groups.flatMap((g) => g.planned.filter((p) => p.existsBefore).map((p) => p.targetPath)),
      newFilesPlanned: groups.flatMap((g) => g.planned.filter((p) => !p.existsBefore).map((p) => p.targetPath)),
      restartUnits: allUnits,
      npmRebuildGroups: groups.filter((g) => g.npmRebuildNative).map((g) => g.name),
    };
  }

  const lockFile = options.lockFile || plan.lockFile || '/var/lib/sofagent/station-upgrade/lock.json';
  let lockInfo = null;
  let sandboxResult = null;
  let backupRoot = null;
  const startedAt = Date.now();

  try {
    if (apply) {
      lockInfo = acquireLock({ lockFile, fsImpl });
      if (!lockInfo.ok) {
        return { ...baseReceipt, status: 'aborted', stage: 'lock', errorCode: 'LOCKED', message: lockInfo.reason };
      }
    }

    // 1. 预检：nativeCheckDirs 非非空数组（undefined/null/[]）一律回退默认非空列表；
    // 仅独立显式开关 skipNativePreflight: true（默认 false）可跳过 ABI 预检。
    const skipNativePreflight = Boolean(options.skipNativePreflight ?? plan.skipNativePreflight ?? false);
    if (!skipNativePreflight) {
      const defaultNativeDirs = ['/opt/sofagent-s1a', ...groups.filter((g) => g.npmRebuildNative).map((g) => g.targetDir)];
      const nativeCheckDirs = Array.isArray(plan.nativeCheckDirs) && plan.nativeCheckDirs.length > 0
        ? plan.nativeCheckDirs
        : [...new Set(defaultNativeDirs)];
      for (const dir of nativeCheckDirs) {
        const chk = nativeLoadOk(dir, nativePackages, execImpl, nodeBin, fsImpl);
        if (!chk.ok) {
          return { ...baseReceipt, status: 'aborted', stage: 'preflight', errorCode: 'NATIVE_ABI_CHECK_FAILED', dir, stderrTail: chk.stderrTail };
        }
      }
    }
    const minFreeBytes = options.minFreeBytes ?? plan.minFreeBytes ?? 2 * 1024 * 1024 * 1024;
    const statDir = findExistingDirForStatfs(groups[0].targetDir, fsImpl);
    const st = statfsImpl(statDir);
    const freeBytes = Number(st.bavail ?? st.bfree ?? 0) * Number(st.bsize ?? st.f_bsize ?? 4096);
    if (freeBytes < minFreeBytes) {
      return { ...baseReceipt, status: 'aborted', stage: 'preflight', errorCode: 'DISK_SPACE_LOW', freeBytes, minFreeBytes };
    }
    const baseAcc = runAcceptanceCmd({ acceptancePath, acceptanceEnv: plan.acceptanceEnv, execImpl, timeoutMs });
    if (!baseAcc.ok) {
      return {
        ...baseReceipt,
        status: 'aborted',
        stage: 'preflight',
        errorCode: 'ACCEPTANCE_PARSE_FAILED',
        message: 'baseline acceptance failed or SUMMARY missing; refusing to upgrade',
        acceptanceStatus: baseAcc.status,
        stdoutTail: baseAcc.stdoutTail,
        stderrTail: baseAcc.stderrTail,
      };
    }
    const baseSummary = baseAcc.summary;

    // 2. 沙箱预跑
    sandboxResult = runSandboxTests({ plans: groups, execImpl, fsImpl, tmpDir, nodeBin });
    if (!sandboxResult.ok) {
      return { ...baseReceipt, status: 'aborted', stage: 'sandbox', errorCode: 'SANDBOX_TESTS_FAILED', baseSummary, sandboxTests: sandboxResult.results };
    }

    if (!apply) {
      return {
        ...baseReceipt,
        status: 'preview',
        baseSummary,
        filesPlanned: summaryList(groups),
        backupsPlanned: groups.flatMap((g) => g.planned.filter((p) => p.existsBefore).map((p) => p.targetPath)),
        newFilesPlanned: groups.flatMap((g) => g.planned.filter((p) => !p.existsBefore).map((p) => p.targetPath)),
        restartUnits: allUnits,
        sandboxTests: sandboxResult.results,
      };
    }

    // 记录重启前服务状态（仅查询，不修改）
    const servicesBefore = getServiceStates(allUnits, execImpl);

    // 3-4. 备份、原子同步、原生重编、重启
    const applyRes = await applyWithBackup({
      groups,
      backupParentDir: options.backupDir || tmpDir,
      execImpl,
      fsImpl,
      nativePackages,
      nodeBin,
      daemonReload,
      sqliteBackup: plan.sqliteBackup || [],
    });
    backupRoot = applyRes.backupRoot;
    const manifestPath = applyRes.manifestPath || path.join(backupRoot, 'manifest.json');

    if (applyRes.preApplyAbort) {
      return {
        ...baseReceipt,
        status: 'aborted',
        stage: 'backup',
        errorCode: applyRes.errors.some((e) => e.startsWith('NATIVE_BACKUP_FAILED')) ? 'NATIVE_BACKUP_FAILED' : 'BACKUP_FAILED',
        message: applyRes.errors.join('; '),
        errors: applyRes.errors,
        manifestPath,
        backupRoot,
      };
    }

    // 5. 等待稳定后验收与自动回滚判定
    if (settleMs > 0) await sleepImpl(settleMs);
    const servicesAfter = getServiceStates(allUnits, execImpl);
    const newAcc = applyRes.ok
      ? runAcceptanceCmd({ acceptancePath, acceptanceEnv: plan.acceptanceEnv, execImpl, timeoutMs })
      : { ok: false, summary: null, status: -1 };
    const decision = shouldRollback({ baseSummary, newSummary: newAcc.summary, servicesBefore, servicesAfter, targetUnits: allUnits });
    const allReasons = [...applyRes.errors, ...decision.reasons];

    if (!decision.rollback && applyRes.ok) {
      return {
        ...baseReceipt,
        status: 'upgraded',
        manifestPath,
        baseSummary,
        newSummary: newAcc.summary,
        filesApplied: applyRes.filesApplied,
        backupRoot,
        restarts: applyRes.restarts,
        sandboxTests: sandboxResult.results,
        durationMs: Date.now() - startedAt,
      };
    }

    // 自动回滚：stop -> 恢复文件/原生包/sqlite -> 拉起服务 -> 复验
    const rb = await rollbackFromManifest({
      manifest: applyRes.manifest,
      nativeBackups: applyRes.nativeBackups,
      sqliteBackups: applyRes.sqliteBackups,
      groups,
      execImpl,
      fsImpl,
      daemonReload,
      nativePackages,
      nodeBin,
    });
    if (settleMs > 0) await sleepImpl(settleMs);
    const servicesAfterRb = getServiceStates(allUnits, execImpl);
    // stop 失败中止回滚时不再跑业务验收脚本，保留故障现场不做额外触碰
    const rbAcc = rb.abortedStop
      ? { ok: false, summary: null, status: -1 }
      : runAcceptanceCmd({ acceptancePath, acceptanceEnv: plan.acceptanceEnv, execImpl, timeoutMs });
    const servicesOk = allUnits.every((u) => servicesAfterRb[u] === 'active');
    const restartsOk = rb.restarts.every((r) => r.ok);
    const nativeOk = rb.nativeLoadOk !== false;
    const sqliteOk = rb.sqliteRestored !== false;
    const filesOk = rb.filesRestored !== false && rb.errors.length === 0;
    const accOk = rbAcc.ok && !isSummaryDegraded(baseSummary, rbAcc.summary);
    const rollbackHealthy = filesOk && restartsOk && servicesOk && accOk && nativeOk && sqliteOk;
    const rbReasons = [...allReasons, ...rb.errors];
    if (!rollbackHealthy) {
      console.error(`[upgrade] ALERT: rollback health check failed: filesOk=${filesOk} restartsOk=${restartsOk} servicesOk=${servicesOk} nativeOk=${nativeOk} sqliteOk=${sqliteOk} accOk=${accOk} reasons=${rbReasons.join('; ')}`);
    }
    return {
      ...baseReceipt,
      status: 'rolled_back',
      manifestPath,
      reasons: rbReasons,
      baseSummary,
      newSummary: newAcc.summary,
      recheckSummary: rbAcc.summary,
      rollbackHealthy,
      filesRestored: rb.filesRestored !== false,
      nativeRestored: rb.nativeRestored,
      sqliteRestored: rb.sqliteRestored,
      servicesAfterRollback: servicesAfterRb,
      rollbackErrors: rb.errors,
      restarts: rb.restarts,
      applyRestarts: applyRes.restarts,
      filesApplied: applyRes.filesApplied,
      backupRoot,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return { ...baseReceipt, status: 'aborted', stage: 'exception', errorCode: 'UPGRADE_EXCEPTION', message: String(err?.message || err).slice(0, 500), backupRoot, manifestPath: backupRoot ? path.join(backupRoot, 'manifest.json') : null };
  } finally {
    if (lockInfo?.ok) releaseLock({ lockFile, lockInfo, fsImpl });
  }
}

function parseCliArgs(argv) {
  const out = { apply: false, dryRun: false, unlock: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--unlock') out.unlock = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--skip-native-preflight') out.skipNativePreflight = true;
    else if (a === '--source') out.sourceRoot = argv[++i];
    else if (a === '--plan') out.planPath = argv[++i];
    else if (a === '--acceptance') out.acceptancePath = argv[++i];
    else if (a === '--backup-dir') out.backupDir = argv[++i];
    else if (a === '--lock-file') out.lockFile = argv[++i];
    else if (a === '--settle-ms') out.settleMs = Number(argv[++i]);
    else if (a === '--target-root') out.targetRoot = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  let cli;
  try {
    cli = parseCliArgs(argv);
    if (cli.unlock) {
      const lockFile = cli.lockFile || '/var/lib/sofagent/station-upgrade/lock.json';
      unlockLock({ lockFile, fsImpl: fs });
      console.log(`已人工删除锁文件（若原本存在），请确保没有其他 upgrade 进程在运行: ${lockFile}`);
      return 0;
    }
    if (!cli.sourceRoot || !cli.planPath) throw new Error('usage: node upgrade.mjs --source <dir> --plan <plan.json> [--dry-run] [--apply] | node upgrade.mjs --unlock [--lock-file <path>]');
  } catch (err) {
    console.error(String(err.message || err));
    return 1;
  }
  const plan = JSON.parse(fs.readFileSync(cli.planPath, 'utf8'));
  const receipt = await runUpgrade({ ...cli, plan });
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.status === 'upgraded' || receipt.status === 'dry_run' || receipt.status === 'preview') return 0;
  if (receipt.status === 'rolled_back') return 2;
  return 1;
}

const invokedAs = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedAs && invokedAs === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(String(err?.stack || err));
    process.exitCode = 1;
  });
}
