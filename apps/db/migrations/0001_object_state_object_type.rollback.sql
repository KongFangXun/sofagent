-- 0001_object_state_object_type.rollback.sql · 0001 的回滚件（降级演练用）
-- guard: object_state.object_type notnull=1 default=legacy
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚后 object_type 列不再存在，
--   再跑 migrate 会重新 ADD COLUMN 并按默认值把存量行标回 legacy。
-- 注意：DROP COLUMN 需要 SQLite >= 3.35（node 22 内置的 node:sqlite 满足）。

ALTER TABLE object_state DROP COLUMN object_type;
