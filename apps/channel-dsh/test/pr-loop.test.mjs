import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { publishPullRequest } from '../station/pr-loop.mjs';

const tmpDirs = [];
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const OWNER = 'KongFangXun';
const REPO = 'sofagent';
const BRANCH = 'bot/agent-x';

function git(cwd, args) {
  return spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0' },
  });
}
function mustGit(cwd, args) {
  const r = git(cwd, args);
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepoWithWorkerCommit(prefix) {
  const root = mkTmp(prefix);
  const bare = path.join(root, 'remote.git');
  mustGit(root, ['init', '--bare', bare]);
  mustGit(root, ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  mustGit(seed, ['init', '-b', 'main']);
  mustGit(seed, ['config', 'user.name', 'Test']);
  mustGit(seed, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(seed, 'README.md'), '# demo\n');
  mustGit(seed, ['add', '.']);
  mustGit(seed, ['commit', '-qm', 'init']);
  mustGit(seed, ['push', bare, 'main:main']);
  const baseSha = mustGit(bare, ['rev-parse', 'main']);

  const dir = path.join(root, 'work');
  mustGit(root, ['clone', '-q', bare, dir]);
  mustGit(dir, ['config', 'user.name', 'Test']);
  mustGit(dir, ['config', 'user.email', 'test@example.com']);
  mustGit(dir, ['checkout', '-q', '-b', BRANCH]);
  return { root, bare, seed, dir, baseSha };
}

function commitFile(dir, rel, content, msg = 'worker change') {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  mustGit(dir, ['add', '--', rel]);
  mustGit(dir, ['commit', '-qm', msg]);
  return mustGit(dir, ['rev-parse', 'HEAD']);
}

function makeGhMock(overrides = {}) {
  const calls = [];
  const createCalls = [];
  const listItems = overrides.listItems || [];
  const createResult = overrides.createResult || { rc: 0, stdout: 'https://github.com/KongFangXun/sofagent/pull/123\n', stderr: '' };
  const ghRunner = async (args) => {
    const arr = Array.isArray(args) ? args : [];
    calls.push(arr.slice());
    assert.ok(!arr.includes('merge') && !arr.includes('release') && !arr.includes('tag'), '禁止调用 merge/release/tag');
    if (arr[0] === 'api') return { rc: 0, stdout: 'main\n', stderr: '' };
    if (arr[0] === 'pr' && arr[1] === 'list') return { rc: 0, stdout: JSON.stringify(listItems), stderr: '' };
    if (arr[0] === 'pr' && arr[1] === 'create') {
      createCalls.push(arr.slice());
      return typeof createResult === 'function' ? createResult(arr) : createResult;
    }
    throw new Error('非预期 ghRunner 调用: ' + JSON.stringify(arr));
  };
  return { calls, createCalls, ghRunner };
}

const stripEgress = async (inp) => ({ ok: true, band: 'strip', text: inp.payload, trace_id: 'tr-ok' });
const baseGate = { status: 'pass', scope: 'code', mappingMode: 'module', gateTouched: false, checks: [{ name: 'unit#1', cmd: 'node test/a.mjs', rc: 0, ok: true }] };

function baseOpts(fx, extra = {}) {
  return {
    dir: fx.dir,
    repoName: REPO,
    owner: OWNER,
    branchName: BRANCH,
    baseSha: fx.baseSha,
    gate: baseGate,
    title: '[PR] 改进模块',
    ticketId: 'tk_pr_1',
    envLike: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    managedRoots: [fx.root],
    egressFn: stripEgress,
    allowLocalRemote: true,
    localRemoteUrl: fx.bare,
    ...extra,
  };
}

test('publishPullRequest_门禁通过后推bot分支开PR_远端main不动且无tag无秘密外泄', async () => {
  const fx = makeRepoWithWorkerCommit('pr-pos-');
  const headSha = commitFile(fx.dir, 'src/feature.mjs', 'export const f = 1;\n');
  const gh = makeGhMock();
  let pushCount = 0;
  const realGitRunner = (args, cwd, env, t) => {
    if (args.includes('push')) {
      pushCount++;
      assert.ok(!args.includes('--force') && !args.includes('-f') && !args.includes('--tags'));
      assert.ok(!args.some((a) => a.includes('refs/heads/main')));
      assert.ok(args.includes(headSha + ':refs/heads/' + BRANCH));
      assert.ok(args.includes('core.hooksPath=/dev/null') || args.includes('-c'));
    }
    const r = git(cwd, args);
    return { rc: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const secretVal = 'sk-' + 'Q1w2E3r4'.repeat(4);
  const r = await publishPullRequest(baseOpts(fx, {
    gitRunner: realGitRunner, ghRunner: gh.ghRunner, summary: `完成 203.0.113.70 /root/.ssh 泄露 ${secretVal}`,
  }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.status, 'published');
  assert.equal(r.reused, false);
  assert.equal(r.prUrl, 'https://github.com/KongFangXun/sofagent/pull/123');
  assert.equal(r.prNumber, 123);
  assert.equal(r.autoMergeEligible, false);
  assert.equal(pushCount, 1);

  // 远端 main 未移动、bot 分支指向新 HEAD、ref 集合只有原 main 与新 bot 分支
  const refs = mustGit(fx.bare, ['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean).sort();
  assert.deepEqual(refs, ['refs/heads/bot/agent-x', 'refs/heads/main']);
  assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/main']), fx.baseSha);
  assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/' + BRANCH]), headSha);

  assert.equal(gh.createCalls.length, 1);
  const createArgs = gh.createCalls[0];
  const bodyIdx = createArgs.indexOf('--body');
  const body = createArgs[bodyIdx + 1];
  assert.ok(body && !body.includes('203.0.113.70') && !body.includes('/root/') && !body.includes(secretVal));
});

test('publishPullRequest_入参与门禁与分支与工作区与本地配置与EGRESS拦截_零push零gh建PR', async () => {
  // 1) 门禁未 pass：零 gitRunner 零 ghRunner 调用
  {
    const fx = makeRepoWithWorkerCommit('pr-gfail-');
    commitFile(fx.dir, 'a.mjs', 'export default 1;\n');
    let gCalls = 0;
    const r = await publishPullRequest(baseOpts(fx, {
      gate: { status: 'fail' },
      gitRunner: () => { gCalls++; return { rc: 0, stdout: '', stderr: '' }; },
      ghRunner: () => { throw new Error('不应调用 gh'); },
    }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GATE_NOT_PASS');
    assert.equal(gCalls, 0);
  }

  // 统一 spy gitRunner 统计 push 次数
  const runWithSpy = async (fx, extra, mutate) => {
    let pushN = 0;
    const wrappedGit = (args, cwd, env, t) => {
      if (args.includes('push')) pushN++;
      const r = git(cwd, args);
      return { rc: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const gh = makeGhMock(extra.ghOverrides || {});
    const opts = baseOpts(fx, { gitRunner: wrappedGit, ghRunner: gh.ghRunner, ...extra });
    delete opts.ghOverrides;
    if (mutate) await mutate();
    const r = await publishPullRequest(opts);
    return { r, pushN, gh };
  };

  // 2) 非 bot 分支名 / 当前分支不匹配
  {
    const fx = makeRepoWithWorkerCommit('pr-badbr-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    const { r, pushN } = await runWithSpy(fx, { branchName: 'main' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BRANCH_INVALID');
    assert.equal(pushN, 0);
  }
  {
    const fx = makeRepoWithWorkerCommit('pr-curbr-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    mustGit(fx.dir, ['checkout', '-q', 'main']);
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'BRANCH_MISMATCH');
    assert.equal(pushN, 0);
  }

  // 3) 脏工作区（新增未跟踪文件）
  {
    const fx = makeRepoWithWorkerCommit('pr-dirty-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    fs.writeFileSync(path.join(fx.dir, 'scratch.tmp'), 'uncommitted');
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'DIRTY_WORKTREE');
    assert.equal(pushN, 0);
  }

  // 4) 本地危险 git config 键逐项拦截
  for (const [k, v] of [
    ['credential.helper', 'store'],
    ['url.https://evil.example/.insteadOf', 'https://github.com/'],
    ['core.hooksPath', '/tmp/hooks'],
    ['http.https://github.com.extraheader', 'AUTHORIZATION: basic xxx'],
    ['core.sshCommand', 'evil-ssh'],
  ]) {
    const fx = makeRepoWithWorkerCommit('pr-cfg-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    mustGit(fx.dir, ['config', '--local', k, v]);
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'GIT_CONFIG_UNSAFE', `${k} 应被拒: ${JSON.stringify(r)}`);
    assert.equal(pushN, 0);
  }

  // 5) 改动文件含密钥或自包含禁用词 → COMPLIANCE_BLOCK
  {
    const fx = makeRepoWithWorkerCommit('pr-comp1-');
    commitFile(fx.dir, 'leak.mjs', 'const t = "' + 'ghp_' + 'abcd1234'.repeat(4) + '";\n');
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'COMPLIANCE_BLOCK');
    assert.equal(pushN, 0);
  }
  {
    const fx = makeRepoWithWorkerCommit('pr-comp2-');
    commitFile(fx.dir, 'doc.md', '引用 ' + 'DECI' + 'SIONS' + ' 文件\n');
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'COMPLIANCE_BLOCK');
    assert.equal(pushN, 0);
  }

  // 6) commit message 含 token 或禁用词 → COMMIT_MSG_BLOCK
  for (const msg of ['fix ' + 'ghp_' + 'abcd1234'.repeat(4), 'fix ' + 'PLA' + 'N/' + 'x']) {
    const fx = makeRepoWithWorkerCommit('pr-msg-');
    commitFile(fx.dir, 'ok.mjs', 'export const ok = 1;\n', msg);
    const { r, pushN } = await runWithSpy(fx, {});
    assert.equal(r.code, 'COMMIT_MSG_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
  }

  // 7) EGRESS 返回 block / !ok → EGRESS_BLOCKED 零 push；local 洁净档放行正常 push 开 PR
  for (const eg of [
    async () => ({ ok: true, band: 'block', text: 'x' }),
    async () => ({ ok: false, band: 'block', text: '' }),
  ]) {
    const fx = makeRepoWithWorkerCommit('pr-eg-');
    commitFile(fx.dir, 'ok.mjs', 'export const ok = 1;\n');
    const { r, pushN, gh } = await runWithSpy(fx, { egressFn: eg });
    assert.equal(r.code, 'EGRESS_BLOCKED', JSON.stringify(r));
    assert.equal(pushN, 0);
    assert.equal(gh.createCalls.length, 0);
  }
  const fxLocal = makeRepoWithWorkerCommit('pr-eg-local-');
  commitFile(fxLocal.dir, 'ok.mjs', 'export const ok = 2;\n');
  const locRun = await runWithSpy(fxLocal, { egressFn: async () => ({ ok: true, band: 'local', text: '' }) });
  assert.equal(locRun.r.ok, true, JSON.stringify(locRun.r));
  assert.equal(locRun.pushN, 1);
});

test('publishPullRequest_零提交不推送_已有PR复用_错误PRURL与push失败处理', async () => {
  // ahead === 0 → no_changes，零 push 零 pr create
  {
    const fx = makeRepoWithWorkerCommit('pr-zero-');
    const { r, pushN, gh } = await (async () => {
      let pn = 0;
      const gitRunner = (args, cwd) => { if (args.includes('push')) pn++; const x = git(cwd, args); return { rc: x.status, stdout: x.stdout, stderr: x.stderr }; };
      const gh = makeGhMock();
      const r = await publishPullRequest(baseOpts(fx, { gitRunner, ghRunner: gh.ghRunner }));
      return { r, pushN: pn, gh };
    })();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 'no_changes');
    assert.equal(r.prUrl, null);
    assert.equal(pushN, 0);
    assert.equal(gh.createCalls.length, 0);
  }

  // 已有 open PR → reused:true 不再 pr create
  {
    const fx = makeRepoWithWorkerCommit('pr-reuse-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    const url = 'https://github.com/KongFangXun/sofagent/pull/77';
    const gh = makeGhMock({ listItems: [{ number: 77, url, headRefName: BRANCH }] });
    const r = await publishPullRequest(baseOpts(fx, { ghRunner: gh.ghRunner }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.reused, true);
    assert.equal(r.prUrl, url);
    assert.equal(r.prNumber, 77);
    assert.equal(gh.createCalls.length, 0);
  }

  // pr create 返回别家仓 URL → PR_URL_INVALID
  {
    const fx = makeRepoWithWorkerCommit('pr-badurl-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    const gh = makeGhMock({ createResult: { rc: 0, stdout: 'https://github.com/evil/other/pull/999\n', stderr: '' } });
    const r = await publishPullRequest(baseOpts(fx, { ghRunner: gh.ghRunner }));
    assert.equal(r.code, 'PR_URL_INVALID');
  }

  // push 失败（不存在的本地 remote 路径）→ PUSH_FAILED 不建 PR
  {
    const fx = makeRepoWithWorkerCommit('pr-pushfail-');
    commitFile(fx.dir, 'a.mjs', 'x\n');
    const gh = makeGhMock();
    const r = await publishPullRequest(baseOpts(fx, { localRemoteUrl: path.join(fx.root, 'nonexistent.git'), ghRunner: gh.ghRunner }));
    assert.equal(r.code, 'PUSH_FAILED', JSON.stringify(r));
    assert.equal(gh.createCalls.length, 0);
  }

  // 不可信 baseSha 非祖先 → 拦截不 push
  {
    const fx = makeRepoWithWorkerCommit('pr-notanc-');
    const h1 = commitFile(fx.dir, 'a.mjs', '1\n');
    const orphan = mustGit(fx.seed, ['rev-parse', 'main']); // seed 与 fx 历史同根，另造无根提交作非祖先
    void h1; void orphan;
    const r = await publishPullRequest(baseOpts(fx, { baseSha: '0'.repeat(40) }));
    assert.equal(r.ok, false);
  }
});

test('publishPullRequest_本地config白名单_include.path外部insteadOf拦截零push_branch键放行与钉死SHA', async () => {
  // 1) include.path 指向外部含 insteadOf 的 cfg → GIT_CONFIG_UNSAFE 且 push=0，--list 带 --no-includes
  {
    const fx = makeRepoWithWorkerCommit('pr-inc-');
    commitFile(fx.dir, 'a.mjs', 'export const a = 1;\n');
    const evilCfg = path.join(fx.root, 'evil-inc.cfg');
    fs.writeFileSync(evilCfg, `[url "${fx.bare}"]\n\tinsteadOf = https://github.com/\n`);
    mustGit(fx.dir, ['config', '--local', 'include.path', evilCfg]);
    let pushN = 0;
    let listArgs = null;
    const gitRunner = (args, cwd, env, t) => {
      if (args.includes('config') && args.includes('--list')) listArgs = args.slice();
      if (args.includes('push')) pushN++;
      const r = git(cwd, args);
      return { rc: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const r = await publishPullRequest(baseOpts(fx, { gitRunner, ghRunner: makeGhMock().ghRunner }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GIT_CONFIG_UNSAFE');
    assert.equal(pushN, 0);
    assert.ok(listArgs.includes('--local') && listArgs.includes('--no-includes'), JSON.stringify(listArgs));
  }

  // 2) 白名单内 branch.<name>.remote/merge 不误伤，默认 gitRunner 推送到本地 bare，远端 SHA 恰等于扫描过的 headSha
  {
    const fx = makeRepoWithWorkerCommit('pr-branchcfg-');
    const headSha = commitFile(fx.dir, 'src/b.mjs', 'export const b = 2;\n');
    mustGit(fx.dir, ['config', 'branch.' + BRANCH + '.remote', 'origin']);
    mustGit(fx.dir, ['config', 'branch.' + BRANCH + '.merge', 'refs/heads/main']);
    const gh = makeGhMock();
    const r = await publishPullRequest(baseOpts(fx, { ghRunner: gh.ghRunner }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.headSha, headSha);
    assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/' + BRANCH]), headSha);
  }
});

test('publishPullRequest_防钩子与fsmonitor_pre-push恶意钩子在真实push下不执行_fsmonitor键被拒', async () => {
  // 1) core.fsmonitor 指向写 marker 的脚本：拒绝且 marker 不生成
  {
    const fx = makeRepoWithWorkerCommit('pr-fsm-');
    commitFile(fx.dir, 'a.mjs', '1\n');
    const marker = path.join(fx.root, 'fsm-marker.txt');
    const hookScript = path.join(fx.root, 'fsmon.sh');
    fs.writeFileSync(hookScript, `#!/bin/sh\nprintf 'fsm-ran' >> '${marker}'\nexit 0\n`, { mode: 0o755 });
    fs.chmodSync(hookScript, 0o755);
    mustGit(fx.dir, ['config', 'core.fsmonitor', hookScript]);
    const r = await publishPullRequest(baseOpts(fx, { ghRunner: makeGhMock().ghRunner }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GIT_CONFIG_UNSAFE');
    assert.equal(fs.existsSync(marker), false, 'fsmonitor 脚本绝不可执行');
  }

  // 2) 默认 .git/hooks/pre-push 写 marker（非 config 键）→ 默认 gitRunner 真实 push 到本地 bare 成功且 marker 不生成
  {
    const fx = makeRepoWithWorkerCommit('pr-prehook-');
    const headSha = commitFile(fx.dir, 'a.mjs', '2\n');
    const marker = path.join(fx.root, 'prepush-marker.txt');
    const hooksDir = path.join(fx.dir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const prePush = path.join(hooksDir, 'pre-push');
    fs.writeFileSync(prePush, `#!/bin/sh\nprintf 'hook-ran' >> '${marker}'\nexit 0\n`, { mode: 0o755 });
    fs.chmodSync(prePush, 0o755);
    const r = await publishPullRequest(baseOpts(fx, { ghRunner: makeGhMock().ghRunner }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.existsSync(marker), false, 'push 时 pre-push 钩子必须被 core.hooksPath=/dev/null 禁用');
    assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/' + BRANCH]), headSha);
  }
});

test('publishPullRequest_超2MB与软链接非删除文件零跳过拦截_PGP文件与提交说明拦截_零push', async () => {
  const runSpy = async (fx) => {
    let pushN = 0;
    const gitRunner = (args, cwd) => {
      if (args.includes('push')) pushN++;
      const r = git(cwd, args);
      return { rc: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const r = await publishPullRequest(baseOpts(fx, { gitRunner, ghRunner: makeGhMock().ghRunner }));
    return { r, pushN };
  };

  // >2MB 文件
  {
    const fx = makeRepoWithWorkerCommit('pr-big-');
    commitFile(fx.dir, 'big.bin', 'A'.repeat(2 * 1024 * 1024 + 128));
    const { r, pushN } = await runSpy(fx);
    assert.equal(r.code, 'COMPLIANCE_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
  }
  // 软链接文件（即使目标内容干净也零跳过）
  {
    const fx = makeRepoWithWorkerCommit('pr-link-');
    commitFile(fx.dir, 'clean.mjs', 'export const ok = 1;\n');
    fs.symlinkSync(path.join(fx.dir, 'clean.mjs'), path.join(fx.dir, 'link.mjs'));
    mustGit(fx.dir, ['add', 'link.mjs']);
    mustGit(fx.dir, ['commit', '-qm', 'add symlink']);
    const { r, pushN } = await runSpy(fx);
    assert.equal(r.code, 'COMPLIANCE_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
  }
  // PGP 私钥文件
  {
    const fx = makeRepoWithWorkerCommit('pr-pgpfile-');
    const pgp = ['-----BEGIN PGP PRIVATE ' + 'KEY BLOCK-----', 'hQEMAfakepgpbody123456', '-----END PGP PRIVATE ' + 'KEY BLOCK-----'].join('\n');
    commitFile(fx.dir, 'secret.asc', pgp + '\n');
    const { r, pushN } = await runSpy(fx);
    assert.equal(r.code, 'COMPLIANCE_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
  }
  // PGP 私钥 commit message
  {
    const fx = makeRepoWithWorkerCommit('pr-pgpmsg-');
    const pgpMsg = 'update\n-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----\nabc';
    commitFile(fx.dir, 'ok2.mjs', 'export const ok = 2;\n', pgpMsg);
    const { r, pushN } = await runSpy(fx);
    assert.equal(r.code, 'COMMIT_MSG_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
  }
});

function makeBufGitRunner(onArgs) {
  return (args, cwd, extraEnv, timeoutMs, encoding) => {
    if (typeof onArgs === 'function') onArgs(args);
    const asBuffer = encoding === 'buffer';
    const r = spawnSync('git', args, {
      cwd,
      encoding: asBuffer ? 'buffer' : 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
      },
    });
    return {
      rc: typeof r.status === 'number' ? r.status : -1,
      stdout: r.stdout !== undefined && r.stdout !== null ? r.stdout : (asBuffer ? Buffer.alloc(0) : ''),
      stderr: Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : String(r.stderr || ''),
    };
  };
}

test('R3 publishPullRequest 索引隐藏位 assume-unchanged 与 skip-worktree 直接 GIT_INDEX_HIDDEN 零 push', async () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const fx = makeRepoWithWorkerCommit('pr-r3-hid-');
    const tok = 'ghp_' + 'm4N8'.repeat(8);
    commitFile(fx.dir, 'hidden.mjs', `export const h = '${tok}';\n`);
    fs.writeFileSync(path.join(fx.dir, 'hidden.mjs'), 'export const h = "clean";\n');
    mustGit(fx.dir, ['update-index', flag, 'hidden.mjs']);
    assert.equal(mustGit(fx.dir, ['status', '--porcelain']), '', '隐藏位下 status 显示干净');

    let pushN = 0;
    const gitRunner = makeBufGitRunner((args) => { if (args.includes('push')) pushN++; });
    const gh = makeGhMock();
    const r = await publishPullRequest(baseOpts(fx, { gitRunner, ghRunner: gh.ghRunner }));
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'GIT_INDEX_HIDDEN', JSON.stringify(r));
    assert.equal(pushN, 0);
    assert.equal(gh.calls.length, 0, 'GIT_INDEX_HIDDEN 零 gh 调用');
    assert.equal(mustGit(fx.bare, ['for-each-ref', '--format=%(refname)', 'refs/heads/bot']), '');
    mustGit(fx.dir, ['update-index', flag === '--assume-unchanged' ? '--no-assume-unchanged' : '--no-skip-worktree', 'hidden.mjs']);
  }
});

test('R3 publishPullRequest 统一扫提交对象树: 特殊文件名 token 与提交 blob token 均 COMPLIANCE_BLOCK 零 push', async () => {
  for (const rel of ['src/normal-token.mjs', 'weird\t名\n"x\\.mjs']) {
    const fx = makeRepoWithWorkerCommit('pr-r3-obj-');
    const tok = 'ghp_' + 'T5r9'.repeat(8);
    commitFile(fx.dir, rel, `export const t = "${tok}";\n`);
    let pushN = 0;
    const gitRunner = makeBufGitRunner((args) => { if (args.includes('push')) pushN++; });
    const gh = makeGhMock();
    const r = await publishPullRequest(baseOpts(fx, { gitRunner, ghRunner: gh.ghRunner }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'COMPLIANCE_BLOCK', JSON.stringify(r));
    assert.equal(pushN, 0);
    assert.equal(gh.calls.length, 0);
  }

  // 提交对象树含软链接（工作区干净）→ COMPLIANCE_BLOCK 零 push
  const fx = makeRepoWithWorkerCommit('pr-r3-sym-');
  fs.symlinkSync('README.md', path.join(fx.dir, 'slink.md'));
  mustGit(fx.dir, ['add', 'slink.md']);
  mustGit(fx.dir, ['commit', '-qm', 'commit symlink']);
  let pushN = 0;
  const r = await publishPullRequest(baseOpts(fx, {
    gitRunner: makeBufGitRunner((args) => { if (args.includes('push')) pushN++; }),
    ghRunner: makeGhMock().ghRunner,
  }));
  assert.equal(r.code, 'COMPLIANCE_BLOCK');
  assert.equal(pushN, 0);
});

test('R3 publishPullRequest expectedHeadSha 不一致优先于脏树与push拦截_一致时正常发布', async () => {
  const fx = makeRepoWithWorkerCommit('pr-r3-exp-');
  const headSha = commitFile(fx.dir, 'a.mjs', 'export const a = 1;\n');
  let pushN = 0;
  const gitRunner = makeBufGitRunner((args) => { if (args.includes('push')) pushN++; });
  const gh = makeGhMock();
  const r1 = await publishPullRequest(baseOpts(fx, {
    gitRunner, ghRunner: gh.ghRunner, expectedHeadSha: fx.baseSha,
  }));
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'HEAD_CHANGED_SINCE_GATE', JSON.stringify(r1));
  assert.equal(pushN, 0);
  assert.equal(gh.calls.length, 0);

  // 即使工作区同时变脏，仍优先返回 HEAD_CHANGED_SINCE_GATE 且零 push
  fs.writeFileSync(path.join(fx.dir, 'uncommitted.tmp'), 'x');
  const r2 = await publishPullRequest(baseOpts(fx, {
    gitRunner, ghRunner: gh.ghRunner, expectedHeadSha: fx.baseSha,
  }));
  assert.equal(r2.code, 'HEAD_CHANGED_SINCE_GATE');
  assert.equal(pushN, 0);
  fs.rmSync(path.join(fx.dir, 'uncommitted.tmp'));

  // 非 40hex expectedHeadSha 直接拒绝
  const rBad = await publishPullRequest(baseOpts(fx, { gitRunner, expectedHeadSha: 'not-a-sha' }));
  assert.equal(rBad.ok, false);
  assert.equal(pushN, 0);

  // 传入正确 expectedHeadSha → 正常发布到本地 bare
  const rOk = await publishPullRequest(baseOpts(fx, {
    gitRunner, ghRunner: gh.ghRunner, expectedHeadSha: headSha,
  }));
  assert.equal(rOk.ok, true, JSON.stringify(rOk));
  assert.equal(rOk.headSha, headSha);
  assert.equal(pushN, 1);
  assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/' + BRANCH]), headSha);
});

test('R3 publishPullRequest 本地 config 放行 tagopt 与 vscode-merge-base 且默认 gitRunner 真 push 本地 bare 通过', async () => {
  const fx = makeRepoWithWorkerCommit('pr-r3-cfg-');
  const headSha = commitFile(fx.dir, 'cfg.mjs', 'export const c = 3;\n');
  mustGit(fx.dir, ['config', 'remote.origin.tagopt', '--no-tags']);
  mustGit(fx.dir, ['config', 'branch.' + BRANCH + '.vscode-merge-base', 'origin/main']);
  // 不传 gitRunner，走默认 defaultGitRunner（含 buffer 模式）真推本地 bare
  const r = await publishPullRequest(baseOpts(fx, { ghRunner: makeGhMock().ghRunner }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(mustGit(fx.bare, ['rev-parse', 'refs/heads/' + BRANCH]), headSha);

  // extensions.objectformat 与 promisor 仍不在白名单
  const fx2 = makeRepoWithWorkerCommit('pr-r3-cfgno-');
  commitFile(fx2.dir, 'c2.mjs', 'export const c2 = 1;\n');
  mustGit(fx2.dir, ['config', 'remote.origin.promisor', 'true']);
  const r2 = await publishPullRequest(baseOpts(fx2, { ghRunner: makeGhMock().ghRunner }));
  assert.equal(r2.code, 'GIT_CONFIG_UNSAFE');
});
