#!/usr/bin/env node
// mock-server.mjs · Admin BFF OpenAPI 契约 Mock 服务（供 GrapHub UI 并行开发）/ Contract mock server for UI team
// 用法 / Usage: node mock-server.mjs （默认 127.0.0.1:8799，可用环境变量 PORT 覆盖端口）
// 零外部依赖，仅使用 Node 内置模块。公开本地占位令牌见 README（不是真实密钥）。
// Zero npm dependencies. Demo bearer values are public local placeholders only.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPENAPI = JSON.parse(fs.readFileSync(path.join(HERE, 'openapi.json'), 'utf8'));
const SEED = JSON.parse(fs.readFileSync(path.join(HERE, 'mock-data.json'), 'utf8'));

const ROLES = ['platform_admin', 'auditor', 'l1_approver'];
const DEMO_TOKENS = Object.freeze({
  'mock-admin-1': 'platform_admin',
  'mock-audit-1': 'auditor',
  'mock-l1-1': 'l1_approver',
});

function compileTemplate(template) {
  const names = [];
  const parts = template.split('/').map((seg) => {
    const m = /^\{([a-zA-Z_]+)\}$/.exec(seg);
    if (m) { names.push(m[1]); return '([^/]+)'; }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return { re: new RegExp('^' + parts.join('/') + '$'), names };
}

const ROUTES = [];
for (const [p, item] of Object.entries(OPENAPI.paths)) {
  const { re, names } = compileTemplate(p);
  ROUTES.push({ path: p, re, names, methods: item });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function meta(requestId, extra = {}) {
  return { request_id: requestId, server_time: new Date().toISOString(), ...extra };
}

function fail(res, status, code, message, requestId) {
  sendJson(res, status, { ok: false, error: { code, message, retryable: false, request_id: requestId } });
}

function parsePaging(searchParams) {
  const rawLimit = searchParams.get('limit');
  if (rawLimit !== null && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200)) return null;
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  let offset = 0;
  const rawCursor = searchParams.get('cursor');
  if (rawCursor !== null) {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(rawCursor)) return null;
    try {
      const o = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
      if (!o || Object.keys(o).join(',') !== 'offset' || !Number.isInteger(o.offset) || o.offset < 0) return null;
      offset = o.offset;
    } catch { return null; }
  }
  return { limit, offset };
}

function makeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function readRequestBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= maxBytes) chunks.push(c);
    });
    req.on('end', () => resolve(size > maxBytes ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

function resolveSchema(schema) {
  if (schema && schema.$ref) {
    return schema.$ref.slice(2).split('/').reduce((o, k) => o?.[k], OPENAPI) || {};
  }
  return schema || {};
}

async function handle(req, res) {
  const requestId = crypto.randomUUID();
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  const auth = String(req.headers.authorization || '');
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const token = m ? m[1] : '';
  let role = DEMO_TOKENS[token] || (token === process.env.MOCK_ADMIN_BEARER ? 'platform_admin' : null);
  if (!role) { req.resume(); fail(res, 401, 'UNAUTHENTICATED', 'Provide a mock Bearer token (see README).', requestId); return; }
  const hdrRole = req.headers['x-mock-role'];
  if (typeof hdrRole === 'string' && ROLES.includes(hdrRole)) role = hdrRole;

  const rawMethod = String(req.method || 'GET').toUpperCase();
  const method = rawMethod.toLowerCase();
  if (rawMethod !== 'GET' && role === 'auditor') {
    req.resume();
    fail(res, 403, 'FORBIDDEN', 'auditor role is read-only.', requestId);
    return;
  }
  for (const qk of ['limit', 'cursor', 'state', 'task_id', 'ticket_id']) {
    if (url.searchParams.getAll(qk).length > 1) { req.resume(); fail(res, 400, 'INVALID_ARGUMENT', `query parameter ${qk} must appear once.`, requestId); return; }
  }

  const matched = ROUTES.find((r) => r.re.test(pathname));
  if (!matched) { req.resume(); fail(res, 404, 'NOT_FOUND', 'Route not found in OpenAPI contract.', requestId); return; }
  const op = matched.methods[method];
  if (!op) { req.resume(); fail(res, 405, 'METHOD_NOT_ALLOWED', 'Method not in contract for this path.', requestId); return; }

  const rolesAllowed = op['x-roles'] || ROLES;
  if (!rolesAllowed.includes(role)) {
    req.resume();
    fail(res, 403, 'FORBIDDEN', `Role ${role} is not permitted for this operation.`, requestId);
    return;
  }
  const params = {};
  const mm = matched.re.exec(pathname);
  try {
    matched.names.forEach((n, i) => { params[n] = decodeURIComponent(mm[i + 1]); });
  } catch {
    req.resume();
    fail(res, 400, 'INVALID_ARGUMENT', 'invalid percent-encoding', requestId);
    return;
  }

  if (op['x-implementation-status'] === 'planned' && method !== 'get') {
    const rawBody = await readRequestBody(req);
    const idem = String(req.headers['idempotency-key'] || '');
    if (idem.length < 8 || idem.length > 128) {
      fail(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header (8..128 chars) is required for planned writes.', requestId);
      return;
    }
    let bodyObj = null;
    try { bodyObj = rawBody === null || !rawBody.trim() ? {} : JSON.parse(rawBody); } catch { bodyObj = null; }
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
      fail(res, 400, 'INVALID_ARGUMENT', 'Request body must be a JSON object.', requestId);
      return;
    }
    const bodySchema = resolveSchema(op.requestBody?.content?.['application/json']?.schema);
    const reqFields = Array.isArray(bodySchema.required) ? bodySchema.required : [];
    if (op.requestBody?.required && reqFields.includes('base_revision')
      && (!Object.hasOwn(bodyObj, 'base_revision') || bodyObj.base_revision === null || bodyObj.base_revision === '')) {
      fail(res, 400, 'INVALID_ARGUMENT', 'base_revision is required in the JSON request body.', requestId);
      return;
    }
    const redline = op['x-redline'] || null;
    const isProposal = pathname.endsWith('/gates/changes');
    const suffix = crypto.createHash('sha256').update(idem + pathname).digest('hex').slice(0, 12);
    sendJson(res, 202, {
      ok: true,
      data: {
        status: isProposal ? 'proposed' : 'queued',
        proposal_id: 'prop-mock-' + suffix,
        job_id: 'job-mock-' + suffix,
        requires_l1_signoff: Boolean(redline && redline.startsWith('R')),
        redline,
        effective: false,
        note: 'Mock receipt only. Real execution requires L1 human signoff where redline applies; Dashboard never directly changes effective thresholds.',
      },
      meta: meta(requestId),
    });
    return;
  }

  const seed = JSON.parse(JSON.stringify(SEED.responses[matched.path] || {}));
  if (matched.path === '/admin/v1/tickets/{id}') seed.id = params.id;
  if (matched.path === '/admin/v1/jobs/{id}') seed.job_id = params.id;
  if (matched.path === '/admin/v1/health' && seed.viewer) {
    seed.viewer.role = role;
    seed.viewer.can_approve_l1 = role === 'l1_approver';
  }
  if (matched.path === '/admin/v1/acceptance/latest' && Array.isArray(seed.items)) {
    const byId = new Map(seed.items.map((it) => [it.id, it]));
    seed.items = Array.from({ length: 17 }, (_, i) => {
      const id = 'A-' + String(i + 1).padStart(2, '0');
      return byId.get(id) || { id, status: 'not-measured', raw_status: 'not-measured', detail: 'not_reported_mock' };
    });
  }

  let extraMeta = {};
  const hasLimitParam = (op.parameters || []).some((p) => p.name === 'limit');
  if (hasLimitParam) {
    const pg = parsePaging(url.searchParams);
    if (!pg) { fail(res, 400, 'INVALID_ARGUMENT', 'limit must be integer 1..200 and cursor valid.', requestId); return; }
    const list = Array.isArray(seed.items) ? seed.items : [];
    const page = list.slice(pg.offset, pg.offset + pg.limit);
    seed.items = page;
    const hasMore = pg.offset + pg.limit < list.length;
    extraMeta = { limit: pg.limit, next_cursor: hasMore ? makeCursor(pg.offset + page.length) : null, has_more: hasMore };
  }
  sendJson(res, 200, { ok: true, data: seed, meta: meta(requestId, extraMeta) });
}

export function createMockServer() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.writableEnded) res.destroy(); });
  });
  return server;
}

export function startMockServer({ port = 8799, host = '127.0.0.1' } = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('MOCK_HOST_MUST_BE_LOOPBACK');
  const server = createMockServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve({
        server,
        address: () => server.address(),
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invoked === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8799);
  startMockServer({ port }).then((s) => {
    process.stdout.write(`admin-bff mock server listening on http://127.0.0.1:${s.address().port}\n`);
    process.on('SIGINT', () => { void s.close().then(() => process.exit(0)); });
    process.on('SIGTERM', () => { void s.close().then(() => process.exit(0)); });
  }).catch((err) => {
    process.stderr.write(`mock-server failed: ${String(err?.message || 'ERROR').slice(0, 120)}\n`);
    process.exit(1);
  });
}
