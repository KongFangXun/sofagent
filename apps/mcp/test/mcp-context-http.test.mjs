// apps/mcp/test/mcp-context-http.test.mjs · MCP context_push/context_read 与 Streamable HTTP 网关集成测试
// 跑法：node --test apps/mcp/test/mcp-context-http.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueToken, issueBotToken, issueScopedToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';
import { createContextReceiver } from '../../channel-dsh/station/context-collector/receiver.mjs';
import { approveBatches } from '../../channel-dsh/station/context-collector/review.mjs';
import { createShell, TOOL_NAMES } from '../server.mjs';
import { createMcpHttpServer } from '../http-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.resolve(REPO, 'apps/console/test/seed.mjs');
const HTTP_SERVER_FILE = path.resolve(HERE, '../http-server.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
const T0 = '2026-12-30T00:00:00Z';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ctx-http-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(seedRun.status, 0, `seed 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const db = openDb(dbFile);
db.exec(`
  INSERT INTO org_node VALUES ('u2','d1','user','同域乙','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d1','viewer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u2','d1','u2','${T0}',NULL);
`);

const t1Token = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2Token = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;
const t3BothA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:read', 'context:write'] }).token;
const t3WriteB = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] }).token;
const t3ReadB = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:read'] }).token;

const ingestToken = crypto.randomBytes(24).toString('hex');
const inboxDir = path.join(tmp, 'inbox');
const verifiedDir = path.join(inboxDir, 'verified');
const receiver = createContextReceiver({ dataDir: inboxDir, token: ingestToken, port: 0 });
const bound = await receiver.start(0, '127.0.0.1');

const contextStore = {
  ingestUrl: `http://127.0.0.1:${bound.port}/v1/context/ingest`,
  ingestToken,
  verifiedDir,
  maxPushPerMinute: 500,
};
const consoleServer = createConsoleServer({ db, ontology, contextStore });
await new Promise((r) => consoleServer.listen(0, '127.0.0.1', r));
const consoleBase = `http://127.0.0.1:${consoleServer.address().port}`;

const gw = createMcpHttpServer({ port: 0, apiBase: consoleBase });
const gwPort = await gw.listen();
const gwUrl = `http://127.0.0.1:${gwPort}`;

test.after(async () => {
  await gw.close();
  await new Promise((r) => consoleServer.close(r));
  consoleServer.closeAllConnections?.();
  await receiver.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function rpcPost(body, { token, accept } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (accept !== undefined) headers.accept = accept;
  const res = await fetch(`${gwUrl}/mcp`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function parseRpcReply(res) {
  const ct = String(res.headers.get('content-type') || '');
  if (ct.includes('text/event-stream')) {
    const dataLine = res.text.split('\n').find((l) => l.startsWith('data: '));
    assert.ok(dataLine, `SSE 响应缺 data 行：${res.text.slice(0, 200)}`);
    return JSON.parse(dataLine.slice('data: '.length));
  }
  return JSON.parse(res.text);
}

test('tools/list 恰 11 工具，context_push required 含 kind/request_id/text', async () => {
  const shell = createShell({ env: { base: consoleBase, token: t3BothA, timeoutMs: 5000 }, preInitialized: true });
  const r = await shell.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = r.result.tools;
  assert.equal(tools.length, 11);
  assert.equal(TOOL_NAMES.length, 11);
  const names = tools.map((t) => t.name).sort();
  assert.ok(names.includes('context_push') && names.includes('context_read'));
  assert.ok(names.includes('agent_search') && names.includes('collab_list') && names.includes('collab_offer') && names.includes('collab_decide'));
  assert.ok(!names.includes('sign') && !names.includes('reject'));
  const cp = tools.find((t) => t.name === 'context_push');
  assert.deepEqual([...cp.inputSchema.required].sort(), ['kind', 'request_id', 'text']);
  assert.equal(cp.inputSchema.properties.kind.enum.length, 2);
});

test('MCP 壳参数前置闸：伪造身份 / 非法参数一律 -32602 且零 HTTP', async () => {
  const shell = createShell({ env: { base: consoleBase, token: t3BothA, timeoutMs: 5000 }, preInitialized: true });
  let hits = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    hits += 1;
    return origFetch(input, init);
  };
  try {
    const cases = [
      ['context_push', { kind: 'context', request_id: 'valid-req-1', text: 'hi', actor_id: 'forged' }],
      ['context_push', { kind: 'context', request_id: 'valid-req-1', text: 'hi', org_id: 'forged' }],
      ['context_push', { kind: 'bogus', request_id: 'valid-req-1', text: 'hi' }],
      ['context_push', { kind: 'memory', request_id: 'short', text: 'hi' }],
      ['context_push', { kind: 'context', request_id: 'valid-req-1', text: '' }],
      ['context_push', { kind: 'context', request_id: 'valid-req-1', text: '   ' }],
      ['context_read', { limit: 0 }],
      ['context_read', { limit: 101 }],
      ['context_read', { limit: 1.5 }],
      ['context_read', { cursor: 123 }],
      ['handoff', { object_ref: 'ticket#847219', action_id: 'reject', summary: '退', task_id: '01JTASK847219', expected_version: 2, verdict: 'reject' }],
    ];
    for (const [i, [name, args]] of cases.entries()) {
      const r = await shell.handle({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name, arguments: args } });
      assert.equal(r.error?.code, -32602, `${name} ${JSON.stringify(args)} 实得 ${JSON.stringify(r)}`);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(hits, 0, `前置闸拒绝的请求不应产生任何 HTTP（实发 ${hits} 次）`);
});

test('http-server.mjs 源码不含固定 MCP token 或签名密钥环境变量名', () => {
  const src = fs.readFileSync(HTTP_SERVER_FILE, 'utf8');
  const forbiddenTokenName = ['SOFAGENT', 'MCP', 'TOKEN'].join('_');
  const forbiddenSecretName = ['SOFAGENT', 'TOKEN', 'SECRET'].join('_');
  assert.equal(src.includes(forbiddenTokenName), false);
  assert.equal(src.includes(forbiddenSecretName), false);
});

test('网关启动硬校验：非 127.0.0.1 host 与非回环 apiBase 拒启动', () => {
  assert.throws(() => createMcpHttpServer({ host: '0.0.0.0', apiBase: consoleBase }));
  assert.throws(() => createMcpHttpServer({ host: '127.0.0.2', apiBase: consoleBase }));
  assert.throws(() => createMcpHttpServer({ apiBase: 'http://10.0.0.8:8787' }));
  assert.throws(() => createMcpHttpServer({ apiBase: 'not-a-url' }));
});

test('HTTP 网关鉴权：healthz 开放；匿名 401；t1/t2 403；GET /mcp 405；DELETE 200；未知路径 404', async () => {
  const health = await fetch(`${gwUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const noAuth = await rpcPost(msg);
  assert.equal(noAuth.status, 401);
  assert.equal(JSON.parse(noAuth.text).error.code, 'UNAUTHENTICATED');

  const badScheme = await fetch(`${gwUrl}/mcp`, {
    method: 'POST', headers: { authorization: 'Basic abc', 'content-type': 'application/json' }, body: JSON.stringify(msg),
  });
  assert.equal(badScheme.status, 401);

  for (const badTok of [t1Token, t2Token, 't2.something.fake', 'bad-token']) {
    const r = await rpcPost(msg, { token: badTok });
    assert.equal(r.status, 403, `${badTok.slice(0, 6)} 应 403 实得 ${r.status}`);
    assert.equal(JSON.parse(r.text).error.code, 'PERMISSION_DENIED');
  }

  const g = await fetch(`${gwUrl}/mcp`);
  assert.equal(g.status, 405);
  assert.equal(g.headers.get('allow'), 'POST');
  const del = await fetch(`${gwUrl}/mcp`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), { ok: true });
  assert.equal((await fetch(`${gwUrl}/other`)).status, 404);
});

test('HTTP 网关报文形态：坏 JSON -32700、批量数组/原始值 -32600、通知 202、超 1MB 413', async () => {
  const badJson = await rpcPost('{broken-json', { token: t3BothA });
  assert.equal(badJson.status, 400);
  assert.equal(JSON.parse(badJson.text).error.code, -32700);

  for (const nonObj of [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], 'hello', null, 42]) {
    const r = await rpcPost(JSON.stringify(nonObj), { token: t3BothA });
    assert.equal(r.status, 400, `payload=${String(nonObj)} 应 400`);
    assert.equal(JSON.parse(r.text).error.code, -32600);
  }

  const note = await rpcPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, { token: t3BothA });
  assert.equal(note.status, 202);
  assert.equal(note.text, '');

  const bigBody = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', pad: 'x'.repeat(1024 * 1024 + 2048) });
  const big = await rpcPost(bigBody, { token: t3BothA });
  assert.equal(big.status, 413, `超 1MB 应 413 实得 ${big.status} ${big.text.slice(0, 120)}`);
});

test('HTTP 网关同 token initialize → tools/list → context_push → 人审 → context_read 全链路', async () => {
  const acceptBoth = 'application/json, text/event-stream';
  const initR = await rpcPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, { token: t3BothA, accept: acceptBoth });
  assert.equal(initR.status, 200);
  assert.match(initR.headers.get('content-type'), /application\/json/);
  assert.equal(parseRpcReply(initR).result.protocolVersion, '2024-11-05');

  const listR = await rpcPost({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { token: t3BothA, accept: acceptBoth });
  assert.equal(parseRpcReply(listR).result.tools.length, 11);

  // SSE 协商：Accept 只含 text/event-stream（不含 application/json）
  const sseR = await rpcPost({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { token: t3BothA, accept: 'text/event-stream' });
  assert.equal(sseR.status, 200);
  assert.match(sseR.headers.get('content-type'), /^text\/event-stream/);
  assert.match(sseR.text, /^event: message\ndata: /);
  assert.equal(parseRpcReply(sseR).result.tools.length, 11);

  // Accept 大小写不敏感（F-2）：混合大小写 Text/Event-Stream 也协商为 SSE
  const sseMixed = await rpcPost({ jsonrpc: '2.0', id: 31, method: 'tools/list' }, { token: t3BothA, accept: 'Text/Event-Stream' });
  assert.equal(sseMixed.status, 200);
  assert.match(sseMixed.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(parseRpcReply(sseMixed).result.tools.length, 11);

  const marker = `E2E_CTX_${crypto.randomBytes(4).toString('hex')}`;
  const pushR = await rpcPost({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'context_push', arguments: { kind: 'memory', request_id: `e2e-${marker}`, text: `${marker} 通过 HTTP 网关推送的经验` } },
  }, { token: t3BothA, accept: acceptBoth });
  const pushOut = parseRpcReply(pushR);
  assert.equal(pushOut.result?.isError, undefined, JSON.stringify(pushOut));
  const pushedBody = JSON.parse(pushOut.result.content[0].text);
  assert.equal(pushedBody.data.review_status, 'pending_review');

  // 批准前 context_read 经 HTTP 网关不可见
  const beforeApprove = await rpcPost({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'context_read', arguments: { q: marker } } }, { token: t3BothA, accept: acceptBoth });
  const beforeData = JSON.parse(parseRpcReply(beforeApprove).result.content[0].text).data;
  assert.equal(beforeData.items.length, 0);

  const ap = await approveBatches({ dataDir: inboxDir, batch: pushedBody.data.batch_hash, reviewer: 'mcp-test-admin' });
  assert.ok(ap.results[0].ok);

  const afterApprove = await rpcPost({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'context_read', arguments: { q: marker, limit: 10 } } }, { token: t3BothA, accept: acceptBoth });
  const afterData = JSON.parse(parseRpcReply(afterApprove).result.content[0].text).data;
  assert.equal(afterData.items.length, 1, JSON.stringify(afterData));
  assert.ok(afterData.items[0].text.includes(marker));
});

test('跨请求并发隔离：A/B 各自 t3 并发推 20 次 source_ref 严格归属各自 im_userid；读写异 scope 并发零串号', async () => {
  const tagA = `USERA_${crypto.randomBytes(3).toString('hex')}`;
  const tagB = `USERB_${crypto.randomBytes(3).toString('hex')}`;
  const jobs = [];
  for (let i = 0; i < 20; i++) {
    jobs.push(rpcPost({
      jsonrpc: '2.0', id: 1000 + i, method: 'tools/call',
      params: { name: 'context_push', arguments: { kind: 'context', request_id: `ca-${tagA}-${i}`, text: `${tagA} item ${i}` } },
    }, { token: t3BothA, accept: 'application/json' }));
    jobs.push(rpcPost({
      jsonrpc: '2.0', id: 2000 + i, method: 'tools/call',
      params: { name: 'context_push', arguments: { kind: 'context', request_id: `cb-${tagB}-${i}`, text: `${tagB} item ${i}` } },
    }, { token: t3WriteB, accept: 'application/json' }));
  }
  // 同时混入只读 context:read token 的并发读：若串号成写 token，会因缺 scope 403
  for (let i = 0; i < 20; i++) {
    jobs.push(rpcPost({
      jsonrpc: '2.0', id: 3000 + i, method: 'tools/call',
      params: { name: 'context_read', arguments: { limit: 5 } },
    }, { token: t3ReadB, accept: 'application/json' }));
  }
  const results = await Promise.all(jobs);
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 200, `第 ${i} 个并发请求 HTTP 非 200：${r.status}`);
    const out = parseRpcReply(r);
    assert.ok(out.result?.content && !out.result.isError, `第 ${i} 个并发工具调用失败：${JSON.stringify(out)}`);
  }

  const pendingRows = [];
  for (const f of fs.readdirSync(inboxDir)) {
    if (!/^items-\d{8}\.jsonl$/.test(f)) continue;
    for (const line of fs.readFileSync(path.join(inboxDir, f), 'utf8').split('\n')) {
      if (line.includes(tagA) || line.includes(tagB)) pendingRows.push(JSON.parse(line));
    }
  }
  const rowsA = pendingRows.filter((x) => x.text.includes(tagA));
  const rowsB = pendingRows.filter((x) => x.text.includes(tagB));
  assert.equal(rowsA.length, 20);
  assert.equal(rowsB.length, 20);
  for (const r of rowsA) assert.equal(r.meta.source_ref, 'mcp:u1', `A 的文本串到了 ${r.meta.source_ref}`);
  for (const r of rowsB) assert.equal(r.meta.source_ref, 'mcp:u2', `B 的文本串到了 ${r.meta.source_ref}`);
});
