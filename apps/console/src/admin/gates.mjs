// gates.mjs · 门控判定、判据文件与阈值元数据只读视图 / Read-only gate judgments, criteria, thresholds
// 判据目录防路径遍历：只接受目录内普通 .json 文件，拒绝符号链接，question 截断 ≤200 字。
// Criteria files are basename-checked and never follow symlinks outside the configured directory.

import fs from 'node:fs';
import path from 'node:path';
import { HttpError, pageMeta, redactValue, shortStr, slicePage } from './http.mjs';
import { tableColumns, withReadDb } from './queries.mjs';

export function listJudgments(config, searchParams, pg) {
  const taskIds = searchParams.getAll('task_id');
  const taskFilter = taskIds[0] ?? null;
  if (taskIds.length > 1 || (taskFilter !== null && (taskFilter.length < 1 || taskFilter.length > 128))) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'task_id must appear at most once and have length 1..128');
  }
  const res = withReadDb(config.s1aDb, (db) => {
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get('judgments');
    if (!found) return { tableAvailable: false, rows: [], hasMore: false };
    const cols = new Set(tableColumns(db, 'judgments'));
    const wanted = ['id', 'ts', 'task_id', 'criterion_id', 'criterion_version', 'primitive',
      'verdict', 'action', 'provider', 'threshold_state', 'threshold_table_version', 'object_ref', 'created_at'];
    const present = wanted.filter((c) => cols.has(c));
    if (!present.includes('id')) return { tableAvailable: false, rows: [], hasMore: false };
    const filterSql = taskFilter && cols.has('task_id') ? ' WHERE "task_id" = ?' : '';
    const params = taskFilter && cols.has('task_id') ? [taskFilter] : [];
    const orderCol = cols.has('ts') ? 'ts' : 'id';
    const sql = `SELECT ${present.map((c) => `"${c}"`).join(', ')} FROM "judgments"${filterSql} ORDER BY "${orderCol}" DESC LIMIT ? OFFSET ?`;
    const rows = db.prepare(sql).all(...params, pg.limit + 1, pg.offset);
    const hasMore = rows.length > pg.limit;
    return { tableAvailable: true, hasMore, rows: rows.slice(0, pg.limit) };
  });
  if (!res.available) return { data: { available: false, reason: res.reason, items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  if (!res.data.tableAvailable) {
    return { data: { available: false, reason: 'judgments_table_missing', items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  }
  const items = res.data.rows.map((r) => {
    const clean = redactValue(r, 200);
    clean.created_at = clean.created_at ?? clean.ts ?? null;
    return clean;
  });
  return { data: { available: true, items }, metaPage: pageMeta(pg.limit, pg.offset, items.length, res.data.hasMore) };
}

export function listCriteria(config, pg) {
  const dir = config.s1aCriteriaDir;
  let entries = [];
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return { data: { available: false, reason: 'criteria_dir_missing', items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
    }
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.isSymbolicLink() && /^[A-Za-z0-9._-]+\.json$/.test(d.name) && path.basename(d.name) === d.name)
      .map((d) => d.name)
      .sort();
  } catch {
    return { data: { available: false, reason: 'criteria_dir_unreadable', items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  }
  const items = [];
  for (const name of entries) {
    try {
      const full = path.join(dir, name);
      if (path.dirname(full) !== path.resolve(dir)) continue;
      const realDir = fs.realpathSync(dir);
      if (path.dirname(fs.realpathSync(full)) !== realDir) continue;
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      const j = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!j || typeof j !== 'object') continue;
      items.push({
        file: name,
        criterion_id: typeof j.criterion_id === 'string' ? shortStr(j.criterion_id, 128) : null,
        criterion_version: j.criterion_version !== undefined ? shortStr(j.criterion_version, 64) : null,
        primitive: typeof j.primitive === 'string' ? shortStr(j.primitive, 32) : null,
        question: typeof j.question === 'string' ? shortStr(j.question, 200) : '',
        threshold_ref: typeof j.threshold_ref === 'string' ? shortStr(j.threshold_ref, 128) : null,
      });
    } catch { /* skip malformed criterion file */ }
  }
  const { page, metaPage } = slicePage(items, pg.limit, pg.offset);
  return { data: { available: true, total_files: items.length, items: page }, metaPage };
}

function readEgressThresholds(config) {
  const file = path.join(config.egressGateDir, 'thresholds.json');
  try {
    if (!fs.existsSync(file)) return { available: false, reason: 'egress_thresholds_missing' };
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return { available: false, reason: 'egress_thresholds_invalid_size' };
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object') return { available: false, reason: 'egress_thresholds_invalid_json' };
    const entries = Array.isArray(j.entries) ? j.entries : [];
    const scores = entries.map((e) => Number(e?.max_score)).filter((n) => Number.isFinite(n));
    const topScore = Number(j.max_score);
    return {
      available: true,
      table_version: j.table_version ?? null,
      lifecycle: typeof j.lifecycle === 'string' ? j.lifecycle : null,
      max_score: Number.isFinite(topScore) ? topScore : (scores.length ? scores[0] : null),
      has_signoff: Boolean(j.signoff),
      effective_at: typeof j.effective_at === 'string' ? j.effective_at : null,
      entry_count: entries.length,
    };
  } catch {
    return { available: false, reason: 'egress_thresholds_unreadable' };
  }
}

export function getThresholds(config) {
  const s1a = withReadDb(config.s1aDb, (db) => {
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get('thresholds');
    if (!found) return { tableAvailable: false, items: [] };
    const cols = new Set(tableColumns(db, 'thresholds'));
    const wanted = ['id', 'version', 'tenant_id', 'reviewed_at', 'rejected_at', 'retired_at'].filter((c) => cols.has(c));
    if (!wanted.includes('id')) return { tableAvailable: false, items: [] };
    const order = cols.has('version') ? ' ORDER BY "version" DESC LIMIT 200' : ' LIMIT 200';
    const rows = db.prepare(`SELECT ${wanted.map((c) => `"${c}"`).join(', ')} FROM "thresholds"${order}`).all();
    const items = rows.map((r) => {
      const clean = redactValue(r, 100);
      clean.status = clean.retired_at ? 'retired' : (clean.rejected_at ? 'rejected' : (clean.reviewed_at ? 'reviewed' : 'pending'));
      return clean;
    });
    return { tableAvailable: true, items };
  });
  const s1aOut = !s1a.available
    ? { available: false, reason: s1a.reason, items: [] }
    : (s1a.data.tableAvailable ? { available: true, items: s1a.data.items } : { available: false, reason: 'thresholds_table_missing', items: [] });
  return { available: true, s1a: s1aOut, egress: readEgressThresholds(config) };
}
