import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { DatabaseSync } from 'node:sqlite';

// 隔离桩：避免模块顶层 require 生产 s1a task-writer；全程零外部网络、零生产库写入
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-bridge-test-'));
const stubWriter = path.join(stubDir, 'task-writer-stub.cjs');
fs.writeFileSync(stubWriter, `
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
let seq = 0;
function open(env) {
  const db = new DatabaseSync(path.join(env.S1A_HOME, 's1a.db'));
  return db;
}
exports.createTask = function (o) {
  const db = open(o.env);
  try {
    const now = new Date().toISOString();
    const exist = db.prepare('SELECT id FROM tasks WHERE tenant_id=? AND owner=? AND idempotency_key=?').get(o.tenantId, o.owner, o.idempotencyKey);
    if (exist) return { id: exist.id, inserted: false };
    const id = 'ULID_LF_' + String(++seq).padStart(6, '0');
    db.prepare('INSERT INTO tasks (id,tenant_id,owner,idempotency_key,status,domain,trigger_id,payload_digest,acceptance_when,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, o.tenantId, o.owner, o.idempotencyKey, 'pending', o.domain, o.triggerId, o.payloadDigest, o.acceptanceWhen, now, now);
    return { id, inserted: true };
  } finally { db.close(); }
};
exports.transition = function (id, status, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id); return { id, to: status }; }
  finally { db.close(); }
};
exports.setResult = function (id, result, opts) {
  const db = open(opts.env);
  try { db.prepare('UPDATE tasks SET result=?, updated_at=? WHERE id=?').run(JSON.stringify(result), new Date().toISOString(), id); return { id }; }
  finally { db.close(); }
};
`);
process.env.S1A_WRITER_PATH = stubWriter;
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'lf-test-local-secret-0123456789abcdef';
delete process.env.SOFAGENT_SEAL_BIN;
// 确保单测进程本身绝不意外开启真实 Langfuse 上报
delete process.env.STATION_LANGFUSE_ENABLED;

const {
  scrubSecrets, scrubString, isLoopbackLangfuseUrl, isFullSessionAllowed,
  buildBridgeSpans, sendLangfuseBatch, SENT_KEYS_LIMIT,
} = await import('../station/langfuse-bridge.mjs');
const { syncTicket } = await import('../src/ledger-bridge.mjs');
const { ports } = await import('../../bridge/src/ports.mjs');
const { buildOntology } = await import('../../bridge/src/ontology.mjs');
const { backup } = await import('node:sqlite');

const origGateCheck = ports.gate.check;
ports.gate.check = async () => ({ allow: true, code: 'GATE_TEST_PASS', reason: 'unit gate', retryable: false });
const tempDirs = [stubDir];
test.after(() => {
  ports.gate.check = origGateCheck;
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 尽力清理 */ } }
});

const testOntology = buildOntology({
  objects: [{ object_id: 'tech-dev', states: ['misrouted', 'draft', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', from_states: ['misrouted', 'draft'], to_state: 'assigned', sign: false, when: 'reroute', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', from_states: ['assigned', 'draft'], to_state: 'pending_sign', sign: false, when: 'submit', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'reject', from_states: ['pending_sign'], to_state: 'assigned', sign: false, when: 'reject', to: { bots: [], orgs: [] } },
    { action_id: 'approve', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: 'approve', to: { bots: [], orgs: [] } },
  ],
  transitions: [
    { action_id: 'reroute', from: 'draft', to: 'assigned' },
    { action_id: 'submit', from: 'assigned', to: 'pending_sign' },
    { action_id: 'reject', from: 'pending_sign', to: 'assigned' },
    { action_id: 'approve', from: 'pending_sign', to: 'closed' },
  ],
}, 'unit');

async function makeSyncEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-sync-env-'));
  tempDirs.push(dir);
  const s1aHome = path.join(dir, 's1a');
  fs.mkdirSync(s1aHome, { recursive: true });
  const sdb = new DatabaseSync(path.join(s1aHome, 's1a.db'));
  sdb.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, status TEXT NOT NULL, domain TEXT NOT NULL,
    trigger_id TEXT NOT NULL, result TEXT, payload_digest TEXT NOT NULL, acceptance_when TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  sdb.close();
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    INSERT INTO domain VALUES ('d1');
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, retired_at TEXT);
    CREATE TABLE role_grant (org_id TEXT NOT NULL, domain_id TEXT NOT NULL, role TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY (org_id, domain_id, role));
    CREATE TABLE bot_binding (binding_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, bot_id TEXT NOT NULL, owner_org_id TEXT, status TEXT NOT NULL, UNIQUE(domain_id, bot_id));
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (im_source, im_userid));
    CREATE TABLE object_state (object_ref TEXT PRIMARY KEY, domain_id TEXT NOT NULL, object_type TEXT NOT NULL DEFAULT 'tech-dev', state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, holder_kind TEXT, holder_ref TEXT, updated_at TEXT, title TEXT);
    CREATE TABLE handoff_record (receipt_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, task_id TEXT NOT NULL, object_ref TEXT NOT NULL, from_kind TEXT NOT NULL, from_ref TEXT NOT NULL, to_kind TEXT NOT NULL, to_ref TEXT NOT NULL, verdict TEXT NOT NULL, reason_code TEXT, summary TEXT NOT NULL, rule_digest TEXT NOT NULL, version_before INTEGER NOT NULL, version_after INTEGER NOT NULL, state_before TEXT NOT NULL, state_after TEXT NOT NULL, dispatched_at TEXT, ts TEXT NOT NULL, artifacts_json TEXT, UNIQUE(object_ref, version_before));
    CREATE TABLE session_link (dsh_session_id TEXT PRIMARY KEY, domain_id TEXT NOT NULL, binding_id TEXT, cwd TEXT NOT NULL, profile TEXT, started_at TEXT NOT NULL, ended_at TEXT);
    CREATE TABLE task_link (dsh_session_id TEXT PRIMARY KEY REFERENCES session_link(dsh_session_id), domain_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL);
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, domain_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sign', target_kind TEXT NOT NULL DEFAULT 'task', target_id TEXT NOT NULL, signer_org_id TEXT NOT NULL, requested_at TEXT NOT NULL, request_reason TEXT NOT NULL, outcome TEXT, reason_code TEXT, decided_at TEXT, evidence_digest TEXT NOT NULL, version_before INTEGER NOT NULL, UNIQUE(target_kind, target_id, version_before, kind));
    INSERT INTO org_node VALUES ('o1','d1','dept','部门','manual',NULL), ('u1','d1','user','u1','feishu',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer',NULL);
    INSERT INTO bot_binding VALUES ('bb1','d1','b.triage','o1','active');
    INSERT INTO identity VALUES ('feishu','ou_u1','d1','u1',NULL);
  `);
  const consoleFile = path.join(dir, 'console.db');
  await backup(mem, consoleFile);
  mem.close();
  const main = new DatabaseSync(consoleFile);
  return { dir, main, s1aHome, close: () => { try { main.close(); } catch {} } };
}

function ticketOf(id, extra = {}) {
  return {
    id, title: '观测单测票', createdAt: new Date(Date.now() - 60000).toISOString(),
    mandate: { actor: { source: 'feishu', id: 'ou_u1' } },
    artifacts: [{ path: 'deliverables/report.md' }],
    assignments: [{ id: 'a1', state: 'ended', endedAt: '2026-01-01T00:01:00Z', report: { state: 'ready', summary: '摘要含敏感内网路径替换测试', at: '2026-01-01T00:01:00Z' } }],
    ...extra,
  };
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  server.unref();
  return { server, url, close: () => new Promise((r) => {
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => r());
    try { server.closeIdleConnections?.(); } catch {}
  }) };
}

test('scrubSecrets: 私钥/token/KV/IPv4/内网路径与敏感 key 字段全面清洗且不修改原对象', () => {
  const homePrefix = ['/', 'Us', 'ers', '/alice'].join('');
  const fakeGh = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0';
  const fakeSk = 'sk-' + 'x9y8z7w6v5u4t3s2';
  const pem = '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END ' + 'RSA PRIVATE KEY-----';
  const pgp = '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----\nlQINBF...data...\n-----END PGP PRIVATE KEY BLOCK-----';
  const input = {
    authorization: 'Bearer should-be-gone',
    Cookie: 'sid=abc',
    nested: {
      api_key: 'lf-key-value',
      accessToken: 'tok-value',
      password: 'pw',
      secret: { deep: 'anything-under-secret-key-redacted' },
      note: `路径 ${homePrefix}/project/x.mjs 与 /root/src/work/a 和 /etc/sofagent/env，IP 192.168.10.20`,
      text: `token ${fakeGh} 与 ${fakeSk}，API_SECRET=${'s3cr3t'.repeat(6)} ; 普通文本保留`,
      pem, pgp,
    },
    list: [`ghp_${'z'.repeat(18)}`],
  };
  const snap = JSON.stringify(input);
  const out = scrubSecrets(input);
  assert.equal(JSON.stringify(input), snap, '不得修改入参');
  assert.equal(out.authorization, '[REDACTED]');
  assert.equal(out.Cookie, '[REDACTED]');
  assert.equal(out.nested.api_key, '[REDACTED]');
  assert.equal(out.nested.accessToken, '[REDACTED]');
  assert.equal(out.nested.password, '[REDACTED]');
  assert.equal(out.nested.secret, '[REDACTED]');
  const raw = JSON.stringify(out);
  for (const leak of ['should-be-gone', 'sid=abc', 'lf-key-value', 'tok-value', fakeGh, fakeSk, 'MIIEowIBAAKCAQEA', 'lQINBF', '192.168.10.20', '/root/', '/etc/sofagent', homePrefix]) {
    assert.equal(raw.includes(leak), false, `泄漏残留: ${leak}`);
  }
  assert.ok(out.nested.note.includes('[REDACTED_PATH]'));
  assert.ok(out.nested.note.includes('[REDACTED_IP]'));
  assert.ok(raw.includes('普通文本保留'));
});

test('isLoopbackLangfuseUrl 与 sendLangfuseBatch 网络门禁：非回环拒发、未开开关默认零网络', async () => {
  assert.equal(isLoopbackLangfuseUrl('http://127.0.0.1:3000'), true);
  assert.equal(isLoopbackLangfuseUrl('http://localhost:3000'), true);
  assert.equal(isLoopbackLangfuseUrl('https://127.0.0.1:3000'), false);
  assert.equal(isLoopbackLangfuseUrl('http://10.1.2.3:3000'), false);
  assert.equal(isLoopbackLangfuseUrl('http://langfuse.example.com'), false);
  assert.equal(isLoopbackLangfuseUrl('not a url'), false);

  const spans = buildBridgeSpans([{ name: 'gate_verdict', ticketId: 'tk-net', status: 'pass' }], { nowMs: 1000 });
  let fetchCalls = 0;
  const fetchSpy = async () => { fetchCalls++; throw new Error('should not be called'); };

  // 1) 默认未设 STATION_LANGFUSE_ENABLED → 即使给了 key 也不发
  const rOff = await sendLangfuseBatch(spans, {
    env: { LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test' }, fetchImpl: fetchSpy,
  });
  assert.equal(rOff.ok, false);
  assert.equal(rOff.skipped, true);
  assert.equal(rOff.code, 'LANGFUSE_DISABLED');

  // 2) STATION_LANGFUSE_ENABLED=on 但非回环 URL → 拒绝发送并记配置错误
  const rBad = await sendLangfuseBatch(spans, {
    env: { STATION_LANGFUSE_ENABLED: 'on', LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test', STATION_LANGFUSE_URL: 'http://203.0.113.9:3000' },
    fetchImpl: fetchSpy,
  });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.configError, true);
  assert.equal(rBad.code, 'LANGFUSE_NON_LOOPBACK_URL');

  // 3) 未配 key → 静默跳过不发请求
  const rNoKey = await sendLangfuseBatch(spans, {
    env: { STATION_LANGFUSE_ENABLED: 'on', STATION_LANGFUSE_URL: 'http://127.0.0.1:3000' }, fetchImpl: fetchSpy,
  });
  assert.equal(rNoKey.ok, false);
  assert.equal(rNoKey.skipped, true);
  assert.equal(rNoKey.code, 'LANGFUSE_NO_KEY');
  assert.equal(fetchCalls, 0);
});

test('白名单 TTL ≤24h 强制、禁通配与逗号格式、非白名单不记 input、出域 generation 采 egressBody', () => {
  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const isoH = (h) => new Date(nowMs + h * 3600_000).toISOString();
  const jsonFull = JSON.stringify({ 'tk-full': isoH(1), 'tk-23h': isoH(23), 'tk-25h': isoH(25), 'tk-expired': isoH(-1), '*': isoH(1), 'pre*': isoH(1) });
  assert.equal(isFullSessionAllowed(jsonFull, 'tk-full', nowMs), true);
  assert.equal(isFullSessionAllowed(jsonFull, 'tk-23h', nowMs), true);
  assert.equal(isFullSessionAllowed(jsonFull, 'tk-25h', nowMs), false, '超过 24h TTL 必须拒绝');
  assert.equal(isFullSessionAllowed(jsonFull, 'tk-expired', nowMs), false, '过期白名单自动忽略');
  assert.equal(isFullSessionAllowed(JSON.stringify({ '*': isoH(1) }), 'any-ticket', nowMs), false, '禁止 * 全局开窗');
  assert.equal(isFullSessionAllowed(jsonFull, 'pre-abc', nowMs), false, '禁止任何含 * 的键');
  assert.equal(isFullSessionAllowed('{bad json', 'tk-full', nowMs), false);
  assert.equal(isFullSessionAllowed('', 'tk-full', nowMs), false);
  assert.equal(isFullSessionAllowed(['tk-full'], 'tk-full', nowMs), false, '数组无 TTL 格式拒用');
  assert.equal(isFullSessionAllowed('tk-full,*', 'tk-full', nowMs), false, '逗号无 TTL 格式已废弃');
  assert.equal(isFullSessionAllowed(JSON.stringify({ 'tk-full': 99999999999999 }), 'tk-full', nowMs), false, '超大时间戳超 24h 拒');
  assert.equal(isFullSessionAllowed(JSON.stringify({ 'tk-full': nowMs + 3600_000 }), 'tk-full', nowMs), true, 'epoch ms 过期时间有效');

  const ev = (ticketId) => ({ name: 'gate_verdict', ticketId, status: 'pass', summary: '普通摘要', input: '用户原始 prompt 文本' });
  const normal = buildBridgeSpans([ev('tk-full')], { nowMs, fullSessions: '' });
  assert.equal(normal[0].input, undefined, '非白名单内部桥事件不得伪造或携带 prompt 原文');
  assert.equal(normal[0].metadata.summary, '普通摘要');

  const allowed = buildBridgeSpans([ev('tk-full')], { nowMs, fullSessions: jsonFull });
  assert.ok(typeof allowed[0].input === 'string' && allowed[0].input.includes('用户原始 prompt 文本'));

  const expired = buildBridgeSpans([ev('tk-expired')], { nowMs, fullSessions: jsonFull });
  assert.equal(expired[0].input, undefined, '过期白名单条目必须自动忽略');

  const gen = buildBridgeSpans([{
    name: 'egress_gate_pass', ticketId: 'tk-full', spanType: 'generation',
    egressBody: { model: 'm', messages: [{ role: 'user', content: 'Gate 后出域文本 ip 10.0.0.8' }] },
  }], { nowMs });
  assert.equal(gen[0].spanType, 'generation');
  assert.equal(JSON.stringify(gen[0].input).includes('10.0.0.8'), false);
  assert.ok(gen[0].input.messages[0].content.includes('Gate 后出域文本'));
});

test('buildBridgeSpans 结构、统一属性、tag 与内容指纹幂等', () => {
  const base = { ticketId: 'tk-1', taskId: 'ULID1', objectRef: 'dsh-ticket:tk-1' };
  const s1 = buildBridgeSpans([
    { ...base, name: 'gate_verdict', status: 'fail', reasonCode: 'TESTS_FAIL', headSha: 'abcdef1234567890abcdef', checks: [{ name: 'npm-test', rc: 1 }], summary: '测试失败' },
    { ...base, name: 'gate_failed_blocked', status: 'gate_failed_blocked', limited: true, reworkCount: 3 },
    { ...base, name: 'submitted', approvalHash: 'a'.repeat(64), toOrg: 'u1' },
    { ...base, name: 'alert_sent', alertOk: true, kind: 'gate_blocked' },
  ], { nowMs: 1700000000000 });
  assert.equal(s1.length, 4);
  for (const s of s1) {
    assert.equal(s.sessionId, 'worker-tk-1');
    assert.ok(s.tags.includes('station-bridge'));
    assert.equal(s.metadata.ticket_id, 'tk-1');
    assert.equal(s.metadata.task_id, 'ULID1');
    assert.equal(s.metadata.object_ref, 'dsh-ticket:tk-1');
    assert.match(s.traceId, /^[0-9a-f]{32}$/);
  }
  assert.equal(s1[0].metadata.head_sha, 'abcdef123456');
  assert.deepEqual(s1[0].metadata.checks, [{ name: 'npm-test', rc: 1 }]);
  assert.equal(s1[0].metadata.reason_code, 'TESTS_FAIL');
  assert.equal(s1[1].metadata.limited, true);
  assert.equal(s1[2].metadata.approval_sha256, 'a'.repeat(64));
  assert.equal(s1[3].metadata.alert_ok, true);

  // 同一内容不同轮询时间产生同一 key
  const again = buildBridgeSpans([{ ...base, name: 'gate_verdict', status: 'fail', reasonCode: 'TESTS_FAIL', headSha: 'abcdef1234567890abcdef', checks: [{ name: 'npm-test', rc: 1 }], summary: '测试失败' }], { nowMs: 1700000009999 });
  assert.equal(again[0].key, s1[0].key);
  // key 中不含敏感字段名以外秘密（key 本身是 sha256 hex）
  assert.match(again[0].key, /^[0-9a-f]{64}$/);
});

test('sendLangfuseBatch 本地 mock HTTP 实测：ingestion batch 格式、无密钥外泄、3xx/5xx/超时/部分错误均不抛', async () => {
  const requests = [];
  let mode = 'ok207';
  const mock = await startMockServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url, method: req.method, headers: req.headers, bodyText });
      if (req.url === '/redirect-target') { res.writeHead(200); res.end('{"followed":true}'); return; }
      if (mode === 'redirect') { res.writeHead(302, { location: '/redirect-target' }); res.end(); return; }
      if (mode === '500') { res.writeHead(500); res.end('internal error'); return; }
      if (mode === 'html200') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>proxy error</html>'); return; }
      if (mode === 'emptyObj') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
      if (mode === 'emptySucc') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"successes":[],"errors":[]}'); return; }
      if (mode === 'traceOnlySucc') {
        const j = JSON.parse(bodyText);
        const tid = (j.batch.find((b) => b.type === 'trace-create') || {}).id;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ successes: tid ? [{ id: tid, status: 201 }] : [], errors: [] }));
        return;
      }
      if (mode === 'partial') {
        const j = JSON.parse(bodyText);
        const ids = j.batch.map((b) => b.id);
        res.writeHead(207, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ successes: [{ id: ids[0], status: 201 }], errors: [{ id: ids[ids.length - 1], status: 400 }] }));
        return;
      }
      const j = JSON.parse(bodyText);
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: b.type === 'trace-create' ? 201 : 201 })), errors: [] }));
    });
  });
  try {
    const env = {
      STATION_LANGFUSE_ENABLED: 'on', STATION_LANGFUSE_URL: mock.url,
      LANGFUSE_PUBLIC_KEY: 'pk-lf-localtest', LANGFUSE_SECRET_KEY: 'sk_' + 'localtestsecret',
    };
    const spans = buildBridgeSpans([
      { ticketId: 'tk-http', name: 'gate_verdict', status: 'pass', checks: [{ name: 'npm-test', rc: 0 }] },
      { ticketId: 'tk-http', name: 'submitted', summary: '提交 ' + ('tok=' + 'ghp_' + 'q'.repeat(18)) },
    ], { nowMs: 1700000000000 });

    const r1 = await sendLangfuseBatch(spans, { env });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 207);
    assert.equal(r1.sentKeys.length, 2);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/public/ingestion');
    assert.equal(requests[0].method, 'POST');
    assert.ok(requests[0].headers.authorization.startsWith('Basic '));
    assert.equal(requests[0].bodyText.includes('sk_' + 'localtestsecret'), false, 'body 绝不含 secret key');
    assert.equal(requests[0].bodyText.includes('pk-lf-localtest'), false, 'body 绝不含 public key');
    const body = JSON.parse(requests[0].bodyText);
    assert.ok(Array.isArray(body.batch) && body.batch.length === 3); // 1 trace-create + 2 span-create
    const tc = body.batch.find((b) => b.type === 'trace-create');
    const sc = body.batch.filter((b) => b.type === 'span-create');
    assert.ok(tc && tc.body.id && tc.body.sessionId === 'worker-tk-http' && tc.body.tags.includes('station-bridge'));
    assert.equal(sc.length, 2);
    for (const s of sc) {
      assert.ok(s.id && s.body.id && s.body.traceId === tc.body.id && s.body.name && s.body.startTime);
      assert.equal(s.body.metadata.ticket_id, 'tk-http');
      assert.equal(s.body.metadata.session_id, 'worker-tk-http');
      assert.ok(Array.isArray(s.body.tags) && s.body.tags.includes('station-bridge'));
    }

    mode = 'redirect';
    const r302 = await sendLangfuseBatch(spans, { env });
    assert.equal(r302.ok, false);
    assert.equal(r302.code, 'LANGFUSE_REDIRECT_REFUSED');
    assert.equal(requests.filter((r) => r.url === '/redirect-target').length, 0, 'redirect:manual 不得跟随 3xx');

    mode = '500';
    const r500 = await sendLangfuseBatch(spans, { env });
    assert.equal(r500.ok, false);
    assert.equal(r500.status, 500);
    assert.deepEqual(r500.sentKeys, []);

    // P2-5：HTTP 200 非 JSON / {} / 空 successes / 仅 trace-create 成功（span 没落库）全部判 BAD_ACK 不前进游标
    for (const m of ['html200', 'emptyObj', 'emptySucc', 'traceOnlySucc']) {
      mode = m;
      const rb = await sendLangfuseBatch(spans, { env });
      assert.equal(rb.ok, false, m + ' 不得判 ok');
      assert.equal(rb.code, 'LANGFUSE_BAD_ACK', m + ' 错误码');
      assert.deepEqual(rb.sentKeys, [], m + ' 不得返回 sentKeys');
      assert.equal(rb.sent, 0);
    }

    // 5xx 下桥侧不记已发 key（下轮补发）；2xx 后标记对应 key
    mode = 'ok207';
    const rRetry = await sendLangfuseBatch(spans, { env });
    assert.equal(rRetry.ok, true);

    // fetchImpl 直接抛异常也不向上抛
    const rThrow = await sendLangfuseBatch(spans, { env, fetchImpl: async () => { throw new Error('socket hang up ' + env.LANGFUSE_SECRET_KEY); } });
    assert.equal(rThrow.ok, false);
    assert.equal(rThrow.code, 'LANGFUSE_SEND_ERROR');
    assert.equal(String(rThrow.error).includes(env.LANGFUSE_SECRET_KEY), false, '错误信息不得带出密钥');

    // mock fetch 忽略 signal 永不 resolve：race 超时兜底在预算内返回不挂死
    const t0 = Date.now();
    const rTimeout = await sendLangfuseBatch(spans, { env, fetchImpl: () => new Promise(() => {}), timeoutMs: 120 });
    assert.ok(Date.now() - t0 < 2000, '超时兜底必须快速返回');
    assert.equal(rTimeout.ok, false);
    assert.ok(['LANGFUSE_TIMEOUT', 'LANGFUSE_SEND_ERROR'].includes(rTimeout.code));
  } finally {
    await mock.close();
  }
});

test('桥集成：默认未开 STATION_LANGFUSE_ENABLED 时零网络，游标不膨胀', async () => {
  const e = await makeSyncEnv();
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('zero network expected'); };
  try {
    const t = ticketOf('tk-lf-off');
    const st = { tickets: {} };
    for (let i = 0; i < 3; i++) {
      const r = await syncTicket(t, {
        mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, state: st,
        s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
        runHardGate: () => ({ status: 'pass', checks: [{ name: 'npm-test', rc: 0 }], reason: 'ok' }),
      });
      assert.equal(r.stage, 'submitted');
    }
    assert.equal(fetchCalls, 0);
    assert.equal(st.tickets['tk-lf-off'].langfuseSentKeys, undefined);
    assert.equal(st.tickets['tk-lf-off'].langfuseEventTimes, undefined, '开关关闭时不得写入 langfuseEventTimes');
  } finally {
    globalThis.fetch = origFetch;
    e.close();
  }
});

test('桥集成：fail 链路 5 次同步只发 1 次 gate_verdict + gate_failed_blocked + alert_sent，失败可补发且绝不阻断业务', async () => {
  const e = await makeSyncEnv();
  try {
    const t = ticketOf('tk-lf-fail');
    const st = { tickets: {} };
    const batches = [];
    const langfuseSend = async (spans) => {
      batches.push(spans);
      return { ok: true, sentKeys: spans.map((s) => s.key) };
    };
    const extra = {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, state: st,
      s1aEnv: {
        STATION_ALERT_ENABLED: 'on', STATION_ALERT_CHAT_ID: 'oc_test_chat', STATION_PR_MODE: 'off',
        SOFAGENT_S1A_HOME: e.s1aHome, STATION_LANGFUSE_ENABLED: 'on',
      },
      runHardGate: () => ({
        status: 'fail', reason_code: 'TESTS_FAIL', reason: '测试未过 /root/src/work/secret-dir',
        checks: [{ name: 'npm-test', rc: 1 }],
      }),
      langfuseSend,
      sendFeishuTextAlert: async () => ({ ok: true, messageId: 'om_lf_alert_1' }),
    };
    for (let i = 0; i < 5; i++) {
      const r = await syncTicket(t, extra);
      // 首轮落 blocked 并输出 gate_failed_blocked；后续同一报告轮次早退 gate_blocked_held（不重复输出 gate_failed_blocked）
      assert.equal(r.stage, i === 0 ? 'gate_failed_blocked' : 'gate_blocked_held', `第 ${i} 次业务 stage 不受 Langfuse 影响`);
    }
    const allSent = batches.flat();
    const names = allSent.map((s) => s.name).sort();
    assert.deepEqual(names, ['alert_sent', 'gate_decision', 'gate_failed_blocked', 'gate_verdict'], '同状态 5 次同步每种 span 只发一次');
    const gv = allSent.find((s) => s.name === 'gate_verdict');
    assert.equal(gv.metadata.status, 'fail');
    assert.equal(gv.metadata.reason_code, 'TESTS_FAIL');
    assert.ok(!JSON.stringify(allSent).includes('/root/'), '发送前 span metadata 已清洗内网路径');
    const rec = st.tickets['tk-lf-fail'];
    assert.ok(Array.isArray(rec.langfuseSentKeys));
    assert.equal(rec.langfuseSentKeys.length, 4);

    // 失败退避：首次发送抛异常不记 key 且记 30s backoff；退避期内 0 次新网络调用；31s 后补发成功
    const t2 = ticketOf('tk-lf-fail-2');
    let clock2 = 1700000000000;
    let failOnce = true;
    const seenBatches = [];
    const flakySend = async (spans) => {
      seenBatches.push(spans);
      if (failOnce) { failOnce = false; throw new Error('langfuse temporarily down'); }
      return { ok: true, sentKeys: spans.map((s) => s.key) };
    };
    const extra2 = {
      ...extra, s1aEnv: { ...extra.s1aEnv, STATION_ALERT_ENABLED: 'off' }, state: { tickets: {} },
      langfuseSend: flakySend, nowMs: () => clock2,
      sendFeishuTextAlert: async () => ({ ok: false, code: 'ALERT_FAIL' }),
    };
    const r1 = await syncTicket(t2, extra2);
    assert.equal(r1.stage, 'gate_failed_blocked');
    const rec2Before = extra2.state.tickets['tk-lf-fail-2'];
    assert.equal(rec2Before.langfuseSentKeys, undefined, '发送抛异常失败时不得把 key 记入已发集合');
    assert.equal(rec2Before.langfuseBackoffUntil, clock2 + 30000);
    assert.equal(seenBatches.length, 1);

    clock2 += 10000; // 退避期内
    const rBackoff = await syncTicket(t2, extra2);
    assert.equal(rBackoff.stage, 'gate_blocked_held');
    assert.equal(seenBatches.length, 1, '30s 退避期内不得再次调用 sender');

    clock2 += 21000; // 累计 31s，退避结束
    const r2 = await syncTicket(t2, extra2);
    assert.equal(r2.stage, 'gate_blocked_held', '已落 blocked 终态后早退，不重复输出 gate_failed_blocked');
    assert.equal(seenBatches.length, 2, '退避结束后补发（finally outbox 兜底冲刷照常生效）');
    assert.equal(rec2Before.langfuseBackoffUntil, undefined, '成功后清除退避');
    const callsAfterSuccess = seenBatches.length;
    clock2 += 10000;
    await syncTicket(t2, extra2);
    assert.equal(seenBatches.length, callsAfterSuccess, '补发成功后下一轮去重不再发');

    // 有界上限验证：成功发送后裁剪到 ≤50
    const recB = extra2.state.tickets['tk-lf-fail-2'];
    recB.langfuseSentKeys = Array.from({ length: 60 }, (_, i) => `k${i}`);
    clock2 += 31000;
    t2.assignments[0].report.summary = '新的失败摘要触发新指纹';
    await syncTicket(t2, extra2);
    assert.ok((recB.langfuseSentKeys || []).length <= SENT_KEYS_LIMIT);
  } finally {
    e.close();
  }
});

test('桥集成：pass 链路发 gate_verdict(pass) 与 submitted（approval 摘要哈希），无 langfuseSend 时走默认发送器且 5xx 不影响业务', async () => {
  const e = await makeSyncEnv();
  try {
    const t = ticketOf('tk-lf-pass');
    const st = { tickets: {} };
    const sent = [];
    const deps = {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, state: st,
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({ status: 'pass', scope: 'code', checks: [{ name: 'npm-test', rc: 0 }], reason: '全部通过' }),
      langfuseSend: async (spans) => { sent.push(...spans); return { ok: true, sentKeys: spans.map((s) => s.key) }; },
    };
    for (let i = 0; i < 4; i++) {
      const r = await syncTicket(t, deps);
      assert.equal(r.stage, 'submitted');
    }
    assert.deepEqual(sent.map((s) => s.name).sort(), ['gate_decision', 'gate_decision', 'gate_verdict', 'submitted']);
    const sub = sent.find((s) => s.name === 'submitted');
    assert.match(sub.metadata.approval_sha256, /^[0-9a-f]{64}$/);
    assert.equal(sent.find((s) => s.name === 'gate_verdict').metadata.status, 'pass');

    // 默认发送器打本机 mock 返回 500：syncTicket 依然成功 submitted，不记已发 key，游标写非密钥错误码
    const t3 = ticketOf('tk-lf-500');
    const mock500 = await startMockServer((req, res) => { res.writeHead(500); res.end('err'); });
    try {
      const r3 = await syncTicket(t3, {
        ...deps,
        langfuseSend: undefined,
        langfuseEnv: {
          STATION_LANGFUSE_ENABLED: 'on', STATION_LANGFUSE_URL: mock500.url,
          LANGFUSE_PUBLIC_KEY: 'pk-lf-500', LANGFUSE_SECRET_KEY: 'sk-lf-500secret',
        },
      });
      assert.equal(r3.stage, 'submitted');
      assert.equal(st.tickets['tk-lf-500'].langfuseSentKeys, undefined);
      assert.equal(st.tickets['tk-lf-500'].langfuseLastError, 'LANGFUSE_HTTP_500');
    } finally {
      await mock500.close();
    }
  } finally {
    e.close();
  }
});

test('A-16 段抽取沙箱实测：探针 tag 不污染 station-bridge、严格开关与桥 URL/key 判定、覆盖门禁与 bash -e 容错', async () => {
  const fullText = fs.readFileSync(new URL('../station/acceptance.sh', import.meta.url), 'utf8');
  const section = fullText.slice(fullText.indexOf('# A-16：'), fullText.indexOf('# A-17 '));
  const traces = new Map();
  const pending = [];
  const traceTagsSeen = [];
  const lfMock = await startMockServer((req, res) => {
    if (req.url === '/api/public/ingestion' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const tItem = (j.batch || []).find((b) => b.type === 'trace-create');
        const sItem = (j.batch || []).find((b) => b.type === 'span-create');
        if (tItem) {
          pending.push({ at: Date.now() + 150, t: { ...tItem.body, observations: sItem ? [{ id: sItem.body.id, name: sItem.body.name }] : [] } });
          traceTagsSeen.push(tItem.body.tags);
        }
        res.writeHead(207, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: 201 })), errors: [] }));
      });
      return;
    }
    const m = /^\/api\/public\/traces\/([0-9a-f]+)$/.exec(req.url.split('?')[0]);
    if (m) {
      const now = Date.now();
      for (const p of pending.splice(0)) { if (p.at <= now) traces.set(p.t.id, p.t); else pending.push(p); }
      if (traces.has(m[1])) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(traces.get(m[1]))); }
      else { res.writeHead(404); res.end('{}'); }
      return;
    }
    res.writeHead(404); res.end('{}');
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a16-test-'));
  tempDirs.push(tmp);
  try {
    const envFile = path.join(tmp, 'env');
    fs.writeFileSync(envFile, 'LANGFUSE_PUBLIC_KEY=pk-lf-a16\nLANGFUSE_SECRET_KEY=sk_' + 'a16secret\n');
    const mkProc = (name, text) => { const fp = path.join(tmp, name); fs.writeFileSync(fp, text); return fp; };
    const procBase = 'LANGFUSE_PUBLIC_KEY=pk_proc\x00LANGFUSE_SECRET_KEY=sk_' + 'proc\x00';
    const procOn = mkProc('bridge-on.env', procBase + 'STATION_LANGFUSE_ENABLED=on\x00');
    const procOff = mkProc('bridge-off.env', procBase + 'STATION_LANGFUSE_ENABLED=off\x00');
    const procSpace = mkProc('bridge-space.env', procBase + 'STATION_LANGFUSE_ENABLED=on \x00');
    const procQuote = mkProc('bridge-quote.env', procBase + 'STATION_LANGFUSE_ENABLED="on"\x00');
    const procBadUrl = mkProc('bridge-badurl.env', procBase + 'STATION_LANGFUSE_ENABLED=on\x00STATION_LANGFUSE_URL=http://203.0.113.9:3000\x00');
    const procNoKey = mkProc('bridge-nokey.env', 'STATION_LANGFUSE_ENABLED=on\x00');

    let runSeq = 0;
    const runA16 = async (over = {}, bashFlag = '-u') => {
      const env = {
        ...process.env,
        ENV_FILE: envFile, LANGFUSE_ENV_FILE: path.join(tmp, 'none-lf.env'), LANGFUSE_URL: lfMock.url,
        BRIDGE_PROC_ENV: procOn, STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES: '1',
        ...over,
      };
      for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
      const header = 'set -u\npass=0; partial=0; nm=0; fail=0; base=0\nrow() { printf \'%s | %s | %s\\n\' "$1" "$2" "$3"; case "$2" in\n  真实通过) pass=$((pass+1));; 部分通过) partial=$((partial+1));; not-measured) nm=$((nm+1));;\n  基线已记) base=$((base+1));; FAIL) fail=$((fail+1));; esac; }\n';
      const scriptPath = path.join(tmp, `a16-only-${++runSeq}.sh`);
      fs.writeFileSync(scriptPath, header + section + '\necho "SUMMARY | 真实通过 ${pass} · 部分通过 ${partial} · not-measured ${nm} · FAIL ${fail} · 基线已记 ${base}"\n');
      const { stdout } = await execFileAsync('bash', [bashFlag, scriptPath], { env, encoding: 'utf8', timeout: 35000 });
      const lines = stdout.trim().split('\n');
      assert.match(lines.at(-1), /^SUMMARY \| 真实通过 \d+ · 部分通过 \d+ · not-measured \d+ · FAIL \d+ · 基线已记 \d+$/);
      return { out: stdout, rowLine: lines[0], last: lines.at(-1) };
    };

    const okRes = await runA16();
    assert.match(okRes.rowLine, /^A-16 \| 真实通过 \| Langfuse 写入→读出唯一探针通过（trace=[0-9a-f]{32}，耗时 [\d.]+s）· 桥进程 STATION_LANGFUSE_ENABLED=on$/);
    assert.equal(okRes.last, 'SUMMARY | 真实通过 1 · 部分通过 0 · not-measured 0 · FAIL 0 · 基线已记 0');
    assert.ok(traceTagsSeen.length >= 1 && traceTagsSeen.every((tags) => JSON.stringify(tags) === '["station-acceptance"]'), '探针只带 station-acceptance tag');

    // 桥 flag off / 'on ' 尾随空格 / '"on"' 引号 / 桥 URL 非回环 / 桥缺 key 全部判 FAIL
    for (const pf of [procOff, procSpace, procQuote, procBadUrl, procNoKey]) {
      const r = await runA16({ BRIDGE_PROC_ENV: pf });
      assert.ok(r.rowLine.startsWith('A-16 | FAIL | ') && r.rowLine.includes('桥未开启 Langfuse 上报'), r.rowLine);
    }

    // 未设 STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES=1 时忽略伪造 BRIDGE_PROC_ENV
    const noAllow = await runA16({ STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES: '0', BRIDGE_PROC_ENV: procOn, BRIDGE_PID: '999999' });
    assert.ok(noAllow.rowLine.startsWith('A-16 | FAIL | ') && !noAllow.rowLine.includes('真实通过 | Langfuse'), noAllow.rowLine);

    const noKeyRes = await runA16({ ENV_FILE: path.join(tmp, 'missing.env'), LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '' });
    assert.ok(noKeyRes.rowLine.includes('Langfuse 凭证未配置'));

    const badUrlRes = await runA16({ LANGFUSE_URL: 'http://203.0.113.50:3000' });
    assert.ok(badUrlRes.rowLine.includes('非本机回环'));

    // bash -e + 不可读 BRIDGE_PROC_ENV：python 内部捕获，仍输出 FAIL 行与 SUMMARY，rc=0
    const unread = path.join(tmp, 'unreadable');
    fs.writeFileSync(unread, 'LANGFUSE_PUBLIC_KEY=pk\x00STATION_LANGFUSE_ENABLED=on\n', { mode: 0o600 });
    fs.chmodSync(unread, 0o000);
    try {
      const rDashE = await runA16({ BRIDGE_PROC_ENV: unread }, '-e');
      assert.ok(rDashE.rowLine.startsWith('A-16 | FAIL | ') && rDashE.out.includes('SUMMARY |'));
    } finally {
      fs.chmodSync(unread, 0o600);
    }

    assert.equal(execFileSync('bash', ['-n', new URL('../station/acceptance.sh', import.meta.url).pathname], { encoding: 'utf8' }), '');
  } finally {
    await lfMock.close();
  }
});

test('A-16 防伪造/302 泄钥/滴漏超时：name/tags/obs 不符、空观测、302 跨源、207 混 errors 均 FAIL，滴漏 ≤20s', async () => {
  const fullText = fs.readFileSync(new URL('../station/acceptance.sh', import.meta.url), 'utf8');
  const section = fullText.slice(fullText.indexOf('# A-16：'), fullText.indexOf('# A-17 '));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a16-hard-'));
  tempDirs.push(tmp);
  const envFile = path.join(tmp, 'env');
  fs.writeFileSync(envFile, 'LANGFUSE_PUBLIC_KEY=pk\nLANGFUSE_SECRET_KEY=sk_' + 'localtest\n');
  const procOn = path.join(tmp, 'proc');
  fs.writeFileSync(procOn, 'LANGFUSE_PUBLIC_KEY=pkp\x00LANGFUSE_SECRET_KEY=skp\x00STATION_LANGFUSE_ENABLED=on\x00');
  const header = 'set -u\npass=0; partial=0; nm=0; fail=0; base=0\nrow() { printf \'%s | %s | %s\\n\' "$1" "$2" "$3"; case "$2" in\n  真实通过) pass=$((pass+1));; 部分通过) partial=$((partial+1));; not-measured) nm=$((nm+1));;\n  基线已记) base=$((base+1));; FAIL) fail=$((fail+1));; esac; }\n';
  const scriptPath = path.join(tmp, 'a16.sh');
  fs.writeFileSync(scriptPath, header + section + '\necho "SUMMARY | 真实通过 ${pass} · 部分通过 ${partial} · not-measured ${nm} · FAIL ${fail} · 基线已记 ${base}"\n');

  const runOne = async (url) => {
    const t0 = Date.now();
    try {
      const { stdout } = await execFileAsync('bash', [scriptPath], {
        env: {
          ...process.env, ENV_FILE: envFile, LANGFUSE_ENV_FILE: path.join(tmp, 'none'), LANGFUSE_URL: url,
          BRIDGE_PROC_ENV: procOn, STATION_ACCEPTANCE_ALLOW_TEST_OVERRIDES: '1',
        },
        timeout: 30000,
      });
      return { wallMs: Date.now() - t0, out: stdout, rc: 0 };
    } catch (e) {
      return { wallMs: Date.now() - t0, out: e.stdout || '', rc: e.code ?? -1 };
    }
  };
  const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); });
  const okAck = (req) => readBody(req).then((txt) => ({ j: JSON.parse(txt), body: txt }));

  // 1) 302 跨源：srvA 回 302 到 srvB，srvB 记录命中与 Authorization 数
  let bHits = 0, bAuth = 0;
  const srvB = await startMockServer((req, res) => {
    bHits++;
    if (req.headers.authorization) bAuth++;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  const srvA = await startMockServer((req, res) => {
    res.writeHead(302, { location: srvB.url + req.url });
    res.end();
  });

  // 2) 读回字段伪造 / 空 observations（POST ack 正常，GET 立即回 200）
  const mkBadGet = (mut) => startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      const { j } = await okAck(req);
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: 201 })), errors: [] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(mut(req.url.split('/').pop())));
  });
  // 需要正确 name 的空观测用例：在 POST 里捕获 probe_name 供 GET 返回
  let lastProbeName = '', lastSpanName = '';
  const srvObsEmpty = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      const { j } = await okAck(req);
      const t = j.batch.find((b) => b.type === 'trace-create');
      lastProbeName = t.body.name; lastSpanName = j.batch.find((b) => b.type === 'span-create').body.name;
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: 201 })), errors: [] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: req.url.split('/').pop(), name: lastProbeName, tags: ['station-acceptance'], observations: [] }));
  });
  void lastSpanName;
  const srvName = await mkBadGet((id) => ({ id, name: 'wrong-name', tags: ['station-acceptance'], observations: [{ id: 'x' }] }));
  let tagProbeName = '';
  const srvTags2 = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      const { j } = await okAck(req);
      tagProbeName = j.batch.find((b) => b.type === 'trace-create').body.name;
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: 201 })), errors: [] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: req.url.split('/').pop(), name: tagProbeName, tags: [], observations: [{ id: '1', name: 'x' }] }));
  });

  // 3) 207 errors 非空但混一个别的 successes id
  const srvMixedErr = await startMockServer(async (req, res) => {
    const { j } = await okAck(req);
    const someId = j.batch[0].id;
    res.writeHead(207, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ successes: [{ id: someId, status: 201 }, { id: 'unrelated', status: 201 }], errors: [{ id: 'bad', status: 500 }] }));
  });

  // 4) 滴漏 1 字节/0.8s 与静默挂死（只回 2 字节后永不再写）
  const mkSlow = (intervalMs) => startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      const { j } = await okAck(req);
      res.writeHead(207, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ successes: j.batch.map((b) => ({ id: b.id, status: 201 })), errors: [] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '10000' });
    res.write('{"id":"');
    let n = 0;
    const iv = setInterval(() => {
      n++;
      if (res.destroyed) { clearInterval(iv); return; }
      res.write('a');
      if (n >= 40) { clearInterval(iv); res.end('"}'); }
    }, intervalMs);
    res.on('close', () => clearInterval(iv));
  });
  const srvDrip = await mkSlow(800);

  try {
    const [r302, rObs, rMix, rDrip, rn, rt] = await Promise.all([
      runOne(srvA.url), runOne(srvObsEmpty.url), runOne(srvMixedErr.url), runOne(srvDrip.url),
      runOne(srvName.url), runOne(srvTags2.url),
    ]);
    assert.ok(rn.out.includes('A-16 | FAIL |') && rt.out.includes('A-16 | FAIL |'));
    assert.ok(rn.out.includes('code=READBACK_TIMEOUT') && rt.out.includes('code=READBACK_TIMEOUT'));
    for (const [label, r] of [['302', r302], ['obsEmpty', rObs], ['mixedErr', rMix], ['drip', rDrip]]) {
      assert.equal(r.rc, 0, label + ' rc 必须 0 且输出 SUMMARY');
      assert.ok(r.out.includes('A-16 | FAIL |'), label + ' 判 FAIL：' + r.out);
      assert.ok(r.out.includes('SUMMARY |'), label + ' 有 SUMMARY');
      assert.ok(!r.out.includes('A-16 | 真实通过'), label + ' 不得真实通过');
    }
    assert.equal(bHits, 0, '302 跳转目标 srvB 收到请求数必须为 0');
    assert.equal(bAuth, 0, '302 跳转目标 srvB 收到 Authorization 数必须为 0');
    assert.ok(rDrip.wallMs <= 20000, `滴漏总墙钟必须 ≤20s，实测 ${rDrip.wallMs}ms`);
    assert.ok(rDrip.out.includes('code=READBACK_TIMEOUT') || rDrip.out.includes('code=INGEST_FAIL'), rDrip.out);

    // name / tags 伪造慢轮询（并行跑，墙钟 <20s 各自判 FAIL）
  } finally {
    for (const s of [srvA, srvB, srvObsEmpty, srvMixedErr, srvDrip, srvName, srvTags2]) {
      if (s && s.server) { try { s.server.closeAllConnections(); } catch {} await s.close(); }
    }
  }
});

test('P1 scrubber 全 PoC 负向清洗：Bearer/Basic/JWT/键名/小写 KV/Cookie/双层 JSON/截断与未闭合 PEM', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c';
  const fakePemB64 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC' + 'A'.repeat(2400);
  const pemEnd = '-----END ' + 'RSA PRIVATE KEY-----';
  const pemHead = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const pocs = [
    ['Authorization: Bearer myopaqueToken987654321XYZ', ['myopaqueToken987654321XYZ']],
    ['Authorization: Basic dXNlcjpzZWNyZXQ=', ['dXNlcjpzZWNyZXQ']],
    [`id token: ${jwt}`, [jwt, 'eyJzdWIiOiIxMjM0NTY3ODkwIn0']],
    ['password=hunter2Secret99 api_key=lowercasekey123', ['hunter2Secret99', 'lowercasekey123']],
    ['Cookie: session=abcdef123; csrftoken=zzzz999999', ['abcdef123', 'zzzz999999']],
    ['Set-Cookie: sid=cookieValSecret777; Path=/; HttpOnly', ['cookieValSecret777']],
    [JSON.stringify({ password: 'hunter2SuperSecret', nested: { secret_token: 'tok_abc123' } }), ['hunter2SuperSecret', 'tok_abc123']],
    [JSON.stringify(JSON.stringify({ password: 'doubleInnerPass7788' })), ['doubleInnerPass7788']],
    ['stderr: {"password":"my secret pass 123"} tail', ['my secret pass 123', 'secret pass 123']],
    ["log: {\\\"password\\\":\\\"escaped secret pass 456\\\"} end", ["escaped secret pass 456", "secret pass 456"]],

    [JSON.stringify(JSON.stringify(JSON.stringify({ password: 'nest3SecretPass77' }))), ['nest3SecretPass77']],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ password: 'nest4SecretPass88' })))), ['nest4SecretPass88']],
  ];
  for (const [input, secrets] of pocs) {
    const cleaned = scrubString(input);
    for (const sec of secrets) assert.ok(!cleaned.includes(sec), `scrubString 泄漏 ${sec} -> ${cleaned}`);
  }
  const objClean = scrubSecrets({
    apiKey: 'plainopaquekey123456789', 'api-key': 'anotherkey123456', 'API-KEY': 'thirdkey123456',
    passwd: 'myPassw0rd999', private_key: 'rawbase64priv123456', secretKey: 'sk_secret_obj_123', credential: 'credObjPass99',
  });
  const objRaw = JSON.stringify(objClean);
  for (const sec of ['plainopaquekey123456789', 'anotherkey123456', 'thirdkey123456', 'myPassw0rd999', 'rawbase64priv123456', 'sk_secret_obj_123', 'credObjPass99']) {
    assert.ok(!objRaw.includes(sec), `键名泄漏 ${sec}`);
  }

  // 截断/未闭合 PEM 走 buildBridgeSpans metadata.summary（先 scrub 再 300 截断），私钥 base64 体绝不外泄
  const spans = buildBridgeSpans([
    { name: 'gate_verdict', ticketId: 'Tpem', status: 'fail', summary: 'fail reason: ' + pemHead + '\n' + fakePemB64 + '\n' + pemEnd + ' after' },
    { name: 'gate_verdict', ticketId: 'Tpem2', status: 'fail', summary: pemHead + '\n' + fakePemB64 + '\nNO_END_FOOTER' },
  ]);
  const spanJson = JSON.stringify(spans);
  assert.ok(!spanJson.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC'), 'PEM 私钥体不得出现在 span 输出');
  assert.ok(spans[0].metadata.summary.length <= 300 && spans[1].metadata.summary.length <= 300);
});

test('桥集成 canary：gate.reason 预埋秘密经 syncTicket 到 langfuseSend 的完整 payload 零泄漏', async () => {
  const e = await makeSyncEnv();
  try {
    const t = ticketOf('tk-lf-canary');
    const captured = [];
    const r = await syncTicket(t, {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, state: { tickets: {} },
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({
        status: 'fail', reason_code: 'TESTS_FAIL',
        reason: 'gate 失败含 Authorization: Bearer CANARY_TOKEN_1234567890 与 apiKey=canarykey99999 以及 JWT eyJhbGciOiJIUzI1NiIs.eyJhbGciOiJIUzI1NiJ9.abcdefgh1234',
        checks: [{ name: 'npm-test', rc: 1 }],
      }),
      langfuseSend: async (spans) => { captured.push(...spans); return { ok: true, sentKeys: spans.map((s) => s.key) }; },
    });
    assert.equal(r.stage, 'gate_failed_blocked');
    const payloadText = JSON.stringify(captured);
    for (const canary of ['CANARY_TOKEN_1234567890', 'canarykey99999', 'eyJhbGciOiJIUzI1NiJ9']) {
      assert.equal(payloadText.includes(canary), false, `canary 泄漏: ${canary}`);
    }
  } finally {
    e.close();
  }
});

test('持久 outbox：退避期内多事件照常入队累积、FIFO ≤50 截断，退避到期批量补发且 startTime 与入队时完全一致', async () => {
  const e = await makeSyncEnv();
  try {
    let clock = 1700000000000;
    let variant = 0;
    const batches = [];
    let shouldFail = true;
    const statePath = path.join(e.dir, 'outbox-evict-state.json');
    const t = ticketOf('tk-evict-time');
    t.assignments[0].endedAt = ''; t.assignments[0].report.at = '';
    const deps = {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, cfg: { statePath },
      nowMs: () => clock,
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({ status: 'fail', reason_code: 'TESTS_FAIL', reason: 'gate fail detail variant ' + variant, checks: [{ name: 'npm-test', rc: 1 }] }),
      langfuseSend: async (spans) => { batches.push(spans); return shouldFail ? { ok: false, code: 'LANGFUSE_HTTP_500', sentKeys: [] } : { ok: true, sentKeys: spans.map((s) => s.key) }; },
    };
    // 首轮失败进入 30s 退避；退避期内每 500ms 推一次共 55 个变体（累计 27.5s <30s 退避，不发网络只入 outbox）
    await syncTicket(t, deps);
    const callsAfterFirst = batches.length;
    for (let i = 1; i <= 55; i++) {
      variant = i; clock += 500;
      t.assignments[0].report.summary = 's' + i;
      await syncTicket(t, deps);
    }
    assert.equal(batches.length, callsAfterFirst, '退避期内新事件入 outbox 但不发网络');
    const beforeFlush = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[t.id].langfuseOutbox;
    assert.equal(beforeFlush.length, 50, 'outbox FIFO 上限 50');
    const byKey = new Map(beforeFlush.map((s) => [s.key, s.startTime]));

    // 模拟重启（deps 不带 state，每次从磁盘 statePath 读取）+ 时钟 +31s 过退避期
    shouldFail = false; clock += 31000;
    const r = await syncTicket(t, deps);
    assert.equal(r.stage, 'gate_blocked_held', '同一报告已落 blocked 终态 → 早退 held（finally outbox 仍冲刷）');
    const after = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[t.id];
    assert.deepEqual(after.langfuseOutbox, [], '补发成功后持久 outbox 清空');
    const flushed = batches.at(-1);
    assert.equal(flushed.length, 50, '退避到期一次性批量补发 outbox 内全部 50 项');
    for (const s of flushed) assert.equal(s.startTime, byKey.get(s.key), '重发 startTime 必须与入队时存的完整 span 一致');
    const sentCount = after.langfuseSentKeys.length;
    assert.equal(sentCount, 50);

    // 再连跑 5 轮 outbox 为空 → 0 网络调用
    const afterBatches = batches.length;
    for (let i = 0; i < 5; i++) { clock += 10000; await syncTicket(t, deps); }
    assert.equal(batches.length, afterBatches);
  } finally {
    e.close();
  }
});

test('持久 outbox 跨重启不丢：首轮 gate_verdict 与 submitted 均失败入 outbox，模拟重启 +31s 后两个各送达 1 次且 outbox 清空', async () => {
  const e = await makeSyncEnv();
  try {
    let clock = 1700000000000;
    let shouldFail = true;
    const delivered = [];
    const statePath = path.join(e.dir, 'outbox-restart-state.json');
    const deps = {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, cfg: { statePath },
      nowMs: () => clock,
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({ status: 'pass', reason: 'gate ok', checks: [{ name: 'npm-test', rc: 0 }] }),
      langfuseSend: async (spans) => {
        if (shouldFail) return { ok: false, code: 'LANGFUSE_HTTP_500', sentKeys: [] };
        delivered.push(...spans.map((s) => ({ name: s.name, key: s.key, startTime: s.startTime })));
        return { ok: true, sentKeys: spans.map((s) => s.key) };
      },
    };
    const t = ticketOf('tk-outbox-restart');
    const r1 = await syncTicket(t, deps);
    assert.equal(r1.stage, 'submitted');
    const rec1 = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[t.id];
    assert.ok(rec1.langfuseOutbox.length >= 2, '首轮失败的 gate_verdict 与 submitted 已持久化到 outbox');
    assert.ok(rec1.langfuseOutbox.some((s) => s.name === 'gate_verdict') && rec1.langfuseOutbox.some((s) => s.name === 'submitted'));

    // 模拟重启（deps 未带 state，从磁盘 state.json 重新 readState）+ 时钟推进 31s
    shouldFail = false; clock += 31000;
    const r2 = await syncTicket(t, deps);
    assert.equal(r2.stage, 'submitted');
    const rec2 = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[t.id];
    assert.equal(rec2.langfuseOutbox.length, 0, '重启后补发成功 outbox 清空');
    assert.equal(delivered.filter((d) => d.name === 'gate_verdict').length, 1);
    assert.equal(delivered.filter((d) => d.name === 'submitted').length, 1);
    assert.equal(delivered.filter((d) => d.name === 'gate_decision').length, 2);

    clock += 10000;
    await syncTicket(t, deps);
    assert.equal(delivered.length, 4, '后续轮不重复送达');
  } finally {
    e.close();
  }
});

test('关桥时严格不写 langfuseEventTimes / langfuseSentKeys 到 state JSON（undefined/ON/on 空格）', async () => {
  for (const flag of [undefined, 'ON', 'on ']) {
    const e = await makeSyncEnv();
    try {
      const statePath = path.join(e.dir, `state-${String(flag)}.json`);
      const s1aEnv = { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome };
      if (flag !== undefined) s1aEnv.STATION_LANGFUSE_ENABLED = flag;
      const r = await syncTicket(ticketOf('tk-flag-' + String(flag)), {
        mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true,
        s1aEnv,
        cfg: { statePath, domainId: 'd1', s1aHome: e.s1aHome },
        runHardGate: () => ({ status: 'pass', checks: [{ name: 'npm-test', rc: 0 }], reason: 'ok' }),
      });
      assert.equal(r.stage, 'submitted');
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[r.ticket];
      assert.equal('langfuseEventTimes' in saved, false, `flag=${flag} 不得写 langfuseEventTimes`);
      assert.equal('langfuseSentKeys' in saved, false, `flag=${flag} 不得写 langfuseSentKeys`);
    } finally {
      e.close();
    }
  }
});

test('pass 票首轮 gate_verdict 成功而 submitted 失败后：退避 30s 后仅补发 1 次 submitted（同 key 同 startTime），再连跑不再发', async () => {
  const e = await makeSyncEnv();
  try {
    let clock = 1700000000000;
    const calls = [];
    const langfuseSend = async (spans) => {
      calls.push({ spans, at: clock });
      if (spans.some((s) => s.name === 'submitted') && calls.filter((c) => c.spans.some((x) => x.name === 'submitted')).length === 1) {
        return { ok: false, code: 'LANGFUSE_HTTP_500', sent: 0, sentKeys: [] };
      }
      return { ok: true, sent: spans.length, sentKeys: spans.map((s) => s.key) };
    };
    const t = ticketOf('tk-sub-retry');
    const statePath = path.join(e.dir, 'sub-retry-state.json');
    const deps = {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, cfg: { statePath },
      nowMs: () => clock, langfuseSend,
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({ status: 'pass', checks: [{ name: 'npm-test', rc: 0 }], reason: 'ok' }),
    };
    const r1 = await syncTicket(t, deps);
    assert.equal(r1.stage, 'submitted');
    assert.deepEqual(calls.map((c) => c.spans.map((s) => s.name)), [['gate_decision'], ['gate_verdict'], ['gate_decision'], ['submitted']]);
    const failedSub = calls[3].spans[0];
    const rec1 = JSON.parse(fs.readFileSync(statePath, 'utf8')).tickets[t.id];
    assert.equal(rec1.langfuseSentKeys.length, 3, '首轮 gate_decision ×2 与 gate_verdict 记入已发，仅 submitted 未记入');
    assert.equal(rec1.langfuseBackoffUntil, clock + 30000);
    assert.equal(rec1.langfuseOutbox.length, 1);

    clock += 10000;
    await syncTicket(t, deps);
    assert.equal(calls.length, 4, '退避期内 0 次额外调用');

    clock += 21000; // 距首轮 31s，退避结束
    const r3 = await syncTicket(t, deps);
    assert.equal(r3.stage, 'submitted');
    assert.equal(calls.length, 5);
    assert.deepEqual(calls[4].spans.map((s) => s.name), ['submitted'], '只补发失败的 submitted，不重发 gate_verdict/gate_decision');
    assert.equal(calls[4].spans[0].key, failedSub.key, '补发 key 与首轮完全一致');
    assert.equal(calls[4].spans[0].startTime, failedSub.startTime, '补发 startTime 与首轮一致');

    const totalAfterRetry = calls.length;
    for (let i = 0; i < 5; i++) { clock += 10000; await syncTicket(t, deps); }
    assert.equal(calls.length, totalAfterRetry, '已发成功后的正常票连续 5 轮同步 0 次 langfuseSend 调用');
  } finally {
    e.close();
  }
});

test('N-2 完整 syncTicket canary：引号多空格密码全段脱敏且 scrub 幂等无 [REDACTED]] 畸形态', async () => {
  for (const s of ['password="CANARY_XYZ_PW FIRST_SECOND"', "password='super secret pw 99'", 'api_key="TOK_A B_C"']) {
    const once = scrubString(s);
    assert.equal(scrubString(once), once, 'scrubString 二次调用必须幂等');
  }
  const e = await makeSyncEnv();
  try {
    const captured = [];
    await syncTicket(ticketOf('tk-canary-quotes'), {
      mainDb: e.main, ontology: testOntology, s1aHome: e.s1aHome, skipCard: true, state: { tickets: {} },
      s1aEnv: { STATION_ALERT_ENABLED: 'off', STATION_PR_MODE: 'off', SOFAGENT_S1A_HOME: e.s1aHome },
      runHardGate: () => ({
        status: 'fail', reason_code: 'TESTS_FAIL',
        reason: 'password="CANARY_XYZ_PW FIRST_SECOND" password=\'super secret pw 99\' api_key="TOK_A B_C"',
        checks: [{ name: 'npm-test', rc: 1 }],
      }),
      langfuseSend: async (spans) => { captured.push(...spans); return { ok: true, sentKeys: spans.map((s) => s.key) }; },
    });
    const txt = JSON.stringify(captured);
    for (const tok of ['FIRST_SECOND', 'secret pw 99', 'B_C', 'CANARY_XYZ_PW', 'super', '[REDACTED]]']) {
      assert.equal(txt.includes(tok), false, `payload 不应包含 ${tok}：${txt}`);
    }
  } finally {
    e.close();
  }
});

test('未闭合引号 KV 秘密：日志截断无收尾引号时整段脱敏且不残留、幂等，闭合引号不回归', () => {
  const cases = [
    ['password=' + '"hunter2', 'hunter2'],
    ['api_key=' + "'secretval", 'secretval'],
    ['secret=' + '"unterminated quote here', 'unterminated quote here'],
    ['token=' + '"tok123', 'tok123'],
  ];
  for (const [input, secret] of cases) {
    const once = scrubString(input);
    assert.equal(once.includes(secret), false, `scrubString 泄漏 ${secret}：${once}`);
    assert.equal(scrubString(once), once, '二次 scrub 必须幂等');
    const spans = buildBridgeSpans([{ name: 'gate_verdict', ticketId: 'tk-unclosed', status: 'fail', summary: input }], { nowMs: 1700000000000 });
    const metaSummary = spans[0].metadata.summary;
    assert.equal(metaSummary.includes(secret), false, `metadata.summary 泄漏 ${secret}：${metaSummary}`);
    assert.equal(scrubString(metaSummary), metaSummary, 'summary 再过 scrub 仍幂等');
  }
  for (const closed of ['password="closed secret value"', "api_key='closed secret 99'"]) {
    const a = scrubString(closed);
    assert.equal(scrubString(a), a);
    assert.equal(a.includes('closed secret'), false);
  }
});
