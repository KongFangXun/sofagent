// admin-bff.test.mjs · Admin BFF 端到端与契约测试 / End-to-end and contract tests for Admin BFF
// 运行：node --test apps/console/test/admin-bff.test.mjs （Node 24 node:test，无外部 npm 依赖）

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDb } from '../../bridge/src/lib.mjs';
import { startAdminServer } from '../admin-server.mjs';
import { startMockServer } from '../admin-contract/mock-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.join(HERE, '..', 'admin-server.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-bff-test-'));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const now = '2026-12-30T08:00:00.000Z';
const CREDS = Object.fromEntries(['platform_admin', 'auditor', 'l1_approver'].map((r, i) => [r, 'cred' + i + '-' + crypto.randomBytes(6).toString('hex')]));
const ENV_TOKENS = JSON.stringify(Object.fromEntries([
  [CREDS.platform_admin, { actorId: 'ops-1', role: 'platform_admin' }],
  [CREDS.auditor, { actorId: 'aud-1', role: 'auditor' }],
  [CREDS.l1_approver, { actorId: 'boss-l1', role: 'l1_approver' }],
]));

const plantedBotSecret = 'bs-' + crypto.randomBytes(10).toString('hex');
const plantedLangfuseSecret = 'lf-' + crypto.randomBytes(10).toString('hex');
const plantedEgressSignoff = 'sg-' + crypto.randomBytes(10).toString('hex');
const plantedPrompt = 'PRIVATE_PROMPT_BODY_MUST_NOT_LEAK';
const plantedHmac = 'hm-' + crypto.randomBytes(8).toString('hex');
const nonLoopbackIp = ['10', '0', '0', '1'].join('.');
const anyIpv4 = ['0', '0', '0', '0'].join('.');

function seedDatabases() {
  const consoleFile = path.join(TMP, 'console.db');
  const db = openDb(consoleFile);
  db.prepare('INSERT INTO domain (domain_id, name, org_root_id, created_at) VALUES (?,?,?,?)').run('dom-1', 'Demo', 'org-boss', now);
  const insOrg = db.prepare('INSERT INTO org_node (org_id, domain_id, kind, name, parent_id, source, synced_at) VALUES (?,?,?,?,NULL,?,?)');
  insOrg.run('org-boss', 'dom-1', 'user', 'Boss', 'manual', now);
  insOrg.run('org-lead', 'dom-1', 'user', 'Lead', 'manual', now);
  db.prepare('INSERT INTO role_grant (org_id, domain_id, role, granted_at, granted_by) VALUES (?,?,?,?,?)').run('org-lead', 'dom-1', 'signer', now, 'seed');
  db.prepare('INSERT INTO role_grant (org_id, domain_id, role, granted_at, granted_by, revoked_at) VALUES (?,?,?,?,?,?)').run('org-boss', 'dom-1', 'viewer', now, 'seed', now);
  db.prepare('INSERT INTO bot_binding (binding_id, domain_id, bot_id, owner_org_id, status, created_at) VALUES (?,?,?,?,?,?)').run('bind-1', 'dom-1', 'bot-1', 'org-lead', 'active', now);
  db.exec('ALTER TABLE bot_binding ADD COLUMN bot_token TEXT');
  db.prepare('UPDATE bot_binding SET bot_token = ?').run(plantedBotSecret);
  db.prepare('INSERT INTO session_link (dsh_session_id, domain_id, binding_id, cwd, started_at) VALUES (?,?,?,?,?)').run('worker-tk-alpha', 'dom-1', 'bind-1', '/tmp/w', now);
  db.prepare('INSERT INTO task_link (dsh_session_id, domain_id, task_id, linked_at) VALUES (?,?,?,?)').run('worker-tk-alpha', 'dom-1', 'task-alpha-1', now);
  db.prepare('INSERT INTO object_state (object_ref, domain_id, object_type, title, state, version, holder_kind, holder_ref, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run('task-alpha-1', 'dom-1', 'tech-dev', 'Alpha object', 'in_review', 1, 'org', 'org-lead', now);
  db.prepare('INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref, verdict, summary, rule_digest, version_before, version_after, state_before, state_after, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('hf-1', 1, 'dom-1', 'task-alpha-1', 'task-alpha-1', 'bot', 'bot-1', 'org', 'org-lead', 'pass', 'ready handoff', 'rd', 0, 1, 'draft', 'in_review', now);
  db.prepare('INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, evidence_digest, version_before) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('ap-1', 1, 'dom-1', 'sign', 'task', 'task-alpha-1', 'org-boss', now, 'review needed', 'ed', 1);
  db.prepare('INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at) VALUES (?,?,?,?,?)').run('feishu', 'ou_alpha', 'dom-1', 'org-lead', now);
  db.close();

  const dshFile = path.join(TMP, 'dsh.sqlite');
  const ddb = new DatabaseSync(dshFile);
  ddb.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT)');
  const insT = ddb.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)');
  insT.run('tk-alpha', JSON.stringify({ id: 'tk-alpha', title: 'Alpha ticket', createdAt: now, mandate: { prompt: plantedPrompt }, assignments: [{ state: 'ended', report: { state: 'ready', summary: 'done' } }] }));
  insT.run('tk-beta', JSON.stringify({ id: 'tk-beta', title: 'Beta ticket', createdAt: now, assignments: [{ state: 'running' }] }));
  ddb.close();

  const s1aFile = path.join(TMP, 's1a.db');
  const sdb = new DatabaseSync(s1aFile);
  sdb.exec('CREATE TABLE judgments (id TEXT PRIMARY KEY, ts TEXT, task_id TEXT, criterion_id TEXT, criterion_version TEXT, primitive TEXT, verdict TEXT, action TEXT, provider TEXT); CREATE TABLE thresholds (id TEXT, version INTEGER, tenant_id TEXT, reviewed_at TEXT, retired_at TEXT, value TEXT)');
  const insJ = sdb.prepare('INSERT INTO judgments VALUES (?,?,?,?,?,?,?,?,?)');
  for (let i = 1; i <= 3; i += 1) insJ.run('jd-' + i, `2026-12-30T08:0${i}:00Z`, i === 3 ? 'task-other' : 'task-alpha-1', 'c1', '2', 'noul', 'pass', 'self_answer', 'prov');
  sdb.prepare('INSERT INTO thresholds VALUES (?,?,?,?,?,?)').run('tbl-1', 1, 't-default', now, null, '{"band_0":"self_answer"}');
  sdb.close();
  return { consoleFile, dshFile, s1aFile };
}

function writeAuxFiles() {
  const criteriaDir = path.join(TMP, 'criteria');
  fs.mkdirSync(criteriaDir, { recursive: true });
  fs.writeFileSync(path.join(criteriaDir, 'c1.json'), JSON.stringify({ criterion_id: 'c1', criterion_version: '2', primitive: 'noul', question: '问'.repeat(260), threshold_ref: 'tr-1' }));
  fs.mkdirSync(path.join(criteriaDir, 'skipdir.json'), { recursive: true });
  const egressDir = path.join(TMP, 'gate');
  fs.mkdirSync(egressDir, { recursive: true });
  fs.writeFileSync(path.join(egressDir, 'thresholds.json'), JSON.stringify({ lifecycle: 'reviewed', table_version: 7, signoff: plantedEgressSignoff, entries: [{ max_score: 0.55 }] }));
  const versionFile = path.join(TMP, 'VERSION');
  fs.writeFileSync(versionFile, 'version=0.4.0-test\napi_key=' + plantedHmac + '\n');
  const logFile = path.join(TMP, 'acceptance.log');
  fs.writeFileSync(logFile, 'A-01 | 真实通过 | services up\nA-02 | FAIL | version mismatch\nSUMMARY | 真实通过 1 · FAIL 1\n');
  const trailFile = path.join(TMP, 'trail.jsonl');
  fs.writeFileSync(trailFile, [
    JSON.stringify({ seq: 1, ts: now, action: 'check', taskId: 'task-alpha-1', verdict: 'pass', subject: 'gate' }),
    JSON.stringify({ seq: 2, ts: now, action: 'record', taskId: 'task-alpha-1', verdict: 'pass', subject: 'handoff', hmacSig: plantedHmac }),
    JSON.stringify({ seq: 3, ts: now, action: 'check', taskId: 'task-beta', verdict: 'warn', subject: 'other' }),
  ].join('\n') + '\n');
  const bridgeState = path.join(TMP, 'state.json');
  fs.writeFileSync(bridgeState, JSON.stringify({ tickets: { 'tk-alpha': { mode: 'live', step: 'review', taskId: 'task-alpha-1', reworkCount: 2, lastAlert: { ok: false, code: 'ALERT' }, bigInternal: 'bridge_internal_leak' } } }));
  return { criteriaDir, egressDir, versionFile, logFile, trailFile, bridgeState };
}

async function startFakeLangfuse() {
  const seenAuth = [];
  const traces = [
    { id: 't1', name: 'turn', timestamp: now, sessionId: 'worker-tk-alpha', tags: ['station-bridge'], input: 'lf_prompt_input_secret' },
    { id: 't2', name: 'turn', timestamp: now, sessionId: 'other', tags: [], input: 'x' },
    { id: 't3', name: 'station-bridge tk-alpha', timestamp: now, sessionId: 'worker-tk-alpha', tags: ['station-bridge'], input: 'y' },
    { id: 't4', name: 'station-bridge probe', timestamp: now, sessionId: 'probe-1', tags: ['station-bridge', 'probe'] },
  ];
  const srv = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization || '');
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/public/health')) { res.end('{"status":"ok"}'); return; }
    if (req.url.startsWith('/api/public/traces')) { res.end(JSON.stringify({ data: traces, meta: { totalItems: 999 } })); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, seenAuth, close: () => new Promise((r) => { srv.close(() => r()); srv.closeAllConnections(); }) };
}

async function getJson(base, p, cred, opts = {}) {
  const headers = { ...(cred ? { authorization: 'Bearer ' + cred } : {}), ...(opts.headers || {}) };
  const res = await fetch(base + p, { method: opts.method || 'GET', headers, body: opts.body });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text };
}

const dbs = seedDatabases();
const aux = writeAuxFiles();
const lf = await startFakeLangfuse();

const baseOptions = { port: 0, overrides: {
  consoleDb: dbs.consoleFile, dshDb: dbs.dshFile, s1aDb: dbs.s1aFile, s1aCriteriaDir: aux.criteriaDir,
  egressGateDir: aux.egressDir, versionFile: aux.versionFile, acceptanceLogFile: aux.logFile,
  sealTrailFile: aux.trailFile, stationBridgeState: aux.bridgeState, langfuseUrl: `http://127.0.0.1:${lf.port}`,
  langfusePublicKey: 'pk-lf-local', langfuseSecretKey: plantedLangfuseSecret,
} };

const mainSrv = await startAdminServer({ ...baseOptions, env: { ...process.env, ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
const BASE = `http://127.0.0.1:${mainSrv.address().port}`;

test.after(async () => {
  await mainSrv.close();
  await lf.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('401 without or wrong Bearer and uniform error envelope', async () => {
  for (const cred of [null, 'wrong-cred']) {
    const r = await getJson(BASE, '/admin/v1/tickets', cred);
    assert.equal(r.status, 401);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error.code, 'UNAUTHENTICATED');
    assert.equal(r.body.error.retryable, false);
    assert.equal(typeof r.body.error.request_id, 'string');
  }
  const r = await getJson(BASE, '/admin/v1/health', CREDS.auditor);
  assert.equal(r.status, 200);
  assert.equal(r.body.meta.request_id.length > 10, true);
});

test('auditor reads all 17 implemented GET endpoints with real SQLite rows', async () => {
  const paths = ['/admin/v1/health', '/admin/v1/acceptance/latest', '/admin/v1/tickets', '/admin/v1/tickets/tk-alpha',
    '/admin/v1/objects', '/admin/v1/approvals', '/admin/v1/handoffs', '/admin/v1/gates/judgments', '/admin/v1/gates/criteria',
    '/admin/v1/gates/thresholds', '/admin/v1/identity', '/admin/v1/role-grants', '/admin/v1/bots', '/admin/v1/audit/status',
    '/admin/v1/audit/events?task_id=task-alpha-1', '/admin/v1/observability/summary', '/admin/v1/observability/traces?ticket_id=tk-alpha'];
  assert.equal(paths.length, 17);
  for (const p of paths) {
    const r = await getJson(BASE, p, CREDS.auditor);
    assert.equal(r.status, 200, p + ' -> ' + r.text.slice(0, 200));
    assert.equal(r.body.ok, true, p);
    assert.ok(r.body.meta.request_id && r.body.meta.server_time);
  }
  const objs = (await getJson(BASE, '/admin/v1/objects', CREDS.auditor)).body.data.items;
  assert.equal(objs[0].object_ref, 'task-alpha-1');
  const aps = (await getJson(BASE, '/admin/v1/approvals', CREDS.auditor)).body.data.items;
  assert.equal(aps[0].approval_id, 'ap-1');
  assert.equal(aps[0].state, 'pending');
  const acc = (await getJson(BASE, '/admin/v1/acceptance/latest', CREDS.auditor)).body.data;
  assert.equal(acc.items[0].status, 'pass');
  assert.equal(acc.items[1].status, 'fail');
  assert.equal(acc.version.fields.version, '0.4.0-test');
  const th = (await getJson(BASE, '/admin/v1/gates/thresholds', CREDS.auditor)).body.data;
  assert.equal(th.egress.has_signoff, true);
  assert.equal(th.s1a.items.length, 1);
  const audit = (await getJson(BASE, '/admin/v1/audit/status', CREDS.auditor)).body.data;
  assert.equal(audit.record_count, 1);
  assert.equal(audit.check_count, 2);
  assert.equal(audit.height, 3);
  const ev = (await getJson(BASE, '/admin/v1/audit/events?task_id=task-alpha-1', CREDS.auditor)).body.data;
  assert.equal(ev.items.length, 2);
  const crit = (await getJson(BASE, '/admin/v1/gates/criteria', CREDS.auditor)).body.data;
  assert.equal(crit.items.length, 1);
  assert.equal(crit.items[0].question.length, 200);
});

test('pagination, limit validation, cursor chain and SQL injection safety', async () => {
  const p1 = await getJson(BASE, '/admin/v1/gates/judgments?limit=2', CREDS.auditor);
  assert.equal(p1.body.data.items.length, 2);
  assert.equal(p1.body.meta.has_more, true);
  assert.ok(p1.body.meta.next_cursor);
  const p2 = await getJson(BASE, '/admin/v1/gates/judgments?limit=2&cursor=' + encodeURIComponent(p1.body.meta.next_cursor), CREDS.auditor);
  assert.equal(p2.body.data.items.length, 1);
  assert.equal(p2.body.meta.has_more, false);
  assert.equal(p2.body.meta.next_cursor, null);
  const ids = new Set([...p1.body.data.items, ...p2.body.data.items].map((x) => x.id));
  assert.equal(ids.size, 3);
  for (const q of ['limit=abc', 'limit=10000', 'limit=0', 'limit=1.5', 'cursor=%3Cbad%3E']) {
    const r = await getJson(BASE, '/admin/v1/tickets?' + q, CREDS.auditor);
    assert.equal(r.status, 400, q);
    assert.equal(r.body.error.code, 'INVALID_ARGUMENT');
  }
  const injState = await getJson(BASE, "/admin/v1/tickets?state=' OR '1'='1", CREDS.auditor);
  assert.equal(injState.status, 400);
  const injObj = await getJson(BASE, "/admin/v1/objects?state=' OR '1'='1", CREDS.auditor);
  assert.equal(injObj.status, 400);
  const injTask = await getJson(BASE, "/admin/v1/gates/judgments?task_id=' OR '1'='1", CREDS.auditor);
  assert.equal(injTask.status, 200);
  assert.equal(injTask.body.data.items.length, 0);
  const still = await getJson(BASE, '/admin/v1/tickets', CREDS.auditor);
  assert.equal(still.body.data.items.length, 2);
});

test('ticket detail aggregation and secret/prompt redaction across responses', async () => {
  const d = await getJson(BASE, '/admin/v1/tickets/tk-alpha', CREDS.auditor);
  assert.equal(d.status, 200);
  assert.equal(d.body.data.task_link.task_id, 'task-alpha-1');
  assert.equal(d.body.data.object_state.length, 1);
  assert.equal(d.body.data.handoff_record.length, 1);
  assert.equal(d.body.data.approval[0].approval_id, 'ap-1');
  assert.equal(d.body.data.bridge_cursor.reworkCount, 2);
  assert.equal(d.body.data.bridge_cursor.lastAlert.ok, false);
  assert.equal((await getJson(BASE, '/admin/v1/tickets/missing-ticket', CREDS.auditor)).status, 404);

  const leakPaths = ['/admin/v1/tickets', '/admin/v1/bots', '/admin/v1/gates/thresholds', '/admin/v1/audit/status',
    '/admin/v1/audit/events', '/admin/v1/acceptance/latest', '/admin/v1/observability/traces?ticket_id=tk-alpha'];
  const combined = [d.text, ...(await Promise.all(leakPaths.map((p) => getJson(BASE, p, CREDS.auditor)))).map((r) => r.text)].join('\n');
  for (const secretVal of [plantedBotSecret, plantedLangfuseSecret, plantedEgressSignoff, plantedPrompt, plantedHmac, 'bridge_internal_leak', 'lf_prompt_input_secret']) {
    assert.equal(combined.includes(secretVal), false, 'leaked secret: ' + secretVal.slice(0, 4));
  }
});

test('Langfuse summary aggregation, L1 capability flag and non-loopback refusal', async () => {
  const s = await getJson(BASE, '/admin/v1/observability/summary', CREDS.auditor);
  assert.equal(s.body.data.available, true);
  assert.equal(s.body.data.trace_count, 4);
  assert.equal(s.body.data.turn_trace_count, 2);
  assert.equal(s.body.data.station_bridge_business_count, 2);
  assert.equal(s.body.data.probe_trace_count, 1);
  assert.ok(lf.seenAuth.some((h) => h.startsWith('Basic ')));
  assert.equal(lf.seenAuth.includes(plantedLangfuseSecret), false);
  const l1 = await getJson(BASE, '/admin/v1/health', CREDS.l1_approver);
  assert.equal(l1.body.data.viewer.can_approve_l1, true);
  assert.equal((await getJson(BASE, '/admin/v1/health', CREDS.auditor)).body.data.viewer.can_approve_l1, false);

  const nonLoopSrv = await startAdminServer({ ...baseOptions, overrides: { ...baseOptions.overrides, langfuseUrl: 'http://' + nonLoopbackIp + ':3000' }, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
  try {
    const r = await getJson(`http://127.0.0.1:${nonLoopSrv.address().port}`, '/admin/v1/observability/summary', CREDS.auditor);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.data.available, false);
    assert.equal(r.body.data.reason, 'langfuse_url_must_be_loopback_http');
  } finally { await nonLoopSrv.close(); }
});

test('auditor cannot write; planned writes return 403/405 and never mutate SQLite', async () => {
  const beforeDb = new DatabaseSync(dbs.consoleFile, { readOnly: true });
  const countBefore = ['identity', 'role_grant', 'approval', 'object_state'].map((t) => beforeDb.prepare(`SELECT count(*) c FROM ${t}`).get().c);
  const postJson = (p, cred) => getJson(BASE, p, cred, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"role":"admin"}' });
  const a = await postJson('/admin/v1/identity', CREDS.auditor);
  assert.equal(a.status, 403);
  assert.equal(a.body.error.code, 'FORBIDDEN');
  const pa = await postJson('/admin/v1/identity', CREDS.platform_admin);
  assert.equal(pa.status, 405);
  assert.equal(pa.body.error.code, 'METHOD_NOT_ALLOWED');
  assert.equal((await postJson('/admin/v1/gates/changes', CREDS.platform_admin)).status, 405);
  assert.equal((await postJson('/admin/v1/tickets', CREDS.auditor)).status, 403);
  assert.equal((await getJson(BASE, '/admin/v1/jobs/job-1', CREDS.auditor)).status, 405);
  const countAfter = ['identity', 'role_grant', 'approval', 'object_state'].map((t) => beforeDb.prepare(`SELECT count(*) c FROM ${t}`).get().c);
  beforeDb.close();
  assert.deepEqual(countAfter, countBefore);
});

test('graceful degradation when backing SQLite files are missing', async () => {
  const missingDir = path.join(TMP, 'no-dbs');
  const srv = await startAdminServer({ ...baseOptions, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS },
    overrides: { ...baseOptions.overrides, consoleDb: path.join(missingDir, 'c.db'), dshDb: path.join(missingDir, 'd.db'), s1aDb: path.join(missingDir, 's.db') } });
  try {
    const b = `http://127.0.0.1:${srv.address().port}`;
    const h = await getJson(b, '/admin/v1/health', CREDS.auditor);
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.data.databases.console.available, false);
    for (const p of ['/admin/v1/gates/judgments', '/admin/v1/tickets', '/admin/v1/objects']) {
      const r = await getJson(b, p, CREDS.auditor);
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.data.available, false);
      assert.ok(r.body.data.reason);
    }
  } finally { await srv.close(); }
});

test('mock-server implements OpenAPI read shapes and planned RBAC demo', async () => {
  const mock = await startMockServer({ port: 0 });
  try {
    const mb = `http://127.0.0.1:${mock.address().port}`;
    assert.equal((await getJson(mb, '/admin/v1/tickets', null)).status, 401);
    const list = await getJson(mb, '/admin/v1/tickets?limit=1', 'mock-audit-1');
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 1);
    assert.equal(list.body.meta.has_more, true);
    const badLim = await getJson(mb, '/admin/v1/tickets?limit=999', 'mock-audit-1');
    assert.equal(badLim.status, 400);
    const pathPost = (headers = {}) => getJson(mb, '/admin/v1/gates/changes', 'mock-admin-1', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ base_revision: 1, kind: 'threshold_update', target_ref: 'c1', proposal: {}, reason: 'demo' }) });
    assert.equal((await pathPost({ 'idempotency-key': 'idem-demo-0001', 'x-mock-role': 'auditor' })).status, 403);
    assert.equal((await pathPost()).status, 400);
    const okP = await pathPost({ 'idempotency-key': 'idem-demo-0001' });
    assert.equal(okP.status, 202);
    assert.equal(okP.body.ok, true);
    assert.equal(okP.body.data.status, 'proposed');
    assert.equal(okP.body.data.effective, false);
    assert.equal(okP.body.data.requires_l1_signoff, true);
    const job = await getJson(mb, '/admin/v1/jobs/job-123', 'mock-audit-1');
    assert.equal(job.status, 200);
    assert.equal(job.body.data.job_id, 'job-123');
  } finally { await mock.close(); }
});

test('CLI refuses non-loopback host and shuts down cleanly on SIGTERM', async () => {
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [SERVER_ENTRY, '--host', anyIpv4, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.on('exit', (code) => (code !== 0 ? resolve() : reject(new Error('non-loopback bind unexpectedly succeeded'))));
  });
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [SERVER_ENTRY, '--port', '0'], { env: { ...process.env, ADMIN_BFF_TOKENS_JSON: ENV_TOKENS }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('CLI startup timeout')); }, 5000);
    p.stdout.on('data', (chunk) => {
      out += String(chunk);
      const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        p.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('bad exit ' + code))));
        p.kill('SIGTERM');
      }
    });
  });
});

const OPENAPI_SPEC = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'admin-contract', 'openapi.json'), 'utf8'));
const SEVENTEEN_TEMPLATES = [
  ['/admin/v1/health', '/admin/v1/health'], ['/admin/v1/acceptance/latest', '/admin/v1/acceptance/latest'],
  ['/admin/v1/tickets', '/admin/v1/tickets'], ['/admin/v1/tickets/{id}', '/admin/v1/tickets/tk-alpha'],
  ['/admin/v1/objects', '/admin/v1/objects'], ['/admin/v1/approvals', '/admin/v1/approvals'],
  ['/admin/v1/handoffs', '/admin/v1/handoffs'], ['/admin/v1/gates/judgments', '/admin/v1/gates/judgments'],
  ['/admin/v1/gates/criteria', '/admin/v1/gates/criteria'], ['/admin/v1/gates/thresholds', '/admin/v1/gates/thresholds'],
  ['/admin/v1/identity', '/admin/v1/identity'], ['/admin/v1/role-grants', '/admin/v1/role-grants'],
  ['/admin/v1/bots', '/admin/v1/bots'], ['/admin/v1/audit/status', '/admin/v1/audit/status'],
  ['/admin/v1/audit/events', '/admin/v1/audit/events'], ['/admin/v1/observability/summary', '/admin/v1/observability/summary'],
  ['/admin/v1/observability/traces', '/admin/v1/observability/traces'],
];

function schemaErrors(schema, value, pathLabel = 'data') {
  if (!schema) return [];
  if (schema.$ref) {
    const resolved = schema.$ref.slice(2).split('/').reduce((o, k) => o?.[k], OPENAPI_SPEC);
    return schemaErrors(resolved, value, pathLabel);
  }
  if (value === null || value === undefined) return schema.nullable ? [] : [`${pathLabel}: null not allowed`];
  if (schema.oneOf) return schema.oneOf.some((s) => schemaErrors(s, value, pathLabel).length === 0) ? [] : [`${pathLabel}: oneOf failed`];
  const errs = [];
  const t = schema.type;
  if (t === 'object' && (typeof value !== 'object' || Array.isArray(value))) errs.push(`${pathLabel}: not object`);
  if (t === 'array' && !Array.isArray(value)) errs.push(`${pathLabel}: not array`);
  if (t === 'string' && typeof value !== 'string') errs.push(`${pathLabel}: not string`);
  if (t === 'boolean' && typeof value !== 'boolean') errs.push(`${pathLabel}: not boolean`);
  if (t === 'integer' && !Number.isInteger(value)) errs.push(`${pathLabel}: not integer`);
  if (t === 'number' && typeof value !== 'number') errs.push(`${pathLabel}: not number`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${pathLabel}: enum mismatch`);
  if (t === 'object' && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required || []) if (!Object.hasOwn(value, req)) errs.push(`${pathLabel}: missing required ${req}`);
    for (const [k, sub] of Object.entries(schema.properties || {})) if (value[k] !== undefined) errs.push(...schemaErrors(sub, value[k], `${pathLabel}.${k}`));
  }
  if (t === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((v, i) => errs.push(...schemaErrors(schema.items, v, `${pathLabel}[${i}]`)));
  }
  return errs;
}

function schemaOfOkData(templatePath) {
  return OPENAPI_SPEC.paths[templatePath].get.responses['200'].content['application/json'].schema.properties.data;
}

async function listenLoopback(handler) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port, close: () => new Promise((r) => { srv.close(() => r()); srv.closeAllConnections(); }) };
}

test('BFF-1 embedded secret strings scrubbed before truncation on all 17 endpoints', async () => {
  const dir = path.join(TMP, 'canary');
  fs.mkdirSync(dir, { recursive: true });
  const rHex = crypto.randomBytes(12).toString('hex');
  const bearerCan = 'CanBearer' + rHex;
  const basicB64 = Buffer.from('user:' + rHex).toString('base64');
  const pwCan = 'PwVal' + rHex;
  const ghCan = 'ghp_' + crypto.randomBytes(16).toString('hex');
  const hfCan = 'hf_' + crypto.randomBytes(16).toString('hex');
  const jwtSig = 'jwtSig' + crypto.randomBytes(12).toString('hex');
  const jwtCan = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLXBheWxvYWQifQ.' + jwtSig;
  const pemCan = crypto.randomBytes(180).toString('base64');
  const mix = '普通中文业务词 NORMAL_BIZ_WORD Authorization: Bearer ' + bearerCan + ' password="' + pwCan + '" ' + ghCan + ' ' + hfCan + ' ' + jwtCan + ' Basic ' + basicB64 + ' 尾部英文正常词';
  const pemMix = '前置正常说明 ' + '-----BEGIN RSA ' + 'PRIVATE KEY-----\n' + pemCan;

  const consoleFile = path.join(dir, 'c.db');
  const db = openDb(consoleFile);
  db.prepare('INSERT INTO domain (domain_id, name, created_at) VALUES (?,?,?)').run('dom-c', 'Demo', now);
  db.prepare('INSERT INTO org_node (org_id, domain_id, kind, name, source, synced_at) VALUES (?,?,?,?,?,?)').run('org-c', 'dom-c', 'user', 'Org', 'manual', now);
  db.prepare('INSERT INTO object_state (object_ref, domain_id, title, state, version, updated_at) VALUES (?,?,?,?,?,?)').run('obj-c', 'dom-c', mix, 'draft', 0, now);
  db.prepare('INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref, verdict, summary, rule_digest, version_before, version_after, state_before, state_after, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('hf-c', 1, 'dom-c', 'tk-canary', 'obj-c', 'bot', 'b1', 'org', 'org-c', 'pass', pemMix, 'rd', 0, 1, 'draft', 'in_review', now);
  db.prepare('INSERT INTO approval (approval_id, seq, domain_id, target_kind, target_id, signer_org_id, requested_at, request_reason, evidence_digest, version_before) VALUES (?,?,?,?,?,?,?,?,?,?)').run('ap-c', 1, 'dom-c', 'task', 'tk-canary', 'org-c', now, '审批业务正常词 ' + mix, 'ed', 0);
  db.close();
  const dshFile = path.join(dir, 'd.db');
  const ddb = new DatabaseSync(dshFile);
  ddb.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT)');
  ddb.prepare('INSERT INTO ticket VALUES (?,?)').run('tk-canary', JSON.stringify({ id: 'tk-canary', title: mix, assignments: [{ state: 'running', report: { state: 'ready', summary: pemMix } }] }));
  ddb.close();
  const s1aFile = path.join(dir, 's.db');
  const sdb = new DatabaseSync(s1aFile);
  sdb.exec('CREATE TABLE judgments (id TEXT PRIMARY KEY, ts TEXT, task_id TEXT, criterion_id TEXT, verdict TEXT, action TEXT)');
  sdb.prepare('INSERT INTO judgments VALUES (?,?,?,?,?,?)').run('j1', now, 'tk-canary', 'crit-can', 'pass', 'self_answer');
  sdb.close();
  const criteriaDir = path.join(dir, 'criteria');
  fs.mkdirSync(criteriaDir);
  fs.writeFileSync(path.join(criteriaDir, 'crit.json'), JSON.stringify({ criterion_id: 'crit-can', criterion_version: '1', primitive: 'noul', question: '判据业务正常句 ' + mix, threshold_ref: 't-1' }));
  const logFile = path.join(dir, 'acc.log');
  fs.writeFileSync(logFile, `A-01 | 真实通过 | 验收正常说明 ${mix}\nSUMMARY | 真实通过 1 ${hfCan} ${ghCan}\n`);
  const trailFile = path.join(dir, 'trail.jsonl');
  fs.writeFileSync(trailFile, JSON.stringify({ seq: 9, ts: now, action: 'record', taskId: 'tk-canary', verdict: 'pass', subject: mix }) + '\n');
  const bridgeState = path.join(dir, 'bridge.json');
  fs.writeFileSync(bridgeState, JSON.stringify({ tickets: { 'tk-canary': { mode: 'live ' + ghCan, step: 'step ' + hfCan, taskId: 'task ' + ghCan, reworkCount: 1, lastAlert: { ok: true } } } }));
  const lfSrv = await listenLoopback((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'trc1', name: mix, timestamp: now, sessionId: 'worker-tk-canary', tags: ['station-bridge', hfCan, ghCan] }] }));
  });
  const srv = await startAdminServer({ ...baseOptions, overrides: {
    ...baseOptions.overrides, consoleDb: consoleFile, dshDb: dshFile, s1aDb: s1aFile, s1aCriteriaDir: criteriaDir,
    acceptanceLogFile: logFile, sealTrailFile: trailFile, stationBridgeState: bridgeState, langfuseUrl: `http://127.0.0.1:${lfSrv.port}`,
  }, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
  try {
    const b = `http://127.0.0.1:${srv.address().port}`;
    const urls = [...SEVENTEEN_TEMPLATES.map(([, u]) => u), '/admin/v1/observability/traces'];
    const texts = [];
    for (const u of urls) {
      const target = u.replace('/admin/v1/tickets/tk-alpha', '/admin/v1/tickets/tk-canary');
      const r = await getJson(b, target, CREDS.auditor);
      assert.equal(r.status, 200, target + ' ' + r.text.slice(0, 120));
      texts.push(r.text);
    }
    const all = texts.join('\n');
    for (const can of [bearerCan, basicB64, pwCan, ghCan, hfCan, jwtCan, jwtSig, pemCan, pemCan.slice(0, 60), pemCan.slice(-60)]) {
      assert.equal(all.includes(can), false, 'embedded canary leaked: ' + can.slice(0, 12));
    }
    assert.ok(all.includes('普通中文业务词') || all.includes('判据业务正常句'), 'normal Chinese business text kept');
    assert.ok(all.includes('NORMAL_BIZ_WORD'), 'normal English business word kept');
  } finally { await srv.close(); await lfSrv.close(); }
});

test('BFF-2 refuses 3xx redirects on Langfuse and health probes without hitting target origin', async () => {
  let bCount = 0;
  const bSrv = await listenLoopback((req, res) => { bCount += 1; res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); });
  const aSrv = await listenLoopback((req, res) => { res.statusCode = 302; res.setHeader('location', `http://localhost:${bSrv.port}/external`); res.end(); });
  const srv = await startAdminServer({ ...baseOptions, overrides: {
    ...baseOptions.overrides, langfuseUrl: `http://127.0.0.1:${aSrv.port}`,
    egressProbeUrl: `http://127.0.0.1:${aSrv.port}/egress`, agentHttpHealthUrl: `http://127.0.0.1:${aSrv.port}/agent`,
  }, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
  try {
    const b = `http://127.0.0.1:${srv.address().port}`;
    const sum = await getJson(b, '/admin/v1/observability/summary', CREDS.auditor);
    assert.equal(sum.status, 200);
    assert.equal(sum.body.data.available, false);
    assert.equal(sum.body.data.reason, 'langfuse_redirect_refused');
    const tr = await getJson(b, '/admin/v1/observability/traces', CREDS.auditor);
    assert.equal(tr.body.data.available, false);
    assert.deepEqual(tr.body.data.items, []);
    const h = await getJson(b, '/admin/v1/health', CREDS.auditor);
    assert.equal(h.status, 200);
    assert.equal(h.body.data.endpoints.egress_gate.reason, 'redirect_refused');
    assert.equal(h.body.data.endpoints.agent_http.reason, 'redirect_refused');
    assert.equal(bCount, 0);
  } finally { await srv.close(); await aSrv.close(); await bSrv.close(); }
});

test('BFF-3 OpenAPI schema conformance in healthy/degraded/mock modes and BFF-4 URI/query 400s', async () => {
  for (const [template, urlPath] of SEVENTEEN_TEMPLATES) {
    const r = await getJson(BASE, urlPath, CREDS.auditor);
    assert.deepEqual(schemaErrors(schemaOfOkData(template), r.body.data), [], 'main ' + template);
  }
  const mock = await startMockServer({ port: 0 });
  try {
    for (const [template, urlPath] of SEVENTEEN_TEMPLATES) {
      const r = await getJson(`http://127.0.0.1:${mock.address().port}`, urlPath, 'mock-audit-1');
      assert.deepEqual(schemaErrors(schemaOfOkData(template), r.body.data), [], 'mock ' + template);
    }
  } finally { await mock.close(); }

  const probe = await listenLoopback((q, s) => s.end('ok'));
  const closedPort = probe.port;
  await probe.close();
  const degDir = path.join(TMP, 'deg-all');
  const degSrv = await startAdminServer({ ...baseOptions, overrides: {
    consoleDb: path.join(degDir, 'c.db'), dshDb: path.join(degDir, 'd.db'), s1aDb: path.join(degDir, 's.db'),
    s1aCriteriaDir: path.join(degDir, 'criteria'), egressGateDir: path.join(degDir, 'gate'),
    versionFile: path.join(degDir, 'VERSION'), acceptanceLogFile: path.join(degDir, 'acc.log'),
    sealTrailFile: path.join(degDir, 'trail.jsonl'), stationBridgeState: path.join(degDir, 'bridge.json'),
    langfuseUrl: `http://127.0.0.1:${closedPort}`,
  }, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
  try {
    const b = `http://127.0.0.1:${degSrv.address().port}`;
    for (const [template, urlPath] of SEVENTEEN_TEMPLATES) {
      const r = await getJson(b, urlPath, CREDS.auditor);
      assert.equal(r.status, 200, 'degraded status ' + urlPath);
      assert.equal(r.body.ok, true);
      assert.deepEqual(schemaErrors(schemaOfOkData(template), r.body.data), [], 'degraded ' + template);
    }
  } finally { await degSrv.close(); }

  for (const p of ['/admin/v1/tickets/%', '/admin/v1/tickets/%E0%A4%A']) {
    const r = await getJson(BASE, p, CREDS.auditor);
    assert.equal(r.status, 400, p);
    assert.equal(r.body.error.code, 'INVALID_ARGUMENT');
  }
  for (const q of ['/admin/v1/tickets?state=ended&state=running', '/admin/v1/tickets?limit=10&limit=20',
    '/admin/v1/objects?state=draft&state=pass', '/admin/v1/gates/judgments?task_id=a&task_id=b',
    '/admin/v1/observability/traces?ticket_id=a&ticket_id=b']) {
    assert.equal((await getJson(BASE, q, CREDS.auditor)).status, 400, q);
  }
  for (const m of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await getJson(BASE, '/admin/v1/objects', CREDS.auditor, { method: m })).status, 403);
    assert.equal((await getJson(BASE, '/admin/v1/unknown-future-path', CREDS.auditor, { method: m })).status, 403);
  }
  assert.equal((await getJson(BASE, '/admin/v1/health', CREDS.auditor)).status, 200);
});

test('P3 mock planned writes require non-null base_revision body field', async () => {
  const mock = await startMockServer({ port: 0 });
  try {
    const b = `http://127.0.0.1:${mock.address().port}`;
    for (const body of ['{}', '{"base_revision":null}', '{"base_revision":""}']) {
      const r = await getJson(b, '/admin/v1/role-grants', 'mock-admin-1', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'idem-p3-0001' }, body });
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, 'INVALID_ARGUMENT');
    }
    const ok = await getJson(b, '/admin/v1/role-grants', 'mock-admin-1', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'idem-p3-0001' }, body: '{"base_revision":3}' });
    assert.equal(ok.status, 202);
  } finally { await mock.close(); }
});

test('BFF-5 ticket SQL pushdown handles 50k rows well under 50ms per request', async (t) => {
  const perfFile = path.join(TMP, 'perf-dsh.db');
  const db = new DatabaseSync(perfFile);
  db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT); PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
  const ins = db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < 50000; i += 1) {
    const id = i === 25000 ? 'tk-perf-target' : 'tk-perf-' + i;
    const st = i % 100 === 0 ? 'ended' : 'running';
    ins.run(id, JSON.stringify({ id, title: 'perf 标题 ' + i, assignments: [{ state: st, report: { state: 'ready', summary: 's'.repeat(40) } }] }));
  }
  db.exec('COMMIT');
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT value FROM ticket WHERE id = ?').all('tk-perf-target');
  db.close();
  assert.ok(plan.some((r) => String(r.detail).includes('PRIMARY KEY') || String(r.detail).includes('INDEX')), JSON.stringify(plan));

  const srv = await startAdminServer({ ...baseOptions, overrides: { ...baseOptions.overrides, dshDb: perfFile }, env: { ADMIN_BFF_TOKENS_JSON: ENV_TOKENS } });
  try {
    const b = `http://127.0.0.1:${srv.address().port}`;
    const targets = ['/admin/v1/tickets?limit=1', '/admin/v1/tickets?limit=1&state=ended', '/admin/v1/tickets/tk-perf-target', '/admin/v1/tickets/tk-perf-missing'];
    await getJson(b, targets[0], CREDS.auditor);
    const samples = {};
    for (const u of targets) {
      samples[u] = [];
      for (let k = 0; k < 3; k += 1) {
        const start = performance.now();
        const r = await getJson(b, u, CREDS.auditor);
        samples[u].push(Number((performance.now() - start).toFixed(2)));
        if (u.endsWith('missing')) assert.equal(r.status, 404);
        else {
          assert.equal(r.status, 200);
          if (u.includes('state=ended')) assert.equal(r.body.data.items[0].state, 'ended');
        }
      }
      for (const ms of samples[u]) assert.ok(ms < 50, `${u} took ${ms}ms >= 50ms`);
    }
    t.diagnostic('50k ticket perf HTTP ms (3 runs each): ' + JSON.stringify(samples));
  } finally { await srv.close(); }
});

test('S2 follow-up: quoted JSON keys, glpat and scrubDeep shared/circular references', async () => {
  const { sendJson, scrubText } = await import('../src/admin/http.mjs');
  const jp = 'JsonPass' + crypto.randomBytes(8).toString('hex');
  const jt = 'JsonTok' + crypto.randomBytes(8).toString('hex');
  const jk = 'JsonKey' + crypto.randomBytes(8).toString('hex');
  const gl = 'glpat-' + crypto.randomBytes(12).toString('hex');
  const parsed = JSON.parse(scrubText(`{"password":"${jp}","api_key":"${jk}"}`));
  assert.equal(parsed.password, '[REDACTED]');
  assert.equal(parsed.api_key, '[REDACTED]');
  const unquoted = scrubText('password=canaryPass98765');
  assert.ok(unquoted.includes('[REDACTED]') && !unquoted.includes('canaryPass98765'));

  const shared = { note: 'password=' + jp };
  const cyc = { note: 'secret="' + jt + '"' };
  cyc.self = cyc;
  let captured = '';
  sendJson({ writableEnded: false, destroyed: false, writeHead() {}, end(t) { captured = t; } }, 200, { s1: shared, s2: shared, cyc });
  const decoded = JSON.parse(captured);
  assert.ok(!captured.includes(jp) && !captured.includes(jt));
  assert.equal(decoded.s1.note, decoded.s2.note);
  assert.notEqual(decoded.s2, '[CIRCULAR]');
  assert.equal(decoded.cyc.self, '[CIRCULAR]');

  const wdb = openDb(dbs.consoleFile, { applySchema: false });
  wdb.prepare('INSERT INTO object_state (object_ref, domain_id, object_type, title, state, version, updated_at) VALUES (?,?,?,?,?,?,?)').run('obj-json-kv', 'dom-1', 'tech-dev', `{"password":"${jp}","token":"${jt}"} ` + gl, 'draft', 0, now);
  wdb.close();
  const r = await getJson(BASE, '/admin/v1/objects?limit=200', CREDS.auditor);
  assert.ok(!r.text.includes(jp) && !r.text.includes(jt) && !r.text.includes(gl), r.text.slice(0, 200));
  const wdb2 = openDb(dbs.consoleFile, { applySchema: false });
  wdb2.prepare('DELETE FROM object_state WHERE object_ref = ?').run('obj-json-kv');
  wdb2.close();
});

test('formal dispatch: JSON KV on /tickets and /handoffs plus ReDoS bounds', async (t) => {
  const { scrubText } = await import('../src/admin/http.mjs');
  const p1 = 'P' + crypto.randomBytes(10).toString('hex');
  const p2 = 'T' + crypto.randomBytes(10).toString('hex');
  const p3 = 'K' + crypto.randomBytes(10).toString('hex');
  const p4 = 'G' + crypto.randomBytes(10).toString('hex');
  const gl = 'glpat-' + crypto.randomBytes(12).toString('hex');
  const samples = [
    '{"password":"' + p1 + '","keep":1}',
    '{"token":"' + p2 + '"}',
    '{"api_key":"' + p3 + '"}',
    'password=' + p1 + ',next',
    'token: "' + p2 + '";tail',
    'password=' + p3 + '}',
    '{"password":"escaped\\"' + p1 + '"}',
    gl,
  ];
  const scrubbedAll = samples.map((s) => scrubText(s)).join('\n');
  assert.ok(JSON.parse(scrubbedAll.split('\n')[0]).keep === 1);
  for (const c of [p1, p2, p3, p4, gl]) assert.equal(scrubbedAll.includes(c), false);

  const ddbW = new DatabaseSync(dbs.dshFile);
  ddbW.prepare('INSERT INTO ticket (id, value) VALUES (?,?)').run('tk-json-kv-live', JSON.stringify({
    id: 'tk-json-kv-live', title: '{"token":"' + p2 + '","api_key":"' + p3 + '"} ' + gl, createdAt: now,
    assignments: [{ state: 'running', report: { state: 'ready', summary: '{"password":"' + p1 + '"}' } }],
  }));
  ddbW.close();
  const cdbW = openDb(dbs.consoleFile, { applySchema: false });
  cdbW.prepare('INSERT INTO handoff_record (receipt_id, seq, domain_id, task_id, object_ref, from_kind, from_ref, to_kind, to_ref, verdict, summary, rule_digest, version_before, version_after, state_before, state_after, ts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('hf-json-kv-live', 777001, 'dom-1', 'tk-json-kv-live', 'obj-json-kv-live', 'bot', 'bot-1', 'org', 'org-lead', 'pass', '{"password":"' + p1 + '","api_key":"' + p3 + '"}', 'rd', 0, 1, 'draft', 'in_review', now);
  cdbW.close();
  try {
    for (const u of ['/admin/v1/tickets', '/admin/v1/tickets/tk-json-kv-live', '/admin/v1/handoffs?limit=200']) {
      const r = await getJson(BASE, u, CREDS.auditor);
      assert.equal(r.status, 200, u);
      for (const c of [p1, p2, p3, gl]) assert.equal(r.text.includes(c), false, u + ' leaked');
    }
  } finally {
    const ddbD = new DatabaseSync(dbs.dshFile);
    ddbD.prepare('DELETE FROM ticket WHERE id = ?').run('tk-json-kv-live');
    ddbD.close();
    const cdbD = openDb(dbs.consoleFile, { applySchema: false });
    cdbD.prepare('DELETE FROM handoff_record WHERE receipt_id = ?').run('hf-json-kv-live');
    cdbD.close();
  }

  const dosSamples = {
    unclosedQuote100KB: 'password="' + 'a'.repeat(100 * 1024),
    repeatedPrefix20k: 'password:'.repeat(20000),
    unclosedEscaped100KB: 'password="' + '\\"'.repeat(50 * 1024),
  };
  const timings = {};
  for (const [k, text] of Object.entries(dosSamples)) {
    const t0 = performance.now();
    const out = scrubText(text);
    timings[k] = Number((performance.now() - t0).toFixed(3));
    assert.ok(timings[k] < 50, `${k} took ${timings[k]}ms`);
    assert.ok(out.length < 200);
  }
  t.diagnostic('ReDoS scrubText ms: ' + JSON.stringify(timings));
});
