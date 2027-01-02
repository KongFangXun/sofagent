// apps/channel-dsh/test/bridge-identity-domain.test.mjs · RP-30 D-2：桥侧身份解析按域（本地直连 + HTTP 两路）
// 离线沙箱：:memory: 精简 identity 表 + 桩 client。覆盖：
//   ① 同 actor 两域各有行：本域命中取本域 org；② 仅他域有行 → IDENTITY_NOT_MAPPED「identity 不在本域」；
//   ③ 未登记 → 既有文案；④ HTTP 路同口径，桩 client 收 domain 参。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { resolveIdentity, resolveIdentityHttp } from '../src/ledger-bridge.mjs';

function makeIdentityDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE identity (
    im_source TEXT NOT NULL,
    im_userid TEXT NOT NULL,
    org_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    retired_at TEXT
  )`);
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('feishu', 'ou1', 'u1', 'd1', null);
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('feishu', 'ou1', 'u2', 'd2', null);
  db.prepare('INSERT INTO identity (im_source, im_userid, org_id, domain_id, retired_at) VALUES (?, ?, ?, ?, ?)')
    .run('feishu', 'ou2', 'u2', 'd2', null);
  return db;
}

test('① 本地直连：两域各有同账号行，本域命中取本域 org_id', () => {
  const db = makeIdentityDb();
  try {
    const d1 = resolveIdentity(db, { source: 'feishu', id: 'ou1' }, 'd1');
    assert.deepEqual(d1, { ok: true, org_id: 'u1' });
    const d2 = resolveIdentity(db, { source: 'feishu', id: 'ou1' }, 'd2');
    assert.deepEqual(d2, { ok: true, org_id: 'u2' });
  } finally { db.close(); }
});

test('② 本地直连：仅他域有行 → IDENTITY_NOT_MAPPED「identity 不在本域」', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou2' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(r.reason, 'identity 不在本域');
  } finally { db.close(); }
});

test('③ 本地直连：未登记 → 既有文案「feishu actor 未映射 identity」', () => {
  const db = makeIdentityDb();
  try {
    const r = resolveIdentity(db, { source: 'feishu', id: 'ou_ghost' }, 'd1');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'IDENTITY_NOT_MAPPED');
    assert.equal(r.reason, 'feishu actor 未映射 identity');
  } finally { db.close(); }
});

test('④ HTTP 路：同口径，桩 client 收 domain 参；本域命中 / 跨域 / 未登记三态', async () => {
  const calls = [];
  const mkClient = (map) => ({
    readIdentity: async ({ source, userid, domain }) => {
      calls.push({ source, userid, domain });
      return map[`${source}:${userid}:${domain}`] ?? null;
    },
    readOrgNode: async () => null,
  });

  const hit = await resolveIdentityHttp(
    mkClient({ 'feishu:ou1:d1': { org_id: 'u1', domain_id: 'd1', retired_at: null } }),
    { source: 'feishu', id: 'ou1' },
    'd1'
  );
  assert.deepEqual(hit, { ok: true, org_id: 'u1' });
  assert.deepEqual(calls.at(-1), { source: 'feishu', userid: 'ou1', domain: 'd1' });

  const cross = await resolveIdentityHttp(
    mkClient({ 'feishu:ou2:d1': { external_domain: true, retired: false } }),
    { source: 'feishu', id: 'ou2' },
    'd1'
  );
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 'IDENTITY_NOT_MAPPED');
  assert.equal(cross.reason, 'identity 不在本域');
  assert.deepEqual(calls.at(-1), { source: 'feishu', userid: 'ou2', domain: 'd1' });

  const ghost = await resolveIdentityHttp(mkClient({}), { source: 'feishu', id: 'ou_ghost' }, 'd1');
  assert.equal(ghost.ok, false);
  assert.equal(ghost.code, 'IDENTITY_NOT_MAPPED');
  assert.equal(ghost.reason, 'feishu actor 未映射 identity');
});
