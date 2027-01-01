-- 0008_swarm_board.rollback.sql · 0008 的回滚件（降级演练用）
-- guard: swarm_announce.*
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚只拆三表，不丢既有十四表数据。

DROP TABLE IF EXISTS swarm_tasks;
DROP TABLE IF EXISTS swarm_notes;
DROP TABLE IF EXISTS swarm_announce;
