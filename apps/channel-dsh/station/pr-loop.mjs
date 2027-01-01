/**
 * pr-loop.mjs · 硬门禁通过后的 bot 分支推送与 PR 创建（档位 1：bot 提 PR、人审合并，永不自动合并）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SOFA_REPOS, validateOwner, validateBranchName, DEFAULT_GITHUB_OWNER,
  isLocalConfigKeyAllowed, GIT_SAFE_SPAWN_PREFIX,
} from './workspace-git.mjs';
import { releaseComplianceScan, guardOutboundText, sanitizeOutboundText } from './outbound-guard.mjs';
import { buildSelfContainmentRegex, scanSecrets, collectCommittedChanges, checkIndexHiddenFlags } from './gate-v2.mjs';

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const BASE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const DEFAULT_MANAGED_ROOTS = ['/srv/sofa-work', '/root/src/work', '/opt/station-mirror'];

const failRes = (code, reason) => ({ ok: false, code, reason: String(reason || '').slice(0, 240) });

function minimalGitEnv(extraEnv) {
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string' && !/^(?:GH_TOKEN|GITHUB_TOKEN)$/.test(k)) env[k] = v;
    }
  }
  return env;
}

function defaultGitRunnerFactory(timeoutDefault) {
  return function defaultGitRunner(args, cwd, extraEnv = {}, timeoutMs = timeoutDefault, encoding) {
    const asBuffer = encoding === 'buffer';
    const r = spawnSync('git', [...GIT_SAFE_SPAWN_PREFIX, ...args], {
      cwd,
      shell: false,
      encoding: asBuffer ? 'buffer' : 'utf8',
      timeout: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : timeoutDefault,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      env: minimalGitEnv(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
    });
    return {
      rc: r && typeof r.status === 'number' ? r.status : -1,
      stdout: asBuffer ? (Buffer.isBuffer(r?.stdout) ? r.stdout : Buffer.from(r?.stdout || '')) : String(r?.stdout || ''),
      stderr: String(r?.stderr || '') + (r?.error ? `\n${r.error.message}` : ''),
    };
  };
}

function isInsideRoots(realDir, roots) {
  for (const r of roots || []) {
    if (typeof r !== 'string' || !r) continue;
    let rr = path.resolve(r);
    try { rr = fs.realpathSync(r); } catch { /* 用 resolve 兜底 */ }
    if (realDir === rr || realDir.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep)) return true;
  }
  return false;
}

const isLocalConfigSafeKey = isLocalConfigKeyAllowed;

function safeCmdDisplay(cmd) {
  if (Array.isArray(cmd)) return cmd.filter((t) => typeof t === 'string' && !t.startsWith('/')).join(' ').slice(0, 120);
  if (typeof cmd === 'string') {
    return cmd.split(/\s+/).filter((t) => t && !t.startsWith('/')).map((t) => (t.includes('/') && !t.startsWith('internal:') ? t.split('/').pop() : t)).join(' ').slice(0, 120);
  }
  return 'check';
}

/** 构建 PR 正文（只放相对文件名与命令名，不放宿主机绝对路径或内网信息） */
function buildPrBody(gate, files, summary, ticketId, reworkCount) {
  const lines = [
    '## 变更送审摘要',
    `- 工单：${String(ticketId || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40) || 'n/a'}`,
    `- 门禁 scope：${String(gate.scope || 'code').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)}`,
    `- 测试映射：${String(gate.mappingMode || 'n/a').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)}`,
    `- 改动文件数：${files.length}`,
    `- rework 次数：${Number.isInteger(reworkCount) ? reworkCount : 0}`,
  ];
  if (gate.gateTouched === true) lines.push('- 提示：本次改动触及门禁或被执行的测试文件，请重点核查');
  lines.push('', '| 检查项 | 命令 | rc |', '|---|---|---|');
  for (const c of (Array.isArray(gate.checks) ? gate.checks : []).slice(0, 20)) {
    const nm = String(c.name || 'check').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60);
    const cm = safeCmdDisplay(c.cmd).replace(/\|/g, '/').slice(0, 80);
    const rc = Number.isInteger(c.rc) ? c.rc : -1;
    lines.push(`| ${nm || 'check'} | ${cm} | ${rc} |`);
  }
  const safeFiles = files.slice(0, 20).map((f) => `- ${String(f.path).replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 120)}`);
  if (safeFiles.length) lines.push('', '改动文件：', ...safeFiles);
  if (summary) lines.push('', 'Worker 摘要：' + String(summary).replace(/\n/g, ' ').slice(0, 400));
  return lines.join('\n');
}

/**
 * 门禁 pass 后发布 bot/<name> 分支并创建/复用 GitHub PR。
 * 任何校验、合规、脱敏、EGRESS 拦截均零 push 零 gh 调用（除入参硬校验前的只读本地 git 状态核验）。
 */
export async function publishPullRequest(opts = {}) {
  const owner = opts.owner || DEFAULT_GITHUB_OWNER;
  const repoName = opts.repoName;
  const branchName = opts.branchName;
  const baseSha = opts.baseSha;
  const gate = opts.gate;
  const envLike = opts.envLike || process.env;
  const managedRoots = Array.isArray(opts.managedRoots) && opts.managedRoots.length ? opts.managedRoots : DEFAULT_MANAGED_ROOTS;

  // 1. 纯参数硬校验（失败时零 git 零 gh）
  if (!SOFA_REPOS.includes(repoName)) return failRes('REPO_INVALID', 'repoName 不在六仓集合内');
  if (!validateOwner(owner)) return failRes('OWNER_INVALID', 'owner 非法');
  if (!validateBranchName(branchName)) return failRes('BRANCH_INVALID', 'branchName 非合法 bot/<name> 分支');
  if (typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/iu.test(baseSha)) return failRes('BASE_SHA_INVALID', 'baseSha 非 40 位 sha');
  const expectedHeadSha = typeof opts.expectedHeadSha === 'string' && opts.expectedHeadSha ? opts.expectedHeadSha : null;
  if (expectedHeadSha !== null && !/^[0-9a-f]{40}$/iu.test(expectedHeadSha)) {
    return failRes('EXPECTED_HEAD_INVALID', 'expectedHeadSha 非 40 位 sha');
  }
  if (opts.expectedHeadSha !== undefined && opts.expectedHeadSha !== null && opts.expectedHeadSha !== '' && expectedHeadSha === null) {
    return failRes('EXPECTED_HEAD_INVALID', 'expectedHeadSha 非字符串');
  }
  if (!gate || gate.status !== 'pass') return failRes('GATE_NOT_PASS', '仅门禁 pass 才允许推送与开 PR');

  let realDir = null;
  try { realDir = fs.realpathSync(opts.dir); } catch { realDir = null; }
  if (!realDir || !fs.statSync(realDir).isDirectory() || !isInsideRoots(realDir, managedRoots)) {
    return failRes('DIR_OUT_OF_SCOPE', '工作目录不在 managedRoots 内或不存在');
  }

  const gitRunner = typeof opts.gitRunner === 'function' ? opts.gitRunner : defaultGitRunnerFactory(30000);
  const runGit = (args, extraEnv, timeoutMs) => gitRunner(args, realDir, extraEnv || {}, timeoutMs);

  // 2. 仓库与本地 config 安全核验
  const topR = runGit(['rev-parse', '--show-toplevel']);
  if (topR.rc !== 0) return failRes('DIR_INVALID', '目标目录非 git 工作区');
  let topReal = '';
  try { topReal = fs.realpathSync(topR.stdout.trim()); } catch { topReal = ''; }
  if (!topReal || topReal !== realDir) return failRes('TOPLEVEL_MISMATCH', 'git toplevel 与 dir realpath 不一致');

  const brR = runGit(['branch', '--show-current']);
  if (brR.rc !== 0 || brR.stdout.trim() !== branchName) return failRes('BRANCH_MISMATCH', '当前分支与预期 bot 分支不一致');

  const cfgR = runGit(['config', '--local', '--no-includes', '--name-only', '--list']);
  if (cfgR.rc !== 0) return failRes('GIT_CONFIG_UNSAFE', '无法读取本地 git config');
  for (const k of cfgR.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    if (!isLocalConfigSafeKey(k)) return failRes('GIT_CONFIG_UNSAFE', `本地 git config 含白名单外键：${k}`);
  }

  const headR = runGit(['rev-parse', 'HEAD']);
  const headSha = headR.rc === 0 ? headR.stdout.trim() : '';
  if (!/^[0-9a-f]{40}$/iu.test(headSha)) return failRes('HEAD_INVALID', 'HEAD 非 40 位 sha');
  if (expectedHeadSha && headSha !== expectedHeadSha) {
    return failRes('HEAD_CHANGED_SINCE_GATE', '当前 HEAD 与门禁通过时 HEAD 不一致，拒绝推送');
  }

  const stR = runGit(['status', '--porcelain', '--untracked-files=all']);
  if (stR.rc !== 0 || stR.stdout.trim() !== '') {
    return { ok: false, code: 'DIRTY_WORKTREE', reason: '工作区存在未提交或新增未跟踪文件，拒绝自动打包' };
  }

  const ancR = runGit(['merge-base', '--is-ancestor', baseSha, headSha]);
  if (ancR.rc !== 0) return failRes('BASE_NOT_ANCESTOR', 'baseSha 不是当前 HEAD 的祖先');

  const aheadR = runGit(['rev-list', '--count', `${baseSha}..${headSha}`]);
  const ahead = aheadR.rc === 0 && /^\d+$/.test(aheadR.stdout.trim()) ? Number(aheadR.stdout.trim()) : -1;
  if (ahead < 0) return failRes('AHEAD_INVALID', '无法计算领先提交数');
  if (ahead === 0) {
    return { ok: true, status: 'no_changes', prUrl: null, branch: branchName, headSha, autoMergeEligible: false };
  }

  const hiddenR = checkIndexHiddenFlags(gitRunner, realDir);
  if (!hiddenR.ok) {
    return failRes('GIT_INDEX_HIDDEN', hiddenR.hiddenPath ? '索引存在 assume-unchanged/skip-worktree 隐藏位' : '索引隐藏位检查失败');
  }

  // 3. push 前合规与提交说明检查（统一读提交对象树，绝不读工作区正文；未过绝不 push）
  const extraTokens = [];
  if (typeof envLike.STATION_FORBIDDEN_TOKENS === 'string') {
    for (const t of envLike.STATION_FORBIDDEN_TOKENS.split(/[:,\n]/u)) {
      const s = t.trim();
      if (s.length >= 4) extraTokens.push(s);
    }
  }
  const committed = collectCommittedChanges(realDir, baseSha, headSha, gitRunner);
  if (!committed || committed.ok === false) {
    return failRes('COMPLIANCE_BLOCK', '提交对象树改动收集失败（软链/超限/不可读或 git 错误），拒绝推送');
  }
  const files = committed.files || [];
  const comp = releaseComplianceScan(files, { extraTokens, envLike });
  if (!comp.ok) {
    const brief = comp.findings.slice(0, 5).map((f) => `${f.path}:${f.rule}`).join('；');
    return failRes('COMPLIANCE_BLOCK', '发布合规扫描拦截：' + brief);
  }

  const logR = runGit(['log', '--format=%B%x00', `${baseSha}..${headSha}`]);
  if (logR.rc !== 0) return failRes('COMMIT_MSG_BLOCK', '无法读取 commit message');
  const messages = logR.stdout.split('\0').map((s) => s.trim()).filter(Boolean);
  const scRe = buildSelfContainmentRegex();
  for (const msg of messages) {
    if (!scanSecrets(msg).ok || scRe.test(msg) || extraTokens.some((t) => msg.includes(t))) {
      return failRes('COMMIT_MSG_BLOCK', 'commit message 含密钥或自包含/额外禁用词，拒绝推送');
    }
  }

  // 4. PR 标题与正文 EGRESS + 确定性脱敏
  const rawTitle = typeof opts.title === 'string' && opts.title.trim() ? opts.title : '[dev-task] ' + branchName;
  const rawBody = buildPrBody(gate, files, opts.summary, opts.ticketId, opts.reworkCount);
  const tRes = await guardOutboundText(rawTitle, {
    egressFn: opts.egressFn, envLike, target: 'github-pr-title', purpose: 'pr', maxChars: 120, extraTokens,
  });
  const bRes = await guardOutboundText(rawBody, {
    egressFn: opts.egressFn, envLike, target: 'github-pr-body', purpose: 'pr', maxChars: 3500, extraTokens,
  });
  if (!tRes.ok || !bRes.ok) {
    return failRes('EGRESS_BLOCKED', `PR 文本外发闸门未放行（title=${tRes.code} body=${bRes.code}）`);
  }
  const cleanTitle = tRes.text;
  const cleanBody = bRes.text;
  if (!cleanTitle.trim() || [...cleanTitle].length > 120 || !cleanBody.trim() || [...cleanBody].length > 3500) {
    return failRes('EGRESS_BLOCKED', 'EGRESS 返回文本长度或内容不合规');
  }

  const ghGuardFile = typeof opts.ghGuardPath === 'string' && opts.ghGuardPath
    ? opts.ghGuardPath
    : fileURLToPath(new URL('./gh-guard.mjs', import.meta.url));
  const nodeBin = opts.nodeBin || process.execPath;
  const ghRunner = typeof opts.ghRunner === 'function'
    ? opts.ghRunner
    : (args, cwd) => {
      const r = spawnSync(nodeBin, [ghGuardFile, ...args], {
        cwd,
        shell: false,
        encoding: 'utf8',
        timeout: 120000,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
      });
      return { rc: r && typeof r.status === 'number' ? r.status : -1, stdout: String(r?.stdout || ''), stderr: String(r?.stderr || '') };
    };

  // 5. 解析目标仓默认分支
  let baseBranch = '';
  if (typeof opts.baseBranch === 'string' && opts.baseBranch.trim()) {
    baseBranch = opts.baseBranch.trim();
    if (!BASE_BRANCH_RE.test(baseBranch) || baseBranch.includes('..')) return failRes('BASE_BRANCH_INVALID', 'baseBranch 参数非法');
  } else {
    baseBranch = 'main';
    try {
      const dbR = await ghRunner(['api', 'repos/' + owner + '/' + repoName, '--jq', '.default_branch'], realDir);
      if (dbR && dbR.rc === 0) {
        const cand = String(dbR.stdout || '').trim();
        if (BASE_BRANCH_RE.test(cand) && !cand.includes('..')) baseBranch = cand;
      }
    } catch { baseBranch = 'main'; }
  }

  // 6. push（字面 URL + 显式 refs/heads/bot/<name> refspec，禁 tag 禁 force 禁 hooks）
  const pushUrl = opts.allowLocalRemote === true && typeof opts.localRemoteUrl === 'string' && opts.localRemoteUrl
    ? opts.localRemoteUrl
    : `https://github.com/${owner}/${repoName}.git`;
  const credHelper = '!' + shq(nodeBin) + ' ' + shq(ghGuardFile) + ' auth git-credential';
  const pushArgs = [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'credential.helper=',
    '-c', 'credential.https://github.com.helper=' + credHelper,
    'push', '--no-tags', pushUrl,
    `${headSha}:refs/heads/${branchName}`,
  ];
  const pushTimeoutMs = Number.isInteger(opts.pushTimeoutMs) && opts.pushTimeoutMs > 0 ? opts.pushTimeoutMs : 120000;
  const pushR = runGit(pushArgs, { GIT_TERMINAL_PROMPT: '0' }, pushTimeoutMs);
  if (pushR.rc !== 0) {
    return { ok: false, code: 'PUSH_FAILED', reason: sanitizeOutboundText(pushR.stderr || 'git push failed', { maxChars: 240 }).text };
  }

  const fullRepo = `${owner}/${repoName}`;
  const autoMergeEligible = Boolean(opts.allowAutoMerge === true && gate.gateTouched !== true);

  // 7. 查重/开 PR（均走 ghRunner 包装器）
  try {
    const listR = await ghRunner(['pr', 'list', '--repo', fullRepo, '--head', branchName, '--state', 'open', '--limit', '20', '--json', 'number,url,headRefName'], realDir);
    if (listR && listR.rc === 0) {
      let arr = null;
      try { arr = JSON.parse(String(listR.stdout || '')); } catch { arr = null; }
      if (Array.isArray(arr)) {
        const hit = arr.find((x) => x && x.headRefName === branchName && Number.isInteger(x.number) && /^https:\/\/github\.com\//.test(x.url));
        if (hit) {
          return { ok: true, status: 'published', reused: true, prUrl: hit.url, prNumber: hit.number, branch: branchName, baseBranch, headSha, autoMergeEligible };
        }
      }
    }

    const createR = await ghRunner(['pr', 'create', '--repo', fullRepo, '--base', baseBranch, '--head', branchName, '--title', cleanTitle, '--body', cleanBody], realDir);
    if (!createR || createR.rc !== 0) {
      return { ok: false, code: 'PR_CREATE_FAILED', reason: sanitizeOutboundText(createR?.stderr || 'gh pr create failed', { maxChars: 240 }).text };
    }
    const m = String(createR.stdout || '').trim().match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/);
    if (!m) return { ok: false, code: 'PR_URL_INVALID', reason: 'gh pr create 输出未含合法 PR URL' };
    const um = m[0].match(/https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!um || um[1].toLowerCase() !== owner.toLowerCase() || um[2].toLowerCase() !== repoName.toLowerCase()) {
      return { ok: false, code: 'PR_URL_INVALID', reason: '返回 PR URL 的 owner/repo 与目标仓不一致' };
    }
    return {
      ok: true, status: 'published', reused: false, prUrl: m[0], prNumber: Number(um[3]),
      branch: branchName, baseBranch, headSha, autoMergeEligible,
    };
  } catch (e) {
    return failRes('PR_CREATE_ERROR', sanitizeOutboundText(e?.message || 'gh runner exception', { maxChars: 200 }).text);
  }
}
