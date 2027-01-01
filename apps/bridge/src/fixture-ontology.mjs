// apps/bridge/src/fixture-ontology.mjs · 仓内固定本体件（四个动作见 templates/data-model.md §4）
// 用途：`sofagent up` 缺 --ontology 时用 apps/bridge/test/fixtures/export.json；
//       该件不在（新克隆后被人删掉）时按本件写一份，再引用它——缺参数不等于回 503。
// 为什么固定：console 的 POST /v1/sign 要靠 sign=true 的动作判收口；没有本体只能 503。
// 同源关系：slice.mjs 用 :memory: 自证时自带一份（不落盘），seed.mjs 与本件同用 FIXTURE_EXPORT。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RUNTIME_REJECT_REASONS } from './ontology-map.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 仓内固定件的住址；与 seed.mjs 写出的文件名一致 */
export const ONTOLOGY_FIXTURE = path.join(HERE, '..', 'test', 'fixtures', 'export.json');

/** 交接链的四个动作；action_id 与 slice.mjs 逐字相同（reroute · submit · reject · approve） */
export const FIXTURE_EXPORT = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['draft', 'misrouted', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['draft', 'misrouted'], to_state: 'assigned',
      when: '工单 category_mismatch=True 时改派到三线', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign',
      when: '处理完成且发票齐全时提交签字', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'reject', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'assigned',
      when: '判据不成立或缺件时退回上一环', to: { bots: [], orgs: [] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true,
      when: '签字人确认结论', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { object_id: 'ticket', action_id: 'reroute', from: 'draft', to: 'assigned' },
    { object_id: 'ticket', action_id: 'reroute', from: 'misrouted', to: 'assigned' },
    { object_id: 'ticket', action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { object_id: 'ticket', action_id: 'reject', from: 'pending_sign', to: 'assigned' },
    { object_id: 'ticket', action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],

  // 拒因候选：原因清单来自动作 when 的取反（拒因码见 `ontology/export.json` 的 `reject_reasons`）。MVP 阶段不解析自然语言，
  // 改为在本体显式列出——正本仍在本体，前端不硬编码。
  // 引用 RUNTIME_REJECT_REASONS 而不再抄第四份字面量：`buildOntology` 的缺省回落、`toRuntime` 的补法、
  // 本件的固定件三处同源，改一处即三处一致（此前是各写一份，改一处就漂）。
  reject_reasons: RUNTIME_REJECT_REASONS,
};

/** 确保固定件在位，返回其绝对路径；不在则按 FIXTURE_EXPORT 写一份（内容与 seed 同款） */
export function ensureFixtureOntology(file = ONTOLOGY_FIXTURE) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(FIXTURE_EXPORT, null, 2) + '\n');
  }
  return file;
}
