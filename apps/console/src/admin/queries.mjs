// queries.mjs · 主仓四账与 DSH 票据只读查询 / Read-only queries over console ledger and DSH tickets
// 全部使用 DatabaseSync(path, { readOnly: true }) + 参数绑定 ?；库或表缺失优雅降级不抛 500。
// All SQL values are bound parameters; identifiers come only from fixed whitelist tables below.

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { HttpError, pageMeta, redactValue, shortStr } from './http.mjs';

export const TICKET_STATES = Object.freeze([
  'pending', 'queued', 'assigned', 'running', 'in_progress', 'waiting',
  'ended', 'done', 'completed', 'blocked', 'failed', 'cancelled', 'canceled',
]);

const ALLOWED_TABLES = new Set([
  'ticket', 'object_state', 'handoff_record', 'approval', 'task_link',
  'identity', 'role_grant', 'bot_binding', 'judgments', 'thresholds',
]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quoteIdent = (name) => {
  if (!IDENT_RE.test(name)) throw new Error('UNSAFE_IDENTIFIER');
  return `"${name}"`;
};

export function hasTable(db, table) {
  if (!ALLOWED_TABLES.has(table)) return false;
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

export function tableColumns(db, table) {
  if (!ALLOWED_TABLES.has(table)) return [];
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((r) => String(r.name));
}

/** 短连接只读打开；文件不存在直接返回 unavailable，不创建空库 / Open read-only or report unavailable */
export function withReadDb(file, fn) {
  if (!file || typeof file !== 'string' || !fs.existsSync(file)) {
    return { available: false, reason: 'database_file_missing' };
  }
  let db;
  try {
    if (!fs.statSync(file).isFile()) return { available: false, reason: 'database_path_not_file' };
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    try { db?.close(); } catch { /* ignore */ }
    return { available: false, reason: 'database_open_failed' };
  }
  try {
    return { available: true, data: fn(db) };
  } catch {
    return { available: false, reason: 'database_query_failed' };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

/**
 * 白名单列查询分页 / Whitelisted column pagination with LIMIT/OFFSET binding
 * filterSpec: { sql: string, params: unknown[] } — sql 只能是模块内固定字面片段。
 */
export function selectPage(db, { table, wanted, orderCandidates = [], filter = { sql: '', params: [] }, limit, offset }) {
  if (!hasTable(db, table)) return { tableAvailable: false, rows: [], hasMore: false };
  const cols = new Set(tableColumns(db, table));
  const present = wanted.filter((c) => cols.has(c) && IDENT_RE.test(c));
  if (!present.length) return { tableAvailable: false, rows: [], hasMore: false };
  const orderCol = orderCandidates.find(([c]) => cols.has(c));
  const orderSql = orderCol ? `ORDER BY ${quoteIdent(orderCol[0])} ${orderCol[1]}` : '';
  const sql = `SELECT ${present.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`
    + (filter.sql ? ` WHERE ${filter.sql}` : '') + ` ${orderSql} LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...filter.params, limit + 1, offset);
  const hasMore = rows.length > limit;
  return { tableAvailable: true, rows: rows.slice(0, limit), hasMore };
}

const cut = (s, n) => (s === null || s === undefined ? null : shortStr(s, n));

// 最后一个 assignment 的 state 在 SQL 层确定性求值（SQLite 不支持负数下标，用 json_each 取最大 key）
const LAST_ASSIGN_STATE_SQL = '(SELECT json_extract(je.value, \'$.state\') FROM json_each("ticket".value, \'$.assignments\') je ORDER BY CAST(je.key AS INTEGER) DESC LIMIT 1)';

function ticketSummary(raw, fallbackId) {
  const t = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const assigns = Array.isArray(t.assignments) ? t.assignments : [];
  const last = assigns.length ? assigns[assigns.length - 1] : null;
  const report = last && typeof last.report === 'object' && last.report ? last.report : null;
  return {
    id: String(t.id ?? fallbackId),
    title: cut(t.title, 200),
    createdAt: cut(t.createdAt ?? t.created_at, 64),
    updatedAt: cut(t.updatedAt ?? t.updated_at ?? report?.at ?? last?.endedAt, 64),
    ended: Boolean(t.ended),
    state: cut(last?.state ?? null, 64),
    reportState: cut(report?.state ?? null, 64),
    summary: cut(report?.summary ?? t.summary, 200),
  };
}

function parseTicketRow(r) {
  let raw = {};
  try { raw = JSON.parse(String(r.value)); } catch { raw = {}; }
  return { rowid: r._rowid, raw };
}

/** 无 id 列的兼容回退（仅非标准替身库走这里）/ Fallback only for legacy tables lacking the id column */
function findTicketLegacy(db, id) {
  const step = 500;
  for (let offset = 0; offset < 50000; offset += step) {
    const batch = db.prepare('SELECT rowid AS _rowid, value FROM "ticket" ORDER BY rowid ASC LIMIT ? OFFSET ?').all(step, offset);
    for (const r of batch) {
      const parsed = parseTicketRow(r);
      if (String(parsed.raw?.id ?? parsed.rowid) === id) return { rowid: parsed.rowid, raw: parsed.raw };
    }
    if (batch.length < step) return null;
  }
  return null;
}

export function listTickets(config, searchParams, pg) {
  const states = searchParams.getAll('state');
  if (states.length > 1 || (states.length === 1 && !TICKET_STATES.includes(states[0]))) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'state filter is outside the ticket state whitelist');
  }
  const stateFilter = states[0] || null;
  const res = withReadDb(config.dshDb, (db) => {
    if (!hasTable(db, 'ticket') || !tableColumns(db, 'ticket').includes('value')) return { tableAvailable: false };
    const whereSql = stateFilter ? ` WHERE ${LAST_ASSIGN_STATE_SQL} = ?` : '';
    const params = stateFilter ? [stateFilter] : [];
    const sql = `SELECT rowid AS _rowid, value FROM "ticket"${whereSql} ORDER BY rowid DESC LIMIT ? OFFSET ?`;
    const rows = db.prepare(sql).all(...params, pg.limit + 1, pg.offset);
    return { tableAvailable: true, rows: rows.slice(0, pg.limit), hasMore: rows.length > pg.limit };
  });
  if (!res.available) {
    return { data: { available: false, reason: res.reason, items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  }
  if (!res.data.tableAvailable) {
    return { data: { available: false, reason: 'ticket_table_missing', items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  }
  const page = res.data.rows.map((r) => { const p = parseTicketRow(r); return ticketSummary(p.raw, p.rowid); });
  return {
    data: { available: true, truncated: false, items: page },
    metaPage: pageMeta(pg.limit, pg.offset, page.length, res.data.hasMore),
  };
}

export function readBridgeCursor(config, ticketId) {
  try {
    if (!fs.existsSync(config.stationBridgeState)) return { available: false, cursor: null };
    const raw = fs.readFileSync(config.stationBridgeState, 'utf8');
    if (raw.length > 20 * 1024 * 1024) return { available: false, cursor: null };
    const st = JSON.parse(raw);
    const rec = st && st.tickets && typeof st.tickets === 'object' ? st.tickets[ticketId] : null;
    if (!rec || typeof rec !== 'object') return { available: true, cursor: null };
    return {
      available: true,
      cursor: {
        mode: cut(rec.mode, 32),
        step: cut(rec.step, 64),
        taskId: cut(rec.taskId, 128),
        reworkCount: Number.isInteger(rec.reworkCount) ? rec.reworkCount : 0,
        lastAlert: rec.lastAlert && typeof rec.lastAlert === 'object' ? { ok: Boolean(rec.lastAlert.ok) } : null,
      },
    };
  } catch {
    return { available: false, cursor: null };
  }
}

function rowMapperFor(table, row) {
  const clean = redactValue(row, 500);
  if (table === 'approval') {
    clean.state = clean.outcome ? 'decided' : 'pending';
    clean.created_at = clean.requested_at ?? clean.created_at ?? null;
    if (clean.request_reason) clean.request_reason = cut(clean.request_reason, 300);
    if (clean.reason_text) clean.reason_text = cut(clean.reason_text, 300);
  }
  if (table === 'handoff_record' && clean.summary) clean.summary = cut(clean.summary, 200);
  return clean;
}

const TABLE_SPECS = {
  objects: {
    table: 'object_state',
    wanted: ['object_ref', 'domain_id', 'object_type', 'title', 'state', 'version', 'holder_kind', 'holder_ref', 'updated_at'],
    order: [['updated_at', 'DESC'], ['object_ref', 'ASC']],
  },
  approvals: {
    table: 'approval',
    wanted: ['approval_id', 'seq', 'domain_id', 'kind', 'target_kind', 'target_id', 'signer_org_id',
      'requested_at', 'request_reason', 'outcome', 'reason_code', 'version_before', 'decided_at'],
    order: [['seq', 'DESC'], ['requested_at', 'DESC']],
  },
  handoffs: {
    table: 'handoff_record',
    wanted: ['receipt_id', 'seq', 'domain_id', 'task_id', 'object_ref', 'from_kind', 'from_ref', 'to_kind',
      'to_ref', 'verdict', 'reason_code', 'summary', 'version_before', 'version_after', 'state_before', 'state_after', 'ts'],
    order: [['seq', 'DESC'], ['ts', 'DESC']],
  },
  identity: {
    table: 'identity',
    wanted: ['im_source', 'im_userid', 'domain_id', 'org_id', 'created_at', 'retired_at'],
    order: [['created_at', 'DESC'], ['im_userid', 'ASC']],
  },
  'role-grants': {
    table: 'role_grant',
    wanted: ['org_id', 'domain_id', 'role', 'granted_at', 'granted_by', 'revoked_at'],
    order: [['granted_at', 'DESC'], ['org_id', 'ASC']],
  },
  bots: {
    table: 'bot_binding',
    wanted: ['binding_id', 'domain_id', 'bot_id', 'owner_org_id', 'status', 'retired_at', 'created_at'],
    order: [['created_at', 'DESC'], ['binding_id', 'ASC']],
  },
};

export function listConsoleResource(config, kind, searchParams, pg) {
  const spec = TABLE_SPECS[kind];
  let filter = { sql: '', params: [] };
  if (kind === 'objects' && searchParams.getAll('state').length > 1) {
    throw new HttpError(400, 'INVALID_ARGUMENT', 'state must appear at most once');
  }
  if (kind === 'objects' && searchParams.get('state') !== null) {
    const st = searchParams.get('state');
    if (!st || st.length > 64 || !/^[A-Za-z0-9_.-]+$/.test(st)) {
      throw new HttpError(400, 'INVALID_ARGUMENT', 'state filter contains invalid characters');
    }
    filter = { sql: '"state" = ?', params: [st] };
  }
  const res = withReadDb(config.consoleDb, (db) => selectPage(db, {
    table: spec.table, wanted: spec.wanted, orderCandidates: spec.order, filter, limit: pg.limit, offset: pg.offset,
  }));
  if (!res.available) return { data: { available: false, reason: res.reason, items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  if (!res.data.tableAvailable) {
    return { data: { available: false, reason: `${spec.table}_table_missing`, items: [] }, metaPage: pageMeta(pg.limit, pg.offset, 0, false) };
  }
  const items = res.data.rows.map((r) => rowMapperFor(spec.table, r));
  if (kind === 'identity' || kind === 'role-grants') {
    for (const it of items) it.active = it.revoked_at !== undefined ? !it.revoked_at : !it.retired_at;
  }
  return {
    data: { available: true, items },
    metaPage: pageMeta(pg.limit, pg.offset, items.length, res.data.hasMore),
  };
}

export function getTicketDetail(config, id) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new HttpError(400, 'INVALID_ARGUMENT', 'invalid ticket id format');
  const found = withReadDb(config.dshDb, (db) => {
    if (!hasTable(db, 'ticket')) return { tableAvailable: false };
    const cols = tableColumns(db, 'ticket');
    if (!cols.includes('value')) return { tableAvailable: false };
    if (cols.includes('id')) {
      const row = db.prepare('SELECT rowid AS _rowid, value FROM "ticket" WHERE "id" = ? LIMIT 1').get(id);
      return { tableAvailable: true, hit: row ? parseTicketRow(row) : null };
    }
    return { tableAvailable: true, hit: findTicketLegacy(db, id) };
  });
  if (!found.available) return { unavailable: true, reason: found.reason };
  if (!found.data.tableAvailable) return { unavailable: true, reason: 'ticket_table_missing' };
  if (!found.data.hit) return { notFound: true };
  const ticket = ticketSummary(found.data.hit.raw, found.data.hit.rowid);
  const bridge = readBridgeCursor(config, id);
  const sessionId = 'worker-' + id;
  const ledger = withReadDb(config.consoleDb, (db) => {
    const taskLinks = selectPage(db, {
      table: 'task_link', wanted: ['dsh_session_id', 'domain_id', 'task_id', 'linked_at'],
      orderCandidates: [['linked_at', 'DESC']], filter: { sql: '"dsh_session_id" = ?', params: [sessionId] }, limit: 1, offset: 0,
    });
    const taskId = taskLinks.rows[0]?.task_id || id;
    const candidates = [...new Set([taskId, id])];
    const inMarks = candidates.map(() => '?').join(', ');
    const objs = selectPage(db, {
      table: 'object_state',
      wanted: TABLE_SPECS.objects.wanted, orderCandidates: TABLE_SPECS.objects.order,
      filter: { sql: `"object_ref" IN (${inMarks})`, params: candidates }, limit: 10, offset: 0,
    });
    const hfs = selectPage(db, {
      table: 'handoff_record', wanted: TABLE_SPECS.handoffs.wanted, orderCandidates: TABLE_SPECS.handoffs.order,
      filter: { sql: '"task_id" IN (' + inMarks + ') OR "object_ref" = ?', params: [...candidates, id] }, limit: 50, offset: 0,
    });
    const aps = selectPage(db, {
      table: 'approval', wanted: TABLE_SPECS.approvals.wanted, orderCandidates: TABLE_SPECS.approvals.order,
      filter: { sql: `"target_id" IN (${inMarks})`, params: candidates }, limit: 50, offset: 0,
    });
    return {
      taskLinkAvailable: taskLinks.tableAvailable,
      task_link: taskLinks.rows.length ? rowMapperFor('task_link', taskLinks.rows[0]) : null,
      object_state: objs.rows.map((r) => rowMapperFor('object_state', r)),
      handoff_record: hfs.rows.map((r) => rowMapperFor('handoff_record', r)),
      approval: aps.rows.map((r) => rowMapperFor('approval', r)),
    };
  });
  return {
    data: {
      available: true,
      ...ticket,
      bridge_state_available: bridge.available,
      bridge_cursor: bridge.cursor,
      console_db: ledger.available ? { available: true } : { available: false, reason: ledger.reason },
      task_link: ledger.available ? ledger.data.task_link : null,
      object_state: ledger.available ? ledger.data.object_state : [],
      handoff_record: ledger.available ? ledger.data.handoff_record : [],
      approval: ledger.available ? ledger.data.approval : [],
    },
  };
}
