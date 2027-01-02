import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runHardGate, decideCodeGate } from '../src/ledger-bridge.mjs';
import { SOFA_REPOS } from '../station/workspace-git.mjs';

// PR 模式前置 · 代码①：gate detectedRepo 判据单测
// Repo-name resolution for the code gate: the git-detected name (remote.origin.url tail) is the
// fact and wins whenever present; the caller's repoName (untagged tickets default to "sofagent")
// is only a fallback for bare-mirror worktrees with no origin. Regression guard for the
// 2026-01-01 incident where a DSH fork worktree (detected as DSH-SuperAgent) was treated as
// sofagent and ran apps/channel-dsh/test/reject-assets.test.mjs → MODULE_NOT_FOUND.

const tmpDirs = [];
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// 与生产 /opt/station/gate-profiles.json 同形的 repo-only 规则（无 match/titlePrefix，仅按仓名命中）
// Same shape as the live gate-profiles.json: repo-only rules keyed purely on repo name.
const PROFILES = {
  timeoutMs: 20000,
  rules: [
    { name: 'sofagent-core-v2', repo: 'sofagent', commands: [['node', 'test-sofagent.mjs']] },
    { name: 's1a-core-v2', repo: 'sofagent-s1a', commands: [['node', 'test-s1a.mjs']] },
  ],
};

// 建一个 git 仓：originName 为 null 表示不配 origin（模拟裸镜像 worktree 无 remote.origin.url）
// originName=null leaves the repo without origin (bare-mirror worktree shape).
function makeRepo(prefix, { originName = null } = {}) {
  const root = mkTmp(prefix);
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  if (originName) git(dir, ['remote', 'add', 'origin', `https://github.com/KongFangXun/${originName}.git`]);
  // package.json 带真实 test 脚本：未命中 repo 规则时走默认 npm test 兜底而非 fail-closed
  // A real test script lets the no-rule-match path fall back to npm test instead of fail-closed.
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'gd', version: '1.0.0', private: true, scripts: { test: 'node -e "process.exit(0)"' } }) + '\n');
  fs.writeFileSync(path.join(dir, 'test-sofagent.mjs'), "console.log('sofagent rule ran');\n");
  fs.writeFileSync(path.join(dir, 'test-s1a.mjs'), "console.log('s1a rule ran');\n");
  fs.writeFileSync(path.join(dir, 'pkg.mjs'), 'export const a = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'init']);
  const head = git(dir, ['rev-parse', 'HEAD']);
  // 工作区改动：触发代码门禁路径（非只读早退）/ a source change forces the code-gate path
  fs.writeFileSync(path.join(dir, 'change.mjs'), 'export const c = 1;\n');
  return { root, dir, head };
}

const gateOpts = (fx) => ({
  profiles: PROFILES, managedRoots: [fx.root], baseHeadSha: fx.head, repoName: 'sofagent',
  spawnImpl: () => ({ status: 0, stdout: 'ok', stderr: '' }),
});

test('G1 gate仓名判据_SOFA六仓常量含六仓且含sofagent与sofagent-s1a_DSH_fork仓不在集合内', () => {
  assert.equal(SOFA_REPOS.length, 6);
  assert.ok(SOFA_REPOS.includes('sofagent'));
  assert.ok(SOFA_REPOS.includes('sofagent-s1a'));
  assert.ok(!SOFA_REPOS.includes('DSH-SuperAgent'), 'DSH fork 仓绝不在六仓集合内');
});

test('G2 gate仓名判据_git探测DSH-SuperAgent加repoName_sofagent_不命中sofagent-core-v2', () => {
  // 2026-01-01 事故复现：DSH fork worktree（origin 尾段 DSH-SuperAgent）+ 票面默认 sofagent
  const fx = makeRepo('gd-dsh-', { originName: 'DSH-SuperAgent' });
  const g = runHardGate('dev-task', { id: 'g2', title: '无标签票' }, fx.dir, gateOpts(fx));
  assert.equal(g.status, 'pass', JSON.stringify(g));
  const names = g.checks.map((c) => c.name);
  assert.ok(!names.some((n) => String(n).startsWith('sofagent-core-v2')), `不得命中 sofagent-core-v2: ${JSON.stringify(names)}`);
  assert.ok(!names.some((n) => String(n).startsWith('s1a-core-v2')), `不得命中 s1a-core-v2: ${JSON.stringify(names)}`);
  // 未命中任何 repo 规则 → 默认 npm test 兜底（非 profile_full）
  assert.equal(g.mappingMode, 'default_full', JSON.stringify(g));
  assert.equal(names[0], 'npm-test', JSON.stringify(names));
});

test('G3 gate仓名判据_无git探测加repoName_sofagent_回落票面命中sofagent-core-v2', () => {
  // 裸镜像 worktree 无 origin → detectRepoName 为 null → 回落票面 repoName（既有行为保持）
  const fx = makeRepo('gd-noorigin-');
  const g = runHardGate('dev-task', { id: 'g3', title: '无标签票' }, fx.dir, gateOpts(fx));
  assert.equal(g.status, 'pass', JSON.stringify(g));
  assert.equal(g.checks[0].name, 'sofagent-core-v2#1', JSON.stringify(g.checks));
});

test('G4 gate仓名判据_git探测sofagent-s1a加repoName_sofagent_事实优先命中s1a-core-v2', () => {
  const fx = makeRepo('gd-s1a-', { originName: 'sofagent-s1a' });
  const g = runHardGate('dev-task', { id: 'g4', title: '无标签票' }, fx.dir, gateOpts(fx));
  assert.equal(g.status, 'pass', JSON.stringify(g));
  assert.equal(g.checks[0].name, 's1a-core-v2#1', JSON.stringify(g.checks));
  assert.ok(!g.checks.some((c) => String(c.name).startsWith('sofagent-core-v2')), JSON.stringify(g.checks));
});

test('G5 gate仓名判据_decideCodeGate同判据_git探测DSH-SuperAgent不命中repo规则_探测sofagent则命中', () => {
  const fx = makeRepo('gd-dec-', { originName: 'DSH-SuperAgent' });
  const dec = decideCodeGate('dev-task', { id: 'g5', title: 'x' }, fx.dir, { ...PROFILES, managedRoots: [fx.root] }, { repoName: 'sofagent' });
  assert.equal(dec.run, true, JSON.stringify(dec));
  assert.equal(dec.matchedRule, null, JSON.stringify(dec));
  // 对照：git 探测 sofagent → 命中 / control: origin tail sofagent → matches
  const fx2 = makeRepo('gd-dec2-', { originName: 'sofagent' });
  const dec2 = decideCodeGate('dev-task', { id: 'g5b', title: 'x' }, fx2.dir, { ...PROFILES, managedRoots: [fx2.root] }, { repoName: 'sofagent-s1a' });
  assert.equal(dec2.matchedRule?.name, 'sofagent-core-v2', JSON.stringify(dec2));
});
