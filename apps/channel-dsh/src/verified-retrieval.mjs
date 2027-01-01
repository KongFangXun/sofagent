/**
 * verified-retrieval.mjs · 已审组织经验只读检索（worker 回合内主动检索面）
 *   - 只读：绝不创建/改写/删除文件；只扫描 dir 下 verified-items-YYYYMMDD.jsonl 普通非软链文件（O_NOFOLLOW）。
 *   - 墓碑协议：dir/tombstones.jsonl（{ id, deleted_at, deleted_by }）内 id 不出现在结果；不存在视为空；行级 "deleted":true 也跳过。
 *   - 派生 id = sha256(batch_hash + '\n' + text).slice(0, 16)（纯派生、不落库）；坏行跳过不抛；按 verified_at 倒序；budgetChars 截断。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TOMBSTONE_FILE = 'tombstones.jsonl';
export const SNIPPET_CHARS = 200;
export const MAX_QUERY_CHARS = 200;
export const MAX_LIMIT = 20;
export const DEFAULT_LIMIT = 5;
export const MAX_BUDGET_CHARS = 4000;
export const DEFAULT_BUDGET_CHARS = 4000;
const VERIFIED_FILE_RE = /^verified-items-\d{8}\.jsonl$/;
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

/** 派生 id：与 lib.mjs:itemFingerprint 同构（sha256(batch_hash + '\n' + text) 取前 16 位十六进制）。 */
export function deriveExpId(batchHash, text) {
  return crypto.createHash('sha256').update(`${String(batchHash ?? '')}\n${String(text ?? '')}`, 'utf8').digest('hex').slice(0, 16);
}

/** 参数校验：q 非空字符串 ≤200 字；limit 1..20 默认 5；budgetChars 1..4000 默认 4000。 */
function resolveArgs(q, limit, budgetChars) {
  if (typeof q !== 'string') throw new TypeError('q must be a non-empty string');
  if (q.trim().length === 0) throw new RangeError('q must not be empty');
  if ([...q].length > MAX_QUERY_CHARS) throw new RangeError(`q must be at most ${MAX_QUERY_CHARS} characters`);
  const lim = limit === undefined || limit === null ? DEFAULT_LIMIT : limit;
  if (!Number.isInteger(lim) || lim < 1 || lim > MAX_LIMIT) throw new RangeError(`limit must be an integer in 1..${MAX_LIMIT}`);
  const budget = budgetChars === undefined || budgetChars === null ? DEFAULT_BUDGET_CHARS : budgetChars;
  if (!Number.isInteger(budget) || budget < 1 || budget > MAX_BUDGET_CHARS) throw new RangeError(`budgetChars must be an integer in 1..${MAX_BUDGET_CHARS}`);
  return { query: q.toLowerCase(), lim, budget };
}

function listVerifiedFiles(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((name) => VERIFIED_FILE_RE.test(name)).filter((name) => {
    try {
      const st = fs.lstatSync(path.join(dir, name));
      return st.isFile() && !st.isSymbolicLink();
    } catch { return false; }
  }).sort();
}

/** O_RDONLY|O_NOFOLLOW 打开并复核普通文件后按行读取；任何异常返回 []。 */
function readLinesSafe(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
    if (!fs.fstatSync(fd).isFile()) return [];
    return fs.readFileSync(fd, 'utf8').split('\n');
  } catch { return []; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/** 读墓碑 id 集合；文件不存在/不可读/坏行一律容错为空或跳过。 */
export function loadTombstones(dir) {
  const ids = new Set();
  for (const line of readLinesSafe(path.join(dir, TOMBSTONE_FILE))) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); } catch { continue; }
    if (rec && typeof rec === 'object' && typeof rec.id === 'string' && rec.id) ids.add(rec.id);
  }
  return ids;
}

/**
 * searchVerified(dir, { q, limit, budgetChars, now }) → { ok:true, items:[{ id, snippet, verified_at, session_id, data_type }], truncated }
 *   大小写不敏感子串匹配 text 与 JSON.stringify(meta)；命中按 verified_at 倒序；snippet = text 前 200 字；只读。
 */
export function searchVerified(dir, { q, limit, budgetChars, now } = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('dir must be a non-empty string');
  const { query, lim, budget } = resolveArgs(q, limit, budgetChars);
  void now; // 预留：当前不依赖时钟，保证只读检索结果与时间无关

  const tombstoned = loadTombstones(dir);
  const hits = [];
  for (const name of listVerifiedFiles(dir)) {
    for (const line of readLinesSafe(path.join(dir, name))) {
      const s = line.trim();
      if (!s) continue;
      let row;
      try { row = JSON.parse(s); } catch { continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      if (row.deleted === true || typeof row.text !== 'string' || row.text === '') continue;
      const metaText = row.meta === undefined ? '' : JSON.stringify(row.meta);
      if (!row.text.toLowerCase().includes(query) && !metaText.toLowerCase().includes(query)) continue;
      const id = deriveExpId(row.batch_hash, row.text);
      if (tombstoned.has(id)) continue;
      const ts = Date.parse(String(row.verified_at ?? ''));
      hits.push({
        id,
        snippet: [...row.text].slice(0, SNIPPET_CHARS).join(''),
        verified_at: typeof row.verified_at === 'string' ? row.verified_at : null,
        session_id: typeof row.session_id === 'string' ? row.session_id : null,
        data_type: typeof row.data_type === 'string' ? row.data_type : null,
        _ts: Number.isFinite(ts) ? ts : -Infinity,
        _ord: hits.length,
      });
    }
  }
  hits.sort((a, b) => (b._ts - a._ts) || (a._ord - b._ord));

  const items = [];
  let used = 0;
  let truncated = false;
  for (const h of hits) {
    if (items.length >= lim || used + h.snippet.length > budget) { truncated = true; break; }
    used += h.snippet.length;
    items.push({ id: h.id, snippet: h.snippet, verified_at: h.verified_at, session_id: h.session_id, data_type: h.data_type });
  }
  return { ok: true, items, truncated };
}
