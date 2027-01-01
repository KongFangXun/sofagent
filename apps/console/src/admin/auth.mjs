// auth.mjs · 管理员独立鉴权与 RBAC / Separate admin authentication and role checks
// audience 与员工 /v1 完全隔离：只认 Admin BFF 自己的管理员凭证映射，绝不复用员工 token。
// Audience is disjoint from staff /v1 tokens. Token values never appear in responses or logs.

import crypto from 'node:crypto';
import { ADMIN_ROLES } from './config.mjs';

export { ADMIN_ROLES };

export const CAPABILITIES = Object.freeze({
  platform_admin: { read: true, write: true, approve_l1: false },
  auditor: { read: true, write: false, approve_l1: false },
  l1_approver: { read: true, write: true, approve_l1: true },
});

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest();

/** 常量时间比较两个候选值 / Constant-time string comparison via fixed-size digests */
export function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

/**
 * 从 Authorization 头解析并校验管理员身份 / Verify Bearer credential against server-side token map
 * 遍历全部映射不提前退出，减少匹配时序差异；token 明文只驻留内存局部变量。
 */
export function authenticateRequest(req, config) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return null;
  const presented = m[1];
  const digest = sha256(presented);
  let found = null;
  for (const [known, entry] of Object.entries(config.tokens || {})) {
    const match = crypto.timingSafeEqual(digest, sha256(known));
    if (match && !found) found = { actorId: entry.actorId, role: entry.role };
  }
  if (!found || !ADMIN_ROLES.includes(found.role)) return null;
  return { ...found, capabilities: { ...CAPABILITIES[found.role] } };
}

export function canPerformRole(role, rolesAllowed) {
  return Array.isArray(rolesAllowed) && rolesAllowed.includes(role);
}
