// apps/channel-dsh/test/bridge-ontology-digest.test.mjs · RP28-P1 桥本体版本一致（HTTP-on 每轮校验本地 ontology digest == 中心 GET /v1/ontology/meta）
// A6：match 放行 / mismatch 拒写四账·任务·卡并 stage ontology_mismatch（日志 ONTOLOGY_DIGEST_MISMATCH、不推进）/ off 不校验逐字不变
// A7：fail-closed 变体（中心抛错/null/alg 不符/object_ids 不符；本地不可读/不一致）+ 真实 server+client 端到端 match/mismatch
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
delete process.env.STATION_BRIDGE_HTTP;
delete process.env.SOFAGENT_SEAL_BIN;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-ontology-digest-'));
// s1a task-writer 桩（不入仓；只落临时 S1A_HOME/s1a.db）：off 原直连与 HTTP-on 服务端任务口共用
const stub = path.join(tmp, 'task-writer-stub.cjs');
fs.writeFileSync(stub, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  db.exec(\`CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL, trigger_id TEXT NOT NULL, result TEXT,
    payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, owner, idempotency_key))\`);
  return db;
}
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const ex = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (ex) return { id: ex.id, inserted: false };
    const id = 'ULID_ONT_' + String(++seq).padStart(4, '0');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, null, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; } finally { db.close(); }
};
exports.setResult = function (id, result, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; } finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stub;

const { openDb } = await import('../../bridge/src/lib.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
const { createConsoleServer } = await import('../../console/src/server.mjs');
const { createConsoleHttpClient } = await import('../src/console-http-client.mjs');
const { syncTicket } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { readOntologyMeta, ONTOLOGY_DIGEST_ALG } = await import('../../console/src/ontology-meta.mjs');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
// 门控放行桩（同 ledger-bridge.test 口径）；仅影响本测试进程
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });

const SCOPES = ['object:read', 'object:create', 'handoff:write', 'todo:read', 'task:write', 'task:read'];
const TICKET = { id: 'rp28-match', title: 'RP28 本体一致', mandate: { actor: { source: 'manual', id: 'u1' } }, execution: { directory: '/work/rp28-match' } };
const ENDED = { ...TICKET, ended: { by: 'executor', outcome: 'completed' }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'RP28_READY' } }] };

function mkServerEnv(name) {
  const dir = fs.mkdtempSync(path.join(tmp, name + '-'));
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const dbFile = path.join(dir, 'console.db');
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile);
  db.exec("INSERT OR IGNORE INTO role_grant VALUES ('o1','d1','signer','2026-12-30T00:00:00Z','admin',NULL)");
  db.prepare("INSERT OR IGNORE INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at) VALUES ('manual','o1-worker','d1','o1','2026-12-30T00:00:00Z',NULL)").run();
  const exportFile = path.join(dir, 'export.json');
  return { dir, s1aHome, db, dbFile, exportFile, ontology: loadOntology(exportFile) };
}
const counts = (db) => ({
  object_state: db.prepare('SELECT count(*) n FROM object_state').get().n,
  handoff_record: db.prepare('SELECT count(*) n FROM handoff_record').get().n,
  task_link: db.prepare('SELECT count(*) n FROM task_link').get().n,
  approval: db.prepare('SELECT count(*) n FROM approval').get().n,
});

test('A6-off：STATION_BRIDGE_HTTP 未设 → 不校验、不调 getOntologyMeta（注入 client 0 调用）；本地 ontology 与中心不同也照原直连落账（逐字不变）', async () => {
  const env = mkServerEnv('off');
  try {
    const calls = [];
    const spy = new Proxy({}, { get: (t, k) => async () => { calls.push(String(k)); return { ok: false, error: { code: 'MUST_NOT_CALL' } }; } });
    // 本地与中心内容不同的本体源：off 路径绝不读 digest、绝不比较
    const raw = JSON.parse(fs.readFileSync(env.exportFile, 'utf8'));
    raw.generated_from = 'OFF-LOCAL-OTHER';
    const otherFile = path.join(env.dir, 'other-export.json');
    fs.writeFileSync(otherFile, JSON.stringify(raw));
    assert.notEqual(readOntologyMeta(otherFile).digest, readOntologyMeta(env.exportFile).digest);
    const run = (t) => syncTicket(t, {
      httpClient: spy, ontology: loadOntology(otherFile), skipCard: true, s1aHome: env.s1aHome,
      s1aEnv: { ...process.env, S1A_HOME: env.s1aHome },
      cfg: { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: env.dbFile, ontology: otherFile },
    });
    const r1 = await run(TICKET);
    assert.equal(r1.stage, 'dispatched', JSON.stringify(r1));
    const r2 = await run(ENDED);
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
    assert.equal(r2.main_state, 'pending_sign');
    assert.equal(calls.length, 0, 'off：注入的 HTTP client（含 getOntologyMeta）0 调用');
    assert.equal(env.db.prepare('SELECT count(*) n FROM handoff_record WHERE object_ref = ?').get('/work/rp28-match').n, 2, 'off 原直连落账 2 条');
    assert.equal(env.db.prepare('SELECT state FROM object_state WHERE object_ref = ?').get('/work/rp28-match').state, 'pending_sign');
    assert.equal(env.db.prepare('SELECT outcome FROM approval WHERE target_id = ?').get(r2.task_id).outcome, null);
  } finally { env.db.close(); }
});

test('A6-match：HTTP-on 真实 server + 真 client（不注入 ontology，cfg.ontology 现读）：每轮先 GET /v1/ontology/meta 核对一致 → 正常推进（两轮各核 1 次）', async () => {
  const env = mkServerEnv('match');
  let srv = null;
  try {
    const db = env.db;
    const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: SCOPES }).token;
    const o1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'o1-worker', scope: SCOPES }).token;
    srv = createConsoleServer({ db, ontology: env.ontology, s1aHome: env.s1aHome });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const calls = [];
    const countingFetch = (url, init) => { calls.push(`${init.method} ${new URL(url).pathname}`); return globalThis.fetch(url, init); };
    const client = createConsoleHttpClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: u1Tok, botToken: o1Tok, fetch: countingFetch });
    assert.equal(typeof client.getOntologyMeta, 'function', '真实 client 恒带 getOntologyMeta（生产路径必校验）');
    const cfg = { statePath: path.join(env.dir, 'state.json'), domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: path.join(env.dir, 'missing-console.db'), ontology: env.exportFile };
    const run = (t) => syncTicket(t, { httpClient: client, skipCard: true, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg });
    const r1 = await run(TICKET);
    assert.equal(r1.stage, 'dispatched', JSON.stringify(r1));
    assert.equal(r1.main_state, 'assigned');
    assert.equal(calls[0], 'GET /v1/ontology/meta', '校验先于任何身份/写入调用');
    assert.equal(calls.filter((c) => c === 'GET /v1/ontology/meta').length, 1, '首轮核 1 次');
    const r2 = await run(ENDED);
    assert.equal(r2.stage, 'submitted', JSON.stringify(r2));
    assert.equal(r2.main_state, 'pending_sign');
    assert.equal(calls.filter((c) => c === 'GET /v1/ontology/meta').length, 2, '每轮各核 1 次（不缓存首轮结果）');
    // 正常落账：四账 + s1a 任务 + 未决审批
    assert.equal(db.prepare('SELECT count(*) n FROM handoff_record WHERE object_ref = ?').get('/work/rp28-match').n, 2);
    assert.equal(db.prepare('SELECT state FROM object_state WHERE object_ref = ?').get('/work/rp28-match').state, 'pending_sign');
    assert.equal(db.prepare('SELECT outcome, signer_org_id FROM approval WHERE target_id = ?').get(r2.task_id).outcome, null);
    const s1a = new DatabaseSync(path.join(env.s1aHome, 's1a.db'), { readOnly: true });
    try { assert.equal(s1a.prepare('SELECT status FROM tasks WHERE idempotency_key = ?').get('dsh:rp28-match').status, 'awaiting_human'); } finally { s1a.close(); }
  } finally {
    if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
    env.db.close();
  }
});

test('A6-mismatch：HTTP-on 真实 server + 真 client，本地 ontology 文件与中心不同版本 → 不写四账/任务/卡、日志 ONTOLOGY_DIGEST_MISMATCH、stage ontology_mismatch、不推进；每轮重核', async () => {
  const env = mkServerEnv('mismatch');
  let srv = null;
  try {
    const db = env.db;
    const u1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: SCOPES }).token;
    const o1Tok = issueScopedToken(db, { im_source: 'manual', im_userid: 'o1-worker', scope: SCOPES }).token;
    srv = createConsoleServer({ db, ontology: env.ontology, s1aHome: env.s1aHome });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    // 本地 ontology 文件：与中心同一份 seed fixture 但内容不同（合法 JSON、object_ids 同序，仅本体内容不同）
    const localFile = path.join(env.dir, 'local-export.json');
    const raw = JSON.parse(fs.readFileSync(env.exportFile, 'utf8'));
    raw.generated_from = 'LOCAL-COPY-RP28（与中心不同版本）';
    fs.writeFileSync(localFile, JSON.stringify(raw, null, 2));
    const localMeta = readOntologyMeta(localFile);
    const centerMeta = readOntologyMeta(env.exportFile);
    assert.notEqual(localMeta.digest, centerMeta.digest);
    const calls = [];
    const countingFetch = (url, init) => { calls.push(`${init.method} ${new URL(url).pathname}`); return globalThis.fetch(url, init); };
    const client = createConsoleHttpClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: u1Tok, botToken: o1Tok, fetch: countingFetch });
    const statePath = path.join(env.dir, 'state.json');
    const T = { ...TICKET, id: 'rp28-mismatch', execution: { directory: '/work/rp28-mismatch' } };
    const cfg = { statePath, domainId: 'd1', s1aHome: env.s1aHome, objectType: 'ticket', consoleDb: path.join(env.dir, 'missing-console.db'), ontology: localFile };
    const before = counts(db);
    const logs = [];
    const origErr = console.error;
    console.error = (...a) => { logs.push(a.map((x) => String(x)).join(' ')); };
    let r1; let r2;
    try {
      r1 = await syncTicket(T, { httpClient: client, skipCard: true, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg });
      r2 = await syncTicket(T, { httpClient: client, skipCard: true, s1aHome: env.s1aHome, s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1' }, cfg });
    } finally { console.error = origErr; }
    for (const r of [r1, r2]) {
      assert.equal(r.stage, 'ontology_mismatch', JSON.stringify(r));
      assert.equal(r.code, 'ONTOLOGY_DIGEST_MISMATCH');
      assert.equal(r.ticket, 'rp28-mismatch');
      assert.equal(r.session_id, 'worker-rp28-mismatch');
      assert.equal(r.local_digest, localMeta.digest);
      assert.equal(r.center_digest, centerMeta.digest);
      assert.equal(r.cause, 'DIGEST_MISMATCH');
      assert.ok(!r.reason.includes(env.dir) && !JSON.stringify(r).includes(u1Tok), '回执不带内部路径/令牌');
    }
    // 日志：每轮一条 ONTOLOGY_DIGEST_MISMATCH（带 ticket 与两侧短 digest；不带令牌/路径）
    const misLogs = logs.filter((l) => l.includes('ONTOLOGY_DIGEST_MISMATCH'));
    assert.equal(misLogs.length, 2, JSON.stringify(logs));
    assert.ok(misLogs.every((l) => l.includes('rp28-mismatch') && !l.includes(u1Tok) && !l.includes(env.dir)));
    // 每轮只发 1 次中心 meta GET；身份/写口/任务/卡 0 调用（不读不写）
    assert.deepEqual(calls, ['GET /v1/ontology/meta', 'GET /v1/ontology/meta']);
    // 四账零新增；s1a 未建库/未建任务；桥游标未落盘（不推进）
    assert.deepEqual(counts(db), before, '四账计数与运行前逐项相等（零写入）');
    assert.equal(fs.existsSync(path.join(env.s1aHome, 's1a.db')), false, 's1a 未建库未建任务');
    assert.equal(fs.existsSync(statePath), false, '桥游标未落盘');
  } finally {
    if (srv) { await new Promise((r) => srv.close(r)); srv.closeAllConnections?.(); }
    env.db.close();
  }
});

test('A7 fail-closed 变体：中心不可核（抛错/null/alg 不符/object_ids 不符）或本地不可读/不一致 → ontology_mismatch 且零后续调用；两侧一致 → 放行进入后续流程', async () => {
  const env = mkServerEnv('variants');
  try {
    const goodFile = env.exportFile;
    const good = readOntologyMeta(goodFile);
    assert.equal(good.digest_alg, ONTOLOGY_DIGEST_ALG);
    // 本地篡改文件：合法 JSON、同 object_ids 顺序，仅本体内容不同
    const badFile = path.join(env.dir, 'bad-local.json');
    const raw = JSON.parse(fs.readFileSync(goodFile, 'utf8'));
    raw.generated_from = 'TAMPERED';
    fs.writeFileSync(badFile, JSON.stringify(raw));
    assert.notEqual(readOntologyMeta(badFile).digest, good.digest);
    const mkClient = (metaImpl) => {
      const calls = [];
      return {
        calls,
        async getOntologyMeta() { calls.push('getOntologyMeta'); return metaImpl(); },
        async readIdentity() { calls.push('readIdentity'); return null; },
        async readRoleGrant() { calls.push('readRoleGrant'); return []; },
        async readOrgNode() { calls.push('readOrgNode'); return null; },
      };
    };
    const T = { ...TICKET, id: 'rp28-variant', execution: { directory: '/work/rp28-variant' } };
    const runV = async (client, ontologyFile) => syncTicket(T, {
      httpClient: client, skipCard: true, s1aHome: env.s1aHome,
      s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1' },
      cfg: { statePath: path.join(env.dir, 'v-state.json'), domainId: 'd1', s1aHome: env.s1aHome, ontology: ontologyFile },
    });
    const origErr = console.error;
    console.error = () => {};
    try {
      const cases = [
        ['中心 digest 不同', () => ({ digest: 'sha256:' + '0'.repeat(64), digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: good.object_ids }), goodFile, 'DIGEST_MISMATCH'],
        ['中心 403/抛错', () => { const e = new Error('denied'); e.code = 'PERMISSION_DENIED'; throw e; }, goodFile, 'PERMISSION_DENIED'],
        ['中心网络错/超时', () => { const e = new Error('down'); e.code = 'CONSOLE_HTTP_UNAVAILABLE'; throw e; }, goodFile, 'CONSOLE_HTTP_UNAVAILABLE'],
        ['中心回 null', () => null, goodFile, 'DIGEST_MISMATCH'],
        ['中心缺 digest 字段', () => ({ digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: good.object_ids }), goodFile, 'DIGEST_MISMATCH'],
        ['中心 alg 不符（如运行态投影）', () => ({ digest: good.digest, digest_alg: 'sha256-runtime-json-v1', object_ids: good.object_ids }), goodFile, 'DIGEST_MISMATCH'],
        ['中心 object_ids 不符', () => ({ digest: good.digest, digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: ['other'] }), goodFile, 'DIGEST_MISMATCH'],
        ['本地文件缺失', () => ({ ...good }), path.join(env.dir, 'no-such-export.json'), 'ONTOLOGY_NOT_FOUND'],
        ['本地内容与中心不一致', () => ({ ...good }), badFile, 'DIGEST_MISMATCH'],
        ['本地坏 JSON', () => ({ ...good }), (() => { const f = path.join(env.dir, 'bad.json'); fs.writeFileSync(f, '{broken'); return f; })(), 'ONTOLOGY_INVALID'],
      ];
      for (const [name, metaImpl, file, cause] of cases) {
        const c = mkClient(metaImpl);
        const r = await runV(c, file);
        assert.equal(r.stage, 'ontology_mismatch', `${name} → ${JSON.stringify(r)}`);
        assert.equal(r.code, 'ONTOLOGY_DIGEST_MISMATCH', name);
        assert.equal(r.cause, cause, name);
        assert.deepEqual(c.calls, ['getOntologyMeta'], `${name}：除中心 meta 校验外零调用（不读身份、不写）`);
      }
      // 一致放行：进入后续流程（mock readIdentity 回 null → 在身份步 rejected_identity，已越过本体校验证）
      const okClient = mkClient(() => ({ ...good }));
      const rOk = await runV(okClient, goodFile);
      assert.equal(rOk.stage, 'rejected_identity', JSON.stringify(rOk));
      assert.deepEqual(okClient.calls.slice(0, 2), ['getOntologyMeta', 'readIdentity'], '匹配后先核 meta 再进入身份读');
      // 第 2 轮收紧（R1①）：未注入 deps.httpClient（生产默认自建 client 路径）必进校验且 fail-closed：
      //   SOFAGENT_API_BASE 指回环不可达端口 → 构造真实 client，调 GET /v1/ontology/meta 网络错 → ontology_mismatch（不因不可核而放行/跳过）
      const rDefault = await syncTicket(T, {
        skipCard: true, s1aHome: env.s1aHome,
        s1aEnv: { ...process.env, S1A_HOME: env.s1aHome, STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: 'http://127.0.0.1:1', SOFAGENT_T3_TOKEN: 't3.RP28.DEFAULT' },
        cfg: { statePath: path.join(env.dir, 'd-state.json'), domainId: 'd1', s1aHome: env.s1aHome, ontology: goodFile },
      });
      assert.equal(rDefault.stage, 'ontology_mismatch', JSON.stringify(rDefault));
      assert.equal(rDefault.code, 'ONTOLOGY_DIGEST_MISMATCH');
      assert.equal(rDefault.cause, 'CONSOLE_HTTP_UNAVAILABLE');
      assert.ok(!fs.existsSync(path.join(env.s1aHome, 's1a.db')), '默认路径不核过不放行：s1a 未建库');
      // 仅显式注入的旧式瘦替身（无 getOntologyMeta）才走兼容不校验分支（既有白名单外租用例口径）
      const legacy = { async readIdentity() { return null; } };
      const rLegacy = await runV(legacy, goodFile);
      assert.equal(rLegacy.stage, 'rejected_identity', JSON.stringify(rLegacy));
    } finally { console.error = origErr; }
  } finally { env.db.close(); }
});
