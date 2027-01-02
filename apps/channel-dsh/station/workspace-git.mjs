#!/usr/bin/env node
/**
 * workspace-git.mjs · 目标仓解析 + 独立裸镜像 fetch + 独立 worktree 与 bot/<name> 分支准备
 * 既可被桥以编程方式调用（可注入 execImpl/sleepImpl/localRemoteRoot），也可作 DSH executor.prepare CLI。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

export const SOFA_REPOS = Object.freeze([
  'sofagent', 'sofagent-s1a', 'sofagent-seal', 'sofagent-s1m', 'sofagent-ratchet', 'sofagent-fdeing',
]);
export const DEFAULT_GITHUB_OWNER = 'KongFangXun';

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const TICKET_RE = /^[A-Za-z0-9_-]+$/;

export function validateOwner(owner) {
  return typeof owner === 'string' && OWNER_RE.test(owner) && !owner.endsWith('-');
}

export function branchForName(name) {
  if (
    typeof name !== 'string'
    || !NAME_RE.test(name)
    || name.includes('..')
    || name.includes('@{')
    || name.endsWith('.')
    || name.endsWith('.lock')
    || name.includes('/')
  ) {
    throw new Error('非法执行名称，无法生成 bot/<name> 分支');
  }
  return 'bot/' + name;
}

export function validateBranchName(branch) {
  if (typeof branch !== 'string' || !branch.startsWith('bot/') || branch.length > 90) return false;
  try {
    return branchForName(branch.slice(4)) === branch;
  } catch {
    return false;
  }
}

const SHORT_TAG_MAP = {
  s1a: 'sofagent-s1a',
  seal: 'sofagent-seal',
  s1m: 'sofagent-s1m',
  ratchet: 'sofagent-ratchet',
  fdeing: 'sofagent-fdeing',
  sofagent: 'sofagent',
  主仓: 'sofagent',
};

export function resolveTargetRepo({ title = '', bindingRepo = null } = {}) {
  if (bindingRepo !== null && bindingRepo !== undefined) {
    if (typeof bindingRepo !== 'string' || !SOFA_REPOS.includes(bindingRepo)) {
      return { ok: false, code: 'REPO_TARGET_INVALID', reason: '绑定目标仓不在六仓集合内' };
    }
    return { ok: true, repo: bindingRepo, source: 'binding' };
  }
  const t = typeof title === 'string' ? title : '';
  const repos = new Set();
  const fullRe = /\[(repo|仓)[:：]\s*([^\]\s]+)\s*\]/giu;
  let m;
  while ((m = fullRe.exec(t)) !== null) {
    const tagKind = m[1].toLowerCase();
    const val = m[2];
    let mapped = null;
    if (SOFA_REPOS.includes(val)) mapped = val;
    else if (tagKind === '仓') mapped = SHORT_TAG_MAP[val.toLowerCase()] || null;
    if (!mapped) {
      return { ok: false, code: 'REPO_TARGET_INVALID', reason: '未知目标仓标签' };
    }
    repos.add(mapped);
  }
  const shortRe = /\[(s1a|seal|s1m|ratchet|fdeing|sofagent|主仓)\]/giu;
  while ((m = shortRe.exec(t)) !== null) {
    const mapped = SHORT_TAG_MAP[m[1].toLowerCase()] || SHORT_TAG_MAP[m[1]];
    if (mapped) repos.add(mapped);
  }
  if (repos.size > 1) return { ok: false, code: 'REPO_TARGET_INVALID', reason: '目标仓标签冲突' };
  if (repos.size === 1) return { ok: true, repo: [...repos][0], source: 'title_tag' };
  return { ok: true, repo: 'sofagent', source: 'default_main' };
}

export function readRepoBindings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw e;
  }
  const j = JSON.parse(raw);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('仓绑定文件须为 JSON 对象');
  for (const [k, v] of Object.entries(j)) {
    if (!/^[A-Za-z0-9_-]+$/.test(k) || typeof v !== 'string' || !SOFA_REPOS.includes(v)) {
      throw new Error('仓绑定文件含非法 key 或非六仓仓名');
    }
  }
  return j;
}

const FORBIDDEN_PREPARE_ROOTS = new Set(['/', '/etc', '/opt', '/root', '/var']);

const LOCAL_CONFIG_KEY_WHITELIST = new Set([
  'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
  'core.symlinks', 'core.ignorecase', 'core.precomposeunicode', 'core.sparsecheckout',
  'core.sparsecheckoutcone', 'remote.origin.url', 'remote.origin.fetch',
  'user.name', 'user.email', 'user.useconfigonly', 'remote.origin.tagopt',
]);

/** 本地 git config 键闭集白名单（include.path、extensions、url 改写、credential 等白名单外一律拒） */
export function isLocalConfigKeyAllowed(key) {
  const k = String(key || '').trim().toLowerCase();
  if (!k) return true;
  return LOCAL_CONFIG_KEY_WHITELIST.has(k)
    || /^branch\..+\.(remote|merge)$/.test(k)
    || /^branch\..+\.vscode-merge-base$/.test(k);
}

/** 所有 git 子进程统一的防钩子与防 fsmonitor 参数前缀 */
export const GIT_SAFE_SPAWN_PREFIX = Object.freeze(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']);

/**
 * 同步准备 worktree（可直接作 DSH prepare 调用或编程式调用）。
 */
export function prepareWorkspace(opts = {}) {
  const env = opts.env || process.env;
  const owner = opts.owner === undefined ? DEFAULT_GITHUB_OWNER : opts.owner;
  if (!validateOwner(owner)) throw new Error('非法 GitHub owner');
  const mirrorRootOpt = opts.mirrorRoot || '/srv/sofa-mirrors';
  if (typeof mirrorRootOpt !== 'string' || !path.isAbsolute(mirrorRootOpt)) throw new Error('mirrorRoot 须为绝对路径');
  const mirrorRoot = path.resolve(mirrorRootOpt);
  if (FORBIDDEN_PREPARE_ROOTS.has(mirrorRoot)) throw new Error('mirrorRoot 指向系统关键目录，拒绝使用');

  const dirRaw = env.DSH_SUPERAGENT_DIR;
  const name = env.DSH_SUPERAGENT_NAME;
  const ticketId = env.DSH_SUPERAGENT_TICKET;
  if (typeof dirRaw !== 'string' || !dirRaw || typeof name !== 'string' || !name || typeof ticketId !== 'string' || !ticketId) {
    throw new Error('缺少 DSH_SUPERAGENT_DIR/NAME/TICKET 环境变量');
  }
  if (!TICKET_RE.test(ticketId)) throw new Error('DSH_SUPERAGENT_TICKET 非法');
  if (!path.isAbsolute(dirRaw) || path.basename(path.resolve(dirRaw)) !== name) {
    throw new Error('DSH_SUPERAGENT_DIR 必须是以 DSH_SUPERAGENT_NAME 为末段的绝对路径');
  }
  const branch = branchForName(name);
  const dir = path.resolve(dirRaw);

  const localRemoteRoot = opts.localRemoteRoot ?? null;
  if (localRemoteRoot !== null) {
    if (typeof localRemoteRoot !== 'string' || !fs.existsSync(localRemoteRoot) || !fs.statSync(localRemoteRoot).isDirectory()) {
      throw new Error('localRemoteRoot 必须是存在的目录');
    }
  }

  let bindings = {};
  if (typeof opts.bindingsPath === 'string' && opts.bindingsPath) bindings = readRepoBindings(opts.bindingsPath);
  const bindingRepo = bindings && Object.prototype.hasOwnProperty.call(bindings, ticketId) ? bindings[ticketId] : null;

  let title = '';
  if (typeof opts.title === 'string') {
    title = opts.title;
  } else if (opts.dshDb !== null && opts.dshDb !== undefined) {
    const dshDb = opts.dshDb;
    if (typeof dshDb !== 'string' || !path.isAbsolute(dshDb) || !fs.existsSync(dshDb) || !fs.statSync(dshDb).isFile()) {
      throw new Error('dshDb 必须是存在的绝对路径 sqlite 文件');
    }
    const db = (() => {
      const { DatabaseSync } = require('node:sqlite');
      return new DatabaseSync(dshDb, { readOnly: true });
    })();
    try {
      const rows = db.prepare('SELECT value FROM ticket').all();
      for (const r of rows) {
        try {
          const j = JSON.parse(r.value);
          if (j && j.id === ticketId) {
            title = typeof j.title === 'string' ? j.title : '';
            break;
          }
        } catch { /* 单条坏 JSON 跳过 */ }
      }
    } finally {
      db.close();
    }
  }

  const target = resolveTargetRepo({ title, bindingRepo });
  if (!target.ok) {
    const err = new Error(target.reason || '目标仓解析失败');
    err.code = target.code || 'REPO_TARGET_INVALID';
    throw err;
  }
  const repo = target.repo;
  const remoteUrl = localRemoteRoot ? path.join(localRemoteRoot, repo + '.git') : `https://github.com/${owner}/${repo}.git`;

  const childEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: opts.homeDir || '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const execImpl = typeof opts.execImpl === 'function' ? opts.execImpl : null;
  const runGit = (args, timeoutMs = 45000) => {
    const o = {
      cwd: undefined, shell: false, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024, env: childEnv,
    };
    const safeArgs = [...GIT_SAFE_SPAWN_PREFIX, ...args];
    const r = execImpl ? execImpl('git', safeArgs, o) : spawnSync('git', safeArgs, o);
    return {
      status: r && typeof r.status === 'number' ? r.status : -1,
      stdout: String(r?.stdout ?? ''),
      stderr: String(r?.stderr ?? ''),
      error: r?.error || null,
      signal: r?.signal || null,
    };
  };
  const mustGit = (args, label) => {
    const r = runGit(args);
    if (r.status !== 0 || r.error || r.signal) throw new Error(`${label} 失败 (rc=${r.status})`);
    return r;
  };

  const sleepImpl = typeof opts.sleepImpl === 'function'
    ? opts.sleepImpl
    : (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  const baseRefPrefix = typeof opts.baseRefPrefix === 'string' && /^refs\/[A-Za-z0-9/_-]+$/.test(opts.baseRefPrefix) && !opts.baseRefPrefix.includes('..')
    ? opts.baseRefPrefix
    : 'refs/dsh-superagent';
  const baseRef = `${baseRefPrefix}/${ticketId}`;
  const prHead = env.DSH_SUPERAGENT_GITHUB_PR_HEAD || '';
  const fetchRef = /^refs\/pull\/\d{1,10}\/head$/.test(prHead) ? prHead : 'HEAD';
  const mirror = path.join(mirrorRoot, repo + '.git');

  const botLogin = typeof opts.botLogin === 'string' && opts.botLogin ? opts.botLogin : 'station-bot';
  const botEmail = typeof opts.botEmail === 'string' && opts.botEmail ? opts.botEmail : 'bot@users.noreply.github.com';
  const metaDir = typeof opts.metaDir === 'string' && opts.metaDir ? opts.metaDir : null;

  const oldUmask = process.umask(0o022);
  let worktreeAdded = false;
  try {
    if (!fs.existsSync(path.join(mirror, 'HEAD'))) {
      fs.mkdirSync(mirrorRoot, { recursive: true, mode: 0o755 });
      mustGit(['init', '--bare', mirror], 'git init --bare');
    }

    const fetchArgs = [
      '-C', mirror, '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20',
      'fetch', '--no-tags', remoteUrl, `+${fetchRef}:${baseRef}`,
    ];
    let fetched = false;
    let lastFetchErr = '';
    for (let attempt = 1; attempt <= 5; attempt++) {
      const r = runGit(fetchArgs, 45000);
      if (r.status === 0 && !r.error && !r.signal) {
        fetched = true;
        break;
      }
      lastFetchErr = String(r.stderr || r.error?.message || '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160);
      if (attempt < 5) sleepImpl(attempt * 3 * 1000);
    }
    if (!fetched) throw new Error('git fetch 连续 5 次失败: ' + lastFetchErr);

    const refCheck = runGit(['-C', mirror, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], 10000);
    if (refCheck.status === 0) throw new Error(`分支已存在，拒绝附着或强制重置：${branch}`);

    mustGit(['-C', mirror, 'worktree', 'add', '-b', branch, dir, baseRef], 'git worktree add');
    worktreeAdded = true;

    mustGit(['-C', dir, 'config', 'user.name', botLogin], 'git config user.name');
    mustGit(['-C', dir, 'config', 'user.email', botEmail], 'git config user.email');
    const cfgList = mustGit(['-C', dir, 'config', '--local', '--no-includes', '--name-only', '--list'], 'git config --local --list');
    for (const key of cfgList.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (!isLocalConfigKeyAllowed(key)) throw new Error(`worktree local git config 含白名单外键：${key}`);
    }

    const headR = mustGit(['-C', dir, 'rev-parse', 'HEAD'], 'git rev-parse HEAD');
    const baseSha = headR.stdout.trim();
    if (!/^[0-9a-f]{40}$/iu.test(baseSha)) throw new Error('worktree HEAD 非 40 位 commit sha');

    if (metaDir) {
      fs.mkdirSync(metaDir, { recursive: true, mode: 0o755 });
      const meta = { ticketId, repo, branch, dir, baseRef, baseSha, mirror, preparedAt: new Date().toISOString() };
      const targetFile = path.join(metaDir, `${ticketId}.json`);
      const tmpFile = path.join(metaDir, `.${ticketId}.${process.pid}.tmp`);
      fs.writeFileSync(tmpFile, JSON.stringify(meta, null, 2), { mode: 0o644 });
      fs.renameSync(tmpFile, targetFile);
    }

    return { ok: true, repo, dir, branch, baseRef, baseSha, mirror };
  } catch (e) {
    if (worktreeAdded) {
      // 只用 git worktree remove 清理本轮新建的 worktree 对象（不加 --force、绝不 rmSync 目录）
      try { runGit(['-C', mirror, 'worktree', 'remove', dir], 30000); } catch { /* 清理尽力而为，不覆盖原错误 */ }
    }
    throw e;
  } finally {
    process.umask(oldUmask);
  }
}

const CLEANUP_GIT_ENV = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/tmp',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
});

/**
 * 票结后清理 DSH worktree（所有者裁定 2027-01-01：20 个 worktree 票 ended 后无清理逻辑，须清）。
 * Post-ticket cleanup of DSH worktrees under `workRoot`, named `<skill>-<ticketId 前 12 位>`.
 *
 * 设计要点 / Design:
 *   - 目录+分支一起清；DSH 本体不清分支（其 removeCheckout 文档明写 "The branch is never deleted"）。
 *   - 原子语义：先 `merge-base --is-ancestor agent/<name> HEAD` 只读门禁——未合并 → 目录与分支都不动，记 skip；
 *     已合并 → `worktree remove` → `branch -d`（**不带 -D**）。不能先 `branch -d`：git 拒删被 worktree 检出中的分支。
 *   - `worktree remove` **绝不加强制参数**：脏树/被锁 → rc≠0 → 分支保留、目录不动，记 skip，不抛、不 rmSync 目录。
 *   - 主仓取法：`git -C <dir> rev-parse --git-common-dir` → realpath，即 worktree 所属主仓的 git 目录
 *     （bare 主仓是 `<repo>.git` 本身、非 bare 主仓是 `<main>/.git`），直接作 `git -C` 目标；不取父目录——bare 场景取父目录会落到仓库外。
 *   - 孤儿回滚（Y4）：`branch -d` 仍可能 rc≠0（实测触发条件：分支配了 branch.<name>.merge 上游，且该上游**不含**
 *     分支 tip——即便已合入 HEAD，git 也按「not fully merged (to upstream)」拒删）。
 *     此时目录已删、分支残留 → DSH `wake()` 复活票 `worktree add -b agent/<name>`
 *     撞已存在分支 fatal rc=255 → PrepareFailed 不自愈。故 `branch -d` 失败即 **回滚**：
 *     `git worktree add <dir> <branch>`（不加 -b，分支已存在）把目录复建回来，恢复「目录+分支」原子；
 *     复建也失败 → 记 `orphanBranches` 返回 + log `ORPHAN <branch>`，供运维用 listOrphanBranches 巡检处置。
 *   - 尽力而为：任何一步失败只 log，绝不抛；返回 `{ removed, skipped, orphanBranches }` 供调用方观测。
 */
export function cleanupEndedWorktree(ticketId, { workRoot = '/root/src/work', gitBin = 'git', log = () => {} } = {}) {
  const removed = [];
  const skipped = [];
  const orphanBranches = [];
  const empty = { removed, skipped, orphanBranches };
  const suffix = typeof ticketId === 'string' && ticketId ? '-' + ticketId.slice(0, 12) : null;
  if (!suffix || typeof workRoot !== 'string' || !workRoot) return empty;

  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return empty;
    log(`worktree-cleanup: skip read ${workRoot} (${e?.code || e?.message || 'error'})`);
    return empty;
  }

  const run = (args) => {
    const r = spawnSync(gitBin, [...GIT_SAFE_SPAWN_PREFIX, ...args], {
      shell: false, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env: CLEANUP_GIT_ENV,
    });
    return { status: r && typeof r.status === 'number' ? r.status : -1, stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? '') };
  };

  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.endsWith(suffix)) continue;
    const dir = path.join(workRoot, ent.name);
    // macOS /var → /private/var 等符号链接场景：git 按规范化路径登记 worktree，先 realpath 再 remove
    let realDir = null;
    try { realDir = fs.realpathSync(dir); } catch { realDir = null; }
    if (!realDir) { skipped.push(dir); log(`worktree-cleanup: skip ${ent.name} (realpath failed)`); continue; }
    // 找主仓：worktree 的 git-common-dir 是绝对路径或相对 worktree 的路径，realpath 后直接作 -C 目标
    const common = run(['-C', realDir, 'rev-parse', '--git-common-dir']);
    const commonPath = common.status === 0 ? common.stdout.trim() : '';
    if (!commonPath) { skipped.push(dir); log(`worktree-cleanup: skip ${ent.name} (no git-common-dir)`); continue; }
    let mainGitDir = null;
    try { mainGitDir = fs.realpathSync(path.resolve(realDir, commonPath)); } catch { mainGitDir = null; }
    if (!mainGitDir) { skipped.push(dir); log(`worktree-cleanup: skip ${ent.name} (main repo resolve failed)`); continue; }

    // 第一步：只读门禁——分支 agent/<name> 是否已合入主仓 HEAD。
    // Read-only gate: is agent/<name> already merged into the main repo's HEAD?
    // 不能先 `branch -d`：git 拒删「被 worktree 检出中」的分支（cannot delete branch used by worktree），
    // 故用 merge-base --is-ancestor 做判定；未合并 → 目录分支都不动，原子 skip。
    // 分支名探测：PR 模式 worktree 检出 bot/<name>（prepare 建），DSH fork 票检出 agent/<name>（wake 复活）。
    // Probe branch: PR-mode worktrees sit on bot/<name>, DSH fork tickets revive on agent/<name>.
    // 先读 worktree 自身 HEAD（symbolic-ref）拿实际分支名，再校验前缀 ∈ {agent/, bot/}，杜绝「目录名→分支名」误推。
    const curRef = run(['-C', realDir, 'symbolic-ref', '--quiet', 'HEAD']);
    const curBranch = curRef.status === 0 ? curRef.stdout.trim().replace(/^refs\/heads\//, '') : '';
    const branch = (curBranch === 'agent/' + path.basename(realDir) || curBranch === 'bot/' + path.basename(realDir))
      ? curBranch
      : null;
    if (!branch) {
      skipped.push(dir);
      log(`worktree-cleanup: skip ${ent.name} (branch not agent/ or bot/ or detached) [${curBranch || 'detached'}]`);
      continue;
    }
    const anc = run(['-C', mainGitDir, 'merge-base', '--is-ancestor', branch, 'HEAD']);
    if (anc.status !== 0) {
      skipped.push(dir);
      log(`worktree-cleanup: skip ${ent.name} (branch unmerged) [rc=${anc.status}]`);
      continue;
    }
    // 第二步：分支已合并，先移除 worktree 目录（不 force：脏树/locked → rc≠0 → 分支保留、只记 skip）。
    const rm = run(['-C', mainGitDir, 'worktree', 'remove', realDir]);
    if (rm.status !== 0) {
      const why = /dirty|modified|untracked|contain/iu.test(rm.stderr) ? 'dirty or locked' : (rm.status === -1 ? 'timeout or spawn error' : `rc=${rm.status}`);
      skipped.push(dir);
      log(`worktree-cleanup: skip ${ent.name} (dirty or locked) [${why}]`);
      continue;
    }
    // 第三步：目录已清，再删分支（不带 -D；门禁已确认合并，正常 rc=0）。
    // rc≠0（如分支配了上游且未合入上游）→ 回滚复建目录，保持「目录+分支」原子；绝不 -D 强删。
    // DSH 默认路径（worktree add -b + push 无 -u）不设 upstream，拒删仅在人工 push -u 后出现；回滚是防御，非常规路径。
    const bd = run(['-C', mainGitDir, 'branch', '-d', branch]);
    if (bd.status === 0) {
      removed.push(dir);
      log(`worktree-cleanup: removed ${ent.name}`);
      continue;
    }
    // 回滚：把刚移除的 worktree 按已存在分支复建回来（不加 -b；git 对已登记路径直接报错 → 落孤儿分支）
    const rb = run(['-C', mainGitDir, 'worktree', 'add', realDir, branch]);
    if (rb.status === 0 && fs.existsSync(realDir)) {
      skipped.push(dir);
      log(`worktree-cleanup: skip ${ent.name}: branch delete failed [rc=${bd.status}], worktree restored`);
      continue;
    }
    // 复建也失败：分支成孤儿（无 worktree 指向）。只记不删，交 listOrphanBranches 巡检 + 运维处置
    orphanBranches.push(branch);
    skipped.push(dir);
    log(`worktree-cleanup: ORPHAN ${branch} (branch delete rc=${bd.status}, restore rc=${rb.status})`);
  }
  return { removed, skipped, orphanBranches };
}

/**
 * 列主仓 `agent/*` 孤儿分支（无任何 worktree 指向）——运维巡检用，**只读不删**。
 * List `agent/*` branches in `mainGitDir` with no worktree checked out on them. Read-only.
 *
 * 判据：`for-each-ref refs/heads/agent` 全量 vs `worktree list --porcelain` 的 `branch refs/heads/...` 行；
 * 只认精确前缀 `agent/`：for-each-ref 在 git 2.54 实测已精确到 agent/；此过滤是防御，防旧版 git 同前缀分支混入。
 * 主仓不存在 / 非目录 / git 失败 → 返回 `[]`（巡检失败关闭为空，不抛）。
 */
// TODO(df3): 接巡检脚本或 CLI，当前仅测试调用，无生产消费方
export function listOrphanBranches({ mainGitDir, prefix = 'agent/', gitBin = 'git', log = () => {} } = {}) {
  if (typeof mainGitDir !== 'string' || !mainGitDir) return [];
  // 前缀白名单：只认 agent/ 与 bot/（防巡检误扫普通分支）
  const safePrefix = prefix === 'bot/' ? 'bot/' : 'agent/';
  const run = (args) => {
    const r = spawnSync(gitBin, [...GIT_SAFE_SPAWN_PREFIX, ...args], {
      shell: false, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', env: CLEANUP_GIT_ENV,
    });
    return { status: r && typeof r.status === 'number' ? r.status : -1, stdout: String(r?.stdout ?? ''), stderr: String(r?.stderr ?? '') };
  };
  const refs = run(['-C', mainGitDir, 'for-each-ref', 'refs/heads/' + safePrefix.replace(/\/$/, ''), '--format=%(refname:short)']);
  if (refs.status !== 0) { log(`worktree-cleanup: orphan-list skip (for-each-ref rc=${refs.status})`); return []; }
  const listed = run(['-C', mainGitDir, 'worktree', 'list', '--porcelain']);
  if (listed.status !== 0) { log(`worktree-cleanup: orphan-list skip (worktree list rc=${listed.status})`); return []; }
  const inUse = new Set();
  for (const line of listed.stdout.split('\n')) {
    if (line.startsWith('branch refs/heads/')) inUse.add(line.slice('branch refs/heads/'.length).trim());
  }
  return refs.stdout.split('\n').map((s) => s.trim())
    .filter((b) => b.startsWith(safePrefix) && !inUse.has(b))
    .sort();
}

const CLI_FLAG_MAP = {
  '--mirror-root': 'mirrorRoot',
  '--owner': 'owner',
  '--dsh-db': 'dshDb',
  '--bindings': 'bindingsPath',
  '--meta-dir': 'metaDir',
  '--bot-login': 'botLogin',
  '--bot-email': 'botEmail',
};

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2);
  if (argv[0] !== 'prepare') {
    process.stderr.write('{"ok":false,"code":"USAGE","error":"子命令仅允许 prepare"}\n');
    process.exitCode = 64;
  } else {
    const opts = {};
    let cliError = '';
    for (let i = 1; i < argv.length; i += 2) {
      const k = argv[i];
      const v = argv[i + 1];
      if (!k.startsWith('--') || k.includes('=') || !Object.prototype.hasOwnProperty.call(CLI_FLAG_MAP, k) || v === undefined || v.startsWith('--')) {
        cliError = '未知旗标或旗标格式非法';
        break;
      }
      opts[CLI_FLAG_MAP[k]] = v;
    }
    if (cliError) {
      process.stderr.write(JSON.stringify({ ok: false, code: 'USAGE', error: cliError }) + '\n');
      process.exitCode = 64;
    } else {
      try {
        const res = prepareWorkspace(opts);
        process.stdout.write(JSON.stringify(res) + '\n');
      } catch (e) {
        const msg = String(e?.message || 'prepare failed')
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
          .slice(0, 240);
        process.stderr.write(JSON.stringify({ ok: false, code: 'PREPARE_FAILED', error: msg }) + '\n');
        process.exitCode = 1;
      }
    }
  }
}
