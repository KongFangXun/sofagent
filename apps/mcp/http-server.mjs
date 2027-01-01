// apps/mcp/http-server.mjs · Streamable HTTP MCP 网关（零 npm 依赖，仅绑 127.0.0.1）
// 认证：每条 POST /mcp 必须携带调用方自己的 t3 Bearer token（拒 t1/t2/匿名），按请求独立建 createShell 实例并注入 env.token，
// 不写任何模块级全局 token 变量，并发请求之间 Bearer 严格隔离。
// 启动硬校验：host 只许 127.0.0.1；apiBase 必须过 isLoopbackBase 回环白名单，否则拒绝启动（fail-closed）。
// 响应协商：Accept 含 text/event-stream 且不含 application/json → SSE（event: message），其余回 application/json。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createShell } from './server.mjs';
import { isLoopbackBase } from './forward.mjs';

const MAX_BODY_BYTES = 1024 * 1024;
const SSE_ACCEPT_ONLY = (accept) => accept.includes('text/event-stream') && !accept.includes('application/json');

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = obj === null ? '' : JSON.stringify(obj);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  };
  if (body !== '') headers['content-length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body);
}

/** 读取请求体并限制字节数：超限后停止累积、丢弃剩余 chunk，保证 413 响应能送达而不撑爆内存。 */
function readBodyLimited(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) {
        chunks.length = 0;
        finish({ tooLarge: true });
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish({ tooLarge: false, buf: Buffer.concat(chunks) }));
    req.on('error', () => finish({ tooLarge: false, buf: null }));
    req.on('aborted', () => finish({ tooLarge: false, buf: null }));
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 创建 MCP HTTP 网关实例。
 * options: { host?: '127.0.0.1', port?: number, apiBase?: string }
 * 返回 { server, listen, close, address }：listen() resolve 实际绑定端口（数字）。
 */
export function createMcpHttpServer(options = {}) {
  if (!isPlainObject(options)) throw new Error('options 须为对象');
  const host = options.host === undefined ? '127.0.0.1' : options.host;
  if (host !== '127.0.0.1') throw new Error('MCP HTTP 网关只允许绑定 127.0.0.1');

  const rawBase = options.apiBase || process.env.SOFAGENT_API_BASE || 'http://127.0.0.1:8787';
  const apiBase = String(rawBase).replace(/\/+$/, '');
  if (!isLoopbackBase(apiBase)) {
    throw new Error('MCP HTTP 网关 SOFAGENT_API_BASE 必须为本机回环地址（isLoopbackBase 校验失败，拒绝启动）');
  }

  const port = options.port === undefined
    ? Number(process.env.MCP_HTTP_PORT || 13094)
    : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('MCP HTTP 网关 port 须为 0..65535 整数');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const route = String(req.url || '/').split('?')[0];

      if (req.method === 'GET' && route === '/healthz') {
        req.resume();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route === '/mcp' && req.method === 'GET') {
        req.resume();
        sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '无状态网关不支持 GET SSE 流，请用 POST /mcp' } }, { allow: 'POST' });
        return;
      }

      if (route === '/mcp' && req.method === 'DELETE') {
        req.resume();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (route !== '/mcp' || req.method !== 'POST') {
        req.resume();
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '无此路径' } });
        return;
      }

      // 1) 鉴权先于读 body：只认 t3 scoped token，匿名 / t1 / t2 一律拒
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      if (!m) {
        sendJson(res, 401, { ok: false, error: { code: 'UNAUTHENTICATED', message: '缺 Bearer token' } });
        req.resume();
        return;
      }
      const callerToken = m[1];
      if (!callerToken.startsWith('t3.')) {
        sendJson(res, 403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'MCP HTTP 网关仅接受 t3 scoped token' } });
        req.resume();
        return;
      }

      // 2) 有界读体（1MB）
      const readRes = await readBodyLimited(req, MAX_BODY_BYTES);
      if (readRes.tooLarge) {
        sendJson(res, 413, { ok: false, error: { code: 'BODY_TOO_LARGE', message: '请求体超过 1MB 上限' } });
        req.resume();
        return;
      }
      if (!readRes.buf) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }

      // 3) JSON 解析与 JSON-RPC 顶层形态闸（不支持批量数组，避免跨 token 歧义）
      let msg;
      try {
        msg = JSON.parse(readRes.buf.toString('utf8'));
      } catch {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      if (!isPlainObject(msg)) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        return;
      }

      // 4) 每条请求独立 shell，按实例注入调用方 Bearer（preInitialized 支持无状态直接 tools/call）
      let out;
      try {
        const shell = createShell({
          env: { base: apiBase, token: callerToken, timeoutMs: 15000 },
          preInitialized: true,
        });
        out = await shell.handle(msg);
      } catch {
        out = { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32603, message: '内部错误' } };
      }

      if (out === undefined) {
        res.writeHead(202, { 'cache-control': 'no-store', 'content-length': 0 });
        res.end();
        return;
      }

      const accept = String(req.headers.accept || '').toLowerCase();
      if (SSE_ACCEPT_ONLY(accept)) {
        const sseBody = `event: message\ndata: ${JSON.stringify(out)}\n\n`;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(sseBody),
        });
        res.end(sseBody);
      } else {
        sendJson(res, 200, out);
      }
    } catch {
      try {
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: '内部错误' } });
      } catch { /* socket 已断开 */ }
    }
  });

  server.requestTimeout = 20_000;
  server.headersTimeout = 15_000;

  const listen = () => new Promise((resolve, reject) => {
    const onErr = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onErr); resolve(server.address().port); };
    server.once('error', onErr);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const close = () => new Promise((resolve) => {
    if (!server.listening) { resolve(); return; }
    const done = () => resolve();
    server.close(done);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });

  return { server, listen, close, address: () => server.address() };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const invoked = path.resolve(process.argv[1]);
  if (invoked === self) return true;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(self);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let cliPort;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') cliPort = Number(argv[++i]);
    else if (argv[i].startsWith('--port=')) cliPort = Number(argv[i].slice('--port='.length));
    else {
      process.stderr.write(`未知参数：${argv[i]}\n`);
      process.exit(2);
    }
  }
  let gw;
  try {
    gw = createMcpHttpServer({
      host: '127.0.0.1',
      ...(cliPort !== undefined ? { port: cliPort } : {}),
      apiBase: process.env.SOFAGENT_API_BASE || 'http://127.0.0.1:8787',
    });
  } catch (e) {
    process.stderr.write(`MCP HTTP 网关启动校验失败：${e.message}\n`);
    process.exit(2);
  }
  gw.listen().then((boundPort) => {
    process.stdout.write(JSON.stringify({ ok: true, host: '127.0.0.1', port: boundPort }) + '\n');
    const stop = () => gw.close().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch((e) => {
    process.stderr.write(`MCP HTTP 网关监听失败：${e.message}\n`);
    process.exit(2);
  });
}
