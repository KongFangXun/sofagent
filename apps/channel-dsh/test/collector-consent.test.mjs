// apps/channel-dsh/test/collector-consent.test.mjs · RP26-K02 采集会话级授权
// 覆盖：consent 签发/校验往返、篡改/过期/缺失拒绝、receiver 四要件落盘与 401/403 不落盘、
// console t1 签发路由（t2/t3 403）、daemon push --dry-run 零网络、handlePush 代签三键。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  signConsent,
  verifyConsent,
  validateIngestConsent,
  createContextReceiver,
} from '../station/context-collector/receiver.mjs';
import { sha256Hex, previewDryRunDigest } from '../station/context-collector/lib.mjs';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueToken, issueBotToken, issueScopedToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k02-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readRows(dataDir) {
  const out = [];
  for (const name of fs.readdirSync(dataDir)) {
    if (!/^items-\d{8}\.jsonl$/.test(name)) continue;
    for (const line of fs.readFileSync(path.join(dataDir, name), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

async function startReceiver(t, extra = {}) {
  const token = extra.token || crypto.randomBytes(24).toString('hex');
  const dataDir = extra.dataDir || path.join(makeTmp(t), 'inbox');
  const rx = createContextReceiver({ host: '127.0.0.1', ...extra, dataDir, token });
  const bound = await rx.start(0, '127.0.0.1');
  t.after(async () => { await rx.close(); });
  return { rx, dataDir, token, baseUrl: `http://127.0.0.1:${bound.port}` };
}

function consentEnvelope(items, { sessionId, token: key, sessionPath } = {}) {
  const digest = previewDryRunDigest(items);
  const consentToken = signConsent({
    sessionId,
    dryRunDigest: digest,
    expiresAt: new Date(Date.now() + 900000),
    key,
  });
  return {
    batchId: crypto.randomUUID(),
    source: 'workbuddy',
    dataType: 'session',
    sessionId,
    session_id: sessionId,
    dry_run_digest: digest,
    consent_token: consentToken,
    ...(sessionPath ? { session_path: sessionPath } : {}),
    items: items.map((it, i) => ({
      seq: i + 1,
      role: it.role || 'user',
      kind: it.kind || 'message',
      text: it.text,
      rawBytes: Buffer.byteLength(it.text, 'utf8'),
      fingerprint: sha256Hex(`${i}:${it.text}`),
    })),
  };
}

async function postIngest(baseUrl, token, body) {
  return fetch(`${baseUrl}/v1/context/ingest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('① sign/verify 往返通过', () => {
  const key = crypto.randomBytes(24).toString('hex');
  const token = signConsent({
    sessionId: 'sess-1',
    dryRunDigest: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 900000),
    key,
  });
  assert.deepEqual(verifyConsent(token, { sessionId: 'sess-1', dryRunDigest: 'a'.repeat(64), key }), { ok: true });
});

test('② 篡改 sessionId / dryRunDigest 均 CONSENT_MISMATCH', () => {
  const key = crypto.randomBytes(24).toString('hex');
  const token = signConsent({
    sessionId: 'sess-1',
    dryRunDigest: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 900000),
    key,
  });
  assert.equal(verifyConsent(token, { sessionId: 'sess-2', dryRunDigest: 'a'.repeat(64), key }).code, 'CONSENT_MISMATCH');
  assert.equal(verifyConsent(token, { sessionId: 'sess-1', dryRunDigest: 'b'.repeat(64), key }).code, 'CONSENT_MISMATCH');
});

test('③ 过期 token 拒绝', () => {
  const key = crypto.randomBytes(24).toString('hex');
  const token = signConsent({
    sessionId: 'sess-1',
    dryRunDigest: 'a'.repeat(64),
    expiresAt: new Date(Date.now() - 1000),
    key,
  });
  assert.equal(verifyConsent(token, { sessionId: 'sess-1', dryRunDigest: 'a'.repeat(64), now: Date.now(), key }).ok, false);
});

test('④ 缺 consent_token / session_id / dry_run_digest 拒绝', () => {
  const key = crypto.randomBytes(24).toString('hex');
  const env = { CONTEXT_INGEST_TOKEN: key };
  assert.equal(validateIngestConsent({ body: { session_id: 's1', dry_run_digest: 'a'.repeat(64) }, env }).code, 'CONSENT_MISMATCH');
  assert.equal(validateIngestConsent({ body: { consent_token: 'x.y', dry_run_digest: 'a'.repeat(64) }, env }).code, 'CONSENT_MISMATCH');
  assert.equal(validateIngestConsent({ body: { consent_token: 'x.y', session_id: 's1' }, env }).code, 'CONSENT_MISMATCH');
});

test('⑤ 四要件齐 → 落 pending_review', async (t) => {
  const s = await startReceiver(t);
  const env = consentEnvelope([{ text: '第一条待审经验条目' }], { sessionId: 's-happy', token: s.token });
  const r = await postIngest(s.baseUrl, s.token, env);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(readRows(s.dataDir).length, 1);
});

test('⑥ 缺 consent 或 digest 不符 → 401 不落盘', async (t) => {
  const s = await startReceiver(t);
  const noToken = consentEnvelope([{ text: 'x' }], { sessionId: 's-bad', token: s.token });
  delete noToken.consent_token;
  let r = await postIngest(s.baseUrl, s.token, noToken);
  assert.equal(r.status, 401);

  const badDigest = consentEnvelope([{ text: 'x' }], { sessionId: 's-bad2', token: s.token });
  badDigest.dry_run_digest = 'b'.repeat(64);
  r = await postIngest(s.baseUrl, s.token, badDigest);
  assert.equal(r.status, 401);

  assert.equal(readRows(s.dataDir).length, 0);
});

test('⑦ session_path 不在白名单 → 403 OUT_OF_SCOPE 不落盘', async (t) => {
  const roots = [path.join(makeTmp(t), 'roots')];
  fs.mkdirSync(roots[0], { recursive: true });
  const s = await startReceiver(t, { sessionRoots: roots });
  const env = consentEnvelope([{ text: 'x' }], { sessionId: 's-scope', token: s.token, sessionPath: '/etc/passwd' });
  const r = await postIngest(s.baseUrl, s.token, env);
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'OUT_OF_SCOPE');
  assert.equal(readRows(s.dataDir).length, 0);
});

// ---- console 侧：seed db + 三类 token ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k02-console-'));
const dbFile = path.join(tmpDir, 'console.db');
const seedRun = spawnSync(process.execPath, [
  path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2',
], { cwd: REPO, encoding: 'utf8', env: process.env });
assert.equal(seedRun.status, 0, `seed.mjs 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmpDir, 'export.json'));
const db = openDb(dbFile);

const t1Token = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2Token = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;
const t3Issued = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] });
assert.ok(t3Issued.ok, JSON.stringify(t3Issued.error));
const t3Token = t3Issued.token;

const ingestToken = crypto.randomBytes(24).toString('hex');
const consoleServer = createConsoleServer({
  db,
  ontology,
  contextStore: {
    ingestUrl: 'http://127.0.0.1:1/v1/context/ingest',
    ingestToken,
    verifiedDir: path.join(tmpDir, 'verified'),
  },
});
await new Promise((r) => consoleServer.listen(0, '127.0.0.1', r));
const consoleBase = `http://127.0.0.1:${consoleServer.address().port}`;
test.after(async () => { await new Promise((r) => consoleServer.close(r)); });

test('⑧ consent 签发路由：t1 200；t2 403；t3 403', async () => {
  const digest = crypto.randomBytes(32).toString('hex');
  const body = { sessionId: 's-route', dryRunDigest: digest };
  const ok = await fetch(`${consoleBase}/v1/context/consent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${t1Token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.ok, true);
  assert.ok(j.consentToken);
  assert.deepEqual(verifyConsent(j.consentToken, { sessionId: 's-route', dryRunDigest: digest, key: ingestToken }), { ok: true });

  for (const tok of [t2Token, t3Token.token || t3Token]) {
    const r = await fetch(`${consoleBase}/v1/context/consent`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 403);
  }
});

test('⑨ daemon push --dry-run：预览行 + DRY_RUN_DIGEST 末行，零网络请求', async (t) => {
  const base = makeTmp(t);
  const sessionsDir = path.join(base, 'sessions');
  const stagingDir = path.join(base, 'staging');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const sessionFile = path.join(sessionsDir, 'sess-dry.jsonl');
  fs.writeFileSync(sessionFile, JSON.stringify({ role: 'user', content: '第一条待推条目' }) + '\n');

  let requests = 0;
  const stub = http.createServer((req, res) => {
    requests += 1;
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());

  const config = {
    allowedRoots: [sessionsDir],
    sessionRoots: [sessionsDir],
    memoryRoots: [],
    stagingDir,
    push: { url: `http://127.0.0.1:${stub.address().port}/v1/context/ingest`, tokenEnv: 'PUSH_TOKEN_ENV', timeoutMs: 2000 },
  };
  const configPath = path.join(base, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config));
  const daemonPath = path.join(REPO, 'apps/channel-dsh/station/context-collector/daemon.mjs');
  const run = spawnSync(process.execPath, [
    daemonPath, 'push', '--session', 'sess-dry', '--config', configPath, '--dry-run',
  ], { encoding: 'utf8', env: process.env });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.ok(lines[lines.length - 1].startsWith('DRY_RUN_DIGEST='));
  assert.equal(requests, 0, 'dry-run 不得发网络请求');
});

test('⑩ handlePush 转发前代签 consent 三键，stub receiver 校验通过', async (t) => {
  const captured = [];
  const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      captured.push(JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, batch_hash: 'h1' }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());

  const srv = createConsoleServer({
    db,
    ontology,
    contextStore: {
      ingestUrl: `http://127.0.0.1:${stub.address().port}/v1/context/ingest`,
      ingestToken,
      verifiedDir: path.join(tmpDir, 'verified2'),
    },
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const r = await fetch(`http://127.0.0.1:${srv.address().port}/v1/context/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${t3Token.token || t3Token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'context', request_id: `k02-10-${crypto.randomBytes(4).toString('hex')}`, text: '代签校验用条目' }),
  });
  assert.equal(r.status, 200);
  assert.equal(captured.length, 1);
  const body = captured[0];
  assert.ok(body.consent_token);
  assert.ok(body.session_id);
  assert.ok(body.dry_run_digest);
  assert.deepEqual(verifyConsent(body.consent_token, {
    sessionId: body.session_id,
    dryRunDigest: body.dry_run_digest,
    key: ingestToken,
  }), { ok: true });
});

test('⑪ daemon push 选会话文件须过 allowedRoots 白名单：越界拒（exit 2），白名单内放行', async (t) => {
  const base = makeTmp(t);
  const allowedDir = path.join(base, 'allowed');
  const outsideDir = path.join(base, 'outside');
  const stagingDir = path.join(base, 'staging');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'sess-out.jsonl'), JSON.stringify({ role: 'user', content: '白名单外会话机密条目' }) + '\n');
  fs.writeFileSync(path.join(allowedDir, 'sess-in.jsonl'), JSON.stringify({ role: 'user', content: '白名单内会话条目' }) + '\n');

  const baseConfig = {
    memoryRoots: [],
    stagingDir,
    push: { url: 'http://127.0.0.1:1/v1/context/ingest', tokenEnv: 'PUSH_TOKEN_ENV', timeoutMs: 2000 },
  };
  const daemonPath = path.join(REPO, 'apps/channel-dsh/station/context-collector/daemon.mjs');

  // 越界：sessionRoots 指向 outside，allowedRoots 仅 allowed → 视同未找到，exit 2，无预览无 digest
  const outCfg = path.join(base, 'config-out.json');
  fs.writeFileSync(outCfg, JSON.stringify({ ...baseConfig, allowedRoots: [allowedDir], sessionRoots: [outsideDir] }));
  const outRun = spawnSync(process.execPath, [
    daemonPath, 'push', '--session', 'sess-out', '--config', outCfg, '--dry-run',
  ], { encoding: 'utf8', env: process.env });
  assert.equal(outRun.status, 2, outRun.stderr);
  assert.ok(!outRun.stdout.includes('DRY_RUN_DIGEST='));
  assert.ok(!outRun.stdout.includes('白名单外会话机密条目'));
  assert.ok(outRun.stderr.includes('未在 sessionRoots 白名单内找到会话文件'));

  // 对照：文件在 allowed 内、sessionRoots=[allowed] → exit 0，末行出 digest
  const inCfg = path.join(base, 'config-in.json');
  fs.writeFileSync(inCfg, JSON.stringify({ ...baseConfig, allowedRoots: [allowedDir], sessionRoots: [allowedDir] }));
  const inRun = spawnSync(process.execPath, [
    daemonPath, 'push', '--session', 'sess-in', '--config', inCfg, '--dry-run',
  ], { encoding: 'utf8', env: process.env });
  assert.equal(inRun.status, 0, inRun.stderr);
  assert.ok(inRun.stdout.includes('DRY_RUN_DIGEST='));
});
