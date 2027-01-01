-- 0008_swarm_board.sql · RP28-P2 协同板三表：公告 / 公开笔记 / 可认领任务（列定义本件为准；只建新表，不改既有十四表）
-- guard: swarm_announce.*
-- 表级 guard（`swarm_announce.*`）：文件内三条 CREATE TABLE + 索引一并进临时库，逐表比列 / 外键 / 索引 / UNIQUE / STRICT / 生成列。
-- 三表不复用 `subtask_order`：那是 collab 子单验收状态机（depth/state/version），与协同板任务的认领队列语义不同。
-- 归属口径：org_id / actor 由服务端按 token claims 解析（actor=`org:<org_id>`），请求体不采信自报归属键。

CREATE TABLE IF NOT EXISTS swarm_announce (
  id         TEXT PRIMARY KEY,
  domain_id  TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  actor      TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS swarm_notes (
  id         TEXT PRIMARY KEY,
  domain_id  TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  actor      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS swarm_tasks (
  id          TEXT PRIMARY KEY,
  domain_id   TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL CHECK (state IN ('queued','claimed','done')),
  claimed_by  TEXT,
  claimed_at  TEXT,
  lease_until TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_swarm_announce_domain
  ON swarm_announce(domain_id, created_at);
CREATE INDEX IF NOT EXISTS idx_swarm_notes_domain
  ON swarm_notes(domain_id, created_at);
CREATE INDEX IF NOT EXISTS idx_swarm_tasks_domain_state
  ON swarm_tasks(domain_id, state);
