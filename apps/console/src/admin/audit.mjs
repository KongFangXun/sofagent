// audit.mjs · Seal 审计留痕只读尾部解析 / Read-only tail reader for the seal trail JSONL
// 只读文件末尾 ≤4MB 文本切片（最多解析 5000 行），绝不调用 seal record，绝不接触 HMAC 密钥。
// Never writes to the trail, never shells out, never reads or exposes signing keys.

import fs from 'node:fs';
import { HttpError, shortStr } from './http.mjs';

const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 5000;

function readTrailTail(file, maxBytes = TAIL_BYTES) {
  let fd = null;
  try {
    if (!file || !fs.existsSync(file)) return { available: false, reason: 'trail_file_missing' };
    const st = fs.statSync(file);
    if (!st.isFile()) return { available: false, reason: 'trail_path_not_file' };
    const start = Math.max(0, st.size - maxBytes);
    const length = st.size - start;
    const buf = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const allLines = text.split('\n').filter((l) => l.trim().length > 0);
    const lines = allLines.slice(-MAX_LINES);
    const records = [];
    for (const line of lines) {
      try {
        const j = JSON.parse(line);
        if (j && typeof j === 'object') records.push(j);
      } catch { /* ignore partial or malformed trailing line */ }
    }
    return {
      available: true,
      records,
      tail_window: true,
      truncated_tail: start > 0 || allLines.length > MAX_LINES,
      file_size: st.size,
    };
  } catch {
    return { available: false, reason: 'trail_read_failed' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function getAuditStatus(config) {
  const t = readTrailTail(config.sealTrailFile);
  if (!t.available) return { available: false, reason: t.reason };
  let recordCount = 0;
  let checkCount = 0;
  let otherCount = 0;
  let lastTs = null;
  let maxSeq = null;
  for (const r of t.records) {
    if (r.action === 'record') recordCount += 1;
    else if (r.action === 'check') checkCount += 1;
    else otherCount += 1;
    if (typeof r.ts === 'string') lastTs = r.ts;
    if (Number.isFinite(r.seq) && (maxSeq === null || r.seq > maxSeq)) maxSeq = r.seq;
  }
  return {
    available: true,
    mode: 'tail_window_read_only',
    window_limit: MAX_LINES,
    sample_records: t.records.length,
    total_records: t.records.length,
    record_count: recordCount,
    check_count: checkCount,
    other_action_count: otherCount,
    last_record_ts: lastTs,
    height: maxSeq,
    tail_truncated: t.truncated_tail,
    file_size: t.file_size,
  };
}

export function listAuditEvents(config, searchParams) {
  const taskId = searchParams.get('task_id');
  if (taskId !== null && (taskId.length < 1 || taskId.length > 128)) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'task_id length must be 1..128');
  }
  const t = readTrailTail(config.sealTrailFile);
  if (!t.available) return { available: false, reason: t.reason, items: [] };
  const matched = [];
  for (let i = t.records.length - 1; i >= 0 && matched.length < 50; i -= 1) {
    const r = t.records[i];
    if (taskId !== null && r.taskId !== taskId) continue;
    matched.push({
      seq: Number.isFinite(r.seq) ? r.seq : null,
      ts: typeof r.ts === 'string' ? shortStr(r.ts, 64) : null,
      surface: typeof r.surface === 'string' ? shortStr(r.surface, 32) : null,
      action: typeof r.action === 'string' ? shortStr(r.action, 32) : null,
      verdict: typeof r.verdict === 'string' ? shortStr(r.verdict, 32) : null,
      taskId: typeof r.taskId === 'string' ? shortStr(r.taskId, 128) : null,
      subject: typeof r.subject === 'string' ? shortStr(r.subject, 120) : null,
    });
  }
  return { available: true, sample_window: true, items: matched };
}
