// apps/console/test/context-mcp-v1.test.mjs · /v1/context/push 与 /v1/context/verified 后端集成测试
// 跑法：node --test apps/console/test/context-mcp-v1.test.mjs（或 node 直接执行）
// 覆盖：t3 窄 scope 闸（t1/t2 拒）、真 receiver 落 pending_review 且本地脱敏、批准前 verified 不可见、
// 人审 approveBatches 后可读、幂等与跨人去重隔离、按 token 限流 503、413 上限、坏行与软链干扰容错。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../bridge/src/lib.mjs';
import { loadOntology } from '../../bridge/src/ontology.mjs';
import { issueToken, issueBotToken, issueScopedToken } from '../../bridge/src/identity.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createContextReceiver } from '../../channel-dsh/station/context-collector/receiver.mjs';
import { approveBatches } from '../../channel-dsh/station/context-collector/review.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const SEED = path.join(HERE, 'seed.mjs');

process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
const T0 = '2026-12-30T00:00:00Z';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-mcp-v1-'));
const dbFile = path.join(tmp, 'console.db');
const seedRun = spawnSync(process.execPath, [SEED, '--db', dbFile, '--upto', '2'], {
  cwd: REPO, encoding: 'utf8', env: process.env,
});
assert.equal(seedRun.status, 0, `seed.mjs 失败：${seedRun.stderr}`);
const ontology = loadOntology(path.join(tmp, 'export.json'));
const db = openDb(dbFile);

// 同域另一人 u2：用于跨人同 request_id 隔离与不同 token 限流隔离
db.exec(`
  INSERT INTO org_node VALUES ('u2','d1','user','同域乙','o1','manual','${T0}',NULL);
  INSERT INTO role_grant VALUES ('u2','d1','viewer','${T0}','admin',NULL);
  INSERT INTO identity (im_source, im_userid, domain_id, org_id, created_at, retired_at)
    VALUES ('manual','u2','d1','u2','${T0}',NULL);
`);

const t1Token = issueToken(db, { im_source: 'manual', im_userid: 'u1' }).token;
const t2Token = issueBotToken(db, { bot_id: 'b.triage', domain_id: 'd1' }).token;
const t3WriteA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] });
const t3ReadA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:read'] });
const t3ObjRead = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['object:read'] });
const t3WriteB = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] });
const t3BothB = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:read', 'context:write'] });
assert.ok(t3WriteA.ok && t3ReadA.ok && t3ObjRead.ok && t3WriteB.ok && t3BothB.ok);

const ingestToken = crypto.randomBytes(24).toString('hex');
const inboxDir = path.join(tmp, 'inbox');
const verifiedDir = path.join(inboxDir, 'verified');
const receiver = createContextReceiver({ dataDir: inboxDir, token: ingestToken, port: 0 });
const bound = await receiver.start(0, '127.0.0.1');
const ingestUrl = `http://127.0.0.1:${bound.port}/v1/context/ingest`;

const contextStore = { ingestUrl, ingestToken, verifiedDir, maxPushPerMinute: 30 };
const server = createConsoleServer({ db, ontology, contextStore });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

let rlServer = null;
const extraServers = [];
test.after(async () => {
  for (const s of [server, rlServer, ...extraServers]) {
    if (!s) continue;
    await new Promise((r) => s.close(r));
    s.closeAllConnections?.();
  }
  await receiver.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function startQuotaServer(storeOverrides = {}, { keepStore = false } = {}) {
  const store = keepStore ? storeOverrides : { ...contextStore, ...storeOverrides };
  const srv = createConsoleServer({ db, ontology, contextStore: store });
  extraServers.push(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, store, base };
}

async function pushAt(base, tok, tag, i, textOverride) {
  const res = await fetch(`${base}/v1/context/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'context',
      request_id: `${tag}-${i}-${crypto.randomBytes(3).toString('hex')}`,
      text: textOverride ?? `${tag} 第 ${i} 条推送内容`,
    }),
  });
  const j = await res.json();
  return { status: res.status, body: j };
}

function revocationsCount() {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM token_revocation').get().n);
}

async function api(method, p, { bearer, body } = {}) {
  const h = {};
  if (bearer) h.authorization = `Bearer ${bearer}`;
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(baseUrl + p, { method, headers: h, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function readPendingRows() {
  const out = [];
  for (const name of fs.readdirSync(inboxDir)) {
    if (!/^items-\d{8}\.jsonl$/.test(name)) continue;
    for (const line of fs.readFileSync(path.join(inboxDir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }
  return out;
}

test('鉴权与 scope 矩阵：无 token 401，t1/t2 403，t3 错 scope 403', async () => {
  assert.equal((await api('GET', '/v1/context/verified')).status, 401);
  assert.equal((await api('POST', '/v1/context/push', { body: {} })).status, 401);
  for (const tok of [t1Token, t2Token]) {
    const p = await api('POST', '/v1/context/push', { bearer: tok, body: { kind: 'context', request_id: 'req-auth-1', text: 'x' } });
    assert.equal(p.status, 403);
    assert.equal(p.body.error.code, 'PERMISSION_DENIED');
    const g = await api('GET', '/v1/context/verified', { bearer: tok });
    assert.equal(g.status, 403);
    assert.equal(g.body.error.code, 'PERMISSION_DENIED');
  }
  const cases = [
    [t3ObjRead.token, 'POST', '/v1/context/push'],
    [t3ReadA.token, 'POST', '/v1/context/push'],
    [t3WriteA.token, 'GET', '/v1/context/verified'],
  ];
  for (const [tok, m, p] of cases) {
    const r = await api(m, p, { bearer: tok, body: m === 'POST' ? {} : undefined });
    assert.equal(r.status, 403, `${m} ${p} 实得 ${r.status}`);
    assert.equal(r.body.error.code, 'PERMISSION_DENIED');
  }
});

test('push 参数形态与 256KB 上限：非法 kind/request_id/空 text 400，超 256KB 413', async () => {
  const tok = t3WriteA.token;
  for (const body of [
    { kind: 'note', request_id: 'req-valid-1', text: 'ok' },
    { kind: 'context', request_id: 'short', text: 'ok' },
    { kind: 'context', request_id: 'bad space req', text: 'ok' },
    { kind: 'context', request_id: 'req-valid-1', text: '   ' },
    { kind: 'context', request_id: 'req-valid-1', text: 123 },
    { kind: 'context', request_id: 'req-valid-1', text: 'ok', session_id: 'bad\nctrl' },
  ]) {
    const r = await api('POST', '/v1/context/push', { bearer: tok, body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'INVALID_ARG');
  }
  const big = await api('POST', '/v1/context/push', {
    bearer: tok,
    body: { kind: 'context', request_id: 'req-big-0001', text: '中'.repeat(90000) },
  });
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, 'BODY_TOO_LARGE');
});

const canary1 = 'Ck1SecretTokenValue';
const canary2 = 'Ck2SessionTokenValue';
const markCtx = `MARK_CTX_${crypto.randomBytes(6).toString('hex')}`;
const markMem = `MARK_MEM_${crypto.randomBytes(6).toString('hex')}`;
let batchCtx = '';
let batchMem = '';

test('推送 context 与 memory 落 pending_review 且脱敏、source_kind/source_ref 正确', async () => {
  const r1 = await api('POST', '/v1/context/push', {
    bearer: t3WriteA.token,
    body: {
      kind: 'context', request_id: `ctx-${markCtx}`, session_id: 'sess-ctx-1',
      text: `${markCtx} 背景：password=${canary1} 其余正常`,
    },
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.data.review_status, 'pending_review');
  assert.equal(r1.body.data.source_kind, 'mcp');
  assert.equal(r1.body.data.duplicate, false);
  batchCtx = r1.body.data.batch_hash;

  const r2 = await api('POST', '/v1/context/push', {
    bearer: t3WriteA.token,
    body: {
      kind: 'memory', request_id: `mem-${markMem}`,
      text: `${markMem} 经验：{"token":"${canary2}"} 结论有效`,
    },
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  batchMem = r2.body.data.batch_hash;
  assert.notEqual(batchCtx, batchMem);

  const rows = readPendingRows().filter((x) => x.batch_hash === batchCtx || x.batch_hash === batchMem);
  assert.equal(rows.length, 2);
  const rawAll = fs.readFileSync(path.join(inboxDir, fs.readdirSync(inboxDir).find((n) => /^items-\d{8}\.jsonl$/.test(n))), 'utf8');
  assert.equal(rawAll.split(canary1).length - 1, 0, 'canary1 未脱敏');
  assert.equal(rawAll.split(canary2).length - 1, 0, 'canary2 未脱敏');
  for (const row of rows) {
    assert.equal(row.review_status, 'pending_review');
    assert.equal(row.source_kind, 'mcp');
    assert.ok(String(row.meta?.source_ref).includes('u1'), `source_ref=${row.meta?.source_ref}`);
  }
  // SQLite 索引列 review_state 也为 pending_review
  const idxRows = readIndexRows([batchCtx, batchMem]);
  assert.equal(idxRows.length, 2);
  for (const r of idxRows) assert.equal(r.review_state, 'pending_review');
});

function readIndexRows(hashes) {
  const idb = new DatabaseSync(path.join(inboxDir, 'context-inbox.sqlite'), { readOnly: true });
  try {
    return hashes.map((h) => idb.prepare('SELECT review_state FROM context_inbox_index WHERE batch_hash = ?').get(h)).filter(Boolean);
  } finally {
    idb.close();
  }
}

test('批准前 context_read 看不到待审内容；非 verified-items 文件名与软链干扰不被读取', async () => {
  fs.mkdirSync(verifiedDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // 干扰 1：旧命名 items-*.jsonl（即使放在 verified/ 目录里也不该读）
  fs.writeFileSync(path.join(verifiedDir, `items-${today}.jsonl`), JSON.stringify({ text: `${markCtx} 干扰条目` }) + '\n');
  // 干扰 2：匹配日期但不合正则文件名的文件
  fs.writeFileSync(path.join(verifiedDir, 'verified-items-latest.jsonl'), JSON.stringify({ text: `${markCtx} 干扰条目2` }) + '\n');
  // 干扰 3：名字匹配正则的软链接（lstat 软链必须跳过）
  const outside = path.join(tmp, 'fake-verified-source.jsonl');
  fs.writeFileSync(outside, JSON.stringify({ text: `${markMem} 软链外泄条目` }) + '\n');
  fs.symlinkSync(outside, path.join(verifiedDir, 'verified-items-20990101.jsonl'));

  const r = await api('GET', '/v1/context/verified', { bearer: t3ReadA.token });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.scope, 'verified_only');
  assert.equal(r.body.data.items.length, 0, `批准前不应看到任何条目：${JSON.stringify(r.body.data.items)}`);

  for (const p of [
    '/v1/context/verified?limit=0', '/v1/context/verified?limit=101', '/v1/context/verified?limit=1.5',
    '/v1/context/verified?cursor=100000', '/v1/context/verified?cursor=abc', '/v1/context/verified?limit=1&limit=2',
    `/v1/context/verified?q=${'a'.repeat(201)}`,
  ]) {
    const bad = await api('GET', p, { bearer: t3ReadA.token });
    assert.equal(bad.status, 400, `${p} 实得 ${bad.status}`);
    assert.equal(bad.body.error.code, 'INVALID_ARG');
  }
});

test('同 request_id 同文幂等去重；不同 im_userid 同 request_id 各自入库不串批', async () => {
  const sameReq = `idem-${crypto.randomBytes(4).toString('hex')}`;
  const body = { kind: 'context', request_id: sameReq, text: '幂等性测试固定文本内容' };
  const beforeCount = countIndexBatches();
  const p1 = await api('POST', '/v1/context/push', { bearer: t3WriteA.token, body });
  const p2 = await api('POST', '/v1/context/push', { bearer: t3WriteA.token, body });
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.equal(p1.body.data.batch_hash, p2.body.data.batch_hash);
  assert.equal(p2.body.data.duplicate, true);
  assert.equal(countIndexBatches(), beforeCount + 1, '同 request_id 同文重推只能落一批');

  const other = await api('POST', '/v1/context/push', { bearer: t3WriteB.token, body });
  assert.equal(other.status, 200);
  assert.equal(other.body.data.duplicate, false);
  assert.notEqual(other.body.data.batch_hash, p1.body.data.batch_hash);
  assert.equal(countIndexBatches(), beforeCount + 2);

  const rows = readPendingRows().filter((x) => x.meta?.fingerprint && x.text === '幂等性测试固定文本内容');
  const refs = new Set(rows.filter((x) => x.batch_hash === p1.body.data.batch_hash || x.batch_hash === other.body.data.batch_hash).map((x) => x.meta.source_ref));
  assert.deepEqual([...refs].sort(), ['mcp:u1', 'mcp:u2']);
});

function countIndexBatches() {
  const idb = new DatabaseSync(path.join(inboxDir, 'context-inbox.sqlite'), { readOnly: true });
  try {
    return Number(idb.prepare('SELECT COUNT(*) AS n FROM context_inbox_index').get().n);
  } finally {
    idb.close();
  }
}

test('真实 review.approveBatches 人审后 context_read 可读 verified、q 过滤与游标分页不重不漏', async () => {
  const ap = await approveBatches({ dataDir: inboxDir, batches: [batchCtx, batchMem], reviewer: 'test-admin' });
  assert.ok(ap.results.every((r) => r.ok), JSON.stringify(ap));

  const all = await api('GET', '/v1/context/verified', { bearer: t3ReadA.token });
  assert.equal(all.status, 200);
  assert.equal(all.body.data.scope, 'verified_only');
  assert.equal(all.body.data.items.length, 2);
  const texts = all.body.data.items.map((x) => x.text).join('\n');
  assert.ok(texts.includes(markCtx) && texts.includes(markMem));
  assert.ok(!texts.includes(canary1) && !texts.includes(canary2), '读回不得含未脱敏秘密');
  for (const it of all.body.data.items) {
    assert.deepEqual(Object.keys(it).sort(), ['batch_hash', 'data_type', 'session_id', 'source_kind', 'text', 'verified_at'].sort());
    assert.ok(typeof it.verified_at === 'string' && it.verified_at.length > 0);
  }

  const filtered = await api('GET', `/v1/context/verified?q=${markCtx}`, { bearer: t3ReadA.token });
  assert.equal(filtered.body.data.items.length, 1);
  assert.ok(filtered.body.data.items[0].text.includes(markCtx));
  const caseMiss = await api('GET', `/v1/context/verified?q=${markCtx.toLowerCase()}`, { bearer: t3ReadA.token });
  assert.equal(caseMiss.body.data.items.length, 0, 'q 应为大小写敏感字面子串');

  const page1 = await api('GET', '/v1/context/verified?limit=1', { bearer: t3BothB.token });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.data.items.length, 1);
  assert.equal(page1.body.data.has_more, true);
  assert.equal(page1.body.data.next_cursor, '1');
  const page2 = await api('GET', `/v1/context/verified?limit=1&cursor=${page1.body.data.next_cursor}`, { bearer: t3BothB.token });
  assert.equal(page2.status, 200);
  assert.equal(page2.body.data.items.length, 1);
  assert.equal(page2.body.data.has_more, false);
  assert.equal(page2.body.data.next_cursor, null);
  const pagesHashes = [page1.body.data.items[0].batch_hash, page2.body.data.items[0].batch_hash].sort();
  assert.deepEqual(pagesHashes, [batchCtx, batchMem].sort(), '两页合起来须恰好等于两条已审批次，不重不漏');
});

test('verified 文件含坏 JSON 行与撕裂残尾时正常跳过不崩，且能读到前文', async () => {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const vfile = path.join(verifiedDir, `verified-items-${today}.jsonl`);
  fs.appendFileSync(vfile, '\n{"broken_json": \n{"text":"没有闭合的残尾"');
  const r = await api('GET', '/v1/context/verified', { bearer: t3ReadA.token });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.items.length, 2);
  assert.equal(r.body.data.truncated_scan, false);
});

test('按 token 限流：maxPushPerMinute=2 时第 3 次同 token 503 retryable:true，另一 token 不受影响', async () => {
  rlServer = createConsoleServer({ db, ontology, contextStore: { ...contextStore, maxPushPerMinute: 2 } });
  await new Promise((r) => rlServer.listen(0, '127.0.0.1', r));
  const rlBase = `http://127.0.0.1:${rlServer.address().port}`;
  const cTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'], ttlSeconds: 3600 }).token;
  const dTok = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] }).token;

  const call = (tok, i) => fetch(`${rlBase}/v1/context/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'context', request_id: `rl-${crypto.randomBytes(5).toString('hex')}`, text: `限流测试 ${i}` }),
  });
  assert.equal((await call(cTok, 1)).status, 200);
  assert.equal((await call(cTok, 2)).status, 200);
  const third = await call(cTok, 3);
  assert.equal(third.status, 503);
  const thirdJson = await third.json();
  assert.equal(thirdJson.error.code, 'GATE_UNAVAILABLE');
  assert.equal(thirdJson.error.retryable, true);
  assert.equal((await call(dTok, 4)).status, 200, '另一 token 的配额桶不受影响');
});

test('ingest 地址非回环/路径不符或凭据缺失时 fail-closed 503 不发出请求', async () => {
  for (const badStore of [
    { ...contextStore, ingestUrl: 'http://192.0.2.10/v1/context/ingest' },
    { ...contextStore, ingestUrl: 'http://127.0.0.1:9999/other-path' },
    { ...contextStore, ingestToken: '' },
  ]) {
    const srv = createConsoleServer({ db, ontology, contextStore: badStore });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const r = await fetch(`http://127.0.0.1:${port}/v1/context/push`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t3WriteA.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'context', request_id: `fc-${crypto.randomBytes(5).toString('hex')}`, text: 'fail closed 检查' }),
      });
      assert.equal(r.status, 503);
      const j = await r.json();
      assert.equal(j.error.code, 'GATE_UNAVAILABLE');
    } finally {
      await new Promise((r) => srv.close(r));
      srv.closeAllConnections?.();
    }
  }
});

test('F-1① 按稳定身份限流：maxPushPerMinute=5 时 refresh 换新 jti 仍 503，另一 im_userid 不受影响', async () => {
  const { base } = await startQuotaServer({ maxPushPerMinute: 5 });
  let tokA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] }).token;
  const oldJti = JSON.parse(Buffer.from(tokA.split('.')[1], 'base64url').toString('utf8')).jti;
  for (let i = 1; i <= 5; i++) {
    const r = await pushAt(base, tokA, 'fjti', i);
    assert.equal(r.status, 200, `第 ${i} 次应成功：${JSON.stringify(r.body)}`);
  }
  const sixth = await pushAt(base, tokA, 'fjti', 6);
  assert.equal(sixth.status, 503);
  assert.equal(sixth.body.error.code, 'GATE_UNAVAILABLE');

  const refRes = await fetch(`${base}/v1/token/refresh`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
    body: '{}',
  });
  const ref = { status: refRes.status, body: await refRes.json() };
  assert.equal(ref.status, 200, JSON.stringify(ref.body));
  const rotated = ref.body.token;
  const newJti = JSON.parse(Buffer.from(rotated.split('.')[1], 'base64url').toString('utf8')).jti;
  assert.notEqual(newJti, oldJti, 'refresh 必须换发新 jti');
  tokA = rotated;
  const afterRefresh = await pushAt(base, tokA, 'fjti', 7);
  assert.equal(afterRefresh.status, 503, '换 jti 后限流配额不得重置');
  assert.equal(afterRefresh.body.error.code, 'GATE_UNAVAILABLE');

  const otherId = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] }).token;
  assert.equal((await pushAt(base, otherId, 'fjti-other', 1)).status, 200, '不同 im_userid 配额独立');
});

test('F-1② 每日字节配额：maxDailyPushBytes=2048 下 500B×4 后第 5 次 503 且 receiver 不增收', async () => {
  const { base } = await startQuotaServer({ maxDailyPushBytes: 2048, maxPushPerMinute: 100 });
  const tokA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] }).token;
  const payload500 = 'a'.repeat(500);
  const before = countIndexBatches();
  for (let i = 1; i <= 4; i++) {
    const r = await pushAt(base, tokA, 'fbytes', i, payload500);
    assert.equal(r.status, 200, `第 ${i} 次 500B 推送应成功：${JSON.stringify(r.body)}`);
  }
  assert.equal(countIndexBatches(), before + 4);
  const fifth = await pushAt(base, tokA, 'fbytes', 5, payload500);
  assert.equal(fifth.status, 503);
  assert.equal(fifth.body.error.code, 'GATE_UNAVAILABLE');
  assert.equal(fifth.body.error.retryable, true);
  assert.equal(countIndexBatches(), before + 4, '超字节配额被拒的请求不得到达 receiver');

  const otherId = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] }).token;
  assert.equal((await pushAt(base, otherId, 'fbytes-other', 1, payload500)).status, 200);
});

test('F-1③ 并发零超卖与失败回退：25 并发恰好 10 过；上游不可达失败不耗配额，恢复后 10 连发全成', async () => {
  const { base } = await startQuotaServer({ maxPushPerMinute: 10 });
  const tokC = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] }).token;
  const before = countIndexBatches();
  const results = await Promise.all(
    Array.from({ length: 25 }, (_, i) => pushAt(base, tokC, 'fconc', i + 1, `并发内容 ${i + 1} ${'z'.repeat(64)}`)),
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const limitedCount = results.filter((r) => r.status === 503).length;
  assert.equal(okCount, 10, `并发应恰好 10 个成功，实得 ${okCount}`);
  assert.equal(limitedCount, 15, `其余 15 个应 503，实得 ${limitedCount}`);
  assert.equal(countIndexBatches(), before + 10, 'receiver 落盘批次数必须精确只多 10');

  // 上游不可达回退测试：可变 contextStore 对象原地切 ingestUrl，不碰模块常量
  const storeObj = { ...contextStore, maxPushPerMinute: 10 };
  const { base: base2 } = await startQuotaServer(storeObj, { keepStore: true });
  const deadPort = await new Promise((resolve, reject) => {
    const tmpSrv = net.createServer();
    tmpSrv.once('error', reject);
    tmpSrv.listen(0, '127.0.0.1', () => {
      const p = tmpSrv.address().port;
      tmpSrv.close(() => resolve(p));
    });
  });
  storeObj.ingestUrl = `http://127.0.0.1:${deadPort}/v1/context/ingest`;
  const tokD = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] }).token;
  for (let i = 1; i <= 10; i++) {
    const r = await pushAt(base2, tokD, 'ffail', i, '上游不可达失败回退测试文本');
    assert.equal(r.status, 503, `不可达时第 ${i} 次应为 503`);
    assert.equal(r.body.error.code, 'GATE_UNAVAILABLE');
  }
  storeObj.ingestUrl = ingestUrl;
  const recoverResults = await Promise.all(
    Array.from({ length: 10 }, (_, i) => pushAt(base2, tokD, 'frecover', i + 1, '恢复后配额未被失败消耗验证')),
  );
  assert.ok(
    recoverResults.every((r) => r.status === 200),
    `恢复上游后 10 个请求应全部成功（证明失败已回退预扣配额）：${JSON.stringify(recoverResults.map((r) => r.status))}`,
  );
});

test('F-1④ /v1/token/refresh 防刷：maxRefreshPerMinute=3 下第 4 次 503 retryable，撤销表只增成功数', async () => {
  const { base } = await startQuotaServer({ maxRefreshPerMinute: 3 });
  let tokA = issueScopedToken(db, { im_source: 'manual', im_userid: 'u2', scope: ['context:write'] }).token;
  const tokOther = issueScopedToken(db, { im_source: 'manual', im_userid: 'u1', scope: ['context:write'] }).token;
  const beforeRev = revocationsCount();
  const refreshAtBase = async (tok) => {
    const res = await fetch(`${base}/v1/token/refresh`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: '{}',
    });
    return { status: res.status, body: await res.json() };
  };
  for (let i = 1; i <= 3; i++) {
    const r = await refreshAtBase(tokA);
    assert.equal(r.status, 200, `第 ${i} 次 refresh 应成功：${JSON.stringify(r.body)}`);
    tokA = r.body.token;
  }
  const fourth = await fetch(`${base}/v1/token/refresh`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(fourth.status, 503);
  const fourthBody = await fourth.json();
  assert.equal(fourthBody.error.code, 'GATE_UNAVAILABLE');
  assert.equal(fourthBody.error.retryable, true);
  assert.equal(revocationsCount() - beforeRev, 3, 'token_revocation 增量必须恰好等于允许成功的续期次数');

  const otherRef = await refreshAtBase(tokOther);
  assert.equal(otherRef.status, 200, '另一身份 refresh 配额互不影响');
});
