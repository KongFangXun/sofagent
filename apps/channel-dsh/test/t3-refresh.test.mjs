import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createConsoleHttpClient, ConsoleHttpError } from '../src/console-http-client.mjs';
import {
  parseT3Token, tokenNeedsRefresh, refreshT3Token, createT3TokenProvider,
  readEnvFileTokens, writeEnvFileToken, DEFAULT_REFRESH_THRESHOLD_MS,
} from '../src/t3-refresh.mjs';
import { makeBridgeHttpTokens } from '../src/ledger-bridge.mjs';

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

/** 进程内模拟 console：仅实现 refresh / ontology-meta / handoff；旧票刷回即 403；计数 200 次数与 Authorization */
async function makeMockConsole(initial) {
  const state = {
    org: { token: initial.org, scope: initial.orgScope || ['object:read'] },
    bot: { token: initial.bot, scope: initial.botScope || ['handoff:write'] },
  };
  const calls = { refresh: 0, refresh200: 0, meta: 0, handoff: 0, authorizations: [], handoffAuthorizations: [] };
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
    if (req.method === 'GET' && req.url === '/v1/ontology/meta') {
      calls.meta += 1;
      calls.authorizations.push(bearer);
      if (bearer !== state.org.token) return json(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad token' } });
      return json(200, { ok: true, digest: 'd1', digest_alg: 'sha256', object_ids: [], updated_at: '2027-01-01T00:00:00Z' });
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

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 第 5 轮：生产沙箱以 root 运行，root 绕过 DAC 权限位（chmod 000 仍可读写、只读目录仍可写）；
// 依赖权限位的断言在 root 下跳过，等价失败路径由 ENOTDIR/EISDIR（路径类型解析，与 uid 无关）用例覆盖。
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const SKIP_ROOT_PERM = IS_ROOT ? 'root 绕过权限位：000 文件/只读目录的权限断言不成立；等价覆盖见 11b/22/23b' : false;

// ── 用例 1：未临期不触发 ──────────────────────────────────────────────────
test('用例1 未临期不触发：零网络、零写、文件内容与 mtime 不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t1-'));
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const org = mkT3({ expSec: nowSec + 1000, scope: ['object:read'], jti: 'org-1' });
    const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${org}\n`);
    const mtimeBefore = fs.statSync(envFile).mtimeMs;
    let fetchCount = 0;
    const fetchImpl = async () => { fetchCount += 1; throw new Error('不应发请求'); };
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile, fetchImpl });
    const got = await provider.get('org');
    assert.equal(got, org);
    assert.equal(fetchCount, 0);
    assert.equal(fs.statSync(envFile).mtimeMs, mtimeBefore);
    assert.equal(fs.readFileSync(envFile, 'utf8'), `SOFAGENT_T3_TOKEN=${org}\n`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── 用例 2：临期触发成功 + 原子持久化 ─────────────────────────────────────
test('用例2 临期触发成功：refresh 200 一次、Bearer 旧票、body.scope 沿用；envFile 原子写回，其它键/注释逐字保留，0600，无 tmp 残留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t2-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgScope = ['object:read', 'object:create'];
  const botScope = ['handoff:write'];
  const orgOld = mkT3({ expSec: nowSec + 100, scope: orgScope, jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 1000, scope: botScope, jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    '# comment',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: botOld, orgScope, botScope });
  let refreshBearer = null;
  let refreshBody = null;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/v1/token/refresh')) {
      refreshBearer = (init.headers.authorization || '').replace(/^Bearer /, '');
      refreshBody = JSON.parse(init.body);
    }
    return globalThis.fetch(url, init);
  };
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile, fetchImpl });
    const got = await provider.get('org');
    assert.equal(mock.calls.refresh200, 1);
    assert.notEqual(got, orgOld);
    assert.equal(refreshBearer, orgOld, '刷新请求 Bearer 为旧票');
    assert.deepEqual(refreshBody.scope, orgScope, 'body.scope 显式沿用旧票 scope（不扩权）');

    const lines = fs.readFileSync(envFile, 'utf8').split('\n');
    assert.equal(lines[0], 'OTHER=keep');
    assert.equal(lines[1], '# comment');
    assert.ok(lines[2].startsWith('SOFAGENT_T3_TOKEN='));
    assert.ok(lines[2].includes(got));
    assert.equal(lines[3], `SOFAGENT_T3_BOT_TOKEN=${botOld}`, 'bot 票行未变');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp.')), []);

    const again = await provider.get('org');
    assert.equal(again, got, '新票不临期 → 直接返回');
    assert.equal(mock.calls.refresh200, 1, '不再二次 refresh');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 3：双票独立 + 不回落 ────────────────────────────────────────────
test('用例3 双票独立：仅临期票被刷；bot 缺 → null 不回落 org；client asBot 回 BOT_TOKEN_MISSING 且不发业务请求', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t3-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgScope = ['object:read'];
  const botScope = ['handoff:write'];
  const orgOld = mkT3({ expSec: nowSec + 1000, scope: orgScope, jti: 'org-old' });
  const botOld = mkT3({ expSec: nowSec + 100, scope: botScope, jti: 'bot-old' });
  const envFile = writeEnv(dir, 'env', [
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    `SOFAGENT_T3_BOT_TOKEN=${botOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: botOld, orgScope, botScope });
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const gotBot = await provider.get('bot');
    assert.equal(mock.calls.refresh200, 1, '仅 bot 被刷');
    assert.notEqual(gotBot, botOld);
    const lines = fs.readFileSync(envFile, 'utf8').split('\n');
    assert.equal(lines[0], `SOFAGENT_T3_TOKEN=${orgOld}`, 'org 票行未变');
    assert.ok(lines[1].startsWith('SOFAGENT_T3_BOT_TOKEN='));
    assert.ok(lines[1].includes(gotBot));

    // envFile 无 bot 行且 env 无 bot 键 → get('bot') === null，不刷 org、零 fetch
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t3b-'));
    const envFile2 = writeEnv(dir2, 'env', `SOFAGENT_T3_TOKEN=${orgOld}\n`);
    let fetchCount = 0;
    const fetchImpl = async () => { fetchCount += 1; };
    const p2 = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile: envFile2, fetchImpl });
    assert.equal(await p2.get('bot'), null);
    assert.equal(fetchCount, 0);

    // client（provider）asBot:true → BOT_TOKEN_MISSING，业务口计数 0
    const client = createConsoleHttpClient({ baseUrl: mock.baseUrl, tokenProvider: p2 });
    const r = await client.handoff({ object_ref: 'x' }, { asBot: true });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BOT_TOKEN_MISSING');
    assert.equal(mock.calls.handoff, 0);
    fs.rmSync(dir2, { recursive: true, force: true });
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 4：新票即时用于后续请求 ─────────────────────────────────────────
test('用例4 新票即时用于后续请求：临期触发刷新后，业务请求 Authorization 为新票，无任何请求带旧票', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t4-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'org-old' });
  const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${orgOld}\n`);
  const mock = await makeMockConsole({ org: orgOld, bot: null });
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const client = createConsoleHttpClient({ baseUrl: mock.baseUrl, tokenProvider: provider });
    const meta = await client.getOntologyMeta();
    assert.equal(meta.digest, 'd1');
    assert.equal(mock.calls.refresh200, 1);
    assert.equal(mock.calls.meta, 1);
    assert.equal(mock.calls.authorizations.length, 1);
    assert.notEqual(mock.calls.authorizations[0], orgOld);
    assert.ok(!mock.calls.authorizations.includes(orgOld), '无业务请求带旧票');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 5：refresh 失败 fail-closed ──────────────────────────────────────
test('用例5 刷新失败 fail-closed：抛脱敏 ConsoleHttpError；envFile 不改；写口/读口均不拿过期票发请求；500 → CONSOLE_HTTP_UNAVAILABLE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t5-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'org-old' });
  const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${orgOld}\n`);
  let businessCount = 0;
  const failingFetch = (status, errCode, message) => async () => {
    businessCount += 1;
    const error = errCode ? { code: errCode, message } : { message };
    return { status, text: async () => JSON.stringify({ ok: false, error }) };
  };

  // 403 PERMISSION_DENIED
  const p1 = createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile,
    fetchImpl: failingFetch(403, 'PERMISSION_DENIED', '旧票已撤'),
  });
  let caught = null;
  try { await p1.get('org'); } catch (e) { caught = e; }
  assert.ok(caught instanceof ConsoleHttpError);
  assert.equal(caught.code, 'PERMISSION_DENIED');
  assert.ok(!String(caught.message).includes(orgOld));
  assert.ok(!String(caught.stack || '').includes('t3.'));
  assert.equal(fs.readFileSync(envFile, 'utf8'), `SOFAGENT_T3_TOKEN=${orgOld}\n`, 'envFile 未被改写');

  // client 写口：归一成 lib 形状，业务口计数 0（未带过期票发请求）
  const c1 = createConsoleHttpClient({ baseUrl: 'http://127.0.0.1:1', tokenProvider: p1 });
  const w = await c1.createObject({ object_ref: 'r1' });
  assert.equal(w.ok, false);
  assert.equal(w.error.code, 'PERMISSION_DENIED');
  // 读口：抛脱敏 ConsoleHttpError，业务口计数 0
  await assert.rejects(() => c1.getOntologyMeta(), (e) => e instanceof ConsoleHttpError && e.code === 'PERMISSION_DENIED');

  // 500 → CONSOLE_HTTP_UNAVAILABLE
  const p2 = createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile,
    fetchImpl: failingFetch(500, null, 'boom'),
  });
  await assert.rejects(() => p2.get('org'), (e) => e instanceof ConsoleHttpError && e.code === 'CONSOLE_HTTP_UNAVAILABLE');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 用例 6：并发单飞 ─────────────────────────────────────────────────────
test('用例6 并发单飞：两 provider 同票并发，refresh 200 恰一次，两方终值 === 同一新票，envFile 其它键完整', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t6-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const orgOld = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'org-old' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    `SOFAGENT_T3_TOKEN=${orgOld}`,
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: orgOld, bot: null });
  try {
    const mk = () => createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const [a, b] = await Promise.all([mk().get('org'), mk().get('org')]);
    assert.equal(mock.calls.refresh200, 1, '200 恰一次');
    assert.equal(a, b, '两方返回同一新票');
    const content = fs.readFileSync(envFile, 'utf8');
    assert.ok(content.includes(a));
    assert.ok(content.startsWith('OTHER=keep\n'));
    assert.ok(!content.includes(orgOld));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 7：off 零调用 ───────────────────────────────────────────────────
test('用例7 off 零调用：makeBridgeHttpTokens 返回 null，fetch/provider 替身零计数，envFile 未创建', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t7-'));
  const missing = path.join(dir, 'nope.env');
  let fetchCount = 0;
  let providerCount = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const tokenProvider = { async get() { providerCount += 1; return null; } };
  const cases = [
    { SOFAGENT_API_BASE: 'http://127.0.0.1:1' },
    { SOFAGENT_API_BASE: 'http://127.0.0.1:1', STATION_BRIDGE_HTTP: '0' },
  ];
  for (const envLike of cases) {
    const p = makeBridgeHttpTokens(envLike, { envFile: missing, fetchImpl, tokenProvider });
    assert.equal(p, null);
  }
  assert.equal(fetchCount, 0);
  assert.equal(providerCount, 0);
  assert.equal(fs.existsSync(missing), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 用例 8：阈值/解析边界 ────────────────────────────────────────────────
test('用例8 阈值/解析边界：== 阈值不刷新；±1 两侧；不可解析 true；parseT3Token 合规/坏段/非 t3/非 JSON', () => {
  const now = 1_000_000;
  const th = DEFAULT_REFRESH_THRESHOLD_MS;
  const mk = (expMs) => mkT3({ expSec: Math.floor(expMs / 1000), jti: 'x' });
  assert.equal(tokenNeedsRefresh(mk(now + th), now, th), false, '== 阈值不刷新');
  assert.equal(tokenNeedsRefresh(mk(now + th - 1), now, th), true, '阈值 -1 临期');
  assert.equal(tokenNeedsRefresh(mk(now + th + 1), now, th), false, '阈值 +1 不临期');
  assert.equal(tokenNeedsRefresh('not-a-token', now, th), true, '不可解析 → true');

  const good = mkT3({ expSec: 2000, scope: ['object:read'], jti: 'g' });
  assert.ok(parseT3Token(good));
  assert.equal(parseT3Token('t3.abc'), null, '段数不足');
  assert.equal(parseT3Token('t1.xxx.yyy'), null, '非 t3 前缀');
  const badJson = `t3.${Buffer.from('{not json}').toString('base64url')}.sig`;
  assert.equal(parseT3Token(badJson), null, 'payload 非 JSON');
  assert.equal(parseT3Token(''), null);
});

// ── 用例 9：脱敏 ────────────────────────────────────────────────────────
test('用例9 续期失败 message 过 scrubToken（不回显 t3.* 明文）；源码无 console 输出', async () => {
  const fetchImpl = async () => ({
    status: 403,
    text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'bad token t3.abc.def' } }),
  });
  const r = await refreshT3Token({
    baseUrl: 'http://127.0.0.1:1',
    oldToken: mkT3({ expSec: Math.floor(Date.now() / 1000) + 100 }),
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.ok(!r.message.includes('t3.abc.def'));
  const src = fs.readFileSync(new URL('../src/t3-refresh.mjs', import.meta.url), 'utf8');
  assert.ok(!/console\.(log|error|warn|info)/.test(src));
});

// ── 用例 10：快照回落（ENOENT）provider.mode/snapshot 信号，零刷新零写 ──────
test('用例10 envFile 不存在（ENOENT）→ 回落 env 快照票，mode=snapshot，不创建文件、零 refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t10-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const snapshot = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'snap' });
  const envFile = path.join(dir, 'env');
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const provider = createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1', SOFAGENT_T3_TOKEN: snapshot },
    envFile, fetchImpl,
  });
  const got = await provider.get('org');
  assert.equal(got, snapshot);
  assert.equal(fetchCount, 0);
  assert.equal(fs.existsSync(envFile), false);
  assert.equal(provider.mode, 'snapshot');
  assert.equal(provider.degradedReason, 'ENV_FILE_MISSING');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 用例 11：envFile 不可读（非 ENOENT）fail-closed；落盘失败不覆盖原内容 ──
// 权限位分支仅非 root 成立；root 下跳过，等价路径见用例 11b（ENOTDIR）与用例 22（EISDIR）。
test('用例11 envFile 000 不可读（非 root）→ ENV_FILE_UNREADABLE 报错、原内容逐字不变；writeEnvFileToken 落盘失败抛 T3_REFRESH_PERSIST_FAILED 且不清空', { skip: SKIP_ROOT_PERM }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t11-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const originalContent = `OTHER=keep\nSOFAGENT_T3_TOKEN=${old}\n`;
  const envFile = writeEnv(dir, 'env', originalContent);
  fs.chmodSync(envFile, 0o000);
  try {
    let fetchCount = 0;
    const fetchImpl = async () => { fetchCount += 1; };
    const provider = createT3TokenProvider({
      env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile, fetchImpl,
    });
    let caught = null;
    try { await provider.get('org'); } catch (e) { caught = e; }
    assert.ok(caught instanceof ConsoleHttpError);
    assert.equal(caught.code, 'ENV_FILE_UNREADABLE');
    assert.equal(fetchCount, 0);
    assert.equal(provider.degradedReason, 'EACCES');
    assert.ok(!String(caught.message).includes(old));
    assert.ok(!String(caught.message).includes(dir), '不可读 message 不含目录绝对路径');
    assert.ok(!/\//.test(caught.message), '不可读 message 不含文件路径');

    // 写路径：000 文件 → 抛 PERSIST_FAILED，不覆盖写、不清空其它键与旧票行
    const fresh = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'fresh' });
    let wErr = null;
    try { writeEnvFileToken(envFile, 'SOFAGENT_T3_TOKEN', fresh); } catch (e) { wErr = e; }
    assert.ok(wErr instanceof ConsoleHttpError);
    assert.equal(wErr.code, 'T3_REFRESH_PERSIST_FAILED');
    assert.ok(!String(wErr.message).includes(fresh));
    assert.ok(!String(wErr.message).includes(dir), '落盘失败 message 不含目录绝对路径（N1）');
    assert.ok(!/\//.test(wErr.message), '落盘失败 message 不含文件路径（N1）');

    // 恢复可读后核对：原内容逐字不变（000 期间无法 readFileSync）
    fs.chmodSync(envFile, 0o600);
    assert.equal(fs.readFileSync(envFile, 'utf8'), originalContent, '落盘失败后原内容逐字不变');
  } finally {
    fs.chmodSync(envFile, 0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 11b：ENOTDIR（父段为普通文件）读失败 → ENV_FILE_UNREADABLE，路径类型解析与 uid 无关，root 同样报错 ──
test('用例11b envFile 父段是普通文件（ENOTDIR）→ fail-closed ENV_FILE_UNREADABLE、零刷新、不回落快照票', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t11b-'));
  const regFile = path.join(dir, 'regfile');
  fs.writeFileSync(regFile, 'OTHER=keep\n', { mode: 0o600 });
  const envFile = path.join(regFile, 'env');
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const provider = createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile, fetchImpl,
  });
  try {
    await assert.rejects(
      () => provider.get('org'),
      (e) => e instanceof ConsoleHttpError && e.code === 'ENV_FILE_UNREADABLE',
    );
    assert.equal(fetchCount, 0, '读失败零网络、不进刷新链');
    assert.equal(provider.degradedReason, 'ENOTDIR');
    assert.ok(!/\//.test(provider.degradedReason), '降级原因码不含路径');
    assert.ok(!fs.existsSync(envFile), '未在普通文件下创建 envFile');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 12：重复键收敛为一行（reader 末行口径），旧 jti 行消失 ─────────────
test('用例12 重复键：刷新后同名键仅剩 1 行新票，旧 jti 行消失，其它键与注释保留；mode=file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t12-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old1 = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old1' });
  const old2 = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old2' });
  const envFile = writeEnv(dir, 'env', [
    'OTHER=keep',
    `SOFAGENT_T3_TOKEN=${old1}`,
    `SOFAGENT_T3_TOKEN=${old2}`,
    '# comment',
    '',
  ].join('\n'));
  const mock = await makeMockConsole({ org: old2, bot: null });
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const got = await provider.get('org');
    assert.equal(mock.calls.refresh200, 1);
    const content = fs.readFileSync(envFile, 'utf8');
    const rows = content.split('\n').filter((l) => l.startsWith('SOFAGENT_T3_TOKEN='));
    assert.equal(rows.length, 1, '同名键仅剩 1 行');
    assert.ok(rows[0].includes(got));
    assert.ok(!content.includes(old1) && !content.includes(old2), '旧 jti 行全部消失');
    assert.ok(content.startsWith('OTHER=keep\n'));
    assert.ok(content.includes('# comment'));
    assert.equal(provider.mode, 'file');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 13：真跨进程锁（两 node 子进程争同一 envFile，200 恰一次、终值同票）─
test('用例13 跨进程：两子进程并发争同一 envFile，refresh200 恰 1 次、终值同一新票、无 torn 行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t13-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${old}\n`);
  const mock = await makeMockConsole({ org: old, bot: null });
  const modPath = path.join(REPO, 'apps/channel-dsh/src/t3-refresh.mjs');
  const childCode = `
    const mod = await import('file://' + process.env.P4_MODULE);
    const p = mod.createT3TokenProvider({ env: { SOFAGENT_API_BASE: process.env.P4_BASE }, envFile: process.env.P4_ENV });
    const t = await p.get('org');
    process.stdout.write('TOK=' + t);
  `;
  const runChild = () => new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, ['-e', childCode], {
      env: { ...process.env, P4_MODULE: modPath, P4_ENV: envFile, P4_BASE: mock.baseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    ch.stdout.on('data', (d) => { out += d; });
    ch.stderr.on('data', (d) => { err += d; });
    ch.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`child exit ${code}: ${err}`))));
  });
  try {
    const [o1, o2] = await Promise.all([runChild(), runChild()]);
    const t1 = o1.trim().startsWith('TOK=') ? o1.trim().slice(4) : null;
    const t2 = o2.trim().startsWith('TOK=') ? o2.trim().slice(4) : null;
    assert.ok(t1 && t2, '两子进程均取回票');
    assert.equal(mock.calls.refresh200, 1, '跨进程 200 恰一次');
    assert.equal(t1, t2, '两方终值同一新票');
    const rows = fs.readFileSync(envFile, 'utf8').split('\n').filter((l) => l.startsWith('SOFAGENT_T3_TOKEN='));
    assert.equal(rows.length, 1, 'envFile 仅一行新票，无 torn');
    assert.ok(rows[0].includes(t1));
    assert.ok(!fs.readFileSync(envFile, 'utf8').includes(old));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 14：陈旧锁接管；持有者凭证非旧非票值；接管后锁被释放 ───────────────
test('用例14 陈旧锁：超时旧锁被接管，refresh200 一次，结束后锁释放；凭证不含票值', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t14-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${old}\n`);
  const lockPath = `${envFile}.t3-refresh.lock`;
  fs.writeFileSync(lockPath, '99999:oldnonce-stale', { mode: 0o600 });
  const past = new Date(Date.now() - 40_000);
  fs.utimesSync(lockPath, past, past);
  const mock = await makeMockConsole({ org: old, bot: null });
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const got = await provider.get('org');
    assert.equal(mock.calls.refresh200, 1);
    assert.notEqual(got, old);
    assert.equal(fs.existsSync(lockPath), false, '接管后结束释放锁');
    assert.ok(!fs.readdirSync(dir).some((n) => n.includes('.lock')), '无残留锁文件');
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 15：新票 TTL 天花板兜底（过期 / 超 3600s 拒用，不落盘） ───────────
test('用例15 客户端 TTL 兜底：exp 已过期 → T3_REFRESH_EXPIRED；超 3600s+60s → T3_REFRESH_TTL_EXCEEDED，均 ok:false', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const mkFetch = (expSec) => async () => ({
    status: 200,
    text: async () => JSON.stringify({ ok: true, token: mkT3({ expSec, scope: ['object:read'], jti: 'new' }), claims: { exp: expSec } }),
  });
  const expired = await refreshT3Token({ baseUrl: 'http://127.0.0.1:1', oldToken: old, fetchImpl: mkFetch(nowSec - 100) });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'T3_REFRESH_EXPIRED');
  const tooLong = await refreshT3Token({ baseUrl: 'http://127.0.0.1:1', oldToken: old, fetchImpl: mkFetch(nowSec + 3600 + 61) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'T3_REFRESH_TTL_EXCEEDED');
});

// ── 用例 16：CRLF 文件写回保持换行风格，不产生混合换行 ─────────────────────
test('用例16 CRLF：原文件为 CRLF 时新票行也用 CRLF，无孤立 \\n 混合换行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t16-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const envFile = writeEnv(dir, 'env', `OTHER=keep\r\nSOFAGENT_T3_TOKEN=${old}\r\n`);
  const mock = await makeMockConsole({ org: old, bot: null });
  try {
    const provider = createT3TokenProvider({ env: { SOFAGENT_API_BASE: mock.baseUrl }, envFile });
    const got = await provider.get('org');
    const content = fs.readFileSync(envFile, 'utf8');
    assert.ok(content.includes(got));
    assert.ok(!/[^\r]\n/.test(content), '无孤立 LF（混合换行）');
    assert.ok(content.includes('\r\n'), '保持 CRLF');
    assert.ok(content.startsWith('OTHER=keep\r\n'));
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 17：新票值纳入脱敏集合（服务端错误体回显新票 → 被抹掉） ───────────
test('用例17 脱敏集合含新票值：错误体回显 provider 新票值不泄漏；旧静态票同样清洗', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const newTok = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'new' });
  const provider = { async get() { return newTok; } };
  const fetchImpl = async () => ({
    status: 403,
    text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: `echo ${newTok} please` } }),
  });
  const client = createConsoleHttpClient({ baseUrl: 'http://127.0.0.1:1', tokenProvider: provider, fetch: fetchImpl });
  let thrown = null;
  try { await client.getOntologyMeta(); } catch (e) { thrown = e; }
  assert.ok(thrown instanceof ConsoleHttpError);
  assert.equal(thrown.code, 'PERMISSION_DENIED');
  assert.ok(!thrown.message.includes(newTok), '错误消息不含新票值');

  // S2-04：非 t3.* 形态的 plain secret（正则匹配不到）也须被 secretSet 精确抹掉；去掉 secretSet 遍历此例必红
  const plain = 'custom-secret-9f2a77x';
  const plainProvider = { async get() { return plain; } };
  const fetchPlain = async () => ({
    status: 403,
    text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: `token ${plain} rejected` } }),
  });
  const c2 = createConsoleHttpClient({ baseUrl: 'http://127.0.0.1:1', tokenProvider: plainProvider, fetch: fetchPlain });
  let thrown2 = null;
  try { await c2.getOntologyMeta(); } catch (e) { thrown2 = e; }
  assert.ok(thrown2 instanceof ConsoleHttpError);
  assert.ok(!thrown2.message.includes(plain), '错误消息不含非 t3 形态 secret');
});

// ── 用例 18：N2 bridge 透传 provider，mode/degradedReason 信号可被调用方读取 ──
test('用例18 makeBridgeHttpTokens 返回 provider：snapshot 信号可读；不可读降级原因码可读', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t18-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const snapshot = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'snap' });
  const missing = path.join(dir, 'env');
  try {
    const p = makeBridgeHttpTokens({ STATION_BRIDGE_HTTP: '1', SOFAGENT_T3_TOKEN: snapshot }, { envFile: missing });
    assert.ok(p, 'HTTP-on 时返回 provider（非 null）');
    const got = await p.get('org');
    assert.equal(got, snapshot);
    assert.equal(p.mode, 'snapshot');
    assert.equal(p.degradedReason, 'ENV_FILE_MISSING');

    // envFile 指向目录（EISDIR，非 ENOENT）→ fail-closed，降级原因码可读
    const p2 = makeBridgeHttpTokens({ STATION_BRIDGE_HTTP: '1' }, { envFile: dir });
    await assert.rejects(
      () => p2.get('org'),
      (e) => e instanceof ConsoleHttpError && e.code === 'ENV_FILE_UNREADABLE',
    );
    assert.equal(p2.degradedReason, 'EISDIR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 19：N4 handoff asBot 路径 bot 票只取 1 次（探空复用，不二次 get） ──
test('用例19 asBot handoff：provider.get(\'bot\') 仅调 1 次，org 票不取', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const botTok = mkT3({ expSec: nowSec + 600, scope: ['handoff:write'], jti: 'bot' });
  const mock = await makeMockConsole({ org: null, bot: botTok, botScope: ['handoff:write'] });
  const calls = { bot: 0, org: 0 };
  const stub = {
    async get(kind) { calls[kind] += 1; return kind === 'bot' ? botTok : null; },
  };
  try {
    const client = createConsoleHttpClient({ baseUrl: mock.baseUrl, tokenProvider: stub });
    const r = await client.handoff({ object_ref: 'x' }, { asBot: true });
    assert.equal(r.ok, true);
    assert.equal(calls.bot, 1, 'bot 票只取 1 次');
    assert.equal(calls.org, 0, 'asBot 不取 org 票');
    assert.equal(mock.calls.handoff, 1);
  } finally {
    await mock.close();
  }
});

// ── 用例 20：N5 TTL 判定复用注入 now 时钟（冻结时钟驱动过期/超期） ──────────
test('用例20 注入 now 时钟：TTL 兜底按冻结时钟判定，不读本机 Date.now()', async () => {
  const fixedNow = 2_000_000_000;
  const old = mkT3({ expSec: fixedNow + 100, scope: ['object:read'], jti: 'old' });
  const mkFetch = (expSec) => async () => ({
    status: 200,
    text: async () => JSON.stringify({ ok: true, token: mkT3({ expSec, scope: ['object:read'], jti: 'new' }), claims: { exp: expSec } }),
  });
  const expired = await refreshT3Token({
    baseUrl: 'http://127.0.0.1:1', oldToken: old, fetchImpl: mkFetch(fixedNow - 100),
    now: () => fixedNow * 1000,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'T3_REFRESH_EXPIRED');
  const tooLong = await refreshT3Token({
    baseUrl: 'http://127.0.0.1:1', oldToken: old, fetchImpl: mkFetch(fixedNow + 3600 + 61),
    now: () => fixedNow * 1000,
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'T3_REFRESH_TTL_EXCEEDED');
});

// ── 用例 21：S2-05 锁竞态后半段：陈旧接管后原持有者释放不得删新持有者锁 ──
test('用例21 锁竞态：A 持锁挂起被 B 陈旧接管，A finally 不删 B 的锁，B 结束后才释放', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t21-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${old}\n`);
  const lockPath = `${envFile}.t3-refresh.lock`;
  const pending = [];
  let refreshCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/v1/token/refresh')) {
      refreshCalls += 1;
      return new Promise((resolve) => { pending.push(resolve); });
    }
    throw new Error('unexpected request');
  };
  const mk = () => createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile, fetchImpl, lockStaleMs: 0,
  });
  try {
    const pA = mk();
    const aP = pA.get('org');
    await sleep(20);
    const pB = mk();
    const bP = pB.get('org');
    await sleep(20);
    assert.ok(fs.existsSync(lockPath), 'B 接管后锁存在');
    const heldByB = fs.readFileSync(lockPath, 'utf8').trim();
    assert.ok(heldByB, '锁文件含持有者凭证');

    // A 的 refresh 先返回（A 持锁后挂起）
    const tokA = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'A' });
    pending[0]({ status: 200, text: async () => JSON.stringify({ ok: true, token: tokA, claims: { exp: nowSec + 600 } }) });
    await aP;
    assert.ok(fs.existsSync(lockPath), 'A 释放后锁仍在（未删新持有者 B 的锁）');
    assert.equal(fs.readFileSync(lockPath, 'utf8').trim(), heldByB, '锁内容仍为 B 凭证');

    // B 的 refresh 返回，结束后锁才释放
    const tokB = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'B' });
    pending[1]({ status: 200, text: async () => JSON.stringify({ ok: true, token: tokB, claims: { exp: nowSec + 600 } }) });
    await bP;
    assert.equal(refreshCalls, 2);
    assert.ok(!fs.existsSync(lockPath), 'B 结束后锁释放');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 22：S2-06 envFile 为目录（EISDIR，非 ENOENT）→ fail-closed ENV_FILE_UNREADABLE ──
test('用例22 envFile 指向目录：EISDIR 按不可读 fail-closed，不回落快照票、零网络', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t22-'));
  let fetchCount = 0;
  const fetchImpl = async () => { fetchCount += 1; };
  const provider = createT3TokenProvider({
    env: { SOFAGENT_API_BASE: 'http://127.0.0.1:1' }, envFile: dir, fetchImpl,
  });
  try {
    await assert.rejects(
      () => provider.get('org'),
      (e) => e instanceof ConsoleHttpError && e.code === 'ENV_FILE_UNREADABLE',
    );
    assert.equal(fetchCount, 0);
    assert.equal(provider.degradedReason, 'EISDIR');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 23：N1 只读目录落盘失败（非 root）：PERSIST_FAILED，message 不含路径，tmp 清理、原内容不变 ──
// 只读目录权限位仅非 root 成立；root 下跳过，等价落盘失败路径见用例 23b（ENOTDIR / EISDIR）。
test('用例23 只读目录（非 root）：rename 失败抛 PERSIST_FAILED，message 不含目录/文件名，无 tmp 残留', { skip: SKIP_ROOT_PERM }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t23-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const old = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'old' });
  const original = `OTHER=keep\nSOFAGENT_T3_TOKEN=${old}\n`;
  const envFile = writeEnv(dir, 'env', original);
  fs.chmodSync(dir, 0o555);
  try {
    const fresh = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'fresh' });
    let wErr = null;
    try { writeEnvFileToken(envFile, 'SOFAGENT_T3_TOKEN', fresh); } catch (e) { wErr = e; }
    assert.ok(wErr instanceof ConsoleHttpError);
    assert.equal(wErr.code, 'T3_REFRESH_PERSIST_FAILED');
    assert.ok(!String(wErr.message).includes(dir), 'message 不含目录绝对路径');
    assert.ok(!/\//.test(wErr.message), 'message 不含文件路径');
    assert.ok(!String(wErr.message).includes(fresh), 'message 不含新票值');
    assert.ok(!fs.readdirSync(dir).some((n) => n.includes('.tmp.')), '无 tmp 残留');
  } finally {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 23b：root 也必失败的落盘构造（路径类型解析，与 uid 无关）：ENOTDIR 父段 / envFile 为目录 ──
test('用例23b ENOTDIR/EISDIR 落盘失败 → PERSIST_FAILED，message 不含路径/票值，无 tmp 残留，既有内容不变', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t23b-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const fresh = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'fresh23b' });
  try {
    // (a) 父段是普通文件（ENOTDIR）：读取/stat 失败即拒绝覆盖写，不落 tmp
    const regFile = path.join(dir, 'regfile');
    fs.writeFileSync(regFile, 'OTHER=keep\n', { mode: 0o600 });
    const underReg = path.join(regFile, 'env');
    let wA = null;
    try { writeEnvFileToken(underReg, 'SOFAGENT_T3_TOKEN', fresh); } catch (e) { wA = e; }
    assert.ok(wA instanceof ConsoleHttpError);
    assert.equal(wA.code, 'T3_REFRESH_PERSIST_FAILED');
    assert.ok(!/\//.test(wA.message), 'message 不含文件路径');
    assert.ok(!String(wA.message).includes(fresh), 'message 不含新票值');
    assert.ok(!fs.readdirSync(dir).some((n) => n.includes('.tmp.')), '无 tmp 残留');

    // (b) envFile 本身是目录（EISDIR）：拒绝覆盖写；目录内既有标记文件逐字不变
    const marker = path.join(dir, 'keep.txt');
    fs.writeFileSync(marker, 'kept\n', { mode: 0o600 });
    let wB = null;
    try { writeEnvFileToken(dir, 'SOFAGENT_T3_TOKEN', fresh); } catch (e) { wB = e; }
    assert.ok(wB instanceof ConsoleHttpError);
    assert.equal(wB.code, 'T3_REFRESH_PERSIST_FAILED');
    assert.ok(!/\//.test(wB.message), 'message 不含文件路径');
    assert.ok(!String(wB.message).includes(fresh), 'message 不含新票值');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'kept\n', '目录内既有文件逐字不变');
    assert.ok(!fs.readdirSync(dir).some((n) => n.includes('.tmp.')), '无 tmp 残留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 用例 24：N8 asBot handoff 403 错误体回显 bot 票 → 三段明文与 payload 段均被抹（空集合正则兜底 + bot 票入集合） ──
test('用例24 N8：asBot 403 回显 bot 票不泄漏（精确集合 + t3.* 正则兜底双保险）', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const botTok = mkT3({ expSec: nowSec + 600, scope: ['handoff:write'], jti: 'bot8' });
  const botPayload = botTok.split('.')[1];
  const provider = { async get(kind) { return kind === 'bot' ? botTok : null; } };
  const fetchImpl = async () => ({
    status: 403,
    text: async () => JSON.stringify({ ok: false, error: { code: 'PERMISSION_DENIED', message: `echo bot token: ${botTok}` } }),
  });
  const client = createConsoleHttpClient({ baseUrl: 'http://127.0.0.1:1', tokenProvider: provider, fetch: fetchImpl });
  const r = await client.handoff({ object_ref: 'x' }, { asBot: true });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'PERMISSION_DENIED');
  assert.ok(!r.error.message.includes(botTok), '错误消息不含 bot 整票');
  assert.ok(!r.error.message.includes(botPayload), '错误消息不含 bot payload 段');
});

// ── 用例 25：N2/S2-08 bridge 对 snapshot/降级信号每实例去重上报一次；off 零日志；file 模式不打；只含模式/原因码 ──
test('用例25 N2/S2-08：bridge 降级信号去重上报，off 零日志，不泄票值/路径', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp28-p4-t25-'));
  const nowSec = Math.floor(Date.now() / 1000);
  const snapshot = mkT3({ expSec: nowSec + 100, scope: ['object:read'], jti: 'snap25' });
  const fileTok = mkT3({ expSec: nowSec + 600, scope: ['object:read'], jti: 'file25' });
  const missing = path.join(dir, 'env');
  const sink = [];
  const push = (line) => sink.push(line);
  try {
    // snapshot（envFile 缺失）→ 上报一次，重复 get 不重复打
    const p = makeBridgeHttpTokens({ STATION_BRIDGE_HTTP: '1', SOFAGENT_T3_TOKEN: snapshot }, { envFile: missing, signalSink: push });
    await p.get('org');
    await p.get('org');
    assert.equal(sink.length, 1, 'snapshot 信号恰上报一次');
    assert.match(sink[0], /mode=snapshot/);
    assert.match(sink[0], /reason=ENV_FILE_MISSING/);
    assert.ok(!sink[0].includes(snapshot), '上报不含票值');
    assert.ok(!/\//.test(sink[0]), '上报不含文件路径');

    // file 模式（envFile 存在且票不临期）→ 不打降级日志
    const envFile = writeEnv(dir, 'env', `SOFAGENT_T3_TOKEN=${fileTok}\n`);
    const p3 = makeBridgeHttpTokens({ STATION_BRIDGE_HTTP: '1' }, { envFile, signalSink: push });
    await p3.get('org');
    assert.equal(sink.length, 1, 'file 模式不产生降级上报');

    // off（开关关闭）→ 返回 null，零日志
    const off = makeBridgeHttpTokens({ STATION_BRIDGE_HTTP: '0' }, { signalSink: push });
    assert.equal(off, null);
    assert.equal(sink.length, 1, 'off 路径零日志');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
