// apps/channel-feishu/test/gate-hold-callback.test.mjs · W-GATE 回调链路：gate_pass/gate_deny 独立派发 · 透传 · 未装配 503 · 卡信封 gate 键
// 覆盖（C2-B3 判据）：
//   1. gate_pass 200：handler 收到 {db, ontology, org_id, myDomains, value, now, message_id}，回执透传 extra
//   2. gate_deny 409：失败回执按 code/message/extra 包装
//   3. 未装配 onGateHoldDecision → 503 GATE_UNAVAILABLE（不吞成 sign）
//   4. 路由装配：createFeishuRouter 把 onGateHoldDecision 带到 handleHostEvent/handleEvent
//   5. 身份未映射仍 401（既有回归）；非 gate 动作仍走原 nonce 闸（既有回归）
//   6. card.mjs gate 信封：按钮 value 带 hold_id / consume_token；reject 信封不变
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.SOFAGENT_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
const HOST_TOKEN = 'host-secret-rp25';
process.env.SOFAGENT_HOST_TOKEN = HOST_TOKEN;

const { openDb } = await import('../../bridge/src/lib.mjs');
const { ensureCollabSchema } = await import('../../bridge/src/collab-schema.mjs');
const { loadOntology } = await import('../../bridge/src/ontology.mjs');
const { handleHostEvent, createFeishuRouter } = await import('../src/callback.mjs');
const { buildCard, toFeishuCard } = await import('../src/card.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const ONTOLOGY = path.join(REPO, 'ontology', 'export.json');
const T0 = '2026-12-31T00:00:00Z';
const FU = 'fu-gate-1';

function seedDb(db) {
  db.exec(`
    INSERT INTO domain VALUES ('d1','售后','o1','${T0}');
    INSERT INTO org_node VALUES ('o1','d1','dept','售后部',NULL,'manual','${T0}',NULL);
    INSERT INTO org_node VALUES ('u1','d1','user','甲','o1','manual','${T0}',NULL);
    INSERT INTO role_grant VALUES ('u1','d1','signer','${T0}','admin',NULL);
    INSERT INTO identity VALUES ('feishu','${FU}','d1','u1','${T0}',NULL);
  `);
}

function newDb() {
  const db = openDb(':memory:');
  ensureCollabSchema(db);
  seedDb(db);
  return db;
}

function gateEvent(action, holdId, token) {
  return {
    schema: '2.0',
    header: { event_type: 'card.action.trigger' },
    event: {
      operator: { user_id: FU },
      context: { open_message_id: 'om-g1' },
      action: { value: { action, hold_id: holdId, consume_token: token } },
    },
  };
}

function hostReq(body) {
  const chunk = Buffer.from(JSON.stringify(body));
  return {
    method: 'POST',
    url: '/feishu/host-event',
    headers: { 'x-host-token': HOST_TOKEN },
    on(ev, cb) {
      if (ev === 'data') cb(chunk);
      if (ev === 'end') cb();
    },
  };
}

function fakeRes() {
  return {
    status: 0, payload: null,
    writeHead(code) { this.status = code; },
    end(text) { this.payload = JSON.parse(text); },
  };
}

test('1. gate_pass 200：handler 收齐 ev 七字段，回执 extra 透传', async () => {
  const db = newDb();
  const ontology = loadOntology(ONTOLOGY);
  const captured = [];
  const handler = async (ev) => {
    captured.push(ev);
    return { status: 200, ok: true, code: 'GATE_DECISION_OK', message: '人审决定已受理', extra: { hold_id: 'h1', state: 'approved' } };
  };
  const out = await handleHostEvent(db, ontology, JSON.stringify(gateEvent('gate_pass', 'h1', 'ct1')), { 'x-host-token': HOST_TOKEN }, Date.now(), { onGateHoldDecision: handler });
  assert.equal(out.status, 200);
  assert.equal(out.payload.ok, true);
  assert.equal(out.payload.hold_id, 'h1');
  assert.equal(out.payload.state, 'approved');
  assert.equal(captured.length, 1);
  const ev = captured[0];
  assert.equal(ev.org_id, 'u1');
  assert.ok(ev.myDomains.has('d1'));
  assert.equal(ev.value.hold_id, 'h1');
  assert.equal(ev.value.consume_token, 'ct1');
  assert.equal(ev.message_id, 'om-g1');
  assert.equal(ev.ontology, ontology);
  assert.equal(ev.db, db);
});

test('2. gate_deny 409：失败回执按 code/message/extra 包装，状态码 409', async () => {
  const db = newDb();
  const ontology = loadOntology(ONTOLOGY);
  const handler = async () => ({
    status: 409, ok: false, code: 'STATE_CONFLICT', message: '该挂起单已用过', extra: { hold_id: 'h2', state: 'consumed' },
  });
  const out = await handleHostEvent(db, ontology, JSON.stringify(gateEvent('gate_deny', 'h2', 'ct2')), { 'x-host-token': HOST_TOKEN }, Date.now(), { onGateHoldDecision: handler });
  assert.equal(out.status, 409);
  assert.equal(out.payload.ok, false);
  assert.equal(out.payload.code, 'STATE_CONFLICT');
  assert.equal(out.payload.message, '该挂起单已用过');
  assert.equal(out.payload.hold_id, 'h2');
  assert.equal(out.payload.state, 'consumed');
});

test('3. 未装配 onGateHoldDecision → 503 GATE_UNAVAILABLE，不吞成 sign', async () => {
  const db = newDb();
  const ontology = loadOntology(ONTOLOGY);
  const out = await handleHostEvent(db, ontology, JSON.stringify(gateEvent('gate_pass', 'h1', 'ct1')), { 'x-host-token': HOST_TOKEN }, Date.now(), {});
  assert.equal(out.status, 503);
  assert.equal(out.payload.code, 'GATE_UNAVAILABLE');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nonce').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM approval').get().n, 0);
});

test('4. 路由装配：createFeishuRouter 把 onGateHoldDecision 带到 handleEvent', async () => {
  const db = newDb();
  const ontology = loadOntology(ONTOLOGY);
  const captured = [];
  const router = createFeishuRouter({ db, ontology, onGateHoldDecision: async (ev) => { captured.push(ev); return { status: 200, ok: true, extra: { hold_id: 'h3', state: 'approved' } }; } });
  const req = hostReq(gateEvent('gate_pass', 'h3', 'ct3'));
  const res = fakeRes();
  const handled = await router(req, res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].value.hold_id, 'h3');
});

test('5. 回归：身份未映射仍 401；非 gate 动作仍走原 nonce 闸（400 INVALID_ARG）', async () => {
  const db = newDb();
  const ontology = loadOntology(ONTOLOGY);
  const handler = async () => ({ status: 200, ok: true });
  const opts = { onGateHoldDecision: handler };

  const anon = await handleHostEvent(db, ontology, JSON.stringify({
    schema: '2.0', event: { operator: { user_id: 'fu-unknown' }, action: { value: { action: 'gate_pass', hold_id: 'h1', consume_token: 'ct1' } } },
  }), { 'x-host-token': HOST_TOKEN }, Date.now(), opts);
  assert.equal(anon.status, 401);

  const plainSign = await handleHostEvent(db, ontology, JSON.stringify({
    schema: '2.0', event: { operator: { user_id: FU }, context: { open_message_id: 'om-x' }, action: { value: { action: 'sign', nonce: 'nc_x' } } },
  }), { 'x-host-token': HOST_TOKEN }, Date.now(), opts);
  assert.equal(plainSign.status, 404);
  assert.equal(plainSign.payload.code, 'ANCHOR_NOT_FOUND');
});

test('6. card.mjs gate 信封：按钮 value 带 hold_id/consume_token；reject 信封原样不变', () => {
  const card = buildCard({
    object_ref: 'ticket#g1', version: 1, nonce: 'nc_g1',
    actions: [{ action: 'gate_pass', label: '同意放行' }, { action: 'gate_deny', label: '拒绝退回' }],
    gate: { hold_id: 'h9', consume_token: 'ct9' },
  });
  assert.equal(card.hold_id, 'h9');
  assert.equal(card.consume_token, 'ct9');
  const shell = toFeishuCard(card);
  const btns = shell.elements[1].actions;
  const passBtn = btns.find((b) => b.value.action === 'gate_pass');
  const denyBtn = btns.find((b) => b.value.action === 'gate_deny');
  assert.equal(passBtn.value.hold_id, 'h9');
  assert.equal(passBtn.value.consume_token, 'ct9');
  assert.equal(denyBtn.value.hold_id, 'h9');
  assert.equal(denyBtn.value.consume_token, 'ct9');

  // reject 信封不被 gate 键污染
  const card2 = buildCard({
    object_ref: 'ticket#g1', version: 1, nonce: 'nc_g1',
    actions: [{ action: 'sign', label: '同意' }, { action: 'reject', label: '拒绝' }],
    gate: { hold_id: 'h9', consume_token: 'ct9' },
  });
  const rejectCard = buildCard({ object_ref: 'ticket#g1', version: 1, action: 'reject', nonce: 'nc_r1' });
  const shell2 = toFeishuCard(card2, { rejectCard });
  const rejectBtn = shell2.elements[1].actions.find((b) => b.value.action === 'reject');
  assert.equal(rejectBtn.value.nonce, 'nc_r1');
  assert.equal('hold_id' in rejectBtn.value, false);
  assert.equal('consume_token' in rejectBtn.value, false);
});
