// apps/bridge/test/gate-route.mjs · R2-R1-04 仓内回归探针：cli 门控 route 值域与 retryable 映射
// 不依赖邻仓 s1a：mktemp 假 s1a stub（--version 回版本号；按 --task 前缀吐规范 route 行），
// 直连 ports.gate.check。覆盖：
//   ask→awaiting_human → GATE_UNAVAILABLE · retryable=false（转人等待不可即时重试）
//   rate-limited      → GATE_UNAVAILABLE · retryable=true（限流退避可重试）
//   local / shadow→local / pass-through local → GATE_ALLOW（直通放行）
//   blocked→human     → GATE_DENY（否决）
//   近形（localx 等） → GATE_UNAVAILABLE fail-closed（不按前缀直通）
// 跑法：node apps/bridge/test/gate-route.mjs  退出码 0 = 全绿

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

// 进程启动时选 cli 实现（与生产「重启换实现」一致）；env 在 import ports 前落定。
process.env.SOFAGENT_GATE_IMPL = 'cli';
process.env.S1A_GATE_PROVIDER = 'self';
const { ports, classifyRouteValue, parseRouteMarks } = await import('../src/ports.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-gate-route-'));
fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'criteria'), { recursive: true });

// 假 s1a：--version 回版本号过启动探测；`task ensure` 把 --idempotency-key 编进 26 位 Crockford base32 ULID 形态
// 的 id 回出（确定性：同 key 恒同 id）；`gate run` 再由 --task 的 id 反解出原 task key，按原前缀选 route 行。
// （RP-15 M2 先建后判：gateCli 先调 task ensure 再把回执 id 作 gate run 的 --task，前缀路由语义不变。）
const stub = path.join(tmp, 's1a-stub.mjs');
fs.writeFileSync(
  stub,
  `#!/usr/bin/env node
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(ms) {
  let t = ms, out = '';
  for (let i = 0; i < 10; i++) { out = ALPHA[t % 32] + out; t = Math.floor(t / 32); }
  let r = '';
  for (let i = 0; i < 16; i++) r += ALPHA[Math.floor(Math.random() * 32)];
  return out + r;
}
// 把任意 task key 编进 26 位 Crockford base32 id（5 bit/字符 × 26 = 130 bit；左移 2 位对齐 16 字节 = 1 字节长度 + 最多 15 字节 key）
function encodeKey(key) {
  const bytes = Buffer.from(key, 'utf8');
  if (bytes.length > 15) throw new Error('key too long');
  const buf = Buffer.alloc(16);
  buf[0] = bytes.length;
  bytes.copy(buf, 1);
  let bits = 0n;
  for (const b of buf) bits = (bits << 8n) | BigInt(b);
  bits <<= 2n;
  let out = '';
  for (let i = 0; i < 26; i++) out += ALPHA[Number((bits >> BigInt(5 * (25 - i))) & 31n)];
  return out;
}
function decodeKey(id) {
  let bits = 0n;
  for (const c of id) bits = (bits << 5n) | BigInt(ALPHA.indexOf(c));
  bits >>= 2n;
  const buf = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) { buf[i] = Number(bits & 255n); bits >>= 8n; }
  return buf.subarray(1, 1 + buf[0]).toString('utf8');
}
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const pick = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : ''; };
if (argv[0] === 'task' && argv[1] === 'ensure') {
  console.log(JSON.stringify({ id: encodeKey(pick('--idempotency-key')), inserted: true }));
  process.exit(0);
}
let task = '';
if (argv[0] === 'gate' && argv[1] === 'run') task = decodeKey(pick('--task'));
const line = task.startsWith('ask-') ? 'route: ask→awaiting_human'
  : task.startsWith('rate-') ? 'route: rate-limited'
  : task.startsWith('local-') ? 'route: local'
  : task.startsWith('shadow-') ? 'route: shadow→local'
  : task.startsWith('pass-') ? 'route: pass-through local'
  : task.startsWith('blocked-') ? 'route: blocked→human'
  : 'route: localx';
if (task.startsWith('crash-')) { console.error('boom'); process.exit(1); }
if (task.startsWith('gateerr-')) { console.log('gate: task t1 status awaiting_human not dispatchable'); process.exit(2); }
console.log(line);
if (task.startsWith('ask-')) console.log('judgment: ' + ulid(Date.now()));
`
);

process.env.SOFAGENT_S1A_BIN = stub;
process.env.SOFAGENT_S1A_HOME = path.join(tmp, 'home');
process.env.SOFAGENT_S1A_CRITERIA = path.join(tmp, 'criteria');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

// ── ① 纯映射：route 值精确命中已知族，近形 / 粘连 / 注释 / 空段一律 fail-closed ──
console.log('\n① classifyRouteValue · route 值域');
await check('local / shadow→local / pass-through local → passThrough', () => {
  for (const v of ['local', 'shadow→local', 'pass-through local']) {
    assert.equal(classifyRouteValue(v), 'passThrough', v);
  }
});
await check('rate-limited → defer:rate-limited；ask 族 → defer:ask；blocked→human → deny', () => {
  assert.equal(classifyRouteValue('rate-limited'), 'defer:rate-limited');
  assert.equal(classifyRouteValue('ask→awaiting_human'), 'defer:ask');
  assert.equal(classifyRouteValue('ask→awaiting_human (already)'), 'defer:ask');
  assert.equal(classifyRouteValue('blocked→human'), 'deny');
});
await check('近形 / 粘连 / 注释 / 空段 → null（fail-closed，不按前缀直通）', () => {
  for (const v of ['localx', 'local comment', 'shadow -> local', 'Local', '', 'blocked-human', 'ask→awaiting_humanx']) {
    assert.equal(classifyRouteValue(v), null, v);
  }
});
await check('parseRouteMarks：未识别段 tainted=true，passThrough 不得置位', () => {
  const m = parseRouteMarks('route: localx', '');
  assert.equal(m.tainted, true);
  assert.equal(m.passThrough, false);
});

// ── ② 子进程 stub：retryable 与分流经 ports.gate.check 端到端钉死 ──
console.log('\n② gate.check · retryable 与 route 分流');
const cases = [
  ['ask-1', { allow: false, code: 'GATE_UNAVAILABLE', retryable: false }],
  ['rate-1', { allow: false, code: 'GATE_UNAVAILABLE', retryable: true }],
  ['local-1', { allow: true, code: 'GATE_ALLOW', retryable: false }],
  ['shadow-1', { allow: true, code: 'GATE_ALLOW', retryable: false }],
  ['pass-1', { allow: true, code: 'GATE_ALLOW', retryable: false }],
  ['blocked-1', { allow: false, code: 'GATE_DENY', retryable: false }],
  ['taint-1', { allow: false, code: 'GATE_UNAVAILABLE', retryable: false }],
  ['crash-1', { allow: false, code: 'GATE_UNAVAILABLE', retryable: false }],
  ['gateerr-1', { allow: false, code: 'GATE_UNAVAILABLE', retryable: false }],
];
for (const [task, expect] of cases) {
  await check(`gate.check ${task} → ${expect.code} · retryable=${expect.retryable}`, async () => {
    const r = await ports.gate.check({
      // RP-15 M2：gateCli 先调 task ensure，--domain 必填 → 入参须带 domain_id（非空）
      domain_id: 'd1',
      task_id: task,
      action_id: 'submit',
      actor_kind: 'org',
      actor_ref: 'u1',
      dsh_session_id: 'none',
    });
    assert.equal(r.allow, expect.allow, JSON.stringify(r));
    assert.equal(r.code, expect.code, JSON.stringify(r));
    assert.equal(r.retryable, expect.retryable, JSON.stringify(r));
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
