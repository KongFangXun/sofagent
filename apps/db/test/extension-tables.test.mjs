// apps/db/test/extension-tables.test.mjs
// 启动自检兼容 identity.mjs 运行期创建的 token_revocation 白名单扩展表，同时拒绝任何未知额外表。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { DatabaseSync } from 'node:sqlite';

import { ALLOWED_EXTENSION_TABLES } from '../table-count.mjs';
import { ensureCollabSchema } from '../../bridge/src/collab-schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const DOCTOR = path.join(REPO, 'apps/db/doctor.mjs');
const MIGRATE = path.join(REPO, 'apps/db/migrate.mjs');
const MAIN = path.join(REPO, 'apps/cli/main.mjs');

function runDoctor(dbFile) {
  const r = spawnSync(process.execPath, ['--no-warnings', DOCTOR, '--db', dbFile, '--json'], { encoding: 'utf8' });
  return { code: r.status, doc: JSON.parse(r.stdout) };
}

function runDoctorText(dbFile) {
  const r = spawnSync(process.execPath, ['--no-warnings', DOCTOR, '--db', dbFile], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function makeMigratedDb() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-tbl-test-'));
  const dbFile = path.join(tmp, 'console.db');
  const m = spawnSync(process.execPath, ['--no-warnings', MIGRATE, '--db', dbFile, '--json'], { encoding: 'utf8' });
  assert.equal(m.status, 0, m.stderr);
  return { tmp, dbFile };
}

const freePort = () => new Promise((res) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

// 真 up 子进程（不带 --feishu，用临时空闲端口）应通过自检并监听成功；自检不过则应拒起
// 子进程关库是异步的（SIGTERM → server.close 回调 → db.close）：不等 close 就开库写会撞上它仍持的写锁
// （busy_timeout=0 的 DatabaseSync 立即 database is locked）。两段保证：① 读到监听行只发 SIGTERM、等 close 再 resolve；
// ② 兜底 SIGKILL 后仍等 close。调用方拿到 resolved 时子进程已退出、库已关。
const runUpUntilListen = (dbFile, port, timeoutMs = 8000) => new Promise((resolve) => {
  const child = spawn(process.execPath, [MAIN, 'up', '--db', dbFile, '--port', String(port), '--ontology', path.join(REPO, 'ontology/export.json')], {
    env: { ...process.env, SOFAGENT_TOKEN_SECRET: process.env.SOFAGENT_TOKEN_SECRET },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let done = false;
  let closed = false;
  let verdict = null;
  const settle = () => { if (closed && verdict) resolve(verdict); };
  const stop = (res) => {
    if (done) return; done = true; clearTimeout(timer);
    verdict = res;
    if (!child.killed) child.kill('SIGTERM');
    // 兜底：SIGTERM 后 KILL_WAIT_MS 仍未 close 则 SIGKILL（子进程 bye() 卡住时测试不得悬挂），仍等 close 事件
    setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, KILL_WAIT_MS).unref();
    settle();
  };
  const timer = setTimeout(() => stop({ started: out.includes('访问地址：http://127.0.0.1:'), code: null, out }), timeoutMs);
  child.stdout.on('data', (d) => { out += String(d); if (out.includes('访问地址：http://127.0.0.1:')) stop({ started: true, code: null, out }); });
  child.stderr.on('data', (d) => { out += String(d); });
  child.on('close', (code) => { closed = true; clearTimeout(timer); stop({ started: out.includes('访问地址：http://127.0.0.1:'), code, out }); settle(); });
});
const KILL_WAIT_MS = 2000;
// 测试内直接开库：给锁等待（与产品 openDb 的 busy_timeout 同向；默认 0 即抢锁即红）
const openTestDb = (dbFile) => {
  const h = new DatabaseSync(dbFile);
  h.exec('PRAGMA busy_timeout = 3000');
  return h;
};

test('doctor 与 up 自检：白名单扩展表放行，含未知额外表拒启并点名', async () => {
  process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  const { tmp, dbFile } = makeMigratedDb();
  try {
    // ① 干净底座：14 张核心表 + 0008 三表 + 0009 幂等表白名单扩展表（共 18）
    const d0 = runDoctor(dbFile);
    assert.equal(d0.code, 0);
    assert.equal(d0.doc.ok, true);
    assert.equal(d0.doc.core_table_count, 14);
    assert.equal(d0.doc.table_count, 18);
    assert.deepEqual(d0.doc.allowed_extra_tables, ['edge_idem', 'swarm_announce', 'swarm_notes', 'swarm_tasks']);
    assert.deepEqual(d0.doc.bad_extra_tables, []);

    // 按同形 DDL 建 token_revocation 表并写入撤销行（本分支与 identity.mjs 解耦）
    const db = openTestDb(dbFile);
    const T = new Date().toISOString();
    db.exec(`INSERT INTO domain VALUES ('d1','售后','o1','${T}')`);
    db.exec(`INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T}',NULL)`);
    db.exec(`INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T}',NULL)`);
    db.exec(`INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at) VALUES ('manual','u1','d1','u1','${T}')`);
    db.exec('CREATE TABLE IF NOT EXISTS token_revocation (jti TEXT PRIMARY KEY, revoked_at TEXT NOT NULL, reason TEXT)');
    db.prepare('INSERT INTO token_revocation (jti, revoked_at, reason) VALUES (?, ?, ?)').run('jti-ext-test-1', T, 'test');
    db.close();

    const d1 = runDoctor(dbFile);
    assert.equal(d1.code, 0, JSON.stringify(d1.doc.bad_extra_tables));
    assert.equal(d1.doc.ok, true);
    assert.equal(d1.doc.table_count, 19);
    assert.equal(d1.doc.core_table_count, 14);
    assert.deepEqual(d1.doc.allowed_extra_tables, ['edge_idem', 'swarm_announce', 'swarm_notes', 'swarm_tasks', 'token_revocation']);
    assert.deepEqual(d1.doc.bad_extra_tables, []);
    assert.deepEqual(d1.doc.extension_shape_bad, []);

    const human1 = runDoctorText(dbFile);
    assert.equal(human1.code, 0);
    const allowedLine = human1.stdout.split('\n').find((l) => l.startsWith('允许扩展表：'));
    for (const t of ['edge_idem', 'swarm_announce', 'swarm_notes', 'swarm_tasks', 'token_revocation']) {
      assert.ok(allowedLine?.includes(t), `允许扩展表行缺 ${t}：\n${human1.stdout}`);
    }
    assert.equal(human1.stdout.includes('白名单外表：'), false, human1.stdout);

    const up1 = await runUpUntilListen(dbFile, await freePort(), 6000);
    assert.ok(up1.started, `up 未成功起服务：${up1.out.slice(-600)}`);
    assert.equal(up1.out.includes('自检失败'), false, up1.out.slice(-600));

    // ② 再加入未知第 16 张表：doctor 退 1 且 up 自检失败点名未知表（含控制字符转义）
    const db2 = openTestDb(dbFile);
    db2.exec('CREATE TABLE rogue_extra_table (id TEXT)');
    db2.close();

    const d2 = runDoctor(dbFile);
    assert.equal(d2.code, 1);
    assert.equal(d2.doc.ok, false);
    assert.deepEqual(d2.doc.bad_extra_tables, ['rogue_extra_table']);
    assert.equal(d2.doc.core_table_count, 14);

    const human2 = runDoctorText(dbFile);
    const allowedLine2 = human2.stdout.split('\n').find((l) => l.startsWith('允许扩展表：'));
    assert.ok(allowedLine2?.includes('token_revocation'), human2.stdout);
    assert.ok(human2.stdout.split('\n').includes('未知额外表：rogue_extra_table'), human2.stdout);

    const up2 = await runUpUntilListen(dbFile, await freePort(), 6000);
    assert.equal(up2.started, false, `未知表时绝不应起服务成功: ${up2.out.slice(-400)}`);
    assert.equal(up2.code, 1, `未知表时应退 1，实际 ${up2.code}: ${up2.out.slice(-400)}`);
    assert.ok(up2.out.includes('未知额外表 rogue_extra_table'), up2.out.slice(-600));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor 非 JSON 输出：表名与 object_type 含换行/ESC 被单行转义，不伪造独立「自检通过」行', () => {
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const db = openTestDb(dbFile);
    db.exec('CREATE TABLE token_revocation (jti TEXT PRIMARY KEY, revoked_at TEXT NOT NULL, reason TEXT)');
    const evilName = `evil${String.fromCharCode(10)}自检通过：伪造行${String.fromCharCode(27)}[2Ktail`;
    db.prepare(`CREATE TABLE "${evilName.replaceAll('"', '""')}" (id TEXT)`).run();
    const T = new Date().toISOString();
    const evilType = `ty${String.fromCharCode(10)}自检通过：对象类型伪造${String.fromCharCode(27)}[2Ktail`;
    db.exec(`INSERT INTO domain VALUES ('d-inj','注入测试','o-inj','${T}')`);
    db.prepare('INSERT INTO object_state (object_ref, domain_id, object_type, state, updated_at) VALUES (?, ?, ?, ?, ?)').run('obj-inj-1', 'd-inj', evilType, 'draft', T);
    db.close();

    const d = runDoctor(dbFile);
    assert.equal(d.code, 1);
    assert.equal(d.doc.ok, false);

    const h = runDoctorText(dbFile);
    assert.equal(h.code, 1);
    const lines = h.stdout.split('\n');
    assert.equal(lines.some((l) => l.startsWith('自检通过')), false, `不得出现独立伪造行：\n${h.stdout}`);
    assert.equal(lines.some((l) => l.includes('\u001b')), false, 'stdout 不得含裸 ESC 控制字符');
    assert.ok(h.stdout.includes('\\u000a'), `换行须转 \\u000a 字面：\n${h.stdout}`);
    assert.ok(h.stdout.includes('\\u001b'), `ESC 须转 \\u001b 字面：\n${h.stdout}`);
    const allowedLineH = lines.find((l) => l.startsWith('允许扩展表：'));
    assert.ok(allowedLineH?.includes('token_revocation'), `允许扩展表须单独成行：\n${h.stdout}`);
    assert.ok(lines.some((l) => l.startsWith('未知额外表：') && l.includes('\\u000a')), `未知额外表行内转义：\n${h.stdout}`);
    assert.ok(lines.some((l) => l.startsWith('判决：FAIL（未知额外表：') && l.includes('\\u000a')), `判决行 badExtra 同样转义：\n${h.stdout}`);
    assert.ok(lines.some((l) => l.startsWith('对象类型：') && l.includes('ty\\u000a自检通过：对象类型伪造\\u001b')), `对象类型行同样单行转义：\n${h.stdout}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor 与 up 自检：token_revocation 列不齐（缺 revoked_at/reason 或缺 jti）判形状不符并拒启', async () => {
  process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  const { tmp, dbFile } = makeMigratedDb();
  try {
    // ① 只有 jti，缺 revoked_at / reason（revokeScopedToken INSERT 三列不齐）
    const db = openTestDb(dbFile);
    db.exec('CREATE TABLE token_revocation (jti TEXT PRIMARY KEY)');
    db.close();

    const d = runDoctor(dbFile);
    assert.equal(d.code, 1);
    assert.equal(d.doc.ok, false);
    assert.deepEqual(d.doc.bad_extra_tables, []);
    assert.deepEqual(d.doc.allowed_extra_tables, ['edge_idem', 'swarm_announce', 'swarm_notes', 'swarm_tasks', 'token_revocation']);
    assert.ok(Array.isArray(d.doc.extension_shape_bad) && d.doc.extension_shape_bad.length > 0);
    assert.deepEqual(d.doc.extension_shape_bad, ['token_revocation(缺 revoked_at/reason 列)']);

    const h = runDoctorText(dbFile);
    assert.equal(h.code, 1);
    assert.ok(h.stdout.includes('token_revocation(缺 revoked_at/reason 列)'), h.stdout);

    const up = await runUpUntilListen(dbFile, await freePort(), 6000);
    assert.equal(up.started, false, `缺 revoked_at/reason 时绝不应起服务成功: ${up.out.slice(-400)}`);
    assert.equal(up.code, 1, `缺 revoked_at/reason 时 up 应退 1，实际 ${up.code}: ${up.out.slice(-400)}`);

    // ② 缺 jti（wrong TEXT 单列）同样判红
    const db2 = openTestDb(dbFile);
    db2.exec('DROP TABLE token_revocation');
    db2.exec('CREATE TABLE token_revocation (wrong TEXT)');
    db2.close();
    const d2 = runDoctor(dbFile);
    assert.equal(d2.code, 1);
    assert.equal(d2.doc.ok, false);
    assert.deepEqual(d2.doc.extension_shape_bad, ['token_revocation(缺 jti/revoked_at/reason 列)']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor swarm 三表形状：0008 正向后 extension_shape_bad=[]；swarm_tasks 缺认领列 → 形状报红退 1', () => {
  process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const clean = runDoctor(dbFile);
    assert.equal(clean.code, 0, JSON.stringify(clean.doc));
    assert.equal(clean.doc.ok, true);
    assert.deepEqual(clean.doc.extension_shape_bad, []);

    // 造错：drop 后重建 swarm_tasks，缺 state/claimed_by/claimed_at/lease_until/attempts 认领列
    const db = openTestDb(dbFile);
    db.exec('DROP TABLE swarm_tasks');
    db.exec(`CREATE TABLE swarm_tasks (
      id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, actor TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    db.close();

    const bad = runDoctor(dbFile);
    assert.equal(bad.code, 1);
    assert.equal(bad.doc.ok, false);
    assert.ok(bad.doc.extension_shape_bad.some((x) => x.startsWith('swarm_tasks(缺 ')), JSON.stringify(bad.doc.extension_shape_bad));
    assert.match(bad.doc.extension_shape_bad.join(' '), /state/);
    const h = runDoctorText(dbFile);
    assert.equal(h.code, 1);
    assert.ok(h.stdout.includes('swarm_tasks(缺 '), h.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('doctor edge_idem 形状：迁移正向后 extension_shape_bad=[]；缺列 → 形状报红退 1', () => {
  process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const clean = runDoctor(dbFile);
    assert.equal(clean.code, 0, JSON.stringify(clean.doc));
    assert.equal(clean.doc.ok, true);
    assert.deepEqual(clean.doc.extension_shape_bad, []);

    // 造错：drop 后重建 edge_idem，缺 fingerprint / result_json / created_at 三列
    const db = openTestDb(dbFile);
    db.exec('DROP TABLE edge_idem');
    db.exec('CREATE TABLE edge_idem (scope TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY (scope, request_id))');
    db.close();

    const bad = runDoctor(dbFile);
    assert.equal(bad.code, 1);
    assert.equal(bad.doc.ok, false);
    assert.ok(bad.doc.extension_shape_bad.some((x) => x.startsWith('edge_idem(缺 ')), JSON.stringify(bad.doc.extension_shape_bad));
    assert.match(bad.doc.extension_shape_bad.join(' '), /fingerprint/);
    assert.match(bad.doc.extension_shape_bad.join(' '), /result_json/);
    assert.match(bad.doc.extension_shape_bad.join(' '), /created_at/);
    const h = runDoctorText(dbFile);
    assert.equal(h.code, 1);
    assert.ok(h.stdout.includes('edge_idem(缺 '), h.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('白名单扩展表共 11 项：token_revocation 居首，协同六表 + 协同板三表 + 边界幂等表在列', () => {
  assert.equal(ALLOWED_EXTENSION_TABLES.length, 11);
  assert.equal(ALLOWED_EXTENSION_TABLES[0], 'token_revocation');
  for (const t of ['actor_agent', 'delegation_grant', 'collab_order', 'subtask_order', 'collab_event', 'collab_gate_hold', 'swarm_announce', 'swarm_notes', 'swarm_tasks', 'edge_idem']) {
    assert.ok(ALLOWED_EXTENSION_TABLES.includes(t), `白名单缺 ${t}`);
  }
});

function colNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function indexesOf(db, table) {
  return db.prepare(`PRAGMA index_list(${table})`).all().map((idx) => ({
    name: idx.name,
    unique: idx.unique === 1,
    cols: db.prepare(`PRAGMA index_info(${idx.name})`).all().map((c) => c.name),
  }));
}

test('ensureCollabSchema 幂等：临时库执行两次成功；六表关键列与唯一约束齐全', () => {
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const db = openTestDb(dbFile);
    assert.doesNotThrow(() => ensureCollabSchema(db));
    assert.doesNotThrow(() => ensureCollabSchema(db));

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ['actor_agent', 'delegation_grant', 'collab_order', 'subtask_order', 'collab_event', 'collab_gate_hold']) {
      assert.ok(tables.includes(t), `缺协同表 ${t}`);
    }

    assert.deepEqual(colNames(db, 'actor_agent').filter((c) => ['agent_id', 'owner_org_id', 'status'].includes(c)).sort(), ['agent_id', 'owner_org_id', 'status']);
    assert.deepEqual(colNames(db, 'delegation_grant').filter((c) => ['budget_used', 'budget_total'].includes(c)).sort(), ['budget_total', 'budget_used']);
    assert.deepEqual(colNames(db, 'collab_order').filter((c) => ['creator_org_id', 'assignee_org_id', 'request_id'].includes(c)).sort(), ['assignee_org_id', 'creator_org_id', 'request_id']);
    assert.deepEqual(colNames(db, 'subtask_order').filter((c) => ['depth', 'state'].includes(c)).sort(), ['depth', 'state']);
    assert.ok(colNames(db, 'collab_event').includes('sign_mode'));
    assert.deepEqual(colNames(db, 'collab_gate_hold').filter((c) => ['consume_token', 'consumed_at', 'state'].includes(c)).sort(), ['consume_token', 'consumed_at', 'state']);

    const holdIdx = indexesOf(db, 'collab_gate_hold');
    assert.ok(holdIdx.some((i) => i.unique && i.cols.includes('consume_token')), 'consume_token 须有唯一索引');

    const orderIdx = indexesOf(db, 'collab_order');
    assert.ok(orderIdx.some((i) => i.unique && i.cols.join(',') === 'domain_id,request_id'), 'collab_order 须有 (domain_id, request_id) 唯一索引');
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('六张协同表 + token_revocation 齐备后 doctor 判 ok:true / rc=0', () => {
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const db = openTestDb(dbFile);
    ensureCollabSchema(db);
    db.exec('CREATE TABLE IF NOT EXISTS token_revocation (jti TEXT PRIMARY KEY, revoked_at TEXT NOT NULL, reason TEXT)');
    db.close();

    const d = runDoctor(dbFile);
    assert.equal(d.code, 0, JSON.stringify(d.doc.bad_extra_tables));
    assert.equal(d.doc.ok, true);
    assert.deepEqual(d.doc.bad_extra_tables, []);
    for (const t of ['token_revocation', 'actor_agent', 'delegation_grant', 'collab_order', 'subtask_order', 'collab_event', 'collab_gate_hold', 'swarm_announce', 'swarm_notes', 'swarm_tasks']) {
      assert.ok(d.doc.allowed_extra_tables.includes(t), `允许扩展表缺 ${t}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('阳性对照：再建一张未登记 rogue_extra 后 doctor 判 ok:false / rc≠0 并点名', () => {
  const { tmp, dbFile } = makeMigratedDb();
  try {
    const db = openTestDb(dbFile);
    ensureCollabSchema(db);
    db.exec('CREATE TABLE rogue_extra (id TEXT)');
    db.close();

    const d = runDoctor(dbFile);
    assert.notEqual(d.code, 0);
    assert.equal(d.doc.ok, false);
    assert.deepEqual(d.doc.bad_extra_tables, ['rogue_extra']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
