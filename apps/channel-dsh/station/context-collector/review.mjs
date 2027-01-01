#!/usr/bin/env node
/**
 * review.mjs · 服务器本机人审闭环 CLI（不走 ingest HTTP 自证）
 * 用法：
 *   node review.mjs --data-dir <dir> list [--limit 20]
 *   node review.mjs --data-dir <dir> approve --batch <hash> [--batches h1,h2] [--reviewer boss]
 *   node review.mjs --data-dir <dir> reject  --batch <hash> [--batches h1,h2] [--reviewer boss]
 *   node review.mjs --data-dir <dir> delete  --id <16hex> --reviewer <name>
 * 铁律：只有 approve 批次的内容才追加进 verified/verified-items-YYYYMMDD.jsonl（0700/0600）；
 * reject 只改索引审核状态绝不写 verified；approve 幂等（已 approved 不重复追加）；
 * delete 追加 verified/tombstones.jsonl 墓碑并把对应行原位改写 "deleted":true（不物理删行，原子 rename）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { ensurePrivateDir } from './lib.mjs';
import { openContextDatabase } from './receiver.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeHashes({ batch, batches }) {
  const list = [];
  if (batch !== undefined) list.push(batch);
  if (batches !== undefined) {
    for (const b of Array.isArray(batches) ? batches : String(batches).split(',')) {
      if (String(b).trim()) list.push(String(b).trim());
    }
  }
  const out = [...new Set(list.map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
  if (out.length === 0) throw new Error('须指定 --batch <hash> 或 --batches h1,h2');
  for (const h of out) {
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`batch_hash 须为 64 位十六进制 sha256: ${h.slice(0, 16)}…`);
  }
  return out;
}

function normalizeReviewer(reviewer) {
  const r = reviewer === undefined ? 'local-admin' : String(reviewer).trim();
  if (!r) throw new Error('--reviewer 须为非空字符串');
  return r.slice(0, 128);
}

function listDetailFileNames(dataDir) {
  const out = [];
  for (const name of fs.readdirSync(dataDir)) {
    if (!/^items-\d{8}\.jsonl$/.test(name)) continue;
    try {
      const st = fs.lstatSync(path.join(dataDir, name));
      if (st.isFile() && !st.isSymbolicLink()) out.push(name);
    } catch {
      // 扫描瞬间被清理的文件跳过
    }
  }
  return out.sort();
}

/** 流式逐行扫描详情文件（不把整个详情文件吞进内存），只对目标 batch_hash 调 onMatch。 */
async function streamBatchItems(dataDir, targetHashes, onMatch) {
  for (const name of listDetailFileNames(dataDir)) {
    const input = fs.createReadStream(path.join(dataDir, name), { encoding: 'utf8' });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let stop = false;
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let rec = null;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || !targetHashes.has(rec.batch_hash)) continue;
        const keepGoing = await onMatch(rec, name);
        if (keepGoing === false) { stop = true; break; }
      }
    } finally {
      rl.close();
      input.destroy();
    }
    if (stop) return;
  }
}

function queryReviewCounts(db) {
  const rows = db.prepare(
    'SELECT review_state, COUNT(*) AS batches, COALESCE(SUM(item_count), 0) AS items FROM context_inbox_index GROUP BY review_state',
  ).all();
  const counts = {
    pending_review: { batches: 0, items: 0 },
    approved: { batches: 0, items: 0 },
    rejected: { batches: 0, items: 0 },
  };
  for (const r of rows) {
    const key = String(r.review_state);
    counts[key] = { batches: Number(r.batches || 0), items: Number(r.items || 0) };
  }
  return counts;
}

/** 只读列出 review_state='pending_review' 的批次及首条脱敏文本摘要预览。 */
export async function listPendingReviews({ dataDir, limit = 20 } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('dataDir 须为绝对路径');
  const lim = Number.isInteger(Number(limit)) ? Math.max(1, Math.min(500, Number(limit))) : 20;
  const { db } = openContextDatabase(dataDir);
  try {
    const rows = db.prepare(
      "SELECT batch_hash, received_at, source, item_count FROM context_inbox_index WHERE review_state = 'pending_review' ORDER BY received_at ASC, rowid ASC LIMIT ?",
    ).all(lim);
    const wanted = new Set(rows.map((r) => String(r.batch_hash)));
    const previews = new Map();
    await streamBatchItems(dataDir, wanted, (rec) => {
      if (!previews.has(rec.batch_hash)) {
        previews.set(rec.batch_hash, String(rec.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120));
      }
      return previews.size < wanted.size;
    });
    const batches = rows.map((r) => ({
      batch_hash: String(r.batch_hash),
      received_at: r.received_at,
      source: r.source,
      item_count: Number(r.item_count),
      preview: previews.get(r.batch_hash) || '',
    }));
    return { ok: true, command: 'list', batches, counts: queryReviewCounts(db) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * 尾行收尾保护：末字节非 \n 时，若末段是可 JSON.parse 的完整 JSON 只补写 \n 绝不删数据；
 * 若为半行残尾且含任一已 approved hash 则不动保护；其余未提交撕裂尾截到最后换行后并 fsync。
 * 返回可回滚快照（或 null 表示未改动）。
 */
function repairUnterminatedTail(filePath, approvedHashes = new Set()) {
  const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('verified 文件为软链接或非普通文件');

  const fd = fs.openSync(filePath, fs.constants.O_RDWR | NO_FOLLOW);
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return null;
    const one = Buffer.allocUnsafe(1);
    fs.readSync(fd, one, 0, 1, size - 1);
    if (one[0] === 0x0a) return null;

    const CHUNK = 1024 * 1024;
    let cursor = size;
    let lastNlAbs = -1;
    while (cursor > 0 && lastNlAbs < 0) {
      const start = Math.max(0, cursor - CHUNK);
      const len = cursor - start;
      const buf = Buffer.allocUnsafe(len);
      let ro = 0;
      while (ro < len) {
        const n = fs.readSync(fd, buf, ro, len - ro, start + ro);
        if (n === 0) break;
        ro += n;
      }
      const idx = buf.subarray(0, ro).lastIndexOf(0x0a);
      if (idx >= 0) { lastNlAbs = start + idx; break; }
      cursor = start;
    }
    const keepBytes = lastNlAbs >= 0 ? lastNlAbs + 1 : 0;
    const removedLen = size - keepBytes;
    const removedTail = Buffer.allocUnsafe(removedLen);
    let toRead = 0;
    while (toRead < removedLen) {
      const n = fs.readSync(fd, removedTail, toRead, removedLen - toRead, keepBytes + toRead);
      if (n === 0) break;
      toRead += n;
    }
    const tailBuf = removedTail.subarray(0, toRead);

    // 1) 完整 JSON 只缺末尾换行：直接补一个换行字节，绝不截断丢数据
    let parseOk = false;
    try {
      JSON.parse(tailBuf.toString('utf8'));
      parseOk = true;
    } catch {
      parseOk = false;
    }
    if (parseOk) {
      fs.writeSync(fd, Buffer.from([0x0a]), 0, 1, size);
      fs.fsyncSync(fd);
      return { mode: 'append_nl', filePath, keepBytes: size, preSize: size, removedTail: Buffer.alloc(0) };
    }

    // 2) 半行残尾若包含已 approved 批 hash 则保护不动（由调用方在目标追加前补 \n 分隔），绝不删字节
    const tailText = tailBuf.toString('utf8');
    for (const ah of approvedHashes) {
      if (ah && tailText.includes(ah)) return { preservedForeignTail: true, filePath };
    }

    // 3) 未提交批次的撕裂残尾：截到最后换行后并记录可回滚快照
    fs.ftruncateSync(fd, keepBytes);
    fs.fsyncSync(fd);
    return { mode: 'truncate_torn', filePath, keepBytes, preSize: size, removedTail: Buffer.from(tailBuf) };
  } finally {
    fs.closeSync(fd);
  }
}

/** 事务失败时精确恢复改动前的文件长度与尾部字节。 */
function restoreTailSnapshots(snaps) {
  for (let i = snaps.length - 1; i >= 0; i--) {
    const s = snaps[i];
    try {
      const fd = fs.openSync(s.filePath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
      try {
        if (s.mode === 'append_nl') {
          fs.ftruncateSync(fd, s.preSize);
          fs.fsyncSync(fd);
          continue;
        }
        fs.ftruncateSync(fd, s.keepBytes);
        let off = 0;
        while (off < s.removedTail.length) {
          off += fs.writeSync(fd, s.removedTail, off, s.removedTail.length - off, s.keepBytes + off);
        }
        fs.ftruncateSync(fd, s.preSize);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // 尽力恢复，不掩盖原始失败
    }
  }
}

function listVerifiedFilesSorted(verifiedDir) {
  if (!fs.existsSync(verifiedDir)) return [];
  return fs.readdirSync(verifiedDir).filter((name) => {
    if (!/^verified-items-\d{8}\.jsonl$/.test(name)) return false;
    try {
      const st = fs.lstatSync(path.join(verifiedDir, name));
      return st.isFile() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }).sort();
}

/** 流式统计 verified 文件中该 hash 完整行数，同时累计 text 多重集计数（供差集去重扣减）。 */
async function countExistingInVerified(filePath, hash, textCounts) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('verified target 为软链接或非普通文件');

  let count = 0;
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.batch_hash === hash) {
          count += 1;
          if (textCounts && typeof r.text === 'string') {
            textCounts.set(r.text, (textCounts.get(r.text) || 0) + 1);
          }
        }
      } catch {
        // 坏行不计入有效已写行
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
  return count;
}

/** approve 批次：单次扫描收集全部目标详情；锁内按目标 verified 已有行数只补差集再提交索引。 */
export async function approveBatches({ dataDir, batch, batches, reviewer } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('dataDir 须为绝对路径');
  const hashes = normalizeHashes({ batch, batches });
  const who = normalizeReviewer(reviewer);
  const dir = ensurePrivateDir(path.resolve(dataDir));
  const { db } = openContextDatabase(dir);
  const results = [];
  const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

  try {
    const selectStmt = db.prepare('SELECT batch_hash, review_state, item_count FROM context_inbox_index WHERE batch_hash = ?');
    const updateStmt = db.prepare(
      "UPDATE context_inbox_index SET review_state = 'approved', reviewed_at = ?, reviewer = ?, review_decision = 'approved', verified_file = ? WHERE batch_hash = ?",
    );

    // 1) 先读索引挑出仍需处理的批次，锁外一次性合并扫描所有详情文件（已提交批次详情行不可变）
    const wanted = new Set();
    for (const hash of hashes) {
      const r = selectStmt.get(hash);
      if (r && r.review_state !== 'approved') wanted.add(hash);
    }
    const detailByHash = new Map();
    for (const h of wanted) detailByHash.set(h, []);
    if (wanted.size > 0) {
      await streamBatchItems(dir, wanted, (rec) => {
        detailByHash.get(rec.batch_hash).push(rec);
        return true;
      });
    }

    // 2) 逐批短事务：锁内二次查 review_state 防并发重复，再按目标 verified 已有行数补差集后提交
    for (const hash of hashes) {
      let fd = null;
      let anchorSize = null;
      let inTxn = false;
      const tailSnaps = [];
      let preservedForeignTail = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTxn = true;
        const row = selectStmt.get(hash);
        if (!row) {
          db.exec('ROLLBACK');
          inTxn = false;
          results.push({ batch_hash: hash, ok: false, code: 'NOT_FOUND' });
          continue;
        }
        if (row.review_state === 'approved') {
          db.exec('ROLLBACK');
          inTxn = false;
          results.push({ batch_hash: hash, ok: true, already: true, review_state: 'approved' });
          continue;
        }

        const matched = detailByHash.get(hash) || [];
        if (matched.length !== Number(row.item_count)) {
          throw new Error(`batch item count mismatch: index=${row.item_count} detail=${matched.length}`);
        }

        const nowIso = new Date().toISOString();
        const verifiedDir = ensurePrivateDir(path.join(dir, 'verified'));
        const verifiedName = `verified-items-${nowIso.slice(0, 10).replace(/-/g, '')}.jsonl`;
        const verifiedPath = path.join(verifiedDir, verifiedName);

        // 锁内先对所有已有 verified 文件收尾（完整 JSON 补换行、非 approved 撕裂残尾截断），再跨文件合计
        const approvedRows = db.prepare("SELECT batch_hash FROM context_inbox_index WHERE review_state = 'approved'").all();
        const approvedHashes = new Set(approvedRows.map((r) => String(r.batch_hash)));
        const existingFiles = listVerifiedFilesSorted(verifiedDir);
        if (!existingFiles.includes(verifiedName)) existingFiles.push(verifiedName);
        existingFiles.sort();
        for (const name of existingFiles) {
          const snap = repairUnterminatedTail(path.join(verifiedDir, name), approvedHashes);
          if (snap && snap.preservedForeignTail) preservedForeignTail = true;
          else if (snap) tailSnaps.push(snap);
        }
        const textCounts = new Map();
        for (const name of listVerifiedFilesSorted(verifiedDir)) {
          await countExistingInVerified(path.join(verifiedDir, name), hash, textCounts);
        }

        const outRecs = matched.map((rec) => ({
          verified_at: nowIso,
          reviewer: who,
          batch_hash: hash,
          text: rec.text,
          meta: isPlainObject(rec.meta) ? rec.meta : {},
          session_id: rec.session_id ?? null,
          data_type: rec.data_type ?? null,
        }));
        // R4-2：按 text 多重集扣减，返回 resumed_existing + written === item_count
        const toAppend = [];
        let resumedExisting = 0;
        for (const rec of outRecs) {
          const have = textCounts.get(rec.text) || 0;
          if (have > 0) {
            textCounts.set(rec.text, have - 1);
            resumedExisting += 1;
          } else {
            toAppend.push(rec);
          }
        }

        fd = fs.openSync(verifiedPath, fs.constants.O_APPEND | fs.constants.O_RDWR | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
        if (!fs.fstatSync(fd).isFile()) throw new Error('verified target not regular file');
        fs.fchmodSync(fd, 0o600);
        anchorSize = fs.fstatSync(fd).size;
        // 若目标文件末尾非换行（例如受保护的 approved 残段），在 payload 前补 '\n' 分隔避免 } 与 { 粘连
        let leadNl = false;
        if (anchorSize > 0) {
          const lastB = Buffer.allocUnsafe(1);
          fs.readSync(fd, lastB, 0, 1, anchorSize - 1);
          if (lastB[0] !== 0x0a) leadNl = true;
        }
        if (toAppend.length > 0 || leadNl) {
          const body = toAppend.map((r) => JSON.stringify(r)).join('\n');
          const textPart = (leadNl ? '\n' : '') + (toAppend.length > 0 ? body + '\n' : '');
          const payload = Buffer.from(textPart, 'utf8');
          let off = 0;
          while (off < payload.length) off += fs.writeSync(fd, payload, off, payload.length - off, null);
          fs.fsyncSync(fd);
        }

        updateStmt.run(nowIso, who, verifiedName, hash);
        db.exec('COMMIT');
        inTxn = false;
        fs.closeSync(fd);
        fd = null;
        results.push({
          batch_hash: hash, ok: true, already: false, review_state: 'approved',
          written: toAppend.length, resumed_existing: resumedExisting,
          preserved_foreign_tail: preservedForeignTail, verified_file: verifiedName,
        });
      } catch {
        if (fd !== null && anchorSize !== null) {
          try { fs.ftruncateSync(fd, anchorSize); fs.fsyncSync(fd); } catch { /* ignore */ }
        }
        if (tailSnaps.length > 0) restoreTailSnapshots(tailSnaps);
        if (inTxn) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          inTxn = false;
        }
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          fd = null;
        }
        results.push({ batch_hash: hash, ok: false, code: 'APPROVE_FAILED' });
      }
    }
    return { ok: results.every((r) => r.ok), command: 'approve', results, counts: queryReviewCounts(db) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** reject 批次：只标记索引状态，绝不写 verified；已 approved 批次拒改判防 verified 不一致。 */
export function rejectBatches({ dataDir, batch, batches, reviewer } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('dataDir 须为绝对路径');
  const hashes = normalizeHashes({ batch, batches });
  const who = normalizeReviewer(reviewer);
  const dir = ensurePrivateDir(path.resolve(dataDir));
  const { db } = openContextDatabase(dir);
  const results = [];
  try {
    const selectStmt = db.prepare('SELECT batch_hash, review_state FROM context_inbox_index WHERE batch_hash = ?');
    const updateStmt = db.prepare(
      "UPDATE context_inbox_index SET review_state = 'rejected', reviewed_at = ?, reviewer = ?, review_decision = 'rejected' WHERE batch_hash = ?",
    );
    for (const hash of hashes) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = selectStmt.get(hash);
        if (!row) {
          db.exec('ROLLBACK');
          results.push({ batch_hash: hash, ok: false, code: 'NOT_FOUND' });
          continue;
        }
        if (row.review_state === 'rejected') {
          db.exec('ROLLBACK');
          results.push({ batch_hash: hash, ok: true, already: true, review_state: 'rejected' });
          continue;
        }
        if (row.review_state === 'approved') {
          db.exec('ROLLBACK');
          results.push({ batch_hash: hash, ok: false, code: 'ALREADY_APPROVED' });
          continue;
        }
        updateStmt.run(new Date().toISOString(), who, hash);
        db.exec('COMMIT');
        results.push({ batch_hash: hash, ok: true, already: false, review_state: 'rejected' });
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        results.push({ batch_hash: hash, ok: false, code: 'REJECT_FAILED' });
      }
    }
    return { ok: results.every((r) => r.ok), command: 'reject', results, counts: queryReviewCounts(db) };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** delete 单条已审经验：追加墓碑 + 原位改写 "deleted":true（经临时文件 + 原子 rename）；不物理删行。 */
export function deleteVerifiedItem({ dataDir, id, reviewer } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new Error('dataDir 须为绝对路径');
  if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw new Error('--id 须为 16 位十六进制派生 id');
  const who = normalizeReviewer(reviewer);
  const dir = ensurePrivateDir(path.resolve(dataDir));
  const verifiedDir = ensurePrivateDir(path.join(dir, 'verified'));
  const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;
  const expId = (rec) => crypto.createHash('sha256').update(`${String(rec.batch_hash ?? '')}\n${String(rec.text ?? '')}`, 'utf8').digest('hex').slice(0, 16);
  let target = null;
  for (const name of listVerifiedFilesSorted(verifiedDir)) {
    const filePath = path.join(verifiedDir, name);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    const idx = lines.findIndex((line) => {
      let rec; try { rec = JSON.parse(line); } catch { return false; }
      return rec && typeof rec === 'object' && typeof rec.text === 'string' && rec.deleted !== true && expId(rec) === id;
    });
    if (idx < 0) continue;
    target = { filePath, lines, idx, name };
    break;
  }
  if (!target) return { ok: false, command: 'delete', code: 'NOT_FOUND', id };
  const rec = JSON.parse(target.lines[target.idx]);
  const deletedAt = new Date().toISOString();
  target.lines[target.idx] = JSON.stringify({ ...rec, deleted: true });
  const tmp = `${target.filePath}.delete-${process.pid}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW, 0o600);
  try { fs.writeFileSync(fd, target.lines.join('\n'), 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, target.filePath);
  const tombFd = fs.openSync(path.join(verifiedDir, 'tombstones.jsonl'), fs.constants.O_APPEND | fs.constants.O_RDWR | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
  try { fs.writeSync(tombFd, JSON.stringify({ id, deleted_at: deletedAt, deleted_by: who }) + '\n'); fs.fsyncSync(tombFd); } finally { fs.closeSync(tombFd); }
  return { ok: true, command: 'delete', id, deleted_at: deletedAt, deleted_by: who, verified_file: target.name };
}

export function parseReviewArgs(argv = process.argv.slice(2)) {
  const out = {
    dataDir: process.env.CONTEXT_INGEST_DATA_DIR || '',
    command: '',
    limit: 20,
    batch: undefined,
    batches: undefined,
    reviewer: undefined,
    id: undefined,
  };
  const valueFlags = new Set(['--data-dir', '--limit', '--batch', '--batches', '--reviewer', '--id']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valueFlags.has(a) || [...valueFlags].some((f) => a.startsWith(f + '='))) {
      const eq = a.indexOf('=');
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      let val = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (val === undefined) { val = argv[i + 1]; i += 1; }
      if (val === undefined || val === '') throw new Error(`${flag} 缺参数值`);
      if (flag === '--data-dir') out.dataDir = val;
      else if (flag === '--limit') out.limit = Number(val);
      else if (flag === '--batch') out.batch = val;
      else if (flag === '--batches') out.batches = val;
      else if (flag === '--reviewer') out.reviewer = val;
      else if (flag === '--id') out.id = val;
    } else if (['list', 'approve', 'reject', 'delete'].includes(a) && !out.command) {
      out.command = a;
    } else {
      throw new Error(`未知参数: ${a}`);
    }
  }
  if (!out.dataDir || !path.isAbsolute(out.dataDir)) throw new Error('须指定绝对路径 --data-dir（或 CONTEXT_INGEST_DATA_DIR）');
  if (!['list', 'approve', 'reject', 'delete'].includes(out.command)) throw new Error('须指定子命令 list、approve、reject 或 delete');
  if (out.command === 'delete') {
    if (out.id === undefined) throw new Error('delete 须指定 --id <16hex>');
    if (out.reviewer === undefined) throw new Error('delete 须指定 --reviewer <name>');
    return out;
  }
  if (!Number.isInteger(out.limit) || out.limit < 1 || out.limit > 500) throw new Error('--limit 须为 1..500 整数');
  return out;
}

export async function mainReview(argv = process.argv.slice(2)) {
  const args = parseReviewArgs(argv);
  const input = { dataDir: args.dataDir, limit: args.limit, batch: args.batch, batches: args.batches, reviewer: args.reviewer, id: args.id };
  const result = args.command === 'list'
    ? await listPendingReviews(input)
    : args.command === 'approve'
      ? await approveBatches(input)
      : args.command === 'reject' ? rejectBatches(input) : deleteVerifiedItem(input);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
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
  mainReview().catch((err) => {
    process.stderr.write(`review 执行失败: ${String(err?.message || 'error')}\n`);
    process.exitCode = 2;
  });
}
