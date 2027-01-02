-- 0010_identity_pk_domain.rollback.sql · 0010 的回滚件（降级演练用，不参与正向执行）
-- 回滚件不参与正向执行（migrate 排除 *.rollback.sql），这里不声明 guard / rebuild。
-- 用法：备份库后 `sqlite3 <库副本> < 本件`；回滚只拆 identity 的 PK 演进，不丢既有十四表与协同板三表数据。
-- 回滚前提：不存在跨域同 (im_source, im_userid) 重复行；否则撞旧 PK (im_source, im_userid) 唯一约束，
-- 本件作为整批语句在事务内执行时失败并回滚事务（不留半件）。

CREATE TABLE identity_v2 (
  im_source  TEXT NOT NULL CHECK (im_source IN ('feishu', 'wecom', 'dingtalk', 'manual')),
  im_userid  TEXT NOT NULL,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  org_id     TEXT NOT NULL REFERENCES org_node(org_id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (im_source, im_userid)
);
INSERT INTO identity_v2 (im_source, im_userid, domain_id, org_id, created_at, retired_at)
  SELECT im_source, im_userid, domain_id, org_id, created_at, retired_at FROM identity;
DROP TABLE identity;
ALTER TABLE identity_v2 RENAME TO identity;
