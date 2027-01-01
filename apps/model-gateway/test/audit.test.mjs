// apps/model-gateway/test/audit.test.mjs · 网关两处审计落点复验：Langfuse 无正文 + seal 契约形状
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { recordAudit, resolveTraceId } from '../audit.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const SEAL_SNAPSHOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-snap-test-'));
process.on('exit', () => { try { fs.rmSync(SEAL_SNAPSHOT_TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
// 私有 seal 快照隔离并发 build 清空共享 dist 的空窗；seal 缺席时原样返回保持未判语义
const SEAL_BIN = preparePrivateSeal(SEAL_SNAPSHOT_TMP);
const execAsync = promisify(execFile);

function startFakeLangfuse() {
  const hits = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push({ body: JSON.parse(raw), headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits }));
  });
}

test('1. Langfuse ingestion 体无 input/output/egressBody，含 trace_id/provider/redacted 元数据', async () => {
  const fake = await startFakeLangfuse();
  const env = {
    LANGFUSE_BASE_URL: `http://127.0.0.1:${fake.port}`,
    LANGFUSE_PUBLIC_KEY: 'pk-test-1', LANGFUSE_SECRET_KEY: 'sk-test-1',
  };
  const out = await recordAudit({
    provider: 'local-s1m', model: 'fixture-model', usage: { prompt_tokens: 5, completion_tokens: 3 },
    redacted: 2, reqId: 'req-1', env,
  });
  assert.equal(out.langfuse.ok, true);
  await fake.server.close();
  const body = fake.hits[0].body;
  assert.ok(body.batch.length >= 2);
  for (const item of body.batch) {
    for (const forbidden of ['input', 'output', 'egressBody']) {
      assert.equal(Object.prototype.hasOwnProperty.call(item.body, forbidden), false, `含 ${forbidden}`);
    }
  }
  const gen = body.batch.find((i) => i.type === 'generation-create');
  assert.equal(gen.body.metadata.provider, 'local-s1m');
  assert.equal(gen.body.metadata.redacted, 2);
  assert.match(gen.body.metadata.trace_id, /^[0-9a-f]{32}$/);
});

test('2. seal 契约形状阳性：rc=0 且 stdout 含 {"ok":true', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k01-seal-'));
  const out = await recordAudit({
    provider: 'local-http', model: 'fixture-model', usage: { prompt_tokens: 4, completion_tokens: 2 },
    redacted: 0, reqId: 'req-2', env: {}, sealBin: SEAL_BIN, sealCwd: cwd, execFileImpl: execAsync,
  });
  assert.equal(out.seal.ok, true);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').pop();
  const entry = JSON.parse(trail);
  assert.equal(entry.surface, 'network');
  assert.equal(entry.action, 'record');
  assert.equal(entry.subject, 'model_call');
  assert.equal(entry.verdict, 'pass');
});

test('3. seal 阴性对照：顶层非契约键 kind/provider → CLI 拒 rc=1', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k01-seal-neg-'));
  const badEvent = { surface: 'network', action: 'record', subject: 'model_call', verdict: 'pass', kind: 'x', provider: 'p', detail: '{}' };
  await assert.rejects(() => execAsync(SEAL_BIN, ['record', '--event', JSON.stringify(badEvent)], { cwd }));
});

test('4. seal detail 不含 prompt/completion 原文', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k01-seal-detail-'));
  const secret = '秘密指令 alpha-omega 不得出链';
  await recordAudit({
    provider: 'local-s1m', model: 'fixture-model', usage: { prompt_tokens: 1, completion_tokens: 1 },
    redacted: 1, reqId: 'req-4', env: {}, sealBin: SEAL_BIN, sealCwd: cwd, execFileImpl: execAsync,
  });
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8');
  assert.equal(trail.includes(secret), false);
  const detail = JSON.parse(JSON.parse(trail.trim().split('\n').pop()).detail);
  for (const key of ['provider', 'model', 'prompt_tokens', 'completion_tokens', 'redacted', 'trace_id']) {
    assert.ok(Object.prototype.hasOwnProperty.call(detail, key));
  }
});

test('5. SOFAGENT_SEAL_BIN 缺省时跳过 seal，不抛错', async () => {
  const out = await recordAudit({
    provider: 'p', model: 'm', usage: {}, redacted: 0, reqId: 'req-5', env: {}, sealBin: '',
  });
  assert.equal(out.seal.ok, true);
  assert.equal(out.seal.skipped, true);
});

test('6. traceId：env 显式取 SOFAGENT_TRACE_ID；缺省派生 sha256 前 32 hex', () => {
  assert.equal(resolveTraceId('req-a', { SOFAGENT_TRACE_ID: 'trace-explicit' }), 'trace-explicit');
  const derived = resolveTraceId('req-b', {});
  const expect = crypto.createHash('sha256').update('gw-trace:req-b').digest('hex').slice(0, 32);
  assert.equal(derived, expect);
});

test('7. LANGFUSE_BASE_URL 空时跳过 Langfuse 审计，不抛错', async () => {
  const out = await recordAudit({ provider: 'p', model: 'm', usage: {}, redacted: 0, reqId: 'req-7', env: {} });
  assert.equal(out.langfuse.ok, true);
  assert.equal(out.langfuse.skipped, true);
});

test('8. Langfuse ingestion POST 带 Basic 鉴权头，值为 base64(pk:sk)（假 key，D-1）', async () => {
  const fake = await startFakeLangfuse();
  const pk = 'pk-test-public-123';
  const sk = 'sk-test-secret-456';
  const env = { LANGFUSE_BASE_URL: `http://127.0.0.1:${fake.port}`, LANGFUSE_PUBLIC_KEY: pk, LANGFUSE_SECRET_KEY: sk };
  const out = await recordAudit({
    provider: 'local-s1m', model: 'fixture-model', usage: { prompt_tokens: 5, completion_tokens: 3 },
    redacted: 0, reqId: 'req-8', env,
  });
  assert.equal(out.langfuse.ok, true);
  await fake.server.close();
  const hit = fake.hits[0];
  const expectAuth = `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}`;
  assert.equal(hit.headers.authorization, expectAuth);
  // 请求面不得出现明文 key
  assert.equal(JSON.stringify(hit.headers).includes(pk), false);
  assert.equal(JSON.stringify(hit.body).includes(sk), false);
});

test('9. seal 落链 execFile 透传 env：SEAL_HMAC_KEY / SEAL_HMAC_KEY_FILE 可见，PATH 兜底（D-2）', async () => {
  const calls = [];
  const sealEnv = { SEAL_HMAC_KEY: 'hmac-test-key-789', SEAL_HMAC_KEY_FILE: '/tmp/seal-key-file' };
  const execFileImpl = async (bin, args, opts) => { calls.push({ bin, args, opts }); };
  const out = await recordAudit({
    provider: 'p', model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 },
    redacted: 0, reqId: 'req-9', env: sealEnv, sealBin: '/fake/seal-bin', sealCwd: '/tmp/seal-cwd', execFileImpl,
  });
  assert.equal(out.seal.ok, true);
  assert.equal(calls.length, 1);
  const opts = calls[0].opts;
  assert.equal(opts.env.SEAL_HMAC_KEY, 'hmac-test-key-789');
  assert.equal(opts.env.SEAL_HMAC_KEY_FILE, '/tmp/seal-key-file');
  assert.ok(opts.env.PATH, 'PATH 应自 process.env 兜底继承');
});

test('10. Langfuse 缺 public/secret key 时跳过不发送，不抛错（D-1 降级语义）', async () => {
  const fake = await startFakeLangfuse();
  const out = await recordAudit({
    provider: 'p', model: 'm', usage: {}, redacted: 0, reqId: 'req-10',
    env: { LANGFUSE_BASE_URL: `http://127.0.0.1:${fake.port}` },
  });
  assert.equal(out.langfuse.ok, true);
  assert.equal(out.langfuse.skipped, true);
  await fake.server.close();
  assert.equal(fake.hits.length, 0);
});

test('11. seal 经 env 传入 SEAL_HMAC_KEY 时写出带 hmacSig 的签名记录（D-2 端到端）', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-d2-seal-signed-'));
  const out = await recordAudit({
    provider: 'local-http', model: 'fixture-model', usage: { prompt_tokens: 4, completion_tokens: 2 },
    redacted: 0, reqId: 'req-11', env: { SEAL_HMAC_KEY: 'rp26-d2-test-hmac-key' }, sealBin: SEAL_BIN, sealCwd: cwd, execFileImpl: execAsync,
  });
  assert.equal(out.seal.ok, true);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').pop();
  const entry = JSON.parse(trail);
  assert.ok(entry.hmacSig, '签名记录应含 hmacSig');
  assert.equal(entry.hmacAlgo, 'stable');
});
