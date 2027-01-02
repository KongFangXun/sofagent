// apps/bridge/test/identity-domain.test.mjs · RP-30 D-2：identity 签发 / 验签按域（同账号跨域双绑）
// 离线沙箱：临时库 + migrate 后手工 seed。覆盖：
//   ① 两域各绑同一 (manual, u1)：带域签发取本域 org，claims 带 domain_id，验签过；
//   ② 不带 domain 且两行并存 → IDENTITY_NOT_MAPPED（跨域歧义 fail-closed）；
//   ③ 域内重复绑定撞新 PK；④ 既有单行数据（无 domain 参）签发 / 验签零偏离。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');

const { migrate } = await import('../../db/migrate.mjs');
const { issueToken, issueScopedToken, verifyToken } = await import('../src/identity.mjs');

const T0 = '2026-12-07T00:00:00Z';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-identity-domain-'));

function makeDb(rows) {
  const dbFile = path.join(tmp, `db-${fs.readdirSync(tmp).length}.sqlite`);
  migrate(dbFile);
  const db = new DatabaseSync(dbFile);
  db.exec(`
    INSERT INTO domain VALUES ('d1','技术','o1','${T0}');
    INSERT INTO domain VALUES ('d2','售后','o2','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','技术部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('o2','d2','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u2','d2','user','乙','o2','manual','${T0}',NULL);
  `);
  for (const r of rows) db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run(...r);
  return db;
}

test('① 两域各绑同一账号：带域签发取本域 org，claims 带 domain_id，验签过；scoped 同向', () => {
  const db = makeDb([
    ['manual', 'u1', 'd1', 'u1', T0, null],
    ['manual', 'u1', 'd2', 'u2', T0, null],
  ]);

  const t1 = issueToken(db, { im_source: 'manual', im_userid: 'u1', domain_id: 'd1' });
  assert.equal(t1.ok, true, t1.error?.message);
  assert.equal(t1.claims.org_id, 'u1');
  assert.equal(t1.claims.domain_id, 'd1');
  const v1 = verifyToken(db, t1.token);
  assert.equal(v1.ok, true, v1.error?.message);
  assert.equal(v1.claims.org_id, 'u1');
  assert.equal(v1.claims.domain_id, 'd1');

  const t2 = issueToken(db, { im_source: 'manual', im_userid: 'u1', domain_id: 'd2' });
  assert.equal(t2.ok, true, t2.error?.message);
  assert.equal(t2.claims.org_id, 'u2');
  assert.equal(t2.claims.domain_id, 'd2');
  const v2 = verifyToken(db, t2.token);
  assert.equal(v2.ok, true, v2.error?.message);
  assert.equal(v2.claims.org_id, 'u2');

  const s1 = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'], domain_id: 'd1' });
  assert.equal(s1.ok, true, s1.error?.message);
  assert.equal(s1.claims.org_id, 'u1');
  assert.equal(s1.claims.domain_id, 'd1');
  assert.equal(verifyToken(db, s1.token).ok, true);

  db.close();
});

test('② 不带 domain 且两行并存 → IDENTITY_NOT_MAPPED（歧义 fail-closed，不挑行）', () => {
  const db = makeDb([
    ['manual', 'u1', 'd1', 'u1', T0, null],
    ['manual', 'u1', 'd2', 'u2', T0, null],
  ]);
  const r = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'IDENTITY_NOT_MAPPED');
  db.close();
});

test('③ 域内重复绑定撞新 PK；跨域同账号可再绑', () => {
  const db = makeDb([['manual', 'u1', 'd1', 'u1', T0, null]]);
  db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('manual', 'u1', 'd2', 'u2', T0, null);
  assert.throws(() => db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('manual', 'u1', 'd1', 'u1', T0, null));
  db.close();
});

test('④ 既有单行数据（无 domain 参）：签发 / 验签零偏离', () => {
  const db = makeDb([['manual', 'u1', 'd1', 'u1', T0, null]]);
  const r = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
  assert.equal(r.ok, true, r.error?.message);
  assert.equal(r.claims.org_id, 'u1');
  assert.equal(r.claims.domain_id, 'd1');
  const v = verifyToken(db, r.token);
  assert.equal(v.ok, true, v.error?.message);
  assert.equal(v.claims.org_id, 'u1');
  db.close();
});
