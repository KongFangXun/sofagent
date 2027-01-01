// apps/bridge/test/m15.mjs · M1.5 接线最小集：seal 落链 · s1a 门控直连 · 判定件留痕 · 端口可换
// 跑法：node apps/bridge/test/m15.mjs
// 退出码：0 全过 · 1 有红 · 3 未判（seal 未装，判据 1 not-measured）
//
// 判据落点（卡 M1.5-01 §⑧）：
//   1 夹具级  sign 后 seal_link 有行且 verified_chain=ok，seq 区间 = seal trail 末条（不是 object_state.version）
//   1 真链级  生产 task_link 零写入 → not-measured（本件不测，归 M2；不为凑绿手写 task_link 行）
//   2         cli 门控不可达 ⇒ 拒办（GATE_UNAVAILABLE），账与版本都不变；rc=2 按 stdout 分流；
//             启动探测挡住「退 0 的假 s1a」；超时按不可达；HTTP 面同判 503
//   3         经门控的 handoff 回执带 gate_trace：判定件调用 1 次 + provider 名（stub 显式可见）
//   4         改本体后 check-ontology 与五件回归 —— 见回执（本件只核 loadOntology 仍可装）
//   5         gate 实现从 stub 换到 http：lib.mjs 零改动；lib.mjs 里不出现实现名与 spawn

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { migrate } from '../../db/migrate.mjs';
import { openDb, handoff, sign } from '../src/lib.mjs';
import { loadOntology } from '../src/ontology.mjs';
import { issueToken } from '../src/identity.mjs';
import { createConsoleServer } from '../../console/src/server.mjs';
import { preparePrivateSeal } from './seal-snapshot.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const LIB = path.join(REPO, 'apps', 'bridge', 'src', 'lib.mjs');
const ONTO_SRC = path.join(REPO, 'ontology', 'export.json');

// 签发 token 用（仅测试）：与 http-v1.mjs 同口径
process.env.SOFAGENT_TOKEN_SECRET = process.env.SOFAGENT_TOKEN_SECRET ?? 'm15-test-secret';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sofagent-m15-'));
// 私有 seal 快照：隔离邻仓并发 build 清空重写共享 dist 的空窗；seal 未装时返回源路径走原 not-measured（rc=3）。
const SEAL_BIN = preparePrivateSeal(tmp);

const dbFile = path.join(tmp, 'm15.db');
migrate(dbFile);

const T = '2026-12-04T00:00:00Z';
const DOM = 'd1';
const db = openDb(dbFile);
db.exec(`
  INSERT INTO domain VALUES ('${DOM}','售后','o1','${T}');
  INSERT INTO org_node VALUES ('o1','${DOM}','dept','售后部',NULL,'manual','${T}',NULL);
  INSERT INTO org_node VALUES ('u1','${DOM}','user','李强','o1','manual','${T}',NULL);
  INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
  INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
  INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.intake','o1','active',NULL,'${T}');
  INSERT INTO bot_binding VALUES ('bd2','${DOM}','b.triage','o1','active',NULL,'${T}');
  INSERT INTO session_link VALUES ('s1','${DOM}','bd1','/work/d1','sofagent','${T}',NULL,NULL);
  INSERT INTO task_link VALUES ('s1','${DOM}','t-m15-a','${T}');
  INSERT INTO session_link VALUES ('s2','${DOM}','bd1','/work/d1','sofagent','${T}',NULL,NULL);
  INSERT INTO task_link VALUES ('s2','${DOM}','t-m15-f','${T}');
`);
for (const ref of ['m15-a', 'm15-b', 'm15-c', 'm15-d', 'm15-e', 'm15-f']) {
  db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
    VALUES ('${ref}','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}')`);
}
// HTTP 面用的件由 u1 自己持有：免得先撞持有者闸，测不到门控
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-http','${DOM}','tech-dev','assigned',0,'org','u1','${T}')`);

const ontology = loadOntology(ONTO_SRC);
const ctxBot = (task) => ({ bot_id: 'b.triage', domain_id: DOM, task_id: task });
const ctxOrg = (task) => ({ org_id: 'u1', domain_id: DOM, task_id: task });
const submitArgs = (ref) => ({
  object_ref: ref,
  action_id: 'submit',
  to: 'u1',
  verdict: 'pass',
  expected_version: 0,
  summary: `${ref} 提交签字`,
});
const counts = () => ({
  handoff: db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n,
  version: db.prepare("SELECT version FROM object_state WHERE object_ref = 'm15-b'").get().version,
});

// ── 子进程探针：实现切换发生在进程启动时（与生产「重启换实现」一致）────────────
const probeScript = path.join(tmp, 'probe.mjs');
fs.writeFileSync(
  probeScript,
  `import { openDb, handoff } from ${JSON.stringify(LIB)};
import { loadOntology } from ${JSON.stringify(path.join(REPO, 'apps/bridge/src/ontology.mjs'))};
const [dbFile, ontoFile, ctxJson, argsJson] = process.argv.slice(2);
const db = openDb(dbFile);
const onto = loadOntology(ontoFile);
const r = await handoff(db, onto, JSON.parse(ctxJson), JSON.parse(argsJson));
console.log(JSON.stringify(r));
db.close();
`
);
function runProbe(env, ctx, args) {
  const r = execFileSync(process.execPath, [probeScript, dbFile, ONTO_SRC, JSON.stringify(ctx), JSON.stringify(args)], {
    env: { ...process.env, SOFAGENT_TOKEN_SECRET: 'm15-test-secret', ...env },
    encoding: 'utf8',
  });
  return JSON.parse(r.trim().split('\n').at(-1));
}
function runProbeSafe(env, ctx, args) {
  try {
    return runProbe(env, ctx, args);
  } catch (e) {
    return { ok: false, error: { code: 'PROBE_FAILED', message: String(e.stderr ?? e.message).slice(0, 200) } };
  }
}

// 假 s1a：退 0 但各种形状，用来验「启动探测 / rc 分流 / 超时」
// RP-15 M2（先建后判）：gate.check 现在先调 `s1a task ensure` 再 `gate run`，全部假 s1a 都须区分
// 两个子命令（process.argv[2] === 'task' / 'gate'）：`task ensure` 回单行 {"id":"<26 位 ULID>","inserted":true}
// 并退 0；`gate run` 走各自原判定逻辑。ensure 回执 id 固定用与桥方 task_id 不同的字面量（FAKE_TASK_ID），
// 供「返回 id 作 --task」断言；--version 探测分支保持原样。
const FAKE_TASK_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ensureReply = `console.log(JSON.stringify({ id: '${FAKE_TASK_ID}', inserted: true })); process.exit(0);`;
const fake = (name, body) => {
  const f = path.join(tmp, `${name}.mjs`);
  fs.writeFileSync(f, body);
  return f;
};
const fakeVeto = fake(
  'fake-veto',
  `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
console.log('action=deny verdict=veto');
process.exit(2);`
);
const fakeErr = fake(
  'fake-err',
  `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
console.log('gate: S1A_CRITERIA_DIR not set');
process.exit(2);`
);
const fakePass = fake(
  'fake-pass',
  `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
console.log('provider=fake-decider');
console.log('action=local verdict=pass');
process.exit(0);`
);
const fakeNotS1a = fake(
  'fake-not-s1a',
  `if (process.argv.includes('--version')) { console.log('ok'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
console.log('action=local verdict=pass');
process.exit(0);`
);
const fakeSlow = fake(
  'fake-slow',
  `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
setTimeout(() => { console.log('action=local verdict=pass'); process.exit(0); }, 5000);`
);
const fakeExit1 = fake(
  'fake-exit1',
  `if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
process.exit(1);`
);
// 守门用假 s1a（会话锚传判定件 · 退回跳进判据 两道）：把每次 gate run 的 --session / --action 原样追加到 argv 文件，
// 让「带锚 handoff 首跳有没有把锚传给判定件」可查（不依赖真 s1a 的 judgments 表）。
// `task ensure` 调用不写 argvLog（否则原计数断言 lines.length === 1/2 会破）。
const argvLog = path.join(tmp, 'fake-argv.log');
const fakeRecorder = fake(
  'fake-recorder',
  `import fs from 'node:fs';
if (process.argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (process.argv[2] === 'task') { ${ensureReply} }
const a = process.argv;
const pick = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ session: pick('--session'), action: pick('--action'), input: JSON.parse(pick('--input')) }) + '\\n');
console.log('provider=fake-recorder');
console.log('action=local verdict=pass');
process.exit(0);`
);

const cliEnv = (bin, extra = {}) => ({
  SOFAGENT_GATE_IMPL: 'cli',
  SOFAGENT_S1A_BIN: bin,
  SOFAGENT_S1A_HOME: tmp,
  SOFAGENT_S1A_CRITERIA: path.join(tmp, 'criteria'),
  S1A_GATE_PROVIDER: 'self',
  ...extra,
});
// 判据件目录放两份（submit / reject），真 s1a 装了就按它切分；fake 不读目录。
// 件是仓内 fixtures 的拷贝，与乙版真跑用的 c-submit 一字不差；c-reject 让退回跳也进判据。
fs.mkdirSync(path.join(tmp, 'criteria'), { recursive: true });
for (const f of ['c-submit.json', 'c-reject.json']) {
  fs.copyFileSync(path.join(HERE, 'fixtures', f), path.join(tmp, 'criteria', f));
}

// ── 判据 2：门控不可达不可放行，且不留半条账 ────────────────────────────
console.log('\n判据 2 · 门控不可达 ⇒ 拒办');
const before = counts();
const rNoBin = runProbeSafe(cliEnv(path.join(tmp, 'no-such-s1a.js')), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('SOFAGENT_S1A_BIN 指向不存在的路径 → GATE_UNAVAILABLE · 文案不带 bin 路径', () => {
  assert.equal(rNoBin.ok, false);
  assert.equal(rNoBin.error.code, 'GATE_UNAVAILABLE');
  assert.equal(rNoBin.error.message, 's1a 可执行件不存在');
  assert.ok(!/no-such-s1a\.js|\/tmp\//.test(rNoBin.error.message ?? ''), `回执透出 bin 路径：${rNoBin.error.message}`);
});
await check('拒办后 handoff_record 行数与 object_state.version 均不变（无半条账）', () => {
  assert.deepEqual(counts(), before);
});
const rNoEnv = runProbeSafe(
  { SOFAGENT_GATE_IMPL: 'cli', SOFAGENT_S1A_BIN: fakePass },
  ctxBot('t-m15-b'),
  submitArgs('m15-b')
);
await check('三个 env 缺（HOME/CRITERIA）→ GATE_UNAVAILABLE（不回落 stub）· 不可重试 · 回执不回显 env 键名', () => {
  assert.equal(rNoEnv.error.code, 'GATE_UNAVAILABLE');
  assert.equal(rNoEnv.error.retryable, false, JSON.stringify(rNoEnv.error));
  assert.match(rNoEnv.error.message, /cli 实现缺配置/);
  for (const leak of ['SOFAGENT_S1A_HOME', 'SOFAGENT_S1A_CRITERIA', 'SOFAGENT_S1A_BIN']) {
    assert.ok(!String(rNoEnv.error.message).includes(leak), `回执不得回显 env 键名 ${leak}: ${rNoEnv.error.message}`);
  }
});
const rNoProv = runProbeSafe(cliEnv(fakePass, { S1A_GATE_PROVIDER: '' }), ctxBot('t-m15-b'), submitArgs('m15-b'));
const rStubProv = runProbeSafe(cliEnv(fakePass, { S1A_GATE_PROVIDER: 'stub' }), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('R1-01：S1A_GATE_PROVIDER 缺（空）或为 stub → GATE_UNAVAILABLE（不回落 stub）· 不可重试', () => {
  for (const r of [rNoProv, rStubProv]) {
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
    assert.equal(r.error.retryable, false, JSON.stringify(r));
    assert.match(r.error.message, /cli 实现缺配置/);
  }
});
const rVeto = runProbeSafe(cliEnv(fakeVeto), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('rc=2 + stdout verdict=veto → GATE_DENY（不是不可达）', () => {
  assert.equal(rVeto.ok, false);
  assert.equal(rVeto.error.code, 'GATE_DENY');
});
const rErr = runProbeSafe(cliEnv(fakeErr), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('rc=2 + stdout gate: 错误行 → GATE_UNAVAILABLE（不是 deny；reason 不带上游 gate: 行）', () => {
  assert.equal(rErr.error.code, 'GATE_UNAVAILABLE');
  assert.ok(!/S1A_CRITERIA_DIR|gate:/.test(rErr.error.message ?? ''), `reason 透出上游 gate: 行：${rErr.error.message}`);
});
const rFake = runProbeSafe(cliEnv(fakeNotS1a), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('退 0 但不是 s1a（--version 无版本号）→ GATE_UNAVAILABLE，不放行', () =>
  assert.equal(rFake.error.code, 'GATE_UNAVAILABLE'));
const rSlow = runProbeSafe(cliEnv(fakeSlow, { SOFAGENT_GATE_TIMEOUT_MS: '300' }), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('gate run 超时 → GATE_UNAVAILABLE', () => assert.equal(rSlow.error.code, 'GATE_UNAVAILABLE'));
const rFlagTask = runProbeSafe(cliEnv(fakePass), { bot_id: 'b.triage', domain_id: DOM, task_id: '-rf' }, submitArgs('m15-b'));
await check('task_id 旗标形态 → INVALID_ARG · 文案不带 task id', () => {
  assert.equal(rFlagTask.error.code, 'INVALID_ARG');
  assert.equal(rFlagTask.error.message, 'task_id 不得以 - 开头');
  assert.ok(!rFlagTask.error.message.includes('-rf'), `回执透出 task id：${rFlagTask.error.message}`);
});
const rFlagSess = runProbeSafe(cliEnv(fakePass), { bot_id: 'b.triage', domain_id: DOM, task_id: 't-m15-b', dsh_session_id: '-rf' }, submitArgs('m15-b'));
await check('dsh_session_id 旗标形态 → INVALID_ARG · 文案不带 session id', () => {
  assert.equal(rFlagSess.error.code, 'INVALID_ARG');
  assert.equal(rFlagSess.error.message, 'dsh_session_id 不得以 - 开头');
  assert.ok(!rFlagSess.error.message.includes('-rf'), `回执透出 session id：${rFlagSess.error.message}`);
});
const rExit1 = runProbeSafe(cliEnv(fakeExit1), ctxBot('t-m15-b'), submitArgs('m15-b'));
await check('s1a 退出码非 0/2 → GATE_UNAVAILABLE · 文案不带退出码', () => {
  assert.equal(rExit1.error.code, 'GATE_UNAVAILABLE');
  assert.equal(rExit1.error.message, 's1a 不可用（用法错按不可用处理）');
  assert.ok(!/退出码 1|rc=1|code=1/.test(rExit1.error.message ?? ''), `回执透出退出码：${rExit1.error.message}`);
});
await check('五种失败路径跑完，账仍为 0 变更', () => assert.deepEqual(counts(), before));

// ── B3/B4：gate.cli 子进程 env 白名单——self 档三键透传可见，宿主密钥不透传 ──
// 假 s1a 在 --version 探测阶段就把子进程 env 落 sidecar（probe 与 gate run 共用同一份 childEnv），
// 这样断言只看 env 本身，不依赖 gate run 的分流结果。
const envSidecar = path.join(tmp, 'fake-env-sidecar.json');
const fakeEnvProbe = fake(
  'fake-env-probe',
  `import fs from 'node:fs';
if (process.argv.includes('--version')) {
  fs.writeFileSync(${JSON.stringify(envSidecar)}, JSON.stringify({
    p: process.env.S1A_GATE_PROVIDER ?? null, c: process.env.S1A_DECIDER_CMD ?? null, w: process.env.S1A_DECIDER_WEIGHTS ?? null,
    pIn: 'S1A_GATE_PROVIDER' in process.env, pRaw: process.env.S1A_GATE_PROVIDER,
    token: process.env.SOFAGENT_TOKEN_SECRET ?? null, appSecret: process.env.FEISHU_APP_SECRET ?? null,
    home: process.env.S1A_HOME ?? null, criteria: process.env.S1A_CRITERIA_DIR ?? null,
    hmacKey: process.env.SEAL_HMAC_KEY ?? null, hmacFile: process.env.SEAL_HMAC_KEY_FILE ?? null,
    m3: process.env.S1A_M3_AUTHORIZED ?? null, m3In: 'S1A_M3_AUTHORIZED' in process.env,
    dk: process.env.S1A_DECIDER_KEY ?? null, dkIn: 'S1A_DECIDER_KEY' in process.env,
    du: process.env.S1A_DECIDER_URL ?? null, duIn: 'S1A_DECIDER_URL' in process.env,
    md: process.env.S1A_DECIDER_MODEL ?? null, mdIn: 'S1A_DECIDER_MODEL' in process.env,
  }));
  console.log('9.9.9'); process.exit(0);
}
if (process.argv[2] === 'task') { ${ensureReply} }
console.log('provider=fake-env-probe');
console.log('action=local verdict=pass');
process.exit(0);`
);
const savedM2Env = {};
for (const k of ['SOFAGENT_GATE_IMPL', 'S1A_GATE_PROVIDER', 'S1A_DECIDER_CMD', 'S1A_DECIDER_WEIGHTS', 'SOFAGENT_TOKEN_SECRET', 'FEISHU_APP_SECRET', 'SOFAGENT_S1A_BIN', 'SOFAGENT_S1A_HOME', 'SOFAGENT_S1A_CRITERIA', 'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE', 'S1A_M3_AUTHORIZED', 'S1A_DECIDER_KEY', 'S1A_DECIDER_URL', 'S1A_DECIDER_MODEL', 'SOFAGENT_S1A_TENANT']) savedM2Env[k] = process.env[k];
process.env.SOFAGENT_GATE_IMPL = 'cli';
process.env.S1A_GATE_PROVIDER = 'self';
process.env.S1A_DECIDER_CMD = '/bin/true';
process.env.S1A_DECIDER_WEIGHTS = '/tmp/m2-w.bin';
process.env.FEISHU_APP_SECRET = 'm2-feishu-secret-must-not-leak';
// seal 的钥与钥文件路径宿主都配了：s1a 子进程（判定件）不该见到任何一样——钥文件路径泄给同 uid 子进程等于钥全文泄（readFileSync 即得）
process.env.SEAL_HMAC_KEY = 'sentinel-seal-hmac-key-16b';
process.env.SEAL_HMAC_KEY_FILE = path.join(tmp, 'sentinel-seal.key');
fs.writeFileSync(process.env.SEAL_HMAC_KEY_FILE, 'sentinel-seal-hmac-key-16b\n');
const portsM2 = await import('../src/ports.mjs?env-allow');
const readSidecar = () => JSON.parse(fs.readFileSync(envSidecar, 'utf8'));
let sidecarB3 = null;
let gateB3 = null;
try {
  fs.rmSync(envSidecar, { force: true });
  // 直接打 gate.cli：input 带 task_id 过守卫；宿主 S1A_HOME 故意给错值，核 extra 覆盖优先
  process.env.SOFAGENT_S1A_BIN = fakeEnvProbe;
  process.env.SOFAGENT_S1A_HOME = tmp;
  process.env.SOFAGENT_S1A_CRITERIA = path.join(tmp, 'criteria');
  // 宿主未配 remote 四键（清掉外层环境干扰）；input 带 domain_id 让 ensure → gate run 全流程走通
  delete process.env.S1A_M3_AUTHORIZED;
  delete process.env.S1A_DECIDER_KEY;
  delete process.env.S1A_DECIDER_URL;
  delete process.env.S1A_DECIDER_MODEL;
  gateB3 = await portsM2.ports.gate.check({ task_id: 't-m15-env', dsh_session_id: 'sess-m15-env', domain_id: DOM }, { timeoutMs: 30000 });
  sidecarB3 = fs.existsSync(envSidecar) ? readSidecar() : null;
} finally {
  for (const k of Object.keys(savedM2Env)) {
    if (savedM2Env[k] === undefined) delete process.env[k];
    else process.env[k] = savedM2Env[k];
  }
}
await check('M2-B3：宿主 S1A_GATE_PROVIDER / S1A_DECIDER_CMD / S1A_DECIDER_WEIGHTS 三键原样透传到 s1a 子进程 env（sidecar 可见）', () => {
  assert.ok(sidecarB3, 'sidecar 未落：探测子进程未跑到 --version 分支');
  assert.equal(sidecarB3.p, 'self', JSON.stringify(sidecarB3));
  assert.equal(sidecarB3.c, '/bin/true', JSON.stringify(sidecarB3));
  assert.equal(sidecarB3.w, '/tmp/m2-w.bin', JSON.stringify(sidecarB3));
  assert.equal(sidecarB3.home, tmp, 'S1A_HOME 须由 childEnv(extra) 覆盖为 SOFAGENT_S1A_HOME');
  assert.equal(sidecarB3.criteria, path.join(tmp, 'criteria'), 'S1A_CRITERIA_DIR 须由 childEnv(extra) 覆盖');
});
await check('M2-B4：宿主 SOFAGENT_TOKEN_SECRET / FEISHU_APP_SECRET 不透传（子进程 env 为 null）· R1-06/SOF-R2-04 口径不破', () => {
  assert.ok(sidecarB3, 'sidecar 未落');
  assert.equal(sidecarB3.token, null, 'SOFAGENT_TOKEN_SECRET 不得进 s1a 子进程');
  assert.equal(sidecarB3.appSecret, null, 'FEISHU_APP_SECRET 不得进 s1a 子进程');
});
await check('M2-B5：seal 的钥与钥文件路径不透传给 s1a 子进程（SEAL_HMAC_KEY / SEAL_HMAC_KEY_FILE 都为 null）——钥只在 seal() 端口经 extra 递', () => {
  assert.ok(sidecarB3, 'sidecar 未落');
  assert.equal(sidecarB3.hmacKey, null, 'SEAL_HMAC_KEY 不得进 s1a 子进程（判定件不需要 seal 的钥）');
  assert.equal(sidecarB3.hmacFile, null, 'SEAL_HMAC_KEY_FILE 不得进 s1a 子进程：路径泄给同 uid 子进程 = readFileSync 即得钥全文');
});

// ── RP-15 M2：先建后判（#5 裁 A）+ remote 档四键经 childEnv(extra) ──────────────
//   gateCli.check 现先调 `s1a task ensure`（幂等键 = 桥方 task_id）再把回执 ULID 作 gate run 的 --task；
//   远程四键 S1A_M3_AUTHORIZED / S1A_DECIDER_KEY / S1A_DECIDER_URL / S1A_DECIDER_MODEL 只经 extra 递，不进共享白名单。
//   每处场景用全新模块查询参数 import（fresh cliProbe），避免 --version 探测缓存跨场景串味。
console.log('\nRP-15 M2 · 先建后判 + remote 四键 extra');
const rpOrderLog = path.join(tmp, 'rp-m2-order.log');
const readOrder = () => (fs.existsSync(rpOrderLog)
  ? fs.readFileSync(rpOrderLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);
// 旁路记录器：把每次子进程 argv 依序落 JSONL（ensure / run 都记），用于「序 · 四参 · 返回 id 作 --task · 零调用」断言。
const rpRunOk = `console.log('provider=rp-fake'); console.log('action=local verdict=pass'); process.exit(0);`;
const rpFake = (name, { ensureBody, runBody }) => fake(
  name,
  `import fs from 'node:fs';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('9.9.9'); process.exit(0); }
if (argv[0] === 'task' && argv[1] === 'ensure') {
  fs.appendFileSync(${JSON.stringify(rpOrderLog)}, JSON.stringify({ phase: 'ensure', argv }) + '\\n');
  ${ensureBody}
}
if (argv[0] === 'gate' && argv[1] === 'run') {
  fs.appendFileSync(${JSON.stringify(rpOrderLog)}, JSON.stringify({ phase: 'run', argv }) + '\\n');
  ${runBody}
}
console.log('gate: unexpected argv');
process.exit(3);`
);
const rpEnsureOk = `console.log(JSON.stringify({ id: '${FAKE_TASK_ID}', inserted: true })); process.exit(0);`;
const rpOrderFake = rpFake('rp-order', { ensureBody: rpEnsureOk, runBody: rpRunOk });
const rpEnsureExit2Fake = rpFake('rp-ensure-exit2', {
  ensureBody: `console.log('ensure-raw-stdout-must-not-leak'); process.exit(2);`,
  runBody: rpRunOk,
});
const rpEnsureHalfFake = rpFake('rp-ensure-half', {
  ensureBody: `console.log('{"id":"${FAKE_TASK_ID.slice(0, 20)}'); process.exit(0);`,
  runBody: rpRunOk,
});
const rpEnsureBadIdFake = rpFake('rp-ensure-badid', {
  ensureBody: `console.log(JSON.stringify({ id: 'not-a-ulid' })); process.exit(0);`,
  runBody: rpRunOk,
});
const rpEnsureNoIdFake = rpFake('rp-ensure-noid', {
  ensureBody: `console.log(JSON.stringify({ inserted: true })); process.exit(0);`,
  runBody: rpRunOk,
});
const rpEnsureSlowFake = rpFake('rp-ensure-slow', {
  // 挂住 5s 后才回执（timeoutMs=300 应杀掉并判超时）；await 挂住事件循环，不能立刻落到 rpFake 末尾的 exit 3
  ensureBody: `setTimeout(() => { console.log(JSON.stringify({ id: '${FAKE_TASK_ID}', inserted: true })); process.exit(0); }, 5000); await new Promise(() => {});`,
  runBody: rpRunOk,
});
// R2-02：多行 ensure stdout 两向对照——(a) 首行噪声 + 末个非空行合法 JSON + 尾随空行 → 取末行放行；
// (b) 首行合法 JSON + 末行噪声 → 取末个非空行解析失败 fail-closed（若实现误取首行，(a)(b) 两向会同时倒置）。
const RP_MULTI_TASK_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const rpEnsureMultiOkFake = rpFake('rp-ensure-multi-ok', {
  ensureBody: `console.log('noise-first-line-not-json'); console.log(JSON.stringify({ id: '${RP_MULTI_TASK_ID}', inserted: true })); console.log(''); console.log('   '); process.exit(0);`,
  runBody: rpRunOk,
});
const rpEnsureMultiTailNoiseFake = rpFake('rp-ensure-multi-tail-noise', {
  ensureBody: `console.log(JSON.stringify({ id: '${FAKE_TASK_ID}', inserted: true })); console.log('trailing-noise-not-json'); process.exit(0);`,
  runBody: rpRunOk,
});
// R1-02①：ensure 写满 >4 MiB stdout（写回调完成后再 exit，避免读方收不满量）→ overflow/truncated 分支须有断言。
const rpEnsureOverflowFake = rpFake('rp-ensure-overflow', {
  // 5 MiB 写满（回调后再 exit 0）；setInterval 保活 + 顶层 await 挂住，避免落到 rpFake 末尾的 exit 3。
  ensureBody: `const big = Buffer.alloc(5 * 1024 * 1024, 'x'); process.stdout.write(big, () => process.exit(0)); setInterval(() => {}, 1000); await new Promise(() => {});`,
  runBody: rpRunOk,
});
// R1-02④：ULID 正则负例——末位 I/L/U/O 不在 Crockford base32 [0-9A-HJKMNP-TV-Z] 内，须 fail-closed。
const rpUlidNegFakes = ['I', 'L', 'U', 'O'].map((ch) => rpFake(`rp-ensure-ulid-neg-${ch}`, {
  ensureBody: `console.log(JSON.stringify({ id: '01ARZ3NDEKTSV4RRFFQ69G5FA${ch}' })); process.exit(0);`,
  runBody: rpRunOk,
}));
let rpSeq = 0;
const rpKeys = ['SOFAGENT_GATE_IMPL', 'SOFAGENT_S1A_BIN', 'SOFAGENT_S1A_HOME', 'SOFAGENT_S1A_CRITERIA',
  'SOFAGENT_S1A_TENANT', 'S1A_GATE_PROVIDER', 'S1A_M3_AUTHORIZED', 'S1A_DECIDER_KEY', 'S1A_DECIDER_URL', 'S1A_DECIDER_MODEL'];
const rpGate = async (bin, input, extraEnv = {}, opts = {}) => {
  const saved = {};
  for (const k of rpKeys) saved[k] = process.env[k];
  try {
    process.env.SOFAGENT_GATE_IMPL = 'cli';
    process.env.SOFAGENT_S1A_BIN = bin;
    process.env.SOFAGENT_S1A_HOME = tmp;
    process.env.SOFAGENT_S1A_CRITERIA = path.join(tmp, 'criteria');
    process.env.S1A_GATE_PROVIDER = 'self';
    delete process.env.SOFAGENT_S1A_TENANT;
    delete process.env.S1A_M3_AUTHORIZED;
    delete process.env.S1A_DECIDER_KEY;
    delete process.env.S1A_DECIDER_URL;
    delete process.env.S1A_DECIDER_MODEL;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rpSeq += 1;
    const mod = await import(`../src/ports.mjs?m2-rp-${rpSeq}`);
    return await mod.ports.gate.check(input, { timeoutMs: 30000, ...opts });
  } finally {
    for (const k of rpKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};
const rpInput = {
  action_id: 'submit',
  object_ref: 'rp-obj',
  domain_id: DOM,
  actor_kind: 'org',
  actor_ref: 'u1',
  state: 'assigned',
  task_id: 't-m2-rp-1',
  dsh_session_id: 'sess-rp-1',
};
fs.rmSync(rpOrderLog, { force: true });
const rp1 = await rpGate(rpOrderFake, rpInput);
const rp1Calls = readOrder();
await check('M2-RP1 先建后判序：一次 gate.check 恰 2 次子进程调用，顺序 = task ensure 在前 · gate run 在后（旁路 argv 日志）', () => {
  assert.equal(rp1.allow, true, JSON.stringify(rp1));
  assert.equal(rp1.code, 'GATE_ALLOW', JSON.stringify(rp1));
  assert.equal(rp1Calls.length, 2, JSON.stringify(rp1Calls));
  assert.deepEqual(rp1Calls.map((c) => c.argv.slice(0, 2)), [['task', 'ensure'], ['gate', 'run']], JSON.stringify(rp1Calls));
});
await check('M2-RP2 ensure 四参（缺省租户）：--tenant t-default · --owner sofagent · --idempotency-key <input.task_id> · --domain <input.domain_id> · --json', () => {
  assert.deepEqual(
    rp1Calls[0].argv,
    ['task', 'ensure', '--tenant', 't-default', '--owner', 'sofagent', '--idempotency-key', 't-m2-rp-1', '--domain', DOM, '--json'],
    JSON.stringify(rp1Calls[0].argv)
  );
});
fs.rmSync(rpOrderLog, { force: true });
const rpTenant = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-tenant', domain_id: ' d9 ' }, { SOFAGENT_S1A_TENANT: 't1' });
const rpTenantBlank = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-tenant-blank' }, { SOFAGENT_S1A_TENANT: '   ' });
const rpTenantCalls = readOrder();
const rpTenantEnsure = rpTenantCalls[0].argv;
const rpTenantBlankEnsure = rpTenantCalls[2].argv;
await check('M2-RP2b ensure 四参（租户/域口径）：SOFAGENT_S1A_TENANT=t1 → --tenant t1；input.domain_id 两侧空白裁掉 → --domain d9；宿主租户纯空白回落 t-default', () => {
  assert.equal(rpTenant.allow, true, JSON.stringify(rpTenant));
  assert.equal(rpTenantEnsure[rpTenantEnsure.indexOf('--tenant') + 1], 't1', JSON.stringify(rpTenantEnsure));
  assert.equal(rpTenantEnsure[rpTenantEnsure.indexOf('--domain') + 1], 'd9', JSON.stringify(rpTenantEnsure));
  assert.equal(rpTenantBlankEnsure[rpTenantBlankEnsure.indexOf('--tenant') + 1], 't-default', JSON.stringify(rpTenantBlankEnsure));
});
await check('M2-RP3 返回 id 作 --task：gate run 的 --task = ensure 回执 id（≠ 桥方 input.task_id），其余参数原样', () => {
  const runArgv = rp1Calls[1].argv;
  assert.equal(runArgv[runArgv.indexOf('--task') + 1], FAKE_TASK_ID, JSON.stringify(runArgv));
  assert.notEqual(FAKE_TASK_ID, rpInput.task_id, 'ensure 回执 id 须与桥方 task_id 不同，才能证明 --task 取自回执');
  assert.equal(runArgv[runArgv.indexOf('--input') + 1], JSON.stringify(rpInput), '--input 仍为原 input');
  assert.equal(runArgv[runArgv.indexOf('--session') + 1], 'sess-rp-1');
  assert.equal(runArgv[runArgv.indexOf('--action') + 1], 'submit');
  assert.equal(runArgv[runArgv.indexOf('--actor') + 1], 'org:u1');
});
fs.rmSync(rpOrderLog, { force: true });
const rpFail2 = await rpGate(rpEnsureExit2Fake, { ...rpInput, task_id: 't-m2-rp-fail2' });
const rpFail2Calls = readOrder();
await check('M2-RP4 ensure 失败 fail-closed：task ensure 退 2 → GATE_UNAVAILABLE（allow:false · 不可重试 · 不回落 stub · 不回显子进程 stdout），gate run 一次都不调', () => {
  assert.equal(rpFail2.allow, false, JSON.stringify(rpFail2));
  assert.equal(rpFail2.code, 'GATE_UNAVAILABLE', JSON.stringify(rpFail2));
  assert.equal(rpFail2.retryable, false, JSON.stringify(rpFail2));
  assert.equal(rpFail2.reason, 's1a task ensure 失败（fail-closed，不可重试）', JSON.stringify(rpFail2));
  assert.equal(rpFail2.trace?.impl, 'cli', JSON.stringify(rpFail2));
  assert.ok(!JSON.stringify(rpFail2).includes('ensure-raw-stdout-must-not-leak'), '回执不得回显子进程 stdout 原文');
  assert.equal(rpFail2Calls.filter((c) => c.phase === 'run').length, 0, `gate run 不得被调：${JSON.stringify(rpFail2Calls)}`);
  assert.equal(rpFail2Calls.length, 1, JSON.stringify(rpFail2Calls));
});
fs.rmSync(rpOrderLog, { force: true });
const rpParseFails = [];
for (const [bin, task] of [[rpEnsureHalfFake, 't-m2-rp-half'], [rpEnsureBadIdFake, 't-m2-rp-badid'], [rpEnsureNoIdFake, 't-m2-rp-noid']]) {
  rpParseFails.push(await rpGate(bin, { ...rpInput, task_id: task }));
}
const rpSlowEnsure = await rpGate(rpEnsureSlowFake, { ...rpInput, task_id: 't-m2-rp-slow' }, {}, { timeoutMs: 300 });
const rpFailCalls = readOrder();
await check('M2-RP4b ensure 回执半截 JSON / 畸形 id / 缺 id / 超时 → 全部 GATE_UNAVAILABLE（fail-closed；回执畸形不可重试、超时 retryable:true 同 gate run 超时口径），gate run 零调用', () => {
  for (const r of rpParseFails) {
    assert.equal(r.allow, false, JSON.stringify(r));
    assert.equal(r.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
    assert.equal(r.retryable, false, JSON.stringify(r));
    assert.equal(r.reason, 's1a task ensure 回执不可解析（fail-closed，不可重试）', JSON.stringify(r));
  }
  assert.equal(rpSlowEnsure.allow, false, JSON.stringify(rpSlowEnsure));
  assert.equal(rpSlowEnsure.code, 'GATE_UNAVAILABLE', JSON.stringify(rpSlowEnsure));
  // R2-02：超时分支 retryable 须为 true（与 gate run 超时 UNAVAILABLE 默认值同口径；ensure 幂等可重试）
  assert.equal(rpSlowEnsure.retryable, true, JSON.stringify(rpSlowEnsure));
  assert.match(rpSlowEnsure.reason, /s1a task ensure 超时（>300ms）/, JSON.stringify(rpSlowEnsure));
  assert.equal(rpFailCalls.filter((c) => c.phase === 'run').length, 0, `gate run 不得被调：${JSON.stringify(rpFailCalls)}`);
});
fs.rmSync(rpOrderLog, { force: true });
const rpOverflow = await rpGate(rpEnsureOverflowFake, { ...rpInput, task_id: 't-m2-rp-overflow' });
const rpOverflowCalls = readOrder();
await check('M2-RP4c ensure stdout >4 MiB 溢出 → GATE_UNAVAILABLE「输出被截断」（allow:false · 不可重试 · fail-closed），gate run 零调用', () => {
  assert.equal(rpOverflow.allow, false, JSON.stringify(rpOverflow));
  assert.equal(rpOverflow.code, 'GATE_UNAVAILABLE', JSON.stringify(rpOverflow));
  assert.equal(rpOverflow.retryable, false, JSON.stringify(rpOverflow));
  assert.equal(rpOverflow.reason, 's1a task ensure 输出被截断（fail-closed，不可重试）', JSON.stringify(rpOverflow));
  assert.equal(rpOverflowCalls.filter((c) => c.phase === 'run').length, 0, `gate run 不得被调：${JSON.stringify(rpOverflowCalls)}`);
  assert.equal(rpOverflowCalls.filter((c) => c.phase === 'ensure').length, 1, JSON.stringify(rpOverflowCalls));
});
fs.rmSync(rpOrderLog, { force: true });
const rpMultiOk = await rpGate(rpEnsureMultiOkFake, { ...rpInput, task_id: 't-m2-rp-multi-ok' });
const rpMultiOkCalls = readOrder();
fs.rmSync(rpOrderLog, { force: true });
const rpMultiTailNoise = await rpGate(rpEnsureMultiTailNoiseFake, { ...rpInput, task_id: 't-m2-rp-multi-tail-noise' });
const rpMultiTailNoiseCalls = readOrder();
await check('M2-RP4d 多行 ensure stdout 两向对照：(a) 首行噪声+末个非空行合法 JSON+尾随空行 → GATE_ALLOW 且 gate run --task 取末行 id；(b) 首行合法 JSON+末行噪声 → 回执不可解析 fail-closed·gate run 零调用', () => {
  assert.equal(rpMultiOk.allow, true, JSON.stringify(rpMultiOk));
  assert.equal(rpMultiOk.code, 'GATE_ALLOW', JSON.stringify(rpMultiOk));
  assert.equal(rpMultiOkCalls.length, 2, JSON.stringify(rpMultiOkCalls));
  assert.deepEqual(rpMultiOkCalls.map((c) => c.argv.slice(0, 2)), [['task', 'ensure'], ['gate', 'run']], JSON.stringify(rpMultiOkCalls));
  const runArgv = rpMultiOkCalls[1].argv;
  assert.equal(runArgv[runArgv.indexOf('--task') + 1], RP_MULTI_TASK_ID, JSON.stringify(runArgv));
  assert.notEqual(RP_MULTI_TASK_ID, FAKE_TASK_ID, '多行正例的末行 id 须与缺省 ensure 回执 id 不同，才能证明取的是末行');
  assert.equal(rpMultiTailNoise.allow, false, JSON.stringify(rpMultiTailNoise));
  assert.equal(rpMultiTailNoise.code, 'GATE_UNAVAILABLE', JSON.stringify(rpMultiTailNoise));
  assert.equal(rpMultiTailNoise.retryable, false, JSON.stringify(rpMultiTailNoise));
  assert.equal(rpMultiTailNoise.reason, 's1a task ensure 回执不可解析（fail-closed，不可重试）', JSON.stringify(rpMultiTailNoise));
  assert.equal(rpMultiTailNoiseCalls.filter((c) => c.phase === 'run').length, 0, `gate run 不得被调：${JSON.stringify(rpMultiTailNoiseCalls)}`);
  assert.equal(rpMultiTailNoiseCalls.filter((c) => c.phase === 'ensure').length, 1, JSON.stringify(rpMultiTailNoiseCalls));
});
fs.rmSync(rpOrderLog, { force: true });
const rpUlidNegResults = [];
for (const [i, bin] of rpUlidNegFakes.entries()) {
  rpUlidNegResults.push(await rpGate(bin, { ...rpInput, task_id: `t-m2-rp-ulid-neg-${i}` }));
}
const rpUlidNegCalls = readOrder();
await check('M2-RP4e ULID 正则负例（末位 I/L/U/O 非 Crockford 字符集）：ensure 回执 id 含禁字 → 回执不可解析 fail-closed，gate run 零调用', () => {
  assert.equal(rpUlidNegResults.length, 4);
  for (const r of rpUlidNegResults) {
    assert.equal(r.allow, false, JSON.stringify(r));
    assert.equal(r.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
    assert.equal(r.retryable, false, JSON.stringify(r));
    assert.equal(r.reason, 's1a task ensure 回执不可解析（fail-closed，不可重试）', JSON.stringify(r));
  }
  assert.equal(rpUlidNegCalls.filter((c) => c.phase === 'run').length, 0, `gate run 不得被调：${JSON.stringify(rpUlidNegCalls)}`);
  assert.equal(rpUlidNegCalls.filter((c) => c.phase === 'ensure').length, 4, JSON.stringify(rpUlidNegCalls));
});
fs.rmSync(rpOrderLog, { force: true });
const rpDomFlag = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-domflag', domain_id: '-d' });
const rpDomFlagCalls = readOrder();
const rpDomNul = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-domnul', domain_id: 'd1\u0000x' });
const rpDomNulCalls = readOrder();
const rpTenFlag = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-tenantflag' }, { SOFAGENT_S1A_TENANT: '-t' });
const rpTenFlagCalls = readOrder();
await check('M2-RP4f domain_id 旗标形态 / 含 NUL → INVALID_ARG（结构化 fail-closed，不让 spawn 抛错）；SOFAGENT_S1A_TENANT 旗标形态 → GATE_UNAVAILABLE 不可重试；三者 ensure/gate run 旁路皆 0 次，回执不回显原值', () => {
  assert.equal(rpDomFlag.allow, false, JSON.stringify(rpDomFlag));
  assert.equal(rpDomFlag.code, 'INVALID_ARG', JSON.stringify(rpDomFlag));
  assert.equal(rpDomFlag.retryable, false, JSON.stringify(rpDomFlag));
  assert.equal(rpDomFlag.reason, 'domain_id 不得以 - 开头', JSON.stringify(rpDomFlag));
  assert.ok(!JSON.stringify(rpDomFlag).includes('-d'), `回执不得回显 domain_id 原值：${JSON.stringify(rpDomFlag)}`);
  assert.equal(rpDomFlagCalls.length, 0, `domain_id 旗标形态不得拉起 ensure/gate run：${JSON.stringify(rpDomFlagCalls)}`);

  assert.equal(rpDomNul.allow, false, JSON.stringify(rpDomNul));
  assert.equal(rpDomNul.code, 'INVALID_ARG', JSON.stringify(rpDomNul));
  assert.equal(rpDomNul.retryable, false, JSON.stringify(rpDomNul));
  assert.equal(rpDomNul.reason, 'domain_id 含非法字符（NUL）', JSON.stringify(rpDomNul));
  assert.ok(!JSON.stringify(rpDomNul).includes('d1\\u0000x'), `回执不得回显 domain_id 原值：${JSON.stringify(rpDomNul)}`);
  assert.equal(rpDomNulCalls.length, 0, `domain_id 含 NUL 不得拉起 ensure/gate run：${JSON.stringify(rpDomNulCalls)}`);

  assert.equal(rpTenFlag.allow, false, JSON.stringify(rpTenFlag));
  assert.equal(rpTenFlag.code, 'GATE_UNAVAILABLE', JSON.stringify(rpTenFlag));
  assert.equal(rpTenFlag.retryable, false, JSON.stringify(rpTenFlag));
  assert.equal(rpTenFlag.reason, 'SOFAGENT_S1A_TENANT 非法（不得以 - 开头或含 NUL）', JSON.stringify(rpTenFlag));
  assert.ok(!JSON.stringify(rpTenFlag).includes('-t'), `回执不得回显 tenant 原值：${JSON.stringify(rpTenFlag)}`);
  assert.equal(rpTenFlagCalls.length, 0, `tenant 旗标形态不得拉起 ensure/gate run：${JSON.stringify(rpTenFlagCalls)}`);
});
fs.rmSync(rpOrderLog, { force: true });
const rpGuardSess = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-guard-sess', dsh_session_id: '-x' });
const rpGuardSessCalls = readOrder();
const rpGuardTask = await rpGate(rpOrderFake, { ...rpInput, task_id: '-y' });
const rpGuardTaskCalls = readOrder();
await check('M2-RP4g 先校验后 ensure 序：dsh_session_id="-x" / task_id="-y" → INVALID_ARG，旁路日志 ensure 与 gate run 皆 0 次（非法入参不得先建行）', () => {
  assert.equal(rpGuardSess.allow, false, JSON.stringify(rpGuardSess));
  assert.equal(rpGuardSess.code, 'INVALID_ARG', JSON.stringify(rpGuardSess));
  assert.equal(rpGuardSess.reason, 'dsh_session_id 不得以 - 开头', JSON.stringify(rpGuardSess));
  assert.equal(rpGuardSessCalls.length, 0, `非法 dsh_session_id 不得拉起 ensure（先校验后 ensure）：${JSON.stringify(rpGuardSessCalls)}`);
  assert.equal(rpGuardTask.allow, false, JSON.stringify(rpGuardTask));
  assert.equal(rpGuardTask.code, 'INVALID_ARG', JSON.stringify(rpGuardTask));
  assert.equal(rpGuardTask.reason, 'task_id 不得以 - 开头', JSON.stringify(rpGuardTask));
  assert.equal(rpGuardTaskCalls.length, 0, `非法 task_id 不得拉起 ensure（先校验后 ensure）：${JSON.stringify(rpGuardTaskCalls)}`);
});
fs.rmSync(rpOrderLog, { force: true });
const rpNoDom = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-nodom', domain_id: undefined });
const rpBlankDom = await rpGate(rpOrderFake, { ...rpInput, task_id: 't-m2-rp-blankdom', domain_id: '   ' });
await check('M2-RP5 缺 domain_id：input 无 domain_id / 纯空白 → GATE_UNAVAILABLE（fail-closed），不进 argv（ensure 零调用）', () => {
  for (const r of [rpNoDom, rpBlankDom]) {
    assert.equal(r.allow, false, JSON.stringify(r));
    assert.equal(r.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
    assert.equal(r.retryable, false, JSON.stringify(r));
    assert.equal(r.reason, '缺 domain_id：s1a task ensure 的 --domain 必填', JSON.stringify(r));
  }
  assert.equal(readOrder().length, 0, `缺 domain_id 时不得拉起任何子进程（version 探测除外）：${JSON.stringify(readOrder())}`);
});
fs.rmSync(envSidecar, { force: true });
const rpRemoteVals = {
  S1A_M3_AUTHORIZED: 'remote-tier-allow-must-pass',
  S1A_DECIDER_KEY: 'decider-key-must-pass-123',
  S1A_DECIDER_URL: 'http://127.0.0.1:8711/decide',
  S1A_DECIDER_MODEL: 'Intern-Decision-4B',
};
const rpRemote = await rpGate(fakeEnvProbe, { ...rpInput, task_id: 't-m2-rp-remote' }, rpRemoteVals);
const sidecarRemote = fs.existsSync(envSidecar) ? readSidecar() : null;
await check('M2-RP6 remote 四键 extra：宿主 S1A_M3_AUTHORIZED / S1A_DECIDER_KEY / S1A_DECIDER_URL / S1A_DECIDER_MODEL 设值 → s1a 子进程 env 原样可见（childEnv(extra) 显式递），回执不回显值', () => {
  assert.ok(sidecarRemote, 'sidecar 未落：探测子进程未跑到 --version 分支');
  assert.equal(sidecarRemote.m3, rpRemoteVals.S1A_M3_AUTHORIZED, JSON.stringify(sidecarRemote));
  assert.equal(sidecarRemote.dk, rpRemoteVals.S1A_DECIDER_KEY, JSON.stringify(sidecarRemote));
  assert.equal(sidecarRemote.du, rpRemoteVals.S1A_DECIDER_URL, JSON.stringify(sidecarRemote));
  assert.equal(sidecarRemote.md, rpRemoteVals.S1A_DECIDER_MODEL, JSON.stringify(sidecarRemote));
  assert.equal(sidecarRemote.m3In, true);
  assert.equal(sidecarRemote.dkIn, true);
  assert.equal(sidecarRemote.duIn, true);
  assert.equal(sidecarRemote.mdIn, true);
  assert.equal(rpRemote.allow, true, JSON.stringify(rpRemote));
  assert.ok(!JSON.stringify(rpRemote).includes(rpRemoteVals.S1A_DECIDER_KEY), '回执不得回显 remote 四键值');
});
fs.rmSync(envSidecar, { force: true });
const rpRemoteEmpty = await rpGate(fakeEnvProbe, { ...rpInput, task_id: 't-m2-rp-remote-empty' }, {
  S1A_M3_AUTHORIZED: '',
  S1A_DECIDER_KEY: '   ',
  S1A_DECIDER_URL: '',
  S1A_DECIDER_MODEL: '   ',
});
const sidecarRemoteEmpty = fs.existsSync(envSidecar) ? readSidecar() : null;
await check('M2-RP6b remote 四键空串/纯空白视同未配置：子进程 env 无该键（值 null · in === false）——与白名单路径同口径', () => {
  assert.ok(sidecarRemoteEmpty, 'sidecar 未落：探测子进程未跑到 --version 分支');
  for (const [k, inK] of [['m3', 'm3In'], ['dk', 'dkIn'], ['du', 'duIn'], ['md', 'mdIn']]) {
    assert.equal(sidecarRemoteEmpty[k], null, `${k}: ${JSON.stringify(sidecarRemoteEmpty)}`);
    assert.equal(sidecarRemoteEmpty[inK], false, `${inK}: ${JSON.stringify(sidecarRemoteEmpty)}`);
  }
});
// S-4（RP-15 M5 R2）：桥方对 S1A_DECIDER_MODEL 加形态闸 [A-Za-z0-9_.:-]{1,128}——含换行 / 控制字符 / 超长 / 空格的值
//   视同未配置（不递给子进程），其余三键不受影响；日志只点名键名不回显值。
fs.rmSync(envSidecar, { force: true });
const rpModelBadVals = [
  ['含换行', 'Intern-Decision-4B\nX-Injected: 1'],
  ['含空格', 'Intern Decision'],
  ['含斜杠', 'org/model'],
  ['超长 129', 'm'.repeat(129)],
];
const rpModelBadResults = [];
for (const [why, badModel] of rpModelBadVals) {
  fs.rmSync(envSidecar, { force: true });
  const r = await rpGate(fakeEnvProbe, { ...rpInput, task_id: `t-m2-rp-model-bad-${why.length}` }, {
    ...rpRemoteVals, S1A_DECIDER_MODEL: badModel,
  });
  const sc = fs.existsSync(envSidecar) ? readSidecar() : null;
  rpModelBadResults.push({ why, r, sc });
}
await check('M2-RP6d S1A_DECIDER_MODEL 形态闸：含换行 / 空格 / 斜杠 / 超长 129 → 子进程 env 无 S1A_DECIDER_MODEL（视同未配置），其余三键照常透传，回执不回显值', () => {
  for (const { why, r, sc } of rpModelBadResults) {
    assert.ok(sc, `${why}: sidecar 未落`);
    assert.equal(sc.md, null, `${why}: S1A_DECIDER_MODEL 不得递给子进程，实得 ${JSON.stringify(sc.md)}`);
    assert.equal(sc.mdIn, false, `${why}: 'S1A_DECIDER_MODEL' in env 须为 false`);
    assert.equal(sc.m3, rpRemoteVals.S1A_M3_AUTHORIZED, `${why}: S1A_M3_AUTHORIZED 不受形态闸影响`);
    assert.equal(sc.dk, rpRemoteVals.S1A_DECIDER_KEY, `${why}: S1A_DECIDER_KEY 不受形态闸影响`);
    assert.equal(sc.du, rpRemoteVals.S1A_DECIDER_URL, `${why}: S1A_DECIDER_URL 不受形态闸影响`);
    assert.equal(r.allow, true, `${why}: 其余配置齐备时闸只剥 MODEL 不拦门，实得 ${JSON.stringify(r)}`);
    assert.ok(!JSON.stringify(r).includes('X-Injected'), `${why}: 回执不得回显坏值`);
  }
});
const rpModelGoodResults = [];
for (const goodModel of ['Intern-Decision-4B', 'org.model:v2.1', 'm'.repeat(128)]) {
  fs.rmSync(envSidecar, { force: true });
  const r = await rpGate(fakeEnvProbe, { ...rpInput, task_id: `t-m2-rp-model-good-${rpModelGoodResults.length}` }, {
    ...rpRemoteVals, S1A_DECIDER_MODEL: goodModel,
  });
  rpModelGoodResults.push({ goodModel, r, sc: fs.existsSync(envSidecar) ? readSidecar() : null });
}
await check('M2-RP6e S1A_DECIDER_MODEL 形态闸边界：合法值（含 `.` / `:` / `-` / 128 字符整）照常透传到子进程', () => {
  for (const { goodModel, r, sc } of rpModelGoodResults) {
    assert.ok(sc, `合法值 ${goodModel.length} 字符：sidecar 未落`);
    assert.equal(sc.md, goodModel, `合法值须原样透传：${JSON.stringify(sc.md)}`);
    assert.equal(sc.mdIn, true);
    assert.equal(r.allow, true, JSON.stringify(r));
  }
});
await check('M2-RP6c 共享白名单 CHILD_ENV_KEYS 本体不含 remote 四键（只在 gateCli 的 extra 里逐次构造）', () => {
  const src = fs.readFileSync(path.join(REPO, 'apps', 'bridge', 'src', 'ports.mjs'), 'utf8');
  const m = src.match(/const CHILD_ENV_KEYS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(m, '未找到 CHILD_ENV_KEYS 定义');
  for (const k of ['S1A_M3_AUTHORIZED', 'S1A_DECIDER_KEY', 'S1A_DECIDER_URL', 'S1A_DECIDER_MODEL']) {
    assert.ok(!m[1].includes(k), `CHILD_ENV_KEYS 不得含 ${k}（在 extra 里递，不入共享白名单）`);
  }
});

// ── S-5（M2 S2 建议）：childEnv 白名单路径跳过空串——宿主空串白名单键时子进程 env 中该键 undefined ──
//   空串原样透传时 s1a 侧解读不一（index.js 当 self / chain.js 当 stub）；改后子进程只见「有值 / 无键」两态。
//   R1-01 起 S1A_GATE_PROVIDER 空/纯空白/stub 在桥侧即 fail-closed（下方独立断言）；
//   空串跳过用例改由 S1A_DECIDER_WEIGHTS='' 承载（同属白名单路径，空串同样须被跳过）。
let sidecarS5 = null;
let gateS5 = null;
let portsS5 = null;
const savedS5Env = {};
for (const k of ['SOFAGENT_GATE_IMPL', 'S1A_GATE_PROVIDER', 'S1A_DECIDER_CMD', 'S1A_DECIDER_WEIGHTS', 'SOFAGENT_S1A_BIN', 'SOFAGENT_S1A_HOME', 'SOFAGENT_S1A_CRITERIA']) savedS5Env[k] = process.env[k];
try {
  fs.rmSync(envSidecar, { force: true });
  process.env.SOFAGENT_GATE_IMPL = 'cli';
  process.env.S1A_GATE_PROVIDER = 'self';
  process.env.S1A_DECIDER_CMD = '/bin/true';
  process.env.S1A_DECIDER_WEIGHTS = '';
  process.env.SOFAGENT_S1A_BIN = fakeEnvProbe;
  process.env.SOFAGENT_S1A_HOME = tmp;
  process.env.SOFAGENT_S1A_CRITERIA = path.join(tmp, 'criteria');
  // ports.gate 在模块加载时按 SOFAGENT_GATE_IMPL 解析；--version 探测结果按模块缓存（cliProbe），
  // B3 已探过一次就不再拉子进程——故 env 设好后再另 import 一份让它重探
  portsS5 = await import('../src/ports.mjs?env-empty');
  gateS5 = await portsS5.ports.gate.check({ task_id: 't-m15-env', dsh_session_id: 'sess-m15-env', domain_id: DOM }, { timeoutMs: 30000 });
  sidecarS5 = fs.existsSync(envSidecar) ? readSidecar() : null;
} finally {
  for (const k of Object.keys(savedS5Env)) {
    if (savedS5Env[k] === undefined) delete process.env[k];
    else process.env[k] = savedS5Env[k];
  }
}
await check('S-5：宿主 S1A_DECIDER_WEIGHTS=\'\' 时子进程 env 中该键 undefined（空串视同未配置）· 非空键照常透传', () => {
  assert.ok(sidecarS5, 'sidecar 未落：探测子进程未跑到 --version 分支');
  assert.equal(sidecarS5.w, null, `S1A_DECIDER_WEIGHTS 不应出现在子进程 env：${JSON.stringify(sidecarS5)}`);
  assert.equal(sidecarS5.pIn, true, JSON.stringify(sidecarS5));
  assert.equal(sidecarS5.p, 'self', '非空的 S1A_GATE_PROVIDER 应照常透传');
  assert.equal(sidecarS5.c, '/bin/true', '非空的 S1A_DECIDER_CMD 应照常透传');
});
await check('R1-01/R2-01/L15：宿主 S1A_GATE_PROVIDER 空/纯空白/stub/链式（逗号）/路径穿越（斜杠 · ..）/无斜杠点号（.js · .. · .）→ gateCli 缺配置 GATE_UNAVAILABLE（不回落 stub · 不可重试 · 零子进程）', async () => {
  const l15Keys = ['SOFAGENT_GATE_IMPL', 'S1A_GATE_PROVIDER', 'SOFAGENT_S1A_BIN', 'SOFAGENT_S1A_HOME', 'SOFAGENT_S1A_CRITERIA'];
  const saved = {};
  for (const k of l15Keys) saved[k] = process.env[k];
  try {
    // 设有效 gate env 再判 provider：否则 gateCli 在 `!bin` 短路，reason 恒「缺配置」，旧守卫也测不出来。
    process.env.SOFAGENT_GATE_IMPL = 'cli';
    process.env.SOFAGENT_S1A_BIN = fakeEnvProbe;
    process.env.SOFAGENT_S1A_HOME = tmp;
    process.env.SOFAGENT_S1A_CRITERIA = path.join(tmp, 'criteria');
    for (const bad of ['', '   ', 'stub', 'stub,', 'stub,self', 'self,stub', 'SELF',
      'deepseek/../x.js', 'moark/../x', 'deepseekx/', 'self/x', 'qwen/../y.js',
      'moark.js', 'deepseek.js', 'x.js', 'moark..', 'deepseek.']) {
      process.env.S1A_GATE_PROVIDER = bad;
      fs.rmSync(envSidecar, { force: true });
      const r = await portsS5.ports.gate.check({ task_id: 't-m15-env', dsh_session_id: 'sess-m15-env', domain_id: DOM }, { timeoutMs: 5000 });
      assert.equal(r.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
      assert.equal(r.retryable, false, JSON.stringify(r));
      assert.match(r.reason, /缺配置/);
      assert.ok(!('trace' in r) || r.trace?.impl !== 'stub', '不得回落 stub');
      assert.equal(fs.existsSync(envSidecar), false, `非法 provider ${JSON.stringify(bad)} 不得拉起子进程（零调用，sidecar 不得落）`);
    }
  } finally {
    for (const k of l15Keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
await check('S-5 附：SOFAGENT_S1A_BIN=\'\' 时 gateCli 仍走「缺配置」分支（.trim() 已兜，不回落 stub）', async () => {
  const saved = process.env.SOFAGENT_S1A_BIN;
  process.env.SOFAGENT_S1A_BIN = '   ';
  try {
    const r = await portsS5.ports.gate.check({ task_id: 't-m15-env' }, { timeoutMs: 5000 });
    assert.equal(portsS5.ports.gate.name, 'cli', 'portsS5 应解析为 cli 实现');
    assert.equal(r.allow, false, JSON.stringify(r));
    assert.equal(r.code, 'GATE_UNAVAILABLE', JSON.stringify(r));
    assert.match(r.reason, /缺配置/);
    assert.ok(!('trace' in r) || r.trace?.impl !== 'stub', '不得回落 stub');
  } finally {
    if (saved === undefined) delete process.env.SOFAGENT_S1A_BIN;
    else process.env.SOFAGENT_S1A_BIN = saved;
  }
});

// 判据 2 的 HTTP 面：起一个 cli 门控的子服务，对 /v1/handoff 发合法交接 → 503
const serverScript = path.join(tmp, 'server.mjs');
fs.writeFileSync(
  serverScript,
  `import { openDb } from ${JSON.stringify(LIB)};
import { loadOntology } from ${JSON.stringify(path.join(REPO, 'apps/bridge/src/ontology.mjs'))};
import { createConsoleServer } from ${JSON.stringify(path.join(REPO, 'apps/console/src/server.mjs'))};
const [dbFile, ontoFile] = process.argv.slice(2);
const db = openDb(dbFile);
const server = createConsoleServer({ db, ontology: loadOntology(ontoFile) });
server.listen(0, '127.0.0.1', () => console.log('PORT=' + server.address().port));
`
);
const token = issueToken(db, { im_source: 'manual', im_userid: 'u1' });
assert.equal(token.ok, true);

const child = spawn(process.execPath, [serverScript, dbFile, ONTO_SRC], {
  env: { ...process.env, ...cliEnv(path.join(tmp, 'no-such-s1a.js')), SOFAGENT_TOKEN_SECRET: 'm15-test-secret' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const port = await new Promise((resolve, reject) => {
  let settled = false;
  let buf = '';
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    child.kill('SIGKILL');
    reject(new Error('子服务 5s 未起'));
  }, 5000);
  const done = (p) => { if (settled) return; settled = true; clearTimeout(timer); resolve(p); };
  const failed = (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); };
  // 累积 stdout 再正则匹配：PORT 行可能跨 data 分片到达，不能只在单块里匹配
  child.stdout.on('data', (d) => {
    buf += String(d);
    const m = buf.match(/PORT=(\d+)/);
    if (m) done(Number(m[1]));
  });
  child.on('error', failed);
  child.on('exit', (code) => failed(new Error(`子服务提前退出 rc=${code}`)));
});
const httpRes = await fetch(`http://127.0.0.1:${port}/v1/handoff`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ ...submitArgs('m15-http'), task_id: 't-m15-http' }),
});
const httpBody = await httpRes.json();
child.kill('SIGKILL');
await check('HTTP /v1/handoff 在门控不可达时 → 503 GATE_UNAVAILABLE', () => {
  assert.equal(httpRes.status, 503, `实得 ${httpRes.status} ${JSON.stringify(httpBody)}`);
  assert.equal(httpBody.error.code, 'GATE_UNAVAILABLE');
});

// N-D 复测：门控接真后，读/写口径分叉能否不经手改 handoff_record 就到达
const readB = await import('../src/lib.mjs').then((m) => m.getObject(db, ontology, ctxBot('t-m15-b'), { object_ref: 'm15-b' }));
await check('N-D 复测：读侧仍给 submit（available_actions），写侧被门控 GATE_DENY 拒 —— 分叉可达且不靠改库', () => {
  assert.ok(readB.available_actions.some((a) => a.action_id === 'submit'), JSON.stringify(readB.available_actions));
  assert.equal(rVeto.error.code, 'GATE_DENY');
});

// ── 判据 3：判定件调用留痕（1 次 + provider 名）────────────────────────
console.log('\n判据 3 · 判定件留痕');
const rStub = await handoff(db, ontology, ctxBot('t-m15-c'), submitArgs('m15-c'));
await check('stub 实现：回执带 gate_trace（impl=stub · provider=stub · calls=1）', () => {
  assert.equal(rStub.ok, true, JSON.stringify(rStub));
  assert.deepEqual({ ...rStub.gate_trace }, { impl: 'stub', provider: 'stub', calls: 1 });
});
const rCli = runProbeSafe(cliEnv(fakePass), ctxBot('t-m15-d'), submitArgs('m15-d'));
await check('cli 实现：calls=1 且 provider 取自 s1a 回执（provider=fake-decider）', () => {
  assert.equal(rCli.ok, true, JSON.stringify(rCli));
  assert.equal(rCli.gate_trace.calls, 1);
  assert.equal(rCli.gate_trace.impl, 'cli');
  assert.equal(rCli.gate_trace.provider, 'fake-decider');
});

// ── L4：同 task 同 version 二次 submit 建待签撞 approval UNIQUE → STATE_CONFLICT（非 500 非 throw）──
// 两个版本均为 0 的对象挂同一 task，先后 submit（to u1）：第一跳建出 version_before=1 的待签，
// 第二跳再撞同一 (task, version_before=1, sign) 唯一键——须回 409 口径的 STATE_CONFLICT 并整事务回滚。
console.log('\nL4 · 同 task 同 version 二次建待签');
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-l4a','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}'),
         ('m15-l4b','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}')`);
const l4ApBefore = db.prepare("SELECT COUNT(*) AS n FROM approval WHERE target_id = 't-m15-l4'").get().n;
const l4HrBefore = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
const rL4First = await handoff(db, ontology, ctxBot('t-m15-l4'), submitArgs('m15-l4a'));
const l4HrAfterFirst = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
let rL4Second = null;
let l4Threw = null;
try {
  rL4Second = await handoff(db, ontology, ctxBot('t-m15-l4'), submitArgs('m15-l4b'));
} catch (e) {
  l4Threw = e;
}
await check('L4：同 task 同 version 二次 submit 建待签 → STATE_CONFLICT（retryable=false · 不抛 500），且对象版本/状态与 handoff_record 不落半条账', () => {
  assert.equal(rL4First.ok, true, JSON.stringify(rL4First));
  assert.equal(l4ApBefore, 0, `夹具前置：t-m15-l4 不应已有待签（实得 ${l4ApBefore}）`);
  assert.equal(l4Threw, null, `第二次提交不得抛异常（不得 500）：${l4Threw && l4Threw.message}`);
  assert.equal(rL4Second.ok, false, JSON.stringify(rL4Second));
  assert.equal(rL4Second.error.code, 'STATE_CONFLICT', JSON.stringify(rL4Second));
  assert.equal(rL4Second.error.retryable, false, JSON.stringify(rL4Second));
  assert.equal(rL4Second.error.message, '同版本待签已存在（同 task 同 version 不可重复建待签）', JSON.stringify(rL4Second));
  const apRows = db.prepare("SELECT COUNT(*) AS n FROM approval WHERE target_id = 't-m15-l4'").get().n;
  const hrRows = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
  assert.equal(apRows, 1, `待签应恰 1 条（第二次撞 UNIQUE 回滚）：${apRows}`);
  assert.equal(hrRows, l4HrAfterFirst, `第二次失败不得多落 handoff_record：${l4HrAfterFirst} → ${hrRows}`);
  assert.equal(l4HrAfterFirst, l4HrBefore + 1, `第一次成功应恰落 1 条 handoff_record：${l4HrBefore} → ${l4HrAfterFirst}`);
  const l4b = db.prepare("SELECT version, state, holder_kind, holder_ref FROM object_state WHERE object_ref = 'm15-l4b'").get();
  assert.deepEqual({ ...l4b }, { version: 0, state: 'assigned', holder_kind: 'bot', holder_ref: 'b.triage' }, JSON.stringify(l4b));
});

// ── L4 阴性：非 UNIQUE 约束错误（触发器 RAISE(ABORT)）必须原样 rethrow，不得被误收成 STATE_CONFLICT ──
//   两种触发文案：(a) 'boom'（普通非 UNIQUE 约束错误）；(b) 'UNIQUE constraint failed: approval.spoofed'
//   （伪造 UNIQUE 消息——旧宽谓词 `/UNIQUE constraint failed/` 会误吞成 409）。两路都须抛错、整事务回滚、无半条账。
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-l4n','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}')`);
const l4nHrBefore = db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n;
const l4nOutcomes = [];
try {
  for (const msg of ['boom', 'UNIQUE constraint failed: approval.spoofed']) {
    db.exec('DROP TRIGGER IF EXISTS trg_m15_l4n');
    db.exec(`CREATE TRIGGER trg_m15_l4n BEFORE INSERT ON approval WHEN NEW.target_id = 't-m15-l4n'
      BEGIN SELECT RAISE(ABORT, '${msg}'); END`);
    let ret;
    let thrown = null;
    try {
      ret = await handoff(db, ontology, ctxBot('t-m15-l4n'), submitArgs('m15-l4n'));
    } catch (e) {
      thrown = e;
    }
    l4nOutcomes.push({
      msg,
      ret,
      thrown,
      ap: db.prepare("SELECT COUNT(*) AS n FROM approval WHERE target_id = 't-m15-l4n'").get().n,
      hr: db.prepare('SELECT COUNT(*) AS n FROM handoff_record').get().n,
      obj: { ...db.prepare("SELECT version, state, holder_kind, holder_ref FROM object_state WHERE object_ref = 'm15-l4n'").get() },
      tx: db.isTransaction,
    });
  }
} finally {
  db.exec('DROP TRIGGER IF EXISTS trg_m15_l4n');
}
await check('L4 阴性：非 UNIQUE 约束错误（触发器 RAISE(ABORT)，含伪造 UNIQUE 文案）→ handoff 必抛错（不是 STATE_CONFLICT），事务回滚、无半条账', () => {
  assert.equal(l4nOutcomes.length, 2, JSON.stringify(l4nOutcomes.map((o) => o.msg)));
  for (const o of l4nOutcomes) {
    assert.equal(o.ret, undefined, `不得返回回执（须抛）：${JSON.stringify(o.ret)}`);
    assert.ok(o.thrown instanceof Error, `须抛错：${o.msg}`);
    assert.ok(String(o.thrown.message).includes(o.msg), `错误须带原约束文案：${o.thrown.message}`);
    assert.notEqual(o.thrown?.code, 'STATE_CONFLICT', `不得被误收成 STATE_CONFLICT：${o.thrown?.code}`);
    assert.equal(o.ap, 0, `approval 不得落半条：${o.ap}`);
    assert.equal(o.hr, l4nHrBefore, `handoff_record 不得多落：${l4nHrBefore} → ${o.hr}`);
    assert.deepEqual(o.obj, { version: 0, state: 'assigned', holder_kind: 'bot', holder_ref: 'b.triage' }, JSON.stringify(o.obj));
    assert.equal(o.tx, false, '事务须已回滚（db.isTransaction=false）');
  }
  assert.equal(db.isTransaction, false, '测后连接不得残留事务');
});

// ── 带锚 handoff 首跳须把会话锚传给判定件 ──────────────────────────
// 缺口（乙版真跑暴露）：handoff 把 gate 入参的 dsh_session_id 写成 sessionOfTask(task_id)，
// 而 task_link 要到落账段才写 ⇒ 首跳查表必 null ⇒ judgments.session_id='none'。
// 修法：入参优先取 ctx.dsh_session_id，无锚再回落查表。守门用假 s1a 把 --session 落文件。
console.log('\n带锚 handoff · 会话锚传给判定件');
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-g','${DOM}','tech-dev','assigned',0,'org','u1','${T}')`);
const rAnchor = runProbeSafe(cliEnv(fakeRecorder), { ...ctxOrg('t-m15-g'), dsh_session_id: 'sess-m15-g' }, {
  ...submitArgs('m15-g'),
  to: 'u1',
});
await check('带锚 handoff：判定件收到 --session=锚（不是 none）· task_link 落行', () => {
  assert.equal(rAnchor.ok, true, JSON.stringify(rAnchor));
  const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1, `期望 1 次调用，实得 ${lines.length}`);
  assert.equal(lines[0].session, 'sess-m15-g', JSON.stringify(lines[0]));
  assert.equal(lines[0].input.dsh_session_id, 'sess-m15-g', '--input JSON 里也要带锚');
  assert.equal(lines[0].input.action_id, 'submit');
  assert.equal(
    db.prepare("SELECT task_id FROM task_link WHERE dsh_session_id = 'sess-m15-g'").get()?.task_id,
    't-m15-g'
  );
});
// 阳性对照的反面：无锚 handoff 不得伪造锚，仍回 'none'（回落查表也得 null）。
// 用独立件 m15-i：m15-d 已在判据 3 被提签到 v1，复用会撞版本。
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-i','${DOM}','tech-dev','assigned',0,'org','u1','${T}')`);
const rNoAnchor = runProbeSafe(cliEnv(fakeRecorder), ctxOrg('t-m15-i'), submitArgs('m15-i'));
await check('无锚 handoff：判定件收到 --session=none（不造锚）', () => {
  assert.equal(rNoAnchor.ok, true, JSON.stringify(rNoAnchor));
  const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].session, 'none', JSON.stringify(lines[1]));
  assert.equal(lines[1].input.dsh_session_id, null, JSON.stringify(lines[1]));
});

// ── 退回跳也进判据（c-reject.json 让 reject 不再 pass-through）──────
// 真 s1a 可达就真跑一次 reject 跳查 judgments；不可达时用 fake 守「input 带了 reject 的 action_id」。
// 两种形态都不碰 s1a / loader / split 的代码。件 m15-j 走完整两跳：带锚提签 → 退回。
// 真 s1a 段须两件同时就位：SOFAGENT_S1A_BIN（或默认 bin 路径）存在 + SOFAGENT_S1A_TASK_WRITER 指向
// 兄弟仓 `src/task-writer.js`（本仓不写死兄弟仓源码路径，运行时按 env 注入）；任一缺即走 fake 段并打印 skip，不红。
console.log('\n退回跳进判据');
const S1A_BIN = process.env.SOFAGENT_S1A_BIN ?? path.join(REPO, '..', 'sofagent-s1a', 'bin', 's1a.js');
const S1A_TASK_WRITER = process.env.SOFAGENT_S1A_TASK_WRITER ?? '';
const s1aReady = fs.existsSync(S1A_BIN);
const s1aWriterReady = s1aReady && S1A_TASK_WRITER !== '' && fs.existsSync(S1A_TASK_WRITER);
if (s1aReady && !s1aWriterReady) console.log('skip: SOFAGENT_S1A_TASK_WRITER 未设');
const rejectBin = s1aWriterReady ? S1A_BIN : fakeRecorder;
let s1aHome = null;
let s1aPreId = null;
if (s1aWriterReady) {
  // 独立 s1a 库：探针一律指 /tmp（禁裸跑 migrate，会在仓根建 .s1a/）
  s1aHome = path.join(tmp, 's1a-home');
  fs.mkdirSync(s1aHome, { recursive: true });
  const s1aEnv = { ...process.env, S1A_HOME: s1aHome, S1A_CRITERIA_DIR: path.join(tmp, 'criteria') };
  execFileSync(process.execPath, [S1A_BIN, 'migrate'], { env: s1aEnv, stdio: 'ignore' });
  // RP-15 M2（先建后判）：gate run 的 --task 现在是 `task ensure` 回执里的 26 位 ULID，而非桥方 task_id 串。
  // 预落任务须与桥方 ensure 同 (tenant, owner, idempotency_key) 三元组才命中同一行：本段给两跳 env 设
  // SOFAGENT_S1A_TENANT='t1'、owner 用桥方固定值 'sofagent'、幂等键 = 桥方 task_id 't-m15-j'；不再塞
  // id:'t-m15-j'（非 ULID 形态），由 task-writer 生成 ULID。若桥方没调 ensure，gate run --task 会收到
  // 不在册的 't-m15-j' 直接失败——本段同时成了「先 ensure 再 run」的真库实证。
  const s1aTenant = 't1';
  const s1aOwner = 'sofagent';
  const { createTask } = await import(S1A_TASK_WRITER);
  const created = createTask({ env: s1aEnv, tenantId: s1aTenant, idempotencyKey: 't-m15-j', domain: DOM, owner: s1aOwner, payloadDigest: 'd', triggerId: 'manual' });
  assert.equal(created.inserted, true, 's1a 预落 t-m15-j 失败');
  assert.match(created.id, /^[0-9A-HJKMNP-TV-Z]{26}$/, `s1a 预落 id 须为 26 位 ULID：${created.id}`);
  s1aPreId = created.id;
}
db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
  VALUES ('m15-j','${DOM}','tech-dev','assigned',0,'org','u1','${T}')`);
// 第一跳：带锚提签（走 cli 门控，s1a 侧 judgments 落 c-submit 行；fake 侧 argv 落文件）
const rSubmitJ = runProbeSafe(cliEnv(rejectBin, s1aHome ? { SOFAGENT_S1A_HOME: s1aHome, SOFAGENT_S1A_TENANT: 't1' } : {}), { ...ctxOrg('t-m15-j'), dsh_session_id: 'sess-m15-j' }, {
  ...submitArgs('m15-j'),
  to: 'u1',
});
assert.equal(rSubmitJ.ok, true, JSON.stringify(rSubmitJ));
// 第二跳：u1 自己退回（expected_version=1）
const rRejectJ = runProbeSafe(cliEnv(rejectBin, s1aHome ? { SOFAGENT_S1A_HOME: s1aHome, SOFAGENT_S1A_TENANT: 't1' } : {}), { ...ctxOrg('t-m15-j'), dsh_session_id: 'sess-m15-j' }, {
  object_ref: 'm15-j',
  action_id: 'reject',
  to: 'prev',
  verdict: 'reject',
  reason_code: 'MISSING_DOC',
  expected_version: 1,
  summary: '缺检测报告原件',
});
if (s1aWriterReady) {
  await check('真 s1a：退回跳命中 c-reject · judgments 落行 · session_id=锚（按 idempotency_key 联表 · task_id 为 ensure 回执 ULID）', () => {
    assert.equal(rRejectJ.ok, true, JSON.stringify(rRejectJ));
    assert.equal(rRejectJ.gate_trace.impl, 'cli');
    const s1aDb = new DatabaseSync(path.join(s1aHome, 's1a.db'), { readOnly: true });
    try {
      const taskRow = s1aDb.prepare("SELECT id, idempotency_key FROM tasks WHERE tenant_id = 't1' AND owner = 'sofagent' AND idempotency_key = 't-m15-j'").get();
      assert.ok(taskRow, 'tasks 表应存在 idempotency_key=t-m15-j 的行（先 ensure 建档 / 幂等命中）');
      assert.match(taskRow.id, /^[0-9A-HJKMNP-TV-Z]{26}$/, `tasks.id 须为 26 位 ULID：${taskRow.id}`);
      assert.equal(taskRow.id, s1aPreId, 'ensure 幂等命中应返回预落那行 id（不重复建行）');
      assert.equal(s1aDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE idempotency_key = 't-m15-j'").get().n, 1, '幂等键 t-m15-j 不得建出多行');
      const rows = s1aDb.prepare(
        "SELECT j.session_id, j.criterion_id, j.action_ref FROM judgments j JOIN tasks t ON t.id = j.task_id WHERE t.idempotency_key = 't-m15-j' ORDER BY j.ts"
      ).all();
      assert.equal(rows.length, 2, JSON.stringify(rows));
      assert.deepEqual(rows.map((r) => r.criterion_id), ['c-submit', 'c-reject'], JSON.stringify(rows));
      assert.equal(rows[1].session_id, 'sess-m15-j', JSON.stringify(rows[1]));
      assert.equal(rows[1].action_ref, 'reject');
    } finally {
      s1aDb.close();
    }
  });
} else {
  await check('s1a 未装（fake 守）：退回跳 input 带 action_id=reject · --session=锚', () => {
    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const last = lines.at(-1);
    assert.equal(last.input.action_id, 'reject', JSON.stringify(last));
    assert.equal(last.input.verdict, 'reject');
    assert.equal(last.session, 'sess-m15-j');
  });
}

// ── 判据 1（夹具级）：sign 后 seal 落链 ──────────────────────────────
console.log('\n判据 1 · 夹具级 seal 落链');
let sealReady = fs.existsSync(SEAL_BIN);
let sealHome = null;
let trailLast = null;
if (sealReady) {
  sealHome = path.join(tmp, 'sealrepo');
  const wfDir = path.join(sealHome, '.github', 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  const wf = path.join(wfDir, 'demo.yml');
  fs.writeFileSync(wf, 'name: demo\non: push\njobs: {}\n');
  fs.writeFileSync(path.join(sealHome, '.gitignore'), '.seal/\n');
  const git = (...a) => execFileSync('git', ['-C', sealHome, ...a], { stdio: 'ignore' });
  git('init', '-q', '.');
  git('add', '-A');
  git('-c', 'user.email=m15@local', '-c', 'user.name=m15', 'commit', '-qm', 'init');
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = sealHome;
  // 钥须 ≥16 码元（`.length`）才过 ports 的最低形状闸（短于 16 视同未设走降级链）
  process.env.SEAL_HMAC_KEY = 'm15-hmac-key-16b';
  // 预置两条历史记录（改用 `record --event`，与 ledgerLocal.seal 同一条命令——一条事件恰一条记录，
  // 不再依赖 seal 规则集对同一 diff 命中几条）：① 链要 ≥2 条才可验；② 让 seal 的 seq（3）与 object version（2）
  // 不同源也不同值
  for (const [i, subject] of [[1, 'preset-1'], [2, 'preset-2']]) {
    const ev = JSON.stringify({ surface: 'approval', action: 'record', subject, verdict: 'pass' });
    execFileSync(process.execPath, [SEAL_BIN, 'record', '--event', ev], { cwd: sealHome, stdio: 'ignore' });
  }
  console.log(`  seal：${SEAL_BIN} · cwd=${sealHome} · 已预置 2 条历史记录（record --event ×2，链需 ≥2 条才可验）`);
} else {
  console.log(`  seal 未装（${SEAL_BIN}）：判据 1 无法测量`);
}

if (sealReady) {
  const rSealHandoff = await handoff(db, ontology, ctxBot('t-m15-a'), submitArgs('m15-a'));
  assert.equal(rSealHandoff.ok, true, JSON.stringify(rSealHandoff));
  const rSign = await sign(db, ontology, ctxOrg('t-m15-a'), {
    approval_id: db.prepare("SELECT approval_id FROM approval WHERE target_id = 't-m15-a'").get().approval_id,
    expected_version: 1,
  });
  await check('签字成立且回执 seal.written=true · chain=ok · degraded=false · 不带退出码字段', () => {
    assert.equal(rSign.ok, true, JSON.stringify(rSign));
    assert.equal(rSign.seal.written, true, JSON.stringify(rSign.seal));
    assert.equal(rSign.seal.verified_chain, 'ok');
    assert.equal(rSign.seal.degraded, false, `有钥真签名链应 degraded:false: ${JSON.stringify(rSign.seal)}`);
    assert.ok(!('checked_code' in rSign.seal), 'seal 回执不得保留子进程退出码字段: ' + JSON.stringify(rSign.seal));
  });
  const joined = db
    .prepare(
      `SELECT count(*) AS n, group_concat(s.verified_chain) AS chains,
              group_concat(s.seq_from || '-' || s.seq_to) AS ranges
         FROM seal_link s JOIN task_link t ON t.dsh_session_id = s.dsh_session_id`
    )
    .get();
  const again = execFileSync(process.execPath, [SEAL_BIN, 'trail', '--json'], { cwd: sealHome, encoding: 'utf8' });
  trailLast = JSON.parse(again.trim().split('\n').at(-1));
  await check('seal_link JOIN task_link：有行 · chain 含 ok · seq 区间 = seal trail 末条', () => {
    assert.equal(joined.n, 1, JSON.stringify(joined));
    assert.match(joined.chains, /ok/);
    assert.equal(joined.ranges, `${trailLast.seq}-${trailLast.seq}`);
  });
  await check('seq 不是用 object_state.version 冒充（两者不同源也不同值）', () => {
    const v = db.prepare("SELECT version FROM object_state WHERE object_ref = 'm15-a'").get().version;
    assert.equal(v, 2);
    assert.equal(trailLast.seq, 3, `seal 账本末条 seq=${trailLast.seq}（预置 2 条 + 本次 1 条）`);
  });
} else {
  console.log('  not-measured · 判据 1（seal 未装：本机缺兄弟仓或 dist/cli.js）');
}

// 干净 diff：工作树本就干净（预置走 record 不改文件），再显式 commit 一次兜底以确保 git status 干净。
// 走 `record --event`，record 不审 diff——干净树签字同样落链，这正是由 check 改 record 的目的。
// seal 未装时 sealHome 为 null，`git -C ''` 退 128 会把干净克隆的整套判据带红——只在已装时做
if (sealReady) {
  execFileSync('git', ['-C', sealHome, '-c', 'user.email=m15@local', '-c', 'user.name=m15', 'commit', '-q', '--allow-empty', '-m', 'clean'], {
    stdio: 'ignore',
  });
  assert.equal(execFileSync('git', ['-C', sealHome, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '', 'sealHome 应为干净树');
}
// 这条断言的前提是「seal 在位」——seal 未装时 written=false 的原因是未装类码，语义不同，不能混测；未装时显式 not-measured。
if (sealReady) {
  const sealLinkBeforeClean = db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n;
  const trailBeforeClean = JSON.parse(
    execFileSync(process.execPath, [SEAL_BIN, 'trail', '--json'], { cwd: sealHome, encoding: 'utf8' }).trim().split('\n').at(-1)
  );
  await handoff(db, ontology, ctxBot('t-m15-f'), submitArgs('m15-f'));
  const rCleanSign = await sign(db, ontology, ctxOrg('t-m15-f'), {
    approval_id: db.prepare("SELECT approval_id FROM approval WHERE target_id = 't-m15-f'").get().approval_id,
    expected_version: 1,
  });
  const trailAfterClean = JSON.parse(
    execFileSync(process.execPath, [SEAL_BIN, 'trail', '--json'], { cwd: sealHome, encoding: 'utf8' }).trim().split('\n').at(-1)
  );
  await check('干净 diff：签字仍落链（written=true · verified_chain=ok · seal_link 增 1 · trail 末条 seq 前进 1）', () => {
    assert.equal(rCleanSign.ok, true, JSON.stringify(rCleanSign));
    assert.equal(rCleanSign.seal.written, true, JSON.stringify(rCleanSign.seal));
    assert.equal(rCleanSign.seal.verified_chain, 'ok', JSON.stringify(rCleanSign.seal));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n, sealLinkBeforeClean + 1);
    assert.equal(trailAfterClean.seq, trailBeforeClean.seq + 1, `trail 末条 ${trailBeforeClean.seq} → ${trailAfterClean.seq}`);
  });
} else {
  console.log('  not-measured · 干净 diff 落链（seal 未装）');
}

// ── doctor 本地复算锚：seal_link 两列自报可信度归零 ─────────────────────────
//   verified_chain / degraded 均为落链方自报，有 DB 写权者 `UPDATE seal_link SET degraded=1` 即把本应 drift 的
//   unverifiable 行洗成 not-measured（rc=2 → rc=0）。doctor 经 seal_link → task_link → approval 查 sign-accept 本地锚：
//   有锚时 insufficient 按 degraded 分流（0 = 有钥首签态 → not-measured，1 → drift）；unverifiable 不因锚改判——
//   真实 sign 必留锚，无钥降级链（unverifiable/1）的放行须在锚下成立，否则未配 SEAL_HMAC_KEY 的部署首签后 up 永远拒起。
//   锚下 unverifiable/0 才是「有签名却不可核」攻击面 → drift。
//   第二锚：无 sign-accept 却自报有钥（ok / insufficient+degraded=0）→ drift（签字被删或改写）。
//   用真实 sign 流程落链（s1 → t-m15-a · s2 → t-m15-f 已 sign-accept；sess-m15-j → t-m15-j 已 sign-reject）再 UPDATE 列复现攻击。
console.log('\ndoctor · 本地复算锚（degraded 列洗白攻击 · 第二锚无 accept 却自报有钥）');
if (sealReady) {
  const DOCTOR = path.join(REPO, 'apps', 'db', 'doctor.mjs');
  const runDoctor = () => {
    const r = spawnSync(process.execPath, [DOCTOR, '--db', dbFile], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
    return { rc: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const setSeal = (session, chain, degraded) => {
    const w = new DatabaseSync(dbFile);
    try {
      w.prepare('UPDATE seal_link SET verified_chain = ?, degraded = ? WHERE dsh_session_id = ?').run(chain, degraded, session);
    } finally {
      w.close();
    }
  };
  // 复原函数：每条用例后把 s1 行恢复到真实 sign 落链形态（ok · degraded=0），避免下一条用例被上行污染
  const restoreS1 = () => setSeal('s1', 'ok', 0);
  // T1 边界实测：sign-accept 落链 → 改 unverifiable + degraded=1 → doctor rc=0 not-measured
  //   原口径（rc=2「degraded 自报 1 但 approval 有 sign-accept，按有钥判」）**明写放弃**：真实 sign 在「空账本 + 未配 SEAL_HMAC_KEY」
  //   下首签，seal 回执本就是 verified_chain=unverifiable · degraded=true，且 sign-accept 锚必留——锚下 unverifiable/1 的主体是
  //   **合法无钥部署**而非攻击者。按原口径判 rc=2，所有未配钥的部署首签后 up 拒起且第二签仍 unverifiable/1 永不复原。
  //   本地逐列无法区分「有钥却洗成无钥」与「真无钥」；`trail --verify` 只读账本不读主仓 DB，对此形态同样零检出——
  //   检出须按 subject 全量对账账本 hmacSig 字段 vs seal_link.degraded（规则见 doctor.mjs 头注「锚的信任边界」），仓内不自动做。
  //   本条用 UPDATE 复现同形态钉边界；真无钥首签的端到端用例见文件末尾「无钥真首签」段。
  setSeal('s1', 'unverifiable', 1);
  let dT1 = runDoctor();
  await check('T1 边界实测：sign-accept 后 UPDATE unverifiable+degraded=1 → doctor rc=0（本地不可分辨真无钥；边界由 seal trail --verify 跨仓核）', () => {
    assert.equal(dT1.rc, 0, `rc=${dT1.rc}\n${dT1.out}`);
    assert.match(
      dT1.out,
      /seal_link\["s1"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链 · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态 · 未测量不计漂移）/u,
      dT1.out
    );
    assert.doesNotMatch(dT1.out, /seal 链漂移：[^\n]*s1@d1/u, 's1 不得判漂移: ' + dT1.out);
    assert.match(dT1.out, /判决：OK/u, dT1.out);
  });
  restoreS1();
  // T2 锚下攻击面：sign-accept + unverifiable + degraded=0 → rc=2 drift（有签名却自报不可核：签名被剥离）
  setSeal('s1', 'unverifiable', 0);
  const dT2 = runDoctor();
  await check('T2 锚下攻击面：sign-accept 后 UPDATE unverifiable+degraded=0 → doctor rc=2 drift（有签名却不可核）', () => {
    assert.equal(dT2.rc, 2, `rc=${dT2.rc}\n${dT2.out}`);
    assert.match(dT2.out, /seal_link\["s1"@"d1"\] verified_chain=unverifiable/u);
  });
  restoreS1();
  // T3 拆两条：sign-accept 落链后改 insufficient，按 degraded 分流——
  //   degraded=1：有签字却自报「无钥首签」，有钥路径不会落此值 → drift；
  //   degraded=0：有钥首签态（签名可复算、账本 <2 条无从比对）→ not-measured，不计漂移。
  //   真首签（空账本 + 有钥 + 真实 handoff→sign）的端到端用例见文件末尾；此处两条均为 UPDATE 列复现
  setSeal('s1', 'insufficient', 1);
  const dT3 = runDoctor();
  await check('T3a 本地锚：sign-accept 后 UPDATE verified_chain=insufficient·degraded=1 → doctor rc=2 drift「有签字却自报无钥首签 · 按有钥判」', () => {
    assert.equal(dT3.rc, 2, `rc=${dT3.rc}\n${dT3.out}`);
    assert.match(dT3.out, /verified_chain=insufficient · degraded=1（有签字却自报无钥首签/u, dT3.out);
    assert.match(dT3.out, /approval 有 sign-accept，按有钥判/u, dT3.out);
    assert.doesNotMatch(dT3.out, /seal_link\["s1"@"d1"\] verified_chain="insufficient" · degraded=0（有钥首签态/u, 's1 不得被归 not-measured: ' + dT3.out);
  });
  restoreS1();
  setSeal('s1', 'insufficient', 0);
  const dT3b = runDoctor();
  await check('T3b 本地锚：sign-accept 后 UPDATE verified_chain=insufficient·degraded=0 → doctor rc=0 not-measured「有钥首签态」（有钥首签不得判漂移）', () => {
    assert.equal(dT3b.rc, 0, `rc=${dT3b.rc}\n${dT3b.out}`);
    assert.match(dT3b.out, /seal_link\["s1"@"d1"\] verified_chain=insufficient · degraded=0（有钥首签态：账本 <2 条无从比对，签名可复算；未测量不计漂移）/u, dT3b.out);
    assert.doesNotMatch(dT3b.out, /seal 链漂移：seal_link\["s1"@"d1"\]/u, 's1 不得判漂移: ' + dT3b.out);
  });
  restoreS1();
  // 阴性对照：ok 不受锚影响（有 sign-accept + ok → 放行，rc=0；此时库无其他漂移）
  setSeal('s1', 'ok', 0);
  const dOk = runDoctor();
  await check('对照：sign-accept + verified_chain=ok → doctor 放行 rc=0（锚不误伤真签名链）', () => {
    assert.equal(dOk.rc, 0, `rc=${dOk.rc}\n${dOk.out}`);
  });
  // T4/T5：sign-reject（t-m15-j 经 handoff reject，outcome='reject' + reason_code）无 sign-accept → 按列值判
  //   该会话尚无 seal_link 行（reject 不调 seal），手插一行复现「无钥降级链」与「有签名却不可核」两态
  const sessJ = db.prepare("SELECT dsh_session_id FROM task_link WHERE task_id = 't-m15-j'").get().dsh_session_id;
  const apJ = db.prepare("SELECT outcome, reason_code FROM approval WHERE target_id = 't-m15-j'").get();
  await check('前置：t-m15-j 的 approval 为 outcome=reject 且 reason_code 已置（无 sign-accept）', () => {
    assert.equal(apJ.outcome, 'reject', JSON.stringify(apJ));
    assert.ok(apJ.reason_code, JSON.stringify(apJ));
  });
  const insertJ = (chain, degraded) => {
    const w = new DatabaseSync(dbFile);
    try {
      w.prepare('INSERT INTO seal_link (dsh_session_id, domain_id, seq_from, seq_to, verified_chain, degraded, linked_at) VALUES (?,?,?,?,?,?,?)').run(
        sessJ, DOM, 1, 1, chain, degraded, new Date().toISOString()
      );
    } finally {
      w.close();
    }
  };
  const deleteJ = () => {
    const w = new DatabaseSync(dbFile);
    try {
      w.prepare('DELETE FROM seal_link WHERE dsh_session_id = ?').run(sessJ);
    } finally {
      w.close();
    }
  };
  insertJ('unverifiable', 1);
  const dT4 = runDoctor();
  await check('T4 无锚：sign-reject 会话 + unverifiable+degraded=1 → doctor rc=0 not-measured（按列值判）', () => {
    assert.equal(dT4.rc, 0, `rc=${dT4.rc}\n${dT4.out}`);
    assert.match(dT4.out, /seal_link\["[^"]+"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链/u, dT4.out);
    assert.doesNotMatch(dT4.out, /approval 有 sign-accept/u, 'reject 会话不该被当有锚: ' + dT4.out);
  });
  deleteJ();
  insertJ('unverifiable', 0);
  const dT5 = runDoctor();
  await check('T5 无锚：sign-reject 会话 + unverifiable+degraded=0 → doctor rc=2 drift（原有口径不变）', () => {
    assert.equal(dT5.rc, 2, `rc=${dT5.rc}\n${dT5.out}`);
    assert.match(dT5.out, /verified_chain=unverifiable 但 degraded=0/u, dT5.out);
  });
  deleteJ();
  await check('doctor 收尾：删掉手插行后库回 rc=0（用例不互相污染）', () => {
    assert.equal(runDoctor().rc, 0);
  });
  // T6/T7：拆锚攻击——approval 与 seal_link 同库同写权，先改写 / 删掉 sign-accept，再 UPDATE seal_link 洗列。
  //   复用 s2（t-m15-f，真实 sign-accept 落链）；每条用例后把 approval 与 seal_link 复原到真实 sign 形态。
  //   两档：
  //     · 洗成 unverifiable+degraded=1（无钥降级链形态）：本地与「sign-reject 会话 + 无钥链」（T4/T8 形态）**逐列相同**，
  //       doctor 无从分辨 → rc=0 not-measured。这是锚的信任边界（注释段「不是不可洗白」）的实测钉子，不造假把它判红。
  //     · 只洗 degraded 不洗 verified_chain（仍自报 ok）：第二锚判 rc=2「自报有钥链但无 sign-accept」。
  const w0 = new DatabaseSync(dbFile);
  const s2RowBefore = w0.prepare("SELECT verified_chain, degraded FROM seal_link WHERE dsh_session_id = 's2'").get();
  w0.close();
  assert.deepEqual({ ...s2RowBefore }, { verified_chain: 'ok', degraded: 0 }, '前置：s2 须为真实 sign 落链形态（ok · degraded=0）');
  const restoreS2 = () => {
    const w = new DatabaseSync(dbFile);
    try {
      // 先清后插：UPDATE 与 DELETE 两种拆锚都归一到同一条 accept 行（seq 取 max+1 避撞 UNIQUE；decided_at 早于 linked_at 不触时序倒置）
      w.prepare("DELETE FROM approval WHERE kind = 'sign' AND target_id = 't-m15-f'").run();
      const seq = (w.prepare('SELECT MAX(seq) AS m FROM approval').get().m ?? 0) + 1;
      w.prepare(`INSERT INTO approval (approval_id, seq, domain_id, kind, target_kind, target_id, signer_org_id, requested_at, request_reason, outcome, decided_at, evidence_digest, version_before)
        VALUES ('ap-m15-f-restored', ?, ?, 'sign', 'task', 't-m15-f', 'u1', ?, 'restored', 'accept', ?, 'sha:restored', 1)`).run(
        seq, DOM, '2026-12-04T00:00:00Z', '2026-12-04T00:00:01Z'
      );
      w.prepare("UPDATE seal_link SET verified_chain = 'ok', degraded = 0 WHERE dsh_session_id = 's2'").run();
    } finally {
      w.close();
    }
  };
  // T6：UPDATE approval outcome=reject 拆锚 + 洗成 unverifiable/degraded=1 → 本地不可分辨，rc=0（边界实测，非漏测）
  {
    const w = new DatabaseSync(dbFile);
    w.prepare("UPDATE approval SET outcome = 'reject', reason_code = 'x' WHERE target_id = 't-m15-f' AND kind = 'sign'").run();
    w.prepare("UPDATE seal_link SET degraded = 1, verified_chain = 'unverifiable' WHERE dsh_session_id = 's2'").run();
    w.close();
    const dT6 = runDoctor();
    await check('T6 边界实测：UPDATE approval outcome=reject 拆锚 + 洗成 unverifiable/degraded=1 → 本地与无钥降级链逐列相同，doctor rc=0 not-measured（锚的信任边界，非不可洗白）', () => {
      assert.equal(dT6.rc, 0, `rc=${dT6.rc}\n${dT6.out}`);
      assert.match(dT6.out, /seal_link\["s2"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链/u, dT6.out);
    });
    restoreS2();
  }
  // T6b：同拆锚但只洗 degraded 不洗 verified_chain（仍自报 ok）→ 第二锚 rc=2
  {
    const w = new DatabaseSync(dbFile);
    w.prepare("UPDATE approval SET outcome = 'reject', reason_code = 'x' WHERE target_id = 't-m15-f' AND kind = 'sign'").run();
    w.prepare("UPDATE seal_link SET degraded = 1 WHERE dsh_session_id = 's2'").run();
    w.close();
    const dT6b = runDoctor();
    await check('T6b 第二锚：UPDATE approval outcome=reject 拆锚 + 只洗 degraded=1（verified_chain 仍 ok）→ doctor rc=2「自报有钥链但无 sign-accept」', () => {
      assert.equal(dT6b.rc, 2, `rc=${dT6b.rc}\n${dT6b.out}`);
      assert.match(dT6b.out, /seal_link\["s2"@"d1"\] seal_link 自报有钥链（verified_chain="ok" \/ degraded=1）但 task 无 sign-accept：签字被删或改写/u, dT6b.out);
    });
    restoreS2();
  }
  // T7：DELETE approval(kind=sign) 拆锚 + 洗成 unverifiable/degraded=1 → 同 T6 边界 rc=0
  {
    const w = new DatabaseSync(dbFile);
    w.prepare("DELETE FROM approval WHERE kind = 'sign' AND target_id = 't-m15-f'").run();
    w.prepare("UPDATE seal_link SET degraded = 1, verified_chain = 'unverifiable' WHERE dsh_session_id = 's2'").run();
    w.close();
    const dT7 = runDoctor();
    await check('T7 边界实测：DELETE approval(kind=sign) 拆锚 + 洗成 unverifiable/degraded=1 → doctor rc=0 not-measured（边界同 T6）', () => {
      assert.equal(dT7.rc, 0, `rc=${dT7.rc}\n${dT7.out}`);
      assert.match(dT7.out, /无钥降级链/u, dT7.out);
    });
    restoreS2();
  }
  // T7b：DELETE 拆锚 + 只洗 degraded（仍自报 ok）→ 第二锚 rc=2
  {
    const w = new DatabaseSync(dbFile);
    w.prepare("DELETE FROM approval WHERE kind = 'sign' AND target_id = 't-m15-f'").run();
    w.prepare("UPDATE seal_link SET degraded = 1 WHERE dsh_session_id = 's2'").run();
    w.close();
    const dT7b = runDoctor();
    await check('T7b 第二锚：DELETE approval(kind=sign) 拆锚 + 只洗 degraded=1（verified_chain 仍 ok）→ doctor rc=2', () => {
      assert.equal(dT7b.rc, 2, `rc=${dT7b.rc}\n${dT7b.out}`);
      assert.match(dT7b.out, /无 sign-accept/u, dT7b.out);
    });
    restoreS2();
  }
  // T8 对照：sign-reject 会话（本就无 accept，approval 行仍在且 outcome=reject）+ unverifiable/degraded=1 → rc=0 not-measured（不误伤）
  //   与 T4 同形态，钉死第二锚只打「自报有钥」的行：无钥降级链 + 真实 reject 签字是合法未测量
  {
    insertJ('unverifiable', 1);
    const dT8 = runDoctor();
    await check('T8 对照：sign-reject 会话 + unverifiable/degraded=1 → doctor rc=0 not-measured（第二锚不误伤无钥降级链）', () => {
      assert.equal(dT8.rc, 0, `rc=${dT8.rc}\n${dT8.out}`);
      assert.match(dT8.out, /无钥降级链/u, dT8.out);
      assert.doesNotMatch(dT8.out, /无 sign-accept/u, 'reject 会话的降级链不该被第二锚判漂移: ' + dT8.out);
    });
    deleteJ();
  }
  // T9 对照：sign-reject 会话 + ok/degraded=0（自报「有钥已核」却无任何 accept）→ rc=2（第二锚）
  {
    insertJ('ok', 0);
    const dT9 = runDoctor();
    await check('T9 第二锚：sign-reject 会话 + ok/degraded=0 → doctor rc=2「自报有钥链但无 sign-accept」', () => {
      assert.equal(dT9.rc, 2, `rc=${dT9.rc}\n${dT9.out}`);
      assert.match(dT9.out, /自报有钥链（verified_chain="ok" \/ degraded=0）但 task 无 sign-accept/u, dT9.out);
    });
    deleteJ();
  }
  // T9b 对照：sign-reject 会话 + insufficient/degraded=0（有钥却自报不足，同样无 accept）→ rc=2
  {
    insertJ('insufficient', 0);
    const dT9b = runDoctor();
    await check('T9b 第二锚：sign-reject 会话 + insufficient/degraded=0 → doctor rc=2（有钥自报不足且无 accept 亦漂移）', () => {
      assert.equal(dT9b.rc, 2, `rc=${dT9b.rc}\n${dT9b.out}`);
      assert.match(dT9b.out, /无 sign-accept/u, dT9b.out);
    });
    deleteJ();
  }
  await check('第二锚用例收尾：s2 复原后库回 rc=0（approval 行与 seal_link 两列均复原）', () => {
    const w = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const ap = w.prepare("SELECT outcome FROM approval WHERE target_id = 't-m15-f' AND kind = 'sign'").get();
      const sl = w.prepare("SELECT verified_chain, degraded FROM seal_link WHERE dsh_session_id = 's2'").get();
      assert.equal(ap.outcome, 'accept', JSON.stringify(ap));
      assert.deepEqual({ ...sl }, { verified_chain: 'ok', degraded: 0 }, JSON.stringify(sl));
    } finally {
      w.close();
    }
    assert.equal(runDoctor().rc, 0);
  });
} else {
  console.log('  not-measured · doctor 本地复算锚（seal 未装）');
}

// ── 判据 1（真链级）：无 task_link 时不得伪造会话，落链显式缺席 ───────────
if (sealReady) {
  await handoff(db, ontology, ctxBot('t-m15-e'), { ...submitArgs('m15-e') });
  // N6：没会话就不该碰 seal。断言量的是「有没有被调用」而非仅 trail 读数——改用 record 后一次调用就一条记录，
  // 但 seal 自身子进程（trail / record / trail）是否被拉起仍以计数 wrapper 为准，口径不变。
  // N6: assert the call itself, not only the trail: a counting proxy wraps the real seal for this one sign.
  const sealMarker = path.join(tmp, 'seal-calls.log');
  const sealProxy = path.join(tmp, 'seal-proxy.mjs');
  fs.writeFileSync(sealProxy, [
    `import fs from 'node:fs';`,
    `import { spawnSync } from 'node:child_process';`,
    `fs.appendFileSync(${JSON.stringify(sealMarker)}, process.argv.slice(2).join(' ') + '\\n');`,
    `const r = spawnSync(process.execPath, [${JSON.stringify(SEAL_BIN)}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
    `process.exit(r.status ?? 1);`,
    '',
  ].join('\n'));
  const trailLine = () => JSON.parse(
    execFileSync(process.execPath, [SEAL_BIN, 'trail', '--json'], { cwd: sealHome, encoding: 'utf8' }).trim().split('\n').at(-1),
  );
  const trailBeforeNoSession = trailLine();
  const savedSealBin = process.env.SOFAGENT_SEAL_BIN;
  process.env.SOFAGENT_SEAL_BIN = sealProxy;
  let rNoSession;
  try {
    rNoSession = await sign(db, ontology, ctxOrg('t-m15-e'), {
      approval_id: db.prepare("SELECT approval_id FROM approval WHERE target_id = 't-m15-e'").get().approval_id,
      expected_version: 1,
    });
  } finally {
    if (savedSealBin === undefined) delete process.env.SOFAGENT_SEAL_BIN;
    else process.env.SOFAGENT_SEAL_BIN = savedSealBin;
  }
  await check('无 task_link（生产形态）：签字成立但 seal.written=false · reason=no-session · degraded=true', () => {
    assert.equal(rNoSession.ok, true, `sign 回执 ${JSON.stringify(rNoSession)}`);
    assert.equal(rNoSession.seal.written, false);
    assert.equal(rNoSession.seal.reason, 'no-session');
    assert.equal(rNoSession.seal.verified_chain, 'unverifiable');
    assert.equal(rNoSession.seal.degraded, true, `无会话 = 没落链 = 必降级: ${JSON.stringify(rNoSession.seal)}`);
    assert.ok('seal_chain' in rNoSession.seal);
  });
  await check('没有会话就不写 seal_link（不伪造 session、不放宽外键）', () => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n, 2);
  });
  await check('N6：没有会话就一次都不调 seal（计数 wrapper 记 0 次调用，trail 末条 seq 亦不变）', () => {
    const calls = fs.existsSync(sealMarker) ? fs.readFileSync(sealMarker, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.deepEqual(calls, [], `seal 被白调 ${calls.length} 次：${calls.join(' | ')}`);
    assert.equal(trailLine().seq, trailBeforeNoSession.seq);
  });
} else {
  console.log('  not-measured · 判据 1 真链级（seal 未装）');
}

// ── 判据 5：换实现 lib.mjs 零改动 · 实现名不出现在 lib.mjs ──────────────
console.log('\n判据 5 · 端口可换');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);
const libBefore = sha(LIB);
runProbeSafe({ SOFAGENT_GATE_IMPL: 'http', SOFAGENT_GATE_URL: 'http://127.0.0.1:9/gate' }, ctxBot('t-m15-b'), submitArgs('m15-b'));
const libAfter = sha(LIB);
await check('stub → http 切换后 lib.mjs 逐字未变（sha 相同）', () => assert.equal(libAfter, libBefore));
await check('lib.mjs 里不出现实现名 / spawn（换实现只改 ports 与 env）', () => {
  const src = fs.readFileSync(LIB, 'utf8');
  const hits = ['SOFAGENT_GATE_IMPL', 'gateStub', 'gateHttp', 'gateCli', 'spawn'].filter((k) => src.includes(k));
  assert.deepEqual(hits, [], `命中：${hits.join(' · ')}`);
});

// ── 判据 4（本件只核装载面）：本体仍可装、端口 schema 仍三端口 ────────────
console.log('\n判据 4 · 本体回归面');
await check('ontology/export.json 仍可被 loadOntology 装载（tech-dev + legacy）', () => {
  assert.deepEqual([...ontology.objects.keys()].sort(), ['legacy', 'tech-dev']);
});
const portsMod = await import('../src/ports.mjs');
await check('端口 schema 三端口仍在，且 gate 入参含可选 task_id（另含 M3 七件工具 schema）', () => {
  const keys = Object.keys(portsMod.schemas).sort();
  for (const k of ['gate', 'ledger', 'ontology']) assert.ok(keys.includes(k), `缺端口 schema ${k}`);
  assert.ok('task_id' in portsMod.schemas.gate.input.properties);
  assert.equal(portsMod.schemas.gate.input.required.includes('task_id'), false);
});

// ── 判据 5 · ledger.seal 子进程 env 白名单回归 ─────────────────────────
//   假 seal 把每次子进程拿到的 env 快照记一行：三次子进程（trail / record --event / trail）都不得见到
//   SOFAGENT_TOKEN_SECRET / FEISHU_APP_SECRET / FEISHU_ENCRYPT_KEY；SEAL_HMAC_KEY 属白名单应透传。
{
  const envLog = path.join(tmp, 'seal-env-whitelist.log');
  const fakeSeal = path.join(tmp, 'fake-seal-env-probe.mjs');
  fs.writeFileSync(
    fakeSeal,
    [
      "import fs from 'node:fs';",
      `fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({`,
      "  argv: process.argv.slice(2),",
      "  keys: Object.keys(process.env).sort(),",
      "  token: process.env.SOFAGENT_TOKEN_SECRET ?? null,",
      "  appSecret: process.env.FEISHU_APP_SECRET ?? null,",
      "  encKey: process.env.FEISHU_ENCRYPT_KEY ?? null,",
      "  hmac: process.env.SEAL_HMAC_KEY ?? null,",
      "}) + '\\n');",
      "if (process.argv[2] === 'trail') {",
      "  process.stdout.write(JSON.stringify({ type: 'header', chain: 'insufficient', records: 1 }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'record', seq: 1 }) + '\\n');",
      "}",
      "process.exit(0);",
      '',
    ].join('\n')
  );
  const savedEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SOFAGENT_TOKEN_SECRET', 'FEISHU_APP_SECRET', 'FEISHU_ENCRYPT_KEY', 'SEAL_HMAC_KEY']) savedEnv[k] = process.env[k];
  process.env.SOFAGENT_SEAL_BIN = fakeSeal;
  process.env.SOFAGENT_SEAL_CWD = tmp;
  process.env.SOFAGENT_TOKEN_SECRET = 'sentinel-token-secret-must-not-leak';
  process.env.FEISHU_APP_SECRET = 'sentinel-feishu-app-secret-must-not-leak';
  process.env.FEISHU_ENCRYPT_KEY = 'sentinel-feishu-encrypt-key-must-not-leak';
  process.env.SEAL_HMAC_KEY = 'sentinel-hmac-ok-16b';
  let rSealEnv;
  try {
    rSealEnv = await portsMod.ports.ledger.seal({ task_id: 't-m15-env', domain_id: DOM });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const envCalls = fs.existsSync(envLog)
    ? fs.readFileSync(envLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  await check('env 白名单：ledger.seal 子进程 env 白名单 → 不含 SOFAGENT_TOKEN_SECRET / FEISHU_APP_SECRET / FEISHU_ENCRYPT_KEY（trail / record / trail 三次逐次核）', () => {
    assert.equal(envCalls.length, 3, `应见 trail / record / trail 三次子进程，实得 ${envCalls.length}（r=${JSON.stringify(rSealEnv)?.slice(0, 120)}）`);
    assert.deepEqual(envCalls.map((c) => c.argv.slice(0, 2).join(' ')), ['trail --json', 'record --json', 'trail --json']);
    // __CF_USER_TEXT_ENCODING：macOS 启动器注入的 locale 变量（非宿主密钥），不计入白名单外泄漏
    const allow = new Set(['PATH', 'HOME', 'LANG', 'SEAL_HMAC_KEY', '__CF_USER_TEXT_ENCODING']);
    for (const c of envCalls) {
      assert.equal(c.token, null, `SOFAGENT_TOKEN_SECRET 不得进 seal 子进程（${c.argv.join(' ')}）`);
      assert.equal(c.appSecret, null, 'FEISHU_APP_SECRET 不得进 seal 子进程');
      assert.equal(c.encKey, null, 'FEISHU_ENCRYPT_KEY 不得进 seal 子进程');
      for (const leak of ['SOFAGENT_TOKEN_SECRET', 'FEISHU_APP_SECRET', 'FEISHU_ENCRYPT_KEY']) {
        assert.equal(c.keys.includes(leak), false, `${leak} 不得进 seal 子进程 env`);
      }
      assert.deepEqual(c.keys.filter((k) => !allow.has(k)), [], '白名单外变量不得进 seal 子进程 env');
      assert.equal(c.hmac, 'sentinel-hmac-ok-16b', 'SEAL_HMAC_KEY 属白名单，应透传（真 seal 签链要用）');
    }
  });
}

// ── SEAL_HMAC_KEY_FILE 透传 ───────────────────────────────────────────
//   seal README 明列 `SEAL_HMAC_KEY_FILE` 为配钥路径之一（seal `src/cli/key.ts`：KEY_FILE → KEY → 无）。
//   childEnv 白名单若不透传它，宿主按文档配了钥文件，子进程读不到 → seal 静默无钥运行、签名落降级链，零提示。
//   两段：① fake seal 记 env 快照核「KEY_FILE 到了子进程」；② 真 seal 只配 KEY_FILE（不配 KEY）签一次核 degraded:false。
{
  const envLog = path.join(tmp, 'seal-keyfile-env.log');
  const fakeSeal = path.join(tmp, 'fake-seal-keyfile-probe.mjs');
  fs.writeFileSync(
    fakeSeal,
    [
      "import fs from 'node:fs';",
      `fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({`,
      "  argv: process.argv.slice(2),",
      "  hmacFile: process.env.SEAL_HMAC_KEY_FILE ?? null,",
      "}) + '\\n');",
      "if (process.argv[2] === 'trail') {",
      "  process.stdout.write(JSON.stringify({ type: 'header', chain: 'insufficient', records: 1 }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'record', seq: 1 }) + '\\n');",
      "}",
      "process.exit(0);",
      '',
    ].join('\n')
  );
  const savedEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE']) savedEnv[k] = process.env[k];
  const keyFile = path.join(tmp, 'seal-keyfile-probe.key');
  fs.writeFileSync(keyFile, 'sentinel-keyfile-ok-16b\n');
  process.env.SOFAGENT_SEAL_BIN = fakeSeal;
  process.env.SOFAGENT_SEAL_CWD = tmp;
  process.env.SEAL_HMAC_KEY_FILE = keyFile;
  delete process.env.SEAL_HMAC_KEY;
  let rKeyFile;
  try {
    rKeyFile = await portsMod.ports.ledger.seal({ task_id: 't-m15-keyfile', domain_id: DOM });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const kfCalls = fs.existsSync(envLog)
    ? fs.readFileSync(envLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  await check('SEAL_HMAC_KEY_FILE 透传：宿主只配 KEY_FILE → seal 子进程三次（trail / record / trail）都读到该变量', () => {
    assert.equal(kfCalls.length, 3, `应见三次子进程，实得 ${kfCalls.length}（r=${JSON.stringify(rKeyFile)?.slice(0, 120)}）`);
    for (const c of kfCalls) assert.equal(c.hmacFile, keyFile, `SEAL_HMAC_KEY_FILE 应透传到 ${c.argv.join(' ')}`);
  });

  // ② 真 seal：只配 KEY_FILE 签一次——seal 读文件得钥，回执 degraded:false（修前白名单不透传 → 子进程无钥 → degraded:true）
  if (sealReady) {
    const kfHome = path.join(tmp, 'seal-keyfile-home');
    fs.mkdirSync(kfHome, { recursive: true });
    fs.writeFileSync(path.join(kfHome, 'demo.yml'), 'name: demo\non: push\njobs: {}\n');
    fs.writeFileSync(path.join(kfHome, '.gitignore'), '.seal/\n');
    const git = (...a) => execFileSync('git', ['-C', kfHome, ...a], { stdio: 'ignore' });
    git('init', '-q', '.');
    git('add', '-A');
    git('-c', 'user.email=m15@local', '-c', 'user.name=m15', 'commit', '-qm', 'init');
    const kf = path.join(kfHome, 'hmac.key');
    fs.writeFileSync(kf, 'm15-keyfile-hmac-16b\n');
    const saved = {};
    for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE']) saved[k] = process.env[k];
    process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
    process.env.SOFAGENT_SEAL_CWD = kfHome;
    process.env.SEAL_HMAC_KEY_FILE = kf;
    delete process.env.SEAL_HMAC_KEY;
    let rKfSeal;
    try {
      rKfSeal = await portsMod.ports.ledger.seal({ task_id: 't-m15-keyfile-real', domain_id: DOM });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    await check('SEAL_HMAC_KEY_FILE 真签：只配 KEY_FILE（不配 KEY）→ seal 读文件得钥 · 回执 ok · degraded:false（按 README 配钥文件能签出有钥链）', () => {
      assert.equal(rKfSeal.ok, true, JSON.stringify(rKfSeal));
      assert.equal(rKfSeal.degraded, false, `只配 KEY_FILE 时 seal 应读文件得钥，实得 ${JSON.stringify(rKfSeal)}`);
    });

    // 坏钥文件：seal 在 stderr 告警「读取失败，回退」但 rc 仍 0、回执 degraded:true——主仓此前只在 rc≠0 时打 stderr，
    //   宿主配了钥文件却坏 → seal 回退无钥 → 主进程零输出，正是「按文档配钥实际无钥运行、零提示」。
    //   现 rc=0 时 stderr 非空也进主进程日志。劫持 console.error 捕获。
    const badKf = path.join(kfHome, 'nonexistent.key');
    const savedBad = {};
    for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE']) savedBad[k] = process.env[k];
    process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
    process.env.SOFAGENT_SEAL_CWD = kfHome;
    process.env.SEAL_HMAC_KEY_FILE = badKf;
    delete process.env.SEAL_HMAC_KEY;
    const errLines = [];
    const origErr = console.error;
    console.error = (...a) => errLines.push(a.map(String).join(' '));
    let rBadKf;
    try {
      rBadKf = await portsMod.ports.ledger.seal({ task_id: 't-m15-keyfile-bad', domain_id: DOM });
    } finally {
      console.error = origErr;
      for (const [k, v] of Object.entries(savedBad)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    await check('坏钥文件：KEY_FILE 不存在 → seal 子进程 stderr 告警透传到主进程日志（含「读取失败」），回执 degraded:true 不冒充有钥', () => {
      assert.equal(rBadKf.ok, true, JSON.stringify(rBadKf));
      assert.equal(rBadKf.degraded, true, `钥文件读不到应回退无钥 degraded:true，实得 ${JSON.stringify(rBadKf)}`);
      assert.ok(errLines.some((l) => /seal (trail|record) stderr:/.test(l) && /读取失败|KEY_FILE/u.test(l)), `主进程 stderr 应含 seal 的钥文件告警，实得 ${JSON.stringify(errLines)}`);
    });
  } else {
    console.log('  not-measured · SEAL_HMAC_KEY_FILE 真签（seal 未装）');
  }
}

// ── R12：seal 子进程非 0 退出码不进回执（固定文案，细节进日志）─────────
//   record 的 rc 只认 0；rc=1（运行错误）/ rc=2（账本封存）/ 其他一律 SEAL_UNAVAILABLE
console.log('\nR12 · seal 退出码不回显探针');
const exitCodeFakeSeal = path.join(tmp, 'exit-code-fake-seal.mjs');
fs.writeFileSync(
  exitCodeFakeSeal,
  [
    "const a = process.argv[2];",
    "if (a === 'trail') {",
    "  process.stdout.write(JSON.stringify({ type: 'header' }) + '\\n');",
    "  process.exit(0);",
    "}",
    "process.exit(3);",
    '',
  ].join('\n')
);
const savedSealEnv = {};
for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD']) savedSealEnv[k] = process.env[k];
process.env.SOFAGENT_SEAL_BIN = exitCodeFakeSeal;
process.env.SOFAGENT_SEAL_CWD = tmp;
let rSealR12;
try {
  rSealR12 = await portsMod.ports.ledger.seal({ task_id: 't-m15-r12', domain_id: DOM });
} finally {
  for (const [k, v] of Object.entries(savedSealEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
await check('R12：seal record 非 0 分支回执固定文案「seal 记录未入链（不可用处理）」，不回显退出码', () => {
  assert.equal(rSealR12.code, 'SEAL_UNAVAILABLE', JSON.stringify(rSealR12));
  assert.equal(rSealR12.reason, 'seal 记录未入链（不可用处理）');
  assert.ok(!/rc=|退出码|\b3\b/.test(rSealR12.reason), 'reason 不得含 seal 退出码: ' + rSealR12.reason);
});

// ── R17-B1：seal record 超时分支回归——reason 固定「seal record 超时（入链状态未知）」，fail-closed，不回显退出码 ──
//   超时不等于没落（record 可能已写入链后才被杀），文案按「入链状态未知」说，written:false / code 不变
const hangSeal = path.join(tmp, 'hang-seal.mjs');
fs.writeFileSync(
  hangSeal,
  [
    "const a = process.argv[2];",
    "if (a === 'trail') {",
    "  process.stdout.write(JSON.stringify({ type: 'header' }) + '\\n');",
    "  process.exit(0);",
    "}",
    "setTimeout(() => {}, 30000);",
    '',
  ].join('\n')
);
process.env.SOFAGENT_SEAL_BIN = hangSeal;
process.env.SOFAGENT_SEAL_CWD = tmp;
let rSealR17;
try {
  rSealR17 = await portsMod.ports.ledger.seal({ task_id: 't-m15-r17', domain_id: DOM }, { timeoutMs: 300 });
} finally {
  for (const [k, v] of Object.entries(savedSealEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
await check('R17：seal record 超时 → SEAL_UNAVAILABLE「seal record 超时（入链状态未知）」· fail-closed · 不回显退出码', () => {
  assert.equal(rSealR17.ok, false, JSON.stringify(rSealR17));
  assert.equal(rSealR17.code, 'SEAL_UNAVAILABLE', JSON.stringify(rSealR17));
  assert.equal(rSealR17.reason, 'seal record 超时（入链状态未知）');
  assert.ok(!/rc=|退出码|\d+/.test(rSealR17.reason), 'reason 不得含退出码: ' + rSealR17.reason);
});

// ── 降级链 verified_chain 落 unverifiable（链状态以 record 回执签名为准，不以 trail header 为准）──
//   纯降级链（无钥）：trail header 对第二条起判 `chain:"ok"`（只验结构连续），只读 trail header 会把第二条签字
//   报成「链 ok」，与真签名链同值。现以 record 回执 hmacSig=null → degraded:true · verified_chain:"unverifiable"。
//   有钥对照见下方并发两签的串行对照（degraded:false · verified_chain:"ok"，真签名链不被误伤）。
//   SEAL_HMAC_KEY=' ' 纯空白视同无钥由 ports 侧 env 组装兜住，此处不单测（命令行判据覆盖）。
console.log('\n降级链 · verified_chain');
if (sealReady) {
  const savedNoKeyEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY']) savedNoKeyEnv[k] = process.env[k];
  let noKeyPair;
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-nokey-'));
    process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
    process.env.SOFAGENT_SEAL_CWD = d;
    delete process.env.SEAL_HMAC_KEY;
    try {
      // 两次 seal 串行：第二次的 trail 前读已能看到第一条（header chain:"ok"），正是只读 trail header 会误判「链 ok」的复现点
      noKeyPair = [await portsMod.ports.ledger.seal({ approval_id: 'nokey-1' })];
      noKeyPair.push(await portsMod.ports.ledger.seal({ approval_id: 'nokey-2' }));
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of Object.entries(savedNoKeyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  await check('降级链 verified_chain 落 unverifiable：无钥两次 seal 均 degraded:true · verified_chain:"unverifiable"（第二条不再报 ok）', () => {
    assert.equal(noKeyPair.length, 2);
    for (const [i, r] of noKeyPair.entries()) {
      assert.equal(r.ok, true, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.degraded, true, `#${i + 1} 应回 degraded:true: ${JSON.stringify(r)}`);
      assert.equal(r.verified_chain, 'unverifiable', `#${i + 1} ${JSON.stringify(r)}`);
    }
  });

  // 畸形钥不得当钥：trim 后 <16 码元（`.length`，UTF-16）的 SEAL_HMAC_KEY 视同未设，不透传给 seal。
  // seal 对任何非空白串都照签并回 ok——`abc` 若被当钥，`degraded:false` + `verified_chain:'ok'` 就是拿一个不是钥的东西背书整条链。
  // 阴性对照：≥16 码元的钥照常透传真签名（下方并发段 `m15-concurrent-key` 亦同）；闸的边界另见 `'a'.repeat(15/16)` 一条。
  const shortKeyCases = ['abc', 'zz-not-hex!!', '   fifteen-byte-   '];
  const shortKeyResults = [];
  try {
    for (const [i, key] of shortKeyCases.entries()) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), `m15-shortkey-${i}-`));
      process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
      process.env.SOFAGENT_SEAL_CWD = d;
      process.env.SEAL_HMAC_KEY = key;
      try {
        shortKeyResults.push(await portsMod.ports.ledger.seal({ approval_id: `shortkey-${i}` }));
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  } finally {
    for (const [k, v] of Object.entries(savedNoKeyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  await check('畸形钥视同未设：SEAL_HMAC_KEY trim 后 <16 码元（abc / zz-not-hex!! / 含空白 15 字节）→ 不透传 · degraded:true · verified_chain:"unverifiable"', () => {
    for (const [i, r] of shortKeyResults.entries()) {
      assert.equal(r.ok, true, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.degraded, true, `#${i + 1} 短钥不得被 seal 当钥签: ${JSON.stringify(r)}`);
      assert.equal(r.verified_chain, 'unverifiable', `#${i + 1} ${JSON.stringify(r)}`);
    }
  });
  // 阴性对照：同一夹具路径下 ≥16 字节的钥照常透传 → 真签名链
  const longKeyResults = [];
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-longkey-'));
    process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
    process.env.SOFAGENT_SEAL_CWD = d;
    process.env.SEAL_HMAC_KEY = 'm15-concurrent-key';
    try {
      longKeyResults.push(await portsMod.ports.ledger.seal({ approval_id: 'longkey-1' }));
      longKeyResults.push(await portsMod.ports.ledger.seal({ approval_id: 'longkey-2' }));
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of Object.entries(savedNoKeyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  await check('阴性对照：SEAL_HMAC_KEY ≥16 码元（m15-concurrent-key）→ 透传 · degraded:false · 第二条 verified_chain:"ok"', () => {
    assert.equal(longKeyResults.length, 2);
    for (const [i, r] of longKeyResults.entries()) {
      assert.equal(r.ok, true, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.degraded, false, `#${i + 1} 合规钥应透传真签名: ${JSON.stringify(r)}`);
    }
    assert.equal(longKeyResults[1].verified_chain, 'ok', JSON.stringify(longKeyResults[1]));
  });
  // 闸的边界：16 是 `.length`（UTF-16 码元）门槛——15 个 a 视同未设走降级链，16 个 a 刚好过闸真签名。
  // 两边各一条，钉死「<16 拒 · ≥16 放」的阈值不许漂（改成 ≤16 或 <17 都会在此红）。
  const edgeKeyResults = [];
  try {
    for (const [i, key] of ['a'.repeat(15), 'a'.repeat(16)].entries()) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), `m15-edgekey-${i}-`));
      process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
      process.env.SOFAGENT_SEAL_CWD = d;
      process.env.SEAL_HMAC_KEY = key;
      try {
        edgeKeyResults.push(await portsMod.ports.ledger.seal({ approval_id: `edgekey-${i}` }));
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  } finally {
    for (const [k, v] of Object.entries(savedNoKeyEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  await check('闸边界：SEAL_HMAC_KEY \'a\'.repeat(15) → degraded:true · \'a\'.repeat(16) → degraded:false（阈值 = .length 16 码元）', () => {
    assert.equal(edgeKeyResults.length, 2);
    assert.equal(edgeKeyResults[0].ok, true, JSON.stringify(edgeKeyResults[0]));
    assert.equal(edgeKeyResults[0].degraded, true, '15 码元须视同未设');
    assert.equal(edgeKeyResults[0].verified_chain, 'unverifiable', JSON.stringify(edgeKeyResults[0]));
    assert.equal(edgeKeyResults[1].ok, true, JSON.stringify(edgeKeyResults[1]));
    assert.equal(edgeKeyResults[1].degraded, false, '16 码元须过闸真签名');
  });
} else {
  console.log('  not-measured · 降级链 verified_chain（seal 未装）');
}

// ── 并发两签区间不互包：后读按 seq + subject 双过滤 ──────────────────────
//   两签并发（不同 approval_id）：A 的后读会看到 B 的记录（seq 也大于 A 的前读末条），只按 seq 过滤会把 B 圈进 A 的
//   区间 → seal_link 互包。现各签只认 subject===`sign:<自己的 approval_id>` 的记录，seq_from===seq_to。
//   前提：一个 approval 恰签一次——`UPDATE approval … WHERE outcome IS NULL` 让第二签 ROLLBACK，到不了落链；
//   所以同一 subject 在链上不会并发出现两条，subject 过滤才等价于「只认自己这一签」。
console.log('\n并发两签 · 区间不互包');
if (sealReady) {
  const savedConcurrentEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY']) savedConcurrentEnv[k] = process.env[k];
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-concurrent-'));
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = d1;
  process.env.SEAL_HMAC_KEY = 'm15-concurrent-key';
  let concurrentPair;
  try {
    concurrentPair = await Promise.all([
      portsMod.ports.ledger.seal({ approval_id: 'concurrent-A' }),
      portsMod.ports.ledger.seal({ approval_id: 'concurrent-B' }),
    ]);
  } finally {
    for (const [k, v] of Object.entries(savedConcurrentEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(d1, { recursive: true, force: true });
  }
  await check('并发两签区间不互包：Promise.all 两签（不同 approval_id）各自 seq_from===seq_to，不圈进对方记录', () => {
    for (const [i, r] of concurrentPair.entries()) {
      assert.equal(r.ok, true, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.seq_from, r.seq_to, `#${i + 1} 区间互包: ${JSON.stringify(r)}`);
      assert.equal(r.added, 1, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.degraded, false, `#${i + 1} ${JSON.stringify(r)}`);
    }
    // 谁先 record 属竞态，不断言具体谁拿哪个 seq；只断两签落在不同记录上（各自恰一条，合起来两条）
    assert.notEqual(concurrentPair[0].seq_from, concurrentPair[1].seq_from, JSON.stringify(concurrentPair));
    assert.deepEqual(concurrentPair.map((r) => r.seq_from).sort((a, b) => a - b), [1, 2], JSON.stringify(concurrentPair));
  });
  // 串行对照：预置一条 sign:OTHER，再 seal MINE——MINE 的区间不得把 OTHER 圈进来
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-serial-'));
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = d2;
  process.env.SEAL_HMAC_KEY = 'm15-concurrent-key';
  let serialOnly;
  try {
    execFileSync(process.execPath, [SEAL_BIN, 'record', '--event', JSON.stringify({ surface: 'approval', action: 'record', subject: 'sign:OTHER', verdict: 'pass' })], {
      cwd: d2,
      stdio: 'ignore',
    });
    serialOnly = await portsMod.ports.ledger.seal({ approval_id: 'MINE' });
  } finally {
    for (const [k, v] of Object.entries(savedConcurrentEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(d2, { recursive: true, force: true });
  }
  await check('串行对照：预置 sign:OTHER 后 seal MINE → seq_from:2 · seq_to:2（不圈进 OTHER）', () => {
    assert.equal(serialOnly.ok, true, JSON.stringify(serialOnly));
    assert.equal(serialOnly.seq_from, 2, JSON.stringify(serialOnly));
    assert.equal(serialOnly.seq_to, 2, JSON.stringify(serialOnly));
    assert.equal(serialOnly.degraded, false, JSON.stringify(serialOnly));
    assert.equal(serialOnly.verified_chain, 'ok', JSON.stringify(serialOnly));
  });
} else {
  console.log('  not-measured · 并发两签区间不互包（seal 未装）');
}

// ── seal 落链异常不穿透签字：sealAfterSign 只兜带 code 的运行时错误，编程错误重抛 ──
//   `spawn()` 对 E2BIG 等是同步抛（不走 error 事件），会从 ports.ledger.seal 直接抛出；签字已 COMMIT，
//   不得被落链失败打断 → 归 seal-unavailable。但 TypeError 之类是编程错误，静默会让 seal 永不调却没人知道 → 必须重抛。
//   evidence_digest 生产定长 71 字符，走 sign() 真路径造不出 E2BIG，这里 mock 端口抛错验分流。
console.log('\nseal 落链异常 · 分流');
{
  // 两个待签各挂自己的会话锚；端口层 mock 抛错，不碰真 seal
  db.exec(`
    INSERT INTO session_link VALUES ('s-p5-a','${DOM}','bd1','/work/d1','sofagent','${T}',NULL,NULL);
    INSERT INTO session_link VALUES ('s-p5-b','${DOM}','bd1','/work/d1','sofagent','${T}',NULL,NULL);
    INSERT INTO session_link VALUES ('s-p5-c','${DOM}','bd1','/work/d1','sofagent','${T}',NULL,NULL);
    INSERT INTO task_link VALUES ('s-p5-a','${DOM}','t-m15-p5-a','${T}');
    INSERT INTO task_link VALUES ('s-p5-b','${DOM}','t-m15-p5-b','${T}');
    INSERT INTO task_link VALUES ('s-p5-c','${DOM}','t-m15-p5-c','${T}');
  `);
  for (const ref of ['m15-p5-a', 'm15-p5-b', 'm15-p5-c']) {
    db.exec(`INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('${ref}','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}')`);
  }
  const realLedger = portsMod.ports.ledger;
  const mockSign = async (task, ref, thrown) => {
    await handoff(db, ontology, ctxBot(task), submitArgs(ref));
    const apId = db.prepare('SELECT approval_id FROM approval WHERE target_id = ?').get(task).approval_id;
    const linkBefore = db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n;
    portsMod.ports.ledger = { seal: async () => { throw thrown; } };
    try {
      return { r: await sign(db, ontology, ctxOrg(task), { approval_id: apId, expected_version: 1 }), linkBefore };
    } catch (e) {
      // 重抛路径也要带上 linkBefore，check 里才能断 seal_link 零增
      e.linkBefore = linkBefore;
      throw e;
    } finally {
      portsMod.ports.ledger = realLedger;
    }
  };
  const e2big = Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' });
  let rt;
  try {
    rt = await mockSign('t-m15-p5-a', 'm15-p5-a', e2big);
  } catch (e) {
    rt = { THROWN: e };
  }
  await check('运行时异常（E2BIG）经 sign() 不抛：签字成立 · seal.written=false · reason:seal-unavailable · seal_link 零增', () => {
    assert.equal(rt?.THROWN, undefined, `不应抛: ${rt?.THROWN?.stack ?? ''}`);
    assert.equal(rt.r.ok, true, JSON.stringify(rt.r));
    assert.equal(rt.r.seal.written, false, JSON.stringify(rt.r));
    assert.equal(rt.r.seal.reason, 'seal-unavailable', JSON.stringify(rt.r));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n, rt.linkBefore, 'seal_link 不得因落链异常而写行');
    assert.equal(db.prepare('SELECT outcome FROM approval WHERE target_id = ?').get('t-m15-p5-a').outcome, 'accept');
  });
  let pg;
  try {
    pg = await mockSign('t-m15-p5-b', 'm15-p5-b', new TypeError("Cannot read properties of undefined (reading 'seal')"));
  } catch (e) {
    pg = { THROWN: e };
  }
  await check('编程错误（TypeError）必重抛：不被 catch 静默成 seal-unavailable', () => {
    assert.ok(pg?.THROWN instanceof TypeError, `应抛 TypeError: ${JSON.stringify(pg?.THROWN ?? pg)}`);
  });
  // Node 内部参数校验错也带 code（ERR_INVALID_ARG_TYPE/VALUE）且 instanceof TypeError——光看 code 会误当运行时错误吞掉
  let coded;
  try {
    coded = await mockSign(
      't-m15-p5-c',
      'm15-p5-c',
      Object.assign(new TypeError('The "args[0]" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' }),
    );
  } catch (e) {
    coded = { THROWN: e };
  }
  await check('带 code 的 TypeError 同样必重抛：不得因 code 是字符串就被当运行时错误静默', () => {
    assert.ok(coded?.THROWN instanceof TypeError, `应抛 TypeError: ${JSON.stringify(coded?.THROWN ?? coded)}`);
    assert.equal(coded?.THROWN?.code, 'ERR_INVALID_ARG_TYPE', JSON.stringify(coded?.THROWN ?? coded));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM seal_link').get().n, coded?.THROWN?.linkBefore, 'seal_link 不得因重抛而写行');
  });
}

// ── R17-B2：http 门控 2xx 回执——code 受控枚举 · reason 固定文案，不透上游 v.code / v.reason ──
const stubGate = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  const allow = req.url === '/allow';
  res.end(JSON.stringify({ allow, code: 'EVIL_CODE', reason: 'EVIL REASON 上游自由文本', retryable: true }));
});
await new Promise((r) => stubGate.listen(0, '127.0.0.1', r));
const gatePort = stubGate.address().port;
const savedGateImpl = process.env.SOFAGENT_GATE_IMPL;
process.env.SOFAGENT_GATE_IMPL = 'http';
const portsHttp = await import('../src/ports.mjs?r17');
const gDeny = await portsHttp.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort}/deny`, timeoutMs: 2000 });
const gAllow = await portsHttp.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort}/allow`, timeoutMs: 2000 });
await check('R17：http 门控回执 code 受控枚举 · reason 固定文案，不透上游自由文本', () => {
  assert.equal(gDeny.allow, false);
  assert.equal(gDeny.code, 'GATE_DENY');
  assert.equal(gDeny.reason, '门控判定否决（veto）');
  assert.equal(gAllow.allow, true);
  assert.equal(gAllow.code, 'GATE_ALLOW');
  assert.equal(gAllow.reason, '门控放行');
  for (const leak of ['EVIL_CODE', 'EVIL REASON']) {
    assert.ok(!JSON.stringify(gDeny).includes(leak) && !JSON.stringify(gAllow).includes(leak), `回执不得回显上游「${leak}」`);
  }
});
stubGate.close();
if (savedGateImpl === undefined) delete process.env.SOFAGENT_GATE_IMPL;
else process.env.SOFAGENT_GATE_IMPL = savedGateImpl;

// ── R18-A1/A2：http 支 403 否决分流 GATE_DENY；500/超时归 GATE_UNAVAILABLE；超时上限取 SOFAGENT_GATE_TIMEOUT_MS ──
const stubGate18 = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/veto403') {
    res.writeHead(403);
    res.end(JSON.stringify({ allow: false, code: 'EVIL_CODE', reason: 'EVIL REASON 上游自由文本' }));
    return;
  }
  if (req.url === '/unavail500') {
    res.writeHead(500);
    res.end(JSON.stringify({ allow: false, code: 'EVIL_CODE', reason: 'EVIL REASON 上游自由文本' }));
    return;
  }
  // /hang：永不响应，由 AbortSignal.timeout 中止（验超时上限来自 env，非硬编码 2000ms）
  res.writeHead(200);
});
await new Promise((r) => stubGate18.listen(0, '127.0.0.1', r));
const gatePort18 = stubGate18.address().port;
const savedGateTimeout = process.env.SOFAGENT_GATE_TIMEOUT_MS;
process.env.SOFAGENT_GATE_IMPL = 'http';
process.env.SOFAGENT_GATE_TIMEOUT_MS = '300';
const portsHttp18 = await import('../src/ports.mjs?r18');
const gVeto403 = await portsHttp18.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort18}/veto403` });
const g500 = await portsHttp18.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort18}/unavail500` });
const tHang0 = Date.now();
const gHang = await portsHttp18.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort18}/hang` });
const hangElapsed = Date.now() - tHang0;
await check('R18：http 403→GATE_DENY（不可重试）· 500/超时→GATE_UNAVAILABLE（可重试）· 不透上游自由文本 · 超时上限取 env', () => {
  assert.equal(gVeto403.allow, false, JSON.stringify(gVeto403));
  assert.equal(gVeto403.code, 'GATE_DENY', JSON.stringify(gVeto403));
  assert.equal(gVeto403.reason, '门控判定否决（veto）');
  assert.equal(gVeto403.retryable, false);
  assert.equal(g500.allow, false, JSON.stringify(g500));
  assert.equal(g500.code, 'GATE_UNAVAILABLE', JSON.stringify(g500));
  assert.equal(g500.reason, '门控服务不可达，请稍后重试');
  assert.equal(g500.retryable, true);
  assert.equal(gHang.allow, false, JSON.stringify(gHang));
  assert.equal(gHang.code, 'GATE_UNAVAILABLE', JSON.stringify(gHang));
  assert.equal(gHang.reason, '门控服务不可达，请稍后重试');
  assert.equal(gHang.retryable, true);
  // env=300ms 被消费：超时应在 ~300ms 内中止；若仍走硬编码 2000ms，elapsed 会 >1000ms
  assert.ok(hangElapsed < 1000, `超时未按 env 300ms 中止：elapsed=${hangElapsed}ms`);
  for (const leak of ['EVIL_CODE', 'EVIL REASON']) {
    assert.ok(
      !JSON.stringify(gVeto403).includes(leak) && !JSON.stringify(g500).includes(leak) && !JSON.stringify(gHang).includes(leak),
      `回执不得回显上游「${leak}」`
    );
  }
});
stubGate18.close();
if (savedGateImpl === undefined) delete process.env.SOFAGENT_GATE_IMPL;
else process.env.SOFAGENT_GATE_IMPL = savedGateImpl;
if (savedGateTimeout === undefined) delete process.env.SOFAGENT_GATE_TIMEOUT_MS;
else process.env.SOFAGENT_GATE_TIMEOUT_MS = savedGateTimeout;

// ── R19-E1/E2：超时配置值域闸（非法→UNAVAILABLE 不可重试）；4xx 除 429 稳定故障不可重试，429/5xx 瞬时可重试 ──
const stubGate19 = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  const status = { '/unavail401': 401, '/unavail404': 404, '/ratelimit429': 429, '/unavail500': 500 }[req.url];
  if (status) {
    res.writeHead(status);
    res.end(JSON.stringify({ allow: false, code: 'EVIL_CODE', reason: 'EVIL REASON 上游自由文本' }));
    return;
  }
  res.writeHead(200); // /hang
});
await new Promise((r) => stubGate19.listen(0, '127.0.0.1', r));
const gatePort19 = stubGate19.address().port;
process.env.SOFAGENT_GATE_IMPL = 'http';
delete process.env.SOFAGENT_GATE_TIMEOUT_MS;
const portsHttp19 = await import('../src/ports.mjs?r19');
const g401 = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/unavail401` });
const g404 = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/unavail404` });
const g429 = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/ratelimit429` });
const g500R19 = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/unavail500` });
const gBadTimeout = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/unavail401`, timeoutMs: 'abc' });
const gBadZero = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/unavail401`, timeoutMs: 0 });
const tHang19 = Date.now();
const gHang19 = await portsHttp19.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort19}/hang`, timeoutMs: 300 });
const hang19Elapsed = Date.now() - tHang19;
await check('R19：超时配置非法→UNAVAILABLE 不可重试；401/404 稳定故障不可重试，429/500 瞬时可重试；合法超时生效', () => {
  assert.equal(gBadTimeout.code, 'GATE_UNAVAILABLE', JSON.stringify(gBadTimeout));
  assert.equal(gBadTimeout.reason, '门控超时配置非法（须为正整数）');
  assert.equal(gBadTimeout.retryable, false);
  assert.equal(gBadZero.code, 'GATE_UNAVAILABLE', JSON.stringify(gBadZero));
  assert.equal(gBadZero.retryable, false);
  for (const g of [g401, g404]) {
    assert.equal(g.allow, false, JSON.stringify(g));
    assert.equal(g.code, 'GATE_UNAVAILABLE', JSON.stringify(g));
    assert.equal(g.reason, '门控服务不可达');
    assert.equal(g.retryable, false, JSON.stringify(g));
  }
  for (const g of [g429, g500R19]) {
    assert.equal(g.allow, false, JSON.stringify(g));
    assert.equal(g.code, 'GATE_UNAVAILABLE', JSON.stringify(g));
    assert.equal(g.reason, '门控服务不可达，请稍后重试');
    assert.equal(g.retryable, true, JSON.stringify(g));
  }
  assert.equal(gHang19.code, 'GATE_UNAVAILABLE', JSON.stringify(gHang19));
  assert.equal(gHang19.retryable, true);
  assert.ok(hang19Elapsed < 1000, `合法超时未按 300ms 中止：elapsed=${hang19Elapsed}ms`);
  for (const leak of ['EVIL_CODE', 'EVIL REASON']) {
    assert.ok(
      !JSON.stringify(g401).includes(leak) && !JSON.stringify(g404).includes(leak) &&
      !JSON.stringify(g429).includes(leak) && !JSON.stringify(g500R19).includes(leak),
      `回执不得回显上游「${leak}」`
    );
  }
});
stubGate19.close();
if (savedGateImpl === undefined) delete process.env.SOFAGENT_GATE_IMPL;
else process.env.SOFAGENT_GATE_IMPL = savedGateImpl;

// ── R20-B1/B2/B3：三支共用超时值域闸；严格十进整数（拒 hex/指数/符号/空白）；3xx 稳定不可重试 ──
const stubGate20 = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/redir302') {
    res.writeHead(302, { location: '/deny' });
    res.end();
    return;
  }
  res.writeHead(200);
});
await new Promise((r) => stubGate20.listen(0, '127.0.0.1', r));
const gatePort20 = stubGate20.address().port;
process.env.SOFAGENT_GATE_IMPL = 'http';
delete process.env.SOFAGENT_GATE_TIMEOUT_MS;
const portsHttp20 = await import('../src/ports.mjs?r20');
const g302 = await portsHttp20.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302` });
// 非法超时字面量：hex / 指数 / 前导加号 / 两侧空白 / 0 / 负 / NaN / Infinity——一律 fail-closed 不可重试
const badTimeouts = ['0x10', '1e3', '+5', ' 5', '0', '-5', NaN, Infinity];
const gBadTimeouts = await Promise.all(
  badTimeouts.map((t) => portsHttp20.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: t }))
);
// cli 支共用同一值域闸：env 缺省前先拦非法超时（不落 setTimeout(NaN) 杀子进程）
process.env.SOFAGENT_GATE_IMPL = 'cli';
const portsCli20 = await import('../src/ports.mjs?r20cli');
const gCliBad = await portsCli20.ports.gate.check({}, { timeoutMs: 'abc' });
// seal 支共用同一值域闸：非法超时 fail-closed SEAL_UNAVAILABLE 固定文案
const gSealBad = await portsMod.ports.ledger.seal({ task_id: 't-m15-r20', domain_id: DOM }, { timeoutMs: 'abc' });
await check('R20：超时值域闸三支共用（非法→UNAVAILABLE 不可重试）· 严格十进整数拒 hex/指数/符号/空白 · 3xx 稳定不可重试', () => {
  assert.equal(g302.code, 'GATE_UNAVAILABLE', JSON.stringify(g302));
  assert.equal(g302.reason, '门控服务不可达');
  assert.equal(g302.retryable, false, JSON.stringify(g302));
  for (const g of gBadTimeouts) {
    assert.equal(g.code, 'GATE_UNAVAILABLE', JSON.stringify(g));
    assert.equal(g.reason, '门控超时配置非法（须为正整数）');
    assert.equal(g.retryable, false, JSON.stringify(g));
  }
  assert.equal(gCliBad.code, 'GATE_UNAVAILABLE', JSON.stringify(gCliBad));
  assert.equal(gCliBad.reason, '门控超时配置非法（须为正整数）');
  assert.equal(gCliBad.retryable, false);
  assert.equal(gSealBad.code, 'SEAL_UNAVAILABLE', JSON.stringify(gSealBad));
  assert.equal(gSealBad.reason, 'seal 超时配置非法（须为正整数）');
});

// ── R21-B5/B6：上界收 32-bit signed 2147483647；拒前导零串 ──
process.env.SOFAGENT_GATE_IMPL = 'http';
delete process.env.SOFAGENT_GATE_TIMEOUT_MS;
const portsHttp21 = await import('../src/ports.mjs?r21');
// 合法上界 2147483647 放行；2147483648 超 32-bit signed 上限 → 非法闸
const gMax = await portsHttp21.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: 2147483647 });
const gOver = await portsHttp21.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: 2147483648 });
// 前导零串拒；无前导零的 '1' 放行
const gLeadZero = await portsHttp21.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: '007' });
const gLeadZeroLong = await portsHttp21.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: '0000001' });
const gOne = await portsHttp21.ports.gate.check({}, { url: `http://127.0.0.1:${gatePort20}/redir302`, timeoutMs: '1' });
await check('R21：超时上界 2147483647（超界拒）· 拒前导零串（007/0000001）· 无前导零正整数放行', () => {
  assert.notEqual(gMax.reason, '门控超时配置非法（须为正整数）', JSON.stringify(gMax));
  assert.equal(gOver.code, 'GATE_UNAVAILABLE', JSON.stringify(gOver));
  assert.equal(gOver.reason, '门控超时配置非法（须为正整数）');
  assert.equal(gOver.retryable, false);
  for (const g of [gLeadZero, gLeadZeroLong]) {
    assert.equal(g.code, 'GATE_UNAVAILABLE', JSON.stringify(g));
    assert.equal(g.reason, '门控超时配置非法（须为正整数）');
    assert.equal(g.retryable, false);
  }
  assert.notEqual(gOne.reason, '门控超时配置非法（须为正整数）', JSON.stringify(gOne));
});

// ── R22-N-2：http 支缺 URL 属配置缺失稳定故障 → 不可重试 ──
const savedGateUrl = process.env.SOFAGENT_GATE_URL;
delete process.env.SOFAGENT_GATE_URL;
const gNoUrl = await portsHttp21.ports.gate.check({}, { timeoutMs: 300 });
if (savedGateUrl === undefined) delete process.env.SOFAGENT_GATE_URL;
else process.env.SOFAGENT_GATE_URL = savedGateUrl;
await check('R22-N-2：缺门控地址 → GATE_UNAVAILABLE · 稳定故障不可重试 · 回执不回显配置串', () => {
  assert.equal(gNoUrl.allow, false, JSON.stringify(gNoUrl));
  assert.equal(gNoUrl.code, 'GATE_UNAVAILABLE', JSON.stringify(gNoUrl));
  assert.equal(gNoUrl.retryable, false, JSON.stringify(gNoUrl));
  assert.match(gNoUrl.reason, /门控地址未配置/);
  assert.ok(!gNoUrl.reason.includes('SOFAGENT_GATE_URL'), '回执不回显 env 配置串: ' + gNoUrl.reason);
});
stubGate20.close();
if (savedGateImpl === undefined) delete process.env.SOFAGENT_GATE_IMPL;
else process.env.SOFAGENT_GATE_IMPL = savedGateImpl;

// ── 有钥首签态：空账本 + 有钥 + 真实 handoff→sign → seal 回 insufficient/0 → doctor 须 rc=0 not-measured ──
//   上方夹具预置了 2 条历史记录（链 ≥2 条才可验），绕开了「首签」这一态：chain-kernel 对账本 <2 条一律判
//   insufficient，与有钥无钥无关——有钥时 record 回执带签名 → degraded=false，链读数照样是 insufficient。
//   doctor 若把 anchored+insufficient 一律判 drift，全新有钥部署首签后 up 会拒起，直到第二次签字。
//   本用例不走 UPDATE 伪造：另起一个全新库（模拟全新部署，不被上方用例的库内状态干扰）+ 新开空账本 +
//   真实 sign 路径落链，再经 doctor CLI 核 rc 与文案。
console.log('\n有钥首签态 · 空账本真实首签后 doctor 放行');
if (sealReady) {
  const firstTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-first-'));
  const firstDbFile = path.join(firstTmp, 'first.db');
  migrate(firstDbFile);
  const firstDb = openDb(firstDbFile);
  firstDb.exec(`
    INSERT INTO domain VALUES ('${DOM}','售后','o1','${T}');
    INSERT INTO org_node VALUES ('o1','${DOM}','dept','售后部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','${DOM}','user','李强','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
    INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
    INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.intake','o1','active',NULL,'${T}');
    INSERT INTO bot_binding VALUES ('bd2','${DOM}','b.triage','o1','active',NULL,'${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('m15-first','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}');
  `);
  const firstHome = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-first-seal-'));
  fs.writeFileSync(path.join(firstHome, '.gitignore'), '.seal/\n');
  const savedFirstEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY']) savedFirstEnv[k] = process.env[k];
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = firstHome;
  process.env.SEAL_HMAC_KEY = 'm15-first-sign-key';
  let rFirst;
  try {
    // 带会话锚提签：handoff 落 session_link / task_link，sign 才会调 seal（无锚不碰 seal 是契约）
    const rFirstHandoff = await handoff(firstDb, ontology, { ...ctxBot('t-m15-first'), dsh_session_id: 'sess-m15-first' }, submitArgs('m15-first'));
    assert.equal(rFirstHandoff.ok, true, JSON.stringify(rFirstHandoff));
    rFirst = await sign(firstDb, ontology, ctxOrg('t-m15-first'), {
      approval_id: firstDb.prepare("SELECT approval_id FROM approval WHERE target_id = 't-m15-first'").get().approval_id,
      expected_version: 1,
    });
  } finally {
    for (const [k, v] of Object.entries(savedFirstEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(firstHome, { recursive: true, force: true });
  }
  const firstRow = firstDb.prepare("SELECT verified_chain, degraded FROM seal_link WHERE dsh_session_id = 'sess-m15-first'").get();
  firstDb.close();
  await check('前置：空账本 + 有钥真实首签 → seal 回执 written=true · verified_chain=insufficient · degraded=false（签名可复算但账本 <2 条）', () => {
    assert.equal(rFirst.ok, true, JSON.stringify(rFirst));
    assert.equal(rFirst.seal.written, true, JSON.stringify(rFirst.seal));
    assert.equal(rFirst.seal.verified_chain, 'insufficient', `首签链读数应为 insufficient: ${JSON.stringify(rFirst.seal)}`);
    assert.equal(rFirst.seal.degraded, false, `有钥首签 degraded 应为 false: ${JSON.stringify(rFirst.seal)}`);
    assert.deepEqual({ ...firstRow }, { verified_chain: 'insufficient', degraded: 0 }, JSON.stringify(firstRow));
  });
  const dFirst = spawnSync(process.execPath, [path.join(REPO, 'apps', 'db', 'doctor.mjs'), '--db', firstDbFile], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const dFirstOut = `${dFirst.stdout}\n${dFirst.stderr}`;
  fs.rmSync(firstTmp, { recursive: true, force: true });
  await check('有钥首签态：真实首签后 doctor rc=0 · not-measured 含「有钥首签态」· 该行不进 drift（up 不拒起）', () => {
    assert.equal(dFirst.status, 0, `rc=${dFirst.status} 漂移行=${(dFirstOut.match(/seal 链漂移：.*/g) ?? []).join(' | ')}`);
    assert.match(dFirstOut, /seal_link\["sess-m15-first"@"d1"\] verified_chain=insufficient · degraded=0（有钥首签态：账本 <2 条无从比对，签名可复算；未测量不计漂移）/u, dFirstOut);
    assert.doesNotMatch(dFirstOut, /seal 链漂移：[^\n]*sess-m15-first/u, '首签行不得判漂移: ' + dFirstOut);
    assert.match(dFirstOut, /判决：OK/u, dFirstOut);
  });
} else {
  console.log('  not-measured · 有钥首签态（seal 未装）');
}

// ── 无钥真首签态：空账本 + 未配 SEAL_HMAC_KEY + 真实 handoff→sign → seal 回 unverifiable/degraded=true → doctor 须 rc=0 ──
//   真实 sign 路径必留 sign-accept 锚。doctor 若对「锚下 unverifiable/1」判 drift，未配 SEAL_HMAC_KEY 的部署首签后 up 拒起，
//   且第二签仍落 unverifiable/1（无钥永远不会变有钥），永不复原。本用例不走 UPDATE 伪造：另起全新库 + 新开空账本 + `delete SEAL_HMAC_KEY`，
//   真实 sign 两次（验「第二签不复原」的病根已除），每次经 doctor CLI 核 rc 与文案。
console.log('\n无钥真首签态 · 空账本未配钥真实首签后 doctor 放行');
if (sealReady) {
  const noKeyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-nokey-first-'));
  const noKeyDbFile = path.join(noKeyTmp, 'nokey-first.db');
  migrate(noKeyDbFile);
  const noKeyDb = openDb(noKeyDbFile);
  noKeyDb.exec(`
    INSERT INTO domain VALUES ('${DOM}','售后','o1','${T}');
    INSERT INTO org_node VALUES ('o1','${DOM}','dept','售后部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','${DOM}','user','李强','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
    INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
    INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.intake','o1','active',NULL,'${T}');
    INSERT INTO bot_binding VALUES ('bd2','${DOM}','b.triage','o1','active',NULL,'${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('m15-nk-1','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('m15-nk-2','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}');
  `);
  const noKeyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-nokey-first-seal-'));
  fs.writeFileSync(path.join(noKeyHome, '.gitignore'), '.seal/\n');
  const savedNoKeyFirstEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY']) savedNoKeyFirstEnv[k] = process.env[k];
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = noKeyHome;
  delete process.env.SEAL_HMAC_KEY;
  const noKeySigns = [];
  try {
    for (const n of [1, 2]) {
      const task = `t-m15-nk-${n}`;
      const ref = `m15-nk-${n}`;
      const sess = `sess-m15-nk-${n}`;
      const rh = await handoff(noKeyDb, ontology, { ...ctxBot(task), dsh_session_id: sess }, submitArgs(ref));
      assert.equal(rh.ok, true, JSON.stringify(rh));
      noKeySigns.push(
        await sign(noKeyDb, ontology, ctxOrg(task), {
          approval_id: noKeyDb.prepare('SELECT approval_id FROM approval WHERE target_id = ?').get(task).approval_id,
          expected_version: 1,
        })
      );
    }
  } finally {
    for (const [k, v] of Object.entries(savedNoKeyFirstEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(noKeyHome, { recursive: true, force: true });
  }
  const noKeyRows = noKeyDb
    .prepare("SELECT dsh_session_id, verified_chain, degraded FROM seal_link WHERE dsh_session_id LIKE 'sess-m15-nk-%' ORDER BY dsh_session_id")
    .all();
  const noKeyAccepts = noKeyDb
    .prepare("SELECT target_id, outcome FROM approval WHERE target_id LIKE 't-m15-nk-%' ORDER BY target_id")
    .all();
  noKeyDb.close();
  const runNoKeyDoctor = () => {
    const r = spawnSync(process.execPath, [path.join(REPO, 'apps', 'db', 'doctor.mjs'), '--db', noKeyDbFile], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test' },
    });
    return { rc: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  await check('前置：空账本 + 未配 SEAL_HMAC_KEY 真实两签 → seal 回执均 written=true · unverifiable · degraded=true · approval 均 sign-accept', () => {
    assert.equal(noKeySigns.length, 2);
    for (const [i, r] of noKeySigns.entries()) {
      assert.equal(r.ok, true, `#${i + 1} ${JSON.stringify(r)}`);
      assert.equal(r.seal.written, true, `#${i + 1} ${JSON.stringify(r.seal)}`);
      assert.equal(r.seal.verified_chain, 'unverifiable', `#${i + 1} 无钥首签链读数应为 unverifiable: ${JSON.stringify(r.seal)}`);
      assert.equal(r.seal.degraded, true, `#${i + 1} 无钥首签 degraded 应为 true: ${JSON.stringify(r.seal)}`);
    }
    assert.deepEqual(
      noKeyRows.map((x) => ({ ...x })),
      [
        { dsh_session_id: 'sess-m15-nk-1', verified_chain: 'unverifiable', degraded: 1 },
        { dsh_session_id: 'sess-m15-nk-2', verified_chain: 'unverifiable', degraded: 1 },
      ],
      JSON.stringify(noKeyRows)
    );
    assert.deepEqual(
      noKeyAccepts.map((x) => x.outcome),
      ['accept', 'accept'],
      JSON.stringify(noKeyAccepts)
    );
  });
  const dNoKey1 = runNoKeyDoctor();
  await check('无钥真首签态：首签后 doctor rc=0 判决 OK · not-measured 含「未配 SEAL_HMAC_KEY」· 该行不进 drift（up 不拒起）', () => {
    assert.equal(dNoKey1.rc, 0, `rc=${dNoKey1.rc} 漂移行=${(dNoKey1.out.match(/seal 链漂移：.*/g) ?? []).join(' | ')}`);
    assert.match(
      dNoKey1.out,
      /seal_link\["sess-m15-nk-1"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链 · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态 · 未测量不计漂移）/u,
      dNoKey1.out
    );
    assert.doesNotMatch(dNoKey1.out, /seal 链漂移：[^\n]*sess-m15-nk-/u, '无钥首签行不得判漂移: ' + dNoKey1.out);
    assert.match(dNoKey1.out, /判决：OK/u, dNoKey1.out);
  });
  await check('无钥真首签态：第二签后仍 rc=0（同形态两行均 not-measured，不因签字数增加而转 drift）', () => {
    assert.equal(dNoKey1.rc, 0);
    assert.match(
      dNoKey1.out,
      /seal_link\["sess-m15-nk-2"@"d1"\] verified_chain=unverifiable · degraded=1（无钥降级链 · approval 有 sign-accept：未配 SEAL_HMAC_KEY 部署的合法签字形态 · 未测量不计漂移）/u,
      dNoKey1.out
    );
    const again = runNoKeyDoctor();
    assert.equal(again.rc, 0, `rc=${again.rc}\n${again.out}`);
  });
  fs.rmSync(noKeyTmp, { recursive: true, force: true });
} else {
  console.log('  not-measured · 无钥真首签态（seal 未装）');
}

// ── 文件钥真首签态：空账本 + 只配 SEAL_HMAC_KEY_FILE（不配 SEAL_HMAC_KEY）+ 真实 handoff→sign → 回执 degraded=false → doctor 按有钥口径判 ──
//   seal README 把 `SEAL_HMAC_KEY_FILE` 列为配钥路径之一（文件优先于环境）。主仓子进程 env 白名单此前不含该键：
//   宿主按文档配了钥文件，seal 子进程却读不到 → 静默无钥运行 → 回执 degraded:true → 部署「配了钥实际无签名」零提示。
//   本用例钉端到端：seal 端口经 extra 递 KEY_FILE → seal 读文件得钥 → 签名可复算（degraded=false）→ 账本 <2 条读数 insufficient/0 → doctor 判「有钥首签态」not-measured rc=0。
//   修前同形态落 unverifiable/1（子进程无钥），doctor 走「无钥降级链」支——两支都 rc=0，故须核文案是「有钥首签态」而非「无钥降级链」。
console.log('\n文件钥真首签态 · 只配 SEAL_HMAC_KEY_FILE 真实首签后 doctor 按有钥口径判');
if (sealReady) {
  const kfTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-keyfile-first-'));
  const kfDbFile = path.join(kfTmp, 'keyfile-first.db');
  migrate(kfDbFile);
  const kfDb = openDb(kfDbFile);
  kfDb.exec(`
    INSERT INTO domain VALUES ('${DOM}','售后','o1','${T}');
    INSERT INTO org_node VALUES ('o1','${DOM}','dept','售后部',NULL,'manual','${T}',NULL);
    INSERT INTO org_node VALUES ('u1','${DOM}','user','李强','o1','manual','${T}',NULL);
    INSERT INTO role_grant VALUES ('u1','${DOM}','signer','${T}','admin',NULL);
    INSERT INTO identity VALUES ('manual','u1','${DOM}','u1','${T}',NULL);
    INSERT INTO bot_binding VALUES ('bd1','${DOM}','b.intake','o1','active',NULL,'${T}');
    INSERT INTO bot_binding VALUES ('bd2','${DOM}','b.triage','o1','active',NULL,'${T}');
    INSERT INTO object_state (object_ref, domain_id, object_type, state, version, holder_kind, holder_ref, updated_at)
      VALUES ('m15-kf-1','${DOM}','tech-dev','assigned',0,'bot','b.triage','${T}');
  `);
  const kfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'm15-keyfile-first-seal-'));
  fs.writeFileSync(path.join(kfHome, '.gitignore'), '.seal/\n');
  const kfPath = path.join(kfTmp, 'hmac.key');
  fs.writeFileSync(kfPath, 'm15-keyfile-first-sign-key\n');
  const savedKfFirstEnv = {};
  for (const k of ['SOFAGENT_SEAL_BIN', 'SOFAGENT_SEAL_CWD', 'SEAL_HMAC_KEY', 'SEAL_HMAC_KEY_FILE']) savedKfFirstEnv[k] = process.env[k];
  process.env.SOFAGENT_SEAL_BIN = SEAL_BIN;
  process.env.SOFAGENT_SEAL_CWD = kfHome;
  process.env.SEAL_HMAC_KEY_FILE = kfPath;
  delete process.env.SEAL_HMAC_KEY;
  let rKfFirst;
  try {
    const rh = await handoff(kfDb, ontology, { ...ctxBot('t-m15-kf-1'), dsh_session_id: 'sess-m15-kf-1' }, submitArgs('m15-kf-1'));
    assert.equal(rh.ok, true, JSON.stringify(rh));
    rKfFirst = await sign(kfDb, ontology, ctxOrg('t-m15-kf-1'), {
      approval_id: kfDb.prepare("SELECT approval_id FROM approval WHERE target_id = 't-m15-kf-1'").get().approval_id,
      expected_version: 1,
    });
  } finally {
    for (const [k, v] of Object.entries(savedKfFirstEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(kfHome, { recursive: true, force: true });
  }
  const kfRow = kfDb.prepare("SELECT verified_chain, degraded FROM seal_link WHERE dsh_session_id = 'sess-m15-kf-1'").get();
  kfDb.close();
  const dKf = spawnSync(process.execPath, [path.join(REPO, 'apps', 'db', 'doctor.mjs'), '--db', kfDbFile], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
  const dKfOut = `${dKf.stdout}\n${dKf.stderr}`;
  fs.rmSync(kfTmp, { recursive: true, force: true });
  await check('前置：空账本 + 只配 SEAL_HMAC_KEY_FILE 真实首签 → seal 回执 written=true · verified_chain=insufficient · degraded=false（文件钥被读到，签名可复算）', () => {
    assert.equal(rKfFirst.ok, true, JSON.stringify(rKfFirst));
    assert.equal(rKfFirst.seal.written, true, JSON.stringify(rKfFirst.seal));
    assert.equal(rKfFirst.seal.degraded, false, `只配 KEY_FILE 时 seal 应读文件得钥，degraded 实得 ${JSON.stringify(rKfFirst.seal)}`);
    assert.equal(rKfFirst.seal.verified_chain, 'insufficient', `首签链读数应为 insufficient: ${JSON.stringify(rKfFirst.seal)}`);
    assert.deepEqual({ ...kfRow }, { verified_chain: 'insufficient', degraded: 0 }, JSON.stringify(kfRow));
  });
  await check('文件钥首签态：doctor rc=0 · not-measured 含「有钥首签态」（按有钥口径判，不走「无钥降级链」支）· 该行不进 drift', () => {
    assert.equal(dKf.status, 0, `rc=${dKf.status} 漂移行=${(dKfOut.match(/seal 链漂移：.*/g) ?? []).join(' | ')}`);
    assert.match(dKfOut, /seal_link\["sess-m15-kf-1"@"d1"\] verified_chain=insufficient · degraded=0（有钥首签态：账本 <2 条无从比对，签名可复算；未测量不计漂移）/u, dKfOut);
    assert.doesNotMatch(dKfOut, /sess-m15-kf-1[^\n]*无钥降级链/u, '文件钥部署不得被读成无钥降级链: ' + dKfOut);
    assert.doesNotMatch(dKfOut, /seal 链漂移：[^\n]*sess-m15-kf-1/u, '首签行不得判漂移: ' + dKfOut);
    assert.match(dKfOut, /判决：OK/u, dKfOut);
  });
} else {
  console.log('  not-measured · 文件钥真首签态（seal 未装）');
}

db.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fail > 0 ? '有红' : !sealReady ? '未判' : '全绿'}：${pass} 通过 · ${fail} 失败${sealReady ? '' : ' · 1 未判（seal 未装）'}`);
console.log(
  `末行读数：判据 1${sealReady ? '（ok · seq ' + trailLast.seq + '-' + trailLast.seq + '）' : '（not-measured）'} · 2 · 3 · 4 · 5 · ${pass} 通过 · ${fail} 失败`
);
// 缺 seal 时判据 1 不可测 = not-measured = rc=3（与 cli/test.mjs NM 聚合同口径），不许退 0 假绿
process.exit(fail > 0 ? 1 : !sealReady ? 3 : 0);
