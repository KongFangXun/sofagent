// apps/console/src/queries.mjs · 首屏四块：只读查询，全部参数绑定，不拼 SQL 字符串
// 语义来源：apps/db/schema.sql 十四表；只读查询，不写库
//   · 待我处理 = 待签（approval.signer_org_id = 我 且未决）＋ 待改（我手上的件，最后一条交接是 reject）
//   · 卡住了   = 有持有者，且 object_state.updated_at 超过 24 小时未变
//   · 在跑     = 交接已落但 dispatched_at IS NULL（bot 待派发）；另附活跃会话数
//   · 未归属   = 有会话但认不出是哪个 bot（session_link.binding_id IS NULL）

/** 待签：这个人名下未决的 sign 请求；按「产生这张待签的那一跳」锚定对象与版本 */
const SQL_TODO_SIGN = `
SELECT a.approval_id,
       a.target_id    AS task_id,
       a.signer_org_id,
       a.requested_at,
       a.request_reason,
       a.version_before,
       a.evidence_digest,
       h.object_ref,
       os.title,
       os.state,
       os.version,
       os.holder_kind,
       os.holder_ref
  FROM approval a
  JOIN handoff_record h
    ON h.seq = (SELECT h2.seq FROM handoff_record h2
                 WHERE h2.task_id = a.target_id
                   AND h2.version_after = a.version_before
                   AND h2.to_kind = 'org'
                 ORDER BY h2.seq DESC LIMIT 1)
  JOIN object_state os
    ON os.object_ref = h.object_ref
 WHERE a.kind = 'sign'
   AND a.outcome IS NULL
   AND a.signer_org_id = ?
 ORDER BY a.requested_at ASC, a.seq ASC
`;

/** 待改：该对象最后一条交接是 reject，且件正压在本人手上（待改不落表，靠交接 + 持有者表达） */
const SQL_TODO_REWORK = `
SELECT h.object_ref,
       h.task_id,
       h.reason_code,
       h.summary,
       h.ts        AS rejected_at,
       h.version_after,
       os.state,
       os.version,
       os.holder_kind,
       os.holder_ref
  FROM handoff_record h
  JOIN object_state os
    ON os.object_ref = h.object_ref
 WHERE h.seq = (SELECT MAX(h2.seq) FROM handoff_record h2 WHERE h2.object_ref = h.object_ref)
   AND h.verdict = 'reject'
   AND os.holder_kind = 'org'
   AND os.holder_ref = ?
 ORDER BY h.ts DESC
`;

/**
 * 域集占位：`domain_id IN (?,…)` 的 `?` 个数由调用方域数决定——**只拼占位符不拼值**，值一律走参数绑定。
 * 空集由调用方在函数入口直接回空（fail-closed，不回落全库，也不拼 `IN ()`——空 IN 各驱动支持不一）。
 */
const inPlaceholders = (n) => Array(n).fill('?').join(',');

/** 卡住了：holder 非空且超过 24 小时没动；idle_hours 由 updated_at 现算，不落列。只看调用方授权域内的件 */
const SQL_STUCK = (n) => `
SELECT os.object_ref,
       os.state,
       os.holder_kind || ':' || os.holder_ref AS holder,
       ROUND((julianday('now') - julianday(os.updated_at)) * 24.0, 1) AS idle_hours,
       os.updated_at
  FROM object_state os
 WHERE os.holder_ref IS NOT NULL
   AND os.domain_id IN (${inPlaceholders(n)})
   AND (julianday('now') - julianday(os.updated_at)) > 1
 ORDER BY idle_hours DESC
`;

/** 在跑：交接落账但未派发（dispatched_at IS NULL 即 doctor 要重发的那批）。只看调用方授权域内的件 */
const SQL_UNDISPATCHED = (n) => `
SELECT h.receipt_id,
       h.object_ref,
       h.task_id,
       h.to_kind,
       h.to_ref,
       h.state_after,
       h.version_after,
       h.ts
  FROM handoff_record h
 WHERE h.dispatched_at IS NULL
   AND h.domain_id IN (${inPlaceholders(n)})
 ORDER BY h.seq ASC
`;

/** 活跃会话：ended_at 为空即仍开着；只数调用方授权域内的 */
const SQL_LIVE_SESSIONS = (n) => `
SELECT COUNT(*) AS n FROM session_link WHERE ended_at IS NULL AND domain_id IN (${inPlaceholders(n)})
`;

/**
 * 未归属：有会话但认不出 bot；按 started_at 倒序，最近先看。
 * session_link 自带 domain_id 列（schema §5），不必经 binding/object 关联；只看调用方授权域内的。
 */
const SQL_ORPHANS = (n) => `
SELECT dsh_session_id, cwd, started_at
  FROM session_link
 WHERE binding_id IS NULL
   AND domain_id IN (${inPlaceholders(n)})
 ORDER BY started_at DESC
`;

/** 签字前查这一条请求（鉴权链用：先 404 再 403） */
const SQL_APPROVAL = `
SELECT approval_id, domain_id, kind, target_kind, target_id, signer_org_id, outcome, version_before
  FROM approval
 WHERE approval_id = ?
`;

/** 待我处理：两类合一，一块里出两组 */
export function todo(db, orgId) {
  const sign = db.prepare(SQL_TODO_SIGN).all(orgId);
  const rework = db.prepare(SQL_TODO_REWORK).all(orgId);
  return { sign, rework };
}

/**
 * 三只读视图的域过滤（`SOF-R2-01`）：此前 stuck / running / orphans 直接全库扫，不接 token 的 role_grant 域集合——
 * 单域 token 能读到别域的滞留对象、待派发件与孤儿会话宿主路径（跨租户越权读）。
 * 口径：`domainIds` 为空集 → 一律回空（fail-closed，**不回落全库**）；非空 → SQL 按 `domain_id IN (?,…)` 参数绑定过滤，
 * 全局排序（idle_hours DESC / seq ASC / started_at DESC）保持不变。域集合由 server.mjs 从 token 的 role_grant 派生，不取 query。
 * 只认数组：字符串 `'dX'` 不再被 spread 成 `['d','1']`（库里有单字符域 id 会误匹配），非可迭代对象也不再抛裸 TypeError。
 * @returns {string[]|null} 去空后的域 id 列表；null = 空集（调用方回空）
 */
function domainArgs(domainIds) {
  const ids = (Array.isArray(domainIds) ? domainIds : []).filter((d) => typeof d === 'string' && d !== '');
  return ids.length ? ids : null;
}

export function stuck(db, domainIds) {
  const ids = domainArgs(domainIds);
  if (!ids) return [];
  return db.prepare(SQL_STUCK(ids.length)).all(...ids);
}

export function running(db, domainIds) {
  const ids = domainArgs(domainIds);
  if (!ids) return { undispatched: [], live_sessions: 0 };
  const undispatched = db.prepare(SQL_UNDISPATCHED(ids.length)).all(...ids);
  const live = db.prepare(SQL_LIVE_SESSIONS(ids.length)).get(...ids);
  return { undispatched, live_sessions: live?.n ?? 0 };
}

export function orphans(db, domainIds) {
  const ids = domainArgs(domainIds);
  if (!ids) return [];
  return db.prepare(SQL_ORPHANS(ids.length)).all(...ids);
}

export function getApproval(db, approvalId) {
  return db.prepare(SQL_APPROVAL).get(approvalId) ?? null;
}
