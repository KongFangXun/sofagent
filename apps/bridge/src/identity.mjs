// apps/bridge/src/identity.mjs · 身份与 token：IM 身份为准，token 只是传输层
// 口径（`AGENTS.md` §7「身份只从 token 取」段）：
//   · 账号以 IM 为准：identity 表把 (domain_id, im_source, im_userid) 映射到 org_node.org_id；
//     同 IM 账号跨域可各绑一行；未映射即拒办（IDENTITY_NOT_MAPPED），不自动建号。
//   · token = HMAC-SHA256，密钥只从环境变量 SOFAGENT_TOKEN_SECRET 读；缺则抛 TOKEN_SECRET_NOT_SET，
//     不提供内置默认密钥（内置密钥等于把验签做成装饰）。
//   · 人的 payload = { org_id, domain_id, im_source, im_userid, iat, exp }（版本 `t1`），TTL 写死 3600 秒。
//   · bot 的 payload = { bot_id, domain_id, iat, exp }（版本 `t2`）：bot 没有 identity 行，
//     它的在册依据是 `bot_binding`——签发时查一次，**验签时再查一次**（退役当轮即失效）。
//     带 bot 凭据的请求只能落进 `ctx.bot_id`（见 server.mjs），不得靠 `ctx.actor` 旁路。
//   · 受限 agent token（`t3`）：payload 多 `scope`（闭集内去重排序）与 `jti`，TTL 同为 3600 秒；
//     验签查 identity 在册 + `token_revocation` 撤销表（只读验签连接不建表）；refresh 换发新 jti 并即撤旧 jti。
//   · 验签用 timingSafeEqual；过期即 TOKEN_EXPIRED。
//   · 跨域不按域硬编码：调用方用 grantedDomains() 取这个人 role_grant 的域集合。
// 本文件可单独跑（签一张 token 用于手工验证）：
//   SOFAGENT_TOKEN_SECRET=... node apps/bridge/src/identity.mjs issue --db <库> --source manual --userid u1

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/** TTL 写死 3600 秒：与 IM 会话期同量级，不按调用方传入（`AGENTS.md` §7「身份只从 token 取」段） */
export const TOKEN_TTL_SECONDS = 3600;
export const SCOPED_TOKEN_VERSION = 't3';
export const SCOPED_TOKEN_TTL_SECONDS = 3600;
/** 纯上下文读写 scope 的 t3 票期限上限：30 天（混入其它 scope 即回落 3600 秒） */
export const CONTEXT_TOKEN_MAX_TTL_SECONDS = 2592000;
/** 受限 agent token 的 scope 闭集：绝不包含审批签署 / 退回权限 */
export const ALLOWED_AGENT_SCOPES = Object.freeze([
  'object:read',
  'object:create',
  'handoff:write',
  'precheck:read',
  'todo:read',
  'context:read',
  'context:write',
  'agent:read',
  'collab:read',
  'collab:write',
  'task:write', // RP27-P2：s1a 任务写口（POST /v1/task、/v1/task/:id/transition、/v1/task/:id/result，只收 t3）
  'seal:write', // RP27-P3：seal 事件写口（POST /v1/seal/event，服务端代写封链，只收 t3）
  'task:read', // RP27-P6 G-1：只读任务/工单视图（GET /v1/task/:id、GET /v1/hold/:id，只收 t3；与写向 scope 分离）
  'board:read', // RP28-P2：协同板只读口（GET /v1/board/announce|notes|tasks，只收 t3；STATION_COLLAB_ENABLED=1 控）
  'board:write', // RP28-P2：协同板写口（POST /v1/board/announce|notes|tasks、:id/claim、:id/done，只收 t3；STATION_COLLAB_ENABLED=1 控）
]);
const CONTEXT_SCOPE_SET = new Set(['context:read', 'context:write']);

/** 是否纯上下文 scope：非空数组且每项均为 context:read / context:write */
function isPureContextScope(scopes) {
  return Array.isArray(scopes) && scopes.length > 0 && scopes.every((s) => CONTEXT_SCOPE_SET.has(s));
}

const TOKEN_VERSION = 't1';
const BOT_TOKEN_VERSION = 't2';
const SECRET_ENV = 'SOFAGENT_TOKEN_SECRET';

export class TokenError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TokenError';
    this.code = code;
  }
}

function secret() {
  const s = process.env[SECRET_ENV];
  if (!s || s === '') {
    throw new TokenError('TOKEN_SECRET_NOT_SET', `环境变量 ${SECRET_ENV} 未设置（不提供内置默认密钥）`);
  }
  return s;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** 签名：HMAC-SHA256(secret, `${v}.${payload}`)，与服务端同一口径 */
function sign(versionAndPayload, key) {
  return crypto.createHmac('sha256', key).update(versionAndPayload, 'utf8').digest();
}

function fail(code, message) {
  return { ok: false, error: { code, message, retryable: false } };
}

/**
 * 查映射：identity 与 org_node 都未退役才算在册；任一处退役或缺行都按未映射处理（fail-closed）。
 * 按域：domainId 为非空字符串 → 按 (domain_id, im_source, im_userid) 精确取本域行；缺省/空 → 取该账号全部行：
 * 恰 1 行才用它；0 行或多于 1 行（跨域歧义，fail-closed 按未映射）一律 null。
 */
function mapped(db, imSource, imUserid, domainId) {
  const hasDomain = typeof domainId === 'string' && domainId.trim() !== '';
  const rows = db
    .prepare(
      hasDomain
        ? `SELECT i.org_id, i.domain_id,
                i.retired_at AS identity_retired_at,
                o.retired_at AS org_retired_at
           FROM identity i
           JOIN org_node o ON o.org_id = i.org_id
          WHERE i.domain_id = ? AND i.im_source = ? AND i.im_userid = ?`
        : `SELECT i.org_id, i.domain_id,
                i.retired_at AS identity_retired_at,
                o.retired_at AS org_retired_at
           FROM identity i
           JOIN org_node o ON o.org_id = i.org_id
          WHERE i.im_source = ? AND i.im_userid = ?`
    )
    .all(...(hasDomain ? [domainId, imSource, imUserid] : [imSource, imUserid]));
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (!row || row.identity_retired_at || row.org_retired_at) return null;
  return { org_id: row.org_id, domain_id: row.domain_id };
}

/** bot 在册查询：签发与验签共用（`bot_binding` 是 bot 的唯一在册依据） */
function botRow(db, domainId, botId) {
  return (
    db.prepare('SELECT status, owner_org_id FROM bot_binding WHERE domain_id = ? AND bot_id = ?').get(domainId, botId) ?? null
  );
}

/** scope 归一：必须是非空数组且每项都在闭集内；返回去重排序数组，不合法返回 null */
function normalizeScope(scope) {
  if (!Array.isArray(scope) || scope.length === 0) return null;
  const allowed = new Set(ALLOWED_AGENT_SCOPES);
  for (const s of scope) {
    if (typeof s !== 'string' || !allowed.has(s)) return null;
  }
  return [...new Set(scope)].sort();
}

/** 撤销表只在写路径（签发 / 撤销 / refresh）建；只读验签连接绝不执行 DDL */
function ensureRevokeTable(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS token_revocation (jti TEXT PRIMARY KEY, revoked_at TEXT NOT NULL, reason TEXT)'
  );
}

/** 查撤销表：表不存在视为无撤销记录（兼容只读库与尚未写过 t3 的库） */
function isRevoked(db, jti) {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'token_revocation'")
    .get();
  if (!hasTable) return false;
  return Boolean(db.prepare('SELECT 1 AS x FROM token_revocation WHERE jti = ?').get(jti));
}

/**
 * 签发 bot 凭据（`t2`）：bot 没有 identity 行，在册依据是 `bot_binding`。
 * **只有 `status='active'` 才签**；退役 / 未在册一律拒（不自动建号、不自动复活）。
 * @returns {{ok:true, token:string, claims:object}|{ok:false, error:{code:string, message:string, retryable:false}}}
 */
export function issueBotToken(db, { bot_id: botId, domain_id: domainId } = {}) {
  if (!botId || !domainId) return fail('INVALID_ARG', '缺 bot_id / domain_id');
  let key;
  try {
    key = secret();
  } catch (e) {
    return fail(e.code, e.message);
  }
  const b = botRow(db, domainId, botId);
  if (!b) {
    // R9：内部 bot_id / domain_id 不进回执；细节进日志，IDENTITY_NOT_MAPPED code 保留
    console.error(`bot 无绑定: ${domainId}/${botId}`);
    return fail('IDENTITY_NOT_MAPPED', 'bot_binding 无此 bot（不自动建号）');
  }
  if (b.status !== 'active') {
    // R9：内部 bot_id / 状态号不进回执；细节进日志，PERMISSION_DENIED code 保留
    console.error(`bot 凭据退役: ${botId} status=${b.status}`);
    return fail('PERMISSION_DENIED', 'bot 凭据已退役，不得签发凭据');
  }

  const iat = Math.floor(Date.now() / 1000);
  const claims = { bot_id: botId, domain_id: domainId, iat, exp: iat + TOKEN_TTL_SECONDS };
  const body = `${BOT_TOKEN_VERSION}.${b64u(JSON.stringify(claims))}`;
  const token = `${body}.${b64u(sign(body, key))}`;
  return { ok: true, token, claims };
}

/**
 * 签发：org_id 只能来自 identity 表，不接受调用方指定（否则等于自封域内身份）。
 * 返回 { ok, token, claims } 或 { ok:false, error:{ code: 'IDENTITY_NOT_MAPPED' } }
 */
export function issueToken(db, { im_source: imSource, im_userid: imUserid, domain_id: domainId } = {}) {
  if (!imSource || !imUserid) return fail('INVALID_ARG', '缺 im_source / im_userid');
  let key;
  try {
    key = secret();
  } catch (e) {
    return fail(e.code, e.message);
  }
  const m = mapped(db, imSource, imUserid, domainId);
  if (!m) {
    // R8：内部身份串不进回执；细节进日志，IDENTITY_NOT_MAPPED code 保留
    console.error(`identity 无映射: ${imSource}:${imUserid}`);
    return fail('IDENTITY_NOT_MAPPED', 'identity 表无映射（不自动建号）');
  }

  const iat = Math.floor(Date.now() / 1000);
  const claims = { org_id: m.org_id, domain_id: m.domain_id, im_source: imSource, im_userid: imUserid, iat, exp: iat + TOKEN_TTL_SECONDS };
  const body = `${TOKEN_VERSION}.${b64u(JSON.stringify(claims))}`;
  const token = `${body}.${b64u(sign(body, key))}`;
  return { ok: true, token, claims };
}

/**
 * 签发受限 agent token（`t3`）：带 scope 闭集 + jti 撤销标识，org_id 只从 identity 表映射取。
 * scope 必须非空且全在 ALLOWED_AGENT_SCOPES 内，否则 INVALID_ARG 拒签。
 */
export function issueScopedToken(db, { im_source: imSource, im_userid: imUserid, scope, ttlSeconds, domain_id: domainId } = {}) {
  if (!imSource || !imUserid) return fail('INVALID_ARG', '缺 im_source / im_userid');
  const scopes = normalizeScope(scope);
  if (!scopes) return fail('INVALID_ARG', 'scope 须为非空数组且每项都在受限 agent scope 闭集内');
  const maxTtl = isPureContextScope(scopes) ? CONTEXT_TOKEN_MAX_TTL_SECONDS : SCOPED_TOKEN_TTL_SECONDS;
  const ttl = ttlSeconds === undefined ? SCOPED_TOKEN_TTL_SECONDS : ttlSeconds;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > maxTtl) {
    return fail('INVALID_ARG', `ttlSeconds 须为 60..${maxTtl} 的整数（纯上下文 scope 上限 ${CONTEXT_TOKEN_MAX_TTL_SECONDS} 秒，其余 3600 秒）`);
  }
  let key;
  try {
    key = secret();
  } catch (e) {
    return fail(e.code, e.message);
  }
  const m = mapped(db, imSource, imUserid, domainId);
  if (!m) {
    console.error(`identity 无映射（scoped）: ${imSource}:${imUserid}`);
    return fail('IDENTITY_NOT_MAPPED', 'identity 表无映射（不自动建号）');
  }

  ensureRevokeTable(db);
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    scope: scopes,
    jti: crypto.randomUUID(),
    org_id: m.org_id,
    domain_id: m.domain_id,
    im_source: imSource,
    im_userid: imUserid,
    iat,
    exp: iat + ttl,
  };
  const body = `${SCOPED_TOKEN_VERSION}.${b64u(JSON.stringify(claims))}`;
  const token = `${body}.${b64u(sign(body, key))}`;
  return { ok: true, token, claims };
}

/** 撤销指定 jti 的 scoped token（幂等；管理员 CLI / 服务端本人撤销共用） */
export function revokeScopedToken(db, jti, reason = '') {
  if (typeof jti !== 'string' || jti.trim() === '') return fail('INVALID_ARG', 'jti 须为非空字符串');
  ensureRevokeTable(db);
  db.prepare('INSERT OR IGNORE INTO token_revocation (jti, revoked_at, reason) VALUES (?, ?, ?)').run(
    jti,
    new Date().toISOString(),
    String(reason ?? '').slice(0, 200)
  );
  return { ok: true, jti };
}

/**
 * 续期 t3 token：只接受未过期且未撤销的合法 t3，签发新 jti / 新 exp，并立即撤销旧 jti。
 * 可选 scope 必须 ⊆ 旧 scope（收窄允许、扩权拒绝），缺省沿用旧 scope。
 */
export function refreshScopedToken(db, token, { scope, ttlSeconds } = {}) {
  if (typeof token !== 'string' || token.split('.')[0] !== SCOPED_TOKEN_VERSION) {
    return fail('PERMISSION_DENIED', '只有 scoped token 可续期');
  }
  const v = verifyToken(db, token);
  if (!v.ok) return v;

  let nextScope = v.claims.scope;
  if (scope !== undefined) {
    nextScope = normalizeScope(scope);
    if (!nextScope) return fail('INVALID_ARG', 'scope 须为非空数组且每项都在受限 agent scope 闭集内');
    for (const s of nextScope) {
      if (!v.claims.scope.includes(s)) return fail('PERMISSION_DENIED', 'refresh 不得扩大 scope');
    }
  }
  const maxTtl = isPureContextScope(nextScope) ? CONTEXT_TOKEN_MAX_TTL_SECONDS : SCOPED_TOKEN_TTL_SECONDS;
  const ttl = ttlSeconds !== undefined ? ttlSeconds : Math.min(v.claims.exp - v.claims.iat, maxTtl);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > maxTtl) {
    return fail('INVALID_ARG', `ttlSeconds 须为 60..${maxTtl} 的整数`);
  }

  const next = issueScopedToken(db, {
    im_source: v.claims.im_source,
    im_userid: v.claims.im_userid,
    scope: nextScope,
    ttlSeconds: ttl,
    domain_id: v.claims.domain_id,
  });
  if (!next.ok) return next;
  const rev = revokeScopedToken(db, v.claims.jti, 'refreshed');
  if (!rev.ok) return rev;
  return next;
}

/**
 * 验签：格式 · 签名 · 期限 · 在册，四关全过才算通过。
 * 顺序有意：先证「这张票是我们签的」，再说它过期没——否则伪造票也能拿到过期语义。
 * 期限关含三道：exp > iat（负/零有效期即拒）· exp-iat ≤ TTL（长票不认）· 未过期（TOKEN_EXPIRED）。
 * `t1`（人）在册看 `identity` + `org_node`；`t2`（bot）在册看 `bot_binding.status`，**每请求现查**。
 */
export function verifyToken(db, token) {
  if (typeof token !== 'string' || token === '') return fail('UNAUTHENTICATED', '缺 Bearer token');
  const parts = token.split('.');
  const isBot = parts[0] === BOT_TOKEN_VERSION;
  const isScoped = parts[0] === SCOPED_TOKEN_VERSION;
  if (parts.length !== 3 || (parts[0] !== TOKEN_VERSION && !isBot && !isScoped)) {
    return fail('TOKEN_INVALID', 'token 格式不符');
  }

  let key;
  try {
    key = secret();
  } catch (e) {
    return fail(e.code, e.message);
  }

  const body = `${parts[0]}.${parts[1]}`;
  const given = Buffer.from(parts[2], 'base64url');
  const want = sign(body, key);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return fail('TOKEN_INVALID', 'token 验签失败');
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return fail('TOKEN_INVALID', 'token payload 不是合法 JSON');
  }
  if (isBot) {
    if (!claims || typeof claims.bot_id !== 'string' || typeof claims.domain_id !== 'string') {
      return fail('TOKEN_INVALID', 'bot token payload 缺 bot_id / domain_id');
    }
  } else if (!claims || typeof claims.org_id !== 'string' || typeof claims.im_source !== 'string' || typeof claims.im_userid !== 'string') {
    return fail('TOKEN_INVALID', 'token payload 缺 org_id / im_source / im_userid');
  }
  if (!Number.isInteger(claims.exp) || !Number.isInteger(claims.iat)) {
    return fail('TOKEN_INVALID', 'token payload 缺 iat / exp');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  // 负有效期 / 零有效期先拒：exp <= iat 的票按「期限」语义本就该是死的，
  // 但下面的 TTL 关只看 exp-iat 的上界、不看下界——负数会直接绕过它。
  if (claims.exp <= claims.iat) {
    return fail('TOKEN_INVALID', `token 期限非正：exp ${claims.exp} <= iat ${claims.iat}`);
  }
  // TTL 上限：t1 / t2 与非纯上下文 t3 写死 3600；纯上下文 scope 的 t3 上限 30 天。
  // 用真密钥签的超上限长票一律不认，否则「上限」只是一句注释。
  const ttlCap = isScoped && isPureContextScope(normalizeScope(claims.scope))
    ? CONTEXT_TOKEN_MAX_TTL_SECONDS
    : TOKEN_TTL_SECONDS;
  if (claims.exp - claims.iat > ttlCap) {
    return fail('TOKEN_INVALID', `token 期限 ${claims.exp - claims.iat} 秒超过 TTL ${ttlCap} 秒`);
  }
  // iat 给 60 秒时钟漂移余量，再往前就是伪造或重放
  if (claims.iat > nowSec + 60) return fail('TOKEN_INVALID', 'token 的 iat 在未来（时钟漂移上限 60 秒）');
  if (claims.exp <= nowSec) return fail('TOKEN_EXPIRED', 'token 已过期（TTL 3600 秒）');

  if (isBot) {
    // 每请求现查（签发时查过不算数）：bot 退役 / 移出 `bot_binding` 当轮即失效
    const b = botRow(db, claims.domain_id, claims.bot_id);
    if (!b) {
      // R9：内部 bot_id / domain_id 不进回执；细节进日志，PERMISSION_DENIED code 保留
      console.error(`bot 未在册: ${claims.bot_id} / ${claims.domain_id}`);
      return fail('PERMISSION_DENIED', 'bot 未在册');
    }
    if (b.status !== 'active') {
      // R9：内部 bot_id / 状态号不进回执；细节进日志，PERMISSION_DENIED code 保留
      console.error(`bot 凭据失效: ${claims.bot_id} status=${b.status}`);
      return fail('PERMISSION_DENIED', 'bot 凭据失效');
    }
    return { ok: true, claims };
  }

  // 映射必须现今仍在：token 有效不等于这个人还在册
  const m = mapped(db, claims.im_source, claims.im_userid, typeof claims.domain_id === 'string' ? claims.domain_id : undefined);
  if (!m) {
    // R8：内部身份串不进回执；细节进日志，IDENTITY_NOT_MAPPED code 保留
    console.error(`identity 已无映射: ${claims.im_source}:${claims.im_userid}`);
    return fail('IDENTITY_NOT_MAPPED', 'identity 表已无映射');
  }
  if (m.org_id !== claims.org_id) return fail('TOKEN_INVALID', 'token 的 org_id 与 identity 表不符');
  if (typeof claims.domain_id === 'string' && m.domain_id !== claims.domain_id) {
    return fail('TOKEN_INVALID', 'token 的 domain_id 与 identity 表不符');
  }

  if (isScoped) {
    if (!normalizeScope(claims.scope) || typeof claims.jti !== 'string' || claims.jti.trim() === '') {
      return fail('TOKEN_INVALID', 'scoped token payload 的 scope / jti 不合法');
    }
    if (isRevoked(db, claims.jti)) return fail('PERMISSION_DENIED', 'scoped token 已撤销');
  }

  return { ok: true, claims };
}

/** 这个人在哪些域有授权：跨域判定只认这张集合，不认请求里写的域 */
export function grantedDomains(db, orgId) {
  if (!orgId) return new Set();
  return new Set(
    db
      .prepare('SELECT DISTINCT domain_id FROM role_grant WHERE org_id = ? AND revoked_at IS NULL')
      .all(orgId)
      .map((r) => r.domain_id)
  );
}

/** 这个人在某域的角色集合（viewer / signer / admin，业务角色不在值域内） */
export function rolesOf(db, orgId, domainId) {
  if (!orgId || !domainId) return new Set();
  return new Set(
    db
      .prepare('SELECT role FROM role_grant WHERE org_id = ? AND domain_id = ? AND revoked_at IS NULL')
      .all(orgId, domainId)
      .map((r) => r.role)
  );
}

// ── CLI：签一张 token 用于手工验证（不写全局命令，只在仓内 node 调用）──────────
function parseArgs(argv) {
  const out = {
    cmd: argv[0], db: null, source: null, userid: null, domain: null, scope: null, jti: null, ttlSeconds: undefined,
  };
  if (out.cmd !== 'issue' && out.cmd !== 'issue-scoped' && out.cmd !== 'revoke-scoped') {
    throw new Error(`未知子命令 ${out.cmd ?? '（空）'}（支持 issue / issue-scoped / revoke-scoped）`);
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--userid') out.userid = argv[++i];
    else if (a === '--domain') out.domain = argv[++i];
    else if (a === '--scope') out.scope = argv[++i];
    else if (a === '--jti') out.jti = argv[++i];
    else if (a === '--ttl-seconds') {
      const raw = argv[++i];
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new Error('--ttl-seconds 须为正整数秒数');
      out.ttlSeconds = Number(raw);
    } else throw new Error(`未知参数：${a}`);
  }
  if (!out.db) throw new Error('缺 --db');
  if (out.cmd === 'revoke-scoped') {
    if (!out.jti) throw new Error('缺 --jti');
  } else {
    if (!out.source || !out.userid) {
      throw new Error(
        '用法：node apps/bridge/src/identity.mjs issue --db <库> --source <feishu|wecom|dingtalk|manual> --userid <id> [--domain <domain_id>]\n' +
          '      node apps/bridge/src/identity.mjs issue --db <库> --source bot --userid <bot_id> --domain <domain_id>\n' +
          '      node apps/bridge/src/identity.mjs issue-scoped --db <库> --source manual --userid <id> --scope object:read,todo:read [--ttl-seconds <正整数>] [--domain <domain_id>]\n' +
          '      （纯 context:read/context:write scope 的 TTL 上限为 30 天 2592000 秒，缺省仍为 3600 秒；混入其它 scope 上限 3600 秒）\n' +
          '      node apps/bridge/src/identity.mjs revoke-scoped --db <库> --jti <uuid>'
      );
    }
    if (out.cmd === 'issue-scoped' && !out.scope) throw new Error('缺 --scope（逗号分隔）');
  }
  return out;
}

// 自入口守卫：直接 `node identity.mjs …` 才进 CLI；被别的模块 import 时不执行。
// R5-观察 b：/tmp 在 macOS 下是符号链接（→ /private/tmp），argv[1] 词面路径与 import.meta.url
// realpath 可能不等值；两侧都走 realpath 再比对，避免经 /tmp 符号链接调用时 CLI 分支静默跳过。
function invokedAsSelf() {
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

if (invokedAsSelf()) {
  try {
    const o = parseArgs(process.argv.slice(2));
    const db = new DatabaseSync(o.db);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      if (o.cmd === 'revoke-scoped') {
        const r = revokeScopedToken(db, o.jti, 'cli');
        if (!r.ok) {
          console.error(`${r.error.code}：${r.error.message}`);
          process.exit(1);
        }
        console.log(r.jti);
      } else {
        const r = o.cmd === 'issue-scoped'
          ? issueScopedToken(db, {
              im_source: o.source,
              im_userid: o.userid,
              scope: o.scope.split(',').map((s) => s.trim()).filter(Boolean),
              ...(o.ttlSeconds !== undefined ? { ttlSeconds: o.ttlSeconds } : {}),
              ...(o.domain ? { domain_id: o.domain } : {}),
            })
          : o.source === 'bot'
            ? issueBotToken(db, { bot_id: o.userid, domain_id: o.domain })
            : issueToken(db, { im_source: o.source, im_userid: o.userid, ...(o.domain ? { domain_id: o.domain } : {}) });
        if (!r.ok) {
          console.error(`${r.error.code}：${r.error.message}`);
          process.exit(1);
        }
        console.log(r.token);
      }
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`签发失败：${e.message}`);
    process.exit(2);
  }
}
