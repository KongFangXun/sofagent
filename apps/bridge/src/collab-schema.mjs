// apps/bridge/src/collab-schema.mjs · 协同六表幂等建表模块与开关纯函数
// 口径：
//   · 六张协同扩展表由 ensureCollabSchema(db) 在同一事务内 CREATE TABLE IF NOT EXISTS 建出，
//     幂等可重复执行；绝不 ALTER 十四张底座表，绝不改 PRAGMA user_version。
//   · actor_agent 除 agent_id 主键外，(domain_id, name) 唯一：同域同名 Agent 撞名拒登（RP-28 P3）。
//   · 开关只认精确字符串 '1'：非 '1'（含 'true'/'on' 等）一律视为关闭。

/** 协同六表名，顺序固定：建表序与白名单登记序一致 */
export const COLLAB_TABLES = Object.freeze([
  'actor_agent',
  'delegation_grant',
  'collab_order',
  'subtask_order',
  'collab_event',
  'collab_gate_hold',
]);

const DDL = [
  `CREATE TABLE IF NOT EXISTS actor_agent (
    agent_id TEXT PRIMARY KEY,
    owner_org_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    name TEXT NOT NULL,
    roles_json TEXT NOT NULL DEFAULT '[]',
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    primary_bot_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','suspended','retired')),
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS delegation_grant (
    delegation_id TEXT PRIMARY KEY,
    issuer_org_id TEXT NOT NULL,
    grantee_agent_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    allowed_actions_json TEXT NOT NULL,
    object_types_json TEXT NOT NULL,
    budget_total INTEGER NOT NULL CHECK (budget_total >= 0),
    budget_used INTEGER NOT NULL DEFAULT 0 CHECK (budget_used >= 0),
    max_risk_band INTEGER NOT NULL,
    max_depth INTEGER NOT NULL,
    depth INTEGER NOT NULL DEFAULT 0,
    parent_delegation_id TEXT,
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active','revoked','exhausted','expired')),
    payload_digest TEXT NOT NULL,
    signature TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collab_order (
    collab_id TEXT PRIMARY KEY,
    object_ref TEXT,
    domain_id TEXT NOT NULL,
    offer_type TEXT NOT NULL DEFAULT 'collab_offer',
    request_id TEXT NOT NULL,
    from_agent_id TEXT,
    to_agent_id TEXT NOT NULL,
    to_capability TEXT,
    creator_org_id TEXT NOT NULL,
    assignee_org_id TEXT NOT NULL,
    verifier_agent_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('offered','accepted','delivered','closed','rejected_final','expired','cancelled')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    result_artifacts_json TEXT,
    delegation_id TEXT NOT NULL,
    round INTEGER NOT NULL DEFAULT 1,
    max_rounds INTEGER NOT NULL,
    deadline_at TEXT NOT NULL,
    budget_total INTEGER NOT NULL,
    budget_used INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS subtask_order (
    subtask_id TEXT PRIMARY KEY,
    parent_collab_id TEXT,
    parent_subtask_id TEXT,
    root_object_ref TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth >= 0),
    assignee_agent_id TEXT NOT NULL,
    dsh_session_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('open','assigned','working','delivered','accepted','rejected','cancelled')),
    spec_json TEXT NOT NULL,
    result_artifacts_json TEXT,
    budget_limit INTEGER NOT NULL,
    used_budget INTEGER NOT NULL DEFAULT 0,
    deadline_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collab_event (
    event_id TEXT PRIMARY KEY,
    ref_kind TEXT NOT NULL CHECK (ref_kind IN ('offer','subtask','hold')),
    ref_id TEXT NOT NULL,
    actor_agent_id TEXT,
    actor_org_id TEXT,
    delegation_id TEXT,
    action TEXT NOT NULL,
    sign_mode TEXT NOT NULL CHECK (sign_mode IN ('human_card','delegated_policy','auto_rule','human_gate')),
    on_behalf_of_org_id TEXT,
    detail_json TEXT NOT NULL,
    ts TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS collab_gate_hold (
    hold_id TEXT PRIMARY KEY,
    object_ref TEXT NOT NULL,
    action_id TEXT NOT NULL,
    to_ref TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    reason_code TEXT,
    expected_version INTEGER NOT NULL,
    requester_org_id TEXT NOT NULL,
    hold_snapshot_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','expired','consumed')),
    consume_token TEXT NOT NULL UNIQUE,
    consumed_at TEXT,
    card_message_id TEXT,
    decided_by TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_at TEXT
  )`,
];

const INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_delegation_grant_grantee ON delegation_grant (grantee_agent_id, status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_collab_order_domain_request ON collab_order (domain_id, request_id)`,
  `CREATE INDEX IF NOT EXISTS idx_collab_order_creator ON collab_order (creator_org_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_collab_order_assignee ON collab_order (assignee_org_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_subtask_order_parent ON subtask_order (parent_collab_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_collab_event_ref ON collab_event (ref_kind, ref_id, ts)`,
  `CREATE INDEX IF NOT EXISTS idx_gate_hold_state ON collab_gate_hold (state, expires_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_actor_agent_domain_name ON actor_agent (domain_id, name)`,
];

/**
 * 幂等建出六张协同表与索引。可在开关关闭时调用；不写底座表、不改 user_version。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function ensureCollabSchema(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const ddl of DDL) db.exec(ddl);
    for (const ddl of INDEX_DDL) db.exec(ddl);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** 协同总开关：仅 env.STATION_COLLAB_ENABLED === '1' 返 true */
export function collabEnabled(env = process.env) {
  return env?.STATION_COLLAB_ENABLED === '1';
}

/** 主四账 ask 挂起钩子开关：仅 env.STATION_ASK_HOLD_ENABLED === '1' 返 true */
export function askHoldEnabled(env = process.env) {
  return env?.STATION_ASK_HOLD_ENABLED === '1';
}
