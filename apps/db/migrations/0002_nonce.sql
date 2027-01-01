-- 0002_nonce.sql · 一次性编号表（列定义正本在 `apps/db/schema.sql` §12；消费纪律：先消费再落账，内核失败即释放）
-- guard: nonce.*
-- 为什么用表级 guard（`nonce.*`）：新表没有「先缺一列再补」的过程，列级 guard 只能证明一行在，
--   证不了形状。表级 guard 会把本条 CREATE TABLE 解析成期望（列名 / NOT NULL / 外键条数）再与
--   PRAGMA table_info + foreign_key_list 比对：形状相符才跳过，不符即报错退 1，不静默跳过。

CREATE TABLE IF NOT EXISTS nonce (
  nonce         TEXT PRIMARY KEY,
  domain_id     TEXT NOT NULL REFERENCES domain(domain_id),
  approval_id   TEXT NOT NULL REFERENCES approval(approval_id),
  action        TEXT NOT NULL,
  params_digest TEXT NOT NULL,
  issued_at     TEXT NOT NULL,
  expires_at    TEXT,
  consumed_at   TEXT
);
