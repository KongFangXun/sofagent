// apps/bridge/test/scoped-context-ttl.test.mjs · 纯上下文 scope t3 token TTL profile 测试
// 覆盖：30 天纯上下文上限、混入非上下文 scope 回落 3600 硬顶（签发与验签双侧）、refresh 期限继承与收窄、CLI --ttl-seconds。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { migrate } from '../../db/migrate.mjs';
import {
  issueToken,
  issueScopedToken,
  verifyToken,
  refreshScopedToken,
  revokeScopedToken,
  ALLOWED_AGENT_SCOPES,
  CONTEXT_TOKEN_MAX_TTL_SECONDS,
} from '../src/identity.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDENTITY_CLI = path.resolve(HERE, '../src/identity.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
const SECRET = process.env.SOFAGENT_TOKEN_SECRET;
const T0 = '2026-12-30T00:00:00Z';
const DAY = 86400;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-ctx-ttl-'));
const dbFile = path.join(tmp, 'console.db');
migrate(dbFile);
const db = new DatabaseSync(dbFile);

function addUser(userid, orgId) {
  db.prepare('INSERT OR IGNORE INTO domain (domain_id, name, org_root_id, created_at) VALUES (?, ?, ?, ?)')
    .run('d1', '域一', 'o1', T0);
  db.prepare('INSERT OR IGNORE INTO org_node (org_id, domain_id, kind, name, parent_id, source, synced_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(orgId, 'd1', 'dept', `组织 ${orgId}`, null, 'manual', T0);
  db.prepare('INSERT INTO org_node (org_id, domain_id, kind, name, parent_id, source, synced_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(userid, 'd1', 'user', `用户 ${userid}`, orgId, 'manual', T0);
  db.prepare('INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES (?, ?, ?, ?, ?, NULL)')
    .run('manual', userid, 'd1', userid, T0);
}
addUser('ctx-user-a', 'o1');
addUser('ctx-user-b', 'o1');
db.prepare("INSERT INTO bot_binding (binding_id, domain_id, bot_id, status, owner_org_id, created_at) VALUES (?, ?, ?, 'active', ?, ?)")
  .run('bind-1', 'd1', 'b.ctx', 'ctx-user-a', T0);

test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function mintSigned(ver, claims) {
  const body = `${ver}.${b64u(JSON.stringify(claims))}`;
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

test('scope 闭集新增 context:read / context:write 且不含审批权限', () => {
  assert.ok(Object.isFrozen(ALLOWED_AGENT_SCOPES));
  assert.ok(ALLOWED_AGENT_SCOPES.includes('context:read'));
  assert.ok(ALLOWED_AGENT_SCOPES.includes('context:write'));
  assert.equal(CONTEXT_TOKEN_MAX_TTL_SECONDS, 2592000);
  for (const s of ALLOWED_AGENT_SCOPES) assert.doesNotMatch(s, /sign|reject|approv/);
});

test('纯上下文 scope 可签 7 天与 30 天票并过验签，越界与过短 TTL 拒签', () => {
  const scopesList = [['context:read'], ['context:write'], ['context:read', 'context:write']];
  for (const scope of scopesList) {
    for (const ttl of [604800, 2592000]) {
      const r = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope, ttlSeconds: ttl });
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.equal(r.claims.exp - r.claims.iat, ttl);
      const v = verifyToken(db, r.token);
      assert.equal(v.ok, true, JSON.stringify(v.error));
      assert.equal(v.claims.exp - v.claims.iat, ttl);
    }
    for (const bad of [2592001, 30, 60.5, '3600']) {
      const r = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope, ttlSeconds: bad });
      assert.equal(r.ok, false);
      assert.equal(r.error.code, 'INVALID_ARG');
    }
    // 缺省不传 ttlSeconds 仍为 3600 默认
    const def = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope });
    assert.equal(def.ok, true);
    assert.equal(def.claims.exp - def.claims.iat, 3600);
  }
});

test('纯上下文 30 天票超期 / 超 cap 手签 / 未来 iat 均按既有期限闸拒绝', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const base = { scope: ['context:read'], jti: crypto.randomUUID(), org_id: 'ctx-user-a', im_source: 'manual', im_userid: 'ctx-user-a' };
  const expired = mintSigned('t3', { ...base, iat: nowSec - 2592000, exp: nowSec - 60 });
  const ve = verifyToken(db, expired);
  assert.equal(ve.ok, false);
  assert.equal(ve.error.code, 'TOKEN_EXPIRED');

  const overCap = mintSigned('t3', { ...base, iat: nowSec, exp: nowSec + 2592001 });
  assert.equal(verifyToken(db, overCap).error.code, 'TOKEN_INVALID');

  const futureIat = mintSigned('t3', { ...base, iat: nowSec + 120, exp: nowSec + 3600 });
  assert.equal(verifyToken(db, futureIat).error.code, 'TOKEN_INVALID');
});

test('混 scope 上限 3600：ttlSeconds=3601 拒签、默认 3600 过验、手签 3601 混 scope t3 拒验', () => {
  const scope = ['context:read', 'object:read'];
  const bad = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope, ttlSeconds: 3601 });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_ARG');

  const ok = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope });
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.exp - ok.claims.iat, 3600);
  assert.equal(verifyToken(db, ok.token).ok, true);

  const nowSec = Math.floor(Date.now() / 1000);
  const handLong = mintSigned('t3', {
    scope, jti: crypto.randomUUID(), org_id: 'ctx-user-a', im_source: 'manual', im_userid: 'ctx-user-a',
    iat: nowSec, exp: nowSec + 3601,
  });
  const v = verifyToken(db, handLong);
  assert.equal(v.ok, false);
  assert.equal(v.error.code, 'TOKEN_INVALID');
});

test('t1 / t2 手签 3601 秒票仍拒验', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const t1 = mintSigned('t1', { org_id: 'ctx-user-a', im_source: 'manual', im_userid: 'ctx-user-a', iat: nowSec, exp: nowSec + 3601 });
  assert.equal(verifyToken(db, t1).error.code, 'TOKEN_INVALID');
  const t2 = mintSigned('t2', { bot_id: 'b.ctx', domain_id: 'd1', iat: nowSec, exp: nowSec + 3601 });
  assert.equal(verifyToken(db, t2).error.code, 'TOKEN_INVALID');
});

test('refresh：纯上下文 7 天默认续期保持 7 天并撤旧票；收窄允许、扩权拒绝、混合 1h 收窄不拉长', () => {
  const r7 = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope: ['context:read', 'context:write'], ttlSeconds: 604800 });
  assert.equal(r7.ok, true);
  const re7 = refreshScopedToken(db, r7.token);
  assert.equal(re7.ok, true);
  assert.equal(re7.claims.exp - re7.claims.iat, 604800);
  assert.notEqual(re7.claims.jti, r7.claims.jti);
  assert.equal(verifyToken(db, re7.token).ok, true);
  assert.equal(verifyToken(db, r7.token).ok, false, '旧 jti 续期后应立即失效');

  const narrowed = refreshScopedToken(db, re7.token, { scope: ['context:read'] });
  assert.equal(narrowed.ok, true);
  assert.deepEqual(narrowed.claims.scope, ['context:read']);
  assert.equal(narrowed.claims.exp - narrowed.claims.iat, 604800);

  const widened = refreshScopedToken(db, narrowed.token, { scope: ['context:read', 'object:read'] });
  assert.equal(widened.ok, false);
  assert.equal(widened.error.code, 'PERMISSION_DENIED');

  // 混合 1h 票 refresh 成纯 context:read：默认继承 min(原时长, maxTtl) = 3600，不拉长成 30 天
  const mixed = issueScopedToken(db, { im_source: 'manual', im_userid: 'ctx-user-a', scope: ['context:read', 'object:read'], ttlSeconds: 1800 });
  assert.equal(mixed.ok, true);
  const mixNarrow = refreshScopedToken(db, mixed.token, { scope: ['context:read'] });
  assert.equal(mixNarrow.ok, true);
  assert.equal(mixNarrow.claims.exp - mixNarrow.claims.iat, 1800);
  assert.ok(mixNarrow.claims.exp - mixNarrow.claims.iat <= 3600);

  // 纯上下文长票 refresh 成子集时显式给超 maxTtl 或非整数拒绝
  const badTtl = refreshScopedToken(db, mixNarrow.token, { ttlSeconds: 2592001 });
  assert.equal(badTtl.ok, false);
  assert.equal(badTtl.error.code, 'INVALID_ARG');

  const rev = revokeScopedToken(db, mixNarrow.claims.jti, 'test');
  assert.equal(rev.ok, true);
  const afterRev = verifyToken(db, mixNarrow.token);
  assert.equal(afterRev.ok, false);
  assert.equal(afterRev.error.code, 'PERMISSION_DENIED');
});

test('CLI issue-scoped --ttl-seconds 604800 签出 7 天票，非纯上下文 scope 用长 TTL 拒签', () => {
  const env = { ...process.env, SOFAGENT_TOKEN_SECRET: SECRET };
  const okRun = spawnSync(process.execPath, [
    IDENTITY_CLI, 'issue-scoped', '--db', dbFile, '--source', 'manual', '--userid', 'ctx-user-b',
    '--scope', 'context:read,context:write', '--ttl-seconds', '604800',
  ], { env, encoding: 'utf8' });
  assert.equal(okRun.status, 0, okRun.stderr);
  const tok = okRun.stdout.trim();
  const v = verifyToken(db, tok);
  assert.equal(v.ok, true, JSON.stringify(v.error));
  assert.equal(v.claims.exp - v.claims.iat, 7 * DAY);

  const badRun = spawnSync(process.execPath, [
    IDENTITY_CLI, 'issue-scoped', '--db', dbFile, '--source', 'manual', '--userid', 'ctx-user-b',
    '--scope', 'context:read,todo:read', '--ttl-seconds', '604800',
  ], { env, encoding: 'utf8' });
  assert.notEqual(badRun.status, 0);
  assert.match(badRun.stderr, /INVALID_ARG/);

  const nonIntRun = spawnSync(process.execPath, [
    IDENTITY_CLI, 'issue-scoped', '--db', dbFile, '--source', 'manual', '--userid', 'ctx-user-b',
    '--scope', 'context:read', '--ttl-seconds', 'abc',
  ], { env, encoding: 'utf8' });
  assert.notEqual(nonIntRun.status, 0);
});

test('既有 t1 签发默认 TTL 不受影响', () => {
  const t1 = issueToken(db, { im_source: 'manual', im_userid: 'ctx-user-a' });
  assert.equal(t1.ok, true);
  assert.equal(t1.claims.exp - t1.claims.iat, 3600);
});
