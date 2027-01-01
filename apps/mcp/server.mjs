// apps/mcp/server.mjs · stdio / Streamable HTTP JSON-RPC 2.0 MCP 壳
// 协议面对齐宿主 engine/mcp：protocolVersion 2024-11-05；initialize · notifications/initialized ·
// ping · tools/list · tools/call；未 initialize 业务方法 -32002；未知方法 -32601；参数错 -32602；内部错 -32603。
// 帧判定：坏 JSON -32700、非法请求 -32600（响应恒带 id）；无 id 通知一律不回包；EOF 残行先处理，stdout 排空后退出。
// 工具面：11 工具（只读 / 草稿 / 交接 / 预检 / 待办 / context_push / context_read / 协同四件），审批签署与退回只走飞书带 nonce 审批卡。
// 口径：HTTP 纯转发 /v1（forward.mjs）；前 5 工具 schema 取 ports.mjs，context 两工具取本地 context-tools.mjs，协同四件取本地 collab-tools.mjs。
// 身份只从 token 解析的 claims 取：arguments 不收 org_id / org / actor / actor_ref 等身份键。
// token 来源：stdio 用单进程环境变量 token（仅限受限 t3）；HTTP 网关（http-server.mjs）每请求实例注入调用方 Bearer，
// 两路互不读写模块级全局 token。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { schemas } from '../bridge/src/ports.mjs';
import { forwardRequest, forwardEnv, extractError, ForwardError, isLoopbackBase } from './forward.mjs';
import { CONTEXT_TOOL_SCHEMAS } from './context-tools.mjs';
import { COLLAB_MCP_SCHEMAS } from './collab-tools.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'sofagent-mcp', version: '1.0.0' };

// ── 错误码（JSON-RPC 标准码 + 壳前置闸语义；不往内核错误码表新增码）─────────────
const ERR_NOT_INITIALIZED = -32002;
const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

// 身份伪造键：规范化比对——键名小写、去 `_` 与 `-` 后命中下表即拒；原型污染字面键另拒。
// 对齐 HTTP 403 PERMISSION_DENIED 语义：不采信、不转发、不回显值。
const IDENTITY_KEY_NORM = new Set([
  'orgid', 'org', 'actor', 'actorref', 'actorid', 'botid', 'userid', 'uid', 'subject',
]);
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeKey(k) {
  return String(k).toLowerCase().replace(/[_-]/g, '');
}

function isForgedKey(k) {
  if (PROTO_KEYS.has(k)) return true;
  return IDENTITY_KEY_NORM.has(normalizeKey(k));
}

// 写工具 expected_version 前置闸（缺 / 非 >=0 整数 → -32602，不转发、不触库）
const EXPECTED_VERSION_TOOLS = new Set(['handoff']);

/**
 * 工具 → HTTP method + 路径/body 组装（唯一路由正本）。
 * 可选键值为 undefined / null 时不带进 body；路径参数 encodeURIComponent。
 */
const ROUTES = {
  get_object: {
    method: 'GET',
    build: (a) => ({ path: `/v1/object/${encodeURIComponent(a.object_ref)}`, body: undefined }),
  },
  create_object: {
    method: 'POST',
    build: (a) => ({
      path: '/v1/object',
      body: pick(a, ['object_ref', 'domain_id', 'object_type', 'summary']),
    }),
  },
  handoff: {
    method: 'POST',
    // MCP 交接通道只准普通提交/交接：verdict 钉死 pass，绝不向 /v1/handoff 透传 reason_code 或调用方 verdict
    build: (a) => ({
      path: '/v1/handoff',
      body: {
        ...pick(a, ['object_ref', 'action_id', 'to', 'summary', 'task_id', 'expected_version', 'dsh_session_id']),
        verdict: 'pass',
      },
    }),
  },
  precheck: {
    method: 'POST',
    build: (a) => ({
      path: '/v1/precheck',
      body: pick(a, ['object_ref', 'action_id', 'dsh_session_id', 'reason_code']),
    }),
  },
  todo: {
    method: 'GET',
    build: () => ({ path: '/v1/todo', body: undefined }),
  },
  context_push: {
    method: 'POST',
    build: (a) => ({
      path: '/v1/context/push',
      body: pick(a, ['kind', 'request_id', 'text', 'session_id']),
    }),
  },
  context_read: {
    method: 'GET',
    build: (a) => {
      const query = pick(a, ['limit', 'cursor', 'q']);
      if (query.limit !== undefined) query.limit = String(query.limit);
      return { path: '/v1/context/verified', body: undefined, query };
    },
  },
  agent_search: {
    method: 'GET',
    build: (a) => {
      const query = pick(a, ['query', 'capability', 'limit']);
      if (query.limit !== undefined) query.limit = String(query.limit);
      return { path: '/v1/collab/agents', body: undefined, query };
    },
  },
  collab_list: {
    method: 'GET',
    build: (a) => {
      const query = pick(a, ['state', 'limit', 'offset']);
      if (query.limit !== undefined) query.limit = String(query.limit);
      if (query.offset !== undefined) query.offset = String(query.offset);
      return { path: '/v1/collab/orders', body: undefined, query };
    },
  },
  collab_offer: {
    method: 'POST',
    build: (a) => ({
      path: '/v1/collab/orders',
      body: pick(a, [
        'to_agent', 'title', 'summary', 'acceptance_spec', 'required_artifacts',
        'budget_total', 'deadline_at', 'delegation_id', 'request_id', 'to_capability', 'verifier_agent_id',
      ]),
    }),
  },
  collab_decide: {
    method: 'POST',
    build: (a) => ({
      path: '/v1/collab/decide',
      body: pick(a, ['collab_id', 'subtask_id', 'action', 'subtask_action', 'expected_version', 'artifacts', 'reason_code', 'note']),
    }),
  },
};

const schemaOf = (name) => schemas[name] || CONTEXT_TOOL_SCHEMAS[name] || COLLAB_MCP_SCHEMAS[name];
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export const TOOL_NAMES = Object.keys(ROUTES);

function pick(obj, keys) {
  const out = {};
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
}

/** 入参形态闸：必填键缺失 / 空串 → 返回缺键名；通过返回 null */
function requiredMissing(name, args) {
  const required = schemaOf(name).input.required ?? [];
  for (const k of required) {
    const v = args[k];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return k;
  }
  return null;
}

/** context 两工具的参数类型/值域前置闸（返回错误文案或 null；命中则不发起 HTTP） */
function contextArgsError(name, args) {
  if (name === 'context_push') {
    if (args.kind !== 'context' && args.kind !== 'memory') return 'kind 须为 context 或 memory';
    if (typeof args.request_id !== 'string' || !REQUEST_ID_RE.test(args.request_id)) {
      return 'request_id 须为 8..128 位字母数字或 ._:- 字符';
    }
    if (typeof args.text !== 'string' || args.text.trim().length < 1 || Buffer.byteLength(args.text, 'utf8') > 262144) {
      return 'text 须为非空字符串且 UTF-8 字节数不超过 262144';
    }
    if (args.session_id !== undefined && args.session_id !== null && typeof args.session_id !== 'string') {
      return 'session_id 须为字符串';
    }
  }
  if (name === 'context_read') {
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
      return 'limit 须为 1..100 的整数';
    }
    if (args.cursor !== undefined && typeof args.cursor !== 'string') return 'cursor 须为字符串';
    if (args.q !== undefined && (typeof args.q !== 'string' || args.q.length > 200)) return 'q 须为不超过 200 字符的字符串';
  }
  return null;
}

/**
 * 创建一个壳实例。
 * options.env 可注入 { base, token, timeoutMs }（HTTP 网关按请求隔离 token）；options.preInitialized 供内部网关跳过重复握手。
 * stdio 默认不传 options，沿用 process.env 且 initialized=false。
 */
export function createShell(options = {}) {
  const envOverride = options && options.env ? options.env : null;
  const envOf = () => envOverride || forwardEnv();
  let initialized = options.preInitialized === true;

  function listTools() {
    const tools = TOOL_NAMES.map((name) => ({
      name,
      description: name === 'handoff'
        ? `${schemas[name].description} 本 MCP 通道仅允许普通交接/提交（verdict 固定 pass），退回审批请本人点飞书审批卡`
        : schemaOf(name).description,
      // 壳侧把 handoff 的 verdict 枚举收窄为 ['pass']（不改 ports.mjs 正本，深拷贝不污染共享 schema）
      inputSchema: name === 'handoff'
        ? {
            ...schemas[name].input,
            properties: { ...schemas[name].input.properties, verdict: { type: 'string', enum: ['pass'] } },
          }
        : schemaOf(name).input,
    }));
    return { tools };
  }

  async function callTool(id, params) {
    const name = params?.name;
    // R1-1：未知工具名 / name 缺失或非字符串 → -32602（-32601 只留给未知 method）
    if (typeof name !== 'string' || name === '' || !Object.hasOwn(ROUTES, name)) {
      return rpcError(id, ERR_INVALID_PARAMS, `未知工具：${String(name)}`);
    }
    // R1-2：arguments 缺省（undefined）按 {} 放行；显式 null/数组/字符串/数字/布尔 → -32602
    const rawArgs = params?.arguments;
    const args = rawArgs === undefined ? {} : rawArgs;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return rpcError(id, ERR_INVALID_PARAMS, 'arguments 须为对象');
    }

    // 判据 5：身份伪造闸——自报身份键（含大小写/分隔符变体与原型污染字面键）一律拒收，不转发、不回显值
    const forged = Object.keys(args).find(
      (k) => Object.prototype.hasOwnProperty.call(args, k) && isForgedKey(k)
    );
    if (forged) {
      return rpcError(id, ERR_INVALID_PARAMS, '伪造身份字段拒收：身份只从 token 取', {
        code: 'PERMISSION_DENIED',
        field: forged,
      });
    }

    // handoff 专属 verdict 闸：任何非 pass 值（reject / 大小写变体 / 空串等）显式报错，绝不静默降级放行
    if (name === 'handoff' && args.verdict !== undefined && args.verdict !== 'pass') {
      return rpcError(id, ERR_INVALID_PARAMS, 'MCP 通道 handoff 仅允许普通交接/提交（verdict=pass），退回审批请本人点飞书审批卡', {
        code: 'PERMISSION_DENIED',
      });
    }

    // 契约③：expected_version 前置闸（写工具 handoff）
    if (EXPECTED_VERSION_TOOLS.has(name)) {
      const v = args.expected_version;
      if (!Number.isInteger(v) || v < 0) {
        return rpcError(id, ERR_INVALID_PARAMS, 'EXPECTED_VERSION_REQUIRED：expected_version 须为 >=0 的整数', {
          code: 'EXPECTED_VERSION_REQUIRED',
        });
      }
    }

    const ctxArgErr = contextArgsError(name, args);
    if (ctxArgErr) return rpcError(id, ERR_INVALID_PARAMS, ctxArgErr, { code: 'INVALID_ARG' });

    const missing = requiredMissing(name, args);
    if (missing) return rpcError(id, ERR_INVALID_PARAMS, `缺必填参数：${missing}`, { code: 'INVALID_ARG' });

    const route = ROUTES[name];
    const { path: routePath, body, query } = route.build(args);

    let out;
    try {
      out = await forwardRequest({ method: route.method, path: routePath, body, ...(query ? { query } : {}) }, envOf());
    } catch (e) {
      if (e instanceof ForwardError) {
        return rpcError(id, ERR_INTERNAL, e.message, { code: e.code, httpStatus: e.httpStatus });
      }
      return rpcError(id, ERR_INTERNAL, '内部错误', { code: 'INTERNAL' });
    }

    const { httpStatus, json } = out;
    if (httpStatus >= 200 && httpStatus < 300) {
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(json) }] },
      };
    }

    const err = extractError(json);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ code: err.code, message: err.message }) }],
        isError: true,
        _meta: { data: { code: err.code, message: err.message, retryable: err.retryable, httpStatus } },
      },
    };
  }

  async function handle(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return rpcError(null, ERR_INVALID_REQUEST, '非法 JSON-RPC 请求：顶层须为对象');
    }
    const { id, method, params } = message;
    const hasId = Object.hasOwn(message, 'id');
    const replyId = hasId && id !== undefined ? id : null;
    // JSON-RPC 通知（无 id 字段）一律不回包
    if (!hasId) return undefined;
    if (typeof method !== 'string' || method === '') {
      return rpcError(replyId, ERR_INVALID_REQUEST, '非法 JSON-RPC 请求：method 须为非空字符串');
    }

    if (method === 'initialize') {
      const env = envOf();
      if (!env.base) {
        initialized = false;
        return rpcError(id, ERR_INTERNAL, 'UNAUTHENTICATED：缺 SOFAGENT_API_BASE', { code: 'UNAUTHENTICATED' });
      }
      if (!env.token) {
        initialized = false;
        return rpcError(id, ERR_INTERNAL, 'TOKEN_INVALID：未提供调用方 Bearer token', { code: 'TOKEN_INVALID' });
      }
      // O5 回环白名单闸：基址非本机回环 → -32603，initialized=false，不进工具面（fail-closed）
      if (!isLoopbackBase(env.base)) {
        initialized = false;
        return rpcError(id, ERR_INTERNAL, 'API_BASE_NOT_LOOPBACK：SOFAGENT_API_BASE 只许本机回环（fail-closed）', { code: 'API_BASE_NOT_LOOPBACK' });
      }
      initialized = true;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: SERVER_INFO,
          capabilities: { tools: { listChanged: false } },
        },
      };
    }

    if (!initialized) return rpcError(id, ERR_NOT_INITIALIZED, 'Server not initialized');

    switch (method) {
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: listTools() };
      case 'tools/call':
        return await callTool(id, params);
      default:
        return rpcError(id, ERR_METHOD_NOT_FOUND, `未知方法：${String(method)}`);
    }
  }

  return { handle };
}

// ── stdio 主链路：行分隔 JSON-RPC；被 import 时只拿 createShell，不起服务 ────────
function main() {
  const { handle } = createShell();
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

  let buffer = '';
  let queue = Promise.resolve();
  const processLine = async (raw) => {
    const line = raw.trim();
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send(rpcError(null, ERR_PARSE, 'Parse error：请求体不是合法 JSON'));
      return;
    }
    const reply = await handle(message);
    if (reply) send(reply);
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    queue = queue.then(async () => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        await processLine(line);
      }
    });
  });
  process.stdin.on('end', () => {
    queue = queue.then(async () => {
      if (buffer.trim()) await processLine(buffer);
      buffer = '';
    });
    queue.then(finish, finish);
  });
  function finish() {
    process.stdout.end(() => process.exit(0));
  }
}

// 与仓内其它可自跑件同口径：realpath 比对，避免 /tmp 符号链接让裸比失效。
function invokedAsSelf() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const invoked = path.resolve(process.argv[1]);
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(self);
  } catch {
    return invoked === self;
  }
}

if (invokedAsSelf()) main();
