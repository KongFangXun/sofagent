-- 0004_object_state_title.sql · object_state 补 title 列（单据标题，人看的）
-- guard: object_state.title
-- 为什么可空、无默认值：老单没有标题是常态，NOT NULL 会把老库的升级卡死；
--   没标题就是 NULL，不发明空串（空串与 NULL 在卡面回落、待签列表两处要再判一次）。
-- 为什么不入 CAS：标题是给人看的，改标题不该把 version 推进一版（否则正在签的人手里的卡全成旧版）。
-- 存量行不回填：迁移前没有标题这个事实是事实，不替人编一个。
-- 幂等：migrate.mjs 先按 guard 行查 PRAGMA table_info，列已在则跳过并打印 already。

ALTER TABLE object_state ADD COLUMN title TEXT;
