#!/usr/bin/env node
// apps/mcp/setup-client.mjs · 把 sofagent-team-bot MCP 一键写入本机 WorkBuddy 或 Codex 配置并做连通自检
// 令牌只经 --token-file 或 --token-env 传入（拒 --token / --token= 明文参数，防 shell 历史与进程列表泄漏）。
// 写前在 0700 备份目录留 0600 备份；目标配置文件统一 0600；合并幂等不碰其它连接器条目；永不打印令牌。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_URL = 'http://127.0.0.1:13094/mcp';
const DEFAULT_NAME = 'sofagent-team-bot';
const TOKEN_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function tomlBasicStr(s) {
  return '"' + String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + '"';
}

export function validateToken(raw) {
  const token = String(raw ?? '').trim();
  if (!token || token.length < 16 || /\s/.test(token)) {
    throw new Error('令牌无效：须为至少 16 位且不含空白字符的单行字符串');
  }
  return token;
}

export function validateMcpUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    throw new Error('MCP URL 不是合法 URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('MCP URL 协议只支持 http/https');
  if (u.username || u.password) throw new Error('MCP URL 禁止携带 userinfo（用户名或密码）');
  if (!u.hostname) throw new Error('MCP URL 缺少 hostname');
  return u.toString();
}

function normalizeUrl(url) {
  const u = new URL(url);
  u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString();
}

export function mergeWorkBuddyConfig(existingObj, { name, url, token }) {
  const base = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? structuredClone(existingObj) : {};
  const servers = base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
    ? { ...base.mcpServers } : {};
  servers[name] = {
    type: 'streamableHttp',
    url: normalizeUrl(url),
    headers: { Authorization: `Bearer ${token}` },
    timeout: 30000,
  };
  base.mcpServers = servers;
  return base;
}

const DQ = '"""';
const SQ = "'''";

function createTomlScanState() {
  return { mlString: null, inStr: null, arrDepth: 0, braceDepth: 0 };
}

function isCleanTopLevel(st) {
  return st.mlString === null && st.inStr === null && st.arrDepth === 0 && st.braceDepth === 0;
}

function splitTomlKeyParts(inner) {
  const parts = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q === '"') {
      cur += ch;
      if (ch === '\\') { cur += inner[i + 1] ?? ''; i++; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '.') { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (q !== null) return null;
  parts.push(cur.trim());
  if (parts.some((p) => !p)) return null;
  return parts.map((p) => {
    if (p.startsWith('"') && p.endsWith('"')) {
      try { return JSON.parse(p); } catch { return p.slice(1, -1); }
    }
    if (p.startsWith("'") && p.endsWith("'")) return p.slice(1, -1);
    return p;
  });
}

function parseTomlHeaderLine(line) {
  const t = line.trim();
  if (!t.startsWith('[')) return null;
  const isArrayHeader = t.startsWith('[[');
  const closeLen = isArrayHeader ? 2 : 1;
  let closePos = -1;
  let q = null;
  for (let i = isArrayHeader ? 2 : 1; i < t.length; i++) {
    const ch = t[i];
    if (q === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '"') { q = ch; continue; }
    if (ch === "'") { q = ch; continue; }
    if (ch === ']' && (!isArrayHeader || t[i + 1] === ']')) { closePos = i; break; }
  }
  if (closePos < 0) return null;
  const tail = t.slice(closePos + closeLen).trim();
  if (tail !== '' && !tail.startsWith('#')) return null;
  const inner = t.slice(isArrayHeader ? 2 : 1, closePos);
  const parts = splitTomlKeyParts(inner);
  return parts ? { parts, isArrayHeader } : null;
}

function stepTomlLine(line, st) {
  const atCleanStart = isCleanTopLevel(st);
  const header = atCleanStart ? parseTomlHeaderLine(line) : null;
  const trimmed = line.trim();
  const isStandaloneComment = trimmed.startsWith('#') || trimmed === '';

  let i = 0;
  while (i < line.length) {
    if (st.mlString) {
      const delim = st.mlString;
      if (line.startsWith(delim, i)) {
        let bs = 0;
        for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs++;
        if (!(delim === DQ && bs % 2 === 1)) {
          st.mlString = null;
          i += 3;
          continue;
        }
      }
      i++;
      continue;
    }
    if (st.inStr) {
      if (st.inStr === '"' && line[i] === '\\') { i += 2; continue; }
      if (line[i] === st.inStr) st.inStr = null;
      i++;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (ch === '"') {
      if (line.startsWith(DQ, i)) { st.mlString = DQ; i += 3; continue; }
      st.inStr = '"'; i++; continue;
    }
    if (ch === "'") {
      if (line.startsWith(SQ, i)) { st.mlString = SQ; i += 3; continue; }
      st.inStr = "'"; i++; continue;
    }
    if (ch === '[') { st.arrDepth++; i++; continue; }
    if (ch === ']') { if (st.arrDepth > 0) st.arrDepth--; i++; continue; }
    if (ch === '{') { st.braceDepth++; i++; continue; }
    if (ch === '}') { if (st.braceDepth > 0) st.braceDepth--; i++; continue; }
    i++;
  }
  if (st.inStr !== null) st.inStr = null;
  return { atCleanStart, header, isStandaloneComment };
}

export function mergeCodexToml(text, { name, url, token }) {
  const src = typeof text === 'string' ? text : '';
  const lines = src.split('\n');
  const kept = [];
  const st = createTomlScanState();
  const startMark = `# >>> ${name}`;
  const endMark = `# <<< ${name}`;
  const isTargetParts = (parts) => parts.length >= 2 && parts[0] === 'mcp_servers' && parts[1] === name;

  let skipping = false;
  let skipKind = '';
  for (const line of lines) {
    const info = stepTomlLine(line, st);
    const clean = info.atCleanStart;
    const t = line.trim();

    if (skipping) {
      if (skipKind === 'marker') {
        if (clean && info.isStandaloneComment && t === endMark) { skipping = false; continue; }
        if (clean && info.header) skipping = false;
        else continue;
      } else {
        if (clean && info.header && !isTargetParts(info.header.parts)) skipping = false;
        else continue;
      }
    }

    if (clean && info.isStandaloneComment && t === startMark) {
      skipping = true;
      skipKind = 'marker';
      continue;
    }
    if (clean && info.header && isTargetParts(info.header.parts)) {
      skipping = true;
      skipKind = 'table';
      continue;
    }
    kept.push(line);
  }

  const out = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  const block = [
    startMark,
    `[mcp_servers.${name}]`,
    `url = ${tomlBasicStr(normalizeUrl(url))}`,
    `http_headers = { "Authorization" = ${tomlBasicStr(`Bearer ${token}`)} }`,
    endMark,
  ].join('\n');
  return (out ? out + '\n\n' : '') + block + '\n';
}

export function parseSetupArgs(argv) {
  const opts = {
    client: '', url: DEFAULT_URL, tokenFile: '', tokenEnv: '', name: DEFAULT_NAME,
    configPath: '', backupDir: '', verify: true, help: false,
  };
  const seenValueFlags = new Set(['--client', '--url', '--token-file', '--token-env', '--name', '--config', '--backup-dir']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--no-verify') { opts.verify = false; continue; }
    if (a === '--token' || String(a).startsWith('--token=')) {
      throw new Error('拒绝 --token 明文参数（含 --token= 连写形式）：请改用 --token-file 或 --token-env');
    }
    if (!seenValueFlags.has(a)) {
      const flagName = String(a).split('=')[0];
      const safeName = /^--[A-Za-z][A-Za-z-]*$/.test(flagName) ? flagName : '<已隐去>';
      throw new Error(`未知参数：${safeName}（参数取值已隐去防泄密）`);
    }
    const val = argv[++i];
    if (val === undefined || val === '') throw new Error(`${a} 缺少参数值`);
    if (a === '--client') opts.client = val;
    else if (a === '--url') opts.url = val;
    else if (a === '--token-file') opts.tokenFile = val;
    else if (a === '--token-env') opts.tokenEnv = val;
    else if (a === '--name') opts.name = val;
    else if (a === '--config') opts.configPath = val;
    else if (a === '--backup-dir') opts.backupDir = val;
  }
  if (opts.help) return opts;
  if (opts.client !== 'workbuddy' && opts.client !== 'codex') {
    throw new Error('--client 只支持 workbuddy 或 codex');
  }
  if (Boolean(opts.tokenFile) === Boolean(opts.tokenEnv)) {
    throw new Error('须且只须指定一种令牌来源：--token-file <文件> 或 --token-env <环境变量名>');
  }
  if (!NAME_RE.test(opts.name)) throw new Error('--name 须为 1..64 位字母数字下划线短横线');
  opts.url = normalizeUrl(validateMcpUrl(opts.url));
  opts.token = validateToken(opts.tokenFile
    ? fs.readFileSync(path.resolve(opts.tokenFile), 'utf8')
    : (() => {
        if (!TOKEN_ENV_RE.test(opts.tokenEnv)) throw new Error('--token-env 环境变量名不合法');
        return process.env[opts.tokenEnv] || '';
      })());
  return opts;
}

async function readRpcJson(res) {
  const text = await res.text();
  const ct = String(res.headers.get('content-type') || '');
  if (ct.includes('text/event-stream')) {
    const datas = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    for (let i = datas.length - 1; i >= 0; i--) {
      try { return JSON.parse(datas[i]); } catch { /* next */ }
    }
    return null;
  }
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

export async function verifyMcpConnection(url, token, { timeoutMs = 10_000 } = {}) {
  const post = async (body) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`MCP 网关返回 HTTP ${res.status}（请检查令牌是否有效或网关可达）`);
    return readRpcJson(res);
  };
  const init = await post({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'setup-client', version: '1.0.0' } },
  });
  if (!init?.result?.protocolVersion) throw new Error('initialize 回包不是有效 MCP 响应');
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools = Array.isArray(list?.result?.tools) ? list.result.tools : null;
  if (!tools) throw new Error('tools/list 回包缺少 tools 数组');
  return { protocolVersion: String(init.result.protocolVersion), toolCount: tools.length };
}

export function applyClientSetup(opts) {
  const configPath = path.resolve(opts.configPath || (opts.client === 'workbuddy'
    ? path.join(os.homedir(), '.workbuddy', 'mcp.json')
    : path.join(os.homedir(), '.codex', 'config.toml')));
  const backupDir = path.resolve(opts.backupDir || path.join(os.homedir(), '.sofagent-client-backups'));

  const exists = fs.existsSync(configPath);
  let content = '';
  if (exists) {
    if (!fs.statSync(configPath).isFile()) throw new Error(`目标配置路径不是普通文件：${configPath}`);
    content = fs.readFileSync(configPath, 'utf8');
  }

  let nextText;
  if (opts.client === 'workbuddy') {
    let parsed = {};
    if (content.trim() !== '') {
      try { parsed = JSON.parse(content); } catch { throw new Error(`现有 WorkBuddy 配置不是合法 JSON，已中止未改原文件：${configPath}`); }
    }
    nextText = JSON.stringify(mergeWorkBuddyConfig(parsed, opts), null, 2) + '\n';
  } else {
    nextText = mergeCodexToml(content, opts);
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupDir, 0o700);

  let backupPath = null;
  if (exists) {
    backupPath = path.join(backupDir, `${path.basename(configPath)}.${Date.now()}-${process.pid}.bak`);
    fs.writeFileSync(backupPath, content, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(backupPath, 0o600);
  }

  const tmpPath = `${configPath}.tmp-setup-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, nextText, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, configPath);
    fs.chmodSync(configPath, 0o600);
  } finally {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
  return { configPath, backupPath, createdNew: !exists };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; }
}

export async function mainSetup(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseSetupArgs(argv);
  } catch (e) {
    process.stderr.write(`参数错误：${String(e?.message || e)}\n用法：node apps/mcp/setup-client.mjs --client workbuddy|codex [--url http://127.0.0.1:13094/mcp] (--token-file <路径> | --token-env <变量名>) [--name sofagent-team-bot] [--config 自定义配置路径] [--backup-dir 备份目录] [--no-verify]\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write('一键接入 Team Bot MCP（幂等合并、自动 0600 备份、写后自检，不打印令牌）。\n');
    return;
  }
  try {
    const res = applyClientSetup(opts);
    let verifyResult = null;
    let verifyError = null;
    if (opts.verify) {
      try { verifyResult = await verifyMcpConnection(opts.url, opts.token); } catch (e) { verifyError = e; }
    }
    if (verifyError) {
      const msg = String(verifyError?.message || verifyError).split(opts.token).join('[REDACTED]');
      process.stdout.write(JSON.stringify({ ok: false, configWritten: true, ...res, url: opts.url, error: msg }) + '\n');
      process.exitCode = 1;
      return;
    }
    const nextStep = opts.client === 'workbuddy'
      ? '配置已写入；如 WorkBuddy 提示信任新连接器，请在连接器管理中点「信任」后生效'
      : '配置已写入 ~/.codex/config.toml；重启或新开会话生效';
    process.stdout.write(JSON.stringify({ ok: true, ...res, url: opts.url, ...(verifyResult || {}), nextStep }) + '\n');
  } catch (e) {
    const msg = String(e?.message || e).split(opts.token).join('[REDACTED]');
    process.stderr.write(`配置写入失败：${msg}\n`);
    process.exitCode = 1;
  }
}

if (isDirectRun()) {
  await mainSetup();
}
