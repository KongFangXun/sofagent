// apps/db/test/identity-pk-migration.test.mjs · RP-30 D-1A：identity PK 按域演进迁移（0010 rebuild）
// 离线沙箱：临时库 + 旧形手工建表；不触真实库。覆盖：
//   ① 旧形库 migrate → PK 变 (domain_id, im_source, im_userid)，行数 / 内容不变；
//   ② 二跑 already（幂等）；③ 跨域同账号可绑、域内重复撞 PK；④ 迁移前置扫描 SQL 读数 0 行；
//   ⑤ rollback 件复原旧 PK（无跨域重复时成功）→ 再 migrate 成功；⑥ rebuild 白名单只放 identity。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { migrate, migrationFiles, REBUILD_WHITELIST } from '../migrate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const MIGRATIONS_DIR = path.join(REPO, 'apps/db/migrations');
const T0 = '2026-12-07T00:00:00Z';

const OLD_IDENTITY_DDL = `CREATE TABLE identity (
  im_source  TEXT NOT NULL CHECK (im_source IN ('feishu', 'wecom', 'dingtalk', 'manual')),
  im_userid  TEXT NOT NULL,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  org_id     TEXT NOT NULL REFERENCES org_node(org_id),
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (im_source, im_userid)
);`;

const DOMAIN_DDL = `CREATE TABLE domain (
  domain_id   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  org_root_id TEXT,
  created_at  TEXT NOT NULL
);`;
const ORG_DDL = `CREATE TABLE org_node (
  org_id     TEXT PRIMARY KEY,
  domain_id  TEXT NOT NULL REFERENCES domain(domain_id),
  kind       TEXT NOT NULL CHECK (kind IN ('dept', 'user')),
  name       TEXT NOT NULL,
  parent_id  TEXT REFERENCES org_node(org_id),
  source     TEXT NOT NULL CHECK (source IN ('dingtalk', 'wecom', 'feishu', 'manual')),
  synced_at  TEXT NOT NULL,
  retired_at TEXT
);`;

/** 手工造旧形库（旧 PK + 3 行 seed，含两域） */
function makeOldDb(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(DOMAIN_DDL);
  db.exec(ORG_DDL);
  db.exec(OLD_IDENTITY_DDL);
  db.prepare('INSERT INTO domain VALUES (?,?,?,?)').run('d1', '技术', null, T0);
  db.prepare('INSERT INTO domain VALUES (?,?,?,?)').run('d2', '售后', null, T0);
  db.prepare('INSERT INTO org_node VALUES (?,?,?,?,?,?,?,?)').run('o1', 'd1', 'dept', '技术部', null, 'manual', T0, null);
  db.prepare('INSERT INTO org_node VALUES (?,?,?,?,?,?,?,?)').run('u1', 'd1', 'user', '张三', 'o1', 'manual', T0, null);
  db.prepare('INSERT INTO org_node VALUES (?,?,?,?,?,?,?,?)').run('o2', 'd2', 'dept', '售后部', null, 'manual', T0, null);
  db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('feishu', 'wx-accept', 'd1', 'o1', T0, null);
  db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('feishu', 'o1w', 'd1', 'u1', T0, null);
  db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('manual', 'u1w', 'd2', 'o2', T0, null);
  db.exec('PRAGMA user_version = 0');
  db.close();
}

const pkOf = (db) =>
  db
    .prepare('PRAGMA table_info(identity)')
    .all()
    .filter((c) => Number(c.pk) > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);

const rowsOf = (db) =>
  db
    .prepare('SELECT im_source, im_userid, domain_id, org_id, created_at, retired_at FROM identity ORDER BY im_source, im_userid, domain_id')
    .all();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp30-pk-mig-'));

test('① 旧形库 migrate：PK 演进为 (domain_id, im_source, im_userid)，行数与内容不变', () => {
  const dbFile = path.join(tmp, 'old.db');
  makeOldDb(dbFile);
  const beforeRows = (() => {
    const d = new DatabaseSync(dbFile, { readOnly: true });
    const r = rowsOf(d);
    d.close();
    return r;
  })();

  const m = migrate(dbFile);
  assert.equal(m.ok, true);

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.deepEqual(pkOf(db), ['domain_id', 'im_source', 'im_userid']);
    assert.equal(rowsOf(db).length, 3);
    assert.deepEqual(rowsOf(db), beforeRows);
    // FK 仍指向 domain / org_node（rename 后未脱锚）
    const fks = db.prepare('PRAGMA foreign_key_list(identity)').all().map((f) => f.table);
    assert.ok(fks.includes('domain'));
    assert.ok(fks.includes('org_node'));
  } finally {
    db.close();
  }
});

test('② 二跑 migrate：0010 判 already（幂等），applied 为空', () => {
  const dbFile = path.join(tmp, 'old2.db');
  makeOldDb(dbFile);
  migrate(dbFile);
  const again = migrate(dbFile);
  const skip = again.migrations.skipped.find((s) => s.file === '0010_identity_pk_domain.sql');
  assert.ok(skip, `0010 须在 already 清单：${JSON.stringify(again.migrations.skipped)}`);
  assert.equal(skip.status, 'already');
  assert.equal(skip.guard, 'identity.rebuild');
  assert.equal(again.migrations.applied.filter((s) => s.file === '0010_identity_pk_domain.sql').length, 0);
});

test('③ 迁移后：跨域同账号可各绑一条；同域重复撞 PK 抛错', () => {
  const dbFile = path.join(tmp, 'old3.db');
  makeOldDb(dbFile);
  migrate(dbFile);
  const db = new DatabaseSync(dbFile);
  try {
    // 跨域：同一 (manual, u1w) 第二域 d1 插入成功
    db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('manual', 'u1w', 'd1', 'u1', T0, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity').get().n, 4);
    // 同域重复：撞新 PK (domain_id, im_source, im_userid)
    assert.throws(() =>
      db.prepare('INSERT INTO identity VALUES (?,?,?,?,?,?)').run('manual', 'u1w', 'd2', 'o2', T0, null)
    );
  } finally {
    db.close();
  }
});

test('④ 迁移前置只读扫描 SQL：跨域重复键读数 0 行', () => {
  const dbFile = path.join(tmp, 'old4.db');
  makeOldDb(dbFile);
  migrate(dbFile);
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const dup = db
      .prepare(
        'SELECT im_source, im_userid, COUNT(*) AS n, COUNT(DISTINCT domain_id) AS d FROM identity GROUP BY im_source, im_userid HAVING d > 1'
      )
      .all();
    assert.equal(dup.length, 0);
  } finally {
    db.close();
  }
});

test('⑤ rollback 件：副本库复原旧 PK（无跨域重复），再 migrate 又演进为新 PK', () => {
  const dbFile = path.join(tmp, 'old5.db');
  makeOldDb(dbFile);
  migrate(dbFile);
  const rbFile = path.join(tmp, 'old5.rollback.db');
  fs.copyFileSync(dbFile, rbFile);

  const rbSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '0010_identity_pk_domain.rollback.sql'), 'utf8');
  const rb = new DatabaseSync(rbFile);
  try {
    rb.exec(rbSql);
    assert.deepEqual(pkOf(rb), ['im_source', 'im_userid']);
    assert.equal(rb.prepare('SELECT COUNT(*) AS n FROM identity').get().n, 3);
  } finally {
    rb.close();
  }

  migrate(rbFile);
  const back = new DatabaseSync(rbFile, { readOnly: true });
  try {
    assert.deepEqual(pkOf(back), ['domain_id', 'im_source', 'im_userid']);
  } finally {
    back.close();
  }
});

test('⑥ rebuild 白名单：REBUILD_WHITELIST 只放 identity；非白名单表 rebuild 抛错', () => {
  assert.deepEqual([...REBUILD_WHITELIST], ['identity']);
  // 白名单外表的 rebuild 探测件（临时落盘、用后即删，不进交付清单）
  const probe = path.join(MIGRATIONS_DIR, '0099_probe_rebuild.sql');
  fs.writeFileSync(
    probe,
    '-- rebuild: nonce pk=nonce\nCREATE TABLE IF NOT EXISTS nonce_probe_probe (x TEXT);\n'
  );
  const failFile = path.join(tmp, 'probe.db');
  try {
    const r = migrate(failFile);
    assert.fail(`非白名单 rebuild 应失败，实得 ok=${r.ok}`);
  } catch (e) {
    assert.match(e.message, /白名单/);
    assert.match(e.message, /nonce/);
  } finally {
    fs.rmSync(probe, { force: true });
  }
  assert.ok(migrationFiles().filter((f) => f.startsWith('0099_probe')).length === 0, '探测件已清理');
});
