-- 0003_memory.rollback.sql · 0003 的回滚件（降级演练用）
-- guard: reason_count.*
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚后两张记忆表不存在，
--   再跑 migrate 会由 schema.sql 重建（CREATE TABLE IF NOT EXISTS）——计数与候选一并失效，这是有意的。

DROP INDEX IF EXISTS ux_memcand_pending;
DROP TABLE IF EXISTS memory_candidate;
DROP TABLE IF EXISTS reason_count;
