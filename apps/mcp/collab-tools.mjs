// apps/mcp/collab-tools.mjs · 协同四工具 MCP schema 正本（RP-25 C5）
// 口径（执行书 §3.6）：
//   · 本件顶层零 import 其它本仓模块（保证 MCP 网关闭包只增这 1 个文件）；
//   · 导出常量名定死 COLLAB_MCP_SCHEMAS，形状 `{ [name]: { description, input } }`；
//   · 入参键名严禁身份伪造键（org_id / owner_org_id / user_id / actor_id / bot_id / subject），
//     归属组织只由服务端按 Bearer token 计算；本件只声明 schema，不做鉴权与库表查询。

/** 协同四工具 schema 表（顺序即 tools/list 登记序，键名与 ROUTES 一致） */
export const COLLAB_MCP_SCHEMAS = Object.freeze({
  agent_search: {
    description: '检索在册且 active 的 Agent 名册（只读），可按名称/编号或能力标签过滤。',
    input: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按 agent_id 或名称子串过滤（大小写不敏感，≤100 字）' },
        capability: { type: 'string', description: '按能力标签精确匹配过滤（≤64 字）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限（1..50，缺省 20）' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  collab_list: {
    description: '列出当前调用方作为发起方或受托方的协同主单（只读），可按状态过滤。',
    input: {
      type: 'object',
      properties: {
        state: { type: 'string', description: '按单据状态精确过滤（offered/accepted/delivered/closed/rejected_final/expired/cancelled）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限（1..50，缺省 20）' },
        offset: { type: 'integer', minimum: 0, description: '翻页偏移（缺省 0）' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  collab_offer: {
    description: '向指定在册 Agent 发起协同要约；归属组织与目标域只由服务端按 token 解析。',
    input: {
      type: 'object',
      properties: {
        to_agent: { type: 'string', description: '目标在册 agent_id（必填）' },
        title: { type: 'string', description: '要约标题（1..200 字符，必填）' },
        summary: { type: 'string', description: '协同说明（1..500 字符，必填）' },
        acceptance_spec: {
          type: 'object',
          description: '验收条件：{ checks: string[], max_rounds?: 1..5 }（缺省 max_rounds=3）',
        },
        required_artifacts: {
          type: 'array',
          description: '要求交付的产物清单（契约校验：kind/uri/sha256/size_bytes）',
          items: { type: 'object' },
        },
        budget_total: { type: 'integer', minimum: 0, description: '预算总额（≥0 安全整数，必填）' },
        deadline_at: { type: 'string', description: '截止 ISO 时间（必填）' },
        delegation_id: { type: 'string', description: '关联授权单编号（必填）' },
        request_id: { type: 'string', description: '幂等请求号（8..128 字符，必填）' },
        to_capability: { type: 'string', description: '目标能力标签（可选）' },
        verifier_agent_id: { type: 'string', description: '指定验收人 agent_id（可选）' },
      },
      required: ['to_agent', 'title', 'summary', 'budget_total', 'deadline_at', 'delegation_id', 'request_id'],
      additionalProperties: false,
    },
  },
  collab_decide: {
    description:
      '推进协同主单或子任务状态：主单动作 accept/submit_result/accept_result/reject_result；子任务动作 assign/start/deliver/accept_sub/reject_sub。主单与子任务二选一标识。',
    input: {
      type: 'object',
      properties: {
        collab_id: { type: 'string', description: '协同主单编号（主单动作时必填）' },
        subtask_id: { type: 'string', description: '子任务编号（子任务动作时必填）' },
        action: { type: 'string', description: '主单动作：accept/submit_result/accept_result/reject_result' },
        subtask_action: { type: 'string', description: '子任务动作：assign/start/deliver/accept_sub/reject_sub' },
        expected_version: { type: 'integer', minimum: 1, description: '当前单据版本号（CAS 乐观锁，必填）' },
        artifacts: { type: 'array', description: '交付产物清单（submit_result/deliver 时必填）', items: { type: 'object' } },
        reason_code: { type: 'string', description: '退回/拒因码（命中协同契约闭集）' },
        note: { type: 'string', description: '备注说明（可选，≤500 字）' },
      },
      required: ['expected_version'],
      additionalProperties: false,
    },
  },
});
