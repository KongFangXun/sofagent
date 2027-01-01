-- 0006_seal_link_degraded.sql · seal_link 补 degraded 列（落链时有无 HMAC 签名背书）
-- guard: seal_link.degraded notnull=1 default=1
-- 为什么 DEFAULT 1：老库行与缺省写入都按「未背书」计——宁报降级，不替人断言「有签名」。
--   doctor 据 verified_chain × degraded 分流：unverifiable+1 → not-measured（无钥降级，现状口径）；
--   unverifiable+0 → drift（有签名却自报不可核：签名被剥离或后读异常，不是合法未测量）。
-- 为什么 CHECK (0,1)：与 schema.sql 正本同形；手改成别的值会在 doctor 分流时落进 drift 分支。
-- 幂等：migrate.mjs 先按 guard 行查 PRAGMA table_info，列已在则跳过并打印 already（SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS）。

ALTER TABLE seal_link ADD COLUMN degraded INTEGER NOT NULL DEFAULT 1 CHECK (degraded IN (0, 1));
