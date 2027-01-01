import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { warmupT3Tokens, warmupSafeCode, WARMUP_CODE_RE } from '../src/t3-refresh.mjs';
import { pollRound, warmupBridgeTokens } from '../src/ledger-bridge.mjs';

// ── 夹具 ──────────────────────────────────────────────────────────────────
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
function mkT3({ expSec, scope = ['object:read'], jti = 'j1' }) {
  const payload = { jti, exp: expSec, scope, im_source: 'manual', im_userid: 'u1' };
  return `t3.${b64u(payload)}.sig-${jti}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 65536) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}

/** 进程内模拟 console：仅 refresh / handoff；旧票刷回即 403；计数 200 次数与 Authorization */
async function makeMockConsole(initial) {
  const state = {
    org: { token: initial.org, scope: initial.orgScope || ['object:read'] },
    bot: { token: initial.bot, scope: initial.botScope || ['handoff:write'] },
  };
  const calls = { refresh: 0, refresh200: 0, handoff: 0, authorizations: [], handoffAuthorizations: [] };
  const server = http.createServer(async (req, res) => {
    const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
    let body = {};
    try { body = await readBody(req); } catch { body = {}; }
    const json = (status, obj) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && req.url === '/v1/token/refresh') {
      calls.refresh += 1;
      const kind = state.org.token === bearer ? 'org' : state.bot.token === bearer ? 'bot' : null;
      if (!kind) return json(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: '旧票已撤' } });
      const cur = state[kind];
      if (Array.isArray(body.scope) && !body.scope.every((s) => cur.scope.includes(s))) {
        return json(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'scope 扩大' } });
      }
      const expSec = Math.floor(Date.now() / 1000) + 600;
      const newTok = mkT3({ expSec, scope: cur.scope, jti: crypto.randomUUID() });
      cur.token = newTok;
      calls.refresh200 += 1;
      return json(200, { ok: true, token: newTok, claims: { exp: expSec, scope: cur.scope } });
    }
    if (req.method === 'POST' && req.url === '/v1/handoff') {
      calls.handoff += 1;
      calls.handoffAuthorizations.push(bearer);
      if (bearer !== state.bot.token) return json(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad bot' } });
      return json(200, { ok: true, version: 2 });
    }
    json(404, { ok: false, error: { code: 'NOT_FOUND' } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    state, calls,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function writeEnv(dir, name, content, mode = 0o600) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return file;
}

// ── 用例 1：bot 无 asBot 流量随轮询预刷 ───────────────────────────────────
test('用例1 bot 无 asBot 流量被预刷：refresh 200 恰 1 次（旧 bot 票/旧 scope），org 行与其它行逐字不变，handoff 0，日志 0 行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t1-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgScope = ['object:read'];
  const botScope = ['handoff:write'];
  const orgOld = mkT3({ expSec: nowSec + 3000, scope: orgScope, jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 100, scope: botScope, jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    '# c',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: botOld, orgScope, botScope });
  const refreshBearer = [];
  const refreshBody = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/v1/token/refresh')) {
      refreshBearer.push((init.headers.authorization || '').replace(/^Bearer /, ''));
      refreshBody.push(JSON.parse(init.body));
    }
    return globalThis.fetch(url, init);
  };
  const sink = [];
  let syncCalls = 0;
  try {
    const r = await pollRound({
      opt: {},
      envLike: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: mock.baseUrl },
      deps: { envFile, fetchImpl, warnState: {}, logSink: (l) => sink.push(l) },
      sync: async () => { syncCalls += 1; return []; },
    });
    assert.equal(mock.calls.refresh200, 1, 'refresh 200 恰 1 次');
    assert.equal(refreshBearer.length, 1);
    assert.equal(refreshBearer[0], botOld, '刷新 Bearer = 旧 bot 票');
    assert.deepEqual(refreshBody[0].scope, botScope, 'body.scope = 旧 bot scope');
    assert.equal(mock.calls.handoff, 0, '未发任何 asBot/handoff 请求');
    assert.equal(r.warm.ok, true);
    assert.equal(r.warm.results.org.state, 'ok');
    assert.equal(r.warm.results.bot.state, 'ok');
    assert.equal(sink.length, 0, 'ok 静默，0 行日志');
    assert.equal(syncCalls, 1, 'sync 照常调用 1 次');

    const lines = fs.readFileSync(envFile, 'utf8').split('\n');
    assert.equal(lines[0], 'OTHER=keep');
    assert.equal(lines[1], '# c');
    assert.equal(lines[2], `SOFAGENT_T3_TOKEN=${orgOld}`, 'org 票行逐字未变');
    assert.ok(lines[3].startsWith('SOFAGENT_T3_BOT_TOKEN='));
    assert.ok(!lines[3].includes(botOld), 'bot 旧票已不在 envFile');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp.')), []);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 2：org 临期被预刷，bot 不临期 ────────────────────────────────────
test('用例2 org 临期被预刷：refresh 200 恰 1 次（旧 org 票），envFile 仅 org 行变，bot 行未变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t2-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgScope = ['object:read'];
  const botScope = ['handoff:write'];
  const orgOld = mkT3({ expSec: nowSec + 100, scope: orgScope, jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 3000, scope: botScope, jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: botOld, orgScope, botScope });
  const refreshBearer = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/v1/token/refresh')) {
      refreshBearer.push((init.headers.authorization || '').replace(/^Bearer /, ''));
    }
    return globalThis.fetch(url, init);
  };
  const sink = [];
  try {
    const r = await pollRound({
      opt: {},
      envLike: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: mock.baseUrl },
      deps: { envFile, fetchImpl, warnState: {}, logSink: (l) => sink.push(l) },
      sync: async () => [],
    });
    assert.equal(mock.calls.refresh200, 1, 'refresh 200 恰 1 次');
    assert.equal(refreshBearer[0], orgOld, '刷新 Bearer = 旧 org 票');
    assert.equal(r.warm.ok, true);
    assert.equal(r.warm.results.org.state, 'ok');
    assert.equal(r.warm.results.bot.state, 'ok');
    assert.equal(sink.length, 0);

    const lines = fs.readFileSync(envFile, 'utf8').split('\n');
    assert.equal(lines[0], 'OTHER=keep');
    assert.ok(lines[1].startsWith('SOFAGENT_T3_TOKEN='));
    assert.ok(!lines[1].includes(orgOld), 'org 旧票已不在 envFile');
    assert.equal(lines[2], `SOFAGENT_T3_BOT_TOKEN=${botOld}`, 'bot 票行逐字未变');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 3：两票均不临期 → 零网络、零写、内容与 mtime 不变 ───────────────
test('用例3 未临期不刷：fetch 0 次，envFile 内容与 mtime 不变，warm.ok=true', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t3-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 3000, scope: ['object:read'], jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 3000, scope: ['handoff:write'], jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const before = fs.readFileSync(envFile, 'utf8');
  const mtimeBefore = fs.statSync(envFile).mtimeMs;
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const sink = [];
  const r = await pollRound({
    opt: {},
    envLike: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: 'http://127.0.0.1:1' },
    deps: { envFile, fetchImpl, warnState: {}, logSink: (l) => sink.push(l) },
    sync: async () => [],
  });
  try {
    assert.equal(fetchCount, 0);
    assert.equal(fs.readFileSync(envFile, 'utf8'), before);
    assert.equal(fs.statSync(envFile).mtimeMs, mtimeBefore);
    assert.equal(r.warm.ok, true);
    assert.equal(sink.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 4：失败 fail-closed：错误码透出、envFile 不改、sync 照调、日志脱敏 ──
test('用例4 刷新 403 fail-closed：warm.ok=false、code=PERMISSION_DENIED 透出，envFile 未改写，sync 仍调 1 次，日志不含票值/t3.', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t4-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 3000, scope: ['object:read'], jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 100, scope: ['handoff:write'], jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const before = fs.readFileSync(envFile, 'utf8');
  const fetchImpl = async () => ({
    status: 403,
    text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad' } }),
  });
  const sink = [];
  let syncCalls = 0;
  try {
    const r = await pollRound({
      opt: {},
      envLike: { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: 'http://127.0.0.1:1' },
      deps: { envFile, fetchImpl, warnState: {}, logSink: (l) => sink.push(l) },
      sync: async () => { syncCalls += 1; return []; },
    });
    assert.equal(r.warm.ok, false);
    assert.equal(r.warm.results.bot.state, 'error');
    assert.equal(r.warm.results.bot.code, 'PERMISSION_DENIED');
    assert.equal(r.warm.results.org.state, 'ok');
    assert.equal(fs.readFileSync(envFile, 'utf8'), before, 'envFile 未被改写');
    assert.equal(syncCalls, 1, 'sync 仍被调用（轮询不中断）');
    assert.equal(sink.length, 1);
    assert.match(sink[0], /kind=bot/);
    assert.match(sink[0], /code=PERMISSION_DENIED/);
    assert.ok(!sink[0].includes('t3.'), '日志不含 t3. 段前缀');
    assert.ok(!sink[0].includes(botOld), '日志不含旧 bot 票');
    assert.ok(!sink[0].includes(orgOld), '日志不含 org 票');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 5：off 零调用（含 makeProvider 构造层观测）─────────────────────────
test('用例5 off 零调用：skipped=true、makeProvider/fetch/provider.get 0 调用、envFile 未创建、日志 0 行；on 路径 makeProvider 恰 1 次且入参为同一 envLike', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t5-'));
  const missing = path.join(dir, 'nope.env');
  let fetchCount = 0;
  let providerCalls = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const tokenProvider = { async get() { providerCalls += 1; return null; } };
  const makeCalls = [];
  const makeProvider = (env, d) => { makeCalls.push({ env, d }); return tokenProvider; };
  const sink = [];
  for (const envLike of [{}, { STATION_BRIDGE_HTTP: '0' }]) {
    let syncCalls = 0;
    const r = await pollRound({
      opt: {},
      envLike,
      deps: { envFile: missing, fetchImpl, tokenProvider, makeProvider, warnState: {}, logSink: (l) => sink.push(l) },
      sync: async () => { syncCalls += 1; return []; },
    });
    assert.equal(r.warm.skipped, true);
    assert.equal(r.warm.ok, true);
    assert.equal(syncCalls, 1);
  }
  assert.equal(makeCalls.length, 0, 'off 路径 makeProvider 零调用（早退先于构造）');
  assert.equal(fetchCount, 0);
  assert.equal(providerCalls, 0);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(sink.length, 0);

  // on 路径：makeProvider 恰 1 次、入参 envLike 为同一对象
  const onEnv = { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: 'http://127.0.0.1:1' };
  await pollRound({
    opt: {},
    envLike: onEnv,
    deps: { envFile: missing, makeProvider, tokenProvider, warnState: {}, logSink: (l) => sink.push(l) },
    sync: async () => [],
  });
  assert.equal(makeCalls.length, 1, 'on 路径 makeProvider 恰 1 次');
  assert.equal(makeCalls[0].env, onEnv, 'makeProvider 入参 envLike 为同一对象');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 用例 6：并发只刷一次（两独立 provider 实例争同一 envFile）─────────────
test('用例6 并发单飞：两实例并发预刷，refresh 200 恰 1 次，两方 ok=true，envFile 终值为新票且其它行完整', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p6-t6-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 3000, scope: ['object:read'], jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 100, scope: ['handoff:write'], jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: botOld, orgScope: ['object:read'], botScope: ['handoff:write'] });
  const envLike = { STATION_BRIDGE_HTTP: '1', SOFAGENT_API_BASE: mock.baseUrl };
  const deps = { envFile, warnState: {} };
  try {
    const [a, b] = await Promise.all([
      warmupBridgeTokens(envLike, deps),
      warmupBridgeTokens(envLike, deps),
    ]);
    assert.equal(mock.calls.refresh200, 1, '200 恰一次');
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    const content = fs.readFileSync(envFile, 'utf8');
    assert.ok(content.includes(mock.state.bot.token), 'envFile 终值 = 新 bot 票');
    assert.ok(!content.includes(botOld), '旧 bot 票已不在 envFile');
    assert.ok(content.startsWith('OTHER=keep\n'), '其它行完整');
    assert.ok(content.includes(orgOld), 'org 不临期票原样保留');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 7：warmupT3Tokens 纯函数口径 ─────────────────────────────────────
test('用例7 warmupT3Tokens：null→missing；脏 code/message→回落 T3_WARMUP_FAILED 且不泄 t3.；正常 get→ok、调用顺序 [org, bot]', async () => {
  // (a) get 返回 null → missing
  const p1 = { async get() { return null; } };
  const r1 = await warmupT3Tokens(p1);
  assert.equal(r1.ok, false);
  assert.equal(r1.results.org.state, 'missing');
  assert.equal(r1.results.bot.state, 'missing');

  // (b) 抛错且 e.code 含非法字符、message 含 t3. 密文形态 → 码回落，结果不带 message/密文
  const p2 = { async get() { const e = new Error('x t3.secret.sig'); e.code = 'E_BAD t3.x'; throw e; } };
  const r2 = await warmupT3Tokens(p2);
  assert.equal(r2.ok, false);
  assert.equal(r2.results.org.state, 'error');
  assert.equal(r2.results.org.code, 'T3_WARMUP_FAILED');
  assert.equal(r2.results.bot.code, 'T3_WARMUP_FAILED');
  assert.ok(!JSON.stringify(r2).includes('t3.'), '结果不含 t3. 段');
  assert.ok(!JSON.stringify(r2).includes('secret.sig'), '结果不含 message 密文片段');

  // (c) 正常 get → 两键 ok，调用顺序 [org, bot]
  const calls = [];
  const p3 = { async get(kind) { calls.push(kind); return `t3.x.${kind}`; } };
  const r3 = await warmupT3Tokens(p3);
  assert.equal(r3.ok, true);
  assert.deepEqual(Object.keys(r3.results), ['org', 'bot']);
  assert.deepEqual(calls, ['org', 'bot']);
  assert.equal(r3.results.org.state, 'ok');
  assert.equal(r3.results.bot.state, 'ok');
});

// ── 用例 8：pollRound 兜底（warmup 吞错不中断；sync 抛错照旧上抛）──────────
test('用例8 pollRound 兜底：provider 抛 BOOM 被吞、warm.ok=false 且 sync 仍调；sync 抛错时 pollRound 照旧 reject', async () => {
  // (a) tokenProvider 抛错：warmupT3Tokens 已吞，不走 pollRound catch；sync 仍被调
  const provider = { async get() { throw Object.assign(new Error('boom'), { code: 'BOOM' }); } };
  const sink = [];
  let syncCalls = 0;
  const r = await pollRound({
    opt: {},
    envLike: { STATION_BRIDGE_HTTP: '1' },
    deps: { tokenProvider: provider, warnState: {}, logSink: (l) => sink.push(l) },
    sync: async () => { syncCalls += 1; return []; },
  });
  assert.equal(r.warm.ok, false);
  assert.equal(r.warm.results.org.code, 'BOOM');
  assert.equal(r.warm.results.bot.code, 'BOOM');
  assert.equal(syncCalls, 1);
  assert.equal(sink.length, 2, 'org/bot 各 1 行 error 日志');
  assert.ok(sink.some((l) => /kind=org/.test(l) && /code=BOOM/.test(l)));
  assert.ok(sink.some((l) => /kind=bot/.test(l) && /code=BOOM/.test(l)));
  assert.ok(sink.every((l) => !l.includes('t3.') && !l.includes('boom')), '日志不含票值/message');
  assert.equal(r.warm.error, undefined, '未走到 pollRound 兜底分支');

  // (b) sync 抛错 → pollRound 照旧上抛（daemon 既有 catch 处理）
  await assert.rejects(
    () => pollRound({ opt: {}, envLike: {}, deps: { warnState: {} }, sync: async () => { throw new Error('round-fail'); } }),
    /round-fail/,
  );
});

// ── 用例 9：C1 安全码单一真源去点 + C2 kind 闭集防御 ──────────────────────
test('用例9 C1 安全码：正则不含 `.`、含点/空格串回落 T3_WARMUP_FAILED；C2 kind 闭集：非法项丢弃不入 results/日志、rejectedKinds 计数、合法项去重保序', async () => {
  // C1：WARMUP_CODE_RE 字符集不含点；含点/空格/无 code 均回落，合法码原样透出
  assert.ok(!WARMUP_CODE_RE.source.includes('.'), '正则字符集不含 `.`');
  assert.equal(warmupSafeCode({ code: 'PERMISSION_DENIED' }), 'PERMISSION_DENIED');
  assert.equal(warmupSafeCode({ code: 'a.b' }), 'T3_WARMUP_FAILED');
  assert.equal(warmupSafeCode({ code: 'E_BAD t3.x' }), 'T3_WARMUP_FAILED');
  assert.equal(warmupSafeCode({ message: 'secret t3.x.y', code: undefined }), 'T3_WARMUP_FAILED');
  assert.equal(warmupSafeCode(null), 'T3_WARMUP_FAILED');

  // C2：非法 kind 丢弃、不入 results 键、不入结果 JSON；重复合法项去重保序；rejectedKinds 计数
  const calls = [];
  const provider = { async get(kind) { calls.push(kind); return `t3.x.${kind}`; } };
  const r = await warmupT3Tokens(provider, { kinds: ['org', 'evil', 'bot', 'org', 'bot', 'handoff'] });
  assert.deepEqual(calls, ['org', 'bot'], '仅合法 kind 被调用，保序去重');
  assert.deepEqual(Object.keys(r.results), ['org', 'bot']);
  assert.equal(r.rejectedKinds, 2, 'evil / handoff 两个非法 kind 计数');
  assert.equal(r.ok, false, '存在非法 kind 时 ok=false');
  assert.ok(!JSON.stringify(r).includes('evil'), '结果不含非法 kind 键');
  assert.ok(!JSON.stringify(r).includes('handoff'), '结果不含非法 kind 键');

  // kinds 非数组 → 缺省 DEFAULT_WARMUP_KINDS
  const calls2 = [];
  const p2 = { async get(kind) { calls2.push(kind); return 't3.x'; } };
  const r2 = await warmupT3Tokens(p2, { kinds: null });
  assert.deepEqual(calls2, ['org', 'bot']);
  assert.equal(r2.rejectedKinds, 0);
  assert.equal(r2.ok, true);
});

// ── 用例 10：C4 跨轮日志去重——持久失败同态只 1 组；code 变再打；转 ok 静默；再失败再打 ──
test('用例10 跨轮去重：持久 403 连跑 3 轮只 1 组行；code 变 +1 组；转 ok 静默；再失败 +1 组', async () => {
  const sink = [];
  const warnState = {};
  let mode = 'fail';
  let failCode = 'PERMISSION_DENIED';
  const provider = {
    async get(kind) {
      if (mode === 'fail') { const e = new Error('boom'); e.code = failCode; throw e; }
      return `t3.x.${kind}`;
    },
  };
  const deps = { tokenProvider: provider, warnState, logSink: (l) => sink.push(l) };
  const envLike = { STATION_BRIDGE_HTTP: '1' };

  // 轮 1–3：同 403 持久失败 → 仅 1 组（org/bot 各 1 行）
  for (let i = 0; i < 3; i += 1) await warmupBridgeTokens(envLike, deps);
  assert.equal(sink.length, 2, '3 轮同态只打 1 组 2 行');

  // 轮 4：code 变 TOKEN_EXPIRED → 签名变，再打 1 组 2 行
  failCode = 'TOKEN_EXPIRED';
  await warmupBridgeTokens(envLike, deps);
  assert.equal(sink.length, 4, 'code 变后再打 1 组 2 行');
  assert.ok(sink.some((l) => /code=TOKEN_EXPIRED/.test(l)));

  // 轮 5：转 ok → 静默 0 行
  mode = 'ok';
  await warmupBridgeTokens(envLike, deps);
  assert.equal(sink.length, 4, '转 ok 后不新增日志行');

  // 轮 6：再失败 → 签名再次变，再打 1 组 2 行
  mode = 'fail';
  failCode = 'PERMISSION_DENIED';
  await warmupBridgeTokens(envLike, deps);
  assert.equal(sink.length, 6, '再失败后再打 1 组 2 行');
});

// ── 用例 11：C4 snapshot 降级态跨轮去重——3 轮同态只 1 降级行 + 1 missing 行 ──
test('用例11 snapshot 降级：mode=snapshot/degradedReason 连跑 3 轮同态，降级行 1 行 + missing 行 1 行，3 轮不增', async () => {
  const sink = [];
  const warnState = {};
  const snapshotProvider = {
    mode: 'snapshot',
    degradedReason: 'ENV_FILE_MISSING',
    async get(kind) { return kind === 'bot' ? null : 't3.x.org'; },
  };
  const deps = { tokenProvider: snapshotProvider, warnState, logSink: (l) => sink.push(l) };
  const envLike = { STATION_BRIDGE_HTTP: '1' };
  for (let i = 0; i < 3; i += 1) await warmupBridgeTokens(envLike, deps);
  assert.equal(sink.length, 2, '降级行 1 + missing 行 1，3 轮不增');
  assert.ok(sink.some((l) => /mode=snapshot/.test(l) && /reason=ENV_FILE_MISSING/.test(l)), '降级行 1 行');
  assert.ok(sink.some((l) => /kind=bot/.test(l) && /state=missing/.test(l)), 'missing 行 1 行');
  assert.equal(sink.filter((l) => /降级观测/.test(l)).length, 1, '降级行跨轮去重仅 1 行');
});
