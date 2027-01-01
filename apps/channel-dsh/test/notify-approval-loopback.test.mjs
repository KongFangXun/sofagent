import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { notifyApproval } from '../src/ledger-bridge.mjs';

process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'local-unit-test-secret-0123456789abcdef';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, signer_org_id TEXT NOT NULL, outcome TEXT);
    INSERT INTO approval VALUES ('ap-loop-1', 'u1', NULL);
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, org_id TEXT NOT NULL, domain_id TEXT NOT NULL, retired_at TEXT);
    INSERT INTO identity VALUES ('feishu', 'ou_notify_u1', 'u1', 'd1', NULL);
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, retired_at TEXT);
    INSERT INTO org_node VALUES ('u1', NULL);
  `);
  return db;
}

async function listenLoopback(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { server, port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test('notifyApproval 非回环或非法 baseUrl：在查库与签 t1 前拒绝，0 次 HTTP 请求', async () => {
  const db = makeDb();
  let dbPrepareCalls = 0;
  const countingDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (...args) => { dbPrepareCalls += 1; return target.prepare(...args); };
      return Reflect.get(target, prop, receiver);
    },
  });
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('must not fetch non-loopback baseUrl'); };
  try {
    const badUrls = [
      'http://127.0.0.1.nip.io:8787',
      'http://localhost.nip.io:8787',
      'http://example.com:8787',
      'https://127.0.0.1:8787',
      'http://user:pass@127.0.0.1:8787',
      'ftp://127.0.0.1:21',
      'not-a-url',
      '',
      'http://[::2]:8787',
    ];
    for (const bad of badUrls) {
      const r = await notifyApproval(countingDb, { approvalId: 'ap-loop-1', baseUrl: bad });
      assert.equal(r.ok, false, `应拒绝: ${bad}`);
      assert.equal(r.reason, 'baseUrl 仅允许回环 http');
    }
    assert.equal(fetchCalls, 0, '非回环地址绝不应发出 HTTP');
    assert.equal(dbPrepareCalls, 0, '拒绝发生在查库与 issueToken 之前（issueToken 必经 identity/org_node 查询）');
  } finally {
    globalThis.fetch = origFetch;
    db.close();
  }
});

test('notifyApproval 回环服务 302 跳转：manual 不跟跳且目标服务器 0 命中', async () => {
  const db = makeDb();
  let targetHits = 0;
  let redirectHits = 0;
  let sawAuthAtRedirect = false;

  const target = await listenLoopback((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message_id: 'target-msg' }));
  });
  let redirect;
  try {
    redirect = await listenLoopback((req, res) => {
      redirectHits += 1;
      sawAuthAtRedirect = Boolean(req.headers.authorization);
      res.writeHead(302, { location: `http://127.0.0.1:${target.port}/stolen`, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });

    const rRedir = await notifyApproval(db, { approvalId: 'ap-loop-1', baseUrl: `http://127.0.0.1:${redirect.port}` });
    assert.equal(rRedir.ok, false);
    assert.equal(rRedir.status, 302);
    assert.equal(rRedir.code, 'UNEXPECTED_REDIRECT');
    assert.equal(redirectHits, 1);
    assert.equal(sawAuthAtRedirect, true);
    assert.equal(targetHits, 0, '302 Location 目标绝不应收到请求');
  } finally {
    if (redirect) await redirect.close();
    await target.close();
    db.close();
  }
});

test('notifyApproval 正常回环 200（localhost / 尾斜杠）照常发卡成功', async () => {
  const db = makeDb();
  const okSrv = await listenLoopback((req, res) => {
    if (req.url === '/v1/card' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message_id: 'ok-msg-2' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const rOk = await notifyApproval(db, { approvalId: 'ap-loop-1', baseUrl: `http://localhost:${okSrv.port}/` });
    assert.deepEqual(rOk, { ok: true, messageId: 'ok-msg-2' });
  } finally {
    await okSrv.close();
    db.close();
  }
});
