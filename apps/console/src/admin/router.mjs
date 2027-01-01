// router.mjs · /admin/v1 路由分发与 RBAC 门禁 / Route dispatch and RBAC enforcement
// 本批真后端只开放 17 条只读 GET；planned 写接口仅留在契约与 mock 中，真后端返回 403（角色不允许）或 405（未开放）。
// Real backend never executes SQLite writes. Planned operations only live in OpenAPI and the mock server.

import crypto from 'node:crypto';
import { authenticateRequest, canPerformRole } from './auth.mjs';
import { HttpError, assertSingleQueryValues, drainBody, parsePagination, sendError, sendOk } from './http.mjs';
import { listConsoleResource, getTicketDetail, listTickets } from './queries.mjs';
import { getThresholds, listCriteria, listJudgments } from './gates.mjs';
import { getAuditStatus, listAuditEvents } from './audit.mjs';
import { getHealth, getLatestAcceptance } from './health.mjs';
import { getObservabilitySummary, listObservabilityTraces } from './observability.mjs';

const ALL_ROLES = ['platform_admin', 'auditor', 'l1_approver'];
const ADMIN_L1 = ['platform_admin', 'l1_approver'];

// path 模板使用 OpenAPI 风格 {param} / Route templates use OpenAPI {param} notation
export const PLANNED_ROUTES = Object.freeze([
  { method: 'POST', path: '/admin/v1/acceptance/runs', roles: ADMIN_L1 },
  { method: 'POST', path: '/admin/v1/gates/changes', roles: ADMIN_L1 },
  { method: 'POST', path: '/admin/v1/approvals/{id}/remind', roles: ADMIN_L1 },
  { method: 'POST', path: '/admin/v1/identity', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/identity/retire', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/role-grants', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/role-grants/revoke', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/scoped-tokens', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/scoped-tokens/revoke', roles: ['platform_admin'] },
  { method: 'PUT', path: '/admin/v1/config/ops', roles: ['platform_admin'] },
  { method: 'POST', path: '/admin/v1/system/upgrade', roles: ADMIN_L1 },
  { method: 'POST', path: '/admin/v1/system/rollback', roles: ADMIN_L1 },
  { method: 'POST', path: '/admin/v1/system/backup', roles: ['platform_admin'] },
  { method: 'GET', path: '/admin/v1/jobs/{id}', roles: ALL_ROLES },
]);

const LIST_ROUTES = {
  '/admin/v1/tickets': listTickets,
  '/admin/v1/objects': (c, s, pg) => listConsoleResource(c, 'objects', s, pg),
  '/admin/v1/approvals': (c, s, pg) => listConsoleResource(c, 'approvals', s, pg),
  '/admin/v1/handoffs': (c, s, pg) => listConsoleResource(c, 'handoffs', s, pg),
  '/admin/v1/gates/judgments': listJudgments,
  '/admin/v1/gates/criteria': (c, s, pg) => listCriteria(c, pg),
  '/admin/v1/identity': (c, s, pg) => listConsoleResource(c, 'identity', s, pg),
  '/admin/v1/role-grants': (c, s, pg) => listConsoleResource(c, 'role-grants', s, pg),
  '/admin/v1/bots': (c, s, pg) => listConsoleResource(c, 'bots', s, pg),
};

function compileTemplate(template) {
  const pattern = template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{[a-zA-Z_]+\\\}/g, '[^/]+');
  return new RegExp('^' + pattern + '$');
}


export async function handleAdminRequest(req, res, config) {
  const meta = { requestId: crypto.randomUUID() };
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  try {
    const actor = authenticateRequest(req, config);
    if (!actor) {
      drainBody(req);
      res.setHeader('www-authenticate', 'Bearer realm="admin-bff"');
      throw new HttpError(401, 'UNAUTHENTICATED', 'A valid admin Bearer credential is required');
    }
    if (pathname !== '/admin/v1' && !pathname.startsWith('/admin/v1/')) {
      drainBody(req);
      throw new HttpError(404, 'NOT_FOUND', 'Route not found');
    }

    const method = String(req.method || 'GET').toUpperCase();
    // 写方法统一先排干请求体但绝不解析入库 / Drain without parsing or writing
    if (method !== 'GET') drainBody(req);

    const plannedExact = PLANNED_ROUTES.find((r) => compileTemplate(r.path).test(pathname));
    if (method !== 'GET') {
      // auditor 任意非 GET 一律先 403 / auditor is strictly read-only for all non-GET requests
      if (actor.role === 'auditor') throw new HttpError(403, 'FORBIDDEN', 'auditor role is read-only');
      if (plannedExact && !canPerformRole(actor.role, plannedExact.roles)) {
        throw new HttpError(403, 'FORBIDDEN', 'Role is not permitted to perform this operation');
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Write methods are not enabled on the real Admin BFF in this batch');
    }
    assertSingleQueryValues(url.searchParams);

    // GET 分支
    if (pathname === '/admin/v1/health') {
      return sendOk(res, await getHealth(config, actor), meta);
    }
    if (pathname === '/admin/v1/acceptance/latest') {
      return sendOk(res, getLatestAcceptance(config), meta);
    }
    if (pathname === '/admin/v1/gates/thresholds') {
      return sendOk(res, getThresholds(config), meta);
    }
    if (pathname === '/admin/v1/audit/status') {
      return sendOk(res, getAuditStatus(config), meta);
    }
    if (pathname === '/admin/v1/audit/events') {
      return sendOk(res, listAuditEvents(config, url.searchParams), meta);
    }
    if (pathname === '/admin/v1/observability/summary') {
      return sendOk(res, await getObservabilitySummary(config), meta);
    }
    if (pathname === '/admin/v1/observability/traces') {
      return sendOk(res, await listObservabilityTraces(config, url.searchParams), meta);
    }
    const detailMatch = /^\/admin\/v1\/tickets\/([^/]+)$/.exec(pathname);
    if (detailMatch) {
      let id;
      try { id = decodeURIComponent(detailMatch[1]); } catch {
        throw new HttpError(400, 'INVALID_ARGUMENT', 'invalid percent-encoding in path parameter');
      }
      const r = getTicketDetail(config, id);
      if (r.unavailable) return sendOk(res, { available: false, reason: r.reason, id }, meta);
      if (r.notFound) throw new HttpError(404, 'NOT_FOUND', 'Ticket not found');
      return sendOk(res, r.data, meta);
    }
    if (Object.hasOwn(LIST_ROUTES, pathname)) {
      const pg = parsePagination(url.searchParams);
      const r = LIST_ROUTES[pathname](config, url.searchParams, pg);
      return sendOk(res, r.data, meta, r.metaPage);
    }

    // planned GET（如 GET /admin/v1/jobs/{id}）在真后端同样未开放 / Planned GETs return 405 when role allowed
    if (plannedExact) {
      if (!canPerformRole(actor.role, plannedExact.roles)) {
        throw new HttpError(403, 'FORBIDDEN', 'Role is not permitted to perform this operation');
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Operation is planned in contract and not enabled on this backend');
    }
    throw new HttpError(404, 'NOT_FOUND', 'Route not found');
  } catch (err) {
    sendError(res, err, meta.requestId);
  }
}
