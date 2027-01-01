// apps/bridge/test/collab-subtask.test.mjs · 子任务协同：状态机 / CAS / 深度·并发·TTL·预算硬限 / 产物校验 / 汇总回收
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { ensureCollabSchema } from '../src/collab-schema.mjs';
import {
  spawnSubtask,
  transitionSubtask,
  listSubtasks,
  collectAcceptedArtifacts,
  SUBTASK_LIMITS,
} from '../src/collab-subtask.mjs';

const LEGAL_ARTIFACT = { kind: 'file', uri: 'src/a.mjs', sha256: 'a'.repeat(64), size_bytes: 10 };

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureCollabSchema(db);
  // 父协同单 c1：创建方 org-1、验收人 verifier-1、预算总额 100 已用 20（剩余 80）
  db.prepare(
    `INSERT INTO collab_order
      (collab_id, object_ref, domain_id, request_id, from_agent_id, to_agent_id, creator_org_id,
       assignee_org_id, verifier_agent_id, state, title, summary, spec_json, delegation_id, round,
       max_rounds, deadline_at, budget_total, budget_used, version, created_at, updated_at)
     VALUES ('c1', 'obj-1', 'dom.tech', 'r-c3-1', 'parent-1', 'a2', 'org-1', 'org-2', 'verifier-1',
       'accepted', '父单', '父协同单', '{}', 'dg-c3-1', 1, 5, '2099-01-01T00:00:00Z', 100, 20, 1,
       '2026-12-31T00:00:00Z', '2026-12-31T00:00:00Z')`
  ).run();
  return db;
}

const PARENT_CTX = { agent_id: 'parent-1', owner_org_id: 'org-1' };
const ASSIGNEE_CTX = { agent_id: 'a1', owner_org_id: 'org-2' };

function spawn(db, over = {}) {
  return spawnSubtask(
    db,
    {
      parent_collab_id: 'c1',
      root_object_ref: 'obj-1',
      domain_id: 'dom.tech',
      assignee_agent_id: 'a1',
      spec: { checks: ['do x'], max_rounds: 1 },
      budget_limit: 10,
      ttl_ms: 60000,
      ...over,
    },
    PARENT_CTX
  );
}

/** 走通 assigned→working→delivered，返回子单 id */
function deliverOnce(db, subtaskId, artifacts = [LEGAL_ARTIFACT]) {
  const s1 = transitionSubtask(db, { subtask_id: subtaskId, action: 'start', expected_version: 1 }, ASSIGNEE_CTX);
  assert.equal(s1.ok, true, s1.reason);
  const s2 = transitionSubtask(
    db,
    { subtask_id: subtaskId, action: 'deliver', expected_version: 2, result_artifacts: artifacts },
    ASSIGNEE_CTX
  );
  assert.equal(s2.ok, true, s2.reason);
  return s2;
}

test('1. spawnSubtask 初态 assigned、depth=0、version=1、deadline_at 由 ttl_ms 算出', () => {
  const db = makeDb();
  const r = spawn(db, { ttl_ms: 60000 });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.state, 'assigned');
  assert.equal(r.depth, 0);
  assert.equal(r.version, 1);
  const rows = listSubtasks(db, { parent_collab_id: 'c1' });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.state, 'assigned');
  assert.equal(row.depth, 0);
  assert.equal(row.version, 1);
  assert.equal(row.assignee_agent_id, 'a1');
  assert.equal(new Date(row.deadline_at).getTime() - new Date(row.created_at).getTime(), 60000);
  assert.deepEqual(row.result_artifacts, []);
});

test('2. depth 沿父子单链 +1：根 depth 0、子 depth 1、孙 depth 2；第四层超 maxDepth 拒', () => {
  const db = makeDb();
  const root = spawn(db);
  assert.equal(root.ok, true, root.reason);
  const child = spawn(db, { parent_subtask_id: root.subtask_id });
  assert.equal(child.ok, true, child.reason);
  assert.equal(child.depth, 1);
  const grand = spawn(db, { parent_subtask_id: child.subtask_id });
  assert.equal(grand.ok, true, grand.reason);
  assert.equal(grand.depth, 2);
  const great = spawn(db, { parent_subtask_id: grand.subtask_id });
  assert.equal(great.ok, false);
  assert.equal(great.code, 'STATE_CONFLICT');
});

test('3. 并发硬限：同一父协同单下第 9 个活跃子单拒（STATE_CONFLICT）', () => {
  const db = makeDb();
  for (let i = 0; i < SUBTASK_LIMITS.maxActivePerParent; i++) {
    const r = spawn(db, { root_object_ref: `obj-c-${i}` });
    assert.equal(r.ok, true, r.reason);
  }
  const ninth = spawn(db, { root_object_ref: 'obj-c-9' });
  assert.equal(ninth.ok, false);
  assert.equal(ninth.code, 'STATE_CONFLICT');
  const active = listSubtasks(db, { parent_collab_id: 'c1' });
  assert.equal(active.length, SUBTASK_LIMITS.maxActivePerParent);
});

test('4. TTL 超限拒（STATE_CONFLICT，maxTtlMs=1800000）', () => {
  const db = makeDb();
  const r = spawn(db, { ttl_ms: SUBTASK_LIMITS.maxTtlMs + 1 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'STATE_CONFLICT');
  const ok = spawn(db, { ttl_ms: SUBTASK_LIMITS.maxTtlMs });
  assert.equal(ok.ok, true, ok.reason);
});

test('5. 预算超限拒（PERMISSION_DENIED，delegation budget exceeded；父剩余 80）', () => {
  const db = makeDb();
  const over = spawn(db, { budget_limit: 81 });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'PERMISSION_DENIED');
  assert.equal(over.reason, 'delegation budget exceeded');
  const fit = spawn(db, { budget_limit: 80 });
  assert.equal(fit.ok, true, fit.reason);
});

test('6. start/deliver 非受托子代理拒（PERMISSION_DENIED）；受托本人可推进到 delivered', () => {
  const db = makeDb();
  const r = spawn(db);
  const stranger = { agent_id: 'x9', owner_org_id: 'org-9' };
  const s1 = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 1 }, stranger);
  assert.equal(s1.ok, false);
  assert.equal(s1.code, 'PERMISSION_DENIED');
  const ok = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 1 }, ASSIGNEE_CTX);
  assert.equal(ok.ok, true, ok.reason);
  const s2 = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [LEGAL_ARTIFACT] },
    stranger
  );
  assert.equal(s2.ok, false);
  assert.equal(s2.code, 'PERMISSION_DENIED');
  const delivered = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [LEGAL_ARTIFACT] },
    ASSIGNEE_CTX
  );
  assert.equal(delivered.ok, true, delivered.reason);
  assert.equal(delivered.state, 'delivered');
});

test('7. accept_sub/reject_sub 角色校验：非创建方且非验收人拒；创建方组织与指定验收人可通过', () => {
  const db = makeDb();
  const r = spawn(db);
  deliverOnce(db, r.subtask_id);

  const stranger = { agent_id: 'stranger-1', owner_org_id: 'org-9' };
  const noOrg = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'accept_sub', expected_version: 3 }, stranger);
  assert.equal(noOrg.ok, false);
  assert.equal(noOrg.code, 'PERMISSION_DENIED');

  // 指定验收人（verifier_agent_id）可 accept_sub
  const verifierCtx = { agent_id: 'verifier-1', owner_org_id: 'org-9' };
  const accepted = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'accept_sub', expected_version: 3 }, verifierCtx);
  assert.equal(accepted.ok, true, accepted.reason);
  assert.equal(accepted.state, 'accepted');

  // 第二个子单：创建方组织成员 reject_sub
  const r2 = spawn(db, { root_object_ref: 'obj-1' });
  deliverOnce(db, r2.subtask_id);
  const rejected = transitionSubtask(db, { subtask_id: r2.subtask_id, action: 'reject_sub', expected_version: 3 }, PARENT_CTX);
  assert.equal(rejected.ok, true, rejected.reason);
  assert.equal(rejected.state, 'rejected');
});

test('8. expected_version CAS 不符回 STATE_CONFLICT，版本不被推进', () => {
  const db = makeDb();
  const r = spawn(db);
  const bad = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 99 }, ASSIGNEE_CTX);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'STATE_CONFLICT');
  const row = listSubtasks(db, { parent_collab_id: 'c1' })[0];
  assert.equal(row.version, 1);
  assert.equal(row.state, 'assigned');
});

test('9. 非法转移拒：working --accept_sub--> 非法；终态后再 start 拒', () => {
  const db = makeDb();
  const r = spawn(db);
  transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 1 }, ASSIGNEE_CTX);
  const illegal = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'accept_sub', expected_version: 2 },
    PARENT_CTX
  );
  assert.equal(illegal.ok, false);
  assert.equal(illegal.code, 'STATE_CONFLICT');
  // 走到 accepted 终态后再 start
  transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [LEGAL_ARTIFACT] },
    ASSIGNEE_CTX
  );
  transitionSubtask(db, { subtask_id: r.subtask_id, action: 'accept_sub', expected_version: 3 }, PARENT_CTX);
  const afterTerminal = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'start', expected_version: 4 },
    ASSIGNEE_CTX
  );
  assert.equal(afterTerminal.ok, false);
  assert.equal(afterTerminal.code, 'STATE_CONFLICT');
});

test('10. deliver 产物：空数组 / 坏 sha256 拒；合法产物落库并被 collectAcceptedArtifacts 回收', () => {
  const db = makeDb();
  const r = spawn(db);
  transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 1 }, ASSIGNEE_CTX);

  const empty = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [] },
    ASSIGNEE_CTX
  );
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_ARG');

  const badSha = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [{ kind: 'file', uri: 'src/b.mjs', sha256: 'zz', size_bytes: 3 }] },
    ASSIGNEE_CTX
  );
  assert.equal(badSha.ok, false);
  assert.equal(badSha.code, 'INVALID_ARG');

  const delivered = transitionSubtask(
    db,
    { subtask_id: r.subtask_id, action: 'deliver', expected_version: 2, result_artifacts: [LEGAL_ARTIFACT] },
    ASSIGNEE_CTX
  );
  assert.equal(delivered.ok, true, delivered.reason);
  transitionSubtask(db, { subtask_id: r.subtask_id, action: 'accept_sub', expected_version: 3 }, PARENT_CTX);

  const collected = collectAcceptedArtifacts(db, { root_object_ref: 'obj-1' });
  assert.equal(collected.length, 1);
  assert.deepEqual(collected[0], LEGAL_ARTIFACT);
});

test('11. TTL 过期：transitionSubtask 先拒写并落 cancelled（STATE_CONFLICT）', () => {
  const db = makeDb();
  const r = spawn(db, { ttl_ms: 1000 });
  const expiredCtx = { agent_id: 'a1', owner_org_id: 'org-2', now: Date.now() + 5000 };
  const s = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 1 }, expiredCtx);
  assert.equal(s.ok, false);
  assert.equal(s.code, 'STATE_CONFLICT');
  const row = listSubtasks(db, { parent_collab_id: 'c1' })[0];
  assert.equal(row.state, 'cancelled');
  // cancelled 终态不可再转移
  const again = transitionSubtask(db, { subtask_id: r.subtask_id, action: 'start', expected_version: 2 }, expiredCtx);
  assert.equal(again.ok, false);
  assert.equal(again.code, 'STATE_CONFLICT');
});

test('12. listSubtasks 按 root_object_ref / parent_collab_id 过滤', () => {
  const db = makeDb();
  spawn(db, { root_object_ref: 'obj-1' });
  spawn(db, { root_object_ref: 'obj-1' });
  spawn(db, { root_object_ref: 'obj-2', parent_collab_id: 'c1' });

  const byRoot = listSubtasks(db, { root_object_ref: 'obj-1' });
  assert.equal(byRoot.length, 2);
  assert.ok(byRoot.every((x) => x.root_object_ref === 'obj-1'));

  const byParent = listSubtasks(db, { parent_collab_id: 'c1' });
  assert.equal(byParent.length, 3);

  const none = listSubtasks(db, { root_object_ref: 'obj-none' });
  assert.equal(none.length, 0);
});

test('13. collectAcceptedArtifacts 只收 accepted，不收 rejected / working', () => {
  const db = makeDb();
  // accepted 子单
  const r1 = spawn(db);
  deliverOnce(db, r1.subtask_id, [LEGAL_ARTIFACT]);
  transitionSubtask(db, { subtask_id: r1.subtask_id, action: 'accept_sub', expected_version: 3 }, PARENT_CTX);

  // rejected 子单
  const r2 = spawn(db, { root_object_ref: 'obj-1' });
  deliverOnce(db, r2.subtask_id, [{ kind: 'file', uri: 'src/c.mjs', sha256: 'b'.repeat(64), size_bytes: 5 }]);
  transitionSubtask(db, { subtask_id: r2.subtask_id, action: 'reject_sub', expected_version: 3 }, PARENT_CTX);

  // working 子单（未交付）
  const r3 = spawn(db, { root_object_ref: 'obj-1' });
  transitionSubtask(db, { subtask_id: r3.subtask_id, action: 'start', expected_version: 1 }, ASSIGNEE_CTX);

  const collected = collectAcceptedArtifacts(db, { root_object_ref: 'obj-1' });
  assert.equal(collected.length, 1);
  assert.deepEqual(collected[0], LEGAL_ARTIFACT);
});

test('14. SUBTASK_LIMITS 冻结值断言；缺必填 / 非法预算与 TTL 回 INVALID_ARG', () => {
  assert.equal(Object.isFrozen(SUBTASK_LIMITS), true);
  assert.equal(SUBTASK_LIMITS.maxDepth, 2);
  assert.equal(SUBTASK_LIMITS.maxActivePerParent, 8);
  assert.equal(SUBTASK_LIMITS.maxTtlMs, 1800000);

  const db = makeDb();
  const noAssignee = spawn(db, { assignee_agent_id: '' });
  assert.equal(noAssignee.ok, false);
  assert.equal(noAssignee.code, 'INVALID_ARG');

  const badBudget = spawn(db, { budget_limit: -1 });
  assert.equal(badBudget.ok, false);
  assert.equal(badBudget.code, 'INVALID_ARG');

  const badTtl = spawn(db, { ttl_ms: -1 });
  assert.equal(badTtl.ok, false);
  assert.equal(badTtl.code, 'INVALID_ARG');

  const missingRow = transitionSubtask(db, { subtask_id: 'st_nope', action: 'start', expected_version: 1 }, ASSIGNEE_CTX);
  assert.equal(missingRow.ok, false);
  assert.equal(missingRow.code, 'NOT_FOUND');
});
