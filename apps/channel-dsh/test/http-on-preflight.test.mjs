// apps/channel-dsh/test/http-on-preflight.test.mjs · RP28-P0 只读预检脚本自检（不连真实网络/生产：临时 env 文件 + 127.0.0.1 进程内 mock 中心 + 临时 ontology）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');

const { runPreflight, fallbackChecks } = await import('../station/http-on-preflight.mjs');
const { readOntologyMeta, ONTOLOGY_DIGEST_ALG } = await import('../../console/src/ontology-meta.mjs');
const { openDb } = await import('../../bridge/src/lib.mjs');
const { createConsoleServer } = await import('../../console/src/server.mjs');

// 清掉宿主残留业务键，保证进程内 effective env 只来自临时 env 文件与本用例注入
for (const k of Object.keys(process.env)) {
  if (/^(SOFAGENT_|STATION_|S1A_|SEAL_|FEISHU_|ONTOLOGY_|DSH_)/.test(k)) delete process.env[k];
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p0-preflight-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PREFLIGHT = path.join(REPO, 'apps/channel-dsh/station/http-on-preflight.mjs');
const ORG_SCOPES = ['object:create', 'handoff:write', 'task:write', 'seal:write', 'task:read', 'collab:read', 'collab:write', 'board:read', 'board:write'];
const SECRET_VALUE = 'test-secret-value-0123456789abcdef';

const RAW = {
  schema_version: 1,
  objects: [{ object_id: 'ticket', name: '工单', states: ['draft', 'assigned', 'pending_sign', 'closed'] }],
  actions: [
    { action_id: 'reroute', object_id: 'ticket', from_states: ['draft'], to_state: 'assigned', sign: false, when: '改派', to: { bots: ['b.triage'], orgs: [] } },
    { action_id: 'submit', object_id: 'ticket', from_states: ['assigned'], to_state: 'pending_sign', sign: false, when: '提交', to: { bots: [], orgs: ['u1'] } },
    { action_id: 'approve', object_id: 'ticket', from_states: ['pending_sign'], to_state: 'closed', sign: true, when: '签收', to: { bots: [], orgs: [] } },
  ],
  transitions: [{ action_id: 'reroute', from: 'draft', to: 'assigned' }, { action_id: 'submit', from: 'assigned', to: 'pending_sign' }, { action_id: 'approve', from: 'pending_sign', to: 'closed' }],
  reject_reasons: ['SIGNER_REJECTED'],
};

/** 本地构造三段式 t3：payload 为可解析 base64url JSON（不验签） */
function makeToken(scope, orgId = 'o1') {
  const payload = { org_id: orgId, im_source: 'manual', im_userid: 'u1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, scope };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = Buffer.from('test-sig-' + scope.join('.')).toString('base64url');
  return `t3.${body}.${sig}`;
}

function sha256Of(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 起进程内 mock 中心：记录方法与路径；healthz/meta 响应状态与体可配 */
function mockCenter({ healthStatus = 200, healthBody = { ok: true }, metaStatus = 200, metaBody = null } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, path: new URL(req.url, 'http://center.local').pathname });
    let status = 200;
    let body = { ok: true };
    if (req.url === '/healthz') { status = healthStatus; body = healthBody; }
    else if (req.url === '/v1/ontology/meta') { status = metaStatus; body = metaBody; }
    else { status = 404; body = { ok: false, error: { code: 'NOT_FOUND' } }; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return { server, calls, started: false };
}

async function listenMock(mock) {
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  mock.started = true;
  return `http://127.0.0.1:${mock.server.address().port}`;
}

function stopMock(mock) {
  if (!mock.started) return Promise.resolve();
  return new Promise((r) => { mock.server.close(() => { mock.server.closeAllConnections?.(); r(); }); });
}

/** 写临时 env 文件；entries = [[key, value], ...] */
function writeEnv(entries) {
  const file = path.join(tmp, `env-${crypto.randomBytes(6).toString('hex')}.env`);
  fs.writeFileSync(file, entries.map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  return file;
}

/** 进程内跑预检：env 文件 + overrides 注入；返回 exitCode / 单行 output / 解析结果 */
async function runPre(envFile, overrides = {}) {
  const r = await runPreflight({ envFile, overrides });
  const lines = r.output.split('\n').filter((l) => l.trim() !== '');
  let parsed = null;
  if (lines.length === 1) { try { parsed = JSON.parse(lines[0]); } catch { parsed = null; } }
  return { exitCode: r.exitCode, output: r.output, parsed, lines };
}

const localFile = path.join(tmp, 'export.json');
fs.writeFileSync(localFile, JSON.stringify(RAW, null, 2));
const localMeta = readOntologyMeta(localFile);
const metaBody = { ok: true, digest: localMeta.digest, digest_alg: ONTOLOGY_DIGEST_ALG, object_ids: localMeta.object_ids, updated_at: localMeta.updated_at };

const baseEntries = (base, orgToken, botToken, extra = {}) => [
  ['SOFAGENT_T3_TOKEN', orgToken],
  ['SOFAGENT_T3_BOT_TOKEN', botToken],
  ['STATION_BRIDGE_HTTP', extra.STATION_BRIDGE_HTTP ?? '0'],
  ['SOFAGENT_API_BASE', base],
  ['S1A_HOME', path.join(tmp, 's1a')],
  ['SOFAGENT_SEAL_BIN', '/tmp/fake-seal'],
  ['FEISHU_APP_ID', 'cli_test'],
  ['ONTOLOGY_PATH', localFile],
];

test('1. 全过：mock /healthz 200 {ok:true}、meta 与本地同法 digest、双令牌 9 scope、其余 env 齐全 → exitCode 0，单行 JSON ok:true，十三键全 ok，station_bridge_http.detail=0', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const envFile = writeEnv(baseEntries(base, orgToken, botToken));
    const before = { env: sha256Of(envFile), ont: sha256Of(localFile) };
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.lines.length, 1, 'stdout 须单行 JSON');
    assert.equal(r.parsed.ok, true);
    assert.deepEqual(Object.keys(r.parsed.checks).sort(), [
      'center_healthz', 'center_ontology_meta', 'domain_isolation', 'env_file', 'env_keys',
      'instance_partition', 'local_ontology_meta', 'ontology_digest_match', 's1a_homes',
      'station_bridge_http', 't3_bot_token', 't3_token', 'token_scopes',
    ].sort());
    for (const [k, c] of Object.entries(r.parsed.checks)) assert.equal(c.ok, true, `${k} 应过：${c.detail}`);
    assert.equal(r.parsed.checks.station_bridge_http.detail, '0');
    const after = { env: sha256Of(envFile), ont: sha256Of(localFile) };
    assert.deepEqual(before, after, 'env 文件与本体文件运行前后不变');
  } finally { await stopMock(mock); }
});

test('2. 缺 SOFAGENT_T3_TOKEN → exitCode 3，t3_token.ok:false', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  try {
    const botToken = makeToken(['handoff:write'], 'b1');
    const entries = baseEntries(base, '__MISSING__', botToken).filter(([k]) => k !== 'SOFAGENT_T3_TOKEN');
    const envFile = writeEnv(entries);
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.t3_token.ok, false);
    assert.notEqual(r.parsed.ok, true);
  } finally { await stopMock(mock); }
});

test('3. org 票 scope 少 board:write → exitCode 3，token_scopes.ok:false 且 detail 含 board:write', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  try {
    const orgToken = makeToken(ORG_SCOPES.filter((s) => s !== 'board:write'));
    const botToken = makeToken(['handoff:write'], 'b1');
    const envFile = writeEnv(baseEntries(base, orgToken, botToken));
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.token_scopes.ok, false);
    assert.ok(r.parsed.checks.token_scopes.detail.includes('board:write'));
  } finally { await stopMock(mock); }
});

test('4. 中心 digest 与本地不一致（换 digest）→ exitCode 3，ontology_digest_match.ok:false', async () => {
  const badMeta = { ...metaBody, digest: 'sha256:' + 'b'.repeat(64) };
  const mock = mockCenter({ metaBody: badMeta });
  const base = await listenMock(mock);
  try {
    const orgToken = makeToken(ORG_SCOPES);
    const botToken = makeToken(['handoff:write'], 'b1');
    const envFile = writeEnv(baseEntries(base, orgToken, botToken));
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.ontology_digest_match.ok, false);
    assert.equal(r.parsed.checks.ontology_digest_match.detail, '不一致');
  } finally { await stopMock(mock); }
});

test('5. /healthz 回 500 → exitCode 3，center_healthz.ok:false', async () => {
  const mock = mockCenter({ healthStatus: 500, metaBody });
  const base = await listenMock(mock);
  try {
    const orgToken = makeToken(ORG_SCOPES);
    const botToken = makeToken(['handoff:write'], 'b1');
    const envFile = writeEnv(baseEntries(base, orgToken, botToken));
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.center_healthz.ok, false);
  } finally { await stopMock(mock); }
});

test('6. /v1/ontology/meta 回 401 / 403 → exitCode 3，center_ontology_meta.ok:false', async () => {
  for (const metaStatus of [401, 403]) {
    const mock = mockCenter({ metaStatus, metaBody: { ok: false, error: { code: metaStatus === 401 ? 'UNAUTHORIZED' : 'PERMISSION_DENIED' } } });
    const base = await listenMock(mock);
    try {
      const orgToken = makeToken(ORG_SCOPES);
      const botToken = makeToken(['handoff:write'], 'b1');
      const envFile = writeEnv(baseEntries(base, orgToken, botToken));
      const r = await runPre(envFile);
      assert.equal(r.exitCode, 3, r.output);
      assert.equal(r.parsed.checks.center_ontology_meta.ok, false, `meta ${metaStatus} 应未过`);
    } finally { await stopMock(mock); }
  }
});

test('7. 缺 SEAL_BIN / 或缺全部 FEISHU_* 键 → exitCode 3，env_keys.ok:false', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const noSeal = writeEnv(baseEntries(base, orgToken, botToken).filter(([k]) => k !== 'SOFAGENT_SEAL_BIN'));
    const r1 = await runPre(noSeal);
    assert.equal(r1.exitCode, 3, r1.output);
    assert.equal(r1.parsed.checks.env_keys.ok, false);

    const noFeishu = writeEnv(baseEntries(base, orgToken, botToken).filter(([k]) => !k.startsWith('FEISHU_')));
    const r2 = await runPre(noFeishu);
    assert.equal(r2.exitCode, 3, r2.output);
    assert.equal(r2.parsed.checks.env_keys.ok, false);
  } finally { await stopMock(mock); }
});

test('8. 不泄值：各例 stdout 不含令牌明文/任一段/secret；station_bridge_http 恒 ok:true（值 1 或缺省）', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  const leaky = [];
  try {
    const secretEntries = [['SOFAGENT_TOKEN_SECRET', SECRET_VALUE]];
    const onFile = writeEnv([...baseEntries(base, orgToken, botToken, { STATION_BRIDGE_HTTP: '1' }), ...secretEntries]);
    const unsetFile = writeEnv([...baseEntries(base, orgToken, botToken).filter(([k]) => k !== 'STATION_BRIDGE_HTTP'), ...secretEntries]);
    const r1 = await runPre(onFile);
    const r2 = await runPre(unsetFile);
    for (const r of [r1, r2]) {
      assert.equal(r.parsed.checks.station_bridge_http.ok, true);
      leaky.push(r.output);
    }
    const all = leaky.join('\n');
    assert.ok(!all.includes(orgToken), '不含 org 票明文');
    assert.ok(!all.includes(botToken), '不含 bot 票明文');
    for (const seg of [...orgToken.split('.').slice(1), ...botToken.split('.').slice(1)]) {
      if (seg.length >= 16) assert.ok(!all.includes(seg), `不含令牌段 ${seg.slice(0, 8)}…`);
    }
    assert.ok(!all.includes(SECRET_VALUE), '不含 SOFAGENT_TOKEN_SECRET 值');
  } finally { await stopMock(mock); }
});

test('9. 只读：mock 收到的方法集合 ⊆ {GET}，路径集合 ⊆ {/healthz,/v1/ontology/meta}；env 与本体文件前后 sha256 相等', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const envFile = writeEnv(baseEntries(base, orgToken, botToken));
    const before = { env: sha256Of(envFile), ont: sha256Of(localFile) };
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 0, r.output);
    const methods = new Set(mock.calls.map((c) => c.method));
    const paths = new Set(mock.calls.map((c) => c.path));
    assert.deepEqual([...methods].sort(), ['GET']);
    assert.ok([...paths].every((p) => ['/healthz', '/v1/ontology/meta'].includes(p)), JSON.stringify([...paths]));
    const after = { env: sha256Of(envFile), ont: sha256Of(localFile) };
    assert.deepEqual(before, after);
  } finally { await stopMock(mock); }
});

test('10. Console GET /healthz：不带 Authorization → 200 且键集合恰 [ok]、ok===true；POST /healthz → 404', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'srv-'));
  const dbFile = path.join(dir, 'console.db');
  const seeded = spawnSync(process.execPath, [path.join(REPO, 'apps/console/test/seed.mjs'), '--db', dbFile, '--upto', '2'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const db = openDb(dbFile);
  const srv = createConsoleServer({ db, ontology: null });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const get = await fetch(`${base}/healthz`, { method: 'GET', redirect: 'manual' });
    assert.equal(get.status, 200);
    const getBody = await get.json();
    assert.deepEqual(Object.keys(getBody).sort(), ['ok']);
    assert.equal(getBody.ok, true);
    const post = await fetch(`${base}/healthz`, { method: 'POST', redirect: 'manual' });
    assert.equal(post.status, 404);
  } finally {
    await new Promise((r) => srv.close(r));
    srv.closeAllConnections?.();
    db.close();
  }
});

test('11a. 非回环 base（http://10.0.0.2:8787）→ center_healthz / center_ontology_meta 均 ok:false（API_BASE_NOT_LOOPBACK），mock 零请求', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  try {
    const orgToken = makeToken(ORG_SCOPES);
    const botToken = makeToken(['handoff:write'], 'b1');
    const nonLoopback = 'http://10.0.0.2:8787';
    const envFile = writeEnv(baseEntries(nonLoopback, orgToken, botToken));
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.center_healthz.ok, false);
    assert.equal(r.parsed.checks.center_healthz.detail, 'API_BASE_NOT_LOOPBACK');
    assert.equal(r.parsed.checks.center_ontology_meta.ok, false);
    assert.equal(r.parsed.checks.center_ontology_meta.detail, 'API_BASE_NOT_LOOPBACK');
    assert.equal(mock.calls.length, 0, '非回环闸内不得发出任何请求');
  } finally { await stopMock(mock); }
});

test('11b. env 文件不可读 → 有效 env 为空（不回落 process.env）：env_file / 双令牌 / token_scopes / env_keys 全未过，station_bridge_http.detail=未设；process.env 注入真票/secret 也不拾起、不泄值', async () => {
  const mock = mockCenter({ metaBody });
  await listenMock(mock);
  const leakOrg = makeToken(ORG_SCOPES);
  process.env.SOFAGENT_T3_TOKEN = leakOrg;
  process.env.SOFAGENT_TOKEN_SECRET = SECRET_VALUE;
  try {
    const missingFile = path.join(tmp, `env-missing-${crypto.randomBytes(6).toString('hex')}.env`);
    const r = await runPre(missingFile);
    assert.equal(r.exitCode, 3, r.output);
    assert.equal(r.parsed.checks.env_file.ok, false);
    assert.equal(r.parsed.checks.t3_token.ok, false);
    assert.equal(r.parsed.checks.t3_bot_token.ok, false);
    assert.equal(r.parsed.checks.token_scopes.ok, false);
    assert.equal(r.parsed.checks.env_keys.ok, false);
    assert.equal(r.parsed.checks.station_bridge_http.ok, true);
    assert.equal(r.parsed.checks.station_bridge_http.detail, '未设');
    assert.equal(mock.calls.length, 0, '无有效 base/令牌时不得发请求');
    assert.ok(!r.output.includes(leakOrg), 'process.env 注入的 org 票不得被拾起或泄出');
    assert.ok(!r.output.includes(SECRET_VALUE), 'secret 值不得泄出');
  } finally {
    delete process.env.SOFAGENT_T3_TOKEN;
    delete process.env.SOFAGENT_TOKEN_SECRET;
    await stopMock(mock);
  }
});

test('11c. 顶层兜底十三键形状：fallbackChecks(code) 恰为固定十三键，每项 {ok:false, detail:code}，无 fallback 键', () => {
  const fb = fallbackChecks('INTERNAL');
  assert.deepEqual(Object.keys(fb).sort(), [
    'center_healthz', 'center_ontology_meta', 'domain_isolation', 'env_file', 'env_keys',
    'instance_partition', 'local_ontology_meta', 'ontology_digest_match', 's1a_homes',
    'station_bridge_http', 't3_bot_token', 't3_token', 'token_scopes',
  ].sort());
  for (const v of Object.values(fb)) {
    assert.equal(v.ok, false);
    assert.equal(v.detail, 'INTERNAL');
  }
  assert.equal('fallback' in fb, false);
});

test('11d. 回环但拒连（127.0.0.1 关闭端口）→ center_healthz / center_ontology_meta 均 CONSOLE_HTTP_UNAVAILABLE（两项同码，不误标 API_BASE_NOT_LOOPBACK）', async () => {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const refusedPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  probe.closeAllConnections?.();
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  const refused = `http://127.0.0.1:${refusedPort}`;
  const envFile = writeEnv(baseEntries(refused, orgToken, botToken));
  const r = await runPre(envFile);
  assert.equal(r.exitCode, 3, r.output);
  assert.equal(r.parsed.checks.center_healthz.ok, false);
  assert.equal(r.parsed.checks.center_healthz.detail, 'CONSOLE_HTTP_UNAVAILABLE');
  assert.equal(r.parsed.checks.center_ontology_meta.ok, false);
  assert.equal(r.parsed.checks.center_ontology_meta.detail, 'CONSOLE_HTTP_UNAVAILABLE');
  assert.notEqual(r.parsed.checks.center_healthz.detail, 'API_BASE_NOT_LOOPBACK');
});

test('11e. 坏 URL（new URL 抛错）→ center_healthz.detail=CONSOLE_HTTP_UNAVAILABLE（不误标回环闸拒）', async () => {
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  const envFile = writeEnv(baseEntries('http://%zz', orgToken, botToken));
  const r = await runPre(envFile);
  assert.equal(r.exitCode, 3, r.output);
  assert.equal(r.parsed.checks.center_healthz.ok, false);
  assert.equal(r.parsed.checks.center_healthz.detail, 'CONSOLE_HTTP_UNAVAILABLE');
});

// ── RP-30 多实例扩项三键（instance_partition / s1a_homes / domain_isolation）正/负例 ──
const homeA = path.join(tmp, 'rp30-home-a');
const homeB = path.join(tmp, 'rp30-home-b');
fs.mkdirSync(homeA, { recursive: true });
fs.mkdirSync(homeB, { recursive: true });
const HOMES_A = JSON.stringify({ 'd-a': homeA });

test('12. 多实例正例：合法实例标识 + 域已配 + 多 home 映射含本域且均为目录 → 三键全 ok，exitCode 0', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const extra = { STATION_BRIDGE_INSTANCE: 'inst-a', STATION_BRIDGE_DOMAIN: 'd-a', SOFAGENT_S1A_HOMES: HOMES_A };
    const envFile = writeEnv([...baseEntries(base, orgToken, botToken, extra), ...Object.entries(extra)]);
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 0, r.output);
    for (const k of ['instance_partition', 's1a_homes', 'domain_isolation']) {
      assert.equal(r.parsed.checks[k].ok, true, `${k} 应过：${r.parsed.checks[k].detail}`);
    }
  } finally { await stopMock(mock); }
});

// 旧幻影键（R1-01）：桥真实契约为 STATION_BRIDGE_DOMAIN；旧键名在源码/手册已清零，本用例以拼接字面量引用，仓内不残留旧键名。
const LEGACY_DOMAIN_KEY = 'STATION_' + 'DOMAIN';
test('12b. 桥契约键正例：只设 STATION_BRIDGE_DOMAIN=d-a（旧幻影键未设）+ 合法实例 + 多 home 含本域 → instance_partition / domain_isolation 双 ok 且非 legacy 文案（R1-01 键名漂移锁定）', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  delete process.env[LEGACY_DOMAIN_KEY];
  try {
    assert.equal(process.env[LEGACY_DOMAIN_KEY], undefined, '前置：旧幻影键未注入');
    const extra = { STATION_BRIDGE_INSTANCE: 'inst-a', STATION_BRIDGE_DOMAIN: 'd-a', SOFAGENT_S1A_HOMES: HOMES_A };
    const envFile = writeEnv([...baseEntries(base, orgToken, botToken, extra), ...Object.entries(extra)]);
    const r = await runPre(envFile);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.parsed.checks.instance_partition.ok, true, r.parsed.checks.instance_partition.detail);
    assert.equal(r.parsed.checks.domain_isolation.ok, true, r.parsed.checks.domain_isolation.detail);
    assert.ok(!r.parsed.checks.instance_partition.detail.includes('legacy'), 'instance_partition 非 legacy 文案');
    assert.ok(!r.parsed.checks.domain_isolation.detail.includes('legacy'), 'domain_isolation 非 legacy 文案');
    assert.ok(!r.output.includes(LEGACY_DOMAIN_KEY), '输出不得出现旧幻影键名');
  } finally { await stopMock(mock); }
});

test('13. instance_partition 负例：实例标识非法 / 缺 STATION_BRIDGE_DOMAIN → not ok，detail 点名，不回显值', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const badInst = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_INSTANCE', 'bad/id'], ['STATION_BRIDGE_DOMAIN', 'd-a'], ['SOFAGENT_S1A_HOMES', HOMES_A],
    ]));
    const r1 = await runPre(badInst);
    assert.equal(r1.exitCode, 3, r1.output);
    assert.equal(r1.parsed.checks.instance_partition.ok, false);
    assert.ok(r1.parsed.checks.instance_partition.detail.includes('实例标识非法'));
    assert.ok(!r1.output.includes('bad/id'), '实例标识非法值不得回显');

    const noDomain = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_INSTANCE', 'inst-a'], ['SOFAGENT_S1A_HOMES', HOMES_A],
    ]));
    const r2 = await runPre(noDomain);
    assert.equal(r2.exitCode, 3, r2.output);
    assert.equal(r2.parsed.checks.instance_partition.ok, false);
    assert.ok(r2.parsed.checks.instance_partition.detail.includes('STATION_BRIDGE_DOMAIN'));
  } finally { await stopMock(mock); }
});

test('14. s1a_homes 负例：坏 JSON 解析非法；映射 home 非目录 → not ok，detail 点名域，不含原值', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const badJson = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_DOMAIN', 'd-a'], ['SOFAGENT_S1A_HOMES', '{not-json'],
    ]));
    const r1 = await runPre(badJson);
    assert.equal(r1.exitCode, 3, r1.output);
    assert.equal(r1.parsed.checks.s1a_homes.ok, false);
    assert.ok(r1.parsed.checks.s1a_homes.detail.includes('解析非法'));
    assert.ok(!r1.output.includes('{not-json'), '非法 JSON 原值不得回显');

    const nonDir = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_DOMAIN', 'd-a'],
      ['SOFAGENT_S1A_HOMES', JSON.stringify({ 'd-a': path.join(tmp, 'rp30-no-such-dir') })],
    ]));
    const r2 = await runPre(nonDir);
    assert.equal(r2.exitCode, 3, r2.output);
    assert.equal(r2.parsed.checks.s1a_homes.ok, false);
    assert.ok(r2.parsed.checks.s1a_homes.detail.includes('d-a'));
    assert.ok(r2.parsed.checks.s1a_homes.detail.includes('非目录'));
  } finally { await stopMock(mock); }
});

test('15. domain_isolation 负例：STATION_BRIDGE_DOMAIN 已配但多 home 映射不含本域 → not ok；未配多 home 回落遗留 ok', async () => {
  const mock = mockCenter({ metaBody });
  const base = await listenMock(mock);
  const orgToken = makeToken(ORG_SCOPES);
  const botToken = makeToken(['handoff:write'], 'b1');
  try {
    const missing = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_INSTANCE', 'inst-b'], ['STATION_BRIDGE_DOMAIN', 'd-b'], ['SOFAGENT_S1A_HOMES', HOMES_A],
    ]));
    const r1 = await runPre(missing);
    assert.equal(r1.exitCode, 3, r1.output);
    assert.equal(r1.parsed.checks.domain_isolation.ok, false);
    assert.ok(r1.parsed.checks.domain_isolation.detail.includes('无专属 home 映射'));
    assert.ok(r1.parsed.checks.domain_isolation.detail.includes('d-b'));

    const legacySingle = writeEnv(baseEntries(base, orgToken, botToken).concat([
      ['STATION_BRIDGE_DOMAIN', 'd-b'],
    ]));
    const r2 = await runPre(legacySingle);
    assert.equal(r2.parsed.checks.domain_isolation.ok, true);
    assert.ok(r2.parsed.checks.domain_isolation.detail.includes('legacy'));
  } finally { await stopMock(mock); }
});

test('11. CLI 子进程离线冒烟：隔离到不存在的 env 文件、无中心、注入 t3 票与 secret → exitCode 3，env_file 未落宿主默认 /etc/sofagent/env，stdout 单行合法 JSON（不崩、不吐票值/secret）', () => {
  const smokeOrg = makeToken(ORG_SCOPES);
  const isolatedEnvFile = path.join(tmp, 'host-isolated-no-env.env');
  assert.ok(!fs.existsSync(isolatedEnvFile), '隔离 env 路径默认不存在');
  const childEnv = { SOFAGENT_TOKEN_SECRET: SECRET_VALUE, SOFAGENT_T3_TOKEN: smokeOrg, SOFAGENT_ENV_FILE: isolatedEnvFile };
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(SOFAGENT_|STATION_|S1A_|SEAL_|FEISHU_|ONTOLOGY_|DSH_)/.test(k)) continue;
    childEnv[k] = v;
  }
  const r = spawnSync(process.execPath, [PREFLIGHT], { env: childEnv, encoding: 'utf8', cwd: REPO });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.ok, false);
  assert.equal(Object.keys(parsed.checks).length, 13);
  assert.equal(parsed.checks.env_file.ok, false);
  assert.ok(parsed.checks.env_file.detail.includes(isolatedEnvFile), 'env_file.detail 指向隔离路径，未回落宿主默认 /etc/sofagent/env');
  assert.ok(!r.stdout.includes(SECRET_VALUE));
  assert.ok(!r.stderr.includes(SECRET_VALUE));
  assert.ok(!r.stdout.includes(smokeOrg));
  assert.ok(!r.stderr.includes(smokeOrg));
});
