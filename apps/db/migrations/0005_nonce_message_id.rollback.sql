-- 0005_nonce_message_id.rollback.sql · 0005 的回滚件（降级演练用）
-- guard: nonce.message_id notnull=0
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），guard 只为与正向件同形。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚后 message_id 连同已回填的消息号一并没了（DROP COLUMN 不保留数据），
--   再跑 migrate 会重新 ADD COLUMN，但已回填的号回不来——回滚前先导出；之后现有卡再点一律零 PATCH（卡面停在原样）。
-- 注意：DROP COLUMN 需要 SQLite >= 3.35（node 22 内置的 node:sqlite 满足）。

ALTER TABLE nonce DROP COLUMN message_id;
