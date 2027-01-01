// apps/console/src/context-mcp.mjs · 上下文读写窄接口（只收 t3 scoped token）
// 路由：POST /v1/context/push（context:write，写待审收件箱）与 GET /v1/context/verified（context:read，只读已人审区）。
// 铁律：推送只落 pending_review，本模块绝不写 verified/；读取只扫 verified/verified-items-YYYYMMDD.jsonl，
// 绝不读 pending 详情文件（items-*.jsonl）。ingest 地址与凭据 fail-closed，绝不向非回环外发。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { redactSecrets, previewDryRunDigest } from '../../channel-dsh/station/context-collector/lib.mjs';
import { signConsent } from '../../channel-dsh/station/context-collector/receiver.mjs';

export const MAX_PUSH_TEXT_BYTES = 262144;
const READ_JSON_MAX_BYTES = 512 * 1024;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const VERIFIED_FILE_RE = /^verified-items-\d{8}\.jsonl$/;
const INGEST_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const MAX_SCAN_FILES = 14;
const MAX_SCAN_LINES = 20000;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;

const WINDOW_MS = 60_000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_BUCKET_KEYS = 1000;
const DEFAULT_DAILY_PUSH_BYTES = 32 * 1024 * 1024;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function positiveIntOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * 每 server 实例独立的推送配额限流器（禁止模块级全局 Map 跨实例污染测试）。
 * 桶 key 为稳定身份 `${org_id}\0${im_userid}`（绝不用 jti，防 refresh 轮换 jti 重置配额）：
 *  - 60s 固定窗口推送次数上限 + 24h 固定窗口累计 text UTF-8 字节上限；
 *  - reserve 同步完成检查与预扣（JS 事件循环内无交错，并发零超卖）；失败 rollback 回退（窗口已滚动则不动新窗口）。
 * 清理仅在次数与字节两窗口均已过期时删除，绝不误删活跃窗口对象。
 */
export function createContextPushLimiter() {
  const buckets = new Map();
  return {
    reserve(key, bytes, maxPerMin, maxDailyBytes) {
      const now = Date.now();
      if (buckets.size > MAX_BUCKET_KEYS) {
        for (const [k, v] of buckets) {
          if (now - v.windowStartMs >= WINDOW_MS && now - v.dayWindowStartMs >= DAY_WINDOW_MS) {
            buckets.delete(k);
          }
        }
      }
      let b = buckets.get(key);
      if (!b) {
        b = { windowStartMs: now, count: 0, dayWindowStartMs: now, bytes: 0 };
        buckets.set(key, b);
      } else {
        if (now - b.windowStartMs >= WINDOW_MS) {
          b.windowStartMs = now;
          b.count = 0;
        }
        if (now - b.dayWindowStartMs >= DAY_WINDOW_MS) {
          b.dayWindowStartMs = now;
          b.bytes = 0;
        }
      }
      if (b.count >= maxPerMin || b.bytes + bytes > maxDailyBytes) return null;
      b.count += 1;
      b.bytes += bytes;
      return { entry: b, windowStartMs: b.windowStartMs, dayWindowStartMs: b.dayWindowStartMs };
    },
    rollback(key, ticket, bytes) {
      if (!ticket) return;
      const b = buckets.get(key);
      if (!b || b !== ticket.entry) return;
      if (b.windowStartMs === ticket.windowStartMs && b.count > 0) b.count -= 1;
      if (b.dayWindowStartMs === ticket.dayWindowStartMs && b.bytes >= bytes) b.bytes -= bytes;
    },
  };
}

function resolveIngestUrl(contextStore) {
  const raw = contextStore.ingestUrl || process.env.CONTEXT_INGEST_URL || 'http://127.0.0.1:13092/v1/context/ingest';
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || !INGEST_HOSTS.has(u.hostname) || u.pathname !== '/v1/context/ingest') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  return u;
}

async function handlePush({ req, res, who, contextStore, pushLimiter, readJson, fail, json, failJsonRead }) {
  let body;
  try {
    body = await readJson(req, READ_JSON_MAX_BYTES);
  } catch (e) {
    failJsonRead(res, e);
    return true;
  }
  if (!isPlainObject(body)) {
    fail(res, 'INVALID_ARG', '请求体须为 JSON 对象');
    return true;
  }

  const { kind, request_id: requestId, text, session_id: sessionIdRaw } = body;
  if (kind !== 'context' && kind !== 'memory') {
    fail(res, 'INVALID_ARG', 'kind 须为 context 或 memory');
    return true;
  }
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    fail(res, 'INVALID_ARG', 'request_id 须为 8..128 位字母数字或 ._:- 字符');
    return true;
  }
  if (typeof text !== 'string' || text.trim().length < 1) {
    fail(res, 'INVALID_ARG', 'text 须为非空字符串');
    return true;
  }
  const textBytes = Buffer.byteLength(text, 'utf8');
  if (textBytes > MAX_PUSH_TEXT_BYTES) {
    fail(res, 'BODY_TOO_LARGE', 'text 超过 256KB 上限');
    return true;
  }
  if (sessionIdRaw !== undefined && sessionIdRaw !== null) {
    if (typeof sessionIdRaw !== 'string' || sessionIdRaw.length > 128 || CONTROL_CHAR_RE.test(sessionIdRaw)) {
      fail(res, 'INVALID_ARG', 'session_id 须为不超过 128 字符且不含控制字符的字符串');
      return true;
    }
  }
  const sessionId = sessionIdRaw ? sessionIdRaw : `mcp-${kind}`;

  const ingestUrl = resolveIngestUrl(contextStore);
  if (!ingestUrl) {
    fail(res, 'GATE_UNAVAILABLE', '上下文收件箱地址配置不合法（fail-closed）');
    return true;
  }
  const ingestToken = contextStore.ingestToken ?? process.env.CONTEXT_INGEST_TOKEN ?? '';
  if (typeof ingestToken !== 'string' || ingestToken === '') {
    fail(res, 'GATE_UNAVAILABLE', '上下文收件箱凭据未配置（fail-closed）');
    return true;
  }

  // 参数与 fail-closed 配置校验全部通过后：按稳定身份检查并预扣次数与每日字节配额
  const limit = positiveIntOr(contextStore.maxPushPerMinute ?? Number(process.env.CONTEXT_PUSH_MAX_PER_MIN || 30), 30);
  const dailyLimit = positiveIntOr(
    contextStore.maxDailyPushBytes ?? Number(process.env.CONTEXT_DAILY_PUSH_BYTES || DEFAULT_DAILY_PUSH_BYTES),
    DEFAULT_DAILY_PUSH_BYTES,
  );
  const claims = who.claims || {};
  const identityKey = `${claims.org_id}\0${claims.im_userid}`;
  const limiter = pushLimiter || (contextStore.pushLimiter ??= createContextPushLimiter());
  const ticket = limiter.reserve(identityKey, textBytes, limit, dailyLimit);
  if (!ticket) {
    fail(res, 'GATE_UNAVAILABLE', '上下文推送超出配额（每分钟次数或当日字节上限），请稍后重试');
    return true;
  }
  const redactedText = redactSecrets(text);
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${claims.org_id}\0${claims.im_userid}\0${requestId}`, 'utf8')
    .digest('hex');
  const envelope = {
    session_id: sessionId,
    data_type: kind === 'memory' ? 'memory' : 'session',
    source_kind: 'mcp',
    source_ref: `mcp:${String(claims.im_userid ?? '')}`.slice(0, 120),
    items: [{
      text: redactedText,
      role: kind === 'memory' ? 'memory' : 'user',
      kind,
      seq: 1,
      fingerprint,
    }],
  };
  // 服务端代签 consent（同进程持 key）：receiver 全校验，不分流
  const dryRunDigest = previewDryRunDigest(envelope.items);
  envelope.consent_token = signConsent({
    sessionId,
    dryRunDigest,
    expiresAt: new Date(Date.now() + 900000),
    key: ingestToken,
  });
  envelope.dry_run_digest = dryRunDigest;

  try {
    const resp = await fetch(ingestUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ingestToken}` },
      body: JSON.stringify(envelope),
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    const textBody = await resp.text();
    let parsed = null;
    try {
      parsed = textBody ? JSON.parse(textBody) : null;
    } catch {
      parsed = null;
    }
    if (resp.status >= 200 && resp.status < 300 && parsed && parsed.ok === true) {
      const batchHash = typeof parsed.batch_hash === 'string'
        ? parsed.batch_hash
        : (typeof parsed.data?.batch_hash === 'string' ? parsed.data.batch_hash : null);
      const duplicate = Boolean(parsed.duplicate ?? parsed.data?.duplicate ?? false);
      json(res, 200, {
        ok: true,
        data: { batch_hash: batchHash, duplicate, review_status: 'pending_review', source_kind: 'mcp' },
      });
      return true;
    }
  } catch {
    // 网络异常 / 超时：固定文案 fail-closed，不带异常消息（防 URL/凭据泄漏）
  }
  limiter.rollback(identityKey, ticket, textBytes);
  fail(res, 'GATE_UNAVAILABLE', '上下文收件箱暂不可用或未接收');
  return true;
}

function isStrOrNull(v) {
  return typeof v === 'string' ? v : null;
}

async function handleVerified({ req, res, contextStore, url, fail, json }) {
  const sp = url ? url.searchParams : new URL(req.url, 'http://console.local').searchParams;
  for (const key of new Set(sp.keys())) {
    if (sp.getAll(key).length > 1) {
      fail(res, 'INVALID_ARG', `query 参数 ${key} 不可重复`);
      return true;
    }
  }

  let limit = 20;
  if (sp.has('limit')) {
    const raw = sp.get('limit');
    if (!/^\d+$/.test(raw)) {
      fail(res, 'INVALID_ARG', 'limit 须为 1..100 的整数');
      return true;
    }
    limit = Number(raw);
    if (limit < 1 || limit > 100) {
      fail(res, 'INVALID_ARG', 'limit 须为 1..100 的整数');
      return true;
    }
  }

  const cursorRaw = sp.has('cursor') ? sp.get('cursor') : '0';
  if (!/^\d{1,6}$/.test(cursorRaw) || Number(cursorRaw) >= 100000) {
    fail(res, 'INVALID_ARG', 'cursor 须为小于 100000 的非负整数');
    return true;
  }
  const offset = Number(cursorRaw);

  const q = sp.has('q') ? sp.get('q') : '';
  if (q.length > 200) {
    fail(res, 'INVALID_ARG', 'q 长度不可超过 200 字符');
    return true;
  }

  const verifiedDir = contextStore.verifiedDir || process.env.CONTEXT_VERIFIED_DIR || '/var/lib/sofagent/context-inbox/verified';

  let fileNames = [];
  try {
    for (const name of await fs.promises.readdir(verifiedDir)) {
      if (!VERIFIED_FILE_RE.test(name)) continue;
      try {
        const st = await fs.promises.lstat(path.join(verifiedDir, name));
        if (st.isFile() && !st.isSymbolicLink()) fileNames.push(name);
      } catch {
        // 扫描瞬间被替换/删除的文件跳过
      }
    }
  } catch {
    fileNames = [];
  }
  fileNames.sort().reverse();

  let scannedFiles = 0;
  let scannedLines = 0;
  let scannedBytes = 0;
  let skipped = 0;
  const collected = [];
  let truncatedScan = false;

  outer: for (const name of fileNames) {
    if (scannedFiles >= MAX_SCAN_FILES || scannedLines >= MAX_SCAN_LINES || scannedBytes >= MAX_SCAN_BYTES) {
      truncatedScan = true;
      break;
    }
    scannedFiles += 1;
    const fullPath = path.join(verifiedDir, name);
    const stream = fs.createReadStream(fullPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    stream.on('data', (chunk) => {
      scannedBytes += Buffer.byteLength(chunk, 'utf8');
    });
    stream.on('error', () => {});
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let hitCap = false;
    let enough = false;
    try {
      for await (const line of rl) {
        if (scannedBytes >= MAX_SCAN_BYTES || scannedLines >= MAX_SCAN_LINES) {
          hitCap = true;
          break;
        }
        if (!line || !line.trim()) continue;
        scannedLines += 1;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (!row || typeof row !== 'object' || typeof row.text !== 'string') continue;
        if (q && !row.text.includes(q)) continue;
        if (skipped < offset) {
          skipped += 1;
          continue;
        }
        collected.push({
          text: redactSecrets(row.text).slice(0, 4000),
          session_id: isStrOrNull(row.session_id),
          data_type: isStrOrNull(row.data_type),
          source_kind: isStrOrNull(row.source_kind),
          batch_hash: isStrOrNull(row.batch_hash),
          verified_at: isStrOrNull(row.verified_at),
        });
        if (collected.length >= limit + 1) {
          enough = true;
          break;
        }
      }
    } catch {
      // 读取中途出错按已收集部分返回（fail-closed 不伪造新数据）
    } finally {
      rl.close();
      stream.destroy();
    }

    if (hitCap || scannedBytes >= MAX_SCAN_BYTES || scannedLines >= MAX_SCAN_LINES) {
      truncatedScan = true;
      break;
    }
    if (enough) break outer;
  }

  const hasMore = collected.length > limit;
  const items = collected.slice(0, limit);
  json(res, 200, {
    ok: true,
    data: {
      items,
      has_more: hasMore,
      next_cursor: hasMore ? String(offset + items.length) : null,
      scope: 'verified_only',
      truncated_scan: truncatedScan,
      scanned_files: scannedFiles,
    },
  });
  return true;
}

/**
 * 处理 /v1/context/push 与 /v1/context/verified；非这两个路由返回 false。
 * readJson / json / fail / failJsonRead 由 server.mjs 注入，复用统一 HTTP 错误表与请求体读取。
 */
export async function handleContextMcpRoute({
  req, res, route, who, contextStore = null, pushLimiter = null, url = null, readJson, json, fail, failJsonRead,
}) {
  const cfg = contextStore || {};
  const isPush = req.method === 'POST' && route === '/v1/context/push';
  const isVerified = req.method === 'GET' && route === '/v1/context/verified';
  if (!isPush && !isVerified) return false;

  if (who?.tokenKind !== 't3') {
    fail(res, 'PERMISSION_DENIED', '上下文读写仅接受 t3 scoped token');
    return true;
  }
  const scope = who.claims?.scope;
  const needed = isPush ? 'context:write' : 'context:read';
  if (!Array.isArray(scope) || !scope.includes(needed)) {
    fail(res, 'PERMISSION_DENIED', `缺少 ${needed} 授权`);
    return true;
  }

  if (isPush) {
    return handlePush({ req, res, who, contextStore: cfg, pushLimiter, readJson, fail, json, failJsonRead });
  }
  return handleVerified({ req, res, contextStore: cfg, url, fail, json });
}
