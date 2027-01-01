'use strict';

/**
 * 网关请求体脱敏：对 messages[].content 做占位保留语义槽位脱敏。
 * 规则来源逐字复制、不新造，亦不跨仓 import s1a 模块：
 *  ① 密钥类占位词与正则复制自 channel-dsh/station/outbound-guard.mjs:73-81；
 *  ② 五类 PII 正则复制自 sofagent-s1a/src/gate/sanitize/types.js:11-17。
 * 脱敏只改出网副本，不改入参；返回替换计数供审计落链。
 */

// 私钥（PEM / OpenSSH / PGP，含未闭合兜底）——复制自 outbound-guard.mjs:73-74
const PRIVATE_KEY_OPEN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Za-z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_RAW_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*$/g;
// 常见 token 前缀——复制自 outbound-guard.mjs:77
const TOKEN_PREFIX_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
// 五类 PII 正则——逐字复制自 types.js:11-17（顺序即优先级：身份证 → 案号 → 邮箱 → 银行卡 → 手机号）
const ID_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g;
const CASE_RE = /[（(]\d{4}[）)][^（(]*?\d+号/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}/g;
const CARD_RE = /(?<!\d)\d{16,19}(?!\d)/g;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

// 赋值类秘密（KEY=VALUE / JSON "key":"value"）原规则正则含双侧 `[A-Za-z0-9_]*` 夹交替分支，
// 在长纯字母串上二次回溯（O(n²)）；改为下方线性扫描函数 redactAssignments，零回溯，语义与原规则一致。
// 触发词定位用纯字面量交替（无嵌套量词，不产生灾难性回溯），单次 exec 扫完全文。
const ASSIGNMENT_TRIGGER_RE = /secret|token|password|api[-_]?key/gi;

const REGEX_RULES = [
  [PRIVATE_KEY_OPEN_RE, '[REDACTED_KEY]'],
  [PRIVATE_KEY_RAW_RE, '[REDACTED_KEY]'],
  [TOKEN_PREFIX_RE, '[REDACTED_TOKEN]'],
];

const PII_RULES = [
  [ID_RE, '[ID]', hasDigit],
  [CASE_RE, '[CASE]', hasCaseParen],
  [EMAIL_RE, '[EMAIL]', hasAtSign],
  [CARD_RE, '[CARD]', hasDigit],
  [PHONE_RE, '[PHONE]', hasDigit],
];

function hasDigit(s) { return /\d/.test(s); }
function hasCaseParen(s) { return s.includes('（') || s.includes('('); }
function hasAtSign(s) { return s.includes('@'); }

function isWordChar(ch) {
  if (ch === '') return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

/** 键名扩展字符：在词字符基础上额外纳入 `-`（覆盖 `api-key` 这类连字符键名），仅用于赋值键边界扩展 */
function isKeyChar(ch) {
  return isWordChar(ch) || ch === '-';
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** 未引用值扫描上限：超出即按上限截断整段替换，避免密输入扫到串尾 */
const UNQUOTED_VALUE_CAP = 512;

/** 引号值解析：识别 `\` 转义，转义后的下一字符不作为结束引号；返回结束引号下标或 len（未闭合） */
function scanQuotedValue(src, vStart, q) {
  let v = vStart + 1;
  const len = src.length;
  while (v < len) {
    if (src[v] === '\\') { v += 2; continue; }
    if (src[v] === q) break;
    v += 1;
  }
  return v;
}

/**
 * 线性扫描赋值类秘密（替代原 SECRET_KV_RE / SECRET_JSON_RE），逐字符定位、零回溯。
 * 语义与原规则一致：
 *  - 触发词（大小写不敏感）SECRET/TOKEN/PASSWORD/API_KEY，命中后向左右扩到词边界得到键名；
 *  - `:` 形态（JSON）：键名后可选引号、空白、`:`、空白，须跟引号开头，值到同引号止；
 *    值长 ≥4 且非 `[REDACTED]` → 值替换为 `[REDACTED]`（保留键名与两侧引号）；
 *  - `=` 形态（KV）：值可为引号包裹（整值连引号替换）或无引号 ≥6 个非空白非引号字符；
 *  - 每次替换后从替换点之后继续扫；幂等（二次调用 count=0）。
 */
function redactAssignments(src) {
  const len = src.length;
  const pieces = [];
  let cursor = 0;
  let count = 0;
  ASSIGNMENT_TRIGGER_RE.lastIndex = 0;
  let m;
  while ((m = ASSIGNMENT_TRIGGER_RE.exec(src)) !== null) {
    const hit = m.index;

    // 向左右扩到词边界，得到含触发词的键名连续段
    let ks = hit;
    while (ks > 0 && isKeyChar(src[ks - 1])) ks -= 1;
    let ke = hit;
    while (ke < len && isKeyChar(src[ke])) ke += 1;

    // JSON 分支：键名后可选引号 → 空白 → `:`
    let pJson = ke;
    if (pJson < len && (src[pJson] === '"' || src[pJson] === "'")) pJson += 1;
    while (pJson < len && isSpace(src[pJson])) pJson += 1;
    // KV 分支：键名后空白 → `=`
    let pKv = ke;
    while (pKv < len && isSpace(src[pKv])) pKv += 1;

    if (src[pJson] === ':') {
      let vStart = pJson + 1;
      while (vStart < len && isSpace(src[vStart])) vStart += 1;
      const q = src[vStart];
      if (q !== '"' && q !== "'") continue;
      const v = scanQuotedValue(src, vStart, q);
      if (v >= len) continue; // 未闭合引号，不改
      const val = src.slice(vStart + 1, v);
      if (val.length >= 4 && val !== '[REDACTED]') {
        pieces.push(src.slice(cursor, vStart + 1), '[REDACTED]');
        cursor = v;
        count += 1;
      }
      continue;
    }

    if (src[pKv] === '=') {
      let vStart = pKv + 1;
      while (vStart < len && isSpace(src[vStart])) vStart += 1;
      const q2 = src[vStart];
      if (q2 === '"' || q2 === "'") {
        const v = scanQuotedValue(src, vStart, q2);
        if (v >= len) continue;
        pieces.push(src.slice(cursor, vStart), '[REDACTED]');
        cursor = v + 1;
        count += 1;
      } else {
        // 未引用值：最多扫 UNQUOTED_VALUE_CAP 字符；到上限仍未见分隔符则整段占位，从替换点续扫
        let v = vStart;
        const cap = Math.min(vStart + UNQUOTED_VALUE_CAP, len);
        let hitSep = false;
        while (v < cap) {
          const ch = src[v];
          if (ch === '"' || ch === "'" || isSpace(ch)) { hitSep = true; break; }
          v += 1;
        }
        const val = src.slice(vStart, v);
        if ((val.length >= 6 || !hitSep) && !val.includes('[REDACTED]')) {
          pieces.push(src.slice(cursor, vStart), '[REDACTED]');
          cursor = v;
          count += 1;
        }
      }
    }
  }
  pieces.push(src.slice(cursor));
  return { text: pieces.join(''), count };
}

/** 单段文本长度硬上限：超出直接整段占位 fail-closed */
const OVERSIZE_LIMIT = 2_000_000;

/**
 * 压缩视图 fail-closed：剥掉所有空白（含不换行空格）后复扫触发词与赋值秘密；
 * 仅当压缩串命中秘密时整段占位，普通含空白文本不受影响。线性构造与检测。
 */
function squeezedViewHit(out) {
  const squeezed = out.replace(/[\s\u00A0]/g, '');
  if (squeezed === out) return false;
  const prefixScanner = new RegExp(TOKEN_PREFIX_RE.source, 'g');
  if (prefixScanner.test(squeezed)) return true;
  return redactAssignments(squeezed).count > 0;
}

/** 对单段文本执行全部规则；返回脱敏后文本与替换计数 */
export function redactText(text) {
  if (typeof text !== 'string') return { text: '', count: 0 };
  if (text.length > OVERSIZE_LIMIT) return { text: '[REDACTED_OVERSIZE]', count: 1 };
  // 归一化：NFKC 全角折半角 + 剥离零宽/bidi 控制符，防止零宽/RTL 拆 token 绕过
  let out = text.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  let count = 0;
  for (const [regex, repl] of REGEX_RULES) {
    const scanner = new RegExp(regex.source, regex.flags);
    const hits = out.match(scanner);
    if (!hits) continue;
    count += hits.length;
    out = out.replace(regex, repl);
  }
  const asg = redactAssignments(out);
  out = asg.text;
  count += asg.count;
  for (const [regex, repl, anchor] of PII_RULES) {
    if (anchor && !anchor(out)) continue;
    const scanner = new RegExp(regex.source, regex.flags);
    const hits = out.match(scanner);
    if (!hits) continue;
    count += hits.length;
    out = out.replace(regex, repl);
  }
  // 压缩视图 fail-closed：词内空白/换行/制表符拆词且未被上述规则捕获的秘密，整段占位
  if (squeezedViewHit(out)) return { text: '[REDACTED_OBFUSCATED]', count: 1 };
  return { text: out, count };
}

/** plain object 判定：非 null、非数组、非 Date/RegExp；其余内建对象原样返回 */
function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v) &&
    !(v instanceof Date) && !(v instanceof RegExp);
}

/**
 * 深度遍历脱敏：string 过 redactText；array 逐项递归；plain object 对各 own key 递归（键名不动）；
 * number/boolean/null/undefined 等非文本值原样返回。替换计数累加进 state.count。
 */
function redactAny(value, state) {
  if (typeof value === 'string') {
    const r = redactText(value);
    state.count += r.count;
    return r.text;
  }
  if (Array.isArray(value)) return value.map((v) => redactAny(v, state));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = redactAny(value[key], state);
    return out;
  }
  return value;
}

/**
 * 任意请求体深度脱敏（System One 形 `{ state, questions }` 等）：
 * 复用 redactAny 全形态遍历；string 过 redactText，array/object 递归，非文本值原样；
 * 不改入参，返回 { redacted: 新对象/数组, count: 替换总数 }；幂等（二次调用 count=0）。
 */
export function redactObject(value) {
  const state = { count: 0 };
  const redacted = redactAny(value, state);
  return { redacted, count: state.count };
}

/**
 * 对 messages 数组脱敏：每条消息的 `content` / `tool_calls` / `function_call` 用 redactAny 全形态深度遍历，
 * message 其它键原样。不改入参，返回 { redacted: 新数组, count: 替换总数 }；幂等（二次调用 count=0）。
 */
export function redactMessages(messages) {
  if (!Array.isArray(messages)) return { redacted: messages, count: 0 };
  const state = { count: 0 };
  const redacted = messages.map((m) => {
    if (m == null || typeof m !== 'object') return m;
    const s = { count: 0 };
    const out = { ...m };
    if (m.content !== undefined) out.content = redactAny(m.content, s);
    if (m.tool_calls !== undefined) out.tool_calls = redactAny(m.tool_calls, s);
    if (m.function_call !== undefined) out.function_call = redactAny(m.function_call, s);
    state.count += s.count;
    return out;
  });
  return { redacted, count: state.count };
}
