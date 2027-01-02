-- sofagent 十四表 · 本文件即正本（红队后修订）
-- Fourteen tables. Front door: apps/db/migrate.mjs. Cursor: PRAGMA user_version.
-- 全部 CREATE 带 IF NOT EXISTS：migrate 可重入，不依赖「先判 user_version 再建」。
-- 列级变更不写在本文件的既有表里代劳：本文件只表达「新库长什么样」，
-- 老库靠 ./migrations/ 增量件走到同一形状（两处必须收敛，否则同义两写）。

PRAGMA foreign_keys = ON;

-- 1 域 / tenant
CREATE TABLE IF NOT EXISTS domain (
  domain_id   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  org_root_id TEXT,
  created_at  TEXT NOT NULL
);

-- 2 组织节点：钉钉副本，不含 role（权限见 role_grant）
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

-- 3 授权：独立于 sync，不被覆盖（红队 A4）
CREATE TABLE IF NOT EXISTS role_grant (
  org_id     TEXT NOT NULL REFERENCES org_node(org_id),
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  role       TEXT NOT NULL CHECK (role IN ('viewer', 'signer', 'admin')),
  granted_at TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (org_id, domain_id, role)
);

-- 4 bot 绑定：引用 fdeing 的 bot_id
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

-- 5 会话：引用 DSH，binding 可空（未归属会话也得进账）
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

-- 6 会话 ↔ 任务：引用 s1a，T6 的 1:1
CREATE TABLE IF NOT EXISTS task_link (
  dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
  domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
  task_id        TEXT NOT NULL UNIQUE,
  linked_at      TEXT NOT NULL
);

-- 7 会话 ↔ seal 账本区间：seal 记录无 task_id，只能按 seq 区间对账
--    degraded：落链时是否无 HMAC 签名背书（1=无钥降级链，0=有签名）。DEFAULT 1 = 宁报降级：老库行与缺省写入
--    都按「未背书」计；只有 record 回执带签名的路径才写 0。doctor 据 verified_chain × degraded 分 not-measured / drift。
CREATE TABLE IF NOT EXISTS seal_link (
  dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id),
  domain_id      TEXT NOT NULL REFERENCES domain(domain_id),
  seq_from       INTEGER NOT NULL,
  seq_to         INTEGER NOT NULL,
  verified_chain TEXT NOT NULL CHECK (verified_chain IN ('ok', 'tampered', 'unverifiable', 'insufficient')),
  degraded       INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (0, 1)),
  linked_at      TEXT NOT NULL,
  CHECK (seq_to >= seq_from)
);

-- 8 对象状态：CAS 的唯一落点。state 给人看，version 给机器判
--    object_type：本体里的对象类型（tech-dev / legacy）。存量回填 'legacy' 的口径见 migrations/0001。
--    title：单据标题（人看的；建单时的 summary，清洗口径见 lib.mjs createObject）。可空——
--    老单没有标题是常态；卡面与待签列表没标题时回落编号。不入 CAS（改标题不改 version）。
CREATE TABLE IF NOT EXISTS object_state (
  object_ref  TEXT PRIMARY KEY,
  domain_id   TEXT NOT NULL REFERENCES domain(domain_id),
  object_type TEXT NOT NULL DEFAULT 'legacy',
  title       TEXT,
  state       TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  holder_kind TEXT CHECK (holder_kind IN ('bot', 'org')),
  holder_ref  TEXT,
  updated_at  TEXT NOT NULL,
  CHECK ((holder_kind IS NULL AND holder_ref IS NULL)
      OR (holder_kind IS NOT NULL AND holder_ref IS NOT NULL))
);

-- 9 交接本体：from / to 对称——人签字退回时 from 是人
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
  artifacts_json TEXT,
  CHECK (verdict = 'pass' OR reason_code IS NOT NULL),
  CHECK (version_after = version_before + 1),
  UNIQUE (object_ref, version_before)
);

-- 10 签字本体：target_kind 固定 task（红队 A8）。kind 区分「待签 / 待改」同一队列的两种，
--    本版内核只写 'sign'，待改队列不落表（见 templates/data-model.md §4）。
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

-- 11 身份映射：IM 身份 → 组织节点。账号以 IM 为准（`AGENTS.md` §7「身份只从 token 取」段）：本表只做映射，
--    未映射即拒办（IDENTITY_NOT_MAPPED），不自动建号；token 的 org_id 只能来自本表。
--    主键 (domain_id, im_source, im_userid)：同 IM 账号在不同域可各绑一条；域内 im_source+im_userid 唯一。
CREATE TABLE IF NOT EXISTS identity (
  im_source  TEXT NOT NULL CHECK (im_source IN ('feishu', 'wecom', 'dingtalk', 'manual')),
  im_userid  TEXT NOT NULL,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  org_id     TEXT NOT NULL REFERENCES org_node(org_id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (domain_id, im_source, im_userid)
);

-- 12 一次性编号：卡片协议（消费纪律见 `apps/channel-feishu/src/callback.mjs` 头注：先消费再落账，内核失败即释放）。nonce 即主键，重放靠
--    UPDATE … WHERE nonce=? AND consumed_at IS NULL 的 changes=0 判出，不靠应用内存。
--    expires_at 留空列：本版不强制时效，加时效时不改表。
--    message_id 留空列（迁移 0005）：发卡成功拿到飞书返回的消息号后回填到本次发出的两枚 nonce（sign / reject 同一张卡同一号）；
--      handleCard 拿点击事件的 open_message_id 与它比对，对不上 403 零 PATCH；NULL（老库未回填）一律零 PATCH。同一张卡两枚 nonce 同号，故不设唯一约束。
CREATE TABLE IF NOT EXISTS nonce (
  nonce         TEXT PRIMARY KEY,
  domain_id     TEXT NOT NULL REFERENCES domain(domain_id),
  approval_id   TEXT NOT NULL REFERENCES approval(approval_id),
  action        TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  issued_at     TEXT NOT NULL,
  expires_at    TEXT,
  consumed_at   TEXT,
  message_id    TEXT
);

-- 13–14 记忆闭环：计数（重启后仍在）+ 候选（挂出处，提出即清零。采纳口径见 `AGENTS.md` §7 `POST /v1/adopt` 行）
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

-- 索引：一屏三块与派发重发各自要一条
CREATE INDEX IF NOT EXISTS idx_obj_domain  ON object_state(domain_id, state);
CREATE INDEX IF NOT EXISTS idx_hf_object   ON handoff_record(object_ref, seq);
CREATE INDEX IF NOT EXISTS idx_hf_task     ON handoff_record(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_hf_pending  ON handoff_record(dispatched_at) WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ap_todo     ON approval(domain_id, kind, requested_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS idx_ap_signer   ON approval(signer_org_id, outcome);
CREATE INDEX IF NOT EXISTS idx_bind_status ON bot_binding(domain_id, status);
