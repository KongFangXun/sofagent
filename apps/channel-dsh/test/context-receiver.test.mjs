import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync, fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createContextReceiver,
  parseReceiverArgs,
  openContextDatabase,
  redactServerText,
  signConsent,
  verifyConsent,
  LOCK_FILE_NAME,
} from '../station/context-collector/receiver.mjs';
import { runDropboxOnce, validateDropboxPushUrl, sliceTextByByteBudget } from '../station/context-collector/dropbox.mjs';
import { runOnce } from '../station/context-collector/daemon.mjs';
import { sha256Hex, redactSecrets, previewDryRunDigest } from '../station/context-collector/lib.mjs';
import { scanSecrets, scanSelfContainment } from '../station/gate-v2.mjs';
import { releaseComplianceScan } from '../station/outbound-guard.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
const COLLECTOR_DIR = path.join(REPO_ROOT, 'apps', 'channel-dsh', 'station', 'context-collector');
const RECEIVER_PATH = path.join(COLLECTOR_DIR, 'receiver.mjs');
const DROPBOX_PATH = path.join(COLLECTOR_DIR, 'dropbox.mjs');
const REVIEW_PATH = path.join(COLLECTOR_DIR, 'review.mjs');
const RECEIVER_URL = pathToFileURL(RECEIVER_PATH).href;
const LIB_URL = pathToFileURL(path.join(COLLECTOR_DIR, 'lib.mjs')).href;

function makeTmp(t, prefix = 'ctx-recv-test-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.chmodSync(base, 0o700); } catch { /* ignore */ }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return base;
}

function makeToken() {
  return crypto.randomBytes(24).toString('hex');
}

function makeEnvName() {
  return 'CTX_INGEST_TEST_' + crypto.randomBytes(6).toString('hex').toUpperCase();
}

async function startReceiver(t, extra = {}) {
  const dataDir = extra.dataDir || path.join(makeTmp(t), 'inbox-data');
  const token = extra.token || makeToken();
  currentConsentKey = token;
  const rx = createContextReceiver({ host: '127.0.0.1', ...extra, dataDir, token });
  const bound = await rx.start(extra.port !== undefined ? extra.port : 0, '127.0.0.1');
  t.after(async () => { await rx.close(); });
  return { rx, dataDir, token, port: bound.port, baseUrl: `http://127.0.0.1:${bound.port}` };
}

function authHeaders(token, extra = {}) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra };
}

let currentConsentKey = '';
function setConsentKeyForTest(k) { currentConsentKey = k; }

function makeEnvelope(items, extra = {}) {
  const consentKey = extra.consentKey || currentConsentKey;
  delete extra.consentKey;
  const sessionId = 'sess-test-' + crypto.randomBytes(3).toString('hex');
  const base = {
    batchId: crypto.randomUUID(),
    source: 'workbuddy',
    dataType: 'session',
    sessionId,
    originPathHash: crypto.randomBytes(8).toString('hex'),
    capturedAt: new Date().toISOString(),
    privacy_scope: 'project',
    items: items.map((it, idx) => ({
      seq: idx + 1,
      role: it.role || 'user',
      kind: it.kind || 'message',
      text: it.text,
      rawBytes: Buffer.byteLength(it.text),
      fingerprint: sha256Hex(`${idx}:${it.text}`),
      ...(it.toolName ? { toolName: it.toolName } : {}),
    })),
    sourceEventKeys: items.map((it, idx) => sha256Hex(`${idx}:${it.text}`)),
    ...extra,
  };
  const finalSessionId = base.sessionId;
  const dryRunDigest = previewDryRunDigest(items);
  base.session_id = finalSessionId;
  base.dry_run_digest = dryRunDigest;
  if (consentKey) {
    base.consent_token = signConsent({
      sessionId: finalSessionId,
      dryRunDigest,
      expiresAt: new Date(Date.now() + 900000),
      key: consentKey,
    });
  }
  return base;
}

function rawHttp({ port, method = 'POST', pathname = '/v1/context/ingest', headers = {}, chunks = [] }) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => {
        const text = Buffer.concat(bufs).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', () => resolve({ status: 0, text: '', json: null, errored: true }));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

function listDetailFiles(dataDir) {
  if (!fs.existsSync(dataDir)) return [];
  return fs.readdirSync(dataDir).filter((n) => /^items-\d{8}\.jsonl$/.test(n)).sort();
}

function readDetailLines(dataDir) {
  const out = [];
  for (const name of listDetailFiles(dataDir)) {
    const content = fs.readFileSync(path.join(dataDir, name), 'utf8');
    for (const line of content.split('\n')) {
      if (line.trim()) out.push({ line, rec: JSON.parse(line) });
    }
  }
  return out;
}

function runNodeCli(scriptPath, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function writeTempWorker(baseDir, name, source) {
  const p = path.join(baseDir, name);
  fs.writeFileSync(p, source, { mode: 0o600 });
  return p;
}

test('1. healthz 免鉴权；无/错 token 401 零写盘；非 JSON 415；超 max-body 流式 413', async (t) => {
  const token = makeToken();
  const maxBodyBytes = 4096;
  const s = await startReceiver(t, { token, maxBodyBytes });
  const listBefore = fs.readdirSync(s.dataDir).sort();

  const h = await fetch(`${s.baseUrl}/healthz`);
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { ok: true });

  const rNoTok = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(makeEnvelope([{ text: 'a' }])),
  });
  assert.equal(rNoTok.status, 401);
  assert.deepEqual(await rNoTok.json(), { ok: false, code: 'UNAUTHORIZED' });

  const rBadTok = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(makeToken()), body: JSON.stringify(makeEnvelope([{ text: 'b' }])),
  });
  assert.equal(rBadTok.status, 401);
  assert.equal((await rBadTok.json()).ok, false);
  assert.deepEqual(fs.readdirSync(s.dataDir).sort(), listBefore, '401 不得新增或改动任何数据目录文件');

  const rBadCt = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' }, body: '{}',
  });
  assert.equal(rBadCt.status, 415);
  assert.equal((await rBadCt.json()).ok, false);

  const bigChunks = Array.from({ length: 8 }, () => Buffer.alloc(2048, 97));
  const rStream413 = await rawHttp({
    port: s.port,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    chunks: bigChunks,
  });
  assert.equal(rStream413.status, 413);
  assert.equal(rStream413.json.ok, false);

  const rLen413 = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(token), body: JSON.stringify(makeEnvelope([{ text: 'x'.repeat(10000) }])),
  });
  assert.equal(rLen413.status, 413);

  assert.deepEqual(fs.readdirSync(s.dataDir).sort(), listBefore, '超限请求不得落详情文件');

  for (const badBody of ['{broken']) {
    const rb = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: badBody,
    });
    assert.equal(rb.status, 400, `bad body 应 400: ${badBody}`);
    assert.equal((await rb.json()).ok, false);
  }
  for (const badBody of ['[]', '"str"', '{}', '{"items":[]}', '{"items":[{}]}']) {
    const rb = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: badBody,
    });
    assert.equal(rb.status, 401, `缺 consent 应 401: ${badBody}`);
    assert.equal((await rb.json()).ok, false);
  }

  const r404 = await fetch(`${s.baseUrl}/v1/unknown`);
  assert.equal(r404.status, 404);
  assert.equal((await r404.json()).code, 'NOT_FOUND');
});

test('2. 二次脱敏、家目录前缀去用户名、role 白名单、0600/0700 与索引列', async (t) => {
  const s = await startReceiver(t);
  const srvSecret = crypto.randomBytes(14).toString('hex');
  const homeU = '/Us' + 'ers/alice/x.jsonl';
  const homeH = '/home/bob/a.md';
  const env = makeEnvelope(
    [
      { role: 'user', text: `经验 api_${'key'}: ${srvSecret} 参考 ${homeU} 与 ${homeH}` },
      { role: 'admin_verified', text: '第二条结论' },
      { role: 'assistant', text: '第三条结论', toolName: 'Bash' },
    ],
    { source_file: homeU, source: 'workbuddy' },
  );

  const res = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(env),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.duplicate, false);
  assert.equal(body.accepted, 3);

  assert.equal((fs.statSync(s.dataDir).mode & 0o777), 0o700);
  const files = listDetailFiles(s.dataDir);
  assert.equal(files.length, 1);
  const detailPath = path.join(s.dataDir, files[0]);
  assert.equal((fs.statSync(detailPath).mode & 0o777), 0o600);

  const rawDetail = fs.readFileSync(detailPath, 'utf8');
  assert.ok(!rawDetail.includes(srvSecret));
  assert.ok(!rawDetail.includes('alice/'), 'alice 家目录段不得残留');
  assert.ok(!rawDetail.includes('bob'), 'bob 用户名段不得残留');

  const rows = rawDetail.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].meta.role, 'user');
  assert.equal(rows[1].meta.role, 'unknown', '伪造 admin_verified 角色须收敛为 unknown');
  assert.equal(rows[2].meta.role, 'assistant');
  assert.equal(rows[0].meta.source_ref, '<home>/x.jsonl');
  assert.ok(rows[0].text.includes('<home>/x.jsonl') && rows[0].text.includes('<home>/a.md'));
  for (const r of rows) assert.equal(r.review_status, 'pending_review');

  assert.ok(!redactServerText(homeU).includes('alice'));
  assert.ok(!redactServerText(homeH).includes('bob'));
  assert.ok(!redactServerText('/ro' + 'ot/a/b').includes('/ro' + 'ot'));

  assert.equal((fs.statSync(s.rx.dbPath).mode & 0o777), 0o600);
  const db = new DatabaseSync(s.rx.dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT batch_hash, item_count, review_state FROM context_inbox_index WHERE batch_hash = ?').get(body.batch_hash);
    assert.ok(row);
    assert.equal(Number(row.item_count), 3);
    assert.equal(row.review_state, 'pending_review');
  } finally {
    db.close();
  }
});

test('3. 幂等去重跨重启；进程内锁防重与死 pid 陈旧锁自动清理', async (t) => {
  const base = makeTmp(t);
  const dataDir = path.join(base, 'inbox');
  const token = makeToken();
  currentConsentKey = token;
  const env = makeEnvelope([{ text: '第一条结论' }, { text: '第二条经验' }], { sessionId: 'fixed-session-1' });

  const rx1 = createContextReceiver({ dataDir, token });
  await rx1.start(0, '127.0.0.1');
  assert.throws(() => createContextReceiver({ dataDir, token }), /排他锁|活跃/);
  assert.ok(fs.existsSync(path.join(dataDir, LOCK_FILE_NAME)));

  const port1 = rx1.server.address().port;
  const r1 = await fetch(`http://127.0.0.1:${port1}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(token), body: JSON.stringify(env),
  });
  const j1 = await r1.json();
  assert.equal(j1.accepted, 2);

  const r2 = await fetch(`http://127.0.0.1:${port1}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(token), body: JSON.stringify(env),
  });
  const j2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(j2.duplicate, true);
  assert.equal(j2.accepted, 0);
  assert.equal(j2.batch_hash, j1.batch_hash);
  assert.equal(readDetailLines(dataDir).length, 2);
  await rx1.close();
  assert.ok(!fs.existsSync(path.join(dataDir, LOCK_FILE_NAME)), 'close 后锁文件须清理');

  const rx2 = createContextReceiver({ dataDir, token });
  await rx2.start(0, '127.0.0.1');
  const port2 = rx2.server.address().port;
  const r3 = await fetch(`http://127.0.0.1:${port2}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(token), body: JSON.stringify(env),
  });
  const j3 = await r3.json();
  assert.equal(j3.duplicate, true);
  assert.equal(readDetailLines(dataDir).length, 2);
  await rx2.close();

  const tmpProc = spawn(process.execPath, ['-e', '']);
  const deadPid = tmpProc.pid;
  await new Promise((r) => tmpProc.on('exit', r));
  fs.writeFileSync(path.join(dataDir, LOCK_FILE_NAME), JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }), { mode: 0o600 });
  const rx3 = createContextReceiver({ dataDir, token });
  await rx3.start(0, '127.0.0.1');
  t.after(() => rx3.close());
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, LOCK_FILE_NAME), 'utf8')).pid, process.pid);
});

test('4. 落盘失败返回 500 PERSIST_FAILED，jsonl 锁内补偿截断不留孤儿数据', async (t) => {
  const s = await startReceiver(t);
  const env1 = makeEnvelope([{ text: '正常批次一' }], { sessionId: 's-persist-1' });
  const r1 = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(env1),
  });
  assert.equal(r1.status, 200);
  const detailFile = path.join(s.dataDir, listDetailFiles(s.dataDir)[0]);
  const sizeBefore = fs.statSync(detailFile).size;
  const linesBefore = readDetailLines(s.dataDir).length;

  const breaker = new DatabaseSync(s.rx.dbPath);
  breaker.exec(`CREATE TRIGGER inject_persist_fail BEFORE INSERT ON context_inbox_index
    WHEN new.source = 'force-fail-src' BEGIN SELECT RAISE(FAIL, 'injected_fail'); END;`);
  breaker.close();
  const envFail = makeEnvelope([{ text: '必须失败并回滚的批次内容A' }, { text: '必须失败并回滚的批次内容B' }], { source: 'force-fail-src', sessionId: 's-persist-2' });
  const rFail = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(envFail),
  });
  assert.equal(rFail.status, 500);
  assert.deepEqual(await rFail.json(), { ok: false, code: 'PERSIST_FAILED' });
  assert.equal(fs.statSync(detailFile).size, sizeBefore, '失败后详情文件须截回写入前字节锚点');
  assert.equal(readDetailLines(s.dataDir).length, linesBefore);

  fs.chmodSync(s.dataDir, 0o555);
  try {
    const rRo = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(makeEnvelope([{ text: '只读目录批次' }], { sessionId: 's-persist-3' })),
    });
    assert.ok(rRo.status >= 400);
    assert.equal((await rRo.json()).ok, false);
  } finally {
    fs.chmodSync(s.dataDir, 0o700);
  }
  assert.equal(fs.statSync(detailFile).size, sizeBefore);

  const cleaner = new DatabaseSync(s.rx.dbPath);
  cleaner.exec('DROP TRIGGER inject_persist_fail');
  cleaner.close();
  const rOk = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify({ ...envFail, source: 'workbuddy' }),
  });
  assert.equal(rOk.status, 200);
  assert.equal((await rOk.json()).accepted, 2);
});

test('5. stats 鉴权与初始 pending 口径、空/短 token 拒启动', async (t) => {
  const token = makeToken();
  const s = await startReceiver(t, { token });
  const unauth = await fetch(`${s.baseUrl}/v1/context/stats`);
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).code, 'UNAUTHORIZED');

  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token),
      body: JSON.stringify(makeEnvelope([{ text: `item-${i}-a` }, { text: `item-${i}-b` }])),
    });
    assert.equal(r.status, 200);
  }
  const okRes = await fetch(`${s.baseUrl}/v1/context/stats`, { headers: { authorization: `Bearer ${token}` } });
  const { ok, data } = await okRes.json();
  assert.equal(ok, true);
  assert.equal(data.total_batches, 3);
  assert.equal(data.pending_review_items, 6);
  assert.equal(data.total_items, 6);
  assert.equal(data.approved_items, 0);
  assert.equal(data.rejected_items, 0);
  assert.equal(data.disk_dir_mode_ok, true);

  assert.throws(() => createContextReceiver({ dataDir: s.dataDir, token: 'short-token' }), /16/);
});

test('6. daemon.mjs → receiver.mjs 真对接：成功归档、断网保留 outbox、恢复补推', async (t) => {
  const base = makeTmp(t);
  const sessionsDir = path.join(base, 'sessions');
  const stagingDir = path.join(base, 'staging');
  fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sessionsDir, 0o700);

  const token = makeToken();
  const tokenEnv = makeEnvName();
  process.env[tokenEnv] = token;
  t.after(() => { delete process.env[tokenEnv]; });

  const s = await startReceiver(t, { token });
  let currentPort = s.port;
  const secretVal = 'sk-' + crypto.randomBytes(12).toString('hex');
  const sessionFile = path.join(sessionsDir, 'sess-int-1.jsonl');
  fs.writeFileSync(sessionFile, JSON.stringify({ role: 'user', content: `部署笔记 api_${'key'}=${secretVal}` }) + '\n');

  const makeCfg = () => ({
    allowedRoots: [sessionsDir],
    sessionRoots: [sessionsDir],
    memoryRoots: [],
    stagingDir,
    push: { url: `http://127.0.0.1:${currentPort}/v1/context/ingest`, tokenEnv, timeoutMs: 2000 },
  });
  const outboxFiles = () => fs.readdirSync(path.join(stagingDir, 'outbox')).filter((f) => f.endsWith('.json'));
  const sentFiles = () => fs.readdirSync(path.join(stagingDir, 'outbox-sent')).filter((f) => f.endsWith('.json'));

  // 截获 pushOutbox 发出的请求体（磁盘批次失败时不回写，故只能从出站 body 观测）
  const capturedBodies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    capturedBodies.push(JSON.parse(init.body));
    return origFetch(url, init);
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const r1 = await runOnce(makeCfg());
  assert.equal(r1.exportedItems, 1);
  assert.equal(r1.pushed, 1);
  assert.equal(outboxFiles().length, 0);
  assert.equal(sentFiles().length, 1);
  const detailRaw1 = readDetailLines(s.dataDir).map((x) => x.line).join('\n');
  assert.ok(!detailRaw1.includes(secretVal));

  await s.rx.close();
  fs.appendFileSync(sessionFile, JSON.stringify({ role: 'assistant', content: '隧道恢复后须补推的离线经验段' }) + '\n');
  const rDown1 = await runOnce(makeCfg());
  assert.equal(rDown1.pushFailed, 1);
  assert.equal(rDown1.pushed, 0);
  assert.equal(outboxFiles().length, 1);
  assert.equal(sentFiles().length, 1);
  // ① pushOutbox 遗留补推队列：发出的 dry_run_digest 须与 previewDryRunDigest(parsed.items) 同式
  assert.ok(capturedBodies.length >= 1, '至少应有 1 个投递体');
  const pushedEnv = capturedBodies[0];
  assert.equal(pushedEnv.dry_run_digest, previewDryRunDigest(pushedEnv.items), 'pushOutbox dry_run_digest 须为 previewDryRunDigest 同式');
  assert.deepEqual(verifyConsent(pushedEnv.consent_token, {
    sessionId: pushedEnv.session_id,
    dryRunDigest: pushedEnv.dry_run_digest,
    key: token,
  }), { ok: true });

  const rDown2 = await runOnce(makeCfg());
  assert.equal(rDown2.exportedItems, 0);
  assert.equal(outboxFiles().length, 1);

  const rx2 = createContextReceiver({ dataDir: s.dataDir, token });
  const b2 = await rx2.start(0, '127.0.0.1');
  t.after(() => rx2.close());
  currentPort = b2.port;

  const rRecover = await runOnce(makeCfg());
  assert.equal(rRecover.pushed, 1);
  assert.equal(rRecover.remaining, 0);
  assert.equal(outboxFiles().length, 0);
  assert.equal(sentFiles().length, 2);
  const allDetail = readDetailLines(s.dataDir).map((x) => x.line).join('\n');
  assert.ok(allDetail.includes('隧道恢复后须补推的离线经验段'));
});

test('7. dropbox 小文件 E2E 脱敏进 done 与失败保留；切片纯函数确定性', async (t) => {
  const base = makeTmp(t);
  const dropDir = path.join(base, 'dropbox');
  fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const token = makeToken();
  const tokenEnv = makeEnvName();

  const sampleText = '第一行内容\n' + '超'.repeat(5000) + '\n尾行无换行';
  const slicesA = sliceTextByByteBudget(sampleText, 1024);
  const slicesB = sliceTextByByteBudget(sampleText, 1024);
  assert.deepEqual(slicesA, slicesB);
  assert.equal(slicesA.join(''), sampleText);
  for (const s of slicesA) assert.ok(Buffer.byteLength(s) <= 1024);

  const s = await startReceiver(t, { token });
  const secret = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(path.join(dropDir, 'note1.md'), `# 豆包经验导出\napi_${'key'}: ${secret}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dropDir, 'note2.txt'), '纯文本交付清单：甲、乙、丙\n', { mode: 0o600 });

  const cli = await runNodeCli(DROPBOX_PATH, [
    '--dir', dropDir, '--push-url', `${s.baseUrl}/v1/context/ingest`, '--token-env', tokenEnv, '--once',
  ], { [tokenEnv]: token });
  assert.equal(cli.code, 0, `dropbox CLI 失败: ${cli.stderr}\n${cli.stdout}`);
  const summary = JSON.parse(cli.stdout.trim());
  assert.equal(summary.pushed, 2);
  assert.equal(summary.failed, 0);

  assert.deepEqual(fs.readdirSync(dropDir).filter((n) => n !== 'done'), []);
  const doneDir = path.join(dropDir, 'done');
  assert.equal((fs.statSync(doneDir).mode & 0o777), 0o700);
  const archived = fs.readdirSync(doneDir).filter((n) => !n.endsWith('.receipt.json')).sort();
  assert.equal(archived.length, 2);
  for (const name of archived) assert.equal((fs.statSync(path.join(doneDir, name)).mode & 0o777), 0o600);

  const storedText = readDetailLines(s.dataDir).map((r) => r.rec.text).join('\n');
  assert.ok(storedText.includes('豆包经验导出'));
  assert.ok(storedText.includes('纯文本交付清单：甲、乙、丙'));
  assert.ok(!storedText.includes(secret));

  fs.writeFileSync(path.join(dropDir, 'note1.md'), '第二版同名投递内容\n', { mode: 0o600 });
  const badOnce = await runDropboxOnce({ dir: dropDir, pushUrl: 'http://127.0.0.1:1/v1/context/ingest', tokenEnv, timeoutMs: 500 });
  assert.equal(badOnce.pushed, 0);
  assert.equal(badOnce.failed, 1);
  assert.ok(fs.existsSync(path.join(dropDir, 'note1.md')));
});

test('7a. dropbox 投递 envelope 的 dry_run_digest 与 previewDryRunDigest 同式，consent 四要件可验', async (t) => {
  const base = makeTmp(t);
  const dropDir = path.join(base, 'dropbox');
  fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });
  const token = makeToken();
  const tokenEnv = makeEnvName();
  process.env[tokenEnv] = token;
  t.after(() => { delete process.env[tokenEnv]; });
  fs.writeFileSync(path.join(dropDir, 'note.md'), '投递箱单条预览公式校验条目：回环隧道与幂等入库。\n', { mode: 0o600 });

  const captured = [];
  const recordingFetch = async (_url, init) => {
    captured.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ ok: true, batch_hash: 'h' }) };
  };
  const r = await runDropboxOnce({ dir: dropDir, pushUrl: 'http://127.0.0.1:1/v1/context/ingest', tokenEnv, fetchImpl: recordingFetch, timeoutMs: 500 });
  assert.equal(r.pushed, 1);
  assert.equal(captured.length, 1);
  for (const env of captured) {
    // ② dropbox 投递 envelope：dry_run_digest 须为单条 sliceText 预览公式（previewDryRunDigest）
    assert.equal(env.dry_run_digest, previewDryRunDigest(env.items), 'dropbox dry_run_digest 须为 previewDryRunDigest 同式');
    assert.deepEqual(verifyConsent(env.consent_token, {
      sessionId: env.session_id,
      dryRunDigest: env.dry_run_digest,
      key: token,
    }), { ok: true });
  }
});

test('7b. receiver CLI 环境变量启动与 CLI 参数覆盖 env 优先级、短 token 拒启动', async (t) => {
  const base = makeTmp(t);
  const dirA = path.join(base, 'env-inbox');
  const dirB = path.join(base, 'flag-inbox');
  const token = makeToken();

  const child = spawn(process.execPath, [RECEIVER_PATH], {
    env: { ...process.env, CONTEXT_INGEST_TOKEN: token, CONTEXT_INGEST_DATA_DIR: dirA, CONTEXT_INGEST_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
  const boundPort = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('receiver CLI 启动超时')), 5000);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try { resolve(JSON.parse(out.slice(0, nl)).port); } catch (e) { reject(e); }
      }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('receiver CLI 提前退出 code=' + code)); });
  });
  assert.ok(Number.isInteger(boundPort) && boundPort > 0);
  assert.equal((fs.statSync(dirA).mode & 0o777), 0o700);
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGTERM');
  await exited;
  assert.ok(!fs.existsSync(path.join(dirA, LOCK_FILE_NAME)), 'SIGTERM 优雅退出须清理锁文件');

  const child2 = spawn(process.execPath, [RECEIVER_PATH, '--data-dir', dirB, '--port', '0'], {
    env: { ...process.env, CONTEXT_INGEST_TOKEN: token, CONTEXT_INGEST_DATA_DIR: dirA, CONTEXT_INGEST_PORT: '65001' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child2.kill('SIGKILL'); } catch { /* ignore */ } });
  const port2 = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('receiver CLI2 启动超时')), 5000);
    child2.stdout.on('data', (d) => {
      out += d.toString('utf8');
      const nl = out.indexOf('\n');
      if (nl >= 0) { clearTimeout(timer); resolve(JSON.parse(out.slice(0, nl)).port); }
    });
    child2.on('exit', (code) => { clearTimeout(timer); reject(new Error('CLI2 提前退出 code=' + code)); });
  });
  assert.ok(port2 !== 65001 && port2 > 0);
  assert.ok(fs.existsSync(path.join(dirB, 'context-inbox.sqlite')), '数据须落 --data-dir 指定目录而非 env 目录');
  assert.ok(!fs.existsSync(path.join(dirA, LOCK_FILE_NAME)));
  const exited2 = new Promise((resolve) => child2.on('exit', resolve));
  child2.kill('SIGTERM');
  await exited2;

  const shortCli = await runNodeCli(RECEIVER_PATH, ['--data-dir', dirB, '--port', '0'], { CONTEXT_INGEST_TOKEN: 'too-short' });
  assert.equal(shortCli.code, 2);
});

test('8. 非回环 push-url、非法 host 拒绝，官方合规扫描 7 文件与 check-docs 全过', async (t) => {
  assert.throws(() => validateDropboxPushUrl('http://127.0.0.1@evil.example/v1/context/ingest'), /非回环|userinfo|hostname/);
  assert.throws(() => validateDropboxPushUrl('http://203.0.113.10:13092/v1/context/ingest'), /非回环/);
  assert.throws(() => validateDropboxPushUrl('http://10.1.2.3/v1/context/ingest'), /非回环/);
  assert.throws(() => validateDropboxPushUrl('https://127.0.0.1/v1/context/ingest'), /http/);

  const dir = path.join(makeTmp(t), 'd');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'keep.md'), 'keep me', { mode: 0o600 });
  const badCli = await runNodeCli(DROPBOX_PATH, ['--dir', dir, '--push-url', 'http://127.0.0.1@evil.example/v1/context/ingest', '--once']);
  assert.notEqual(badCli.code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'keep.md')));

  for (const badHost of ['0.0.0.0', '::', '192.168.1.5', 'localhost']) {
    assert.throws(() => parseReceiverArgs(['--host', badHost, '--data-dir', dir]), /127\.0\.0\.1/);
    assert.throws(() => createContextReceiver({ host: badHost, dataDir: dir, token: makeToken() }), /127\.0\.0\.1/);
  }
  assert.throws(() => createContextReceiver({ host: '', dataDir: dir, token: makeToken() }), /127\.0\.0\.1/);

  const rels = [
    'apps/channel-dsh/station/context-collector/receiver.mjs',
    'apps/channel-dsh/station/context-collector/dropbox.mjs',
    'apps/channel-dsh/station/context-collector/review.mjs',
    'apps/channel-dsh/station/context-collector/lib.mjs',
    'apps/channel-dsh/station/context-collector/systemd/context-receiver.service.template',
    'apps/channel-dsh/test/context-receiver.test.mjs',
    'apps/channel-dsh/station/context-collector/README.md',
  ];
  const items = rels.map((rel) => ({ path: rel, content: fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8') }));
  for (const it of items) {
    assert.equal(scanSelfContainment(it.path, it.content).ok, true, `scanSelfContainment 命中 ${it.path}`);
    assert.deepEqual(scanSecrets(it.content), { ok: true, findings: [] }, `scanSecrets 命中 ${it.path}`);
  }
  assert.deepEqual(releaseComplianceScan(items), { ok: true, findings: [] });

  const readmeLines = items.find((i) => i.path.endsWith('README.md')).content.split('\n');
  assert.ok(readmeLines.length - 1 <= 99, 'README 行数须 ≤99');
  for (const line of readmeLines) assert.ok([...line].length <= 120, `行宽超 120: ${line}`);

  const checkDocs = path.resolve(REPO_ROOT, '..', 'STANDARD', 'check-docs.mjs');
  const cd = spawnSync(process.execPath, [checkDocs, '--root', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(cd.status, 0, `check-docs 非零退出: ${cd.stdout}\n${cd.stderr}`);
});

test('9. P1-1 fork 双实例争用同一 dataDir 被拒；首实例存活期间第二实例零触碰 DB', async (t) => {
  const base = makeTmp(t);
  const dataDir = path.join(base, 'shared-data');
  const token = makeToken();
  const workerPath = writeTempWorker(base, 'srv-worker.mjs', `
    import { createContextReceiver } from ${JSON.stringify(RECEIVER_URL)};
    const { dataDir, token } = process.env;
    let rx;
    try {
      rx = createContextReceiver({ dataDir, token });
      const b = await rx.start(0, '127.0.0.1');
      process.send({ ok: true, port: b.port });
      process.on('SIGTERM', async () => { await rx.close(); process.exit(0); });
    } catch (err) {
      try { process.send({ ok: false, error: String(err && err.message || err) }); } catch {}
      process.exit(3);
    }
  `);

  const c1 = fork(workerPath, [], { env: { ...process.env, dataDir, token }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { try { c1.kill('SIGKILL'); } catch { /* ignore */ } });
  const msg1 = await new Promise((resolve) => c1.once('message', resolve));
  assert.equal(msg1.ok, true);

  const c2 = fork(workerPath, [], { env: { ...process.env, dataDir, token }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { try { c2.kill('SIGKILL'); } catch { /* ignore */ } });
  const [msg2, exitCode2] = await Promise.all([
    new Promise((resolve) => c2.once('message', resolve)),
    new Promise((resolve) => c2.once('exit', resolve)),
  ]);
  assert.equal(msg2.ok, false);
  assert.match(msg2.error, /排他锁|活跃/);
  assert.equal(exitCode2, 3);

  const h = await fetch(`http://127.0.0.1:${msg1.port}/healthz`);
  assert.equal(h.status, 200);

  const c1Exit = new Promise((r) => c1.once('exit', r));
  c1.kill('SIGTERM');
  await c1Exit;
  assert.ok(!fs.existsSync(path.join(dataDir, LOCK_FILE_NAME)), '首实例 SIGTERM 后释放锁');
});

test('10. P1-2 跨进程并发压测：2 子进程 HTTP 20轮×40 envelope 与锁内失败补偿下零丢失零孤儿', async (t) => {
  const base = makeTmp(t);
  const dataDir = path.join(base, 'stress-data');
  const token = makeToken();
  const pre = createContextReceiver({ dataDir, token });
  await pre.close();
  const adminDb = new DatabaseSync(path.join(dataDir, 'context-inbox.sqlite'));
  adminDb.exec(`CREATE TRIGGER stress_inject_fail BEFORE INSERT ON context_inbox_index
    WHEN new.source = 'inject-fail-src' BEGIN SELECT RAISE(FAIL, 'stress_fail'); END;`);
  adminDb.close();

  const s = await startReceiver(t, { dataDir, token });
  const clientPath = writeTempWorker(base, 'http-client-worker.mjs', `
    import crypto from 'node:crypto';
    import { signConsent } from ${JSON.stringify(RECEIVER_URL)};
    import { previewDryRunDigest } from ${JSON.stringify(LIB_URL)};
    const baseUrl = process.env.BASE_URL;
    const token = process.env.TOKEN;
    const workerId = Number(process.env.WORKER_ID);
    const mode = process.env.MODE || 'clean';
    const itemsPerEnv = (seed) => {
      const n = 2 + (seed % 2);
      return Array.from({ length: n }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        kind: 'message',
        text: 'worker-' + workerId + '-seed-' + seed + '-item-' + i + '-payload-' + 'x'.repeat((seed % 17) * 40),
      }));
    };
    const post = async (env) => {
      const res = await fetch(baseUrl + '/v1/context/ingest', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(env),
      });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    };
    const sendBatch = async (seed, extra = {}) => {
      const items = itemsPerEnv(seed);
      const keys = items.map((it, i) => String(seed) + ':' + workerId + ':' + i);
      const sessionId = 'stress-sess-' + (seed % 5);
      const consentDigest = previewDryRunDigest(items);
      const env = {
        batchId: 'b-' + workerId + '-' + seed,
        source: extra.source || 'workbuddy',
        dataType: 'session',
        sessionId,
        session_id: sessionId,
        dry_run_digest: consentDigest,
        consent_token: signConsent({ sessionId, dryRunDigest: consentDigest, expiresAt: new Date(Date.now() + 900000), key: token }),
        items,
        sourceEventKeys: keys,
      };
      return post(env);
    };

    const stats = { sent: 0, ok200: 0, dup200: 0, non200: 0, poisonExpected500: 0 };
    if (mode !== 'failure-only') {
      for (let round = 0; round < 20; round++) {
        const jobs = [];
        for (let k = 0; k < 40; k++) {
          const seed = workerId * 100000 + round * 1000 + k;
          jobs.push(sendBatch(seed).then((r) => {
            stats.sent++;
            if (r.status === 200 && r.body && r.body.ok === true) {
              if (r.body.duplicate) stats.dup200++; else stats.ok200++;
            } else stats.non200++;
          }));
          if (k % 10 === 5 && round > 0) {
            const dupSeed = workerId * 100000 + (round - 1) * 1000 + k;
            jobs.push(sendBatch(dupSeed).then((r) => {
              if (r.status !== 200 || !r.body || r.body.ok !== true || r.body.duplicate !== true) stats.non200++;
            }));
          }
        }
        await Promise.all(jobs);
      }
    }

    if (mode === 'failure-only') {
      const jobs = [];
      for (let k = 0; k < 30; k++) {
        jobs.push(sendBatch(900000 + workerId * 10000 + k, { source: 'inject-fail-src' }).then((r) => {
          if (r.status !== 200 && r.body && r.body.ok === false) stats.poisonExpected500++;
          else stats.non200++;
        }));
        jobs.push(sendBatch(700000 + workerId * 10000 + k).then((r) => {
          if (r.status === 200 && r.body && r.body.ok === true) stats.ok200++;
          else stats.non200++;
        }));
      }
      await Promise.all(jobs);
    }
    process.send(stats);
    process.exit(0);
  `);

  const runClient = (workerId, mode) => new Promise((resolve, reject) => {
    const c = fork(clientPath, [], {
      env: { ...process.env, BASE_URL: s.baseUrl, TOKEN: token, WORKER_ID: String(workerId), MODE: mode },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let statsMsg = null;
    let stderr = '';
    c.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    c.on('message', (m) => { statsMsg = m; });
    c.once('exit', (code) => {
      if (code === 0 && statsMsg) resolve(statsMsg);
      else reject(new Error(`客户端退出 code=${code} stderr=${stderr}`));
    });
  });

  const [stA, stB] = await Promise.all([runClient(1, 'clean'), runClient(2, 'clean')]);
  assert.equal(stA.non200, 0);
  assert.equal(stB.non200, 0);
  assert.equal(stA.ok200, 800);
  assert.equal(stB.ok200, 800);

  const [pfA, pfB] = await Promise.all([runClient(11, 'failure-only'), runClient(12, 'failure-only')]);
  assert.equal(pfA.non200, 0);
  assert.equal(pfB.non200, 0);
  assert.equal(pfA.poisonExpected500, 30);
  assert.equal(pfB.poisonExpected500, 30);

  // 移除失败触发器后，重发与刚才失败 poison 相同的 session/内容形态（新 source）验证无假索引残留
  const cleaner = new DatabaseSync(s.rx.dbPath);
  cleaner.exec('DROP TRIGGER stress_inject_fail');
  cleaner.close();

  const db = new DatabaseSync(s.rx.dbPath, { readOnly: true });
  const rows = db.prepare('SELECT batch_hash, item_count FROM context_inbox_index').all();
  db.close();
  const indexMap = new Map(rows.map((r) => [r.batch_hash, Number(r.item_count)]));
  const indexSum = [...indexMap.values()].reduce((a, b) => a + b, 0);
  const detailLines = readDetailLines(s.dataDir);
  const countByHash = new Map();
  for (const { rec } of detailLines) {
    countByHash.set(rec.batch_hash, (countByHash.get(rec.batch_hash) || 0) + 1);
  }
  let missingOrMismatch = 0;
  for (const [hash, expected] of indexMap) {
    if (countByHash.get(hash) !== expected) missingOrMismatch++;
  }
  let orphanLines = 0;
  for (const [hash] of countByHash) {
    if (!indexMap.has(hash)) orphanLines += countByHash.get(hash);
  }

  const metrics = {
    expectedIndexedBatches: 1660,
    indexBatchRows: rows.length,
    cleanOkTotal: stA.ok200 + stB.ok200,
    failurePhaseNormalOk: pfA.ok200 + pfB.ok200,
    poisonRejected: pfA.poisonExpected500 + pfB.poisonExpected500,
    indexSumItemCount: indexSum,
    jsonlTotalLines: detailLines.length,
    orphanLines,
    missingOrMismatch,
  };
  console.log('METRIC_STRESS', JSON.stringify(metrics));

  assert.equal(metrics.cleanOkTotal, 1600);
  assert.equal(metrics.failurePhaseNormalOk, 60);
  assert.equal(metrics.indexBatchRows, 1660, '60 个毒批次全部回滚未进索引');
  assert.equal(metrics.indexSumItemCount, metrics.jsonlTotalLines, '索引 item_count 之和必须等于 JSONL 实际总行数');
  assert.equal(orphanLines, 0, '不得残留失败批次半截孤儿行');
  assert.equal(missingOrMismatch, 0, '不得有索引已 commit 但详情缺失的批次');
});

test('11. P2-1 SQLite 文件/预写日志软链拒启动且外部受害者字节权限 mtime 不变', async (t) => {
  const base = makeTmp(t);
  const victim = path.join(base, 'victim.sqlite');
  fs.writeFileSync(victim, 'VICTIM-ORIGINAL-CONTENT', { mode: 0o640 });
  const beforeStat = fs.statSync(victim);

  for (const suffix of ['', '-wal', '-shm']) {
    const dataDir = path.join(base, 'dir' + (suffix ? suffix.slice(1) : 'main'));
    fs.mkdirSync(dataDir, { mode: 0o700 });
    fs.symlinkSync(victim, path.join(dataDir, 'context-inbox.sqlite' + suffix));
    assert.throws(() => createContextReceiver({ dataDir, token: makeToken() }), /软链接|非普通文件/);
    assert.ok(!fs.existsSync(path.join(dataDir, LOCK_FILE_NAME)), '初始化失败须释放锁');
  }
  const afterStat = fs.statSync(victim);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'VICTIM-ORIGINAL-CONTENT');
  assert.equal((afterStat.mode & 0o777), 0o640);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test('12. P2-4 ReDoS 修复：200KB token 重复纯函数与 HTTP 端到端 <500ms，healthz 不阻塞', async (t) => {
  const s = await startReceiver(t);
  const attack = 'token'.repeat(40000);

  const tPure0 = performance.now();
  redactSecrets(attack);
  const pureMs = performance.now() - tPure0;

  const tHttp0 = performance.now();
  const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(makeEnvelope([{ text: attack }], { sessionId: 'redos-1' })),
  });
  const body = await r.json();
  const httpMs = performance.now() - tHttp0;
  assert.equal(r.status, 200);
  assert.equal(body.ok, true);

  const healthMs = [];
  for (let i = 0; i < 5; i++) {
    const p = fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(makeEnvelope([{ text: attack }], { sessionId: 'redos-x' + i })),
    }).then((res) => res.json());
    const h0 = performance.now();
    const h = await fetch(`${s.baseUrl}/healthz`);
    await h.json();
    healthMs.push(performance.now() - h0);
    await p;
  }
  const maxHealthMs = Math.max(...healthMs);
  console.log('METRIC_REDO', JSON.stringify({ pureMs: Number(pureMs.toFixed(2)), httpMs: Number(httpMs.toFixed(2)), maxHealthMs: Number(maxHealthMs.toFixed(2)) }));
  assert.ok(pureMs < 500, `纯函数 redactSecrets 200KB 耗时须 <500ms，实际 ${pureMs.toFixed(2)}ms`);
  assert.ok(httpMs < 500, `HTTP ingest 200KB 端到端须 <500ms，实际 ${httpMs.toFixed(2)}ms`);
  assert.ok(maxHealthMs < 500, `并发期间 healthz 须 <500ms，实际 ${maxHealthMs.toFixed(2)}ms`);
});

test('13. dropbox 大文件确定性切片、3MB 一次成功、第2片失败重试不翻倍、413 二次细分与隔离', async (t) => {
  const base = makeTmp(t);
  const token = makeToken();
  const tokenEnv = makeEnvName();
  process.env[tokenEnv] = token;
  t.after(() => { delete process.env[tokenEnv]; });
  const s = await startReceiver(t, { token });

  const dropA = path.join(base, 'dropA');
  fs.mkdirSync(dropA, { mode: 0o700 });
  const bigLine = 'X'.repeat(700 * 1024) + '\n';
  const rest = Array.from({ length: 900 }, (_, i) => `第${i}行经验总结：回环隧道与幂等入库要点记录。`).join('\n') + '\n';
  const rawBig = bigLine.repeat(5) + rest.repeat(3);
  assert.ok(Buffer.byteLength(rawBig) > 3 * 1024 * 1024);
  fs.writeFileSync(path.join(dropA, 'big.md'), rawBig, { mode: 0o600 });

  const rBig = await runDropboxOnce({
    dir: dropA, pushUrl: `${s.baseUrl}/v1/context/ingest`, tokenEnv,
  });
  assert.equal(rBig.failed, 0);
  assert.equal(rBig.pushed, 1);
  assert.ok(rBig.moved[0].parts > 6, '3MB 文件应切多片');
  const linesA = readDetailLines(s.dataDir).filter((r) => r.rec.meta.source_ref === 'big.md');
  const byPart = [...linesA].sort((a, b) => a.rec.meta.part_index - b.rec.meta.part_index);
  assert.equal(byPart.length, rBig.moved[0].parts);
  assert.equal(byPart.map((x) => x.rec.text).join(''), redactSecrets(rawBig), '切片拼接须无损还原脱敏全文');
  console.log('METRIC_DROP_3MB', JSON.stringify({ bytes: Buffer.byteLength(rawBig), parts: rBig.moved[0].parts, storedParts: byPart.length, lossless: true }));

  const dropB = path.join(base, 'dropB');
  fs.mkdirSync(dropB, { mode: 0o700 });
  const partText = '段落标记-独有内容-'.repeat(100) + '\n';
  const rawMulti = Array.from({ length: 12 }, (_, i) => `第${i}组开始\n` + partText).join('');
  fs.writeFileSync(path.join(dropB, 'multi.txt'), rawMulti, { mode: 0o600 });

  let injectedFail = false;
  const flakyFetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    if (!injectedFail && parsedBody.part_index === 1) {
      injectedFail = true;
      throw new TypeError('simulated connection reset on part 1');
    }
    return fetch(url, init);
  };
  const rFail = await runDropboxOnce({
    dir: dropB, pushUrl: `${s.baseUrl}/v1/context/ingest`, tokenEnv,
    maxBatchTextBytes: 4096, fallbackBatchTextBytes: 4096, fetchImpl: flakyFetch,
  });
  assert.equal(rFail.pushed, 0);
  assert.equal(rFail.failed, 1);
  assert.ok(fs.existsSync(path.join(dropB, 'multi.txt')));
  const afterFailCount = readDetailLines(s.dataDir).filter((r) => r.rec.meta.source_ref === 'multi.txt').length;
  assert.equal(afterFailCount, 1);

  const rRetry = await runDropboxOnce({
    dir: dropB, pushUrl: `${s.baseUrl}/v1/context/ingest`, tokenEnv,
    maxBatchTextBytes: 4096, fallbackBatchTextBytes: 4096,
  });
  assert.equal(rRetry.pushed, 1);
  assert.equal(rRetry.moved[0].duplicate_parts, 1);
  const finalMulti = readDetailLines(s.dataDir).filter((r) => r.rec.meta.source_ref === 'multi.txt');
  assert.equal(finalMulti.length, rRetry.moved[0].parts);
  assert.equal(new Set(finalMulti.map((r) => r.rec.meta.part_index)).size, rRetry.moved[0].parts);
  console.log('METRIC_DROP_RETRY', JSON.stringify({ parts: rRetry.moved[0].parts, duplicatePartsOnRetry: rRetry.moved[0].duplicate_parts, storedLinesAfterFail: afterFailCount, storedLinesAfterRetry: finalMulti.length }));

  const smallDir = path.join(base, 'small-body-data');
  const sSmall = await startReceiver(t, { dataDir: smallDir, maxBodyBytes: 32768, token });
  const dropC = path.join(base, 'dropC');
  fs.mkdirSync(dropC, { mode: 0o700 });
  fs.writeFileSync(path.join(dropC, 'c1.txt'), 'C段正文内容\n'.repeat(4000), { mode: 0o600 });
  const rSub = await runDropboxOnce({
    dir: dropC, pushUrl: `${sSmall.baseUrl}/v1/context/ingest`, tokenEnv,
    maxBatchTextBytes: 65536, fallbackBatchTextBytes: 16384,
  });
  assert.equal(rSub.pushed, 1);
  assert.equal(rSub.rejected, 0);
  assert.equal(rSub.moved[0].budget, 16384);

  const tinyDir = path.join(base, 'tiny-body-data');
  const sTiny = await startReceiver(t, { dataDir: tinyDir, maxBodyBytes: 1024, token });
  const dropD = path.join(base, 'dropD');
  fs.mkdirSync(dropD, { mode: 0o700 });
  fs.writeFileSync(path.join(dropD, 'huge.txt'), '无法被 1KB 接收端接收的文本块\n'.repeat(200), { mode: 0o600 });
  const rQuar = await runDropboxOnce({
    dir: dropD, pushUrl: `${sTiny.baseUrl}/v1/context/ingest`, tokenEnv,
    maxBatchTextBytes: 8192, fallbackBatchTextBytes: 2048,
  });
  assert.equal(rQuar.pushed, 0);
  assert.equal(rQuar.rejected, 1);
  assert.ok(!fs.existsSync(path.join(dropD, 'huge.txt')));
  const rejDir = path.join(dropD, 'rejected');
  assert.equal((fs.statSync(rejDir).mode & 0o777), 0o700);
  const rejItems = fs.readdirSync(rejDir);
  assert.ok(rejItems.some((n) => n.endsWith('.reject.json')));
  const rejMain = rejItems.find((n) => !n.endsWith('.reject.json'));
  assert.equal((fs.statSync(path.join(rejDir, rejMain)).mode & 0o777), 0o600);

  const rAgain = await runDropboxOnce({
    dir: dropD, pushUrl: `${sTiny.baseUrl}/v1/context/ingest`, tokenEnv,
  });
  assert.equal(rAgain.scanned, 0);
});

test('14. review.mjs 人审闭环：list/approve/reject、verified 幂等、stats 精确联动与旧库列迁移', async (t) => {
  const s = await startReceiver(t);
  const token = s.token;
  const hashes = [];
  const texts = [
    ['甲批经验一', '甲批经验二'],
    ['乙批经验一', '乙批经验二', '乙批经验三'],
    ['丙批唯一经验'],
  ];
  for (const arr of texts) {
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(makeEnvelope(arr.map((t) => ({ text: t })))),
    });
    hashes.push((await r.json()).batch_hash);
  }
  const getStats = async () => {
    const res = await fetch(`${s.baseUrl}/v1/context/stats`, { headers: { authorization: `Bearer ${token}` } });
    return (await res.json()).data;
  };

  const l1 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'list', '--limit', '20']);
  assert.equal(l1.code, 0, l1.stderr);
  const lj1 = JSON.parse(l1.stdout.trim());
  assert.equal(lj1.batches.length, 3);
  assert.ok(lj1.batches.every((b) => b.preview.length > 0 && b.preview.length <= 120));

  const a1 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hashes[0], '--reviewer', 'boss']);
  assert.equal(a1.code, 0, a1.stderr);
  const aj1 = JSON.parse(a1.stdout.trim());
  assert.equal(aj1.results[0].written, 2);
  assert.equal(aj1.results[0].already, false);

  const verifiedDir = path.join(s.dataDir, 'verified');
  assert.equal((fs.statSync(verifiedDir).mode & 0o777), 0o700);
  const vFiles = fs.readdirSync(verifiedDir).filter((f) => f.startsWith('verified-items-'));
  assert.equal(vFiles.length, 1);
  const vPath = path.join(verifiedDir, vFiles[0]);
  assert.equal((fs.statSync(vPath).mode & 0o777), 0o600);
  const vLines = () => fs.readFileSync(vPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(vLines().length, 2);
  for (const r of vLines()) {
    assert.equal(r.reviewer, 'boss');
    assert.equal(r.batch_hash, hashes[0]);
    assert.equal(typeof r.verified_at, 'string');
    assert.ok(typeof r.text === 'string' && r.meta && r.session_id && r.data_type);
    assert.ok(texts[0].includes(r.text));
  }

  const st1 = await getStats();
  assert.equal(st1.pending_review_items, 4);
  assert.equal(st1.approved_items, 2);
  assert.equal(st1.rejected_items, 0);
  assert.equal(st1.total_items, 6);

  const a2 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hashes[0], '--reviewer', 'boss']);
  assert.equal(a2.code, 0);
  assert.equal(JSON.parse(a2.stdout.trim()).results[0].already, true);
  assert.equal(vLines().length, 2);

  const rej = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'reject', '--batch', hashes[1], '--reviewer', 'boss']);
  assert.equal(rej.code, 0, rej.stderr);
  assert.equal(vLines().length, 2);

  const st2 = await getStats();
  assert.equal(st2.pending_review_items, 1);
  assert.equal(st2.approved_items, 2);
  assert.equal(st2.rejected_items, 3);
  assert.equal(st2.total_items, 6);

  const l2 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'list', '--limit', '20']);
  const lj2 = JSON.parse(l2.stdout.trim());
  assert.deepEqual(lj2.batches.map((b) => b.batch_hash), [hashes[2]]);
  console.log('METRIC_REVIEW', JSON.stringify({ initialPending: 6, afterApprovePending: st1.pending_review_items, afterApproveApproved: st1.approved_items, afterRejectPending: st2.pending_review_items, afterRejectRejected: st2.rejected_items, verifiedLines: vLines().length }));

  const notFound = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', '0'.repeat(64)]);
  assert.equal(notFound.code, 1);
  assert.equal(JSON.parse(notFound.stdout.trim()).ok, false);

  const legacyDir = path.join(makeTmp(t), 'legacy-db-dir');
  fs.mkdirSync(legacyDir, { mode: 0o700 });
  const legacyDb = new DatabaseSync(path.join(legacyDir, 'context-inbox.sqlite'));
  legacyDb.exec(`CREATE TABLE context_inbox_index (
    batch_hash TEXT PRIMARY KEY, received_at TEXT NOT NULL, source TEXT NOT NULL, item_count INTEGER NOT NULL, sha_file TEXT NOT NULL
  )`);
  legacyDb.prepare('INSERT INTO context_inbox_index (batch_hash, received_at, source, item_count, sha_file) VALUES (?, ?, ?, ?, ?)')
    .run('a'.repeat(64), new Date().toISOString(), 'legacy', 5, 'abc');
  legacyDb.close();
  const m = openContextDatabase(legacyDir);
  try {
    const row = m.db.prepare('SELECT review_state, item_count FROM context_inbox_index').get();
    assert.equal(row.review_state, 'pending_review');
    assert.equal(Number(row.item_count), 5);
  } finally {
    m.db.close();
  }
});

test('15. R-1 长键名脱敏回归：内嵌 ≥75 组样本 canary 零泄漏（无 git 历史依赖）与 200KB ReDoS <50ms', async (t) => {
  const s = await startReceiver(t);
  const corpus = [];
  const s2LongKeys = [
    'password_confirmation_for_production_environment',
    'a_very_long_service_prefix_1234567890_password',
    'apikeyprefix12345678901234567890123_api_key',
    'client_secret_for_external_partner_integration_api',
  ];
  for (const k of s2LongKeys) {
    const canary = 'Can4rySecretVALUE' + (corpus.length + 1) + '98765';
    corpus.push({ input: `${k}: ${canary}`, canary });
  }
  const keys = [
    'api_key', 'API_KEY', 'api-key', 'myApiKey', 'auth_token_value',
    'x'.repeat(200) + '_token', 'password' + 'z'.repeat(180),
    'service-a-b-c-secret-key', 'X-' + 'u'.repeat(300) + '_COOKIE',
    'private_key_long_name', 'authorization_header_custom_value', 'sessionCookie',
  ];
  const wraps = [
    (k, v) => `${k}=${v}`,
    (k, v) => `${k}: ${v}`,
    (k, v) => `${k}: "${v}"`,
    (k, v) => `${k}='${v}'`,
    (k, v) => `prefix text ${k} : ${v} suffix`,
    (k, v) => `{"${k}": "${v}"}`,
    (k, v) => `{"text": "{\\"${k}\\": \\"${v}\\"}"}`,
    (k, v) => `rawEsc {\\"${k}\\":\\"${v}\\"}`,
    (k, v) => `Cookie: a=1; ${k}=${v}`,
    (k, v) => `unclosed ${k}: "${v}`,
  ];
  for (const k of keys) {
    for (const wrap of wraps) {
      if (corpus.length >= 86) break;
      const canary = 'Can4rySecretVALUE' + (corpus.length + 1) + 'ABCD99';
      corpus.push({ input: wrap(k, canary), canary });
    }
  }
  const jsonKeyCanary = 'Can4rySecretNEST' + crypto.randomBytes(4).toString('hex');
  corpus.push({ input: JSON.stringify({ my_long_service_authorization_setting_name_value: jsonKeyCanary }), canary: jsonKeyCanary });
  corpus.push({ input: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigpart123456', canary: 'eyJzdWIiOiIxMjM0NTY3ODkwIn0' });
  assert.ok(corpus.length >= 75, `语料组数须 ≥75，实际 ${corpus.length}`);

  let leakedCount = 0;
  for (const { input, canary } of corpus) {
    if (redactSecrets(input).includes(canary)) leakedCount += 1;
  }
  assert.equal(leakedCount, 0, `${leakedCount} 组样本 canary 未脱敏`);
  // 非敏感普通词不误伤
  assert.ok(redactSecrets('monkey=bananaFresh12345').includes('bananaFresh12345'));
  assert.equal(redactSecrets('tokenization approach explained here'), 'tokenization approach explained here');

  // ReDoS 性能：200KB token 重复先热身 5 次，再测单次耗时 <50ms，HTTP 端点全 200
  const attack = 'token'.repeat(40000);
  for (let i = 0; i < 5; i++) redactSecrets(attack);
  const t0 = performance.now();
  redactSecrets(attack);
  const warmMs = performance.now() - t0;
  const hr = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token), body: JSON.stringify(makeEnvelope([{ text: attack }], { sessionId: 'r1-perf' })),
  });
  assert.equal(hr.status, 200);
  assert.equal((await hr.json()).ok, true);
  console.log('METRIC_R1_PERF', JSON.stringify({ corpusSize: corpus.length, leakedCount, warmMs: Number(warmMs.toFixed(3)) }));
  assert.ok(warmMs < 50, `热身后单次 200KB redactSecrets 须 <50ms，实测 ${warmMs.toFixed(3)}ms`);
});

test('16. R-2 approve 崩溃残留续写幂等：预置部分 verified 行后补齐恰 N 行且重复 approve 不增行', async (t) => {
  const s = await startReceiver(t);
  const token = s.token;
  const ingestBatch = async (arr) => {
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(makeEnvelope(arr.map((text) => ({ text })))),
    });
    return (await r.json()).batch_hash;
  };
  const items3 = ['断点续写第一条', '断点续写第二条', '断点续写第三条'];
  const hash3 = await ingestBatch(items3);
  const hash2 = await ingestBatch(['另一批A', '另一批B']);

  // 从详情中取该批前 2 行构造标准 verified 残留（模拟 verified fsync 后、COMMIT 前崩溃）
  const detailForHash3 = readDetailLines(s.dataDir).map((x) => x.rec).filter((r) => r.batch_hash === hash3);
  assert.equal(detailForHash3.length, 3);
  const prevIso = new Date().toISOString();
  const preLines = detailForHash3.slice(0, 2).map((rec) => JSON.stringify({
    verified_at: prevIso,
    reviewer: 'prev-crashed-run',
    batch_hash: hash3,
    text: rec.text,
    meta: rec.meta,
    session_id: rec.session_id,
    data_type: rec.data_type,
  }));

  const verifiedDir = path.join(s.dataDir, 'verified');
  fs.mkdirSync(verifiedDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(verifiedDir, 0o700);
  const vName = `verified-items-${prevIso.slice(0, 10).replace(/-/g, '')}.jsonl`;
  const vPath = path.join(verifiedDir, vName);
  fs.writeFileSync(vPath, preLines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(vPath, 0o600);

  const countInVerified = (h) => {
    let n = 0;
    for (const f of fs.readdirSync(verifiedDir).filter((x) => x.startsWith('verified-items-') && x.endsWith('.jsonl'))) {
      for (const line of fs.readFileSync(path.join(verifiedDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        if (r.batch_hash === h) n += 1;
      }
    }
    return n;
  };
  const assertBatch3Exact = () => {
    const texts = [];
    for (const f of fs.readdirSync(verifiedDir).filter((x) => x.startsWith('verified-items-') && x.endsWith('.jsonl'))) {
      for (const line of fs.readFileSync(path.join(verifiedDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        if (r.batch_hash === hash3) texts.push(r.text);
      }
    }
    assert.equal(texts.length, 3, `verified 中 hash3 必须恰好 3 行，实际 ${texts.length}`);
    assert.deepEqual([...texts].sort(), [...items3].sort(), 'verified 内容须精确等于原批 3 条不重复');
  };

  const a1 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hash3, '--reviewer', 'boss']);
  assert.equal(a1.code, 0, a1.stderr);
  const r1 = JSON.parse(a1.stdout.trim()).results[0];
  assert.equal(r1.ok, true);
  assert.equal(r1.resumed_existing, 2);
  assert.equal(r1.written, 1, '已存在 2 行只应补写第 3 行');
  assert.equal(countInVerified(hash3), 3);
  assertBatch3Exact();

  const a2 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hash3, '--reviewer', 'boss']);
  assert.equal(a2.code, 0);
  assert.equal(JSON.parse(a2.stdout.trim()).results[0].already, true);
  assert.equal(countInVerified(hash3), 3);
  assertBatch3Exact();

  // 多 hash 单次合并扫描 approve：hash2 补 2 条、hash3 已审幂等
  const a3 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batches', `${hash2},${hash3}`, '--reviewer', 'boss']);
  assert.equal(a3.code, 0, a3.stderr);
  const ar3 = JSON.parse(a3.stdout.trim());
  assert.ok(ar3.results.every((r) => r.ok));
  assert.equal(ar3.results.find((r) => r.batch_hash === hash2).written, 2);
  assert.equal(countInVerified(hash3) + countInVerified(hash2), 5);

  const st = await (await fetch(`${s.baseUrl}/v1/context/stats`, { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(st.data.pending_review_items, 0);
  assert.equal(st.data.approved_items, 5);
  assert.equal(st.data.total_items, 5);
  console.log('METRIC_R2_RESUME', JSON.stringify({ preExisting: 2, writtenAfterResume: r1.written, countAfterResume: 3, countAfterRepeat: countInVerified(hash3), multiApproveTotalVerified: countInVerified(hash3) + countInVerified(hash2), statsApproved: st.data.approved_items }));
});

test('17. R3-1 非敏感值不吞内嵌秘密与任意长键名：内嵌绕过样本 + HTTP 落盘 JSONL 零 canary', async (t) => {
  const s = await startReceiver(t);
  const mkCanary = (i) => 'C4n4rySecVal_' + i + '_aB' + (1000 + i);
  const cases = [];
  const add = (input, cans) => cases.push({ input, cans: Array.isArray(cans) ? cans : [cans] });

  // S2 精确 PoC 与定向绕过形态
  const c0a = mkCanary(1), c0b = mkCanary(2);
  add(`FOO=1;password=${c0a};token=${c0b}`, [c0a, c0b]);
  const c1a = mkCanary(3), c1b = mkCanary(4);
  add(`FOO=1; password=${c1a}; token=${c1b}`, [c1a, c1b]);
  const moreCanaries = [mkCanary(5), mkCanary(6), mkCanary(7), mkCanary(8)];
  add(`note="token: ${moreCanaries[0]}"`, moreCanaries[0]);
  add(`note=password:${moreCanaries[1]}`, moreCanaries[1]);
  add(`${'k'.repeat(512)}password: ${moreCanaries[2]}`, moreCanaries[2]);
  add(`${'k'.repeat(513)}secret: ${moreCanaries[3]}`, moreCanaries[3]);

  const patterns = [
    (c) => `${'x'.repeat(1024)}_token=${c}`,
    (c) => `${'y'.repeat(10000)}_api_key=${c}`,
    (c) => `FOO=a; BAR=b; password=${c}; BAZ=c`,
    (c) => `outer="inner token=${c}"`,
    (c) => `x="password: ${c}" trailing`,
    (c) => `note="secret: ${c}"; FOO=bar`,
    (c) => `note=passwd:${c} tail`,
    (c) => `{\"note\":\"outer\",\\\"api_key\\\":\\\"${c}\\\"}`,
    (c) => `{"outer":"{\\"token\\":\\"${c}\\"}"}`,
    (c) => `Cookie: a=1; token=${c}; other=2`,
    (c) => `my_custom_prefix_${'z'.repeat(600)}_secret_value: "${c}"`,
    (c) => `note="password=${c}"`,
  ];
  for (const p of patterns) add(p(mkCanary(cases.length + 10)), mkCanary(cases.length + 10));
  // 修正上面 cases.length 复用导致同串 canary 一致（同值也无泄漏，但确保每条独立随机）
  for (let i = 0; i < patterns.length; i++) cases[i + 8] = { input: patterns[i](mkCanary(100 + i)), cans: [mkCanary(100 + i)] };
  for (let i = 0; i < 24; i++) {
    const c = mkCanary(300 + i);
    const k = ['password', 'token', 'secret', 'api_key'][i % 4];
    add(i % 3 === 0 ? `PLAIN=v; ${k}=${c}` : i % 3 === 1 ? `wrap="${k}: ${c}"` : `${'p'.repeat(520 + i)}_${k} = "${c}"`, c);
  }
  assert.ok(cases.length >= 40, `绕过样本须 ≥40 组，实际 ${cases.length}`);

  let leakedPure = 0;
  for (const { input, cans } of cases) {
    const out = redactSecrets(input);
    for (const c of cans) if (out.includes(c)) leakedPure += 1;
  }
  assert.equal(leakedPure, 0, `纯函数绕过样本泄漏数须为 0，实际 ${leakedPure}`);

  // HTTP 端到端打到 receiver 后磁盘 JSONL 也不含任何 canary
  const res = await fetch(`${s.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s.token),
    body: JSON.stringify(makeEnvelope(cases.map((x) => ({ text: x.input })), { sessionId: 'r3-kv-pocs' })),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  const rawDisk = fs.readFileSync(path.join(s.dataDir, listDetailFiles(s.dataDir)[0]), 'utf8');
  const allCanaries = [...new Set(cases.flatMap((x) => x.cans))];
  let leakedDisk = 0;
  for (const c of allCanaries) if (rawDisk.includes(c)) leakedDisk += 1;
  assert.equal(leakedDisk, 0, `HTTP 落盘 JSONL canary 泄漏数须为 0，实际 ${leakedDisk}`);

  // ReDoS 压测：5 次热身后测单次耗时
  const inputs = {
    unclosedQuote100k: 'password: "' + 'a'.repeat(100000),
    quoteSlashSoup100k: '\\"\'\\'.repeat(33000),
    password100kTimes: 'password:'.repeat(100000),
    key10000: 'x'.repeat(10000) + 'password: canaryval123',
    nonSecret1MB: 'note=value123;'.repeat(72000),
    nonSecret2_5MB: 'note=value123;'.repeat(180000),
    nonSecret5MB: 'note=value123;'.repeat(360000),
  };
  const ms = {};
  for (const [k, val] of Object.entries(inputs)) {
    for (let i = 0; i < 5; i++) redactSecrets(val);
    const t0 = performance.now();
    redactSecrets(val);
    ms[k] = Number((performance.now() - t0).toFixed(2));
  }
  console.log('METRIC_R3_REDO', JSON.stringify({ pureLeaks: leakedPure, diskLeaks: leakedDisk, sampleCount: cases.length, ms }));
  for (const k of ['unclosedQuote100k', 'quoteSlashSoup100k', 'password100kTimes', 'key10000']) {
    assert.ok(ms[k] < 50, `${k} 须 <50ms，实测 ${ms[k]}ms`);
  }
  assert.ok(ms.nonSecret5MB < 200, `5MB 非敏感文本须 <200ms（线性），实测 ${ms.nonSecret5MB}ms`);
});

test('18. R3-2 verified 撕裂尾行截断与跨午夜合计：Case A/B/C 零坏行恰 N 条且重跑幂等', async (t) => {
  const s = await startReceiver(t);
  const token = s.token;
  const ingestBatch = async (arr) => {
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(makeEnvelope(arr.map((text) => ({ text })))),
    });
    return (await r.json()).batch_hash;
  };
  const vDir = path.join(s.dataDir, 'verified');
  fs.mkdirSync(vDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(vDir, 0o700);

  const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const yesterdayTag = new Date(Date.now() - 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  const todayFile = path.join(vDir, `verified-items-${todayTag}.jsonl`);
  const yesterdayFile = path.join(vDir, `verified-items-${yesterdayTag}.jsonl`);

  const makeStdLine = (rec, h) => ({
    verified_at: new Date().toISOString(), reviewer: 'pre-seed', batch_hash: h, text: rec.text,
    meta: rec.meta, session_id: rec.session_id, data_type: rec.data_type,
  });
  const writeRaw = (file, str) => {
    fs.writeFileSync(file, str, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  const readAllVerified = () => {
    const rows = [];
    let bad = 0;
    let missingEofNl = false;
    for (const f of fs.readdirSync(vDir).filter((n) => n.startsWith('verified-items-') && n.endsWith('.jsonl')).sort()) {
      const raw = fs.readFileSync(path.join(vDir, f));
      if (raw.length > 0 && raw[raw.length - 1] !== 0x0a) missingEofNl = true;
      for (const line of raw.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try { rows.push(JSON.parse(line)); } catch { bad += 1; }
      }
    }
    return { rows, bad, missingEofNl };
  };
  const runApprove = (h) => runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', h, '--reviewer', 'boss']);

  // Case A：2 整行 + 第 3 行前 20 字节无换行撕裂尾
  const textsA = ['CaseA-甲', 'CaseA-乙', 'CaseA-丙', 'CaseA-丁'];
  const hA = await ingestBatch(textsA);
  const recsA = readDetailLines(s.dataDir).map((x) => x.rec).filter((r) => r.batch_hash === hA);
  const preA = recsA.slice(0, 2).map((r) => JSON.stringify(makeStdLine(r, hA))).join('\n') + '\n';
  const tornThird = JSON.stringify(makeStdLine(recsA[2], hA)).slice(0, 20);
  writeRaw(todayFile, preA + tornThird);
  const aA = await runApprove(hA);
  assert.equal(aA.code, 0, aA.stderr);
  const afterA = readAllVerified();
  const rowsA = afterA.rows.filter((r) => r.batch_hash === hA);
  assert.equal(afterA.bad, 0, 'Case A approve 后不得有坏行');
  assert.equal(afterA.missingEofNl, false, 'Case A 文件末尾须以换行收尾');
  assert.equal(rowsA.length, 4);
  assert.deepEqual(rowsA.map((r) => r.text).sort(), [...textsA].sort());
  const aA2 = await runApprove(hA);
  assert.equal(JSON.parse(aA2.stdout.trim()).results[0].already, true);
  assert.equal(readAllVerified().rows.filter((r) => r.batch_hash === hA).length, 4);

  // Case B：预置完整 JSON 但末尾无换行（另起一个新批次，先清空今天文件避免 Case A 影响按 hash 计数断言）
  const textsB = ['CaseB-一', 'CaseB-二', 'CaseB-三', 'CaseB-四'];
  const hB = await ingestBatch(textsB);
  const recsB = readDetailLines(s.dataDir).map((x) => x.rec).filter((r) => r.batch_hash === hB);
  const noNl = recsB.slice(0, 3).map((r) => JSON.stringify(makeStdLine(r, hB))).join('\n'); // 末尾故意不带 \n
  writeRaw(todayFile, noNl);
  const aB = await runApprove(hB);
  assert.equal(aB.code, 0, aB.stderr);
  const afterB = readAllVerified();
  const rowsB = afterB.rows.filter((r) => r.batch_hash === hB);
  assert.equal(afterB.bad, 0, 'Case B 不得出现 } 与 { 粘连坏行');
  assert.equal(afterB.missingEofNl, false);
  assert.equal(rowsB.length, 4);
  assert.deepEqual(rowsB.map((r) => r.text).sort(), [...textsB].sort());
  const aB2 = await runApprove(hB);
  assert.equal(JSON.parse(aB2.stdout.trim()).results[0].already, true);
  assert.equal(readAllVerified().rows.filter((r) => r.batch_hash === hB).length, 4);

  // Case C：预置 2 行在昨天日期文件里 → 今天 approve 跨文件合计只补差额不重复
  const textsC = ['CaseC-甲', 'CaseC-乙', 'CaseC-丙'];
  const hC = await ingestBatch(textsC);
  const recsC = readDetailLines(s.dataDir).map((x) => x.rec).filter((r) => r.batch_hash === hC);
  writeRaw(yesterdayFile, recsC.slice(0, 2).map((r) => JSON.stringify(makeStdLine(r, hC))).join('\n') + '\n');
  const aC = await runApprove(hC);
  assert.equal(aC.code, 0, aC.stderr);
  const rC = JSON.parse(aC.stdout.trim()).results[0];
  assert.equal(rC.resumed_existing, 2);
  assert.equal(rC.written, 1, '昨天已有 2 行，今天只应补 1 行差额');
  const allAfterC = readAllVerified();
  const rowsC = allAfterC.rows.filter((r) => r.batch_hash === hC);
  assert.equal(allAfterC.bad, 0);
  assert.equal(rowsC.length, 3, '跨所有日期文件合计该 hash 恰好 3 行');
  assert.deepEqual(rowsC.map((r) => r.text).sort(), [...textsC].sort());

  console.log('METRIC_R3_REVIEW', JSON.stringify({
    caseA: { lines: rowsA.length, bad: afterA.bad, rerunLines: 4 },
    caseB: { lines: rowsB.length, bad: afterB.bad, rerunLines: 4 },
    caseC: { linesAcrossFiles: rowsC.length, bad: allAfterC.bad, resumedExisting: rC.resumed_existing, writtenToday: rC.written },
  }));
});

test('19. R4-1 已 approved 历史批次缺换行完整 JSON 保护（同日/跨天）与受保护残段分隔追加', async (t) => {
  const s = await startReceiver(t);
  const token = s.token;
  const ingestBatch = async (arr, extra = {}) => {
    const body = makeEnvelope(arr.map((text) => ({ text })), extra);
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(body),
    });
    return (await r.json()).batch_hash;
  };
  const runApprove = (dataDir, h) => runNodeCli(REVIEW_PATH, ['--data-dir', dataDir, 'approve', '--batch', h, '--reviewer', 'boss']);
  const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const yestTag = new Date(Date.now() - 86400000).toISOString().slice(0, 10).replace(/-/g, '');

  // 场景 1：同日文件已 approved P1 最后一行缺换行 → approve 新批 P2 后 P1 不丢
  const p1Texts = ['P1-保护-1', 'P1-保护-2', 'P1-保护-3'];
  const hP1 = await ingestBatch(p1Texts);
  assert.equal((await runApprove(s.dataDir, hP1)).code, 0);
  const vDir = path.join(s.dataDir, 'verified');
  const todayFile = path.join(vDir, `verified-items-${todayTag}.jsonl`);
  const orig = fs.readFileSync(todayFile);
  assert.equal(orig[orig.length - 1], 0x0a);
  fs.writeFileSync(todayFile, orig.subarray(0, orig.length - 1), { mode: 0o600 }); // 删掉末尾换行

  const hP2 = await ingestBatch(['P2-新批-1', 'P2-新批-2']);
  assert.equal((await runApprove(s.dataDir, hP2)).code, 0);

  const readV = () => {
    const rows = [];
    let bad = 0;
    let noEofNl = false;
    for (const f of fs.readdirSync(vDir).filter((n) => n.startsWith('verified-items-') && n.endsWith('.jsonl'))) {
      const b = fs.readFileSync(path.join(vDir, f));
      if (b.length > 0 && b[b.length - 1] !== 0x0a) noEofNl = true;
      for (const l of b.toString('utf8').split('\n')) {
        if (!l.trim()) continue;
        try { rows.push(JSON.parse(l)); } catch { bad += 1; }
      }
    }
    return { rows, bad, noEofNl };
  };
  let v = readV();
  const p1AfterSameDay = v.rows.filter((r) => r.batch_hash === hP1);
  assert.equal(p1AfterSameDay.length, 3, '同日场景 P1 必须仍为 3 行');
  assert.deepEqual(p1AfterSameDay.map((r) => r.text).sort(), [...p1Texts].sort());
  assert.equal(v.bad, 0);
  assert.equal(v.noEofNl, false, '处理后文件须以换行收尾');

  // 场景 2：跨天昨天文件 —— 把已 approved 的 P1 verified 文件改名为昨天日期再去换行，approve 新批次
  const hP2b = await ingestBatch(['跨天保护-P2']);
  assert.equal((await runApprove(s.dataDir, hP2b)).code, 0);
  // 先隔离出独立干净 dataDir 更直观：另起一个小 receiver 验证跨天文件改名场景
  const s2x = await startReceiver(t);
  const rI = await fetch(`${s2x.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s2x.token), body: JSON.stringify(makeEnvelope([{ text: '跨天P1-a' }, { text: '跨天P1-b' }, { text: '跨天P1-c' }])),
  });
  const hX1 = (await rI.json()).batch_hash;
  assert.equal((await runApprove(s2x.dataDir, hX1)).code, 0);
  const vDir2 = path.join(s2x.dataDir, 'verified');
  const yestFile = path.join(vDir2, `verified-items-${yestTag}.jsonl`);
  fs.renameSync(path.join(vDir2, `verified-items-${todayTag}.jsonl`), yestFile);
  const yb = fs.readFileSync(yestFile);
  fs.writeFileSync(yestFile, yb.subarray(0, yb.length - 1), { mode: 0o600 });
  const rI2 = await fetch(`${s2x.baseUrl}/v1/context/ingest`, {
    method: 'POST', headers: authHeaders(s2x.token), body: JSON.stringify(makeEnvelope([{ text: '跨天P2-新内容' }])),
  });
  const hX2 = (await rI2.json()).batch_hash;
  assert.equal((await runApprove(s2x.dataDir, hX2)).code, 0);
  const rows2 = [];
  let bad2 = 0, noNl2 = false;
  for (const f of fs.readdirSync(vDir2)) {
    const b = fs.readFileSync(path.join(vDir2, f));
    if (b.length && b[b.length - 1] !== 0x0a) noNl2 = true;
    for (const l of b.toString('utf8').split('\n')) {
      if (!l.trim()) continue;
      try { rows2.push(JSON.parse(l)); } catch { bad2 += 1; }
    }
  }
  assert.equal(rows2.filter((r) => r.batch_hash === hX1).length, 3, '跨天场景 P1 也必须仍为 3 行');
  assert.equal(bad2, 0);
  assert.equal(noNl2, false);

  // 场景 3：撕裂残段含已 approved hash → 不截断删字节，新批追加前先补换行分隔且结果带 preserved_foreign_tail:true
  const tornFrag = '{"verified_at":"2026-01-01","batch_hash":"' + hP1; // 不完整 JSON，含 approved hash
  fs.appendFileSync(todayFile, tornFrag);
  const hP3 = await ingestBatch(['保护残段后的新批A', '保护残段后的新批B'], { consentKey: token });
  const aP3 = await runApprove(s.dataDir, hP3);
  assert.equal(aP3.code, 0, aP3.stderr);
  const resP3 = JSON.parse(aP3.stdout.trim()).results[0];
  assert.equal(resP3.preserved_foreign_tail, true, '结果须带 preserved_foreign_tail:true');
  const rawAfterP3 = fs.readFileSync(todayFile, 'utf8');
  assert.ok(rawAfterP3.includes(tornFrag), '含 approved hash 的残段字节须原样保留');
  assert.ok(rawAfterP3.includes(tornFrag + '\n{'), '新批首行不得粘在残段屁股后面');
  const afterLines = rawAfterP3.split('\n').filter(Boolean);
  // 除那一行受保护的撕裂行之外所有行均可独立 JSON.parse
  let badAfter = 0;
  const p3Parsed = [];
  for (const l of afterLines) {
    try { const r = JSON.parse(l); if (r.batch_hash === hP3) p3Parsed.push(r); } catch { badAfter += 1; }
  }
  assert.equal(badAfter, 1, '只有保留的那 1 个受保护撕裂残段不可 parse（属预期原样保留）');
  assert.equal(p3Parsed.length, 2, '新批 P3 两行全部独立可解析');
  const st = await (await fetch(`${s.baseUrl}/v1/context/stats`, { headers: { authorization: `Bearer ${token}` } })).json();
  console.log('METRIC_R4_TAIL', JSON.stringify({ sameDayP1Lines: p1AfterSameDay.length, crossDayP1Lines: rows2.filter((r) => r.batch_hash === hX1).length, preservedForeignTailFlag: resP3.preserved_foreign_tail, newP3Parsed: p3Parsed.length, preservedTornLines: badAfter, approvedTotalInStats: st.data.approved_items }));
});

test('20. R4-2 非前缀多重集差集、R4-3 转义引号与 UPDATE 失败残尾逐字节回滚', async (t) => {
  const s = await startReceiver(t);
  const token = s.token;
  const ingestBatch = async (arr) => {
    const r = await fetch(`${s.baseUrl}/v1/context/ingest`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(makeEnvelope(arr.map((text) => ({ text })))),
    });
    return (await r.json()).batch_hash;
  };

  // 1) R4-2 非前缀/乱序残行：预置 item 2 与 item 0（缺 item 1）→ 只补 item 1，不重复 item 2
  const rTag = crypto.randomBytes(4).toString('hex');
  const texts = [`prefix-${rTag}-0`, `prefix-${rTag}-1`, `prefix-${rTag}-2`];
  const hNp = await ingestBatch(texts);
  const recsNp = readDetailLines(s.dataDir).map((x) => x.rec).filter((r) => r.batch_hash === hNp);
  const vDir = path.join(s.dataDir, 'verified');
  fs.mkdirSync(vDir, { recursive: true, mode: 0o700 });
  const vFile = path.join(vDir, `verified-items-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`);
  const mkL = (rec) => JSON.stringify({ verified_at: new Date().toISOString(), reviewer: 'pre', batch_hash: hNp, text: rec.text, meta: rec.meta, session_id: rec.session_id, data_type: rec.data_type });
  fs.writeFileSync(vFile, mkL(recsNp[2]) + '\n' + mkL(recsNp[0]) + '\n', { mode: 0o600 }); // 乱序 2,0

  const aNp = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hNp, '--reviewer', 'boss']);
  assert.equal(aNp.code, 0, aNp.stderr);
  const resNp = JSON.parse(aNp.stdout.trim()).results[0];
  assert.equal(resNp.written + resNp.resumed_existing, 3);
  assert.equal(resNp.written, 1);
  assert.equal(resNp.resumed_existing, 2);
  const linesNp = fs.readFileSync(vFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.batch_hash === hNp);
  assert.equal(linesNp.length, 3, 'item 2 不得重复、item 1 不得漏');
  assert.deepEqual(linesNp.map((r) => r.text).sort(), [...texts].sort());
  const aNp2 = await runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', hNp, '--reviewer', 'boss']);
  assert.equal(JSON.parse(aNp2.stdout.trim()).results[0].already, true);
  assert.equal(fs.readFileSync(vFile, 'utf8').split('\n').filter(Boolean).length, 3);

  // 2) R4-3 转义双/单引号秘密 0 泄漏与未闭合转义引号性能
  const cSec = 'SecCan' + crypto.randomBytes(4).toString('hex') + 'Z9';
  const qOut = redactSecrets(`password="abc \\" ${cSec}";token=Tok${cSec}99`);
  assert.ok(!qOut.includes(cSec) && !qOut.includes(`Tok${cSec}99`), `转义引号内秘密泄漏: ${qOut}`);
  const cSq = 'SqSec' + crypto.randomBytes(4).toString('hex') + 'K2';
  const sqOut = redactSecrets(`password='abc \\' ${cSq}'`);
  assert.ok(!sqOut.includes(cSq), '单引号转义值不得提前闭合泄漏');

  const soup = '\\"'.repeat(25000);
  for (let i = 0; i < 5; i++) redactSecrets(soup);
  const p0 = performance.now();
  redactSecrets(soup);
  const soupMs = performance.now() - p0;
  assert.ok(soupMs < 50, `未闭合转义引号 ×25000 须 <50ms，实测 ${soupMs.toFixed(2)}ms`);

  // 3) UPDATE 触发器故障注入：补换行场景与截断场景失败后文件逐字节一致
  const trigDb = new DatabaseSync(s.rx.dbPath);
  trigDb.exec(`CREATE TRIGGER fail_approve_update BEFORE UPDATE ON context_inbox_index
    WHEN old.review_state = 'pending_review' BEGIN SELECT RAISE(FAIL, 'inject_update_fail'); END;`);
  trigDb.close();
  const snapDir = (dir) => {
    const m = new Map();
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()) {
      const b = fs.readFileSync(path.join(dir, f));
      m.set(f, { sha: sha256Hex(b), bytes: Buffer.from(b) });
    }
    return m;
  };
  const assertMapsEqual = (a, b) => {
    assert.deepEqual([...b.keys()].sort(), [...a.keys()].sort(), '文件列表须完全一致');
    for (const [k, v] of a) {
      assert.equal(b.get(k).sha, v.sha, `文件 ${k} sha256 须逐字节一致`);
      assert.ok(b.get(k).bytes.equals(v.bytes), `文件 ${k} 字节须完全相等`);
    }
  };
  const runCliOut = (h) => runNodeCli(REVIEW_PATH, ['--data-dir', s.dataDir, 'approve', '--batch', h]);

  try {
    // 另起一个干净目录做注入避免前面已有 approved 行干扰
    const sB = await startReceiver(t);
    const rA = await fetch(`${sB.baseUrl}/v1/context/ingest`, { method: 'POST', headers: authHeaders(sB.token), body: JSON.stringify(makeEnvelope([{ text: '滚A1' }, { text: '滚A2' }])) });
    const hhA = (await rA.json()).batch_hash;
    const rB = await fetch(`${sB.baseUrl}/v1/context/ingest`, { method: 'POST', headers: authHeaders(sB.token), body: JSON.stringify(makeEnvelope([{ text: '滚B1' }, { text: '滚B2' }])) });
    const hhB = (await rB.json()).batch_hash;
    const rC = await fetch(`${sB.baseUrl}/v1/context/ingest`, { method: 'POST', headers: authHeaders(sB.token), body: JSON.stringify(makeEnvelope([{ text: '滚C1' }])) });
    const hhC = (await rC.json()).batch_hash;

    const vdB = path.join(sB.dataDir, 'verified');
    fs.mkdirSync(vdB, { recursive: true, mode: 0o700 });
    const tfB = path.join(vdB, `verified-items-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.jsonl`);
    const recsB = readDetailLines(sB.dataDir).map((x) => x.rec);
    const byHash = (h) => recsB.filter((r) => r.batch_hash === h);
    const stdL = (r, h) => JSON.stringify({ verified_at: new Date().toISOString(), reviewer: 'x', batch_hash: h, text: r.text, meta: r.meta, session_id: r.session_id, data_type: r.data_type });

    const tdbB = new DatabaseSync(sB.rx.dbPath);
    tdbB.exec(`CREATE TRIGGER fail_upd BEFORE UPDATE ON context_inbox_index WHEN old.review_state = 'pending_review' BEGIN SELECT RAISE(FAIL, 'boom'); END;`);

    // A: 补换行场景 —— 1 个完整 JSON 无尾换行
    fs.writeFileSync(tfB, stdL(byHash(hhA)[0], hhA), { mode: 0o600 });
    const beforeA = snapDir(vdB);
    const outA = await runNodeCli(REVIEW_PATH, ['--data-dir', sB.dataDir, 'approve', '--batch', hhA]);
    assert.equal(outA.code, 1, '触发器失败时 CLI 须非零退出: ' + outA.stdout);
    assert.equal(JSON.parse(outA.stdout.trim()).results[0].code, 'APPROVE_FAILED');
    assertMapsEqual(beforeA, snapDir(vdB));

    // B: 截断场景 —— 1 个完整 JSON 带换行 + 不含 approved hash 的撕裂半行
    const tornB = '{"batch_hash":"uncommitted-not-approved';
    fs.writeFileSync(tfB, stdL(byHash(hhB)[0], hhB) + '\n' + tornB, { mode: 0o600 });
    const beforeB = snapDir(vdB);
    const outB = await runNodeCli(REVIEW_PATH, ['--data-dir', sB.dataDir, 'approve', '--batch', hhB]);
    assert.equal(outB.code, 1);
    assertMapsEqual(beforeB, snapDir(vdB));

    // C: 保护残段不删 + 目标前补 \n 后 UPDATE 失败 → 新追加部分也回滚回原字节
    const hApp1 = (await (await fetch(`${sB.baseUrl}/v1/context/ingest`, { method: 'POST', headers: authHeaders(sB.token), body: JSON.stringify(makeEnvelope([{ text: '已审P1-原文' }])) })).json()).batch_hash;
    // 先撤掉 fail_upd 触发器才能 approve hhC，再装回去测 hhC2
    tdbB.exec('DROP TRIGGER fail_upd');
    fs.rmSync(tfB);
    const aPre = await runNodeCli(REVIEW_PATH, ['--data-dir', sB.dataDir, 'approve', '--batch', hhC]);
    assert.equal(aPre.code, 0, aPre.stderr);
    assert.ok(hApp1.length === 64);
    // 在已 approved 的 hhC 文件尾追加含 hhC hash 的撕裂段且无换行
    const tornC = '{"batch_hash":"' + hhC + '","text":"未完';
    fs.appendFileSync(tfB, tornC);
    tdbB.exec(`CREATE TRIGGER fail_upd BEFORE UPDATE ON context_inbox_index WHEN old.review_state = 'pending_review' BEGIN SELECT RAISE(FAIL, 'boom'); END;`);
    const hhC2 = (await (await fetch(`${sB.baseUrl}/v1/context/ingest`, { method: 'POST', headers: authHeaders(sB.token), body: JSON.stringify(makeEnvelope([{ text: '回滚C2' }])) })).json()).batch_hash;
    const beforeC = snapDir(vdB);
    const outC = await runNodeCli(REVIEW_PATH, ['--data-dir', sB.dataDir, 'approve', '--batch', hhC2]);
    assert.equal(outC.code, 1);
    assertMapsEqual(beforeC, snapDir(vdB));
    tdbB.close();

    console.log('METRIC_R4_ROLLBACK', JSON.stringify({ nonPrefix: { written: resNp.written, resumedExisting: resNp.resumed_existing, finalLines: linesNp.length }, soupEscapedQuoteMs: Number(soupMs.toFixed(3)), rollbackCasesPassed: ['append_nl', 'truncate_torn', 'protected_foreign_tail_append_nl'], byteExactRestored: true }));
  } finally {
    try { const c = new DatabaseSync(s.rx.dbPath); c.exec('DROP TRIGGER IF EXISTS fail_approve_update'); c.close(); } catch { /* ignore */ }
  }
});
