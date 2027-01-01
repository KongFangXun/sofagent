import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SOFA_REPOS, DEFAULT_GITHUB_OWNER, validateOwner, branchForName, validateBranchName,
  resolveTargetRepo, readRepoBindings, prepareWorkspace, isLocalConfigKeyAllowed,
  cleanupEndedWorktree,
} from '../station/workspace-git.mjs';

const tmpDirs = [];
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) {
    // 先清 git worktree 登记，再只删除 mkdtempSync 返回的精确临时根目录
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: os.tmpdir() } });
}
function mustGit(cwd, args) {
  const r = git(cwd, args);
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout.trim();
}

function buildBareRemote(root, repo, remotesRootDir) {
  const seed = path.join(root, 'seed-' + repo);
  const bareDir = remotesRootDir || path.join(root, 'remotes');
  fs.mkdirSync(bareDir, { recursive: true });
  const bare = path.join(bareDir, repo + '.git');
  mustGit(root, ['init', '--bare', bare]);
  mustGit(root, ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  fs.mkdirSync(seed, { recursive: true });
  mustGit(seed, ['init', '-b', 'main']);
  mustGit(seed, ['config', 'user.name', 'Test']);
  mustGit(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'index.mjs'), `export const repo = ${JSON.stringify(repo)};\n`);
  mustGit(seed, ['add', '.']);
  mustGit(seed, ['commit', '-qm', 'init ' + repo]);
  mustGit(seed, ['push', bare, 'main:main']);
  const tip = mustGit(bare, ['rev-parse', 'main']);
  return { seed, bare, remotesRoot: bareDir, tip };
}

test('resolveTargetRepo_binding与标签与冲突与默认_精确解析绝不回落非法标签', () => {
  assert.equal(SOFA_REPOS.length, 6);
  assert.equal(DEFAULT_GITHUB_OWNER, 'KongFangXun');
  assert.deepEqual(resolveTargetRepo({ title: '[s1a] 改', bindingRepo: 'sofagent-seal' }), { ok: true, repo: 'sofagent-seal', source: 'binding' });
  for (const bad of ['evil', 'KongFangXun/sofagent', '']) {
    const r = resolveTargetRepo({ title: '普通标题', bindingRepo: bad });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'REPO_TARGET_INVALID');
  }
  const hits = [
    ['[repo:sofagent-s1a] x', 'sofagent-s1a'],
    ['[仓:seal] x', 'sofagent-seal'],
    ['[仓:sofagent-ratchet]', 'sofagent-ratchet'],
    ['[s1m] x', 'sofagent-s1m'],
    ['[ratchet] x', 'sofagent-ratchet'],
    ['[fdeing] x', 'sofagent-fdeing'],
    ['[主仓] x', 'sofagent'],
  ];
  for (const [title, want] of hits) {
    const r = resolveTargetRepo({ title });
    assert.equal(r.ok, true, title);
    assert.equal(r.repo, want);
    assert.equal(r.source, 'title_tag');
  }
  for (const badTitle of ['[repo:evil]', '[repo:foo/bar]', '[s1a] [seal]', '[repo:sofagent] [s1a]', 'https://github.com/evil/x 改代码']) {
    const r = resolveTargetRepo({ title: badTitle });
    if (badTitle === 'https://github.com/evil/x 改代码') {
      assert.deepEqual(r, { ok: true, repo: 'sofagent', source: 'default_main' });
    } else {
      assert.equal(r.ok, false, badTitle);
      assert.equal(r.code, 'REPO_TARGET_INVALID');
    }
  }
  assert.deepEqual(resolveTargetRepo({ title: '无标签任务' }), { ok: true, repo: 'sofagent', source: 'default_main' });
});

test('branchForName与validateBranchName_防路径参数与refspec注入_严格校验', () => {
  assert.equal(validateOwner('KongFangXun'), true);
  assert.equal(validateOwner('-bad'), false);
  assert.equal(validateOwner('bad-'), false);
  assert.equal(validateOwner('a/b'), false);
  assert.equal(branchForName('agent-01.x'), 'bot/agent-01.x');
  assert.equal(branchForName('agent-01.x').split('/').at(-1), 'agent-01.x');
  assert.equal(validateBranchName('bot/agent-01.x'), true);
  for (const bad of ['../../x', 'a b', 'a/b;c', 'a/b', '.hidden', 'a..b', 'x.lock', 'x.', '--head', 'x@{y']) {
    assert.throws(() => branchForName(bad), /非法/, `应拒绝 name=${bad}`);
  }
  for (const badB of ['main', 'bot/', 'bot/../../x', 'bot/a..b', 'bot/user:x', 'refs/heads/bot/x', 'bot/' + 'a'.repeat(100)]) {
    assert.equal(validateBranchName(badB), false, badB);
  }
});

test('readRepoBindings_缺省与损坏与合法_失败关闭', () => {
  const dir = mkTmp('ws-bind-');
  assert.deepEqual(readRepoBindings(path.join(dir, 'missing.json')), {});
  const f = path.join(dir, 'b.json');
  fs.writeFileSync(f, JSON.stringify({ tk1: 'sofagent-s1a' }));
  assert.deepEqual(readRepoBindings(f), { tk1: 'sofagent-s1a' });
  for (const bad of ['[]', '{"tk1":"evil"}', '{"tk/1":"sofagent"}', '{broken']) {
    fs.writeFileSync(f, bad);
    assert.throws(() => readRepoBindings(f));
  }
});

test('prepareWorkspace_真本地bare仓建worktree与分支与元数据与重试_端到端验证', () => {
  const root = mkTmp('ws-prep-');
  // 两个 bare 远端放进同一个 localRemoteRoot 目录
  const remotesRoot = path.join(root, 'remotes');
  fs.mkdirSync(remotesRoot, { recursive: true });
  const { bare, tip, seed } = buildBareRemote(root, 'sofagent-s1a', remotesRoot);
  buildBareRemote(root, 'sofagent', remotesRoot);
  assert.ok(fs.existsSync(bare));

  const mirrorRoot = path.join(root, 'mirrors');
  const metaDir = path.join(root, 'meta');
  const env1 = {
    DSH_SUPERAGENT_DIR: path.join(root, 'work', 'worker-x'),
    DSH_SUPERAGENT_NAME: 'worker-x',
    DSH_SUPERAGENT_TICKET: 'tk_ws_1',
    DSH_SUPERAGENT_GITHUB_PR_HEAD: 'evil; rm -rf',
  };
  const r1 = prepareWorkspace({
    env: env1, mirrorRoot, localRemoteRoot: remotesRoot, metaDir, title: '[s1a] 优化',
    botLogin: 'FangXunKong', botEmail: 'bot@example.com', sleepImpl: () => {},
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.repo, 'sofagent-s1a');
  assert.equal(r1.branch, 'bot/worker-x');
  assert.equal(r1.baseSha, tip);
  assert.equal(path.basename(r1.dir), 'worker-x');
  assert.equal(mustGit(r1.dir, ['branch', '--show-current']), 'bot/worker-x');
  assert.equal(mustGit(r1.dir, ['rev-parse', 'HEAD']), tip);
  assert.equal(mustGit(r1.dir, ['status', '--porcelain']), '', '元数据在 worktree 之外，git status 应干净');
  const localCfg = mustGit(r1.dir, ['config', '--local', '--name-only', '--list']);
  assert.ok(!localCfg.includes('credential.'));
  const meta = JSON.parse(fs.readFileSync(path.join(metaDir, 'tk_ws_1.json'), 'utf8'));
  assert.equal(meta.ticketId, 'tk_ws_1');
  assert.equal(meta.branch, 'bot/worker-x');
  assert.equal(meta.baseSha, tip);
  assert.equal(meta.repo, 'sofagent-s1a');

  // 同名分支已存在 → 拒绝且不删原 worktree
  assert.throws(() => prepareWorkspace({
    env: { ...env1, DSH_SUPERAGENT_DIR: path.join(root, 'work2', 'worker-x'), DSH_SUPERAGENT_TICKET: 'tk_ws_3' },
    mirrorRoot, localRemoteRoot: remotesRoot, title: '[s1a] x', sleepImpl: () => {},
  }), /分支已存在/);
  assert.equal(fs.existsSync(r1.dir), true);
  assert.equal(mustGit(r1.dir, ['rev-parse', 'HEAD']), tip);

  // DSH_SUPERAGENT_DIR 与 NAME 不一致拒绝
  assert.throws(() => prepareWorkspace({
    env: { ...env1, DSH_SUPERAGENT_DIR: path.join(root, 'other-name'), DSH_SUPERAGENT_TICKET: 'tk_ws_4' },
    mirrorRoot, localRemoteRoot: remotesRoot, title: 'x', sleepImpl: () => {},
  }), /末段/);

  // fetch 连续 5 次失败 → 抛错且不建 worktree，sleep 次数 4 次（3/6/9/12 秒）
  const sleeps = [];
  let fetchCalls5 = 0;
  assert.throws(() => prepareWorkspace({
    env: { ...env1, DSH_SUPERAGENT_NAME: 'worker-f5', DSH_SUPERAGENT_DIR: path.join(root, 'work', 'worker-f5'), DSH_SUPERAGENT_TICKET: 'tk_f5' },
    mirrorRoot, localRemoteRoot: remotesRoot, title: 'x',
    sleepImpl: (ms) => sleeps.push(ms),
    execImpl: (cmd, args, o) => {
      if (args.includes('fetch')) { fetchCalls5++; return { status: 128, stdout: '', stderr: 'mock fail' }; }
      return spawnSync(cmd, args, o);
    },
  }), /连续 5 次失败/);
  assert.equal(fetchCalls5, 5);
  assert.deepEqual(sleeps, [3000, 6000, 9000, 12000]);
  assert.equal(fs.existsSync(path.join(root, 'work', 'worker-f5')), false);

  // 第 3 次失败后第 4 次成功 → 正常产出 worktree
  let fetchN = 0;
  const rRetry = prepareWorkspace({
    env: { ...env1, DSH_SUPERAGENT_NAME: 'worker-r4', DSH_SUPERAGENT_DIR: path.join(root, 'work', 'worker-r4'), DSH_SUPERAGENT_TICKET: 'tk_r4' },
    mirrorRoot, localRemoteRoot: remotesRoot, title: '[s1a] retry', sleepImpl: () => {},
    execImpl: (cmd, args, o) => {
      if (args.includes('fetch')) {
        fetchN++;
        if (fetchN <= 3) return { status: 128, stdout: '', stderr: 'transient' };
      }
      return spawnSync(cmd, args, o);
    },
  });
  assert.equal(fetchN, 4);
  assert.equal(rRetry.ok, true);
  assert.equal(mustGit(rRetry.dir, ['rev-parse', 'HEAD']), tip);

  // 新提交 push 到本地 bare main 后，新 worktree 能拿到新 tip
  fs.writeFileSync(path.join(seed, 'next.mjs'), 'export const v = 2;\n');
  mustGit(seed, ['add', '.']);
  mustGit(seed, ['commit', '-qm', 'second']);
  mustGit(seed, ['push', bare, 'main:main']);
  const newTip = mustGit(bare, ['rev-parse', 'main']);
  assert.notEqual(newTip, tip);
  const rNew = prepareWorkspace({
    env: { ...env1, DSH_SUPERAGENT_NAME: 'worker-new', DSH_SUPERAGENT_DIR: path.join(root, 'work', 'worker-new'), DSH_SUPERAGENT_TICKET: 'tk_new' },
    mirrorRoot, localRemoteRoot: remotesRoot, title: '[s1a] new commit', sleepImpl: () => {},
  });
  assert.equal(rNew.baseSha, newTip);
});

test('prepareWorkspace_CLI旗标白名单_拒未知旗标与等号连写与localRemoteRoot', () => {
  const cli = fileURLToPath(new URL('../station/workspace-git.mjs', import.meta.url));
  const tmp = mkTmp('ws-cli-');
  const run = (args, env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: tmp }) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });

  assert.equal(run([]).status, 64);
  assert.equal(run(['push']).status, 64);
  assert.equal(run(['prepare', '--local-remote-root', tmp]).status, 64);
  assert.equal(run(['prepare', '--mirror-root=' + tmp]).status, 64);
  assert.equal(run(['prepare', '--unknown-flag', 'x']).status, 64);

  // 合法旗标但缺 DSH_SUPERAGENT_* 环境变量 → exit 1，单行 JSON stderr 且 PREPARE_FAILED（在联网前失败）
  const r = run(['prepare', '--mirror-root', path.join(tmp, 'mirrors'), '--owner', 'KongFangXun']);
  assert.equal(r.status, 1, r.stderr);
  const j = JSON.parse(r.stderr.trim());
  assert.equal(j.ok, false);
  assert.equal(j.code, 'PREPARE_FAILED');
  assert.ok(j.error.length <= 240);
});

test('isLocalConfigKeyAllowed_闭集白名单与include/extensions等黑名单_严格判定', () => {
  const allowed = [
    'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
    'core.symlinks', 'core.ignorecase', 'core.precomposeunicode', 'core.sparsecheckout',
    'core.sparsecheckoutcone', 'remote.origin.url', 'remote.origin.fetch',
    'user.name', 'user.email', 'user.useconfigonly',
    'branch.bot/worker-x.remote', 'branch.bot/worker-x.merge', 'branch.main.merge',
    'Core.FileMode', 'USER.EMAIL',
  ];
  for (const k of allowed) assert.equal(isLocalConfigKeyAllowed(k), true, `应允许 ${k}`);
  const denied = [
    'include.path', 'includeif.gitdir:/tmp/x.path', 'extensions.worktreeconfig', 'extensions.objectformat',
    'url.https://evil.example/.insteadof', 'url.https://github.com/.insteadof', 'credential.helper',
    'credential.https://github.com.helper', 'http.https://github.com.extraheader', 'http.proxy',
    'core.hookspath', 'core.fsmonitor', 'core.fsmonitorhook', 'core.sshcommand', 'core.editor',
    'diff.external', 'remote.origin.pushurl', 'remote.evil.url', 'branch.x.pushremote', 'branch.x.rebase',
    'protocol.ext.allow', 'filter.x.clean', 'init.templateDir',
  ];
  for (const k of denied) assert.equal(isLocalConfigKeyAllowed(k), false, `应拒绝 ${k}`);
});

test('prepareWorkspace_本地config含include.path外部insteadOf_拒绝并清理worktree_标准worktree通过', () => {
  const root = mkTmp('ws-inc-');
  const remotesRoot = path.join(root, 'remotes');
  fs.mkdirSync(remotesRoot, { recursive: true });
  buildBareRemote(root, 'sofagent', remotesRoot);
  const mirrorRoot = path.join(root, 'mirrors');

  // 外部恶意 cfg 含 insteadOf 重定向
  const evilCfg = path.join(root, 'evil.cfg');
  fs.writeFileSync(evilCfg, '[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n');

  // 1) 真实写入 include.path 到独立 git 配置后由 execImpl 在 --list 返回（或直接注入真实 mirror config）
  // 先验证标准 worktree 正常通过且其 config 全在白名单内
  const okEnv = {
    DSH_SUPERAGENT_DIR: path.join(root, 'work', 'w-ok'), DSH_SUPERAGENT_NAME: 'w-ok', DSH_SUPERAGENT_TICKET: 'tk_ok',
  };
  const okR = prepareWorkspace({ env: okEnv, mirrorRoot, localRemoteRoot: remotesRoot, title: 'ok', sleepImpl: () => {} });
  assert.equal(okR.ok, true);
  const localCfgKeys = mustGit(okR.dir, ['config', '--local', '--no-includes', '--name-only', '--list'])
    .split('\n').map((s) => s.trim()).filter(Boolean);
  assert.ok(localCfgKeys.length > 0);
  for (const k of localCfgKeys) assert.equal(isLocalConfigKeyAllowed(k), true, `标准 worktree 配置键须在白名单: ${k}`);

  // 2) 注入 include.path 键（外部 cfg 含 insteadOf）→ prepareWorkspace 拒绝且新建 worktree 被移除
  const badEnv = {
    DSH_SUPERAGENT_DIR: path.join(root, 'work', 'w-bad'), DSH_SUPERAGENT_NAME: 'w-bad', DSH_SUPERAGENT_TICKET: 'tk_bad',
  };
  let listCalledWithNoIncludes = false;
  assert.throws(() => prepareWorkspace({
    env: badEnv, mirrorRoot, localRemoteRoot: remotesRoot, title: 'bad', sleepImpl: () => {},
    execImpl: (cmd, args, o) => {
      if (args.includes('config') && args.includes('--list')) {
        listCalledWithNoIncludes = args.includes('--local') && args.includes('--no-includes');
        return { status: 0, stdout: `user.name\ninclude.path\n`, stderr: '' };
      }
      return spawnSync(cmd, args, o);
    },
  }), /白名单外键/);
  assert.equal(listCalledWithNoIncludes, true, 'config --list 必须带 --local --no-includes');
  assert.equal(fs.existsSync(badEnv.DSH_SUPERAGENT_DIR), false, '拒绝后新建的 worktree 必须被移除');
  void evilCfg;
});

test('R3 isLocalConfigKeyAllowed 放行 tagopt 与 branch vscode-merge-base 且继续拒 include extensions promisor', () => {
  assert.equal(isLocalConfigKeyAllowed('remote.origin.tagopt'), true);
  assert.equal(isLocalConfigKeyAllowed('branch.main.vscode-merge-base'), true);
  assert.equal(isLocalConfigKeyAllowed('branch.bot.foo-bar.vscode-merge-base'), true);
  for (const bad of ['include.path', 'includeif.gitdir:/x.path', 'extensions.objectformat', 'remote.origin.promisor', 'partialclonefilter', 'http.extraheader', 'url.x.insteadof']) {
    assert.equal(isLocalConfigKeyAllowed(bad), false, `${bad} 必须继续拒绝`);
  }
});

/**
 * cleanupEndedWorktree（DECISIONS 0232 §一）：票结后清 DSH worktree + agent/<name> 分支（目录+分支一起清）。
 * 用真实 bare 仓 + 真实 worktree 测，不 mock git。
 * 夹具：bare 主仓 + 主 worktree（main）+ 一个 DSH 风格 `<skill>-<ticket12>` worktree（分支 `agent/<name>`）。
 * 顺序：merge-base 门禁（只读）→ worktree remove → branch -d；五态：
 * ① 干净+已合并 → 清 · ② 脏树 → skip（分支保留）· ③ 目录不存在 → 空 · ④ 分支未合并 → 都不动 · ⑤ worktree lock → skip（分支保留）
 */
describe('cleanupEndedWorktree', () => {
  const TICKET = 'abcdef1234567890abcdef1234567890';
  const SHORT = TICKET.slice(0, 12);
  const NAME = 'dsh-skill-' + SHORT;
  const BRANCH = 'agent/' + NAME;

  function buildFixture(prefix) {
    const root = mkTmp(prefix);
    const mirror = path.join(root, 'mirror.git');
    mustGit(root, ['init', '--bare', mirror]);
    mustGit(root, ['-C', mirror, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    const seed = path.join(root, 'seed');
    fs.mkdirSync(seed);
    mustGit(seed, ['init', '-b', 'main']);
    mustGit(seed, ['config', 'user.name', 'Test']);
    mustGit(seed, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(seed, 'a.txt'), 'a\n');
    mustGit(seed, ['add', '.']);
    mustGit(seed, ['commit', '-qm', 'init']);
    mustGit(seed, ['push', '-q', mirror, 'main:main']);
    const mainWt = path.join(root, 'main-wt');
    mustGit(root, ['-C', mirror, 'worktree', 'add', mainWt, 'main']);
    const workRoot = path.join(root, 'work');
    fs.mkdirSync(workRoot);
    const dshDir = path.join(workRoot, NAME);
    // -b 基于 main 建分支：此时 agent/<name> 与 main 同 tip，`branch -d` 视为已合并
    mustGit(root, ['-C', mirror, 'worktree', 'add', '-b', BRANCH, dshDir, 'main']);
    return { root, mirror, mainWt, workRoot, dshDir };
  }

  test('① 干净 + 分支已合并 → removed 含目录、worktree 登记消失、分支被删', () => {
    const { mirror, dshDir } = buildFixture('ws-clean-');
    const logs = [];
    const r = cleanupEndedWorktree(TICKET, { workRoot: path.dirname(dshDir), log: (m) => logs.push(m) });
    assert.deepEqual(r.removed, [dshDir]);
    assert.deepEqual(r.skipped, []);
    assert.equal(fs.existsSync(dshDir), false, 'worktree 目录应被 git 移除');
    const list = mustGit(mirror, ['worktree', 'list']);
    assert.ok(!list.includes(NAME), 'worktree 登记应已清除');
    assert.equal(mustGit(mirror, ['branch', '--list', BRANCH]), '', 'agent/<name> 分支应被删除');
    assert.ok(logs.some((m) => m.includes('removed')), 'log 应记 removed');
  });

  test('② 目录有未跟踪文件（脏树，分支已合并）→ skipped 含目录、removed 空、目录/登记/分支均在、不抛', () => {
    const { mirror, dshDir } = buildFixture('ws-dirty-');
    fs.writeFileSync(path.join(dshDir, 'untracked.txt'), 'x\n');
    const logs = [];
    const r = cleanupEndedWorktree(TICKET, { workRoot: path.dirname(dshDir), log: (m) => logs.push(m) });
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.skipped, [dshDir]);
    assert.equal(fs.existsSync(dshDir), true, '脏树目录不得被删');
    assert.ok(mustGit(mirror, ['worktree', 'list']).includes(NAME), 'worktree 登记应仍在');
    assert.ok(mustGit(mirror, ['branch', '--list', BRANCH]).includes(BRANCH), 'remove 失败时分支必须保留');
    assert.ok(logs.some((m) => m.includes('skip') && m.includes('dirty or locked')), 'log 应记 skip dirty or locked');
  });

  test('③ 目录不存在 → 两数组皆空、不抛、不调 git remove', () => {
    const root = mkTmp('ws-none-');
    const workRoot = path.join(root, 'work');
    fs.mkdirSync(workRoot);
    // 放一个不匹配 ticket 后缀的目录，确保只按后缀精确命中
    fs.mkdirSync(path.join(workRoot, 'other-skill-000000000000'));
    const r = cleanupEndedWorktree(TICKET, { workRoot });
    assert.deepEqual(r, { removed: [], skipped: [] });
    // workRoot 本身不存在也不抛
    assert.deepEqual(cleanupEndedWorktree(TICKET, { workRoot: path.join(root, 'nope') }), { removed: [], skipped: [] });
    // 非法 ticketId 失败关闭
    assert.deepEqual(cleanupEndedWorktree('', { workRoot }), { removed: [], skipped: [] });
    assert.deepEqual(cleanupEndedWorktree(null, { workRoot }), { removed: [], skipped: [] });
  });

  test('④ 干净但分支未合并（worktree 上有未合回主仓的 commit）→ skipped 含目录、目录与分支都在', () => {
    const { mirror, dshDir } = buildFixture('ws-unmerged-');
    // 在 worktree 上追加一个 commit，不合回 main → `branch -d` 拒（不带 -D）
    mustGit(dshDir, ['config', 'user.name', 'Test']);
    mustGit(dshDir, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(dshDir, 'b.txt'), 'b\n');
    mustGit(dshDir, ['add', '.']);
    mustGit(dshDir, ['commit', '-qm', 'unmerged work']);
    const logs = [];
    const r = cleanupEndedWorktree(TICKET, { workRoot: path.dirname(dshDir), log: (m) => logs.push(m) });
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.skipped, [dshDir]);
    assert.equal(fs.existsSync(dshDir), true, '未合并分支对应目录不得被删');
    assert.ok(mustGit(mirror, ['worktree', 'list']).includes(NAME), 'worktree 登记应仍在');
    assert.ok(mustGit(mirror, ['branch', '--list', BRANCH]).includes(BRANCH), '未合并分支必须保留');
    assert.ok(logs.some((m) => m.includes('skip') && m.includes('branch unmerged')), 'log 应记 skip branch unmerged');
  });

  test('⑤ 分支已合并但 worktree 被锁 → skipped、目录/分支都在、log 含 dirty or locked', () => {
    const { mirror, dshDir } = buildFixture('ws-locked-');
    mustGit(mirror, ['worktree', 'lock', dshDir]);
    const logs = [];
    const r = cleanupEndedWorktree(TICKET, { workRoot: path.dirname(dshDir), log: (m) => logs.push(m) });
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.skipped, [dshDir]);
    assert.equal(fs.existsSync(dshDir), true, '被锁 worktree 目录不得被删');
    assert.ok(mustGit(mirror, ['branch', '--list', BRANCH]).includes(BRANCH), 'remove 被拒时分支必须保留');
    assert.ok(logs.some((m) => m.includes('skip') && m.includes('dirty or locked')), 'log 应含 dirty or locked');
    // 收尾：解锁让 after() 的 rmSync 能清干净
    mustGit(mirror, ['worktree', 'unlock', dshDir]);
  });
});
