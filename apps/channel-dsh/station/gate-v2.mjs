/**
 * gate-v2.mjs · 门禁精准度 v2 底层纯扫描与映射模块
 * 只含纯逻辑与只读文件/git 辅助，不 import 其他本批 station 模块（保证单向依赖、无循环）。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 纯文档/媒体扩展名候选（.txt/.csv 已收紧为代码路径；图片仍须魔数匹配） */
export const DOC_ONLY_SAFE_EXTS = new Set(['.md', '.png', '.jpg', '.jpeg', '.webp', '.gif']);

const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.woff', '.woff2', '.zip', '.gz', '.sqlite']);
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

// 仓自包含 14 项禁用正则：全部用分段拼接构造，避免模块源码自身出现连续禁用字面量
const SELF_CONTAINMENT_PARTS = [
  'PLA' + 'N/',
  'LED' + 'GER/[A-Z]',
  'DECI' + 'SIONS',
  'CONVER' + 'GENCE',
  'RELEASE-' + 'SOP',
  '蒸' + '馏/',
  '/Us' + 'ers/',
  '\\.' + '\\.' + '/STAND' + 'ARD',
  '容器台' + '账',
  '容器纪' + '律',
  'RP-0' + '[0-9]',
  'S1M-' + 'INSTRUCT',
  'PLA' + 'N §',
  'LED' + 'GER §',
];
const SELF_CONTAINMENT_SOURCE = SELF_CONTAINMENT_PARTS.join('|');

/** 每次返回全新正则实例，避免跨调用共享状态 */
export function buildSelfContainmentRegex() {
  return new RegExp(SELF_CONTAINMENT_SOURCE);
}

const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const TOKEN_PREFIX_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,})\b/;
const KV_SECRET_SOURCE = '\\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY)[A-Za-z0-9_]*)\\s*=\\s*[\'"]?([A-Za-z0-9_\\-+/=]{24,})[\'"]?';

/** 扫描疑似密钥/私钥：findings 只含 type 与 1-based line，绝不带密钥原文 */
export function scanSecrets(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s) return { ok: true, findings: [] };
  const findings = [];
  const seen = new Set();
  const push = (type, line) => {
    const k = `${type}:${line}`;
    if (seen.has(k) || findings.length >= 200) return;
    seen.add(k);
    findings.push({ type, line });
  };
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (PEM_RE.test(ln)) push('private_key', i + 1);
    if (TOKEN_PREFIX_RE.test(ln)) push('token_prefix', i + 1);
    const kvRe = new RegExp(KV_SECRET_SOURCE, 'gi');
    let m;
    while ((m = kvRe.exec(ln)) !== null) {
      const v = m[2] || '';
      if (/(example|dummy|placeholder|redacted|process\.env)/iu.test(v)) continue;
      if (/^(.)\1+$/u.test(v)) continue;
      if (!(/[A-Za-z]/.test(v) && /\d/.test(v))) continue;
      push('kv_secret', i + 1);
    }
  }
  return { ok: findings.length === 0, findings };
}

/** 自包含扫描：14 项禁用正则（rule 为 1..14 序号）+ extraTokens 字面量子串 */
export function scanSelfContainment(relPath, content, extraTokens = []) {
  const text = typeof content === 'string' ? content : '';
  const findings = [];
  if (!text) return { ok: true, findings };
  const lines = text.split('\n');
  for (let r = 0; r < SELF_CONTAINMENT_PARTS.length; r++) {
    const one = new RegExp(SELF_CONTAINMENT_PARTS[r]);
    for (let i = 0; i < lines.length; i++) {
      if (one.test(lines[i])) {
        findings.push({ rule: r + 1, line: i + 1 });
        break;
      }
    }
  }
  const toks = Array.isArray(extraTokens) ? extraTokens : [];
  for (const tok of toks) {
    if (typeof tok !== 'string' || tok.length < 4) continue;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(tok)) {
        findings.push({ rule: 'extra', line: i + 1 });
        break;
      }
    }
  }
  return { ok: findings.length === 0, findings };
}

/** 提取合并冲突标记行号：.md 只查 <<<<<<< 与 >>>>>>>（避开 setext ======= 标题下划线） */
export function extractConflictLines(text, relPath = '') {
  if (typeof text !== 'string' || text.length > MAX_SCAN_BYTES) return [];
  const rel = typeof relPath === 'string' ? relPath : '';
  if (BINARY_EXTS.has(path.extname(rel).toLowerCase())) return [];
  const isMd = rel.toLowerCase().endsWith('.md');
  const re = isMd ? /^(?:<<<<<<<|>>>>>>>)(?:\s|$)/ : /^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/;
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) out.push(i + 1);
  }
  return out;
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 规整 git 输出的相对路径：拒绝绝对路径、.. 段、空段与 NUL；允许反斜杠/换行/Tab/中文等原串文件名 */
function normalizeRelPath(p) {
  if (typeof p !== 'string' || !p) return null;
  if (p.includes('\0') || p.startsWith('/')) return null;
  const q = p.replace(/^(?:\.\/)+/, '');
  if (!q || q.startsWith('/')) return null;
  const segs = q.split('/');
  if (segs.some((s) => s === '..' || s === '')) return null;
  return q;
}

const toStr = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v ?? ''));
const toBuf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : String(v ?? ''), 'utf8'));
const isSha40 = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v);

/** 图片魔数 + 标准尾标严格校验（拒绝尾接脚本、缺尾标、RIFF 长度不符） */
export function computeDocSafe(relPath, buf) {
  const ext = path.extname(typeof relPath === 'string' ? relPath : '').toLowerCase();
  if (ext === '.md') return buf !== null && buf !== undefined && (Buffer.isBuffer(buf) || typeof buf === 'string');
  if (!Buffer.isBuffer(buf)) return false;
  if (ext === '.png') {
    return buf.length >= 20
      && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      && buf.subarray(buf.length - 12).toString('hex') === '0000000049454e44ae426082';
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf.length >= 5
      && buf.subarray(0, 3).toString('hex') === 'ffd8ff'
      && buf.subarray(buf.length - 2).toString('hex') === 'ffd9';
  }
  if (ext === '.gif') {
    return buf.length >= 8
      && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')
      && buf.subarray(buf.length - 2).toString('hex') === '003b';
  }
  if (ext === '.webp') {
    return buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP'
      && buf.readUInt32LE(4) === buf.length - 8;
  }
  return false;
}

/** 兼容旧签名的 isDocSafe 包装：统一委托 computeDocSafe */
export function computeIsDocSafe(relPath, content, unreadable, deleted) {
  if (unreadable || deleted || content === null || content === undefined) return false;
  const buf = Buffer.isBuffer(content) ? content : (typeof content === 'string' ? Buffer.from(content, 'utf8') : null);
  return computeDocSafe(relPath, buf);
}

/**
 * 检查索引 assume-unchanged（小写 tag 如 h）/ skip-worktree（S）隐藏位。
 * 支持 checkIndexHiddenFlags(gitRunner, dir) 或 (dir, gitRunner)；正常大写 H 不算隐藏位。
 */
export function checkIndexHiddenFlags(g, dir) {
  let runner = g;
  let cwd = dir;
  if (typeof g === 'string' && typeof dir === 'function') { runner = dir; cwd = g; }
  if (typeof runner !== 'function' || typeof cwd !== 'string' || !cwd) {
    return { ok: false, reason: '缺少 gitRunner 或 dir' };
  }
  const r = runner(['ls-files', '-v', '-z'], cwd);
  if (!r || r.rc !== 0) return { ok: false, reason: 'git ls-files -v -z 执行失败' };
  const raw = toStr(r.stdout);
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tag = entry.slice(0, 1);
    if (tag === 'S' || /^[a-z]$/.test(tag)) {
      return { ok: false, hiddenPath: entry.slice(2), reason: '索引存在 assume-unchanged/skip-worktree 隐藏位' };
    }
  }
  return { ok: true };
}

/**
 * 统一提交树收集（runHardGate L0 与 publishPullRequest 共用同一实现）：
 * 严格从 git 对象库读取 baseSha..headSha 的非删除 blob，绝不读工作区文件正文。
 */
export function collectCommittedChanges(dir, baseSha, headSha, gitRunner) {
  if (typeof dir !== 'string' || !dir || typeof gitRunner !== 'function' || !isSha40(baseSha) || !isSha40(headSha)) {
    return { ok: false, reason: 'dir/gitRunner/baseSha/headSha 参数非法' };
  }
  let topReal = null;
  let dirReal = null;
  try {
    dirReal = fs.realpathSync(dir);
    if (!fs.statSync(dirReal).isDirectory()) return { ok: false, reason: 'dir 非目录' };
  } catch {
    return { ok: false, reason: 'dir 不存在或不可访问' };
  }
  const topR = gitRunner(['rev-parse', '--show-toplevel'], dirReal);
  if (!topR || topR.rc !== 0 || !toStr(topR.stdout).trim()) return { ok: false, reason: 'dir 非 git 工作区' };
  try { topReal = fs.realpathSync(toStr(topR.stdout).trim()); } catch { return { ok: false, reason: 'git toplevel 不可解析' }; }
  const gitCwd = topReal;

  const diffR = gitRunner(['diff', '--name-status', '-z', '--no-renames', `${baseSha}..${headSha}`], gitCwd);
  if (!diffR || diffR.rc !== 0) return { ok: false, reason: 'git diff --name-status 读取失败' };
  const lsR = gitRunner(['ls-tree', '-r', '-z', '--full-tree', headSha], gitCwd);
  if (!lsR || lsR.rc !== 0) return { ok: false, reason: 'git ls-tree 读取失败' };

  const treeMap = new Map();
  for (const entry of toStr(lsR.stdout).split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab <= 0) return { ok: false, reason: 'ls-tree 条目缺少 Tab 分隔' };
    const meta = entry.slice(0, tab).split(' ');
    const p = entry.slice(tab + 1);
    if (meta.length < 3 || !meta[0] || !meta[1] || !meta[2]) return { ok: false, reason: 'ls-tree meta 解析失败' };
    treeMap.set(p, { mode: meta[0], type: meta[1], oid: meta[2] });
  }

  const rawDiff = toStr(diffR.stdout);
  const tokens = rawDiff ? rawDiff.split('\0') : [];
  if (tokens.length && tokens[tokens.length - 1] === '') tokens.pop();
  if (tokens.length % 2 !== 0) return { ok: false, reason: 'diff --name-status -z token 数为奇数' };

  const files = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i];
    const p = tokens[i + 1];
    if (!['A', 'M', 'D', 'T'].includes(status)) return { ok: false, reason: `不支持的改动状态：${String(status).slice(0, 8)}` };
    const norm = normalizeRelPath(p);
    if (!norm || norm !== p) return { ok: false, reason: '改动路径非法或越界' };
    const absPath = path.join(topReal, p);
    const relToDir = path.relative(dirReal, absPath).split(path.sep).join('/');
    if (relToDir.startsWith('..') || path.isAbsolute(relToDir)) return { ok: false, reason: '改动路径不在目标目录内' };

    if (status === 'D') {
      if (treeMap.has(p)) return { ok: false, reason: '删除状态与 ls-tree 仍存在不一致' };
      files.push({ path: relToDir, absPath, content: null, contentBuf: null, deleted: true, isDocSafe: false, status });
      continue;
    }

    const info = treeMap.get(p);
    if (!info || info.type !== 'blob' || (info.mode !== '100644' && info.mode !== '100755')) {
      return { ok: false, reason: '非普通 blob 文件（软链接/gitlink 等）拒绝扫描' };
    }
    const sizeR = gitRunner(['cat-file', '-s', info.oid], gitCwd);
    if (!sizeR || sizeR.rc !== 0 || !/^\d+$/.test(toStr(sizeR.stdout).trim())) {
      return { ok: false, reason: 'git cat-file -s 读取大小失败' };
    }
    const size = Number(toStr(sizeR.stdout).trim());
    if (!Number.isSafeInteger(size) || size > MAX_SCAN_BYTES) return { ok: false, reason: '文件超过 2MB 扫描上限' };

    const blobR = gitRunner(['cat-file', 'blob', info.oid], gitCwd, undefined, undefined, 'buffer');
    if (!blobR || blobR.rc !== 0) return { ok: false, reason: 'git cat-file blob 读取失败' };
    const contentBuf = toBuf(blobR.stdout);
    if (contentBuf.length !== size) return { ok: false, reason: 'blob 实际字节数与 size 不符' };

    files.push({
      path: relToDir,
      absPath,
      content: contentBuf.toString('utf8'),
      contentBuf,
      deleted: false,
      status,
      isDocSafe: computeDocSafe(relToDir, contentBuf),
    });
  }
  return { ok: true, files };
}

/**
 * 收集 committed(baseSha..HEAD) + 未提交 + 已暂存 + 未跟踪改动文件并合并去重（全部 -z）。
 * 任一已执行 git 命令 rc!=0、索引隐藏位、软链/非普通文件/超 2MB 均 fail-closed 返回 ok:false。
 */
export function collectChangedFiles(dir, baseSha, gitRunner) {
  let stDir = null;
  try { stDir = typeof dir === 'string' && dir ? fs.statSync(dir) : null; } catch { stDir = null; }
  if (typeof dir !== 'string' || !dir || !stDir || !stDir.isDirectory() || typeof gitRunner !== 'function') {
    return { ok: false, files: [], statusBefore: '', reason: 'dir 非有效目录或缺少 gitRunner' };
  }
  const topR = gitRunner(['rev-parse', '--show-toplevel'], dir);
  if (!topR || topR.rc !== 0 || !toStr(topR.stdout).trim()) {
    return { ok: false, files: [], statusBefore: '', reason: 'dir 非 git 工作区' };
  }
  const topReal = fs.realpathSync(toStr(topR.stdout).trim());
  const dirReal = fs.realpathSync(dir);
  const gitCwd = topReal;

  const stBefore = gitRunner(['status', '--porcelain=v1', '--untracked-files=all'], gitCwd);
  const statusBefore = stBefore && stBefore.rc === 0 ? toStr(stBefore.stdout) : '';

  const paths = new Set();
  let invalidPath = false;
  const absorb = (res) => {
    if (!res || res.rc !== 0) return false;
    const raw = toStr(res.stdout);
    if (!raw) return true;
    const parts = raw.split('\0');
    if (parts[parts.length - 1] === '') parts.pop();
    for (const part of parts) {
      const norm = normalizeRelPath(part);
      if (!norm) invalidPath = true;
      else paths.add(norm);
    }
    return true;
  };

  let committedOk = true;
  if (typeof baseSha === 'string' && /^[0-9a-f]{40}$/iu.test(baseSha)) {
    committedOk = absorb(gitRunner(['diff', '--name-only', '-z', '--no-renames', `${baseSha}..HEAD`], gitCwd));
  }
  const hasHeadR = gitRunner(['rev-parse', '--verify', 'HEAD'], gitCwd);
  const unstagedOk = hasHeadR && hasHeadR.rc === 0
    ? absorb(gitRunner(['diff', '--name-only', '-z', '--no-renames', 'HEAD'], gitCwd))
    : true;
  const stagedOk = absorb(gitRunner(['diff', '--cached', '--name-only', '-z', '--no-renames'], gitCwd));
  const untrackedOk = absorb(gitRunner(['ls-files', '--others', '--exclude-standard', '-z'], gitCwd));
  const flagsR = checkIndexHiddenFlags(gitRunner, gitCwd);
  if (!committedOk || !unstagedOk || !stagedOk || !untrackedOk || !flagsR.ok || invalidPath) {
    return { ok: false, files: [], statusBefore, reason: !flagsR.ok ? (flagsR.reason || '索引隐藏位检查失败') : 'git diff/ls-files 读取失败或路径非法（fail-closed）' };
  }

  const files = [];
  let badReason = '';
  for (const topRel of [...paths].sort()) {
    const resolved = path.resolve(topReal, topRel);
    if (!resolved.startsWith(topReal + path.sep) || (resolved !== dirReal && !resolved.startsWith(dirReal + path.sep))) continue;
    const absPath = resolved;
    const relToDir = path.relative(dirReal, absPath).split(path.sep).join('/');
    let content = null;
    let contentBuf = null;
    let unreadable = false;
    let deleted = false;
    try {
      const lst = fs.lstatSync(absPath);
      if (!lst.isFile() || lst.isSymbolicLink()) {
        unreadable = true;
        if (!badReason) badReason = `存在软链接或非普通文件改动：${relToDir}`;
      } else if (lst.size > MAX_SCAN_BYTES) {
        unreadable = true;
        if (!badReason) badReason = `文件超过 2MB 扫描上限：${relToDir}`;
      } else {
        contentBuf = fs.readFileSync(absPath);
        if (contentBuf.length > MAX_SCAN_BYTES) {
          unreadable = true;
          contentBuf = null;
          if (!badReason) badReason = `文件超过 2MB 扫描上限：${relToDir}`;
        } else {
          content = contentBuf.toString('utf8');
        }
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        deleted = true;
      } else {
        unreadable = true;
        if (!badReason) badReason = `文件不可读：${relToDir}`;
      }
    }
    const isDocSafe = computeDocSafe(relToDir, contentBuf);
    files.push({ path: relToDir, absPath, content, contentBuf, unreadable, isDocSafe, ...(deleted ? { deleted: true } : {}) });
  }
  if (badReason) return { ok: false, files, statusBefore, reason: badReason };
  return { ok: true, files, statusBefore };
}

/** 分类改动：纯文档、配置/依赖、门禁路径与门禁执行测试 */
export function classifyChanges(files, objectType) {
  const list = (Array.isArray(files) ? files : []).filter((f) => {
    const p = typeof f === 'string' ? f : f && f.path;
    return typeof p === 'string' && p.length > 0 && p !== '.git' && !p.startsWith('.git/');
  });
  const relOf = (f) => (typeof f === 'string' ? f : f.path).replace(/^(?:\.\/)+/, '');
  const isOneDocSafe = (f) => {
    if (typeof f === 'string') return path.extname(f).toLowerCase() === '.md';
    if (f.isDocSafe !== undefined) return f.isDocSafe === true;
    return path.extname(String(f.path || '')).toLowerCase() === '.md';
  };
  const nonDocFiles = list.filter((f) => !DOC_ONLY_SAFE_EXTS.has(path.extname(relOf(f)).toLowerCase()));
  const docOnly = list.length > 0 && list.every(isOneDocSafe);

  const configNames = new Set([
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'uv.lock',
    'poetry.lock', 'pyproject.toml', 'Makefile', 'Dockerfile', 'setup.py', 'setup.cfg',
  ]);
  let touchesConfigOrDeps = false;
  let touchesGatePath = false;
  for (const f of list) {
    const p = relOf(f);
    const base = path.basename(p);
    const ext = path.extname(p).toLowerCase();
    if (
      configNames.has(base)
      || /^requirements.*\.txt$/iu.test(base)
      || /^tsconfig.*\.json$/iu.test(base)
      || p.startsWith('.github/')
      || p.startsWith('.gitlab/')
      || p.startsWith('scripts/')
      || ext === '.yaml' || ext === '.yml' || ext === '.toml'
      || (!base.includes('.') && !/^LICENSE/iu.test(base))
    ) touchesConfigOrDeps = true;
    if (
      p.startsWith('.github/workflows/')
      || p.startsWith('.githooks/')
      || base === 'gate-profiles.json'
      || p === 'apps/channel-dsh/src/ledger-bridge.mjs'
      || (p.startsWith('apps/channel-dsh/station/') && ext === '.mjs')
    ) touchesGatePath = true;
  }
  return { docOnly, touchesConfigOrDeps, touchesGatePath, nonDocFiles };
}

/** 被执行命令的脚本参数是否与改动文件路径精确一致（防 worker 篡改裁判测试） */
export function touchesExecutedTests(files, specs) {
  const changed = new Set();
  for (const f of Array.isArray(files) ? files : []) {
    const raw = typeof f === 'string' ? f : f && f.path;
    if (typeof raw === 'string' && raw) changed.add(raw.replace(/^(?:\.\/)+/, ''));
  }
  for (const spec of Array.isArray(specs) ? specs : []) {
    const cmdArr = Array.isArray(spec?.cmd) ? spec.cmd : [];
    for (const tok of cmdArr) {
      if (typeof tok !== 'string' || !tok || tok.startsWith('-')) continue;
      if (!/\.(?:mjs|js|cjs|py)$/iu.test(tok)) continue;
      if (changed.has(tok.replace(/^(?:\.\/)+/, ''))) return true;
    }
  }
  return false;
}

/** 按改动文件映射模块测试；未映射或映射为空一律回落全量核心命令 */
export function selectModuleCommands(changedPaths, moduleTests, fullCommands) {
  if (!isPlainObject(moduleTests) || !Array.isArray(fullCommands) || fullCommands.length === 0) {
    return { mode: 'full', commands: Array.isArray(fullCommands) ? fullCommands : [], unmapped: [] };
  }
  const keys = Object.keys(moduleTests).filter((k) => (
    typeof k === 'string'
    && k.length > 0
    && !k.startsWith('/')
    && !k.includes('\0')
    && !k.split('/').includes('..')
    && Array.isArray(moduleTests[k])
    && moduleTests[k].every((c) => Array.isArray(c))
  )).sort();

  const unmapped = [];
  const picked = [];
  const seenCmd = new Set();
  for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
    if (typeof raw !== 'string' || !raw) continue;
    const p = raw.replace(/^(?:\.\/)+/, '');
    if (DOC_ONLY_SAFE_EXTS.has(path.extname(p).toLowerCase())) continue;
    const hitKeys = keys.filter((k) => (k.endsWith('/') ? p.startsWith(k) : p === k));
    if (!hitKeys.length) {
      unmapped.push(p);
      continue;
    }
    for (const k of hitKeys) {
      for (const cmd of moduleTests[k]) {
        const key = JSON.stringify(cmd);
        if (seenCmd.has(key)) continue;
        seenCmd.add(key);
        picked.push([...cmd]);
      }
    }
  }
  if (unmapped.length > 0 || picked.length === 0) {
    return { mode: 'full_fallback', commands: fullCommands.map((c) => (Array.isArray(c) ? [...c] : c)), unmapped };
  }
  return { mode: 'module', commands: picked, unmapped: [] };
}
