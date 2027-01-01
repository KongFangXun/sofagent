-- 0004_object_state_title.rollback.sql · 0004 的回滚件（降级演练用）
-- guard: object_state.title
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚后 title 列连同里面的标题一并没了
--   （DROP COLUMN 不保留数据），再跑 migrate 会重新 ADD COLUMN，但老标题回不来——回滚前先导出。
-- 注意：DROP COLUMN 需要 SQLite >= 3.35（node 22 内置的 node:sqlite 满足）。

ALTER TABLE object_state DROP COLUMN title;
