// apps/channel-dsh/test/notify-approval-domain.test.mjs · RP-30 FIX-3（R1-03）离线 notifyApproval 按域取 identity
// 离线沙箱：内存库 + 127.0.0.1 回环 mock 中心，只捕获 Authorization / body，不触真实外网与生产库。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { notifyApproval } from '../src/ledger-bridge.mjs';

process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET || 'local-unit-test-secret-0123456789abcdef';

/** 建最小库：identity 同 org 双域双绑；approval 带 domain_id */
function makeDb({ identities = [], approvals = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE domain (domain_id TEXT PRIMARY KEY);
    CREATE TABLE org_node (org_id TEXT PRIMARY KEY, retired_at TEXT);
    CREATE TABLE identity (im_source TEXT NOT NULL, im_userid TEXT NOT NULL, domain_id TEXT NOT NULL, org_id TEXT NOT NULL, retired_at TEXT, PRIMARY KEY (domain_id, im_source, im_userid));
    CREATE TABLE approval (approval_id TEXT PRIMARY KEY, signer_org_id TEXT NOT NULL, outcome TEXT, domain_id TEXT NOT NULL);
  `);
  const domains = new Set();
  const orgIds = new Set();
  for (const id of identities) {
    domains.add(id.domain_id);
    orgIds.add(id.org_id);
    db.prepare('INSERT INTO identity (im_source, im_userid, domain_id, org_id, retired_at) VALUES (?,?,?,?,NULL)')
      .run('feishu', id.im_userid, id.domain_id, id.org_id);
  }
  for (const org of orgIds) db.prepare('INSERT INTO org_node (org_id, retired_at) VALUES (?, NULL)').run(org);
  for (const d of domains) db.prepare('INSERT INTO domain VALUES (?)').run(d);
  for (const ap of approvals) db.prepare('INSERT INTO approval (approval_id, signer_org_id, outcome, domain_id) VALUES (?,?,NULL,?)').run(ap.approvalId, ap.org_id, ap.domain_id);
  return db;
}

/** 起回环 mock 中心：记录 Authorization 与 body；固定回发卡成功 */
async function listenMock(store) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      store.calls.push({ authorization: req.headers.authorization || '', body: body ? JSON.parse(body) : {} });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message_id: 'om_mock_domain' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

/** 解 t1 票 claims（只验 payload 解析，不重复验签） */
function decodeClaims(token) {
  const [, payload] = token.split('.');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

test('FIX-3: 同 org 双域双绑 identity 时，按 approval.domain_id 选本域行，token claims 带本域', async () => {
  const db = makeDb({
    identities: [
      { im_userid: 'ou_a', domain_id: 'd-a', org_id: 'u1' },
      { im_userid: 'ou_b', domain_id: 'd-b', org_id: 'u1' },
    ],
    approvals: [{ approvalId: 'ap-a', org_id: 'u1', domain_id: 'd-a' }, { approvalId: 'ap-b', org_id: 'u1', domain_id: 'd-b' }],
  });
  const store = { calls: [] };
  const mock = await listenMock(store);
  try {
    const rA = await notifyApproval(db, { approvalId: 'ap-a', baseUrl: mock.base });
    assert.equal(rA.ok, true, JSON.stringify(rA));
    assert.equal(rA.messageId, 'om_mock_domain');
    const claimsA = decodeClaims(store.calls[0].authorization.slice(7));
    assert.equal(claimsA.domain_id, 'd-a');
    assert.equal(claimsA.im_userid, 'ou_a', 'd-a 审批单不得挑到 d-b 的 ou_b');
    assert.equal(store.calls[0].body.approval_id, 'ap-a');

    const rB = await notifyApproval(db, { approvalId: 'ap-b', baseUrl: mock.base });
    assert.equal(rB.ok, true, JSON.stringify(rB));
    const claimsB = decodeClaims(store.calls[1].authorization.slice(7));
    assert.equal(claimsB.domain_id, 'd-b');
    assert.equal(claimsB.im_userid, 'ou_b', 'd-b 审批单不得挑到 d-a 的 ou_a');
    assert.equal(store.calls[1].body.approval_id, 'ap-b');
  } finally {
    await mock.close();
    db.close();
  }
});

test('FIX-3: 本域无 identity → ok:false fail-closed，不挑他域身份，零 HTTP 请求', async () => {
  const db = makeDb({
    identities: [{ im_userid: 'ou_b', domain_id: 'd-b', org_id: 'u1' }],
    approvals: [{ approvalId: 'ap-x', org_id: 'u1', domain_id: 'd-a' }],
  });
  const store = { calls: [] };
  const mock = await listenMock(store);
  try {
    const r = await notifyApproval(db, { approvalId: 'ap-x', baseUrl: mock.base });
    assert.equal(r.ok, false);
    assert.ok(/feishu identity/.test(r.reason), `回执点名本域 feishu identity：${r.reason}`);
    assert.equal(store.calls.length, 0, '本域无 identity 不得发出任何发卡请求');
  } finally {
    await mock.close();
    db.close();
  }
});
