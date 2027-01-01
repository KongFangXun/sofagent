-- 0009_edge_idem.sql · RP-30 P2 中心侧持久幂等表：seal_event / approval_notify 两 scope 按 (scope, request_id) 去重
-- guard: edge_idem.*
-- 表级 guard（`edge_idem.*`）：本件 CREATE TABLE 进临时库逐表比列 / 索引 / UNIQUE / STRICT。
-- 语义：首调占位成功后执行副作用；成功回写 result_json，重放直接回首次结果；失败删除占位可重试。
-- 幂等键由调用方显式给 request_id；无 request_id 不查本表、不写本表（行为逐字不变）。

CREATE TABLE IF NOT EXISTS edge_idem (
  scope       TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (scope, request_id)
);
