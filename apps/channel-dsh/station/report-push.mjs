#!/usr/bin/env node
/**
 * report-push.mjs · 无签字日报飞书推送 CLI（复用 outbound-guard 脱敏 + EGRESS 文本通道）
 * 用法：node report-push.mjs [--text-file <path> | --text <str>]（缺省读 stdin）
 * 输出：单行 JSON；成功退出码 0，失败 3。不打印任何 env 值。
 * 长文分段：按换行/段落边界切成 ≤1500 字符块逐块发送（避开 sendFeishuTextAlert 的 maxChars=1500 截断）。
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { sendFeishuTextAlert } from './outbound-guard.mjs';

const CHAT_RE = /^oc_[A-Za-z0-9]{4,64}$/;

/** 单块上限（码点数）：与 sendFeishuTextAlert 的 maxChars=1500 对齐，保证逐块发送不被截断 */
export const REPORT_CHUNK_MAX_CHARS = 1500;

/**
 * 按换行/段落边界把文本切成 ≤ maxChars 个码点的块；单行超长时按码点硬切。
 * 纯拼接可还原原文（不增删字符，仅分块）。
 */
export function splitReportChunks(text, maxChars = REPORT_CHUNK_MAX_CHARS) {
  const body = typeof text === 'string' ? text : String(text ?? '');
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : REPORT_CHUNK_MAX_CHARS;
  if ([...body].length <= limit) return body.trim() === '' ? [] : [body];
  const lines = body.match(/[^\n]*\n|[^\n]+/g) || [];
  const chunks = [];
  let cur = '';
  let curLen = 0;
  const flush = () => { if (cur !== '') { chunks.push(cur); cur = ''; curLen = 0; } };
  for (const line of lines) {
    const lc = [...line];
    if (curLen + lc.length <= limit) { cur += line; curLen += lc.length; continue; }
    flush();
    if (lc.length <= limit) { cur = line; curLen = lc.length; continue; }
    for (let i = 0; i < lc.length; i += limit) {
      const segChars = lc.slice(i, i + limit);
      const seg = segChars.join('');
      if (i + limit >= lc.length) { cur = seg; curLen = segChars.length; }
      else chunks.push(seg);
    }
  }
  flush();
  return chunks;
}

/** 解析目标群 chatId：STATION_REPORT_CHAT_ID 优先；未设（或空白）回落 STATION_ALERT_CHAT_ID */
export function resolveReportChatId(envLike = process.env) {
  const primary = envLike?.STATION_REPORT_CHAT_ID;
  const fallback = envLike?.STATION_ALERT_CHAT_ID;
  const pick = typeof primary === 'string' && primary.trim() ? primary : fallback;
  const chatId = typeof pick === 'string' ? pick.trim() : '';
  return CHAT_RE.test(chatId) ? chatId : '';
}

/**
 * 推送纯文本日报：空文本/非法 chatId 不调用发送；长文按 ≤1500 码点分段逐块发送（复用 chatId 校验与发送实现）。
 * 全成功：{ ok:true, code:'OK', messageId: 首块回执, messageIds:[...], chunks, redactions }；
 * 任一块失败：{ ok:false, code, chunksSent }，已发块不回滚。发送结果 code 原样透传。
 */
export async function pushReport(text, opts = {}) {
  const envLike = opts.envLike || process.env;
  const sendImpl = typeof opts.sendImpl === 'function' ? opts.sendImpl : sendFeishuTextAlert;
  const body = typeof text === 'string' ? text : String(text ?? '');
  if (body.trim() === '') return { ok: false, code: 'EMPTY_TEXT' };
  const chatId = resolveReportChatId(envLike);
  if (!chatId) return { ok: false, code: 'REPORT_CHAT_INVALID' };
  const chunks = splitReportChunks(body);
  const messageIds = [];
  let redactions = 0;
  let chunksSent = 0;
  for (const chunk of chunks) {
    let r;
    try {
      r = await sendImpl(chunk, { chatId, envLike });
    } catch {
      return { ok: false, code: 'SEND_FAILED', chunksSent };
    }
    if (r && r.ok === true) {
      messageIds.push(typeof r.messageId === 'string' ? r.messageId : null);
      if (Number.isInteger(r.redactions) && r.redactions >= 0) redactions += r.redactions;
      chunksSent += 1;
      continue;
    }
    const code = r && typeof r.code === 'string' && r.code ? r.code.slice(0, 80) : 'SEND_FAILED';
    return { ok: false, code, chunksSent };
  }
  return {
    ok: true,
    code: 'OK',
    messageId: messageIds.length ? messageIds[0] : null,
    messageIds,
    chunks: chunks.length,
    redactions,
  };
}

function parseArgs(argv) {
  const out = { textFile: null, text: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--text-file' && i + 1 < argv.length) out.textFile = argv[++i];
    else if (a.startsWith('--text-file=')) out.textFile = a.slice('--text-file='.length);
    else if (a === '--text' && i + 1 < argv.length) out.text = argv[++i];
    else if (a.startsWith('--text=')) out.text = a.slice('--text='.length);
  }
  return out;
}

/** 文本来源优先级：--text-file > --text > stdin */
function loadText(args) {
  if (args.textFile !== null) return readFileSync(args.textFile, 'utf8');
  if (args.text !== null) return args.text;
  if (process.stdin.isTTY) return '';
  return readFileSync(0, 'utf8');
}

export async function main(argv = process.argv.slice(2)) {
  let text;
  try {
    text = loadText(parseArgs(argv));
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: 'TEXT_FILE_UNREADABLE' }) + '\n');
    return 3;
  }
  const res = await pushReport(text);
  process.stdout.write(JSON.stringify(res) + '\n');
  return res.ok ? 0 : 3;
}

const invokedAs = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invokedAs && invokedAs === import.meta.url) {
  main().then((code) => { process.exitCode = code; });
}
