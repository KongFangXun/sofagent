-- 0007_handoff_artifacts.sql · handoff_record 补 artifacts_json 列（交接附带产物清单 JSON）
-- guard: handoff_record.artifacts_json
-- 可空、无默认、不回填：老库历史行该列 NULL；新行由 ports.mjs 写入，缺省 / 空数组落 NULL。
-- 幂等：migrate.mjs 先按 guard 行查 PRAGMA table_info，列已在则跳过并打印 already。

ALTER TABLE handoff_record ADD COLUMN artifacts_json TEXT;
