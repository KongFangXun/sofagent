// apps/mcp/context-tools.mjs · MCP 上下文工具纯定义（不读环境变量、不发网络请求）
// 与 ports.mjs 的 schemas[name] 同形：{ description, input }，由 server.mjs 本地合并，不改 ports.mjs 正本。

export const CONTEXT_TOOL_SCHEMAS = Object.freeze({
  context_push: {
    description:
      '用调用方自己的 t3 context:write 权限推送与组织相关的上下文或记忆。' +
      '服务端脱敏后只落待审区（pending_review），经人审批准后才进入组织经验池；相同 request_id 与同内容重推幂等去重。',
    input: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'request_id', 'text'],
      properties: {
        kind: { type: 'string', enum: ['context', 'memory'] },
        request_id: { type: 'string' },
        text: { type: 'string' },
        session_id: { type: 'string' },
      },
    },
  },
  context_read: {
    description:
      '用调用方自己的 t3 context:read 权限只读已人审入库的 verified 组织经验（绝不返回未审内容）。' +
      '支持 limit / cursor 游标分页与 q 字面子串过滤。',
    input: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
        q: { type: 'string' },
      },
    },
  },
});
