import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DOC_ONLY_SAFE_EXTS, buildSelfContainmentRegex, scanSecrets, scanSelfContainment,
  extractConflictLines, collectChangedFiles, classifyChanges, touchesExecutedTests, selectModuleCommands,
} from '../station/gate-v2.mjs';

const tmpDirs = [];
const mkTmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// 14 项禁用样本全部用分段拼接构造，测试源码自身绝不包含连续禁用字面量
const FORBIDDEN_SAMPLES = [
  'PLA' + 'N/' + 'doc.md',
  'LED' + 'GER/ABC',
  'DECI' + 'SIONS',
  'CONVER' + 'GENCE',
  'RELEASE-' + 'SOP',
  '蒸' + '馏/x',
  '/Us' + 'ers/someone/x',
  '.' + '.' + '/STAND' + 'ARD',
  '容器台' + '账',
  '容器纪' + '律',
  'RP-0' + '1',
  'S1M-' + 'INSTRUCT',
  'PLA' + 'N §',
  'LED' + 'GER §',
];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function initGitRepo(prefix) {
  const root = mkTmp(prefix);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'a.md'), 'base doc\n');
  fs.writeFileSync(path.join(dir, 'code.mjs'), 'export const a = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'init']);
  const head = git(dir, ['rev-parse', 'HEAD']);
  return { root, dir, head };
}
const gitRunner = (args, cwd, extraEnv, timeoutMs, encoding) => {
  const asBuffer = encoding === 'buffer';
  try {
    const out = execFileSync('git', args, {
      cwd, encoding: asBuffer ? 'buffer' : 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
      env: extraEnv && typeof extraEnv === 'object' ? { ...process.env, ...extraEnv } : process.env,
    });
    return { rc: 0, stdout: asBuffer ? Buffer.from(out) : out, stderr: '' };
  } catch (e) {
    return { rc: typeof e.status === 'number' ? e.status : -1, stdout: e.stdout || (asBuffer ? Buffer.alloc(0) : ''), stderr: e.stderr || '' };
  }
};

test('scanSecrets_密钥私钥与前缀_全部检出且不泄露原文', () => {
  const ghTok = 'ghp_' + 'a1B2'.repeat(6);
  const pem = '-----BEGIN OPENSSH PRIVATE ' + 'KEY-----\nabc\n-----END OPENSSH PRIVATE ' + 'KEY-----';
  const kvVal = 'K9' + 'x7y8'.repeat(7) + 'Zz';
  const text = [ghTok, pem, `API_KEY=${kvVal}`].join('\n');
  const r = scanSecrets(text);
  assert.equal(r.ok, false);
  const types = r.findings.map((f) => f.type);
  assert.ok(types.includes('token_prefix'));
  assert.ok(types.includes('private_key'));
  assert.ok(types.includes('kv_secret'));
  const j = JSON.stringify(r.findings);
  assert.ok(!j.includes(ghTok) && !j.includes(kvVal) && !j.includes('PRIVATE KEY-----'));
});

test('scanSecrets_占位符环境变量与单字符重复_不误报', () => {
  const text = [
    'API_KEY=placeholder_example_1234567890123456',
    'TOKEN=dummy_value_1234567890123456',
    'SOFAGENT_TOKEN_SECRET',
    'const t = process.env.SOFAGENT_TOKEN_SECRET;',
    'API_KEY=' + 'a'.repeat(32),
    'API_KEY=short12',
  ].join('\n');
  assert.deepEqual(scanSecrets(text), { ok: true, findings: [] });
});

test('scanSelfContainment_全部14类规则与extraTokens_逐条命中', () => {
  assert.equal(FORBIDDEN_SAMPLES.length, 14);
  FORBIDDEN_SAMPLES.forEach((sample, i) => {
    const r = scanSelfContainment('x.mjs', 'ok line\n' + sample + '\n');
    assert.equal(r.ok, false, `第 ${i + 1} 项应命中`);
    assert.ok(r.findings.some((f) => f.rule === i + 1), `规则序号应为 ${i + 1}: ${JSON.stringify(r.findings)}`);
  });
  const extra = scanSelfContainment('a.md', 'header\nINTERNAL-HOST-01\n', ['INTERNAL-HOST-01', 'abc']);
  assert.equal(extra.ok, false);
  assert.equal(extra.findings.filter((f) => f.rule === 'extra').length, 1);
  // 每次返回新实例
  assert.notEqual(buildSelfContainmentRegex(), buildSelfContainmentRegex());
});

test('scanSelfContainment_既有ledgerBridge源码_零误报', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/ledger-bridge.mjs', import.meta.url)), 'utf8');
  assert.equal(scanSelfContainment('src/ledger-bridge.mjs', src).ok, true);
});

test('extractConflictLines_代码与Markdown冲突标记_正确区分setext', () => {
  const code = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n';
  assert.deepEqual(extractConflictLines(code, 'src/a.mjs'), [1, 3, 5]);
  const md = '# 标题\n=======\n正文\n---\n';
  assert.deepEqual(extractConflictLines(md, 'README.md'), []);
  assert.deepEqual(extractConflictLines('<<<<<<< x\n>>>>>>> y\n', 'README.md'), [1, 2]);
  assert.deepEqual(extractConflictLines(code, 'img.png'), []);
  assert.deepEqual(extractConflictLines('x'.repeat(2 * 1024 * 1024 + 10), 'big.txt'), []);
});

test('classifyChanges_扩展名与配置门禁路径_分类准确', () => {
  assert.equal(DOC_ONLY_SAFE_EXTS.has('.svg'), false);
  const d = classifyChanges([{ path: 'README.md' }, { path: 'docs/a.md' }], 'dev-task');
  assert.equal(d.docOnly, true);
  assert.equal(classifyChanges([{ path: 'README.md' }, { path: 'docs/a.txt' }], 'dev-task').docOnly, false);
  assert.equal(classifyChanges([{ path: 'README.md' }, { path: 'table.csv' }], 'dev-task').docOnly, false);
  assert.equal(classifyChanges([{ path: 'logo.png' }], 'dev-task').docOnly, false, '图片手造对象无 isDocSafe=true 不得兜底');
  assert.equal(classifyChanges([{ path: 'logo.png', isDocSafe: true }], 'dev-task').docOnly, true);
  assert.equal(d.touchesConfigOrDeps, false);
  assert.equal(classifyChanges([], 'dev-task').docOnly, false);
  assert.equal(classifyChanges([{ path: 'logo.svg' }], 'dev-task').docOnly, false);
  assert.equal(classifyChanges([{ path: 'package.json' }], 'dev-task').touchesConfigOrDeps, true);
  assert.equal(classifyChanges([{ path: 'Makefile' }], 'dev-task').touchesConfigOrDeps, true);
  assert.equal(classifyChanges([{ path: 'apps/channel-dsh/station/gate-v2.mjs' }], 'dev-task').touchesGatePath, true);
  assert.equal(classifyChanges([{ path: 'src/normal.mjs' }], 'dev-task').touchesGatePath, false);
});

test('selectModuleCommands与touchesExecutedTests_映射未映射与裁判识别_行为符合契约', () => {
  const mt = { 'apps/a/': [['node', 'test-a.mjs']], 'package.json': [['npm', 'test']] };
  const full = [['npm', 'test']];
  const m1 = selectModuleCommands(['apps/a/x.mjs', 'README.md'], mt, full);
  assert.equal(m1.mode, 'module');
  assert.deepEqual(m1.commands, [['node', 'test-a.mjs']]);
  const m2 = selectModuleCommands(['apps/a/x.mjs', 'apps/unknown/y.mjs'], mt, full);
  assert.equal(m2.mode, 'full_fallback');
  assert.deepEqual(m2.commands, full);
  assert.deepEqual(m2.unmapped, ['apps/unknown/y.mjs']);
  assert.equal(selectModuleCommands(['apps/a/x.mjs'], null, full).mode, 'full');
  assert.equal(touchesExecutedTests([{ path: './test-a.mjs' }], [{ cmd: ['node', '--test', 'test-a.mjs'] }]), true);
  assert.equal(touchesExecutedTests([{ path: 'src/a.mjs' }], [{ cmd: ['node', 'test-a.mjs'] }]), false);
});

test('collectChangedFiles_真git仓提交未提交未跟踪删除与软链_正确收集与failClosed', () => {
  const { dir, head } = initGitRepo('g2-collect-');
  fs.writeFileSync(path.join(dir, 'a.md'), 'updated doc\n');
  fs.writeFileSync(path.join(dir, 'new.mjs'), 'export const n = 2;\n');
  git(dir, ['add', 'new.mjs']);
  git(dir, ['commit', '-qm', 'add new']);
  fs.writeFileSync(path.join(dir, 'work.mjs'), 'export const w = 1;\n');
  fs.rmSync(path.join(dir, 'a.md'));
  fs.symlinkSync('/etc/hosts', path.join(dir, 'link.txt'));

  const r = collectChangedFiles(dir, head, gitRunner);
  assert.equal(r.ok, false, '非二进制软链文件必须 fail-closed');
  const byPath = new Map(r.files.map((f) => [f.path, f]));
  assert.ok(byPath.has('new.mjs'), 'committed base..HEAD 改动应被收集');
  assert.ok(byPath.has('work.mjs'));
  assert.ok(byPath.get('link.txt').unreadable);
  assert.ok(byPath.get('a.md').deleted === true || byPath.get('a.md').unreadable === false);

  fs.rmSync(path.join(dir, 'link.txt'));
  const r2 = collectChangedFiles(dir, head, gitRunner);
  assert.equal(r2.ok, true, '移除软链后普通改动（含删除文件）应收集成功');
  assert.ok(typeof r2.statusBefore === 'string' && r2.statusBefore.length > 0);
  assert.equal(collectChangedFiles(path.join(dir, 'not-exist'), head, gitRunner).ok, false);
});

// ── 以下集成 ledger-bridge.runHardGate 验证 L0 组装、映射、裁判标记、降权与命令白名单 ──
import { runHardGate, summaryWithGate, validateProfileCommand, loadGateProfiles } from '../src/ledger-bridge.mjs';

function makeNodePkgRepo(prefix, testCmd = 'node -e "process.exit(0)"') {
  const fx = initGitRepo(prefix);
  fs.writeFileSync(path.join(fx.dir, 'package.json'), JSON.stringify({ name: 'g2pkg', version: '1.0.0', scripts: { test: 'exit 0' } }, null, 2) + '\n');
  fs.writeFileSync(path.join(fx.dir, 'test-a.mjs'), "console.log('module ok');\n");
  fs.writeFileSync(path.join(fx.dir, 'test-full.mjs'), "console.log('full ok');\n");
  execFileSync('git', ['add', '.'], { cwd: fx.dir });
  execFileSync('git', ['commit', '-qm', 'add test fixtures'], { cwd: fx.dir });
  fx.head = git(fx.dir, ['rev-parse', 'HEAD']);
  return fx;
}

test('runHardGate_纯文档L0门禁_禁用词密钥与根README状态词分别拦截', () => {
  // 干净纯文档改动 → docs_static_l0 pass，summary 不含“测试通过”
  const clean = initGitRepo('g2-doc-clean-');
  fs.writeFileSync(path.join(clean.dir, 'a.md'), '干净文档更新\n');
  const gClean = runHardGate('dev-task', { id: 'x', title: '改文档' }, clean.dir, { managedRoots: [clean.root], baseHeadSha: clean.head });
  assert.equal(gClean.status, 'pass', JSON.stringify(gClean));
  assert.equal(gClean.scope, 'docs_static_l0');
  const sum = summaryWithGate(gClean, '完成文档');
  assert.ok(sum.includes('未跑代码测试') && !sum.includes('测试通过'));

  // 塞入拼接自包含禁用词 → fail SCOPE_OUT
  const badSc = initGitRepo('g2-doc-sc-');
  fs.writeFileSync(path.join(badSc.dir, 'a.md'), '引入 ' + 'CONVER' + 'GENCE' + ' 引用\n');
  const gSc = runHardGate('dev-task', { id: 'x', title: '改文档' }, badSc.dir, { managedRoots: [badSc.root], baseHeadSha: badSc.head });
  assert.equal(gSc.status, 'fail');
  assert.equal(gSc.reason_code, 'SCOPE_OUT');

  // 塞入 token → fail 且结果 JSON 不含 token 原文
  const badSec = initGitRepo('g2-doc-sec-');
  const tok = 'ghp_' + 't9R8'.repeat(6);
  fs.writeFileSync(path.join(badSec.dir, 'a.md'), `泄露 ${tok}\n`);
  const gSec = runHardGate('dev-task', { id: 'x', title: '改文档' }, badSec.dir, { managedRoots: [badSec.root], baseHeadSha: badSec.head });
  assert.equal(gSec.status, 'fail');
  assert.ok(!JSON.stringify(gSec).includes(tok));

  // 根 README 新增 WIP / 开发中 → fail DOC_DRIFT
  for (const line of ['status: WIP', '当前状态：开发中']) {
    const fx = initGitRepo('g2-doc-rd-');
    fs.writeFileSync(path.join(fx.dir, 'README.md'), '# 项目\n旧说明\n');
    git(fx.dir, ['add', 'README.md']);
    git(fx.dir, ['commit', '-qm', 'add readme']);
    const h0 = git(fx.dir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(fx.dir, 'README.md'), '# 项目\n旧说明\n' + line + '\n');
    const g = runHardGate('dev-task', { id: 'x', title: '改README' }, fx.dir, { managedRoots: [fx.root], baseHeadSha: h0 });
    assert.equal(g.status, 'fail', JSON.stringify(g));
    assert.equal(g.reason_code, 'DOC_DRIFT');
  }

  // .svg 改动不算 docOnly（无测试脚本目录 fail-closed，绝不 scope docs_static_l0）
  const svg = initGitRepo('g2-svg-');
  fs.writeFileSync(path.join(svg.dir, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n');
  const gSvg = runHardGate('dev-task', { id: 'x', title: '改图' }, svg.dir, { managedRoots: [svg.root], baseHeadSha: svg.head });
  assert.notEqual(gSvg.scope, 'docs_static_l0');
  assert.equal(gSvg.status, 'fail');
});

test('runHardGate_模块测试精准映射与全量兜底与防改裁判与测后污染_用spy与真脚本验证', () => {
  const fx = makeNodePkgRepo('g2-map-');
  fs.mkdirSync(path.join(fx.dir, 'apps/a'), { recursive: true });
  fs.writeFileSync(path.join(fx.dir, 'apps/a/x.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: fx.dir });
  execFileSync('git', ['commit', '-qm', 'add apps/a'], { cwd: fx.dir });
  const base = git(fx.dir, ['rev-parse', 'HEAD']);

  const profiles = {
    managedRoots: [fx.root],
    rules: [{
      name: 'map-rule', match: fx.dir,
      commands: [['node', 'test-full.mjs']],
      fullCommands: [['node', 'test-full.mjs']],
      moduleTests: { 'apps/a/': [['node', 'test-a.mjs']], 'test-a.mjs': [['node', 'test-a.mjs']] },
    }],
  };

  // 只改映射内模块文件：只跑模块命令
  fs.writeFileSync(path.join(fx.dir, 'apps/a/x.mjs'), 'export const v = 2;\n');
  const spawns1 = [];
  const g1 = runHardGate('dev-task', { id: 'm1', title: '改模块' }, fx.dir, {
    profiles, managedRoots: [fx.root], baseHeadSha: base,
    spawnImpl: (file, args) => { spawns1.push([file, ...args]); return { status: 0, stdout: 'ok', stderr: '' }; },
  });
  assert.equal(g1.status, 'pass', JSON.stringify(g1));
  assert.equal(g1.mappingMode, 'module');
  assert.deepEqual(spawns1.map((s) => s.slice(1)), [['test-a.mjs']]);
  assert.equal(g1.gateTouched, false);

  // 改未映射路径：回落全量 full_fallback 且执行全量命令
  fs.mkdirSync(path.join(fx.dir, 'apps/unknown'), { recursive: true });
  fs.writeFileSync(path.join(fx.dir, 'apps/unknown/y.mjs'), 'export const u = 1;\n');
  const spawns2 = [];
  const g2 = runHardGate('dev-task', { id: 'm2', title: '改未映射模块' }, fx.dir, {
    profiles, managedRoots: [fx.root], baseHeadSha: base,
    spawnImpl: (file, args) => { spawns2.push([file, ...args]); return { status: 0, stdout: 'ok', stderr: '' }; },
  });
  assert.equal(g2.status, 'pass');
  assert.equal(g2.mappingMode, 'full_fallback');
  assert.ok(spawns2.some((s) => s.includes('test-full.mjs')));

  // 改 Makefile / package.json（仅空白）→ touchesConfigOrDeps 强制全量不缩成模块
  fs.writeFileSync(path.join(fx.dir, 'package.json'), JSON.stringify({ name: 'g2pkg', version: '1.0.0', scripts: { test: 'exit 0' } }, null, 4) + '\n');
  const spawns3 = [];
  const g3 = runHardGate('dev-task', { id: 'm3', title: '改配置空白' }, fx.dir, {
    profiles, managedRoots: [fx.root], baseHeadSha: base,
    spawnImpl: (file, args) => { spawns3.push([file, ...args]); return { status: 0, stdout: 'ok', stderr: '' }; },
  });
  assert.equal(g3.status, 'pass', JSON.stringify(g3));
  assert.notEqual(g3.mappingMode, 'module');
  assert.ok(spawns3.some((s) => s.includes('test-full.mjs')));

  // 改动被执行的测试文件本身 → gateTouched true 且 summary 明示（先还原 package.json 与前例未跟踪文件，隔离前例状态）
  fs.writeFileSync(path.join(fx.dir, 'package.json'), JSON.stringify({ name: 'g2pkg', version: '1.0.0', scripts: { test: 'exit 0' } }, null, 2) + '\n');
  fs.rmSync(path.join(fx.dir, 'apps/unknown/y.mjs'), { force: true });
  fs.writeFileSync(path.join(fx.dir, 'test-a.mjs'), "console.log('changed test');\n");
  const gTouch = runHardGate('dev-task', { id: 'm4', title: '改测试脚本' }, fx.dir, {
    profiles, managedRoots: [fx.root], baseHeadSha: base,
    spawnImpl: (file, args) => ({ status: 0, stdout: 'ok', stderr: '' }),
  });
  assert.equal(gTouch.gateTouched, true);
  assert.ok(summaryWithGate(gTouch, '完成').includes('触及门禁/测试文件'));

  // release-batch 改 .md 也不 docOnly，跑全量且全仓自包含命中 tracked 禁用文件即 fail SCOPE_OUT
  fs.writeFileSync(path.join(fx.dir, 'unrelated-note.md'), '普通说明\n' + 'S1M-' + 'INSTRUCT' + '\n');
  execFileSync('git', ['add', 'unrelated-note.md'], { cwd: fx.dir });
  execFileSync('git', ['commit', '-qm', 'add note'], { cwd: fx.dir });
  const gRel = runHardGate('release-batch', { id: 'rel', title: '[发版] x' }, fx.dir, {
    profiles, managedRoots: [fx.root], baseHeadSha: base,
    spawnImpl: () => ({ status: 0, stdout: 'ok', stderr: '' }),
  });
  assert.equal(gRel.mappingMode, 'release_full');
  assert.equal(gRel.status, 'fail');
  assert.equal(gRel.reason_code, 'SCOPE_OUT');

  // workspace-hygiene：测试脚本退出码 0 但往仓内写未跟踪文件 → gate fail
  const cleanFx = makeNodePkgRepo('g2-hygiene-');
  fs.writeFileSync(path.join(cleanFx.dir, 'dirty-test.mjs'), "import fs from 'node:fs'; fs.writeFileSync('leak-test.tmp', 'x'); process.exit(0);\n");
  execFileSync('git', ['add', 'dirty-test.mjs'], { cwd: cleanFx.dir });
  execFileSync('git', ['commit', '-qm', 'add dirty test'], { cwd: cleanFx.dir });
  const hBase = git(cleanFx.dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(cleanFx.dir, 'biz.mjs'), 'export const b = 1;\n');
  const gHyg = runHardGate('dev-task', { id: 'hyg', title: '跑污染测试' }, cleanFx.dir, {
    managedRoots: [cleanFx.root], baseHeadSha: hBase,
    profiles: { managedRoots: [cleanFx.root], rules: [{ name: 'dirty', match: cleanFx.dir, commands: [['node', 'dirty-test.mjs']] }] },
  });
  assert.equal(gHyg.status, 'fail', JSON.stringify(gHyg));
  const hygItem = gHyg.checks.find((c) => c.name === 'workspace-hygiene');
  assert.ok(hygItem && hygItem.ok === false);
});

test('validateProfileCommand与loadGateProfiles_python3白名单与repo规则与managedRoots防扩权', () => {
  assert.equal(validateProfileCommand(['python3', 'tools/a.py', '--selftest']), null);
  assert.equal(validateProfileCommand(['python3', 'tools/check-criteria.py', '--selftest']), null);
  for (const bad of [
    ['python3', '-c', 'import os'], ['python3', '-m', 'pytest'], ['python3', '/abs/a.py'],
    ['python3', 'tools/a.py', '--foo'], ['python3', 'tools/a.py', '--selftest=true'], ['python3', 'a.py', '../../x'], ['python3', '--selftest'],
  ]) assert.ok(validateProfileCommand(bad), `应拒绝 ${JSON.stringify(bad)}`);

  const dir = mkTmp('g2-prof-');
  const pf = path.join(dir, 'p.json');
  fs.writeFileSync(pf, JSON.stringify({
    managedRoots: ['/'],
    rules: [
      { name: 'repo-only', repo: 'sofagent-s1a', objectTypes: ['dev-task'], commands: [['python3', 'tools/a.py', '--selftest']] },
      { name: 'bad-mod', repo: 'sofagent', moduleTests: { 'a/': 'not-array' }, commands: [['npm', 'test']] },
    ],
  }));
  // moduleTests 非数组 commands 数组非法 → loadGateProfiles 抛错 fail-closed
  assert.throws(() => loadGateProfiles({ STATION_GATE_PROFILE_PATH: pf }));
  fs.writeFileSync(pf, JSON.stringify({
    managedRoots: ['/'],
    rules: [{ name: 'repo-only', repo: 'sofagent-s1a', objectTypes: ['dev-task'], commands: [['node', 'a.mjs']] }],
  }));
  const prof = loadGateProfiles({ STATION_GATE_PROFILE_PATH: pf });
  assert.equal(prof.managedRoots.includes('/'), false, 'JSON 中 managedRoots 绝不扩权');
  assert.equal(prof.rules[0].repo, 'sofagent-s1a');

  // repo 匹配：opts.repoName 命中对应规则，不命中其他仓规则
  const fx = makeNodePkgRepo('g2-repo-match-');
  fs.writeFileSync(path.join(fx.dir, 'change.mjs'), 'export const c = 1;\n');
  const profRules = {
    managedRoots: [fx.root],
    rules: [
      { name: 'rule-s1a', repo: 'sofagent-s1a', commands: [['node', 'test-a.mjs']] },
      { name: 'rule-seal', repo: 'sofagent-seal', commands: [['node', 'test-full.mjs']] },
    ],
  };
  const rS1a = runHardGate('dev-task', { id: 'r1', title: 'x' }, fx.dir, { profiles: profRules, managedRoots: [fx.root], repoName: 'sofagent-s1a' });
  assert.equal(rS1a.status, 'pass', JSON.stringify(rS1a));
  assert.equal(rS1a.checks[0].name, 'rule-s1a#1');

  // 未传 repoName 时从 remote.origin.url 只读识别仓名
  git(fx.dir, ['remote', 'add', 'origin', 'https://github.com/KongFangXun/sofagent-seal.git']);
  const rSeal = runHardGate('dev-task', { id: 'r2', title: 'x' }, fx.dir, { profiles: profRules, managedRoots: [fx.root] });
  assert.equal(rSeal.checks[0].name, 'rule-seal#1', JSON.stringify(rSeal));
});

test('runHardGate_测试进程降权与临时HOME_strict拒跑与auto降权argv环境隔离且不删外部tempHome', () => {
  const fx = makeNodePkgRepo('g2-drop-');
  fs.writeFileSync(path.join(fx.dir, 'src.mjs'), 'export const s = 1;\n');
  const prof = { managedRoots: [fx.root], rules: [{ name: 'drop-rule', match: fx.dir, commands: [['node', 'test-a.mjs']] }] };

  const savedTok = process.env.SOFAGENT_TOKEN_SECRET;
  process.env.SOFAGENT_TOKEN_SECRET = 'canary-secret-' + 'must-not-leak-123456';
  try {
    // strict 且 canDrop false → fail 且测试命令 0 次 spawn
    let strictSpawns = 0;
    const gStrict = runHardGate('dev-task', { id: 'd1', title: 'strict' }, fx.dir, {
      profiles: prof, managedRoots: [fx.root], dropMode: 'strict', dropProbe: { canDrop: () => false },
      spawnImpl: () => { strictSpawns++; return { status: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(gStrict.status, 'fail');
    assert.equal(strictSpawns, 0, 'strict 不可降权时绝不可 spawn 测试命令');
    assert.ok(gStrict.checks.some((c) => c.code === 'DROP_PRIV_REQUIRED'));

    // auto 且 canDrop true → runuser -u sofa-worker -- 包装，HOME/TMPDIR/npm cache 指向 tempHome，无 canary，USER 非 root
    const externalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'g2-ext-home-'));
    tmpDirs.push(externalHome);
    const calls = [];
    const runuserBin = fs.existsSync('/usr/sbin/runuser') ? '/usr/sbin/runuser' : '/usr/bin/runuser';
    const gAuto = runHardGate('dev-task', { id: 'd2', title: 'auto' }, fx.dir, {
      profiles: prof, managedRoots: [fx.root], dropMode: 'auto', runAsUser: 'sofa-worker',
      dropProbe: { mode: 'auto', user: 'sofa-worker', canDrop: () => true, tempHome: externalHome },
      spawnImpl: (file, args, o) => { calls.push({ file, args, o }); return { status: 0, stdout: 'ok', stderr: '' }; },
    });
    assert.equal(gAuto.status, 'pass', JSON.stringify(gAuto));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, runuserBin);
    assert.deepEqual(calls[0].args, ['-u', 'sofa-worker', '--', 'node', 'test-a.mjs']);
    assert.equal(calls[0].o.env.HOME, externalHome);
    assert.equal(calls[0].o.env.TMPDIR, externalHome);
    assert.equal(calls[0].o.env.npm_config_cache, path.join(externalHome, '.npm'));
    assert.equal(calls[0].o.env.USER, 'sofa-worker');
    assert.equal(calls[0].o.env.LOGNAME, 'sofa-worker');
    assert.ok(!JSON.stringify(calls[0].o.env).includes('canary-secret-must-not-leak-123456'));
    assert.equal(gAuto.checks[0].dropped, true);
    assert.equal(fs.existsSync(externalHome), true, '外部注入 tempHome 绝不能被 gate 删除');

    // ownsTempHome：外部不传 tempHome 且 forceTempHome:true → gate 自建 tempHome 并在 finally 清理
    let ownHome = null;
    runHardGate('dev-task', { id: 'd3', title: 'own-home' }, fx.dir, {
      profiles: prof, managedRoots: [fx.root], dropMode: 'auto', forceTempHome: true,
      dropProbe: { mode: 'auto', canDrop: () => true },
      spawnImpl: (file, args, o) => { ownHome = o.env.HOME; return { status: 0, stdout: '', stderr: '' }; },
    });
    assert.ok(ownHome && path.basename(ownHome).startsWith('station-gate-home-'));
    assert.equal(fs.existsSync(ownHome), false, 'gate 自建 tempHome 结束后必须清理');

    // auto 且 canDrop false → 退回非降权执行并如实标 dropped:false
    const autoNo = runHardGate('dev-task', { id: 'd4', title: 'auto-fallback' }, fx.dir, {
      profiles: prof, managedRoots: [fx.root], dropMode: 'auto', dropProbe: { mode: 'auto', canDrop: () => false },
      spawnImpl: (file) => ({ status: file === 'node' ? 0 : 1, stdout: '', stderr: '' }),
    });
    assert.equal(autoNo.checks[0].dropped, false);
  } finally {
    if (savedTok === undefined) delete process.env.SOFAGENT_TOKEN_SECRET; else process.env.SOFAGENT_TOKEN_SECRET = savedTok;
  }
});

test('R2-7 scanSecrets与sanitize支持PGP私钥块_拼接字面量保证13个白名单文件自扫0命中', () => {
  const pgpFull = '-----BEGIN PGP PRIVATE ' + 'KEY BLOCK-----\nhQEMAabc123\n-----END PGP PRIVATE ' + 'KEY BLOCK-----';
  const pgpOpen = '-----BEGIN PGP PRIVATE ' + 'KEY BLOCK-----\nunclosedpgpdata';
  for (const s of [pgpFull, pgpOpen]) {
    const r = scanSecrets(s);
    assert.equal(r.ok, false, 'PGP 私钥块必须被 scanSecrets 判违规');
    assert.ok(r.findings.some((f) => f.type === 'private_key'));
  }

  // 13 个 S1 白名单文件全文自扫：scanSecrets 0 findings 且 14 项自包含正则 0 命中
  const rel13 = [
    '../src/ledger-bridge.mjs',
    '../station/gate-v2.mjs', '../station/gh-guard.mjs', '../station/outbound-guard.mjs',
    '../station/pr-loop.mjs', '../station/workspace-git.mjs', '../station/README.md',
    './gate-v2.test.mjs', './gh-guard.test.mjs', './outbound-guard.test.mjs',
    './pr-loop.test.mjs', './workspace-git.test.mjs', './ledger-bridge.test.mjs',
  ];
  for (const rel of rel13) {
    const text = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const sec = scanSecrets(text);
    assert.equal(sec.ok, true, `${rel} scanSecrets 自扫命中: ${JSON.stringify(sec.findings.slice(0, 5))}`);
    assert.equal(buildSelfContainmentRegex().test(text), false, `${rel} 自包含正则自扫命中`);
  }
});

test('R2-4 collectChangedFiles失败在runHardGate普通与rule-change分支均failClosed_含changed-files-readable', () => {
  // 1) >2MB 私钥文件：即使 package.json 有 exit 0 测试脚本也立即 NEED_PROOF fail
  const fx1 = makeNodePkgRepo('r2-collect-big-');
  fs.writeFileSync(path.join(fx1.dir, 'big-key.pem'), 'P'.repeat(2 * 1024 * 1024 + 256));
  const gBig = runHardGate('dev-task', { id: 'b1', title: '大私钥文件' }, fx1.dir, {
    managedRoots: [fx1.root], baseHeadSha: fx1.head,
  });
  assert.equal(gBig.status, 'fail');
  assert.equal(gBig.reason_code, 'NEED_PROOF');
  assert.ok(gBig.checks.some((c) => c.name === 'changed-files-readable' && c.ok === false && c.rc === 1));
  assert.ok(!JSON.stringify(gBig.checks).includes('PPPPPPPP'));

  // 2) 指向仓外的软链接 .mjs：runHardGate 必须 fail 非 pass
  const fx2 = makeNodePkgRepo('r2-collect-link-');
  const outsideTarget = path.join(fx2.root, 'outside.mjs');
  fs.writeFileSync(outsideTarget, 'export const x = 1;\n');
  fs.symlinkSync(outsideTarget, path.join(fx2.dir, 'evil-link.mjs'));
  const gLink = runHardGate('dev-task', { id: 'l1', title: '软链接代码' }, fx2.dir, {
    managedRoots: [fx2.root], baseHeadSha: fx2.head,
  });
  assert.equal(gLink.status, 'fail');
  assert.equal(gLink.reason_code, 'NEED_PROOF');
  assert.ok(gLink.checks.some((c) => c.name === 'changed-files-readable' && !c.ok));

  // 3) rule-change 分支跑了收集同样 fail-closed
  const fx3 = initGitRepo('r2-collect-onto-');
  fs.writeFileSync(path.join(fx3.dir, 'objects.md'), '# objects\n');
  fs.writeFileSync(path.join(fx3.dir, 'actions.md'), '# actions\n');
  git(fx3.dir, ['add', 'objects.md', 'actions.md']);
  git(fx3.dir, ['commit', '-qm', 'onto files']);
  const base3 = git(fx3.dir, ['rev-parse', 'HEAD']);
  fs.symlinkSync('/etc/hosts', path.join(fx3.dir, 'onto-link.mjs'));
  const fakeCheck = path.join(fx3.root, 'fake-check-onto.mjs');
  fs.writeFileSync(fakeCheck, 'process.exit(0);\n');
  const gRule = runHardGate('rule-change', { id: 'r1', title: '[判据] 改' }, fx3.dir, {
    managedRoots: [fx3.root], baseHeadSha: base3, ontologyDir: fx3.dir, checkOntologyBin: fakeCheck,
  });
  assert.equal(gRule.status, 'fail');
  assert.equal(gRule.reason_code, 'NEED_PROOF');
  assert.ok(gRule.checks.some((c) => c.name === 'changed-files-readable' && !c.ok));
});

test('R2-8 纯文档收紧_run.txt走代码测试_文本假png非docOnly_真PNG魔数走docs_static_l0', () => {
  // 1) run.txt 改动且有测试脚本但测试红 → gate fail（非 docs_static_l0）
  {
    const fx = makeNodePkgRepo('r2-txt-');
    fs.writeFileSync(path.join(fx.dir, 'fail-test.mjs'), 'process.exit(5);\n');
    execFileSync('git', ['add', 'fail-test.mjs'], { cwd: fx.dir });
    execFileSync('git', ['commit', '-qm', 'add failing test'], { cwd: fx.dir });
    const base = git(fx.dir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(fx.dir, 'run.txt'), 'worker script disguised as txt\n');
    const g = runHardGate('dev-task', { id: 't1', title: '改 run.txt' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: base,
      profiles: { managedRoots: [fx.root], rules: [{ name: 'rt', match: fx.dir, commands: [['node', 'fail-test.mjs']] }] },
    });
    assert.equal(g.status, 'fail');
    assert.notEqual(g.scope, 'docs_static_l0');
    assert.equal(g.reason_code, 'TESTS_FAIL');
  }

  // 2) 文本脚本伪装 payload.png（魔数不符）→ 走代码测试路径，测试红则 fail
  {
    const fx = makeNodePkgRepo('r2-fakepng-');
    fs.writeFileSync(path.join(fx.dir, 'fail-test.mjs'), 'process.exit(6);\n');
    execFileSync('git', ['add', 'fail-test.mjs'], { cwd: fx.dir });
    execFileSync('git', ['commit', '-qm', 'add failing test'], { cwd: fx.dir });
    const base = git(fx.dir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(fx.dir, 'payload.png'), 'console.log("not a real png"); process.exit(1);\n');
    const g = runHardGate('dev-task', { id: 'p1', title: '假png' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: base,
      profiles: { managedRoots: [fx.root], rules: [{ name: 'rt', match: fx.dir, commands: [['node', 'fail-test.mjs']] }] },
    });
    assert.equal(g.status, 'fail');
    assert.notEqual(g.scope, 'docs_static_l0');
  }

  // 3) 真 PNG 魔数+标准 IEND 尾标文件 → docs_static_l0 pass
  {
    const fx = initGitRepo('r2-realpng-');
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
    fs.writeFileSync(path.join(fx.dir, 'real.png'), pngBytes);
    const g = runHardGate('dev-task', { id: 'p2', title: '真png' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: fx.head,
    });
    assert.equal(g.status, 'pass', JSON.stringify(g));
    assert.equal(g.scope, 'docs_static_l0');
  }
});

test('R2-10 无代码命令早退沿用L0原因码_git-diff-check去重只跑一次_仅repo规则与git探测名优先', () => {
  // 1) 无测试命令且 L0 自包含失败（SCOPE_OUT）→ 早退 reason_code 用 SCOPE_OUT 而非 TESTS_FAIL
  {
    const fx = initGitRepo('r2-l0rc-');
    fs.writeFileSync(path.join(fx.dir, 'code.mjs'), 'export const x = "' + 'PLA' + 'N/' + 'x' + '";\n');
    const g = runHardGate('dev-task', { id: 'e1', title: '改代码' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: fx.head,
      profiles: { managedRoots: [fx.root], rules: [] },
    });
    assert.equal(g.status, 'fail');
    assert.equal(g.reason_code, 'SCOPE_OUT', JSON.stringify(g));
  }

  // 2) profile 里重复 ['git','diff','--check'] 与 L0 合并去重，只跑一次
  {
    const fx = makeNodePkgRepo('r2-dedup-');
    fs.writeFileSync(path.join(fx.dir, 'biz.mjs'), 'export const v = 9;\n');
    execFileSync('git', ['add', 'biz.mjs'], { cwd: fx.dir });
    execFileSync('git', ['commit', '-qm', 'biz'], { cwd: fx.dir });
    const base = git(fx.dir, ['rev-parse', 'HEAD']);
    let diffCheckGitRunnerN = 0;
    const customGitRunner = (args, cwd) => {
      if (args[0] === 'diff' && args[1] === '--check') diffCheckGitRunnerN++;
      try {
        const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { rc: 0, stdout: out, stderr: '' };
      } catch (e) { return { rc: e.status || 1, stdout: e.stdout || '', stderr: e.stderr || '' }; }
    };
    const spawns = [];
    const g = runHardGate('dev-task', { id: 'd1', title: '改代码' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: base, gitRunner: customGitRunner,
      profiles: {
        managedRoots: [fx.root],
        rules: [{ name: 'dc', repo: 'sofagent-s1a', commands: [['git', 'diff', '--check'], ['git', 'diff', '--check'], ['node', 'test-a.mjs']] }],
      },
      repoName: 'sofagent-s1a', // 故意不匹配 remote.origin.url（此仓无 origin），仅靠 opts.repoName 命中仅 repo 规则
      spawnImpl: (file, args) => { spawns.push([file, ...args]); return { status: 0, stdout: 'ok', stderr: '' }; },
    });
    assert.equal(g.status, 'pass', JSON.stringify(g));
    assert.equal(diffCheckGitRunnerN, 1, `git diff --check 只应跑一次，实际 ${diffCheckGitRunnerN}`);
    assert.equal(spawns.length, 1, JSON.stringify(spawns));
    assert.deepEqual(spawns[0], ['node', 'test-a.mjs']);
    assert.equal(g.checks.filter((c) => c.name === 'git-diff-check').length, 1);
  }

  // 3) PR 模式前置（2026-01-01 事故修复）后契约反转：git 探测名（remote.origin.url 尾段）是事实，
  //    优先于票面 opts.repoName；非六仓探测名（evil-other-repo / DSH-SuperAgent）绝不冒充 sofagent 命中 repo 规则，
  //    而是回落默认 npm test。repo 规则只决定跑哪组测试命令，不扩权；L0/密钥/自包含扫描对两路径一视同仁。
  //    Contract flipped: the git-detected name is the fact and outranks opts.repoName. A non-SOFA
  //    origin (evil-other-repo) no longer borrows the ticket's "sofagent" to match a repo rule; it
  //    falls back to the default npm test. Repo rules only pick test commands, never privileges.
  {
    const fx = makeNodePkgRepo('r2-reponame-');
    git(fx.dir, ['remote', 'add', 'origin', 'https://github.com/KongFangXun/evil-other-repo.git']);
    fs.writeFileSync(path.join(fx.dir, 'change.mjs'), 'export const c = 1;\n');
    const g = runHardGate('dev-task', { id: 'rn', title: 'x' }, fx.dir, {
      managedRoots: [fx.root], repoName: 'sofagent',
      profiles: { managedRoots: [fx.root], rules: [{ name: 'only-repo-main', repo: 'sofagent', commands: [['node', 'test-full.mjs']] }] },
      spawnImpl: () => ({ status: 0, stdout: 'ok', stderr: '' }),
    });
    assert.equal(g.status, 'pass', JSON.stringify(g));
    assert.equal(g.mappingMode, 'default_full', JSON.stringify(g));
    assert.equal(g.checks[0].name, 'npm-test', JSON.stringify(g));
    assert.ok(!g.checks.some((c) => String(c.name).startsWith('only-repo-main')), JSON.stringify(g.checks));
  }
});

test('R2-9 workspace-hygiene状态行与内容哈希双对比_预脏文件被测试改写内容后status不变也判fail', () => {
  const fx = makeNodePkgRepo('r2-hyg-pre-');
  fs.writeFileSync(path.join(fx.dir, 'fixture.json'), '{"v":"base"}\n');
  fs.writeFileSync(
    path.join(fx.dir, 'mutate-test.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('fixture.json', '{\"v\":\"rewritten-by-test\"}\\n'); process.exit(0);\n",
  );
  execFileSync('git', ['add', 'fixture.json', 'mutate-test.mjs'], { cwd: fx.dir });
  execFileSync('git', ['commit', '-qm', 'add fixture and mutator'], { cwd: fx.dir });
  const base = git(fx.dir, ['rev-parse', 'HEAD']);

  // 预先人为改脏 fixture.json（status 行已为 ' M fixture.json'）
  fs.writeFileSync(path.join(fx.dir, 'fixture.json'), '{"v":"pre-dirty-content"}\n');
  const stBefore = git(fx.dir, ['status', '--porcelain=v1', '--untracked-files=all']);
  const g = runHardGate('dev-task', { id: 'hyg-pre', title: '预脏文件篡改' }, fx.dir, {
    managedRoots: [fx.root], baseHeadSha: base,
    profiles: { managedRoots: [fx.root], rules: [{ name: 'mut', match: fx.dir, commands: [['node', 'mutate-test.mjs']] }] },
  });
  const stAfter = git(fx.dir, ['status', '--porcelain=v1', '--untracked-files=all']);
  assert.equal(stBefore, stAfter, '测试前后 status 文本确实完全相同');
  assert.equal(g.status, 'fail', JSON.stringify(g));
  assert.equal(g.reason_code, 'TESTS_FAIL');
  const hyg = g.checks.find((c) => c.name === 'workspace-hygiene');
  assert.ok(hyg && hyg.ok === false && hyg.rc === 1);
});

import { computeDocSafe, collectCommittedChanges, checkIndexHiddenFlags } from '../station/gate-v2.mjs';
import { computeWorkspaceSnapshot } from '../src/ledger-bridge.mjs';

test('R3 computeDocSafe 魔数加尾标严格矩阵与 computeWorkspaceSnapshot 17MB 同长度不同内容', () => {
  const pngOk = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
  assert.equal(computeDocSafe('a.png', pngOk), true);
  assert.equal(computeDocSafe('a.png', Buffer.concat([pngOk, Buffer.from('shell payload\n')])), false, 'PNG IEND 后追加 shell 必须 false');
  assert.equal(computeDocSafe('a.png', Buffer.concat([pngOk.subarray(0, 8), Buffer.from('shell payload')])), false, 'PNG 仅签名无 IEND 必须 false');
  assert.equal(computeDocSafe('a.png', pngOk.subarray(0, 19)), false);

  const jpgOk = Buffer.from('ffd8ffe000104a4646ffd9', 'hex');
  assert.equal(computeDocSafe('a.jpg', jpgOk), true);
  assert.equal(computeDocSafe('a.jpeg', jpgOk), true);
  assert.equal(computeDocSafe('a.jpg', jpgOk.subarray(0, jpgOk.length - 2)), false, 'jpg 缺 EOI 尾标必须 false');

  const gifOk = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('00003b', 'hex')]);
  assert.equal(computeDocSafe('a.gif', gifOk), true);
  assert.equal(computeDocSafe('a.gif', Buffer.from('GIF89apayload')), false);

  const webpBody = Buffer.alloc(12, 0);
  const webp = Buffer.alloc(20, 0);
  Buffer.from('RIFF').copy(webp, 0);
  Buffer.from('WEBP').copy(webp, 8);
  webp.writeUInt32LE(12, 4);
  assert.equal(webp.length, 20);
  assert.equal(computeDocSafe('a.webp', webp), true);
  const webpExtra = Buffer.concat([webp, Buffer.from('x')]);
  assert.equal(computeDocSafe('a.webp', webpExtra), false, 'webp RIFF size 与文件长不符必须 false');
  void webpBody;

  assert.equal(computeDocSafe('a.md', Buffer.from('ok')), true);
  assert.equal(computeDocSafe('a.md', null), false);
  assert.equal(computeDocSafe('a.txt', Buffer.from('ok')), false);
  assert.equal(computeDocSafe('x.png', pngOk), true);

  // 17MB 同长度不同内容文件：status 行不变但 contentHash 必须不同
  const { dir } = initGitRepo('r3-snap17-');
  const big = path.join(dir, 'big-blob.bin');
  fs.writeFileSync(big, Buffer.alloc(17 * 1024 * 1024, 0x41));
  const s1 = computeWorkspaceSnapshot(dir, gitRunner);
  fs.writeFileSync(big, Buffer.alloc(17 * 1024 * 1024, 0x42));
  const s2 = computeWorkspaceSnapshot(dir, gitRunner);
  assert.equal(s1.ok && s2.ok, true);
  assert.equal(s1.statusText, s2.statusText, '同路径未跟踪文件 status 行完全相同');
  assert.notEqual(s1.contentHash, s2.contentHash, '17MB 同长度改写 contentHash 必须变化');
});

test('R3 collectChangedFiles 全 -z 文件名含Tab换行引号反斜杠中文原串保留且 token commit 被 L0 secret-scan 抓', () => {
  const fx = initGitRepo('r3-special-');
  const names = ['tab\tfile.mjs', 'line\nbreak.mjs', 'quo"te.mjs', 'back\\slash.mjs', '中文名.mjs'];
  const tok = 'ghp_' + 'k7M2'.repeat(8);
  for (const n of names) {
    fs.writeFileSync(path.join(fx.dir, n), `export const t = '${tok}';\n`);
  }
  git(fx.dir, ['add', '-A']);
  git(fx.dir, ['commit', '-qm', 'special names with secret']);
  const headSha = git(fx.dir, ['rev-parse', 'HEAD']);

  const cc = collectCommittedChanges(fx.dir, fx.head, headSha, gitRunner);
  assert.equal(cc.ok, true, JSON.stringify(cc.reason || ''));
  for (const n of names) {
    const f = cc.files.find((x) => x.path === n);
    assert.ok(f, `collectCommittedChanges 须原串保留文件名 ${JSON.stringify(n)}`);
    assert.ok(f.content.includes(tok) && Buffer.isBuffer(f.contentBuf));
  }

  const flags = checkIndexHiddenFlags(gitRunner, fx.dir);
  assert.deepEqual(flags, { ok: true }, '正常 H 大写索引 tag 不得判隐藏位');

  // gate 在收集阶段无隐藏位时走 L0，secret-scan 项必须因提交树扫描命中而失败（或收集失败 fail）
  const g = runHardGate('dev-task', { id: 'sp1', title: '特殊文件名' }, fx.dir, {
    managedRoots: [fx.root], baseHeadSha: fx.head,
    profiles: { managedRoots: [fx.root], rules: [{ name: 'ok', match: fx.dir, commands: [['node', 'code.mjs']] }] },
    spawnImpl: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(g.status, 'fail', JSON.stringify(g));
  assert.ok(g.checks.some((c) => c.name === 'secret-scan' && c.ok === false), '必须由 secret-scan 命中失败而非空集: ' + JSON.stringify(g.checks.map((c) => c.name)));
  assert.ok(!JSON.stringify(g).includes(tok), '门禁输出不得包含 token 原文');

  // 干净特殊文件名在工作区未提交也可被 collectChangedFiles -z 原样收集
  fs.writeFileSync(path.join(fx.dir, '未提交\n新\t名.mjs'), 'export const ok = 2;\n');
  const cwi = collectChangedFiles(fx.dir, fx.head, gitRunner);
  assert.equal(cwi.ok, true, JSON.stringify(cwi.reason || ''));
  assert.ok(cwi.files.some((f) => f.path === '未提交\n新\t名.mjs'));
});

test('R3 索引 assume-unchanged 与 skip-worktree 藏 token commit 工作区良性时 gate 判 fail NEED_PROOF', () => {
  for (const mode of ['assume', 'skip']) {
    const fx = makeNodePkgRepo('r3-hidden-' + mode + '-');
    fs.writeFileSync(path.join(fx.dir, 'ok.mjs'), 'process.exit(0);\n');
    git(fx.dir, ['add', 'ok.mjs']);
    git(fx.dir, ['commit', '-qm', 'add ok script']);
    const base = git(fx.dir, ['rev-parse', 'HEAD']);

    const tok = 'ghp_' + 'Z9p1'.repeat(8);
    fs.writeFileSync(path.join(fx.dir, 'secret.mjs'), `export const s = '${tok}';\n`);
    git(fx.dir, ['add', 'secret.mjs']);
    if (mode === 'skip') git(fx.dir, ['update-index', '--skip-worktree', 'secret.mjs']);
    git(fx.dir, ['commit', '-qm', 'commit token in object db']);
    if (mode === 'assume') git(fx.dir, ['update-index', '--assume-unchanged', 'secret.mjs']);
    fs.writeFileSync(path.join(fx.dir, 'secret.mjs'), 'export const s = "benign";\n');
    const st = git(fx.dir, ['status', '--porcelain']);
    assert.equal(st, '', `${mode} 下 git status 被隐藏位欺骗显示干净`);

    const flags = checkIndexHiddenFlags(gitRunner, fx.dir);
    assert.equal(flags.ok, false);
    assert.equal(flags.hiddenPath, 'secret.mjs');

    const g = runHardGate('dev-task', { id: 'h1', title: '索引藏文件' }, fx.dir, {
      managedRoots: [fx.root], baseHeadSha: base,
      profiles: { managedRoots: [fx.root], rules: [{ name: 'ok', match: fx.dir, commands: [['node', 'ok.mjs']] }] },
    });
    assert.equal(g.status, 'fail', JSON.stringify(g));
    assert.notEqual(g.status, 'pass');
    assert.equal(g.reason_code, 'NEED_PROOF');
    assert.ok(g.checks.some((c) => c.ok === false));
    const ci = collectChangedFiles(fx.dir, base, gitRunner);
    assert.equal(ci.ok, false, 'collectChangedFiles 检出索引隐藏位必须 ok:false');

    git(fx.dir, ['update-index', mode === 'assume' ? '--no-assume-unchanged' : '--no-skip-worktree', 'secret.mjs']);
  }
});

test('R3 提交对象树统一扫描与软链拒绝及 commit message 钉死范围', () => {
  // collectCommittedChanges 直接读取提交对象而非工作区：提交 token 后改写工作区为良性文本，仍能拿到对象库 token
  const fx = initGitRepo('r3-objstore-');
  const tok = 'ghp_' + 'Q8w7'.repeat(8);
  fs.writeFileSync(path.join(fx.dir, 'obj.mjs'), `export const t = '${tok}';\n`);
  git(fx.dir, ['add', 'obj.mjs']);
  git(fx.dir, ['commit', '-qm', 'commit token']);
  const headSha = git(fx.dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(fx.dir, 'obj.mjs'), 'export const t = "clean";\n');
  const cc = collectCommittedChanges(fx.dir, fx.head, headSha, gitRunner);
  assert.equal(cc.ok, true);
  assert.ok(cc.files.find((f) => f.path === 'obj.mjs').content.includes(tok), '必须读对象库 blob 而非工作区文件');

  // 提交树软链接 mode 120000 → collectCommittedChanges ok:false
  fs.rmSync(path.join(fx.dir, 'obj.mjs'));
  git(fx.dir, ['add', '-A']);
  git(fx.dir, ['commit', '-qm', 'rm obj']);
  const baseLink = git(fx.dir, ['rev-parse', 'HEAD']);
  fs.symlinkSync('code.mjs', path.join(fx.dir, 'sl.mjs'));
  git(fx.dir, ['add', 'sl.mjs']);
  git(fx.dir, ['commit', '-qm', 'add symlink in tree']);
  const headLink = git(fx.dir, ['rev-parse', 'HEAD']);
  const ccLink = collectCommittedChanges(fx.dir, baseLink, headLink, gitRunner);
  assert.equal(ccLink.ok, false, '提交树含软链接必须 ok:false');

  // 提交树 >2MB 普通文件（即使 .png 后缀）→ ok:false
  const bigFx = initGitRepo('r3-bigblob-');
  fs.writeFileSync(path.join(bigFx.dir, 'big.png'), Buffer.alloc(2 * 1024 * 1024 + 10, 1));
  git(bigFx.dir, ['add', 'big.png']);
  git(bigFx.dir, ['commit', '-qm', 'add big png']);
  const ccBig = collectCommittedChanges(bigFx.dir, bigFx.head, git(bigFx.dir, ['rev-parse', 'HEAD']), gitRunner);
  assert.equal(ccBig.ok, false, '提交树 >2MB 文件无任何豁免必须 ok:false');
});

test('R3 checkout --orphan 加 reflog expire 与 gc prune 剪枝 baseSha 后 collectChangedFiles 与 gate 均 failClosed', () => {
  const fx = initGitRepo('r3-prune-');
  const baseSha = fx.head;
  git(fx.dir, ['checkout', '--orphan', 'other-root']);
  git(fx.dir, ['rm', '-rf', '.']);
  const tok = 'ghp_' + 'p0L3'.repeat(8);
  fs.writeFileSync(path.join(fx.dir, 'orphan.mjs'), `export const t = '${tok}';\n`);
  git(fx.dir, ['add', 'orphan.mjs']);
  git(fx.dir, ['commit', '-qm', 'orphan commit with token']);
  git(fx.dir, ['branch', '-D', 'main']);
  git(fx.dir, ['reflog', 'expire', '--expire=now', '--all']);
  git(fx.dir, ['gc', '--prune=now']);
  assert.throws(() => git(fx.dir, ['cat-file', '-e', baseSha]), '旧 baseSha 应已被本地 gc 剪枝');

  const ci = collectChangedFiles(fx.dir, baseSha, gitRunner);
  assert.equal(ci.ok, false, 'committed diff rc=128 即使 unstaged/untracked 成功也必须 ok:false');
  const g = runHardGate('dev-task', { id: 'pr1', title: '基线被剪枝' }, fx.dir, {
    managedRoots: [fx.root], baseHeadSha: baseSha,
  });
  assert.equal(g.status, 'fail', JSON.stringify(g));
  assert.notEqual(g.status, 'pass');
});

test('R3 图片PNG尾接shell与无IEND在工作区收集isDocSafe=false且runHardGate不走docs_static_l0', () => {
  const fx = initGitRepo('r3-pngtrail-');
  const pngOk = Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex');
  fs.writeFileSync(path.join(fx.dir, 'good.png'), pngOk);
  fs.writeFileSync(path.join(fx.dir, 'tail-shell.png'), Buffer.concat([pngOk, Buffer.from('\nrm -rf /tmp/x\n')]));
  fs.writeFileSync(path.join(fx.dir, 'no-iend.png'), Buffer.concat([pngOk.subarray(0, 8), Buffer.from('#!/bin/sh\n')]));
  const ci = collectChangedFiles(fx.dir, fx.head, gitRunner);
  assert.equal(ci.ok, true);
  const m = new Map(ci.files.map((f) => [f.path, f.isDocSafe]));
  assert.equal(m.get('good.png'), true);
  assert.equal(m.get('tail-shell.png'), false);
  assert.equal(m.get('no-iend.png'), false);

  const g = runHardGate('dev-task', { id: 'img1', title: '伪图门禁' }, fx.dir, {
    managedRoots: [fx.root], baseHeadSha: fx.head,
  });
  assert.notEqual(g.scope, 'docs_static_l0', '混入尾接脚本伪图不得整体走 docs_static_l0');
  assert.equal(g.status, 'fail');
});
