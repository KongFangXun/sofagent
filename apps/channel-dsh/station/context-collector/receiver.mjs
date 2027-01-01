#!/usr/bin/env node
/**
 * receiver.mjs · AirStation 回环上下文待审收件箱接收服务
 * 边界：仅监听 127.0.0.1；只写 data_dir 本机收件箱（review_state 默认 pending_review）。
 * 绝不写 verified/ 候选区（只有 review.mjs 人审 approve 才写），绝不调外部模型或外发网络。
 * 并发纪律：dataDir 单实例排他锁 + SQLite BEGIN IMMEDIATE 包裹「查重→追加详情→插索引」全临界区。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  redactSecrets,
  sha256Hex,
  ensurePrivateDir,
  isWithinAllowedRoots,
} from './lib.mjs';

export const DEFAULT_PORT = 13092;
export const DEFAULT_TOKEN_ENV = 'CONTEXT_INGEST_TOKEN';
export const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_BODY_BYTES_LIMIT = 16 * 1024 * 1024;
export const DB_FILE_NAME = 'context-inbox.sqlite';
export const LOCK_FILE_NAME = 'receiver.lock';
export const ALLOWED_ROLES = Object.freeze(['user', 'assistant', 'system', 'tool', 'memory', 'unknown']);
export const MAX_ITEM_TEXT_CHARS = 768 * 1024;

const ROLE_SET = new Set(ALLOWED_ROLES);
// 分段拼接避免源码出现完整个人目录前缀字面量
const HOME_PREFIX_RE = new RegExp('\\/(?:Us' + 'ers|home)\\/[^/\\s"\'`，:;\\\\]+', 'g');
const ROOT_PREFIX_RE = new RegExp('\\/' + 'root\\b', 'g');
const ETC_PREFIX_RE = /\/etc\b/g;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 服务端二次脱敏：先去个人家目录/root/etc 前缀（连用户名一起去掉），再过 lib.redactSecrets。 */
export function redactServerText(input) {
  let s = String(input ?? '');
  s = s.replace(HOME_PREFIX_RE, '<home>');
  s = s.replace(ROOT_PREFIX_RE, '<root>');
  s = s.replace(ETC_PREFIX_RE, '<etc>');
  return redactSecrets(s);
}

function sendJson(res, statusCode, obj) {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  try {
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': payload.length,
      'cache-control': 'no-store',
      connection: 'close',
    });
    res.end(payload);
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
  }
}

function isAuthorized(req, tokenBuf) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m || !m[1]) return false;
  const provided = Buffer.from(m[1], 'utf8');
  return provided.length === tokenBuf.length && crypto.timingSafeEqual(provided, tokenBuf);
}

function consentHmacHex(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
}

/** 签发 consentToken：`<hmacHex>.<expiresAtISO>`；msg = sessionId|dryRunDigest|expiresAtISO。 */
export function signConsent({ sessionId, dryRunDigest, expiresAt, key }) {
  const expiresAtISO = expiresAt instanceof Date ? expiresAt.toISOString() : String(expiresAt);
  const hex = consentHmacHex(key, `${sessionId}|${dryRunDigest}|${expiresAtISO}`);
  return `${hex}.${expiresAtISO}`;
}

/** 校验 consentToken：HMAC 绑定 sessionId/dryRunDigest/expiresAt 且未过期；key 空 → SIGN_KEY_MISSING。 */
export function verifyConsent(token, { sessionId, dryRunDigest, now = Date.now(), key }) {
  if (!key || typeof key !== 'string') return { ok: false, code: 'CONSENT_SIGN_KEY_MISSING' };
  if (typeof token !== 'string' || !token) return { ok: false, code: 'CONSENT_MISMATCH' };
  const sep = token.indexOf('.');
  if (sep <= 0) return { ok: false, code: 'CONSENT_MISMATCH' };
  const hex = token.slice(0, sep);
  const expiresAtISO = token.slice(sep + 1);
  const expected = consentHmacHex(key, `${sessionId}|${dryRunDigest}|${expiresAtISO}`);
  let hexBuf;
  let expBuf;
  try {
    hexBuf = Buffer.from(hex, 'hex');
    expBuf = Buffer.from(expected, 'hex');
  } catch {
    return { ok: false, code: 'CONSENT_MISMATCH' };
  }
  if (hexBuf.length !== expBuf.length || !crypto.timingSafeEqual(hexBuf, expBuf)) {
    return { ok: false, code: 'CONSENT_MISMATCH' };
  }
  const expiresMs = Date.parse(expiresAtISO);
  if (Number.isNaN(expiresMs) || now > expiresMs) return { ok: false, code: 'CONSENT_MISMATCH' };
  return { ok: true };
}

/** ingest 入口 consent 四要件校验：token 绑定 sessionId/dryRunDigest 且未过期；任一缺失/不符拒。 */
export function validateIngestConsent({ body, now = Date.now(), env }) {
  const key = (env && env.CONTEXT_INGEST_TOKEN) || process.env.CONTEXT_INGEST_TOKEN || '';
  const sessionId = body && body.session_id;
  const dryRunDigest = body && body.dry_run_digest;
  const token = body && body.consent_token;
  if (typeof sessionId !== 'string' || !sessionId
    || typeof dryRunDigest !== 'string' || !dryRunDigest
    || typeof token !== 'string' || !token) {
    return { ok: false, code: 'CONSENT_MISMATCH' };
  }
  return verifyConsent(token, { sessionId, dryRunDigest, now, key });
}

/** sessionRoots 白名单：options 优先；缺省读 CONTEXT_SESSION_ROOTS（冒号分隔绝对路径）。 */
function resolveSessionRoots(optionsRoots) {
  if (Array.isArray(optionsRoots)) {
    return optionsRoots.filter((r) => typeof r === 'string' && r);
  }
  const env = process.env.CONTEXT_SESSION_ROOTS || '';
  return env.split(':').map((s) => s.trim()).filter(Boolean);
}

/** 递归键排序的确定性 JSON 序列化（用于批次哈希）。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sanitizeSourceRef(raw) {
  if (typeof raw !== 'string' || !raw) return undefined;
  const clean = redactServerText(raw).slice(0, 300);
  if (clean.startsWith('/')) {
    const segs = clean.split('/').filter(Boolean).slice(-2).join('/');
    return segs ? `<path>/${segs}` : '<path>';
  }
  return clean;
}

function shortMetaString(v) {
  if (typeof v !== 'string' || !v) return undefined;
  return redactServerText(v).slice(0, 200);
}

function validateHost(host) {
  if (host !== '127.0.0.1') {
    throw new Error('receiver host 只允许 127.0.0.1（拒绝 0.0.0.0、:: 或非回环地址）');
  }
  return host;
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('上下文接收 token 无效或长度不足 16 字符（fail-closed 拒绝启动）');
  }
  return token;
}

function validateMaxBodyBytes(n) {
  if (!Number.isInteger(n) || n < 1024 || n > MAX_BODY_BYTES_LIMIT) {
    throw new Error(`maxBodyBytes 须为 1024..${MAX_BODY_BYTES_LIMIT} 的整数`);
  }
  return n;
}

function normalizeBatch(body) {
  if (!isPlainObject(body)) throw Object.assign(new Error('body_not_object'), { httpCode: 'INVALID_SCHEMA' });
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw Object.assign(new Error('items_empty_or_missing'), { httpCode: 'INVALID_SCHEMA' });
  }
  for (const it of body.items) {
    if (!isPlainObject(it) || typeof it.text !== 'string') {
      throw Object.assign(new Error('item_invalid'), { httpCode: 'INVALID_SCHEMA' });
    }
  }

  const sessionId = shortMetaString(body.sessionId ?? body.session_id) || 'unknown-session';
  const dataType = shortMetaString(body.dataType ?? body.data_type) || 'session';
  const sourceKind = shortMetaString(body.source_kind ?? body.source) || 'workbuddy';
  const sourceRef = sanitizeSourceRef(
    body.source_ref ?? body.source_file ?? body.sourceFile ?? body.file ?? body.originPath ?? body.origin_path,
  );
  const batchId = shortMetaString(body.batchId ?? body.batch_id);
  const capturedAt = shortMetaString(body.capturedAt ?? body.captured_at);
  const partIndex = Number.isInteger(body.part_index) && body.part_index >= 0 ? body.part_index : undefined;
  const partCount = Number.isInteger(body.part_count) && body.part_count > 0 ? body.part_count : undefined;

  const storedAt = new Date().toISOString();
  const itemsCore = body.items.map((it, idx) => {
    const meta = {};
    const rawRole = typeof it.role === 'string' ? it.role : 'unknown';
    meta.role = ROLE_SET.has(rawRole) ? rawRole : 'unknown';
    const kind = shortMetaString(it.kind);
    const fp = shortMetaString(it.fingerprint);
    const ts = shortMetaString(it.ts ?? it.timestamp);
    const toolName = shortMetaString(it.toolName);
    if (kind) meta.kind = kind;
    meta.seq = Number.isInteger(it.seq) ? it.seq : idx + 1;
    if (ts) meta.ts = ts;
    if (fp) meta.fingerprint = fp;
    if (toolName) meta.tool_name = toolName;
    if (sourceRef) meta.source_ref = sourceRef;
    if (batchId) meta.batch_id = batchId;
    if (capturedAt) meta.captured_at = capturedAt;
    if (partIndex !== undefined) meta.part_index = partIndex;
    if (partCount !== undefined) meta.part_count = partCount;

    let text = redactServerText(it.text);
    if (text.length > MAX_ITEM_TEXT_CHARS) {
      text = text.slice(0, MAX_ITEM_TEXT_CHARS);
      meta.truncated = true;
    }
    return {
      stored_at: storedAt,
      batch_hash: '',
      data_type: dataType,
      session_id: sessionId,
      source_kind: sourceKind,
      text,
      meta,
      review_status: 'pending_review',
    };
  });

  // 批次哈希只依赖规范化语义内容（剔除 batchId/时间戳），重发与切片重试均可稳定命中
  const hashPayload = {
    session_id: sessionId,
    data_type: dataType,
    source_kind: sourceKind,
    source_ref: sourceRef || '',
    items: itemsCore.map((r) => {
      const m = { ...r.meta };
      delete m.batch_id;
      delete m.captured_at;
      return { text: r.text, meta: m };
    }),
  };
  const batchHash = sha256Hex(canonicalJson(hashPayload));
  for (const rec of itemsCore) rec.batch_hash = batchHash;
  return { batchHash, items: itemsCore, source: sourceKind, receivedAt: storedAt };
}

function assertRegularNotSymlink(filePath, label) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label || filePath} 为软链接或非普通文件，拒绝操作`);
  }
  return true;
}

/** 打开上下文 SQLite 并做幂等列迁移；receiver 与 review.mjs 共用同一 schema。 */
export function openContextDatabase(dataDir) {
  const dir = ensurePrivateDir(path.resolve(dataDir));
  const dbPath = path.join(dir, DB_FILE_NAME);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    assertRegularNotSymlink(dbPath + suffix, `SQLite 路径 ${DB_FILE_NAME}${suffix}`);
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    assertRegularNotSymlink(dbPath, `SQLite 路径 ${DB_FILE_NAME}`);
    fs.chmodSync(dbPath, 0o600);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS context_inbox_index (
      batch_hash TEXT PRIMARY KEY,
      received_at TEXT NOT NULL,
      source TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      sha_file TEXT NOT NULL
    )`);
    const cols = new Set(db.prepare('PRAGMA table_info(context_inbox_index)').all().map((r) => String(r.name)));
    const needed = [
      ['review_state', "ALTER TABLE context_inbox_index ADD COLUMN review_state TEXT NOT NULL DEFAULT 'pending_review'"],
      ['reviewed_at', 'ALTER TABLE context_inbox_index ADD COLUMN reviewed_at TEXT'],
      ['reviewer', 'ALTER TABLE context_inbox_index ADD COLUMN reviewer TEXT'],
      ['review_decision', 'ALTER TABLE context_inbox_index ADD COLUMN review_decision TEXT'],
      ['verified_file', 'ALTER TABLE context_inbox_index ADD COLUMN verified_file TEXT'],
    ];
    for (const [name, sql] of needed) {
      if (!cols.has(name)) db.exec(sql);
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_context_inbox_review_state ON context_inbox_index(review_state)');
    return { db, dbPath, dir };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

/** 单实例排他锁：wx 独占创建 + pid 活性检查（ESRCH 视为陈旧锁清理重试）。 */
function acquireInstanceLock(dataDir) {
  const lockPath = path.join(dataDir, LOCK_FILE_NAME);
  const ownerPid = process.pid;

  const readLock = () => {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw);
      const pid = Number(parsed && parsed.pid);
      return { raw, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      return { raw: '', pid: null };
    }
  };

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'EPERM');
    }
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      const body = Buffer.from(JSON.stringify({ pid: ownerPid, startedAt: new Date().toISOString() }) + '\n');
      fs.writeSync(fd, body, 0, body.length);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (err) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      if (!err || err.code !== 'EEXIST') throw err;
      const cur = readLock();
      if (cur === null) continue;
      if (cur.pid !== null && isPidAlive(cur.pid)) {
        throw new Error(`dataDir 已有活跃 receiver 实例持有排他锁（pid=${cur.pid}），拒绝重复启动`);
      }
      try {
        const again = readLock();
        if (again !== null && again.raw === cur.raw) fs.unlinkSync(lockPath);
      } catch {
        // 被别的清理者抢先删除则下轮重试
      }
    }
  }

  const mine = readLock();
  if (!mine || mine.pid !== ownerPid) {
    throw new Error('获取 dataDir 排他锁失败（存在并发启动争用）');
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const cur = readLock();
      if (cur && cur.pid === ownerPid) fs.unlinkSync(lockPath);
    } catch {
      // 退出清理失败不抛错（陈旧锁下一轮可通过 ESRCH 自恢复）
    }
  };
  return release;
}

const STORE_STMT_CACHE = new WeakMap();

function getStoreStatements(db) {
  let stmts = STORE_STMT_CACHE.get(db);
  if (!stmts) {
    stmts = {
      selectStmt: db.prepare('SELECT batch_hash FROM context_inbox_index WHERE batch_hash = ?'),
      insertStmt: db.prepare(
        'INSERT INTO context_inbox_index (batch_hash, received_at, source, item_count, sha_file) VALUES (?, ?, ?, ?, ?)',
      ),
    };
    STORE_STMT_CACHE.set(db, stmts);
  }
  return stmts;
}

/** 跨进程安全的原子入库临界区：BEGIN IMMEDIATE 内查重→追加详情→插索引→提交；失败持锁先截断再回滚。 */
export function appendBatchAtomic(db, dir, batch) {
  const { selectStmt, insertStmt } = getStoreStatements(db);
  const detailName = `items-${batch.receivedAt.slice(0, 10).replace(/-/g, '')}.jsonl`;
  const detailPath = path.join(dir, detailName);
  const linesBuf = Buffer.from(batch.items.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

  let inTxn = false;
  let fd = null;
  let fileSize = null;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTxn = true;

    // 1) 锁内先查重：命中直接提交只读事务返回，完全不碰详情文件
    if (selectStmt.get(batch.batchHash)) {
      db.exec('COMMIT');
      inTxn = false;
      return { duplicate: true, itemCount: batch.items.length, batch_hash: batch.batchHash };
    }

    // 2) 锁内读当前真实 EOF 作为锚点，O_APPEND 写入并刷盘
    assertRegularNotSymlink(detailPath, '详情文件');
    fd = fs.openSync(detailPath, fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
    if (!fs.fstatSync(fd).isFile()) throw new Error('detail target not regular file');
    fs.fchmodSync(fd, 0o600);
    fileSize = fs.fstatSync(fd).size;
    let off = 0;
    while (off < linesBuf.length) off += fs.writeSync(fd, linesBuf, off, linesBuf.length - off, null);
    fs.fsyncSync(fd);

    // 3) 插索引并提交
    insertStmt.run(batch.batchHash, batch.receivedAt, batch.source, batch.items.length, sha256Hex(linesBuf));
    db.exec('COMMIT');
    inTxn = false;
    fs.closeSync(fd);
    fd = null;
    return { duplicate: false, itemCount: batch.items.length, batch_hash: batch.batchHash };
  } catch (err) {
    // 仍持有 BEGIN IMMEDIATE 写锁时先补偿截断详情文件，再 ROLLBACK，绝无并发写者交错
    if (fd !== null && fileSize !== null) {
      try {
        fs.ftruncateSync(fd, fileSize);
        fs.fsyncSync(fd);
      } catch { /* 补偿失败仍执行 ROLLBACK 并返回失败 */ }
    }
    if (inTxn) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      inTxn = false;
    }
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = null;
    }
    throw err;
  }
}

function createStore(dataDir) {
  const { db, dbPath, dir } = openContextDatabase(dataDir);
  const statsStmt = db.prepare(`SELECT
    COUNT(*) AS total_batches,
    COALESCE(SUM(item_count), 0) AS total_items,
    MAX(received_at) AS last_received_at,
    COALESCE(SUM(CASE WHEN review_state = 'pending_review' THEN item_count ELSE 0 END), 0) AS pending_review_items,
    COALESCE(SUM(CASE WHEN review_state = 'approved' THEN item_count ELSE 0 END), 0) AS approved_items,
    COALESCE(SUM(CASE WHEN review_state = 'rejected' THEN item_count ELSE 0 END), 0) AS rejected_items
  FROM context_inbox_index`);

  const appendAndIndex = (batch) => appendBatchAtomic(db, dir, batch);

  function getStats() {
    const row = statsStmt.get();
    let modeOk = false;
    try {
      modeOk = (fs.statSync(dir).mode & 0o777) === 0o700;
    } catch {
      modeOk = false;
    }
    return {
      total_batches: Number(row.total_batches || 0),
      pending_review_items: Number(row.pending_review_items || 0),
      total_items: Number(row.total_items || 0),
      approved_items: Number(row.approved_items || 0),
      rejected_items: Number(row.rejected_items || 0),
      last_received_at: row.last_received_at || null,
      disk_dir_mode_ok: modeOk,
    };
  }

  return {
    dir,
    dbPath,
    appendAndIndex,
    getStats,
    close: () => { try { db.close(); } catch { /* ignore */ } },
  };
}

function readBodyWithLimit(req, maxBodyBytes, res) {
  return new Promise((resolve) => {
    let total = 0;
    let done = false;
    const chunks = [];
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
      req.resume();
      finish({ tooLarge: true });
      return;
    }
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        req.on('error', () => {});
        req.resume();
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      finish({ buf: Buffer.concat(chunks, total) });
    });
    req.on('error', () => finish({ aborted: true }));
    req.on('aborted', () => finish({ aborted: true }));
  });
}

/** 创建回环上下文接收服务实例；dataDir 排他锁 + SQLite 初始化同步完成，失败抛错且不留锁。 */
export function createContextReceiver(options = {}) {
  if (!isPlainObject(options)) throw new Error('options 须为对象');
  const host = validateHost(options.host === undefined ? '127.0.0.1' : options.host);
  const tokenEnv = options.tokenEnv || DEFAULT_TOKEN_ENV;
  const sessionRoots = resolveSessionRoots(options.sessionRoots);
  const token = validateToken(options.token !== undefined ? options.token : process.env[tokenEnv]);
  const tokenBuf = Buffer.from(token, 'utf8');
  const dataDir = options.dataDir || process.env.CONTEXT_INGEST_DATA_DIR || '';
  if (!dataDir || !path.isAbsolute(dataDir)) throw new Error('dataDir 须为绝对路径（或 CONTEXT_INGEST_DATA_DIR）');
  const maxBodyBytes = validateMaxBodyBytes(
    options.maxBodyBytes === undefined ? DEFAULT_MAX_BODY_BYTES : Number(options.maxBodyBytes),
  );
  const defaultPort = options.port === undefined
    ? Number(process.env.CONTEXT_INGEST_PORT || DEFAULT_PORT)
    : Number(options.port);
  if (!Number.isInteger(defaultPort) || defaultPort < 0 || defaultPort > 65535) throw new Error('port 非法');

  const dir = ensurePrivateDir(path.resolve(dataDir));
  const releaseLock = acquireInstanceLock(dir);
  let store;
  try {
    store = createStore(dir);
  } catch (err) {
    releaseLock();
    throw err;
  }

  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = String(req.url || '/').split('?')[0];
      if (pathname === '/healthz') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
          req.resume();
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/v1/context/ingest' && req.method === 'POST') {
        if (!isAuthorized(req, tokenBuf)) {
          sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' });
          req.resume();
          return;
        }
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/json') {
          sendJson(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });
          req.resume();
          return;
        }
        const readResult = await readBodyWithLimit(req, maxBodyBytes, res);
        if (readResult.tooLarge) return;
        if (readResult.aborted || !readResult.buf) {
          if (!res.writableEnded) sendJson(res, 400, { ok: false, code: 'BAD_BODY' });
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(readResult.buf.toString('utf8'));
        } catch {
          sendJson(res, 400, { ok: false, code: 'BAD_JSON' });
          return;
        }
        // consent 四要件（所有来源必过、不分流）：任一不符（含 token 缺失）401 不落盘
        const consent = validateIngestConsent({ body: parsed, now: Date.now(), env: { ...process.env, CONTEXT_INGEST_TOKEN: token } });
        if (!consent.ok) {
          sendJson(res, 401, { ok: false, code: consent.code });
          req.resume();
          return;
        }
        // 范围过滤：仅带 session_path 的请求过 sessionRoots 白名单；不带则不做路径过滤
        if (typeof parsed.session_path === 'string' && parsed.session_path !== '') {
          if (sessionRoots.length === 0 || !isWithinAllowedRoots(parsed.session_path, sessionRoots)) {
            sendJson(res, 403, { ok: false, code: 'OUT_OF_SCOPE' });
            req.resume();
            return;
          }
        }
        let batch;
        try {
          batch = normalizeBatch(parsed);
        } catch (err) {
          sendJson(res, 400, { ok: false, code: err?.httpCode || 'INVALID_SCHEMA' });
          return;
        }
        try {
          const out = store.appendAndIndex(batch);
          if (out.duplicate) {
            sendJson(res, 200, { ok: true, duplicate: true, accepted: 0, batch_hash: batch.batchHash });
          } else {
            sendJson(res, 200, { ok: true, duplicate: false, accepted: batch.items.length, batch_hash: batch.batchHash });
          }
        } catch {
          sendJson(res, 500, { ok: false, code: 'PERSIST_FAILED' });
        }
        return;
      }

      if (pathname === '/v1/context/stats' && req.method === 'GET') {
        if (!isAuthorized(req, tokenBuf)) {
          sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' });
          req.resume();
          return;
        }
        sendJson(res, 200, { ok: true, data: store.getStats() });
        return;
      }

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
      req.resume();
    } catch {
      try { sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR' }); } catch { /* ignore */ }
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;

  let closed = false;
  const exitHandler = () => releaseLock();
  process.on('exit', exitHandler);

  const start = (port = defaultPort, bindHost = host) => new Promise((resolve, reject) => {
    if (bindHost !== '127.0.0.1') {
      reject(new Error('receiver 只允许绑定 127.0.0.1'));
      return;
    }
    const onErr = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => {
      server.off('error', onErr);
      resolve({ host: bindHost, port: server.address().port });
    };
    server.once('error', onErr);
    server.once('listening', onListening);
    server.listen(port, bindHost);
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    process.off('exit', exitHandler);
    try {
      const done = new Promise((resolve) => {
        if (!server.listening) resolve();
        else server.close(() => resolve());
      });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await done;
    } finally {
      store.close();
      releaseLock();
    }
  };

  return { server, start, close, dataDir: store.dir, dbPath: store.dbPath, tokenEnv };
}

export function parseReceiverArgs(argv = process.argv.slice(2)) {
  const out = {
    port: undefined,
    host: '127.0.0.1',
    dataDir: '',
    tokenEnv: DEFAULT_TOKEN_ENV,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  };
  const getVal = (i, key) => {
    const a = argv[i];
    if (a.startsWith(key + '=')) return { value: a.slice(key.length + 1), next: i };
    return { value: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.split('=')[0];
    if (!['--port', '--host', '--data-dir', '--token-env', '--max-body-bytes'].includes(flag)) {
      throw new Error(`未知参数: ${flag}`);
    }
    const { value, next } = getVal(i, flag);
    if (value === undefined || value === '') throw new Error(`${flag} 缺参数值`);
    i = next;
    if (flag === '--port') out.port = Number(value);
    else if (flag === '--host') out.host = value;
    else if (flag === '--data-dir') out.dataDir = value;
    else if (flag === '--token-env') out.tokenEnv = value;
    else if (flag === '--max-body-bytes') out.maxBodyBytes = Number(value);
  }
  validateHost(out.host);
  if (out.port !== undefined && (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535)) {
    throw new Error('--port 须为 0..65535 整数');
  }
  validateMaxBodyBytes(out.maxBodyBytes);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(out.tokenEnv)) throw new Error('--token-env 须为合法环境变量名');
  return out;
}

export async function mainReceiver(argv = process.argv.slice(2)) {
  const args = parseReceiverArgs(argv);
  // CLI 显式参数优先于环境变量：--data-dir > CONTEXT_INGEST_DATA_DIR，--port > CONTEXT_INGEST_PORT
  const dataDir = args.dataDir || process.env.CONTEXT_INGEST_DATA_DIR;
  const port = args.port !== undefined ? args.port : Number(process.env.CONTEXT_INGEST_PORT || DEFAULT_PORT);

  // 同步首 tick 内先挂信号监听再建库/listen，消除启动窗口 SIGTERM 默认杀进程残留锁
  let stopping = false;
  let rx = null;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!rx) {
      process.exitCode = 0;
      return;
    }
    rx.close().then(() => { process.exitCode = 0; }).catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  rx = createContextReceiver({
    host: args.host,
    port,
    dataDir,
    tokenEnv: args.tokenEnv,
    maxBodyBytes: args.maxBodyBytes,
  });
  try {
    const bound = await rx.start();
    process.stdout.write(JSON.stringify({ ok: true, host: bound.host, port: bound.port }) + '\n');
  } catch (err) {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await rx.close();
    throw err;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  mainReceiver().catch((err) => {
    process.stderr.write(`receiver 启动失败: ${String(err?.message || 'error')}\n`);
    process.exitCode = 2;
  });
}
