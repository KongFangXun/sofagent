-- 0007_handoff_artifacts.rollback.sql · 0007 的回滚件（降级演练用）
-- guard: handoff_record.artifacts_json
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；DROP COLUMN 不保留 artifacts_json 数据。

ALTER TABLE handoff_record DROP COLUMN artifacts_json;
