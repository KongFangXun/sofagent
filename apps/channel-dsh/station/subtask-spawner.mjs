// subtask-spawner.mjs · SPLIT 条目 → subtask_order 派生（depth 0，直 import 既有状态机；RP-26 K-09）
// 口径：SPLIT_LIMITS 服务端兜底；先按 maxPerTicket 截断，再滤 budget > maxBudget；
// 单条失败记入 results 不阻断其余；不把 spec 正文放进返回值/日志。

import { spawnSubtask } from '../../bridge/src/collab-subtask.mjs';
import { resolveTargetAgent } from '../../bridge/src/collab-actor.mjs';

/** 子单兜底限额（与 SUBTASK_LIMITS 服务端硬限正交；本批 depth 0 不做嵌套链） */
export const SPLIT_LIMITS = Object.freeze({ maxPerTicket: 5, maxBudget: 50 });

/**
 * @param {import('node:sqlite').DatabaseSync} wdb 主库句柄（syncTicket 作用域既有句柄）
 * @param {object} arg { taskId, ticketId, objectRef, domainId, rootObjectRef, splits, now, botId }
 * @returns {{ spawned: object[], dropped: number, results: object[], skipped?: string }}
 */
export function spawnFromSplit(wdb, { taskId, ticketId, objectRef, domainId, rootObjectRef, splits, now, botId } = {}) {
  const list = Array.isArray(splits) ? splits : [];
  if (!rootObjectRef) {
    return { spawned: [], dropped: list.length, skipped: 'no_root_object_ref', results: [] };
  }
  const head = list.slice(0, SPLIT_LIMITS.maxPerTicket);
  const truncated = list.length - head.length;

  const spawned = [];
  const results = [];
  let budgetDropped = 0;
  for (const s of head) {
    if (typeof s.budget !== 'number' || s.budget > SPLIT_LIMITS.maxBudget) {
      budgetDropped++;
      results.push({ ok: false, code: 'BUDGET_EXCEEDED', assignee: s.assignee });
      continue;
    }
    const target = resolveTargetAgent(wdb, { to_agent: s.assignee, domain_id: domainId });
    if (!target.ok) {
      results.push({ ok: false, code: target.code || 'DOWNSTREAM_NOT_FOUND', assignee: s.assignee });
      continue;
    }
    const r = spawnSubtask(wdb, {
      parent_collab_id: null,
      parent_subtask_id: null,
      root_object_ref: rootObjectRef,
      domain_id: domainId,
      assignee_agent_id: s.assignee,
      spec: s.spec,
      budget_limit: s.budget,
      ttl_ms: 1800000,
    }, { actor: { kind: 'bot', ref: botId }, domain_id: domainId, now });
    if (r.ok) {
      spawned.push({ subtask_id: r.subtask_id, assignee: s.assignee, budget: s.budget });
      results.push({ ok: true, subtask_id: r.subtask_id, code: null });
    } else {
      results.push({ ok: false, code: r.code, assignee: s.assignee });
    }
  }
  return { spawned, dropped: truncated + budgetDropped, results };
}
