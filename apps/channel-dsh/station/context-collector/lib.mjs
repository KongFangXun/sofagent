/**
 * lib.mjs · 个人上下文采集器核心纯函数与本地采集逻辑
 * 边界：纯本地文件 I/O；本模块不发网络请求、不调模型。白名单外路径一律拒读。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_CONFIG = Object.freeze({
  allowedRoots: Object.freeze([]),
  sessionRoots: Object.freeze([]),
  memoryRoots: Object.freeze([]),
  stagingDir: '',
  cursorPath: '',
  maxChunkBytes: 2 * 1024 * 1024,
  source: 'workbuddy',
  push: null,
});

export const DEFAULT_MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_ALLOWED_CHUNK_BYTES = 64 * 1024 * 1024;
export const FINGERPRINT_KEEP = 500;
export const REDACTED_VALUE = '[REDACTED]';
export const ATTACHMENT_PLACEHOLDER = '[attachment omitted]';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isAbsoluteString(v) {
  return typeof v === 'string' && v.length > 0 && path.isAbsolute(v);
}

function normalizeAbsDirList(list, field, { nonEmpty = false } = {}) {
  if (list === undefined && !nonEmpty) return [];
  if (!Array.isArray(list)) throw new Error(`config.${field} 须为绝对路径数组`);
  if (nonEmpty && list.length === 0) throw new Error(`config.${field} 不得为空数组`);
  return list.map((item) => {
    if (!isAbsoluteString(item)) throw new Error(`config.${field} 每项须为绝对路径`);
    return path.resolve(item);
  });
}

/** 校验并归一化采集配置；非法即抛 Error。绝不接受 Hook 直调外部 URL。 */
export function validateConfig(cfg) {
  if (!isPlainObject(cfg)) throw new Error('config 须为 JSON 对象');
  const allowedRoots = normalizeAbsDirList(cfg.allowedRoots, 'allowedRoots', { nonEmpty: true });
  const sessionRoots = normalizeAbsDirList(cfg.sessionRoots, 'sessionRoots');
  const memoryRoots = normalizeAbsDirList(cfg.memoryRoots, 'memoryRoots');
  if (!isAbsoluteString(cfg.stagingDir)) throw new Error('config.stagingDir 须为绝对路径');
  const stagingDir = path.resolve(cfg.stagingDir);
  let cursorPath = cfg.cursorPath;
  if (cursorPath === undefined || cursorPath === '') cursorPath = path.join(stagingDir, 'cursors', 'collector-cursor.json');
  if (!isAbsoluteString(cursorPath)) throw new Error('config.cursorPath 须为绝对路径');

  let maxChunkBytes = cfg.maxChunkBytes;
  if (maxChunkBytes === undefined || maxChunkBytes === null) maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES;
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0 || maxChunkBytes > MAX_ALLOWED_CHUNK_BYTES) {
    throw new Error(`config.maxChunkBytes 须为 1..${MAX_ALLOWED_CHUNK_BYTES} 的整数`);
  }
  if (cfg.hookUrl || cfg.webhookUrl) throw new Error('配置不允许 Hook 直调外部 URL');

  const push = validatePushConfig(cfg.push);
  return {
    ...DEFAULT_CONFIG,
    allowedRoots,
    sessionRoots,
    memoryRoots,
    stagingDir,
    cursorPath: path.resolve(cursorPath),
    maxChunkBytes,
    source: cfg.source === 'generic' ? 'generic' : 'workbuddy',
    push,
  };
}

/** 校验可选 push 配置：仅 http:// 且回环或显式 allowHosts 内网主机。 */
export function validatePushConfig(push) {
  if (push === undefined || push === null) return null;
  if (!isPlainObject(push)) throw new Error('config.push 须为对象');
  if (!push.url || typeof push.url !== 'string') throw new Error('config.push.url 必填');
  let u;
  try {
    u = new URL(push.url);
  } catch {
    throw new Error('config.push.url 不是合法 URL');
  }
  if (u.protocol !== 'http:') throw new Error('push.url 仅允许 http://');
  const allowHosts = Array.isArray(push.allowHosts)
    ? push.allowHosts.filter((h) => typeof h === 'string' && h.length > 0)
    : [];
  const hostOk = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || allowHosts.includes(u.hostname);
  if (!hostOk) throw new Error('push.url hostname 非回环且不在 push.allowHosts 白名单内');
  if (push.tokenEnv !== undefined && (typeof push.tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(push.tokenEnv))) {
    throw new Error('push.tokenEnv 须为合法环境变量名');
  }
  const timeoutMs = push.timeoutMs === undefined ? 5000 : Number(push.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) {
    throw new Error('push.timeoutMs 须在 100..60000 毫秒之间');
  }
  return { url: u.toString(), tokenEnv: push.tokenEnv || 'PUSH_TOKEN_ENV', timeoutMs, allowHosts };
}

/** 返回 target 落在 root 目录前缀边界内的相对路径；不在则返回 null。 */
export function relativeInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return rel;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** 判断真实路径（解 symlink 后）是否位于任一 allowedRoot 内；不存在或不可解析返回 false。 */
export function isWithinAllowedRoots(targetPath, allowedRoots) {
  if (typeof targetPath !== 'string' || !targetPath || !Array.isArray(allowedRoots)) return false;
  const real = safeRealpath(targetPath);
  if (!real) return false;
  for (const root of allowedRoots) {
    if (!isAbsoluteString(root)) continue;
    const realRoot = safeRealpath(root) || path.resolve(root);
    if (relativeInside(realRoot, real) !== null) return true;
  }
  return false;
}

/** 白名单过滤：返回 { allowed, rejected }；仅 allowed 里的真实文件允许读取。 */
export function filterByWhitelist(paths, allowedRoots) {
  const allowed = [];
  const rejected = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    if (isWithinAllowedRoots(p, allowedRoots)) allowed.push(safeRealpath(p));
    else rejected.push(typeof p === 'string' ? p : String(p));
  }
  return { allowed: [...new Set(allowed)], rejected };
}

function stripBase64DataUrls(text) {
  return String(text).replace(/data:[A-Za-z0-9/+.-]+;base64,[A-Za-z0-9+/=\r\n]{120,}/g, ATTACHMENT_PLACEHOLDER);
}

function summarizeValue(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') {
    const clean = stripBase64DataUrls(v);
    return clean.length > 2000 ? clean.slice(0, 2000) + '…[truncated]' : clean;
  }
  if (typeof v !== 'object') return v;
  if (depth >= 4) return '[nested object]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => summarizeValue(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v).slice(0, 50)) {
    if (/base64|image|blob/i.test(k) && typeof val === 'string' && val.length > 200) out[k] = ATTACHMENT_PLACEHOLDER;
    else out[k] = summarizeValue(val, depth + 1);
  }
  return out;
}

function isImageBlock(block) {
  if (!isPlainObject(block)) return false;
  const t = String(block.type || '').toLowerCase();
  if (t === 'image' || t === 'image_url' || t === 'input_image' || t === 'base64') return true;
  if (isPlainObject(block.source) && block.source.type === 'base64') return true;
  if (typeof block.data === 'string' && block.data.length > 200) return true;
  if (typeof block.text === 'string' && /^data:[^;]+;base64,/i.test(block.text.slice(0, 64))) return true;
  return false;
}

function extractPlainText(content) {
  if (typeof content === 'string') return stripBase64DataUrls(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const b of content) {
    if (typeof b === 'string') parts.push(stripBase64DataUrls(b));
    else if (isImageBlock(b)) parts.push(ATTACHMENT_PLACEHOLDER);
    else if (isPlainObject(b) && typeof b.text === 'string') parts.push(stripBase64DataUrls(b.text));
  }
  return parts.filter(Boolean).join('\n');
}

/** 从单条已解析 JSONL 记录提取可能的 sessionId。 */
export function extractSessionId(rec) {
  if (!isPlainObject(rec)) return null;
  for (const k of ['sessionId', 'session_id', 'conversationId', 'conversation_id']) {
    if (typeof rec[k] === 'string' && rec[k]) return rec[k];
  }
  for (const wrap of ['message', 'payload', 'data']) {
    if (isPlainObject(rec[wrap])) {
      for (const k of ['sessionId', 'session_id']) {
        if (typeof rec[wrap][k] === 'string' && rec[wrap][k]) return rec[wrap][k];
      }
    }
  }
  return null;
}

/**
 * 宽容 JSONL 解析器：兼容 WorkBuddy / CodeBuddy / 类 Claude Code 多种结构。
 * 返回 { messages, badLines }；messages 元素为 { seq, role, kind, text, toolName?, rawBytes }。
 */
export function extractSessionMessages(text) {
  const lines = String(text ?? '').split('\n');
  const messages = [];
  let badLines = 0;
  const pushItem = (role, kind, itemText, rawBytes, toolName) => {
    if (!itemText) return;
    const item = { seq: messages.length + 1, role, kind, text: itemText, rawBytes };
    if (toolName) item.toolName = String(toolName);
    messages.push(item);
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      badLines++;
      continue;
    }
    if (!isPlainObject(rec)) continue;
    const rawBytes = Buffer.byteLength(line, 'utf8');

    let inner = rec;
    for (const wrap of ['message', 'payload', 'data']) {
      if (isPlainObject(rec[wrap]) && (rec[wrap].content !== undefined || rec[wrap].role)) {
        inner = rec[wrap];
        break;
      }
    }
    const outerType = typeof rec.type === 'string' ? rec.type : '';
    const role = String(inner.role || rec.role || outerType || 'unknown');
    const content = inner.content !== undefined ? inner.content : rec.content;

    // 工具调用顶层简式记录（无 content 数组包裹）
    if (outerType === 'tool_use' || rec.kind === 'tool_use') {
      const input = rec.input ?? rec.tool_input ?? rec.arguments ?? {};
      const name = rec.toolName || rec.tool_name || rec.name || 'unknown';
      pushItem(role, 'tool_use', JSON.stringify({ name, input: summarizeValue(input) }), rawBytes, name);
      continue;
    }
    if (outerType === 'tool_result' || rec.kind === 'tool_result') {
      const name = rec.toolName || rec.tool_name || rec.name;
      pushItem(role, 'tool_result', extractPlainText(content ?? rec.output ?? rec.result ?? ''), rawBytes, name);
      continue;
    }

    // 压缩摘要行等非对话记录
    if (typeof rec.summary === 'string' && content === undefined) {
      pushItem(role, 'other', stripBase64DataUrls(rec.summary), rawBytes);
      continue;
    }

    if (typeof content === 'string') {
      const clean = stripBase64DataUrls(content);
      const kind = role === 'user' || role === 'assistant' || role === 'system' || outerType === 'message'
        ? 'message'
        : role === 'tool' ? 'tool_result' : 'other';
      pushItem(role, kind, clean, rawBytes);
      continue;
    }
    if (Array.isArray(content)) {
      const textParts = [];
      const toolItems = [];
      for (const b of content) {
        if (typeof b === 'string') {
          textParts.push(stripBase64DataUrls(b));
          continue;
        }
        if (!isPlainObject(b)) continue;
        if (isImageBlock(b)) {
          textParts.push(ATTACHMENT_PLACEHOLDER);
          continue;
        }
        if (b.type === 'tool_use') {
          const name = b.name || 'unknown';
          toolItems.push({
            kind: 'tool_use',
            toolName: name,
            text: JSON.stringify({ name, input: summarizeValue(b.input ?? {}) }),
          });
          continue;
        }
        if (b.type === 'tool_result') {
          const name = b.tool_name || b.name;
          toolItems.push({
            kind: 'tool_result',
            toolName: name || undefined,
            text: extractPlainText(b.content) || JSON.stringify(summarizeValue(b.content ?? '')),
          });
          continue;
        }
        if (typeof b.text === 'string') textParts.push(stripBase64DataUrls(b.text));
        else if (typeof b.thinking === 'string') textParts.push(stripBase64DataUrls(b.thinking));
      }
      const joined = textParts.filter(Boolean).join('\n');
      if (joined) pushItem(role, 'message', joined, rawBytes);
      for (const t of toolItems) pushItem(role, t.kind, t.text, rawBytes, t.toolName);
      continue;
    }
    if (typeof inner.text === 'string' && inner.text.trim()) {
      pushItem(role, 'other', stripBase64DataUrls(inner.text), rawBytes);
    }
  }
  return { messages, badLines };
}

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_ORPHAN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,})\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[^\s"',}\]]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_KEY_PATTERN = 'api[_-]?key|secret|token|password|passwd|private[_-]?key|authorization|cookie';
// 子串包含即敏感键名（无 g 标志供 .test 无状态使用，兼容任意长前后缀键名）
const KEY_HAS_SENSITIVE_RE = new RegExp(SENSITIVE_KEY_PATTERN, 'i');
// 支持 = 与 : 分隔、转义 JSON 引号、闭合单双引号、裸值，未闭合引号兜底排最后；供 sticky 值正则单点量值
const KV_VALUE_BODY = String.raw`(?:\\"(?:(?!\\").)*\\"|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;"'\]}]+(?:\s*;\s*[^\s,;"'\]}]+)*|(?:\\?["'])[^\r\n]*)`;
// 键头正则只消费到分隔符末尾（零宽后行断言做词边界），不含 value，杜绝非敏感键吞掉值内嵌套秘密或分号链
const KV_HEAD_RE = new RegExp(String.raw`(?<![A-Za-z0-9_-])(?:\\?["'])?([A-Za-z0-9_-]+)((?:\\?["'])?\s*[:=]\s*)`, 'gi');
const STICKY_KV_VALUE_RE = new RegExp(KV_VALUE_BODY, 'y');
const INTERNAL_PATH_RE = new RegExp(
  '\\/Us' + 'ers\\/[^\\s\'"`]+(?:\\/[^\\s\'"`]+)*|\\/root\\/[^\\s\'"`]+|\\/etc\\/[^\\s\'"`]+',
  'g',
);

function redactJsonValue(val, depth) {
  if (depth > 12) return REDACTED_VALUE;
  if (typeof val === 'string') return redactSecretsInternal(val, depth + 1);
  if (Array.isArray(val)) return val.map((v) => redactJsonValue(v, depth + 1));
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = KEY_HAS_SENSITIVE_RE.test(k) ? REDACTED_VALUE : redactJsonValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

/** 手动游标 KV 脱敏：非敏感键只推进搜索游标到 sepEnd 不吞值；敏感键用 sticky 值正则量值后整段换 [REDACTED]。 */
function redactKvSecrets(s) {
  let out = '';
  let pos = 0;
  KV_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = KV_HEAD_RE.exec(s)) !== null) {
    if (m.index < pos) continue;
    const sepEnd = m.index + m[0].length;
    const key = m[1];
    if (!KEY_HAS_SENSITIVE_RE.test(key)) {
      KV_HEAD_RE.lastIndex = sepEnd;
      continue;
    }
    STICKY_KV_VALUE_RE.lastIndex = sepEnd;
    const vm = STICKY_KV_VALUE_RE.exec(s);
    const valueEnd = vm ? STICKY_KV_VALUE_RE.lastIndex : sepEnd;
    out += s.slice(pos, sepEnd) + REDACTED_VALUE;
    pos = valueEnd;
    KV_HEAD_RE.lastIndex = valueEnd;
  }
  out += s.slice(pos);
  return out;
}

function redactTextSecrets(text) {
  let s = String(text);
  s = s.replace(PEM_BLOCK_RE, '[REDACTED_PRIVATE_KEY]');
  s = s.replace(PEM_ORPHAN_RE, '[REDACTED_PRIVATE_KEY]');
  // 先整体抹除 Bearer/Basic 凭证，避免 KV 规则在 scheme 空格处截断只吃掉 "Bearer" 而留下真凭证
  s = s.replace(AUTH_SCHEME_RE, '$1 [REDACTED]');
  s = redactKvSecrets(s);
  s = s.replace(TOKEN_RE, '[REDACTED_TOKEN]');
  s = s.replace(JWT_RE, '[REDACTED_TOKEN]');
  s = s.replace(AUTH_SCHEME_RE, '$1 [REDACTED]');
  s = s.replace(INTERNAL_PATH_RE, (m) => {
    const segs = m.split('/').filter(Boolean);
    const tail = segs.slice(-2).join('/');
    return tail ? `<path>/${tail}` : '<path>';
  });
  return s.replace(/\[REDACTED\]\s+\[REDACTED\]/g, '[REDACTED]');
}

function redactSecretsInternal(text, depth) {
  const s = String(text ?? '');
  if (!s) return '';
  if (depth > 12) return REDACTED_VALUE;
  const trimmed = s.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(redactJsonValue(parsed, depth + 1));
    } catch {
      // 非完整 JSON 字符串，走文本级正则兜底
    }
  }
  return redactTextSecrets(s);
}

/** 本地密钥与内网路径脱敏（纯函数）：覆盖 PEM/PGP、token、等号/冒号键值、转义 JSON 与嵌套 JSON 字符串。 */
export function redactSecrets(text) {
  return redactSecretsInternal(text, 0);
}

/** 可选外部出口检查回调（注入式）；默认不配置时直接放行。 */
export async function runPassThroughGate(payload, passThroughGate) {
  if (typeof passThroughGate !== 'function') return { ok: true };
  try {
    const r = await passThroughGate(payload);
    if (r === true || r === undefined) return { ok: true };
    if (typeof r === 'string') return { ok: true, text: r };
    if (isPlainObject(r)) {
      if (r.ok === false || r.allow === false) return { ok: false, reason: r.reason || 'gate_blocked' };
      return { ok: true, data: r.data };
    }
    return { ok: false, reason: 'gate_invalid_return' };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
}

/** sha256 十六进制摘要。 */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** 干跑预览 digest：与 `push --dry-run` 预览行逐字同式——每项 `<utf8 字节数> chars | <前 80 字符>`，行间 `\n` 拼接后 sha256。 */
export function previewDryRunDigest(items) {
  const arr = Array.isArray(items) ? items : [];
  return sha256Hex(arr.map((it) => `${Buffer.byteLength(it.text, 'utf8')} chars | ${it.text.slice(0, 80)}`).join('\n'));
}

/** 条目幂等指纹：sha256(sessionId + 工具名 + 文本长度 + 完整规范化文本)。 */
export function itemFingerprint(sessionId, item) {
  const text = String(item?.text ?? '');
  const tool = String(item?.toolName ?? '');
  return sha256Hex(`${sessionId}\n${tool}\n${text.length}\n${text}`);
}

const NO_FOLLOW_FLAG = fs.constants.O_NOFOLLOW || 0;

/** 确保私有目录：拒绝软链接，mode 0o700，已存在非软链目录收紧到 0o700。 */
export function ensurePrivateDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath || !path.isAbsolute(dirPath)) throw new Error('目录路径须为绝对路径');
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error('目录为软链接或非目录，拒绝写入');
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const after = fs.lstatSync(dirPath);
  if (after.isSymbolicLink() || !after.isDirectory()) throw new Error('目录状态异常（软链接或类型不符），拒绝写入');
  fs.chmodSync(dirPath, 0o700);
  return dirPath;
}

/** 写私有常规文件：O_NOFOLLOW 拒绝跟随软链，权限收紧 0o600，覆盖写完整字节。 */
export function writePrivateFileSync(filePath, data) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NO_FOLLOW_FLAG;
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, null);
  } finally {
    fs.closeSync(fd);
  }
}

/** 以 O_APPEND|O_NOFOLLOW 追加一行私有文本：目标为软链即抛 ELOOP/拒绝，绝不写受害者。 */
export function appendPrivateLineSync(filePath, text) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) throw new Error('目标追加文件为软链接，拒绝写入');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const flags = fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | NO_FOLLOW_FLAG;
  const fd = fs.openSync(filePath, flags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('追加目标不是常规文件');
    fs.fchmodSync(fd, 0o600);
    const buf = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, null);
  } finally {
    fs.closeSync(fd);
  }
}

/** 收紧 stagingDir 及包内子目录为 0700、内部常规文件为 0600；核心子目录若被替换为软链即拒绝。 */
export function ensureStagingPermissions(stagingDir) {
  ensurePrivateDir(stagingDir);
  for (const sub of ['inbox', 'outbox', 'outbox-sent', 'done', 'cursors']) {
    ensurePrivateDir(path.join(stagingDir, sub));
  }
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      try {
        if (st.isDirectory()) {
          fs.chmodSync(p, 0o700);
          walk(p, depth + 1);
        } else if (st.isFile()) {
          fs.chmodSync(p, 0o600);
        }
      } catch {
        // 单个文件并发被替换/属主异常时跳过本轮 chmod
      }
    }
  };
  walk(stagingDir, 0);
}

function loadCursorOffset(state, realSessionFile) {
  if (!isPlainObject(state)) return 0;
  if (Number.isInteger(state.offset) && state.offset >= 0) return state.offset;
  const c = isPlainObject(state.cursors) ? state.cursors[realSessionFile] : null;
  if (c && Number.isInteger(c.offset) && c.offset >= 0) return c.offset;
  return 0;
}

/**
 * PreCompact 本地尾部快照：把 [offset, 当前文件末尾) 原始字节复制到 inbox/*.jsonl.part，
 * 并写同名 .meta.json；绝不推进已读主游标（返回的 state 不被修改）。
 */
export function appendPreCompactSnapshot({ sessionFile, state, stagingDir, now, allowedRoots }) {
  if (!sessionFile || typeof sessionFile !== 'string') throw new Error('sessionFile 必填');
  if (!stagingDir || !path.isAbsolute(stagingDir)) throw new Error('stagingDir 须为绝对路径');
  const real = safeRealpath(sessionFile);
  if (!real) throw new Error('sessionFile 不存在或不可解析');
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return { ok: false, skipped: true, reason: 'no_allowed_roots' };
  }
  if (!isWithinAllowedRoots(real, allowedRoots)) {
    return { ok: false, skipped: true, reason: 'outside_whitelist' };
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error('sessionFile 不是普通文件');
  let offset = loadCursorOffset(state, real);
  if (offset > stat.size) offset = stat.size; // 若已被重写缩小，仅从当前文件可读范围兜底；daemon 仍重扫头部
  const len = stat.size - offset;
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(real, 'r');
  try {
    let readTotal = 0;
    while (readTotal < len) {
      const n = fs.readSync(fd, buf, readTotal, len - readTotal, offset + readTotal);
      if (n === 0) break;
      readTotal += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  const tsDate = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
  const tsSafe = tsDate.toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(6).toString('hex');
  const inboxDir = path.join(stagingDir, 'inbox');
  ensurePrivateDir(stagingDir);
  ensurePrivateDir(inboxDir);
  const base = `precompact-${tsSafe}-${rand}`;
  const partPath = path.join(inboxDir, `${base}.jsonl.part`);
  const metaPath = partPath.replace(/\.part$/, '.meta.json');
  const meta = {
    eventType: 'PreCompact',
    sessionFile: real,
    offsetStart: offset,
    offsetEnd: stat.size,
    bytes: len,
    createdAt: tsDate.toISOString(),
    cursorOffsetPreserved: loadCursorOffset(state, real),
  };
  try {
    writePrivateFileSync(partPath, buf);
    writePrivateFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  } catch (err) {
    // best-effort 清理可能已写出的孤儿 .part，避免无 meta 分片永久留在 inbox
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // 清理失败由原错误上抛
    }
    throw err;
  }
  return { ok: true, partPath, metaPath, offsetStart: offset, offsetEnd: stat.size, bytes: len };
}
