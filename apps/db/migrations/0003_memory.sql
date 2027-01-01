-- 0003_memory.sql · 记忆闭环两表：计数与候选（采纳口径见 `AGENTS.md` §7 `POST /v1/adopt` 行，列定义正本在 `apps/db/schema.sql` §13–14）
-- guard: reason_count.*
-- 两条 CREATE 一并进临时库、逐表比对（表级 guard 会连索引/UNIQUE/STRICT/生成列一起比）。
-- 为什么这两张表要分开：计数是「攒次数」，候选是「提出即清零后的那一张纸」；
--   计数表重启后必须还在（判据 7），候选表要能挂出处（approval_id + reason_code，判据 4）。

CREATE TABLE IF NOT EXISTS reason_count (
  domain_id    TEXT NOT NULL REFERENCES domain(domain_id),
  reason_code  TEXT NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  PRIMARY KEY (domain_id, reason_code)
);

CREATE TABLE IF NOT EXISTS memory_candidate (
  candidate_id    TEXT PRIMARY KEY,
  domain_id       TEXT NOT NULL REFERENCES domain(domain_id),
  reason_code     TEXT NOT NULL,
  evidence_json   TEXT NOT NULL,
  hits            INTEGER NOT NULL DEFAULT 0,
  replay_total    INTEGER NOT NULL DEFAULT 0,
  replay_conflict INTEGER NOT NULL DEFAULT 0,
  gate_verdict    TEXT NOT NULL CHECK (gate_verdict IN ('pending', 'pass', 'blocked')),
  status          TEXT NOT NULL CHECK (status IN ('pending', 'adopted', 'rejected')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT
);

-- 同一域同一 reason_code 同时只许有一张待采纳候选（判据 7：重启后不重复生成）
CREATE UNIQUE INDEX IF NOT EXISTS ux_memcand_pending
  ON memory_candidate(domain_id, reason_code) WHERE status = 'pending';
