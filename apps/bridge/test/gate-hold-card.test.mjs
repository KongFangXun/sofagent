// apps/bridge/test/gate-hold-card.test.mjs · K-11：抽离后的挂起卡发送器 / 人审重放闭包单测
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildCard, toFeishuCard } from '../../channel-feishu/src/card.mjs';
import { createHoldCardSender, createReplayHandoff } from '../src/gate-hold-card.mjs';

function newIdentityDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE identity (im_source TEXT, im_userid TEXT, org_id TEXT, retired_at TEXT, created_at TEXT)`);
  db.prepare("INSERT INTO identity VALUES ('feishu', 'ou_u1', 'u1', NULL, '2026-12-31T00:00:00Z')").run();
  return db;
}

const HOLD = {
  hold_id: 'hold_1', object_ref: 'ticket#h1', expected_version: 0,
  summary: '测试通过 commit abc', reason_code: null, requester_org_id: 'u1', consume_token: 'ct_1',
};

function holdSeed(over = {}) { return { ...HOLD, ...over }; }

test('① 缺 FEISHU_APP_ID/SECRET → FEISHU_NOT_CONFIGURED 早退', async () => {
  const db = newIdentityDb();
  const saved = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET };
  delete process.env.FEISHU_APP_ID; delete process.env.FEISHU_APP_SECRET;
  try {
    const send = createHoldCardSender(db);
    const r = await send({ hold: holdSeed(), card: null });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'FEISHU_NOT_CONFIGURED');
  } finally {
    process.env.FEISHU_APP_ID = saved.appId; process.env.FEISHU_APP_SECRET = saved.appSecret;
    db.close();
  }
});

test('② requester_org_id 无飞书映射 → ANCHOR_NOT_FOUND', async () => {
  const db = newIdentityDb();
  const saved = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET };
  process.env.FEISHU_APP_ID = 'app_x'; process.env.FEISHU_APP_SECRET = 'secret_x';
  try {
    const send = createHoldCardSender(db);
    const r = await send({ hold: holdSeed({ requester_org_id: 'u2' }), card: null });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ANCHOR_NOT_FOUND');
  } finally {
    process.env.FEISHU_APP_ID = saved.appId; process.env.FEISHU_APP_SECRET = saved.appSecret;
    db.close();
  }
});

function stubFetch(handlers) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return handlers(String(url), opts);
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

function jsonOk(body) { return { ok: true, status: 200, json: async () => body }; }

test('③ 真实发送路径放行 → {ok:true, message_id}；请求体含 gate_pass/gate_deny 与 hold_id/consume_token', async () => {
  const db = newIdentityDb();
  const saved = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET, base: process.env.FEISHU_BASE, allow: process.env.FEISHU_ALLOW_HTTP, egress: process.env.SOFAGENT_EGRESS_GATE_URL };
  process.env.FEISHU_APP_ID = 'app_x'; process.env.FEISHU_APP_SECRET = 'secret_x';
  process.env.FEISHU_BASE = 'http://127.0.0.1'; process.env.FEISHU_ALLOW_HTTP = '1';
  process.env.SOFAGENT_EGRESS_GATE_URL = 'http://127.0.0.1:9999';
  const { calls, restore } = stubFetch((url) => {
    if (url.includes('/egress')) return jsonOk({ ok: true, band: 'local', text: 'x' });
    if (url.includes('tenant_access_token')) return jsonOk({ code: 0, tenant_access_token: 'tok-1' });
    if (url.includes('/im/v1/messages')) return jsonOk({ code: 0, data: { message_id: 'om_123' } });
    return jsonOk({});
  });
  try {
    const send = createHoldCardSender(db);
    const r = await send({ hold: holdSeed(), card: null });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.message_id, 'om_123');
    const msg = calls.find((c) => c.url.includes('/im/v1/messages'));
    assert.ok(msg, '应有一次 im 发送');
    const body = JSON.parse(msg.opts.body);
    const content = JSON.parse(body.content);
    assert.match(JSON.stringify(content), /gate_pass/);
    assert.match(JSON.stringify(content), /gate_deny/);
    assert.match(JSON.stringify(content), /hold_1/);
    assert.match(JSON.stringify(content), /ct_1/);
  } finally {
    restore(); db.close();
    process.env.FEISHU_APP_ID = saved.appId; process.env.FEISHU_APP_SECRET = saved.appSecret;
    process.env.FEISHU_BASE = saved.base; process.env.FEISHU_ALLOW_HTTP = saved.allow;
    process.env.SOFAGENT_EGRESS_GATE_URL = saved.egress;
  }
});

test('④ 发送失败 → sent.code 原样透传', async () => {
  const db = newIdentityDb();
  const saved = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET, base: process.env.FEISHU_BASE, allow: process.env.FEISHU_ALLOW_HTTP, egress: process.env.SOFAGENT_EGRESS_GATE_URL };
  process.env.FEISHU_APP_ID = 'app_x'; process.env.FEISHU_APP_SECRET = 'secret_x';
  process.env.FEISHU_BASE = 'http://127.0.0.1'; process.env.FEISHU_ALLOW_HTTP = '1';
  process.env.SOFAGENT_EGRESS_GATE_URL = 'http://127.0.0.1:9999';
  const { restore } = stubFetch((url) => {
    if (url.includes('/egress')) return jsonOk({ ok: false, band: 'block', code: 'EGRESS_BLOCKED', text: '' });
    return jsonOk({});
  });
  try {
    const send = createHoldCardSender(db);
    const r = await send({ hold: holdSeed(), card: null });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'EGRESS_BLOCKED');
  } finally {
    restore(); db.close();
    process.env.FEISHU_APP_ID = saved.appId; process.env.FEISHU_APP_SECRET = saved.appSecret;
    process.env.FEISHU_BASE = saved.base; process.env.FEISHU_ALLOW_HTTP = saved.allow;
    process.env.SOFAGENT_EGRESS_GATE_URL = saved.egress;
  }
});

test('⑤ 冻结样本：发出卡片信封与参考 buildCard 入参逐字相等（剥离 nonce 后）', async () => {
  const db = newIdentityDb();
  const saved = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET, base: process.env.FEISHU_BASE, allow: process.env.FEISHU_ALLOW_HTTP, egress: process.env.SOFAGENT_EGRESS_GATE_URL };
  process.env.FEISHU_APP_ID = 'app_x'; process.env.FEISHU_APP_SECRET = 'secret_x';
  process.env.FEISHU_BASE = 'http://127.0.0.1'; process.env.FEISHU_ALLOW_HTTP = '1';
  process.env.SOFAGENT_EGRESS_GATE_URL = 'http://127.0.0.1:9999';
  const { calls, restore } = stubFetch((url) => {
    if (url.includes('/egress')) return jsonOk({ ok: true, band: 'local', text: 'x' });
    if (url.includes('tenant_access_token')) return jsonOk({ code: 0, tenant_access_token: 'tok-1' });
    if (url.includes('/im/v1/messages')) return jsonOk({ code: 0, data: { message_id: 'om_9' } });
    return jsonOk({});
  });
  try {
    const hold = holdSeed();
    const send = createHoldCardSender(db);
    await send({ hold, card: null });
    const msg = calls.find((c) => c.url.includes('/im/v1/messages'));
    const sentCard = JSON.parse(JSON.parse(msg.opts.body).content);
    const reference = toFeishuCard(buildCard({
      object_ref: hold.object_ref, version: hold.expected_version,
      actions: [{ action: 'gate_pass', label: '同意放行' }, { action: 'gate_deny', label: '拒绝退回' }],
      nonce: 'nc_placeholder', title: hold.summary, note: hold.reason_code ?? null,
      gate: { hold_id: hold.hold_id, consume_token: hold.consume_token },
    }));
    delete sentCard.nonce; delete reference.nonce;
    const stripNonce = (v) => {
      if (Array.isArray(v)) return v.map(stripNonce);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) if (k !== 'nonce') out[k] = stripNonce(val);
        return out;
      }
      return v;
    };
    assert.deepEqual(stripNonce(sentCard), stripNonce(reference));
  } finally {
    restore(); db.close();
    process.env.FEISHU_APP_ID = saved.appId; process.env.FEISHU_APP_SECRET = saved.appSecret;
    process.env.FEISHU_BASE = saved.base; process.env.FEISHU_ALLOW_HTTP = saved.allow;
    process.env.SOFAGENT_EGRESS_GATE_URL = saved.egress;
  }
});

test('⑥ replayHandoff bot 形：ctx 键集恰 [bot_id, domain_id, task_id, approvedHoldId]，无 org_id', async () => {
  const captured = {};
  const handoffImpl = async (db, ontology, ctx, args) => { Object.assign(captured, { db, ontology, ctx, args }); return { ok: true }; };
  const replay = createReplayHandoff('DB', 'ONTO', handoffImpl);
  const snap = { bot_id: 'b.test', domain_id: 'd1', task_id: 'T1', object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass', summary: 's', reason_code: null, expected_version: 0 };
  const r = await replay(snap, { approvedHoldId: 'hold_1' });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(captured.ctx), ['bot_id', 'domain_id', 'task_id', 'approvedHoldId']);
  assert.equal(captured.ctx.bot_id, 'b.test');
  assert.equal(Object.hasOwn(captured.ctx, 'org_id'), false);
  assert.equal(captured.db, 'DB'); assert.equal(captured.ontology, 'ONTO');
});

test('⑦ replayHandoff org 形（bot_id null/空串/undefined 三例）：键集恰 [org_id, domain_id, task_id, approvedHoldId]，无 bot_id', async () => {
  for (const botId of [null, '', undefined]) {
    const captured = {};
    const handoffImpl = async (db, ontology, ctx) => { Object.assign(captured, { ctx }); return { ok: true }; };
    const replay = createReplayHandoff('DB', 'ONTO', handoffImpl);
    const snap = { bot_id: botId, requester_org_id: 'u1', domain_id: 'd1', task_id: 'T1' };
    await replay(snap, { approvedHoldId: 'hold_1' });
    assert.deepEqual(Object.keys(captured.ctx), ['org_id', 'domain_id', 'task_id', 'approvedHoldId']);
    assert.equal(captured.ctx.org_id, 'u1');
    assert.equal(Object.hasOwn(captured.ctx, 'bot_id'), false, `bot_id=${String(botId)} 不得落 ctx`);
  }
});

test('⑧ replayArgs 八键逐字键序；reason_code=null → undefined', async () => {
  const captured = {};
  const handoffImpl = async (db, ontology, ctx, args) => { Object.assign(captured, { args }); return { ok: true }; };
  const replay = createReplayHandoff('DB', 'ONTO', handoffImpl);
  const snap = {
    bot_id: null, requester_org_id: 'u1', domain_id: 'd1', task_id: 'T1',
    object_ref: 'ticket#h1', action_id: 'submit', to: 'u1', verdict: 'pass',
    summary: '摘要', reason_code: null, expected_version: 0,
  };
  await replay(snap, { approvedHoldId: 'hold_1' });
  assert.deepEqual(Object.keys(captured.args), ['object_ref', 'action_id', 'to', 'verdict', 'summary', 'reason_code', 'expected_version', 'task_id']);
  assert.equal(captured.args.reason_code, undefined);
  assert.equal(captured.args.object_ref, 'ticket#h1');
  assert.equal(captured.args.expected_version, 0);
});

test('⑨ 默认 handoffImpl 绑定 lib.handoff（未注入时可调用形）', () => {
  const replay = createReplayHandoff(null, null);
  assert.equal(typeof replay, 'function');
  const src = createReplayHandoff.toString();
  assert.match(src, /handoffImpl/);
});
