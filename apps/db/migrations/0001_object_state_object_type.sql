-- 0001_object_state_object_type.sql · object_state 补 object_type 列（老库与存量回填）
-- guard: object_state.object_type notnull=1 default=legacy
-- 为什么用 DEFAULT 'legacy'：存量行没有类型，只能按「迁移前就存在」这一事实标 legacy；
--   新单由写入方显式给 tech-dev，不靠默认值（默认值只兜住老行）。
-- 幂等：migrate.mjs 先按 guard 行查 PRAGMA table_info，列已在则跳过并打印 already。

ALTER TABLE object_state ADD COLUMN object_type TEXT NOT NULL DEFAULT 'legacy';
