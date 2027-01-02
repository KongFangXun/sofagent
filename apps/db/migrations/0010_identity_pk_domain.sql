-- 0010_identity_pk_domain.sql · RP-30 D-1A（U-3 支 A）：identity PK 由 (im_source, im_userid) 演进为 (domain_id, im_source, im_userid)
-- rebuild: identity pk=domain_id,im_source,im_userid
-- 语义：同账号（im_source, im_userid）在不同域可各绑一条；域内仍唯一。列顺序 / CHECK / FK 与 schema.sql 正本逐字同形。
--
-- ① 迁移前置只读扫描（迁移前人工/脚本先跑，读数须 0 行；旧 PK 下同 (im_source, im_userid) 已唯一，恒 0 行，留档）：
--   SELECT im_source, im_userid, COUNT(*) AS n, COUNT(DISTINCT domain_id) AS d
--     FROM identity GROUP BY im_source, im_userid HAVING d > 1;
--   读数非 0：先列出去重清单并入迁移（本批不带存量去重写入；撞键即整件回滚）。
--
-- ② 回滚件：0010_identity_pk_domain.rollback.sql（降级演练用，不参与正向执行）。
--
-- 注意：本表无他表引用它；它引用 domain / org_node。SQLite `ALTER TABLE … RENAME TO` 在 legacy_alter_table
-- 默认关下会改写同库 FK 引用——本件建成后须在测试里确认 rename 后 FK 仍指向 domain / org_node。

CREATE TABLE identity_v2 (
  im_source  TEXT NOT NULL CHECK (im_source IN ('feishu', 'wecom', 'dingtalk', 'manual')),
  im_userid  TEXT NOT NULL,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  org_id     TEXT NOT NULL REFERENCES org_node(org_id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (domain_id, im_source, im_userid)
);
INSERT INTO identity_v2 (im_source, im_userid, domain_id, org_id, created_at, retired_at)
  SELECT im_source, im_userid, domain_id, org_id, created_at, retired_at FROM identity;
DROP TABLE identity;
ALTER TABLE identity_v2 RENAME TO identity;
