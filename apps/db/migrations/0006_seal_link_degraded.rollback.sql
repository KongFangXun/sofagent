-- 0006_seal_link_degraded.rollback.sql · 0006 的回滚件（降级演练用）
-- guard: seal_link.degraded notnull=1 default=1
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；DROP COLUMN 不保留数据——
--   回滚会把所有行 degraded 重置为 DEFAULT 1；unverifiable+degraded=0 的漂移行回滚再迁后降为 not-measured。
--   回滚前先导出 `SELECT * FROM seal_link WHERE degraded=0` 留证。
--   （实测 v0→migrate→DROP COLUMN→migrate 往返：degraded 0→1，doctor 对该行 rc=2 → rc=0，漂移被洗掉。）
-- 注意：DROP COLUMN 需要 SQLite >= 3.35（node 22 内置的 node:sqlite 满足）。

ALTER TABLE seal_link DROP COLUMN degraded;
