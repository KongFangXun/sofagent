-- fixtures/v0.sql · 八表基线（v0）：由十四表逐字反推，只去掉 object_state 与 role_grant
-- v0 baseline: the fourteen-table schema minus object_state and role_grant. Nothing else differs.
-- 用途：R5 升级测试——先把本件灌进空库（user_version 停在 0），再跑 migrate.mjs，
--       比对各表行数与 shasum 不变、且十四表齐。
-- 用法：sqlite3 /tmp/v0.db < apps/db/fixtures/v0.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS domain (
  domain_id   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  org_root_id TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_node (
  org_id     TEXT PRIMARY KEY,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  kind       TEXT NOT NULL CHECK (kind IN ('dept', 'user')),
  name       TEXT NOT NULL,
  parent_id  TEXT REFERENCES org_node(org_id),
  source     TEXT NOT NULL CHECK (source IN ('dingtalk', 'wecom', 'feishu', 'manual')),
  synced_at  TEXT NOT NULL,
  retired_at TEXT
);

CREATE TABLE IF NOT EXISTS bot_binding (
  binding_id   TEXT PRIMARY KEY,
  domain_id    TEXT NOT NULL REFERENCES domain(domain_id),
  bot_id       TEXT NOT NULL,
  owner_org_id TEXT REFERENCES org_node(org_id),
  status       TEXT NOT NULL CHECK (status IN ('draft', 'active', 'retired')),
  retired_at   TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (domain_id, bot_id),
  CHECK (status = 'draft' OR owner_org_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS session_link (
  dsh_session_id  TEXT PRIMARY KEY,
  domain_id       TEXT NOT NULL REFERENCES domain(domain_id),
  binding_id      TEXT REFERENCES bot_binding(binding_id),
  cwd             TEXT NOT NULL,
  profile         TEXT,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  turn_end_reason TEXT
);

CREATE TABLE IF NOT EXISTS task_link (
  dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
  domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
  task_id        TEXT NOT NULL UNIQUE,
  linked_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seal_link (
  dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
  domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
  seq_from       INTEGER NOT NULL,
  seq_to         INTEGER NOT NULL,
  verified_chain TEXT NOT NULL CHECK (verified_chain IN ('ok', 'tampered', 'unverifiable', 'insufficient')),
  linked_at      TEXT NOT NULL,
  CHECK (seq_to >= seq_from)
);

CREATE TABLE IF NOT EXISTS handoff_record (
  receipt_id     TEXT PRIMARY KEY,
  seq            INTEGER NOT NULL UNIQUE,
  domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
  task_id        TEXT NOT NULL,
  object_ref     TEXT NOT NULL,
  from_kind      TEXT NOT NULL CHECK (from_kind IN ('bot', 'org')),
  from_ref       TEXT NOT NULL,
  to_kind        TEXT NOT NULL CHECK (to_kind IN ('bot', 'org')),
  to_ref         TEXT NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('pass', 'reject')),
  reason_code    TEXT,
  summary        TEXT NOT NULL,
  rule_digest    TEXT NOT NULL,
  version_before INTEGER NOT NULL CHECK (version_before >= 0),
  version_after  INTEGER NOT NULL,
  state_before   TEXT NOT NULL,
  state_after    TEXT NOT NULL,
  dispatched_at  TEXT,
  ts             TEXT NOT NULL,
  CHECK (verdict = 'pass' OR reason_code IS NOT NULL),
  CHECK (version_after = version_before + 1),
  UNIQUE (object_ref, version_before)
);

CREATE TABLE IF NOT EXISTS approval (
  approval_id     TEXT PRIMARY KEY,
  seq             INTEGER NOT NULL UNIQUE,
  domain_id       TEXT NOT NULL REFERENCES domain(domain_id),
  kind            TEXT NOT NULL DEFAULT 'sign' CHECK (kind IN ('sign', 'redo')),
  target_kind     TEXT NOT NULL CHECK (target_kind = 'task'),
  target_id       TEXT NOT NULL,
  signer_org_id   TEXT NOT NULL REFERENCES org_node(org_id),
  requested_at    TEXT NOT NULL,
  request_reason  TEXT NOT NULL,
  outcome         TEXT CHECK (outcome IN ('accept', 'reject')),
  reason_code     TEXT,
  reason_text     TEXT,
  evidence_digest TEXT NOT NULL,
  version_before  INTEGER NOT NULL CHECK (version_before >= 0),
  decided_at      TEXT,
  CHECK ((outcome IS NULL AND decided_at IS NULL)
      OR (outcome IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (outcome IS NULL OR outcome = 'accept' OR reason_code IS NOT NULL),
  UNIQUE (target_kind, target_id, version_before, kind)
);

CREATE INDEX IF NOT EXISTS idx_hf_object   ON handoff_record(object_ref, seq);
CREATE INDEX IF NOT EXISTS idx_hf_task     ON handoff_record(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_hf_pending  ON handoff_record(dispatched_at) WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ap_todo     ON approval(domain_id, kind, requested_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS idx_ap_signer   ON approval(signer_org_id, outcome);
CREATE INDEX IF NOT EXISTS idx_bind_status ON bot_binding(domain_id, status);

-- 基线数据：R5 升级后逐表比行数与 shasum，故每张表都要有行
INSERT INTO domain VALUES ('d1', '售后', 'o1', '2026-11-29T00:00:00Z');

INSERT INTO org_node VALUES ('o1', 'd1', 'dept', '售后部', NULL, 'manual', '2026-11-29T00:00:00Z', NULL);
INSERT INTO org_node VALUES ('u1', 'd1', 'user', '李强', 'o1', 'manual', '2026-11-29T00:00:00Z', NULL);
INSERT INTO org_node VALUES ('o2', 'd1', 'dept', '二线组', 'o1', 'manual', '2026-11-29T00:00:00Z', NULL);

INSERT INTO bot_binding VALUES ('bd1', 'd1', 'b.intake', 'o1', 'active', NULL, '2026-11-29T00:00:00Z');
INSERT INTO bot_binding VALUES ('bd2', 'd1', 'b.triage', 'o2', 'active', NULL, '2026-11-29T00:00:00Z');

INSERT INTO session_link VALUES ('s1', 'd1', 'bd1', '/work/d1', 'sofagent', '2026-11-29T00:00:00Z', NULL, NULL);
INSERT INTO session_link VALUES ('s2', 'd1', NULL, '/work/orphan', NULL, '2026-11-29T00:00:00Z', NULL, NULL);

INSERT INTO task_link VALUES ('s1', 'd1', 't1', '2026-11-29T00:00:00Z');

INSERT INTO seal_link VALUES ('s1', 'd1', 1, 9, 'ok', '2026-11-29T00:00:00Z');

INSERT INTO handoff_record VALUES ('rc_v0_000001', 1, 'd1', 't1', 'ticket#847219',
  'bot', 'b.intake', 'bot', 'b.triage', 'pass', NULL, '改派三线', 'sha_reroute',
  0, 1, 'misrouted', 'assigned', '2026-11-29T00:00:01Z', '2026-11-29T00:00:01Z');

INSERT INTO approval VALUES ('ap_v0_000001', 1, 'd1', 'sign', 'task', 't1', 'u1',
  '2026-11-29T00:00:02Z', 'handoff by b.triage', NULL, NULL, NULL,
  'sha_evidence_v0', 2, NULL);

PRAGMA user_version = 0;
