// apps/bridge/test/collab-delegation.test.mjs · RP25-C1 Actor 名册/身份解析与 Ed25519 授权单测试
// 口径：node:test 兼容写法；临时随机 Ed25519 密钥对、内存/临时库，无真实外连。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import { ensureCollabSchema } from '../src/collab-schema.mjs';
import {
  registerAgent,
  setAgentStatus,
  searchAgents,
  resolveTargetAgent,
  principalFromClaims,
  ensureAgentIdentityMapping,
} from '../src/collab-actor.mjs';
import {
  loadDelegationPublicKey,
  acceptSignedDelegation,
  verifyDelegation,
  consumeDelegationInTx,
  revokeDelegation,
  listDelegations,
} from '../src/collab-delegation.mjs';
import { ALLOWED_AGENT_SCOPES, issueScopedToken } from '../src/identity.mjs';

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp25-c1-delegation-'));
const dbFile = path.join(tmp, 'collab.db');
migrate(dbFile);
const db = new DatabaseSync(dbFile);
ensureCollabSchema(db);

test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const T0 = '2026-12-30T00:00:00Z';

function seedOrg(orgId, domainId = 'd1') {
  db.prepare('INSERT OR IGNORE INTO domain (domain_id, name, org_root_id, created_at) VALUES (?, ?, ?, ?)')
    .run(domainId, '域一', orgId, T0);
  db.prepare('INSERT OR IGNORE INTO org_node (org_id, domain_id, kind, name, parent_id, source, synced_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(orgId, domainId, 'dept', `组织 ${orgId}`, null, 'manual', T0);
}

seedOrg('org-x', 'd1');
seedOrg('org-y', 'd1');

// ── Actor 名册与身份解析 ──────────────────────────────────────────────────────

test('1. registerAgent 登记成功；重复 agent_id 回 OBJECT_EXISTS', () => {
  const r1 = registerAgent(db, {
    agent_id: 'agent-a', owner_org_id: 'org-x', domain_id: 'd1', name: '阿尔法',
    roles: ['verifier'], capabilities: ['review', 'read'],
  });
  assert.equal(r1.ok, true);
  const dup = registerAgent(db, {
    agent_id: 'agent-a', owner_org_id: 'org-x', domain_id: 'd1', name: '重复',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'OBJECT_EXISTS');
});

test('2. principalFromClaims：agent: 前缀合法在册且归属一致 → 解析成功', () => {
  const r = principalFromClaims(db, { im_userid: 'agent:agent-a', org_id: 'org-x' });
  assert.equal(r.ok, true);
  assert.equal(r.agent_id, 'agent-a');
  assert.equal(r.owner_org_id, 'org-x');
});

test('3. principalFromClaims：Agent 停用后旧 t3 立即失效（PERMISSION_DENIED）', () => {
  setAgentStatus(db, { agent_id: 'agent-a', status: 'suspended' });
  const r = principalFromClaims(db, { im_userid: 'agent:agent-a', org_id: 'org-x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PERMISSION_DENIED');
  setAgentStatus(db, { agent_id: 'agent-a', status: 'active' });
});

test('4. principalFromClaims：org_id 与归属不符 → PERMISSION_DENIED', () => {
  const r = principalFromClaims(db, { im_userid: 'agent:agent-a', org_id: 'org-y' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PERMISSION_DENIED');
});

test('5. principalFromClaims：人类 t3 带非空 org_id 放行（agent_id=null）；空 org_id 拒办', () => {
  const human = principalFromClaims(db, { im_userid: 'u1', org_id: 'org-x' });
  assert.equal(human.ok, true);
  assert.equal(human.agent_id, null);
  assert.equal(human.owner_org_id, 'org-x');
  const anon = principalFromClaims(db, { im_userid: 'u1' });
  assert.equal(anon.ok, false);
  assert.equal(anon.code, 'PERMISSION_DENIED');
});

test('6. ensureAgentIdentityMapping 幂等预登记 agent:<id> → manual 映射', () => {
  registerAgent(db, {
    agent_id: 'agent-b', owner_org_id: 'org-x', domain_id: 'd1', name: '贝塔',
    roles: ['assignee'], capabilities: ['write'],
  });
  const m1 = ensureAgentIdentityMapping(db, { agent_id: 'agent-b', org_id: 'org-x' });
  assert.equal(m1.ok, true);
  const m2 = ensureAgentIdentityMapping(db, { agent_id: 'agent-b', org_id: 'org-x' });
  assert.equal(m2.ok, true);
  const row = db.prepare("SELECT org_id, im_source FROM identity WHERE im_userid = 'agent:agent-b'").get();
  assert.equal(row.org_id, 'org-x');
  assert.equal(row.im_source, 'manual');
});

test('7. searchAgents：按 capability / role / 名称子串过滤', () => {
  registerAgent(db, {
    agent_id: 'agent-c', owner_org_id: 'org-y', domain_id: 'd1', name: '伽马',
    roles: ['assignee'], capabilities: ['write'],
  });
  const byCap = searchAgents(db, { capability: 'review' });
  assert.equal(byCap.items.length, 1);
  assert.equal(byCap.items[0].agent_id, 'agent-a');
  const byRole = searchAgents(db, { role: 'assignee' });
  assert.ok(byRole.items.some((x) => x.agent_id === 'agent-b'));
  const byQuery = searchAgents(db, { query: '阿尔法' });
  assert.equal(byQuery.items.length, 1);
});

test('8. resolveTargetAgent：命中返名册信息；不存在/域不符返 DOWNSTREAM_NOT_FOUND', () => {
  const ok = resolveTargetAgent(db, { to_agent: 'agent-a', domain_id: 'd1' });
  assert.equal(ok.ok, true);
  assert.equal(ok.owner_org_id, 'org-x');
  const missing = resolveTargetAgent(db, { to_agent: 'nobody', domain_id: 'd1' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DOWNSTREAM_NOT_FOUND');
  const wrongDomain = resolveTargetAgent(db, { to_agent: 'agent-a', domain_id: 'd2' });
  assert.equal(wrongDomain.ok, false);
  assert.equal(wrongDomain.code, 'DOWNSTREAM_NOT_FOUND');
});

// ── Ed25519 授权单 ────────────────────────────────────────────────────────────

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
const { publicKey: otherPub, privateKey: otherPriv } = crypto.generateKeyPairSync('ed25519');
const otherPrivPem = otherPriv.export({ type: 'pkcs8', format: 'pem' });

const PAYLOAD_FIELDS = [
  'delegation_id', 'issuer_org_id', 'grantee_agent_id', 'domain_id', 'allowed_actions',
  'object_types', 'budget_total', 'max_risk_band', 'max_depth', 'depth', 'parent_delegation_id',
  'issued_at', 'expires_at',
];

function makePayload(overrides = {}) {
  const issuedMs = Date.now() - 60_000;
  const base = {
    delegation_id: 'dl-root-1',
    issuer_org_id: 'org-x',
    grantee_agent_id: 'agent-b',
    domain_id: 'd1',
    allowed_actions: ['read', 'write'],
    object_types: ['order'],
    budget_total: 100,
    max_risk_band: 4,
    max_depth: 1,
    depth: 0,
    parent_delegation_id: null,
    issued_at: new Date(issuedMs).toISOString(),
    expires_at: new Date(issuedMs + 86_400_000).toISOString(),
  };
  return { ...base, ...overrides };
}

function signPayload(privKey, payload) {
  const ordered = {};
  for (const f of PAYLOAD_FIELDS) ordered[f] = payload[f];
  const sig = crypto.sign(null, Buffer.from(JSON.stringify(ordered), 'utf8'), privKey);
  return sig.toString('base64');
}

test('9. loadDelegationPublicKey：未配置/文件缺失返 null（fail-closed）；配置存在返 PEM', () => {
  assert.equal(loadDelegationPublicKey({}), null);
  assert.equal(loadDelegationPublicKey({ STATION_DELEGATION_PUBKEY_FILE: '/tmp/does-not-exist-rp25.pem' }), null);
  const keyFile = path.join(tmp, 'pub.pem');
  fs.writeFileSync(keyFile, publicKeyPem);
  assert.equal(loadDelegationPublicKey({ STATION_DELEGATION_PUBKEY_FILE: keyFile }), publicKeyPem);
});

test('10. acceptSignedDelegation：合法 root 授权单验签入库成功', () => {
  const payload = makePayload();
  const signature = signPayload(privateKey, payload);
  const r = acceptSignedDelegation(db, { payload, signature }, { publicKeyPem, actor_org_id: 'org-x' });
  assert.equal(r.ok, true);
  assert.equal(r.delegation_id, 'dl-root-1');
  const row = db.prepare('SELECT payload_digest, status FROM delegation_grant WHERE delegation_id = ?').get('dl-root-1');
  assert.equal(row.status, 'active');
  assert.match(row.payload_digest, /^[0-9a-f]{64}$/);
});

test('11. acceptSignedDelegation：他方私钥签名验签失败 → PERMISSION_DENIED', () => {
  const payload = makePayload({ delegation_id: 'dl-bad-sig' });
  const signature = signPayload(otherPriv, payload);
  const r = acceptSignedDelegation(db, { payload, signature }, { publicKeyPem, actor_org_id: 'org-x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PERMISSION_DENIED');
});

test('12. acceptSignedDelegation：已过期授权单拒收入库', () => {
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const payload = makePayload({ delegation_id: 'dl-expired', issued_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), expires_at: past });
  const signature = signPayload(privateKey, payload);
  const r = acceptSignedDelegation(db, { payload, signature }, { publicKeyPem, actor_org_id: 'org-x' });
  assert.equal(r.ok, false);
});

test('13. acceptSignedDelegation：有效期超 30 天 / 字段约束反例 → INVALID_ARG', () => {
  const over30 = makePayload({
    delegation_id: 'dl-30d',
    issued_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 31 * 86_400_000).toISOString(),
  });
  const s1 = signPayload(privateKey, over30);
  assert.equal(acceptSignedDelegation(db, { payload: over30, signature: s1 }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'INVALID_ARG');

  const badBudget = makePayload({ delegation_id: 'dl-neg', budget_total: -1 });
  const s2 = signPayload(privateKey, badBudget);
  assert.equal(acceptSignedDelegation(db, { payload: badBudget, signature: s2 }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'INVALID_ARG');

  const badActions = makePayload({ delegation_id: 'dl-noact', allowed_actions: [] });
  const s3 = signPayload(privateKey, badActions);
  assert.equal(acceptSignedDelegation(db, { payload: badActions, signature: s3 }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'INVALID_ARG');

  const badBand = makePayload({ delegation_id: 'dl-band', max_risk_band: 10 });
  const s4 = signPayload(privateKey, badBand);
  assert.equal(acceptSignedDelegation(db, { payload: badBand, signature: s4 }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'INVALID_ARG');
});

test('14. 转委托收窄：深度/动作子集/预算/风险档越界均拒', () => {
  const childBase = {
    issuer_org_id: 'org-x', grantee_agent_id: 'agent-c', domain_id: 'd1',
    object_types: ['order'], parent_delegation_id: 'dl-root-1', depth: 1, max_depth: 1,
    allowed_actions: ['read'], budget_total: 50, max_risk_band: 3,
  };
  const depthBad = makePayload({ ...childBase, delegation_id: 'dl-child-depth', depth: 2 });
  assert.equal(acceptSignedDelegation(db, { payload: depthBad, signature: signPayload(privateKey, depthBad) }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'PERMISSION_DENIED');

  const actionBad = makePayload({ ...childBase, delegation_id: 'dl-child-act', allowed_actions: ['delete'] });
  assert.equal(acceptSignedDelegation(db, { payload: actionBad, signature: signPayload(privateKey, actionBad) }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'PERMISSION_DENIED');

  const budgetBad = makePayload({ ...childBase, delegation_id: 'dl-child-budget', budget_total: 101 });
  assert.equal(acceptSignedDelegation(db, { payload: budgetBad, signature: signPayload(privateKey, budgetBad) }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'PERMISSION_DENIED');

  const bandBad = makePayload({ ...childBase, delegation_id: 'dl-child-band', max_risk_band: 5 });
  assert.equal(acceptSignedDelegation(db, { payload: bandBad, signature: signPayload(privateKey, bandBad) }, { publicKeyPem, actor_org_id: 'org-x' }).code, 'PERMISSION_DENIED');

  const okChild = makePayload({ ...childBase, delegation_id: 'dl-child-ok' });
  const ok = acceptSignedDelegation(db, { payload: okChild, signature: signPayload(privateKey, okChild) }, { publicKeyPem, actor_org_id: 'org-x' });
  assert.equal(ok.ok, true);
});

test('15. verifyDelegation 只读校验：通过且不扣预算；越权/预算不足回对应错码', () => {
  const before = db.prepare('SELECT budget_used FROM delegation_grant WHERE delegation_id = ?').get('dl-root-1').budget_used;
  const ok = verifyDelegation(db, { delegation_id: 'dl-root-1', grantee_agent_id: 'agent-b', action_id: 'read', object_type: 'order', cost_units: 10, risk_band: 2, depth: 0 });
  assert.equal(ok.ok, true);
  const after = db.prepare('SELECT budget_used FROM delegation_grant WHERE delegation_id = ?').get('dl-root-1').budget_used;
  assert.equal(after, before);

  const wrongActor = verifyDelegation(db, { delegation_id: 'dl-root-1', grantee_agent_id: 'agent-c', action_id: 'read' });
  assert.equal(wrongActor.ok, false);
  assert.equal(wrongActor.code, 'PERMISSION_DENIED');

  const overBudget = verifyDelegation(db, { delegation_id: 'dl-root-1', cost_units: 1_000 });
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.code, 'PERMISSION_DENIED');
  assert.equal(overBudget.reason, 'delegation budget exceeded');
});

test('16. consumeDelegationInTx：事务内原子扣减；超额拒扣并固定 reason；重复消费不超扣', () => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const c1 = consumeDelegationInTx(db, { delegation_id: 'dl-root-1', grantee_agent_id: 'agent-b', action_id: 'read', cost_units: 30, risk_band: 2, depth: 0 });
    assert.equal(c1.ok, true);
    assert.equal(c1.budget_used, 30);
    const over = consumeDelegationInTx(db, { delegation_id: 'dl-root-1', grantee_agent_id: 'agent-b', action_id: 'read', cost_units: 80, risk_band: 2, depth: 0 });
    assert.equal(over.ok, false);
    assert.equal(over.reason, 'delegation budget exceeded');
    const c2 = consumeDelegationInTx(db, { delegation_id: 'dl-root-1', grantee_agent_id: 'agent-b', action_id: 'write', cost_units: 70, risk_band: 2, depth: 0 });
    assert.equal(c2.ok, true);
    assert.equal(c2.budget_used, 100);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const final = db.prepare('SELECT budget_used, budget_total FROM delegation_grant WHERE delegation_id = ?').get('dl-root-1');
  assert.equal(final.budget_used, final.budget_total);
});

test('17. revokeDelegation：撤销后校验/消费均拒；重复撤销回 STATE_CONFLICT', () => {
  const payload = makePayload({ delegation_id: 'dl-rev', grantee_agent_id: 'agent-b' });
  acceptSignedDelegation(db, { payload, signature: signPayload(privateKey, payload) }, { publicKeyPem, actor_org_id: 'org-x' });
  const rev = revokeDelegation(db, { delegation_id: 'dl-rev' });
  assert.equal(rev.ok, true);
  const v = verifyDelegation(db, { delegation_id: 'dl-rev', action_id: 'read' });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'STATE_CONFLICT');
  const dup = revokeDelegation(db, { delegation_id: 'dl-rev' });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'STATE_CONFLICT');
});

test('18. listDelegations：按受托 Agent 返回授权单列表（倒序）', () => {
  const list = listDelegations(db, { agent_id: 'agent-b' });
  assert.equal(list.ok, true);
  assert.ok(list.items.some((x) => x.delegation_id === 'dl-root-1'));
  assert.ok(list.items.some((x) => x.delegation_id === 'dl-rev'));
});

test('19. scope 闭集：长度 15、冻结、新项在列（含 task:write / task:read / board:read / board:write）；混新 scope TTL 上限回落 3600', () => {
  assert.equal(Object.isFrozen(ALLOWED_AGENT_SCOPES), true);
  assert.equal(ALLOWED_AGENT_SCOPES.length, 15);
  for (const s of ['agent:read', 'collab:read', 'collab:write', 'task:write', 'task:read', 'seal:write', 'board:read', 'board:write']) assert.ok(ALLOWED_AGENT_SCOPES.includes(s));
  db.prepare('INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES (?, ?, ?, ?, ?, NULL)')
    .run('manual', 'scope-user', 'd1', 'org-x', T0);
  const long = issueScopedToken(db, { im_source: 'manual', im_userid: 'scope-user', scope: ['collab:read'], ttlSeconds: 3601 });
  assert.equal(long.ok, false);
  assert.equal(long.error.code, 'INVALID_ARG');
  const ok = issueScopedToken(db, { im_source: 'manual', im_userid: 'scope-user', scope: ['collab:read'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.exp - ok.claims.iat, 3600);
});
