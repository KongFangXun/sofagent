#!/usr/bin/env node
/**
 * gh-guard.mjs · gh 守卫包装器：收紧白名单解释器解析器 + 最小凭据子进程环境 + git-credential host 校验
 * 配置路径硬编码常量，绝不从 process.argv 或 process.env 读取配置路径、真实 gh 路径或 allowedRepos。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizeOutboundText } from './outbound-guard.mjs';
import { validateBranchName } from './workspace-git.mjs';

export const DEFAULT_CONFIG_PATH = '/etc/sofagent/gh-guard.json';
const WRAPPER_SELF = fileURLToPath(import.meta.url);

const REPO_FULL_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BASE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const NUM_RE = /^\d{1,10}$/;
const PR_JSON_FIELDS = new Set(['number', 'url', 'state', 'title', 'headRefName', 'baseRefName', 'isDraft', 'mergeable', 'author', 'headRefOid', 'baseRefOid']);
const ISSUE_JSON_FIELDS = new Set(['number', 'url', 'state', 'title', 'author', 'body']);

const fail = (reason) => ({ ok: false, reason });
const ok = (argv) => ({ ok: true, argv });

function validFullRepo(s) {
  if (typeof s !== 'string' || !REPO_FULL_RE.test(s)) return false;
  const [o, r] = s.split('/');
  return Boolean(o && r && o !== '.' && o !== '..' && r !== '.' && r !== '..');
}

function canonRepo(repoArg, allowedRepos) {
  if (typeof repoArg !== 'string' || !Array.isArray(allowedRepos)) return null;
  const lower = repoArg.toLowerCase();
  const hit = allowedRepos.find((r) => typeof r === 'string' && r.toLowerCase() === lower);
  return hit || null;
}

/**
 * 通用两 token 旗标/位置参数解析：VALUE_FLAGS 值消费下一 token，BOOL_FLAGS 消费 1 token；
 * 其余以 - 开头一律拒绝；标量旗标按规范化键计次（含长短别名合并计次），默认重复 >1 即拒。
 */
function parseTokens(tokens, { valueFlags = new Map(), boolFlags = new Map(), maxPerFlag = {}, maxPositionals = 0 } = {}) {
  const flags = new Map();
  const positionals = [];
  const ordered = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('-')) {
      if (valueFlags.has(t)) {
        const canon = valueFlags.get(t);
        const arr = flags.get(canon) || [];
        const max = maxPerFlag[canon] !== undefined ? maxPerFlag[canon] : 1;
        if (arr.length >= max) return fail('旗标重复次数超限');
        if (i + 1 >= tokens.length) return fail('旗标缺少取值');
        const val = tokens[i + 1];
        arr.push(val);
        flags.set(canon, arr);
        ordered.push({ rawFlag: t, value: val, canon, isBool: false });
        i += 1;
      } else if (boolFlags.has(t)) {
        ordered.push({ rawFlag: t, canon: boolFlags.get(t), isBool: true });
      } else {
        return fail('未知或禁用旗标');
      }
    } else {
      positionals.push(t);
      if (positionals.length > maxPositionals) return fail('位置参数数量超限');
    }
  }
  return { ok: true, flags, positionals, ordered };
}

const valOf = (parsed, canon) => (parsed.flags.get(canon) || [])[0];
const listOf = (parsed, canon) => parsed.flags.get(canon) || [];

function validBaseBranch(b) {
  return typeof b === 'string' && BASE_BRANCH_RE.test(b) && !b.includes('..');
}

function validJsonFields(v, fieldSet) {
  if (typeof v !== 'string' || !v || v.length > 500) return false;
  return v.split(',').every((f) => fieldSet.has(f));
}

function evaluateApi(argv, allowedRepos) {
  const valueFlags = new Map([
    ['-X', '--method'], ['--method', '--method'],
    ['-f', '--raw-field'], ['--raw-field', '--raw-field'],
    ['-H', '--header'], ['--header', '--header'],
    ['-q', '--jq'], ['--jq', '--jq'],
  ]);
  const boolFlags = new Map([
    ['--paginate', '--paginate'], ['--slurp', '--slurp'], ['--include', '--include'],
    ['-i', '--include'], ['--silent', '--silent'],
  ]);
  const p = parseTokens(argv.slice(1), {
    valueFlags, boolFlags,
    maxPerFlag: { '--method': 1, '--jq': 1, '--header': 4, '--raw-field': 8 },
    maxPositionals: 1,
  });
  if (!p.ok) return p;
  if (p.positionals.length !== 1) return fail('api 须恰好一个 endpoint');

  const endpoint = p.positionals[0];
  const qi = endpoint.indexOf('?');
  const pathPart = qi >= 0 ? endpoint.slice(0, qi) : endpoint;
  const queryPart = qi >= 0 ? endpoint.slice(qi + 1) : null;
  if (queryPart !== null && !/^[A-Za-z0-9?=&%:._~+,\[\]-]{1,1000}$/.test(queryPart)) return fail('api query 非法');
  if (/%25/i.test(pathPart)) return fail('api path 含双重编码');
  if (!pathPart || pathPart.startsWith('/') || pathPart.includes('\\')) return fail('api path 非法');

  let rawSegs = pathPart.split('/');
  while (rawSegs.length && rawSegs[rawSegs.length - 1] === '') rawSegs.pop();
  if (!rawSegs.length) return fail('api path 为空');
  const decSegs = [];
  for (const seg of rawSegs) {
    if (!seg || seg === '.' || seg === '..') return fail('api path 含非法段');
    let dec;
    try { dec = decodeURIComponent(seg); } catch { return fail('api path 编码非法'); }
    if (!dec || dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\') || dec.includes('?') || /[\x00-\x1f]/.test(dec)) {
      return fail('api path 解码后含非法字符');
    }
    decSegs.push(dec);
  }

  const rawFields = listOf(p, '--raw-field');
  const methods = listOf(p, '--method');
  if (methods.length > 1) return fail('method 重复');
  const method = methods.length ? methods[0].toUpperCase() : (rawFields.length ? 'POST' : 'GET');
  if (method !== 'GET' && method !== 'POST') return fail('api 仅允许 GET/POST');

  for (const h of listOf(p, '--header')) {
    if (h !== 'Accept: application/vnd.github.raw' && !/^If-None-Match: [!-~]{1,300}$/.test(h)) return fail('api header 不在白名单');
  }
  const jq = valOf(p, '--jq');
  if (jq !== undefined && jq.length > 500) return fail('api jq 超长');

  const bodyRewriteMap = new Map();
  let outPath = '';
  if (decSegs.length === 1 && decSegs[0].toLowerCase() === 'user') {
    if (method !== 'GET' || rawFields.length !== 0) return fail('api user 仅允许无 -f 的 GET');
    outPath = 'user';
  } else {
    if (decSegs[0] !== 'repos') return fail('api path 须为 user 或 repos/...');
    if (decSegs.length < 3) return fail('api repo 路径不完整');
    const full = `${decSegs[1]}/${decSegs[2]}`;
    if (!canonRepo(full, allowedRepos)) return fail('api 目标仓不在 allowedRepos 内');
    const subSegs = decSegs.slice(3);
    const outSegs = [...decSegs];
    if (method === 'GET') {
      if (rawFields.length !== 0) return fail('api GET 不允许 -f 字段');
      if (subSegs.length > 0) {
        const getWl = ['issues', 'pulls', 'commits', 'contents', 'actions', 'check-runs'];
        const hitWl = getWl.find((w) => w === subSegs[0].toLowerCase());
        if (!hitWl) return fail('api GET 子路径不在白名单');
        outSegs[3] = hitWl;
      }
      if (subSegs.some((s) => s.toLowerCase() === 'secrets' || s.toLowerCase() === 'hooks')) return fail('api 禁止访问 secrets/hooks');
    } else {
      const shapeOk =
        (subSegs.length === 3 && subSegs[0] === 'issues' && NUM_RE.test(subSegs[1]) && subSegs[2] === 'comments')
        || (subSegs.length === 3 && subSegs[0] === 'pulls' && NUM_RE.test(subSegs[1]) && subSegs[2] === 'comments')
        || (subSegs.length === 5 && subSegs[0] === 'pulls' && NUM_RE.test(subSegs[1]) && subSegs[2] === 'comments' && NUM_RE.test(subSegs[3]) && subSegs[4] === 'replies');
      if (!shapeOk) return fail('api POST 子路径不在评论白名单');
      if (rawFields.length !== 1 || !rawFields[0].startsWith('body=') || rawFields[0].length > 4000) return fail('api POST 仅允许单个 body= 字段且总长 ≤4000');
      bodyRewriteMap.set(rawFields[0], 'body=' + sanitizeOutboundText(rawFields[0].slice(5), { maxChars: 3800 }).text);
    }
    outPath = outSegs.map(encodeURIComponent).join('/');
  }

  const outFlags = [];
  for (const item of p.ordered) {
    if (item.isBool) outFlags.push(item.rawFlag);
    else outFlags.push(item.rawFlag, bodyRewriteMap.has(item.value) ? bodyRewriteMap.get(item.value) : item.value);
  }
  if (method === 'POST' && !methods.length && rawFields.length) outFlags.push('--method', 'POST');
  const normEndpoint = outPath + (queryPart ? '?' + queryPart : '');
  return ok(['api', normEndpoint, ...outFlags]);
}

function evaluatePr(argv, allowedRepos) {
  const sub = argv[1];
  const rest = argv.slice(2);
  if (sub === 'create') {
    const valueFlags = new Map([
      ['--repo', '--repo'], ['-R', '--repo'],
      ['--base', '--base'], ['-B', '--base'],
      ['--head', '--head'], ['-H', '--head'],
      ['--title', '--title'], ['-t', '--title'],
      ['--body', '--body'], ['-b', '--body'],
    ]);
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: 0 });
    if (!p.ok) return p;
    const repos = listOf(p, '--repo');
    const bases = listOf(p, '--base');
    const heads = listOf(p, '--head');
    const titles = listOf(p, '--title');
    const bodies = listOf(p, '--body');
    if (repos.length !== 1 || bases.length !== 1 || heads.length !== 1 || titles.length !== 1 || bodies.length > 1) return fail('pr create 必填参数缺失或重复');
    const cr = canonRepo(repos[0], allowedRepos);
    if (!cr) return fail('pr create --repo 不在白名单');
    if (!validBaseBranch(bases[0])) return fail('pr create --base 非法');
    if (!validateBranchName(heads[0]) || heads[0].includes(':')) return fail('pr create --head 须为合法 bot/ 分支');
    if (!titles[0].trim()) return fail('pr create --title 为空');
    const cleanTitle = sanitizeOutboundText(titles[0], { maxChars: 120 }).text;
    if (!cleanTitle.trim()) return fail('pr create --title 清洗后为空');
    const cleanBody = sanitizeOutboundText(bodies[0] ?? '', { maxChars: 3500 }).text;
    return ok(['pr', 'create', '--repo', cr, '--base', bases[0], '--head', heads[0], '--title', cleanTitle, '--body', cleanBody]);
  }

  if (['view', 'diff', 'checks', 'status'].includes(sub)) {
    const valueFlags = new Map([['--repo', '--repo'], ['-R', '--repo']]);
    if (sub === 'view') valueFlags.set('--json', '--json');
    const maxPos = sub === 'status' ? 0 : 1;
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: maxPos });
    if (!p.ok) return p;
    if (listOf(p, '--repo').length !== 1) return fail('pr 子命令 --repo 必须恰 1 次');
    const cr = canonRepo(valOf(p, '--repo'), allowedRepos);
    if (!cr) return fail('pr --repo 不在白名单');
    if (p.positionals.length && !NUM_RE.test(p.positionals[0])) return fail('pr 编号非法');
    const out = ['pr', sub];
    if (p.positionals.length) out.push(p.positionals[0]);
    out.push('--repo', cr);
    if (sub === 'view' && valOf(p, '--json') !== undefined) {
      if (!validJsonFields(valOf(p, '--json'), PR_JSON_FIELDS)) return fail('pr --json 字段不在白名单');
      out.push('--json', valOf(p, '--json'));
    }
    return ok(out);
  }

  if (sub === 'list') {
    const valueFlags = new Map([
      ['--repo', '--repo'], ['-R', '--repo'], ['--head', '--head'], ['--state', '--state'], ['--limit', '--limit'], ['--json', '--json'],
    ]);
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: 0 });
    if (!p.ok) return p;
    if (listOf(p, '--repo').length !== 1) return fail('pr list --repo 必须恰 1 次');
    const cr = canonRepo(valOf(p, '--repo'), allowedRepos);
    if (!cr) return fail('pr list --repo 不在白名单');
    const out = ['pr', 'list', '--repo', cr];
    const head = valOf(p, '--head');
    if (head !== undefined) {
      if (!validateBranchName(head) || head.includes(':')) return fail('pr list --head 非法');
      out.push('--head', head);
    }
    const state = valOf(p, '--state');
    if (state !== undefined) {
      if (!['open', 'closed', 'merged', 'all'].includes(state)) return fail('pr list --state 非法');
      out.push('--state', state);
    }
    const limit = valOf(p, '--limit');
    if (limit !== undefined) {
      if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return fail('pr list --limit 非法');
      out.push('--limit', limit);
    }
    const jf = valOf(p, '--json');
    if (jf !== undefined) {
      if (!validJsonFields(jf, PR_JSON_FIELDS)) return fail('pr list --json 字段不在白名单');
      out.push('--json', jf);
    }
    return ok(out);
  }

  if (sub === 'comment') {
    const valueFlags = new Map([['--repo', '--repo'], ['-R', '--repo'], ['--body', '--body'], ['-b', '--body']]);
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: 1 });
    if (!p.ok) return p;
    if (p.positionals.length !== 1 || !NUM_RE.test(p.positionals[0])) return fail('pr comment 须 1 个 PR 编号');
    if (listOf(p, '--repo').length !== 1 || listOf(p, '--body').length !== 1) return fail('pr comment --repo/--body 必须各恰 1 次');
    const cr = canonRepo(valOf(p, '--repo'), allowedRepos);
    if (!cr) return fail('pr comment --repo 不在白名单');
    const cleanBody = sanitizeOutboundText(valOf(p, '--body'), { maxChars: 2000 }).text;
    if (!cleanBody.trim()) return fail('pr comment --body 清洗后为空');
    return ok(['pr', 'comment', p.positionals[0], '--repo', cr, '--body', cleanBody]);
  }
  return fail('禁用的 pr 子命令');
}

function evaluateIssue(argv, allowedRepos) {
  const sub = argv[1];
  const rest = argv.slice(2);
  if (sub === 'view' || sub === 'comment') {
    const valueFlags = new Map([['--repo', '--repo'], ['-R', '--repo']]);
    if (sub === 'view') valueFlags.set('--json', '--json');
    else {
      valueFlags.set('--body', '--body');
      valueFlags.set('-b', '--body');
    }
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: 1 });
    if (!p.ok) return p;
    if (p.positionals.length !== 1 || !NUM_RE.test(p.positionals[0])) return fail('issue 子命令须 1 个编号');
    if (listOf(p, '--repo').length !== 1) return fail('issue --repo 必须恰 1 次');
    const cr = canonRepo(valOf(p, '--repo'), allowedRepos);
    if (!cr) return fail('issue --repo 不在白名单');
    if (sub === 'view') {
      const jf = valOf(p, '--json');
      if (jf !== undefined && !validJsonFields(jf, ISSUE_JSON_FIELDS)) return fail('issue --json 字段不在白名单');
      return ok(['issue', 'view', p.positionals[0], '--repo', cr, ...(jf !== undefined ? ['--json', jf] : [])]);
    }
    if (listOf(p, '--body').length !== 1) return fail('issue comment --body 必须恰 1 次');
    const cleanBody = sanitizeOutboundText(valOf(p, '--body'), { maxChars: 2000 }).text;
    if (!cleanBody.trim()) return fail('issue comment --body 清洗后为空');
    return ok(['issue', 'comment', p.positionals[0], '--repo', cr, '--body', cleanBody]);
  }
  if (sub === 'list') {
    const valueFlags = new Map([
      ['--repo', '--repo'], ['-R', '--repo'], ['--limit', '--limit'], ['--state', '--state'], ['--json', '--json'],
    ]);
    const p = parseTokens(rest, { valueFlags, boolFlags: new Map(), maxPositionals: 0 });
    if (!p.ok) return p;
    if (listOf(p, '--repo').length !== 1) return fail('issue list --repo 必须恰 1 次');
    const cr = canonRepo(valOf(p, '--repo'), allowedRepos);
    if (!cr) return fail('issue list --repo 不在白名单');
    const out = ['issue', 'list', '--repo', cr];
    const limit = valOf(p, '--limit');
    if (limit !== undefined) {
      if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100) return fail('issue list --limit 非法');
      out.push('--limit', limit);
    }
    const state = valOf(p, '--state');
    if (state !== undefined) {
      if (!['open', 'closed', 'all'].includes(state)) return fail('issue list --state 非法');
      out.push('--state', state);
    }
    const jf = valOf(p, '--json');
    if (jf !== undefined) {
      if (!validJsonFields(jf, ISSUE_JSON_FIELDS)) return fail('issue list --json 字段不在白名单');
      out.push('--json', jf);
    }
    return ok(out);
  }
  return fail('禁用的 issue 子命令');
}

function evaluateRepo(argv, allowedRepos) {
  if (argv[1] !== 'view') return fail('禁用的 repo 子命令');
  const valueFlags = new Map([['--repo', '--repo'], ['-R', '--repo']]);
  const p = parseTokens(argv.slice(2), { valueFlags, boolFlags: new Map(), maxPositionals: 1 });
  if (!p.ok) return p;
  const repos = listOf(p, '--repo');
  if (repos.length > 1) return fail('repo view --repo 重复');
  if (repos.length === 1 && p.positionals.length === 0) {
    const cr = canonRepo(repos[0], allowedRepos);
    return cr ? ok(['repo', 'view', '--repo', cr]) : fail('repo view --repo 不在白名单');
  }
  if (repos.length === 0 && p.positionals.length === 1 && validFullRepo(p.positionals[0])) {
    const cr = canonRepo(p.positionals[0], allowedRepos);
    return cr ? ok(['repo', 'view', cr]) : fail('repo view 位置仓不在白名单');
  }
  return fail('repo view 参数形状非法');
}

/**
 * 纯函数：解释并规范化 gh 参数白名单。所有 reason 均为固定分类字面量（不回显用户原始输入）。
 */
export function evaluateGhArgs(argv, opts = {}) {
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 64) return fail('参数数量不在 2..64 范围');
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (typeof t !== 'string' || !t || t.length > 6000 || t.includes('\0')) return fail('参数含空串/超长/非法字符');
    const prev = argv[i - 1];
    const isBodyVal = prev === '--body' || prev === '-b' || ((prev === '-f' || prev === '--raw-field') && t.startsWith('body='));
    if (t.includes('\r') || (!isBodyVal && t.includes('\n'))) return fail('非 body 参数含换行控制字符');
    if (t.startsWith('--') && t.includes('=')) return fail('拒绝 --flag=value 连写形式');
  }
  for (const bad of ['--web', '-w', '--editor', '-e', '--help', '-h']) {
    if (argv.includes(bad)) return fail('含禁用旗标');
  }

  const allowedRepos = Array.isArray(opts.allowedRepos) ? opts.allowedRepos : [];
  if (!allowedRepos.length) return fail('allowedRepos 为空');
  const cmd = argv[0];
  const sub = argv[1];

  if (cmd === 'auth') {
    if (sub === 'git-credential') {
      if (argv.length === 2 || (argv.length === 3 && ['get', 'store', 'erase'].includes(argv[2]))) return ok(argv.slice());
      return fail('非法 auth git-credential 参数');
    }
    if (sub === 'status') {
      if (argv.length === 2 || (argv.length === 4 && argv[2] === '--hostname' && argv[3] === 'github.com')) return ok(argv.slice());
      return fail('非法 auth status 参数');
    }
    return fail('禁用的 auth 子命令');
  }
  if (cmd === 'api') return evaluateApi(argv, allowedRepos);
  if (cmd === 'pr') return evaluatePr(argv, allowedRepos);
  if (cmd === 'issue') return evaluateIssue(argv, allowedRepos);
  if (cmd === 'repo') return evaluateRepo(argv, allowedRepos);
  return fail('禁用的顶层子命令');
}

function loadAndValidateConfig(configPath) {
  const j = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (!Array.isArray(j.allowedRepos) || !j.allowedRepos.length || !j.allowedRepos.every(validFullRepo)) return null;
  if (typeof j.realGh !== 'string' || !path.isAbsolute(j.realGh) || !fs.existsSync(j.realGh) || !fs.statSync(j.realGh).isFile()) return null;
  let selfReal = '';
  let ghReal = '';
  try {
    selfReal = fs.realpathSync(WRAPPER_SELF);
    ghReal = fs.realpathSync(j.realGh);
  } catch { return null; }
  if (selfReal && ghReal === selfReal) return null;
  if (typeof j.ghConfigDir !== 'string' || !path.isAbsolute(j.ghConfigDir)) return null;
  return j;
}

/**
 * 执行守卫后的 gh：读配置 → 参数白名单 → auth git-credential 校验 protocol=https & host=github.com → 最小 env spawn。
 * CLI 拒绝退出码 64；子进程异常/超时返回 1；否则透传子进程退出码。
 */
export function runGuardedGh(argv, opts = {}) {
  const configPath = typeof opts.configPath === 'string' && opts.configPath ? opts.configPath : DEFAULT_CONFIG_PATH;
  let cfg = null;
  try {
    cfg = loadAndValidateConfig(configPath);
  } catch {
    cfg = null;
  }
  if (!cfg) {
    process.stderr.write('gh-guard config invalid\n');
    return { status: 64 };
  }
  const ev = evaluateGhArgs(argv, { allowedRepos: cfg.allowedRepos });
  if (!ev.ok) {
    process.stderr.write('gh-guard rejected: ' + ev.reason + '\n');
    return { status: 64 };
  }

  const childEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: cfg.homeDir || '/root',
    GH_CONFIG_DIR: cfg.ghConfigDir || '/root/.config/gh-agent',
    GIT_TERMINAL_PROMPT: '0',
    GH_PAGER: 'cat',
    PAGER: 'cat',
    LANG: 'C.UTF-8',
  };
  const realBin = cfg.realGh || '/usr/local/bin/gh';
  const execImpl = typeof opts.execImpl === 'function' ? opts.execImpl : spawnSync;
  const isCred = ev.argv[0] === 'auth' && ev.argv[1] === 'git-credential';

  let spawnOpts = {
    shell: false,
    timeout: 120000,
    killSignal: 'SIGKILL',
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
  };
  if (isCred) {
    let stdinText = '';
    if (typeof opts.stdinText === 'string') {
      stdinText = opts.stdinText;
    } else {
      try { stdinText = fs.readFileSync(0, 'utf8'); } catch { stdinText = ''; }
    }
    const kv = {};
    for (const line of stdinText.split('\n')) {
      const ln = line.replace(/\r$/, '');
      const eq = ln.indexOf('=');
      if (eq <= 0) continue;
      kv[ln.slice(0, eq)] = ln.slice(eq + 1);
    }
    if (kv.protocol !== 'https' || kv.host !== 'github.com') {
      process.stderr.write('gh-guard rejected: credential host or protocol not allowed\n');
      return { status: 64 };
    }
    spawnOpts = { ...spawnOpts, input: stdinText, stdio: ['pipe', 'inherit', 'inherit'] };
  } else {
    spawnOpts = { ...spawnOpts, stdio: ['ignore', 'inherit', 'inherit'] };
  }

  let r;
  try {
    r = execImpl(realBin, ev.argv, spawnOpts);
  } catch {
    r = null;
  }
  if (!r || r.error || r.signal || typeof r.status !== 'number') {
    process.stderr.write('gh-guard exec failed or timed out\n');
    return { status: 1 };
  }
  return { status: r.status };
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(WRAPPER_SELF);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const r = runGuardedGh(process.argv.slice(2), {});
  process.exitCode = r.status;
}
