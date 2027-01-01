-- 0002_nonce.rollback.sql · 0002 的回滚件（降级演练用）
-- guard: nonce.*
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚后 nonce 表不存在，
--   再跑 migrate 会重新建表（CREATE TABLE IF NOT EXISTS），已发卡片的一次性编号随 DROP 一并消失——
--   降级即旧卡失效（nonce 表 DROP 后值不存在，重放 404 ANCHOR_NOT_FOUND），演练只验形状可回退。

DROP TABLE IF EXISTS nonce;
