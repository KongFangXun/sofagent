-- 0005_nonce_message_id.sql · nonce 补 message_id 列（发卡成功时回填飞书返回的消息号）
-- guard: nonce.message_id notnull=0
-- 为什么可空、无默认值：发号时还不知道消息号（sendCard 先写 nonce 行、发出成功后才有 message_id 可回填）；
--   老库存量 nonce 行没有消息号是事实，不替人编一个——NULL 行在 handleCard 里一律零 PATCH（宁停原样，签字路径不受影响）。
-- 为什么不加唯一约束：一张卡的两枚 nonce（同意 / 拒绝）同属一条消息，message_id 本就允许重复。
-- 幂等：migrate.mjs 先按 guard 行查 PRAGMA table_info，列已在则跳过并打印 already。

ALTER TABLE nonce ADD COLUMN message_id TEXT;
