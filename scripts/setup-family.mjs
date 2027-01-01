// sofagent 六仓一键拉取：clone 到主仓父目录（平铺，遵守 FAMILY.md §1 布局纪律）+ seal/s1a 两仓 install/build。
// 零依赖，Node >= 22 直跑：node scripts/setup-family.mjs [--root <dir>] [--owner <owner>] [--dry-run] [--skip-build]
// 不写任何仓内文件、不改 git config；clone 失败只警告不中断。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 六仓清单正本：apps/channel-dsh/station/workspace-git.mjs:12（SOFA_REPOS）。该件顶层依赖 Node 内置 sqlite 模块，
// 本脚本零依赖，故不 import，自带逐字同形常量；正本改动时同步改此处。
const SOFA_REPOS = Object.freeze([
  'sofagent', 'sofagent-s1a', 'sofagent-seal', 'sofagent-s1m', 'sofagent-ratchet', 'sofagent-fdeing',
]);
// 正本：workspace-git.mjs:15（DEFAULT_GITHUB_OWNER）
const DEFAULT_GITHUB_OWNER = 'KongFangXun';

// 需要 install/build 的仓（2026-12-31 实测）：只有 seal 有 npm run build；s1a deps=1 需 npm install；主仓零 deps；其余三仓无 package.json。
const INSTALL_REPOS = Object.freeze(['sofagent-seal', 'sofagent-s1a']);
const BUILD_REPOS = Object.freeze(['sofagent-seal']);
const MAIN_REPO = 'sofagent';

const __dirname = dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(`用法：node scripts/setup-family.mjs [--root <dir>] [--owner <owner>] [--dry-run] [--skip-build]
  --root <dir>     六仓克隆目标父目录（缺省 = 主仓父目录，即 path.resolve(__dirname,'..','..')）
  --owner <owner>  GitHub owner（缺省 ${DEFAULT_GITHUB_OWNER}）
  --dry-run        只打印将执行的命令，不落盘
  --skip-build     跳过 seal/s1a 的 npm install / npm run build`);
}

function parseArgs(argv) {
  const opt = { root: resolve(__dirname, '..', '..'), owner: DEFAULT_GITHUB_OWNER, dryRun: false, skipBuild: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opt.dryRun = true;
    else if (a === '--skip-build') opt.skipBuild = true;
    else if (a === '--root') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('-')) { console.error('--root 缺参：须给非空目录路径（不得以 - 开头）'); process.exit(2); }
      i += 1;
      opt.root = resolve(v);
    } else if (a.startsWith('--root=')) {
      const v = a.slice('--root='.length);
      if (v === '' || v.startsWith('-')) { console.error('--root= 缺参：须给非空目录路径（不得以 - 开头）'); process.exit(2); }
      opt.root = resolve(v);
    }
    else if (a === '--owner') opt.owner = argv[++i] ?? '';
    else if (a.startsWith('--owner=')) opt.owner = a.slice('--owner='.length);
    else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
    else { console.error(`未知参数：${a}`); usage(); process.exit(2); }
  }
  if (!opt.owner) { console.error('--owner 不得为空'); process.exit(2); }
  return opt;
}

/** 子进程一律 spawnSync 数组形，禁 exec 字符串拼接。dry-run 只打印。返回 rc（dry-run 恒 0）。 */
function run(cmd, args, { cwd, dryRun, label }) {
  const line = [...(Array.isArray(cmd) ? cmd : [cmd]), ...args].join(' ');
  if (dryRun) { console.log(`${label}  [dry-run] $ ${line}${cwd ? `  (cwd=${cwd})` : ''}`); return 0; }
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.error) { console.error(`[warn] ${label} 启动失败：${r.error.message}`); return 1; }
  return r.status ?? 1;
}

/** 同 run，但 stdio 非 inherit：捕获 stderr 末行供 [skip] 回执（clone 失败不刷屏）。 */
function runQuiet(cmd, args, { cwd }) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { rc: 1, stderrLast: r.error.message };
  const lines = String(r.stderr ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  return { rc: r.status ?? 1, stderrLast: lines.at(-1) ?? '(无 stderr)' };
}

function isCloned(repoDir) {
  return existsSync(join(repoDir, '.git'));
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const { root, owner, dryRun, skipBuild } = opt;
  console.log(`目标根：${root}${dryRun ? '（dry-run，不落盘）' : ''}  owner=${owner}`);
  if (dryRun) {
    console.log(`[dry-run] $ mkdir -p ${root}`);
  } else {
    run('mkdir', ['-p', root], { dryRun, label: '目标根' });
  }

  let cloned = 0; let skipped = 0; let fetched = 0; let mainOk = false;
  const clonedDirs = [];
  for (const repo of SOFA_REPOS) {
    const repoDir = join(root, repo);
    if (isCloned(repoDir)) {
      // 幂等：已 clone 的仓只 fetch，不重 clone
      console.log(`[fetch] ${repo}：已存在克隆，git fetch --all`);
      const rc = run('git', ['-C', repoDir, 'fetch', '--all', '--prune'], { dryRun, label: `[fetch] ${repo}` });
      if (rc === 0) { fetched += 1; if (repo === MAIN_REPO) mainOk = true; }   // 幂等重跑：主仓已就位即成功，不因走 fetch 分支而 rc=1
      clonedDirs.push(repoDir);
      continue;
    }
    const url = `https://github.com/${owner}/${repo}.git`;
    console.log(`[clone] ${repo} <- ${url}`);
    if (dryRun) {
      run('git', ['clone', url, repoDir], { dryRun, label: `[clone] ${repo}` });
      continue;
    }
    const { rc, stderrLast } = runQuiet('git', ['clone', url, repoDir], { cwd: root });
    if (rc === 0) {
      cloned += 1; clonedDirs.push(repoDir); if (repo === MAIN_REPO) mainOk = true;
      // 远端空仓：git clone rc=0 但无任何 commit（stderr 含 "empty repository"）；目录就位、内容待发版 push
      const head = runQuiet('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD'], { cwd: root });
      if (head.rc !== 0) console.log(`[ok] ${repo}（远端空仓：已建目录、无 commit，发版 push 后 git pull 即全）`);
      else console.log(`[ok] ${repo}`);
    } else { skipped += 1; console.log(`[skip] ${repo}: ${stderrLast}`); }
  }
  if (dryRun) {
    clonedDirs.length = 0;
    for (const repo of SOFA_REPOS) clonedDirs.push(join(root, repo));
  }

  // build 阶段：只对已就位的仓执行；--skip-build 时整段跳过
  let buildOk = 0; let buildFail = 0;
  if (skipBuild) {
    console.log('[skip-build] 跳过 seal/s1a 的 npm install / npm run build');
  } else {
    for (const repo of INSTALL_REPOS) {
      const repoDir = join(root, repo);
      if (!clonedDirs.includes(repoDir)) { console.log(`[warn] ${repo} 未就位，跳过 install`); buildFail += 1; continue; }
      const rcInstall = run('npm', ['install', '--no-audit', '--no-fund'], { cwd: repoDir, dryRun, label: `[install] ${repo}` });
      if (rcInstall !== 0) { console.log(`[warn] ${repo} npm install 失败（rc=${rcInstall}），跳过 build`); buildFail += 1; continue; }
      if (BUILD_REPOS.includes(repo)) {
        const rcBuild = run('npm', ['run', 'build'], { cwd: repoDir, dryRun, label: `[build] ${repo}` });
        if (rcBuild !== 0) { console.log(`[warn] ${repo} npm run build 失败（rc=${rcBuild}）`); buildFail += 1; continue; }
      }
      buildOk += 1;
    }
  }

  const total = SOFA_REPOS.length;
  const buildTotal = INSTALL_REPOS.length;
  const dryTag = dryRun ? '（dry-run）' : '';
  const buildTag = dryRun ? `build (dry-run 未执行) 0/${buildTotal}` : `build ok ${buildOk}/${buildTotal}`;
  console.log(`setup-family 完成${dryTag}：clone ${cloned}/${total} · fetch ${fetched} · skip ${skipped} · ${buildTag} · 失败 ${buildFail}`);
  // rc=0 当且仅当主仓就位（clone 或幂等 fetch 均算；dry-run 恒 0）；子仓失败只警告
  process.exit(dryRun || mainOk ? 0 : 1);
}

main();
