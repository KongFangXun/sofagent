// apps/console/test/ontology-meta.test.mjs · RP28-P1：ontology-meta 纯函数（digest 稳定性/单值口径）+ GET /v1/ontology/meta 路由（t3 + object:read）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

const {
  ONTOLOGY_DIGEST_ALG, OntologyMetaError, canonicalJson, ontologyDigest, metaFromRaw, readOntologyMeta, ontologyMetaMatches, metaFromOntology,
} = await import('../src/ontology-meta.mjs');
const { buildOntology, loadOntology } = await import('../../bridge/src/ontology.mjs');
const { openDb } = await import('../../bridge/src/lib.mjs');
const { issueScopedToken } = await import('../../bridge/src/identity.mjs');
const { createConsoleServer } = await import('../src/server.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-ontology-meta-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const RAW = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['draft', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['draft'], to_state: 'assigned', sign: false, when: '改派', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign', sign: false, when: '提交', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: '签收', to: { bots: [], orgs: [] } },
  ],
  transitions: [{ action_id: 'reroute', from: 'draft', to: 'assigned' }, { action_id: 'submit', from: 'assigned', to: 'pending_sign' }, { action_id: 'approve', from: 'pending_sign', to: 'closed' }],
  reject_reasons: ['SIGNER_REJECTED'],
};

test('digest 稳定性：空白/键序无关，值/数组序/键名相关；固定单值算法（sha256-canonical-json-v1）', () => {
  assert.equal(ONTOLOGY_DIGEST_ALG, 'sha256-canonical-json-v1');
  const d0 = ontologyDigest(RAW);
  assert.match(d0, /^sha256:[0-9a-f]{64}$/);
  // 键序/空白无关：重新以逆序键、带缩进的文本解析 → 同 digest
  const reordered = JSON.stringify(JSON.parse(JSON.stringify(RAW)), (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().reverse().map((kk) => [kk, v[kk]])) : v), 4);
  assert.equal(ontologyDigest(JSON.parse(reordered)), d0);
  assert.equal(ontologyDigest(JSON.parse(JSON.stringify(RAW))), d0, '确定性：同内容两次同值');
  // 数组顺序有关
  const reorderedArr = { ...RAW, reject_reasons: [...RAW.reject_reasons].reverse().concat(['X']) };
  assert.notEqual(ontologyDigest(reorderedArr), d0);
  // 值变化有关
  assert.notEqual(ontologyDigest({ ...RAW, schema_version: 2 }), d0);
  // 嵌套值变化有关
  const deep = JSON.parse(JSON.stringify(RAW)); deep.actions[0].when = '改派2';
  assert.notEqual(ontologyDigest(deep), d0);
  // 键名变化有关
  assert.notEqual(ontologyDigest({ ...RAW, extra: true }), d0);
  // canonicalJson：键排序 + 无空白 + 数组保序 + 字面量
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 'x', c: null }] }), '{"a":[2,{"c":null,"d":"x"}],"b":1}');
  assert.equal(canonicalJson({ s: '中\n"\\' }), '{"s":"中\\n\\"\\\\"}');
  assert.throws(() => canonicalJson({ n: Number.NaN }), (e) => e instanceof OntologyMetaError && e.code === 'ONTOLOGY_INVALID');
  assert.throws(() => ontologyDigest({ u: undefined }), (e) => e.code === 'ONTOLOGY_INVALID');
});

test('readOntologyMeta/metaFromRaw：文件读取、object_ids、updated_at 口径与坏输入 fail-closed', () => {
  const file = path.join(tmp, 'export.json');
  fs.writeFileSync(file, JSON.stringify(RAW, null, 2));
  const m = readOntologyMeta(file);
  assert.equal(m.digest, ontologyDigest(RAW));
  assert.equal(m.digest_alg, ONTOLOGY_DIGEST_ALG);
  assert.deepEqual(m.object_ids, ['ticket']);
  assert.ok(typeof m.updated_at === 'string' && !Number.isNaN(Date.parse(m.updated_at)), 'updated_at 为可解析时间（缺省取文件 mtime）');
  // raw.updated_at 优先
  assert.equal(metaFromRaw({ ...RAW, updated_at: '2026-12-31T00:00:00Z' }, { updatedAt: 'x' }).updated_at, '2026-12-31T00:00:00Z');
  // 同内容不同缩进/键序文件 → 同 digest（跨端同法）
  const file2 = path.join(tmp, 'export2.json');
  fs.writeFileSync(file2, JSON.stringify(RAW));
  assert.equal(readOntologyMeta(file2).digest, m.digest);
  // 坏输入
  assert.throws(() => readOntologyMeta(path.join(tmp, 'nope.json')), (e) => e.code === 'ONTOLOGY_NOT_FOUND');
  fs.writeFileSync(path.join(tmp, 'bad.json'), '{broken');
  assert.throws(() => readOntologyMeta(path.join(tmp, 'bad.json')), (e) => e.code === 'ONTOLOGY_INVALID');
  fs.writeFileSync(path.join(tmp, 'noid.json'), JSON.stringify({ objects: [{ name: 'x' }] }));
  assert.throws(() => readOntologyMeta(path.join(tmp, 'noid.json')), (e) => e.code === 'ONTOLOGY_INVALID');
  assert.throws(() => metaFromRaw({ objects: [] }), (e) => e.code === 'ONTOLOGY_INVALID');
});

test('ontologyMetaMatches：单值判据（alg 必同、digest 必同、object_ids 同序）；metaFromOntology 非文件源不同 alg 不误配', () => {
  const a = metaFromRaw(RAW);
  assert.equal(ontologyMetaMatches(a, { ...a }), true);
  assert.equal(ontologyMetaMatches(a, { ...a, digest: 'sha256:' + '0'.repeat(64) }), false, 'digest 不同 → false');
  assert.equal(ontologyMetaMatches(a, { ...a, digest_alg: 'sha256-runtime-json-v1' }), false, 'alg 不同 → false');
  assert.equal(ontologyMetaMatches(a, { ...a, object_ids: ['other'] }), false, 'object_ids 不同 → false');
  assert.equal(ontologyMetaMatches(a, { ...a, object_ids: null }), false, '一方 object_ids 非数组 → false（收紧）');
  assert.equal(ontologyMetaMatches(a, { ...a, object_ids: 'ticket' }), false, '一方 object_ids 为字符串 → false（收紧）');
  assert.equal(ontologyMetaMatches({ ...a, object_ids: undefined }, { ...a }), false, '一方缺 object_ids → false（收紧）');
  assert.equal(ontologyMetaMatches(a, { digest: 'sha256:' + 'A'.repeat(64) }), false, '非规范（大写）digest → false');
  assert.equal(ontologyMetaMatches(a, null), false);
  assert.equal(ontologyMetaMatches(null, a), false);
  assert.equal(ontologyMetaMatches({ ...a, digest: 'not-a-digest' }, { ...a, digest: 'not-a-digest' }), false);
  // 文件装载的 ontology：meta 与文件读取逐字一致（Console 路由用的就是这份）
  const file = path.join(tmp, 'export.json');
  const ontFile = loadOntology(file);
  const mf = metaFromOntology(ontFile);
  assert.deepEqual({ digest: mf.digest, digest_alg: mf.digest_alg, object_ids: mf.object_ids }, {
    digest: readOntologyMeta(file).digest, digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: ['ticket'],
  });
  // 内联 buildOntology（源不是文件）：明确不同 alg，桥拿它比对必判不一致（不误配）
  const ontInline = buildOntology(RAW, '<inline>');
  const mi = metaFromOntology(ontInline);
  assert.equal(mi.digest_alg, 'sha256-runtime-json-v1');
  assert.equal(ontologyMetaMatches(mf, mi), false);
  assert.equal(metaFromOntology(null), null);
});

test('GET /v1/ontology/meta：t3 + object:read 才放行；无票 401、缺 scope 403、POST 403、无本体 503；响应不回路径/令牌', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'srv-'));
  const dbFile = path.join(dir, 'console.db');
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, env: process.env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const exportFile = path.join(dir, 'export.json');
  const db = openDb(dbFile);
  const ontology = loadOntology(exportFile);
  const srv = createConsoleServer({ db, ontology });
  const srvNoOnto = createConsoleServer({ db, ontology: null });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await new Promise((r) => srvNoOnto.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const baseNo = `http://127.0.0.1:${srvNoOnto.address().port}`;
  const tokRead = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] }).token;
  const tokNoScope = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['todo:read'] }).token;
  const call = async (method, p, token, at = base) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await fetch(at + p, { method, headers, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  try {
    // 无票 401
    const no = await call('GET', '/v1/ontology/meta');
    assert.equal(no.status, 401);
    // 缺 scope（有票但无 object:read）403
    const ns = await call('GET', '/v1/ontology/meta', tokNoScope);
    assert.equal(ns.status, 403);
    assert.equal(JSON.parse(ns.text).error.code, 'PERMISSION_DENIED');
    // 放行 200：{ digest, digest_alg, object_ids, updated_at }
    const ok = await call('GET', '/v1/ontology/meta', tokRead);
    assert.equal(ok.status, 200, ok.text);
    const body = JSON.parse(ok.text);
    assert.deepEqual(Object.keys(body).sort(), ['digest', 'digest_alg', 'object_ids', 'ok', 'updated_at']);
    const expect = readOntologyMeta(exportFile);
    assert.equal(body.ok, true);
    assert.equal(body.digest, expect.digest);
    assert.equal(body.digest_alg, ONTOLOGY_DIGEST_ALG);
    assert.deepEqual(body.object_ids, ['ticket']);
    assert.equal(typeof body.updated_at, 'string');
    // 不泄（A8）：不回令牌、不回内部路径（tmp 目录 / export.json 字面量）、不回源字段
    assert.ok(!ok.text.includes(tokRead), '响应不得含令牌');
    assert.ok(!ok.text.includes(dir), '响应不得含内部路径');
    assert.ok(!ok.text.includes('export.json'));
    assert.ok(!('source' in body) && !('file' in body) && !('path' in body));
    // 只读口：POST 同路径被 t3 scope 白名单拒（未映射 → 403 PERMISSION_DENIED）
    const post = await call('POST', '/v1/ontology/meta', tokRead);
    assert.equal(post.status, 403);
    assert.equal(JSON.parse(post.text).error.code, 'PERMISSION_DENIED');
    // 本体未装载 → 503 ONTOLOGY_NOT_SET（桥侧据此 fail-closed）
    const noOnto = await call('GET', '/v1/ontology/meta', tokRead, baseNo);
    assert.equal(noOnto.status, 503);
    assert.equal(JSON.parse(noOnto.text).error.code, 'ONTOLOGY_NOT_SET');
  } finally {
    for (const s of [srv, srvNoOnto]) { await new Promise((r) => s.close(r)); s.closeAllConnections?.(); }
    try { db.close(); } catch { /* closed */ }
  }
});
