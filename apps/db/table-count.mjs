// apps/db/table-count.mjs · 十四表清单与表数期望值——独立于 node:sqlite 的纯常量件
// 单独成件的理由：`cli up` 只要 EXPECTED_TABLE_COUNT 一个数，若从 doctor.mjs 取会把 node:sqlite + migrate.mjs 的顶层 import 链
//   整条拖进 up 主进程。up 主进程本身经 lib.mjs / identity.mjs 已用 sqlite（Node 22 固有 1 次 ExperimentalWarning），
//   但 doctor 子进程的噪音由 runNode 的 --no-warnings 封（见 apps/cli/main.mjs），本件保证主进程不多拉一条 sqlite 链。

/** 十四表清单，顺序 = apps/db/schema.sql 的建表序；仓内只此一处期望值 */
export const FOURTEEN_TABLES = [
  'domain',
  'org_node',
  'role_grant',
  'bot_binding',
  'session_link',
  'task_link',
  'seal_link',
  'object_state',
  'handoff_record',
  'approval',
  'identity',
  'nonce',
  'reason_count',
  'memory_candidate',
];

/**
 * 独立字面锚：表数期望值不随清单同删（防同删一表按 13 判绿）。
 * 清单长度 ≠ 14 即内部锚断裂，直接退 1；期望值以本字面为准，不另抄第二处。
 */
export const EXPECTED_TABLE_COUNT = 14;

/** 允许的扩展表（不计入底座十四表，但须在启动自检单独可见）：t3 撤销表 + 协同六表（collab-schema.mjs 懒建）+ 协同板三表（0008 迁移）+ 边界写口幂等表（0009 迁移） */
export const ALLOWED_EXTENSION_TABLES = Object.freeze([
  'token_revocation',
  'actor_agent',
  'delegation_grant',
  'collab_order',
  'subtask_order',
  'collab_event',
  'collab_gate_hold',
  'swarm_announce',
  'swarm_notes',
  'swarm_tasks',
  'edge_idem',
]);
if (FOURTEEN_TABLES.length !== EXPECTED_TABLE_COUNT) {
  console.error(
    `内部锚断裂：FOURTEEN_TABLES 长度 ${FOURTEEN_TABLES.length} ≠ 期望 ${EXPECTED_TABLE_COUNT}（表数清单被同删？）`,
  );
  process.exit(1);
}
