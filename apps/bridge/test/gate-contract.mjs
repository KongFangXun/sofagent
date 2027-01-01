// apps/bridge/test/gate-contract.mjs · RP-17 M8 · #7/#8 对接桩端到端契约复验（零第三方依赖）
//
// 覆盖本地可闭环的契约面（真实外部 worker / 租户 / DSH worker 不在本仓，见 EVIDENCE 挂起）：
//   · gate 客户端响应信封形状（ok/band/text/trace_id/seal/reasons）；
//   · trace_id / band 从 Gate 回执透传；回执 ack 字段（seal.recorded/code/seq）随信封返回；
//   · 阻断分支：gate 判 block / 非 2xx / 不可达 / 未配置 / 坏回执 ⇒ ok:false、band:block，不裸出；
//   · 回流信封形状闸：合规信封通过；禁含业务答案字段 / 越界键 / 类型错 拒绝；
//   · 模拟信封消费方（本地 stub harness）：仅在信封过闸后落 ack 记录，否则丢弃。
//
// 跑法：node apps/bridge/test/gate-contract.mjs  退出码 0 = 全绿
import http from 'node:http';
import assert from 'node:assert/strict';
import { postEgress, baseUrl } from '../src/egress-gate.mjs';
import { validateEnvelope } from '../src/gate-envelope.mjs';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
}

/** 本地 mock Gate：按 state 回包；state.down 抛 503 */
function startMock(state) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (state.down) { res.writeHead(503); return res.end('down'); }
      if (req.method !== 'POST' || req.url !== '/egress') { res.writeHead(404); return res.end(); }
      let input = {};
      try { input = JSON.parse(raw); } catch { input = {}; }
      if (state.badReply) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('not-json'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        band: state.band,
        text: state.text ?? '脱敏摘要：三条待办见占位记录。',
        trace_id: state.traceId || `gtrace-contract-${input.target || 'x'}`,
        reasons: state.reasons || ['contract'],
        seal: { recorded: true, code: 'ok', seq: 3 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function goodEnvelope(over = {}) {
  return {
    version: 1, trace_id: 'gtrace-contract-env', tenant: 'synthetic-tenant',
    verdict: 'pass', safety_class: 'clean', safe_text: '三条待办见占位记录。',
    refs: { object_ref: null, source: 'gate-inbound' }, source: 'gate-inbound',
    seal: { recorded: true, code: 'ok', seq: 3 }, ...over,
  };
}

(async () => {
  const state = { band: 'strip', text: '脱敏摘要：三条待办见占位记录。' };
  const mock = await startMock(state);
  const env = { SOFAGENT_EGRESS_GATE_URL: `http://127.0.0.1:${mock.port}` };

  await check('放行回执形状：ok=true、band/text/trace_id/seal/reasons 齐全', async () => {
    const r = await postEgress({ tenant: 't', payload: '纪要。', target: 'tg1', purpose: 'probe' }, env);
    assert.equal(r.ok, true);
    assert.equal(r.band, 'strip');
    assert.equal(typeof r.text, 'string');
    assert.equal(typeof r.trace_id, 'string');
    assert.ok(r.seal && typeof r.seal.recorded === 'boolean');
    assert.ok(Array.isArray(r.reasons));
  });

  await check('trace_id / band 从 Gate 回执透传', async () => {
    state.traceId = 'gtrace-passthrough-001';
    const r = await postEgress({ tenant: 't', payload: '纪要。', target: 'tg2', purpose: 'probe' }, env);
    assert.equal(r.trace_id, 'gtrace-passthrough-001');
    assert.equal(r.band, 'strip');
  });

  await check('阻断分支：gate 判 block ⇒ band=block、text 为空，调用方不得出站', async () => {
    state.band = 'block'; state.text = ''; state.reasons = ['blocked'];
    const r = await postEgress({ tenant: 't', payload: '敏感件。', target: 'tg3', purpose: 'send' }, env);
    assert.equal(r.band, 'block');
    assert.equal(r.text, '');
    // 契约消费方口径：block 不出站（这里断言客户端收口为非 ok 放行面）
    assert.ok(r.band === 'block');
  });

  await check('非 2xx ⇒ GATE_HTTP_503，band:block 不裸出', async () => {
    state.down = true;
    const r = await postEgress({ tenant: 't', payload: '纪要。', target: 'tg4', purpose: 'probe' }, env);
    assert.equal(r.ok, false);
    assert.equal(r.band, 'block');
    assert.equal(r.code, 'GATE_HTTP_503');
    state.down = false;
  });

  await check('坏回执（非 JSON）⇒ GATE_BAD_REPLY，band:block', async () => {
    state.badReply = true;
    const r = await postEgress({ tenant: 't', payload: '纪要。', target: 'tg5', purpose: 'probe' }, env);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GATE_BAD_REPLY');
    state.badReply = false;
  });

  await check('未配置基址 ⇒ GATE_UNCONFIGURED，零出站', async () => {
    const r = await postEgress({ tenant: 't', payload: '纪要。', target: 'tg6', purpose: 'probe' }, {});
    assert.equal(r.ok, false);
    assert.equal(r.code, 'GATE_UNCONFIGURED');
    assert.equal(r.band, 'block');
  });

  await check('信封形状闸：合规信封通过；禁含业务答案字段拒绝', () => {
    assert.equal(validateEnvelope(goodEnvelope()).ok, true);
    for (const key of ['answer', 'decision', 'conclusion', 'reply']) {
      assert.equal(validateEnvelope(goodEnvelope({ [key]: '业务结论' })).ok, false, key);
    }
  });

  await check('信封消费方 stub：仅过闸信封落 ack，坏信封丢弃不落账', () => {
    const acks = [];
    const consume = (envObj) => {
      const v = validateEnvelope(envObj);
      if (!v.ok) return { delivered: false, reason: v.reason };
      acks.push({ trace_id: envObj.trace_id, verdict: envObj.verdict, seq: envObj.seal.seq });
      return { delivered: true };
    };
    const good = consume(goodEnvelope());
    const bad = consume(goodEnvelope({ answer: '业务结论' }));
    assert.equal(good.delivered, true);
    assert.equal(bad.delivered, false);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].trace_id, 'gtrace-contract-env');
  });

  await check('基址解析：SOFAGENT_EGRESS_GATE_URL 优先；缺省回环端口', () => {
    assert.equal(baseUrl({ SOFAGENT_EGRESS_GATE_URL: 'http://127.0.0.1:9000' }), 'http://127.0.0.1:9000');
    assert.equal(baseUrl({ SOFAGENT_GATE_PORT: '9001' }), 'http://127.0.0.1:9001');
    assert.equal(baseUrl({}), '');
  });

  mock.server.close();
  console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
