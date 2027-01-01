// apps/bridge/src/collab-actor.mjs · Actor 名册、能力路由与身份解析（RP25-C1）
// 口径（执行书 §3.2 / §3.3）：
//   · actor_agent 名册登记、状态变更、能力/角色/名称过滤检索、目标 Agent 路由解析；
//   · 全文唯一身份解析导出名 principalFromClaims(db, claims)：agent: 前缀按 t3 映射实时核查，
//     人类 t3 按 org_id 放行；不符一律 PERMISSION_DENIED，不抛未捕获异常。
//   · 写函数失败统一回 { ok:false, code, message? }；ctx 只由服务端或测试显式构造。
//   · RP-28 P3 防撞：agent_id 主键冲突 / 同域同名（domain_id, name）撞名同回 OBJECT_EXISTS（文案分支区分）；该码在
//     apps/console/src/server.mjs ERR 表映射 HTTP 409、retryable:false。

const AGENT_STATUSES = new Set(['active', 'suspended', 'retired']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function stringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');
}

/**
 * 登记一个 Actor（Agent 名册行）。
 * input: { agent_id, owner_org_id, domain_id, name, roles?, capabilities?, primary_bot_id? }
 */
export function registerAgent(db, input = {}, ctx = {}) {
  const { agent_id: agentId, owner_org_id: ownerOrgId, domain_id: domainId, name } = input;
  const roles = Array.isArray(input.roles) ? input.roles : [];
  const capabilities = Array.isArray(input.capabilities) ? input.capabilities : [];
  if (!nonEmptyString(agentId) || !nonEmptyString(ownerOrgId) || !nonEmptyString(domainId) || !nonEmptyString(name)) {
    return fail('INVALID_ARG', 'agent_id / owner_org_id / domain_id / name 均须为非空字符串');
  }
  if (!stringArray(roles) || !stringArray(capabilities)) {
    return fail('INVALID_ARG', 'roles / capabilities 须为字符串数组');
  }
  const dup = db.prepare('SELECT 1 AS x FROM actor_agent WHERE agent_id = ?').get(agentId);
  if (dup) return fail('OBJECT_EXISTS', `Agent 已存在：${agentId}`);
  const dupName = db
    .prepare('SELECT 1 AS x FROM actor_agent WHERE domain_id = ? AND name = ?')
    .get(domainId, name);
  if (dupName) return fail('OBJECT_EXISTS', `同域同名 Agent 已存在：${name}`);
  const primaryBotId = nonEmptyString(input.primary_bot_id) ? input.primary_bot_id : null;
  try {
    db.prepare(
      `INSERT INTO actor_agent
         (agent_id, owner_org_id, domain_id, name, roles_json, capabilities_json, primary_bot_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`
    ).run(
      agentId,
      ownerOrgId,
      domainId,
      name,
      JSON.stringify([...new Set(roles)]),
      JSON.stringify([...new Set(capabilities)]),
      primaryBotId,
      new Date().toISOString()
    );
  } catch (e) {
    // 唯一索引兜底：并发冲突同回 OBJECT_EXISTS，不抛；按 SQLite 违例消息区分 agent_id 主键冲突与 (domain_id, name) 撞名文案
    if (e?.errcode === 2067 || /UNIQUE/i.test(e?.message ?? '')) {
      const msg = String(e?.message ?? '');
      if (/actor_agent\.agent_id/i.test(msg)) {
        return fail('OBJECT_EXISTS', `Agent 已存在：${agentId}`);
      }
      return fail('OBJECT_EXISTS', `同域同名 Agent 已存在：${name}`);
    }
    throw e;
  }
  return { ok: true, agent_id: agentId };
}

/** 变更 Actor 状态（active / suspended / retired）。 */
export function setAgentStatus(db, { agent_id: agentId, status } = {}, ctx = {}) {
  if (!nonEmptyString(agentId)) return fail('INVALID_ARG', 'agent_id 须为非空字符串');
  if (!AGENT_STATUSES.has(status)) return fail('INVALID_ARG', `status 须为 ${[...AGENT_STATUSES].join('/')}`);
  const row = db.prepare('SELECT agent_id FROM actor_agent WHERE agent_id = ?').get(agentId);
  if (!row) return fail('NOT_FOUND', 'agent 不在名册');
  db.prepare('UPDATE actor_agent SET status = ? WHERE agent_id = ?').run(status, agentId);
  return { ok: true, agent_id: agentId, status };
}

/**
 * 检索在册 active Actor：query 按名称/agent_id 子串，capability / role 按数组包含过滤。
 * 返回 { ok:true, items:[{ agent_id, name, domain_id, owner_org_id, roles, capabilities }] }。
 */
export function searchAgents(db, { query, capability, role, limit } = {}, ctx = {}) {
  const rows = db.prepare("SELECT * FROM actor_agent WHERE status = 'active'").all();
  const q = nonEmptyString(query) ? query.trim().toLowerCase() : null;
  let items = rows.filter((r) => {
    if (nonEmptyString(capability)) {
      const caps = JSON.parse(r.capabilities_json || '[]');
      if (!caps.includes(capability)) return false;
    }
    if (nonEmptyString(role)) {
      const roles = JSON.parse(r.roles_json || '[]');
      if (!roles.includes(role)) return false;
    }
    if (q) {
      const hay = `${r.agent_id} ${r.name}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  let lim = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
  lim = Math.min(lim, MAX_LIMIT);
  items = items.slice(0, lim).map((r) => ({
    agent_id: r.agent_id,
    name: r.name,
    domain_id: r.domain_id,
    owner_org_id: r.owner_org_id,
    roles: JSON.parse(r.roles_json || '[]'),
    capabilities: JSON.parse(r.capabilities_json || '[]'),
  }));
  return { ok: true, items };
}

/**
 * 目标 Agent 路由解析：核 active 且 domain_id 匹配。
 * 命中返 { ok:true, agent_id, owner_org_id, domain_id }；否则 { ok:false, code:'DOWNSTREAM_NOT_FOUND' }。
 */
export function resolveTargetAgent(db, { to_agent: toAgent, domain_id: domainId } = {}) {
  if (!nonEmptyString(toAgent) || !nonEmptyString(domainId)) {
    return fail('INVALID_ARG', 'to_agent / domain_id 须为非空字符串');
  }
  const row = db
    .prepare("SELECT agent_id, owner_org_id, domain_id FROM actor_agent WHERE agent_id = ? AND domain_id = ? AND status = 'active'")
    .get(toAgent, domainId);
  if (!row) return fail('DOWNSTREAM_NOT_FOUND', '目标 Agent 不在册或域不匹配');
  return { ok: true, agent_id: row.agent_id, owner_org_id: row.owner_org_id, domain_id: row.domain_id };
}

/**
 * 唯一身份解析：claims.im_userid 以 `agent:` 开头时实时查 actor_agent，
 * 要求 status='active' 且 owner_org_id === claims.org_id；人类 t3 要求 org_id 非空字符串。
 * 返 { ok:true, agent_id, owner_org_id } 或 { ok:false, code:'PERMISSION_DENIED' }。
 */
export function principalFromClaims(db, claims = {}) {
  const userId = claims.im_userid;
  const orgId = claims.org_id;
  if (nonEmptyString(userId) && userId.startsWith('agent:')) {
    const agentId = userId.slice('agent:'.length);
    const row = db.prepare('SELECT agent_id, owner_org_id, status FROM actor_agent WHERE agent_id = ?').get(agentId);
    if (!row || row.status !== 'active' || row.owner_org_id !== orgId) {
      return fail('PERMISSION_DENIED', 'Agent 身份未通过在册与归属核查');
    }
    return { ok: true, agent_id: row.agent_id, owner_org_id: row.owner_org_id };
  }
  if (nonEmptyString(orgId)) {
    return { ok: true, agent_id: null, owner_org_id: orgId };
  }
  return fail('PERMISSION_DENIED', '调用方身份缺失（org_id 为空）');
}

/**
 * 幂等预登记 identity 映射：im_source='manual'、im_userid='agent:<agent_id>' 指向归属人 org_id。
 * domain_id 缺省时从 actor_agent 名册行解析；返 { ok:boolean }。
 */
export function ensureAgentIdentityMapping(db, { agent_id: agentId, org_id: orgId, domain_id: domainId } = {}) {
  if (!nonEmptyString(agentId) || !nonEmptyString(orgId)) {
    return { ok: false };
  }
  let domain = nonEmptyString(domainId) ? domainId : null;
  if (!domain) {
    const row = db.prepare('SELECT domain_id FROM actor_agent WHERE agent_id = ?').get(agentId);
    if (row) domain = row.domain_id;
  }
  if (!domain) return { ok: false };
  db.prepare(
    `INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
     VALUES ('manual', ?, ?, ?, ?, NULL)`
  ).run(`agent:${agentId}`, domain, orgId, new Date().toISOString());
  return { ok: true };
}
