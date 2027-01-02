import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGhArgs, runGuardedGh, DEFAULT_CONFIG_PATH } from '../station/gh-guard.mjs';

const ALLOWED = ['KongFangXun/sofagent', 'KongFangXun/sofagent-s1a'];
const A = 'KongFangXun/sofagent';

const tmpDirs = [];
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function captureStderr(fn) {
  const orig = process.stderr.write.bind(process.stderr);
  let text = '';
  process.stderr.write = (chunk) => { text += String(chunk); return true; };
  try {
    const r = fn();
    return { r, stderr: text };
  } finally {
    process.stderr.write = orig;
  }
}

test('evaluateGhArgs_白名单放行矩阵_api评论pr创建短长参与其他子命令', () => {
  const okCases = [
    ['api', 'user'],
    ['api', `repos/${A}`, '--jq', '{name: .full_name, push: .permissions.push}'],
    ['api', `repos/${A}/issues?state=open`, '--include', '-H', 'If-None-Match: "abc"'],
    ['api', `repos/${A}/contents/README.md`, '-H', 'Accept: application/vnd.github.raw'],
    ['api', `repos/${A}/issues`, '--paginate', '--slurp'],
    ['api', `repos/${A}/pulls?state=open`, '-i', '-q', '.[].number'],
    ['auth', 'git-credential'],
    ['auth', 'git-credential', 'get'],
    ['auth', 'git-credential', 'store'],
    ['auth', 'status'],
    ['auth', 'status', '--hostname', 'github.com'],
    ['pr', 'view', '12', '-R', A, '--json', 'number,url,state'],
    ['pr', 'view', '-R', A, '--json', 'number,url', '12'],
    ['pr', 'list', '-R', A, '--head', 'bot/agent-1', '--state', 'open', '--limit', '20', '--json', 'number,url,headRefName'],
    ['pr', 'diff', '5', '--repo', A],
    ['pr', 'checks', '5', '-R', A],
    ['pr', 'status', '-R', A],
    ['pr', 'comment', '5', '-R', A, '--body', '已审阅 <!-- dsh-superagent:c1 -->'],
    ['issue', 'view', '3', '-R', A, '--json', 'number,url,body'],
    ['issue', 'list', '-R', A, '--limit', '10', '--state', 'open'],
    ['issue', 'comment', '3', '-R', A, '-b', '收到'],
    ['repo', 'view', '-R', A],
    ['repo', 'view', A],
  ];
  for (const argv of okCases) {
    const frozen = Object.freeze(argv.slice());
    const r = evaluateGhArgs(frozen, { allowedRepos: ALLOWED });
    assert.equal(r.ok, true, `应放行 ${JSON.stringify(argv)} -> ${r.reason || ''}`);
    assert.notEqual(r.argv, frozen, '应返回拷贝不引用入参数组');
  }

  // 三种 POST 评论形状与 marker 原样保留、以 - 开头的 body 值
  const posts = [
    ['api', `repos/${A}/issues/12/comments`, '-f', 'body=hello <!-- dsh-superagent:m1 -->'],
    ['api', `repos/${A}/pulls/7/comments`, '-X', 'POST', '-f', 'body=reply'],
    ['api', `repos/${A}/pulls/7/comments/99/replies`, '--method', 'POST', '--raw-field', 'body=-leading dash ok\n第二行'],
  ];
  for (const argv of posts) {
    const r = evaluateGhArgs(argv, { allowedRepos: ALLOWED });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.argv[0], 'api');
    assert.equal(r.argv[1], argv[1]);
    assert.ok(r.argv.some((x) => x.startsWith('body=')));
  }
  assert.ok(evaluateGhArgs(posts[0], { allowedRepos: ALLOWED }).argv.includes('body=hello <!-- dsh-superagent:m1 -->'));

  // pr create 长参与短参规范化到同一固定顺序数组
  const longP = ['pr', 'create', '--repo', A, '--base', 'main', '--head', 'bot/agent-1', '--title', '标题', '--body', '正文'];
  const shortP = ['pr', 'create', '-R', A.toLowerCase(), '-B', 'main', '-H', 'bot/agent-1', '-t', '标题', '-b', '正文'];
  const expectP = ['pr', 'create', '--repo', A, '--base', 'main', '--head', 'bot/agent-1', '--title', '标题', '--body', '正文'];
  assert.deepEqual(evaluateGhArgs(longP, { allowedRepos: ALLOWED }).argv, expectP);
  assert.deepEqual(evaluateGhArgs(shortP, { allowedRepos: ALLOWED }).argv, expectP);
});

test('evaluateGhArgs_负向攻击矩阵_全部拒绝且reason固定不回显', () => {
  const prBase = ['pr', 'create', '--repo', A, '--base', 'main', '--head', 'bot/x', '--title', 't'];
  const badCases = [
    ['pr', 'merge', '5', '-R', A],
    ['pr', 'close', '5', '-R', A],
    ['pr', 'edit', '5', '-R', A],
    ['pr', 'reopen', '5', '-R', A],
    ['pr', 'ready', '5', '-R', A],
    ...['--web', '-w', '--dry-run', '--editor', '-e', '--fill', '-f', '--body-file', '-F', '--template', '--attach'].map((f) =>
      f === '--body-file' || f === '-F' || f === '--template' ? [...prBase, f, '/etc/passwd'] : f === '-f' ? [...prBase, f] : [...prBase, f]),
    ['pr', 'create', '--repo', A, '--base', 'main', '--title', 't'], // 缺 --head
    ...['main', 'master', 'bot/a..b', 'user:bot/x', 'bot/x:y', 'refs/heads/main', 'bot/x:refs/heads/main', '--exec'].map((h) => [
      'pr', 'create', '--repo', A, '--base', 'main', '--head', h, '--title', 't',
    ]),
    ...['KongFangXun/other', 'evil.com/owner/repo', 'owner/repo/extra'].map((r) => ['pr', 'view', '--repo', r]),
    ['pr', 'create', '--repo', A, '--repo', 'KongFangXun/sofagent-s1a', '--base', 'main', '--head', 'bot/x', '--title', 't'],
    ['pr', 'create', '-R', A, '--repo', A, '--base', 'main', '--head', 'bot/x', '--title', 't'],
    ['pr', 'create', '--repo', A, '--base', 'main', '--head', 'bot/x', '--head', 'main', '--title', 't'],
    ['pr', 'create', '--repo', A, '--base', 'main', '--base', 'dev', '--head', 'bot/x', '--title', 't'],
    ['api', `repos/${A}`, '-F', 'file=@/etc/passwd'],
    ['api', `repos/${A}`, '--input', '/tmp/x'],
    ['api', `repos/${A}`, '-X', 'DELETE'],
    ['api', `repos/${A}`, '--method=POST'],
    ['api', `repos/${A}`, '-XPOST'],
    ['api', `repos/${A}`, '-iX', 'POST'],
    ['api', `repos/${A}`, '--method', 'PUT'],
    ['api', `repos/${A}`, '--method', 'GET', '-X', 'GET'],
    ['api', `repos/${A}`, '-H', 'Authorization: Bearer secret'],
    ['api', `repos/${A}`, '--hostname', 'evil.com'],
    ['api', `repos/${A}`, '--cache', '/tmp/cache'],
    ['api', `repos/${A}/hooks`, '-f', 'body=x'],
    ['api', `repos/${A}/releases`, '-f', 'body=x'],
    ['api', `repos/${A}/git/refs`, '-f', 'body=x'],
    ['api', `repos/${A}/issues/1/comments`, '-f', 'title=x'],
    ['api', `repos/${A}/issues/1/comments`, '-f', 'body=a', '-f', 'body=b'],
    ['api', `repos/${A}/secrets`],
    ['api', `repos/${A}/actions/secrets`],
    ['api', `repos/${A}/issues/%2e%2e/hooks`],
    ['api', `/${'repos/' + A}`],
    ['api', 'evil.com/x'],
    ['api', `repos/${A}`, '--jq', '.a', '--jq', '.b'],
    ['auth', 'token'],
    ['auth', 'login'],
    ['auth', 'git-credential', 'get', '--hostname', 'evil.com'],
    ['secret', 'list'],
    ['release', 'create', 'v1'],
    ['workflow', 'run', 'ci.yml'],
    ['repo', 'clone', A],
    ['repo', 'fork', A],
    ['gh', 'api', 'user'],
    ['api'],
    ['api', 'user', '--help'],
    ['api', 'user', '-h'],
    ['pr', 'create', '--repo', A, '--base', 'main', '--head', 'bot/x', '--title', 'bad\n换行'],
    ['api', `repos/${A}`, '--jq', 'a\0b'],
    Array.from({ length: 70 }, (_, i) => (i === 0 ? 'api' : i === 1 ? 'user' : '--paginate')),
  ];
  for (const argv of badCases) {
    const r = evaluateGhArgs(argv, { allowedRepos: ALLOWED });
    assert.equal(r.ok, false, `应拒绝: ${JSON.stringify(argv)}`);
    assert.equal(typeof r.reason, 'string');
    assert.ok(!r.reason.includes(A) && !r.reason.includes('/etc/passwd'), 'reason 不得回显原始参数');
  }

  // body 里 PEM 私钥被重写抹掉，输出不含私钥原文
  const pem = '-----BEGIN PRIVATE ' + 'KEY-----\nMIIEsecretmaterial\n-----END PRIVATE ' + 'KEY-----';
  const prPost = evaluateGhArgs(['api', `repos/${A}/issues/1/comments`, '-f', 'body=' + pem], { allowedRepos: ALLOWED });
  assert.equal(prPost.ok, true);
  assert.ok(!prPost.argv.join(' ').includes('PRIVATE KEY-----') && !prPost.argv.join(' ').includes('MIIEsecretmaterial'));
});

function writeConfig(dir, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const fakeGh = overrides.realGh || path.join(dir, 'real-gh-bin');
  if (!fs.existsSync(fakeGh)) {
    fs.writeFileSync(fakeGh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(fakeGh, 0o755);
  }
  const cfg = {
    allowedRepos: ALLOWED,
    realGh: fakeGh,
    ghConfigDir: path.join(dir, 'gh-cfg-home'),
    homeDir: dir,
    ...overrides,
  };
  const p = path.join(dir, 'gh-guard.json');
  fs.writeFileSync(p, JSON.stringify(cfg));
  return { cfgPath: p, cfg };
}

test('runGuardedGh_参数拒绝与env隔离与argv/stdin透传_execImpl严格核验', () => {
  const dir = mkTmp('gh-run-');
  const { cfgPath, cfg } = writeConfig(dir);
  const canarySecret = 'canary-gh-' + 'token-secret-987654321';
  const savedEnv = {};
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'SOFAGENT_TOKEN_SECRET', 'NODE_OPTIONS']) savedEnv[k] = process.env[k];
  process.env.GH_TOKEN = 'ghp_' + '1234567890abcdef';
  process.env.GITHUB_TOKEN = canarySecret;
  process.env.GH_CONFIG_DIR = '/tmp/attacker-gh-config';
  process.env.SOFAGENT_TOKEN_SECRET = canarySecret;
  process.env.NODE_OPTIONS = '--require /tmp/evil.js';

  try {
    const calls = [];
    const execImpl = (file, args, opts) => {
      calls.push({ file, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    };
    // 拒绝时零 execImpl 调用，stderr 不泄露秘密参数
    const rej = captureStderr(() => runGuardedGh(['pr', 'merge', '5', '--repo', A + canarySecret], { configPath: cfgPath, execImpl }));
    assert.equal(rej.r.status, 64);
    assert.equal(calls.length, 0);
    assert.ok(!rej.stderr.includes(canarySecret));

    // 放行 pr create：argv 为规范化后参数、最小 env 不含 canary、GH_CONFIG_DIR 来自配置
    const okR = runGuardedGh(['pr', 'create', '-R', A, '-B', 'main', '-H', 'bot/a', '-t', 'T', '-b', 'B'], { configPath: cfgPath, execImpl });
    assert.deepEqual(okR, { status: 0 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, cfg.realGh);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.timeout, 120000);
    assert.equal(calls[0].opts.killSignal, 'SIGKILL');
    assert.deepEqual(calls[0].opts.stdio, ['ignore', 'inherit', 'inherit']);
    const env = calls[0].opts.env;
    assert.equal(env.GH_CONFIG_DIR, cfg.ghConfigDir);
    assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'SOFAGENT_TOKEN_SECRET', 'NODE_OPTIONS']) assert.equal(env[k], undefined, `${k} 不得透传`);
    assert.ok(!JSON.stringify(env).includes(canarySecret));

    // auth git-credential：非 github.com host 或 http protocol 一律 64 且不调 gh、不吐 token
    for (const badIn of [
      'protocol=https\nhost=evil.com\npassword=' + canarySecret + '\n',
      'protocol=http\nhost=github.com\npassword=' + canarySecret + '\n',
      'host=github.com\npassword=' + canarySecret + '\n',
    ]) {
      const c0 = calls.length;
      const cr = captureStderr(() => runGuardedGh(['auth', 'git-credential', 'get'], { configPath: cfgPath, execImpl, stdinText: badIn }));
      assert.equal(cr.r.status, 64);
      assert.equal(calls.length, c0, '非法 host 绝不可调真实 gh');
      assert.ok(!cr.stderr.includes(canarySecret));
    }

    // 合法 github.com https：原样把 stdinText 喂回给真实 gh（input + pipe/inherit/inherit）
    const goodIn = 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=' + canarySecret + '\n';
    const crOk = runGuardedGh(['auth', 'git-credential', 'get'], { configPath: cfgPath, execImpl, stdinText: goodIn });
    assert.equal(crOk.status, 0);
    const last = calls.at(-1);
    assert.deepEqual(last.args, ['auth', 'git-credential', 'get']);
    assert.equal(last.opts.input, goodIn);
    assert.deepEqual(last.opts.stdio, ['pipe', 'inherit', 'inherit']);

    // 子进程 signal / error / status null → status 1
    const cErr = captureStderr(() => runGuardedGh(['api', 'user'], {
      configPath: cfgPath, execImpl: () => ({ status: null, signal: 'SIGKILL' }),
    }));
    assert.equal(cErr.r.status, 1);

    // 配置 realGh 指向包装器自身 → 拒绝执行防自循环
    const selfCfg = writeConfig(path.join(dir, 'self'), { realGh: fileURLToPath(new URL('../station/gh-guard.mjs', import.meta.url)) });
    assert.equal(runGuardedGh(['api', 'user'], { configPath: selfCfg.cfgPath, execImpl }).status, 64);
    assert.equal(runGuardedGh(['api', 'user'], { configPath: path.join(dir, 'no-cfg.json'), execImpl }).status, 64);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('runGuardedGh_真实spawn假gh脚本_stdin与argv透传与CLI默认配置failClosed', () => {
  const dir = mkTmp('gh-real-');
  const outFile = path.join(dir, 'gh-stdin.txt');
  const argvFile = path.join(dir, 'gh-argv.txt');
  const fakeScript = path.join(dir, 'fake-real-gh.sh');
  fs.writeFileSync(fakeScript, `#!/bin/sh\ncat > "${outFile}"\nprintf '%s\\n' "$@" > "${argvFile}"\nexit 0\n`, { mode: 0o755 });
  fs.chmodSync(fakeScript, 0o755);
  const { cfgPath } = writeConfig(dir, { realGh: fakeScript });

  const inText = 'protocol=https\nhost=github.com\nusername=u\npassword=secret-canary-pw-123\n';
  // 不传 execImpl → 走真实 spawnSync 子进程，但目标是本地临时假 sh 脚本（不联网）
  const r = runGuardedGh(['auth', 'git-credential', 'get'], { configPath: cfgPath, stdinText: inText });
  assert.deepEqual(r, { status: 0 });
  assert.equal(fs.readFileSync(outFile, 'utf8'), inText);
  assert.deepEqual(fs.readFileSync(argvFile, 'utf8').trim().split('\n'), ['auth', 'git-credential', 'get']);

  // host=evil.com：真实子进程也不被调用（outFile 删除后仍不存在）
  fs.rmSync(outFile, { force: true });
  const rBad = captureStderr(() => runGuardedGh(['auth', 'git-credential', 'get'], { configPath: cfgPath, stdinText: 'protocol=https\nhost=evil.com\npassword=x\n' })).r;
  assert.equal(rBad.status, 64);
  assert.equal(fs.existsSync(outFile), false);

  // CLI 入口硬编码 /etc/sofagent/gh-guard.json（本机不存在），调用方 env 传配置路径也必须被忽略
  const wrapperFile = fileURLToPath(new URL('../station/gh-guard.mjs', import.meta.url));
  assert.equal(DEFAULT_CONFIG_PATH, '/etc/sofagent/gh-guard.json');
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, GH_GUARD_CONFIG: cfgPath, GH_GUARD_REAL_GH: fakeScript };
  const c1 = spawnSync(process.execPath, [wrapperFile, 'api', 'user'], { encoding: 'utf8', env });
  assert.equal(c1.status, 64);
  assert.equal(fs.existsSync(outFile), false, '调用方 env 伪造配置路径绝不能生效');
});

test('evaluateGhArgs_api解码后段校验与规范化输出_%73ecrets全拒_%70ulls归一_user放行', () => {
  const badEndpoints = [
    `repos/${A}/actions/%73ecrets`,
    `repos/${A}/actions/%53ECRETS`,
    `repos/${A}/actions/%73ecrets/public-key`,
    `repos/${A}/actions/%73%65crets`,
    `repos/${A}/%68ooks`,
    `repos/${A}/%48ooks/list`,
    `repos/${A}/issues/%68ooks`,
    `repos/Kong%46angXun/sofagent/actions/%73ecrets`,
  ];
  for (const ep of badEndpoints) {
    const r = evaluateGhArgs(['api', ep], { allowedRepos: ALLOWED });
    assert.equal(r.ok, false, `编码绕过必须拒绝: ${ep}`);
  }
  // POST 编码路径变形也不得绕过 secrets/hooks 黑名单或形状白名单
  assert.equal(evaluateGhArgs(['api', `repos/${A}/actions/%73ecrets`, '-f', 'body=x'], { allowedRepos: ALLOWED }).ok, false);

  // 合法路径输出规范化 endpoint（解码后重编码 + query 原样拼接 + user 特例）
  const u1 = evaluateGhArgs(['api', 'user'], { allowedRepos: ALLOWED });
  assert.deepEqual(u1, { ok: true, argv: ['api', 'user'] });
  const u2 = evaluateGhArgs(['api', `%75ser`], { allowedRepos: ALLOWED });
  assert.deepEqual(u2, { ok: true, argv: ['api', 'user'] });
  const pulls = evaluateGhArgs(['api', `repos/${A}/%70ulls?state=open&per_page=5`, '--jq', '.[].number'], { allowedRepos: ALLOWED });
  assert.equal(pulls.ok, true);
  assert.equal(pulls.argv[1], `repos/${A}/pulls?state=open&per_page=5`);
  assert.equal(pulls.argv.includes('--jq'), true);
  const comment = evaluateGhArgs(['api', `repos/${A}/%69ssues/12/comments`, '-f', 'body=hi'], { allowedRepos: ALLOWED });
  assert.equal(comment.ok, true);
  assert.equal(comment.argv[1], `repos/${A}/issues/12/comments`);
  assert.ok(comment.argv.includes('body=hi'));
});

test('R3 gh api pathPart 拒 %25 双重编码 而单层编码与 query 不受影响', () => {
  for (const ep of [
    `repos/${A}/actions/%2573ecrets`,
    `repos/${A}/actions/%25%37%33ecrets`,
    `repos/${A}/actions/%25secret`,
    `repos/${A}/actions/%2553ecrets`,
    `repos/${A}/hooks/%252F..`,
  ]) {
    assert.equal(evaluateGhArgs(['api', ep], { allowedRepos: ALLOWED }).ok, false, `双重编码必须拒绝: ${ep}`);
  }
  // 单层编码正常归一化
  const p = evaluateGhArgs(['api', `repos/${A}/%70ulls?state=open`, '--jq', '.[].number'], { allowedRepos: ALLOWED });
  assert.equal(p.ok, true);
  assert.equal(p.argv[1], `repos/${A}/pulls?state=open`);
  const q = evaluateGhArgs(['api', `repos/${A}/issues?labels=100%25`], { allowedRepos: ALLOWED });
  assert.equal(q.ok, true, 'query 中的 %25 不受 pathPart 规则影响');
});
