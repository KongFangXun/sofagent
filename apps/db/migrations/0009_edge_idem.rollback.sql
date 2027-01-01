-- 0009_edge_idem.rollback.sql · 0009 的回滚件（降级演练用）
-- guard: edge_idem.*
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚只拆 edge_idem，不丢既有十四表与协同板三表数据。

DROP TABLE IF EXISTS edge_idem;
