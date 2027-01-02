// apps/model-gateway/test/server.test.mjs · 网关路由/限流/fail-closed/降级/审计复验（provider 全指本机桩，不连外网）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createGateway, validateConfig } from '../server.mjs';
import { callProvider } from '../providers.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const SEAL_SNAPSHOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-snap-test-'));
process.on('exit', () => { try { fs.rmSync(SEAL_SNAPSHOT_TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
// 私有 seal 快照隔离并发 build 清空共享 dist 的空窗；seal 缺席时原样返回保持未判语义
const SEAL_BIN = preparePrivateSeal(SEAL_SNAPSHOT_TMP);
const execAsync = promisify(execFile);

function reply(content, model = 'fixture-model') {
  return { choices: [{ message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 3 }, model };
}

function stubFetch(replyOrFn, { status = 200 } = {}) {
  return async (url) => {
    const body = typeof replyOrFn === 'function' ? replyOrFn(url) : replyOrFn;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

/** 带状态码与响应头的桩（用于 429 Retry-After / 4xx 透传用例） */
function statusStub(status, body, { headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => lower[k.toLowerCase()] ?? null },
    json: async () => body,
  });
}

function readableFrom(chunks) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) { for (const c of chunks) controller.enqueue(enc.encode(c)); controller.close(); },
  });
  return stream;
}

function baseConfig(over = {}) {
  return {
    default: 'cloud',
    fallback: 'local',
    providers: {
      cloud: { kind: 'openai-compat', baseUrl: 'http://127.0.0.1:9/cloud', model: 'm-cloud', apiKeyEnv: 'FAKE_KEY', rateLimit: { rpm: 10, concurrency: 5 } },
      local: { kind: 'local-http', baseUrl: 'http://127.0.0.1:9/local', model: 'm-local', rateLimit: { rpm: 10, concurrency: 5 } },
    },
    ...over,
  };
}

async function post(gateway, port, route, messages, env = { FAKE_KEY: 'fixture-key' }) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages }),
  });
  const body = await res.json();
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
}

test('1. /v1/chat/completions 代理本机桩成功回包', async () => {
  const gateway = createGateway({ config: baseConfig(), fetchImpl: stubFetch(reply('hello')), env: { FAKE_KEY: 'fixture-key' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: '你好' }]);
  assert.equal(out.status, 200);
  assert.equal(out.body.content, 'hello');
  assert.equal(out.body.provider, 'cloud');
  await gateway.close();
});

test('2. /v1/local 路由命中 local provider', async () => {
  const gateway = createGateway({ config: baseConfig(), fetchImpl: stubFetch(reply('local-ok', 'm-local')), env: {} });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'local', [{ role: 'user', content: '本地' }]);
  assert.equal(out.status, 200);
  assert.equal(out.body.provider, 'local');
  assert.equal(out.body.model, 'm-local');
  await gateway.close();
});

test('3. 非法配置三类各拒启：kind 闭集外 / default 不在 providers / fallback === default', () => {
  assert.throws(() => validateConfig(baseConfig({ providers: { cloud: { kind: 'other', baseUrl: 'u', model: 'm', rateLimit: { rpm: 1, concurrency: 1 } } } })), /闭集外/);
  assert.throws(() => validateConfig(baseConfig({ default: 'missing' })), /default 不在 providers/);
  assert.throws(() => validateConfig(baseConfig({ fallback: 'cloud' })), /fallback 不得等于 default/);
});

test('4. 无 key 的 openai-compat fail-closed 抛 PROVIDER_KEY_MISSING', async () => {
  const provider = baseConfig().providers.cloud;
  await assert.rejects(() => callProvider(provider, { messages: [] }, { env: {}, fetchImpl: stubFetch({}) }),
    (e) => e.code === 'PROVIDER_KEY_MISSING');
});

test('5. rpm 超限回 429 且带 Retry-After', async () => {
  const config = baseConfig();
  config.providers.cloud.rateLimit = { rpm: 1, concurrency: 5 };
  const gateway = createGateway({ config, fetchImpl: stubFetch(reply('ok')), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const first = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'a' }]);
  assert.equal(first.status, 200);
  const second = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'b' }]);
  assert.equal(second.status, 429);
  assert.ok(Number(second.retryAfter) >= 1);
  await gateway.close();
});

test('6. provider 不可达且无 fallback → 503', async () => {
  const config = baseConfig({ fallback: undefined });
  const failing = async () => { throw new Error('unreachable'); };
  const gateway = createGateway({ config, fetchImpl: failing, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
  assert.equal(out.status, 503);
  await gateway.close();
});

test('7. 配了 fallback 降级成功，审计 detail provider = fallback id', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k01-gw-'));
  const failing = () => { throw new Error('primary down'); };
  const primary = stubFetch(failing);
  const localReply = reply('fallback-ok', 'm-local');
  const fetchImpl = async (url) => (url.includes('/cloud') ? primary(url) : stubFetch(localReply)(url));
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' }, sealBin: SEAL_BIN, sealCwd: cwd, execFileImpl: execAsync });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: '降级' }]);
  assert.equal(out.status, 200);
  assert.equal(out.body.provider, 'local');
  await gateway.close();
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8').trim().split('\n').pop();
  const detail = JSON.parse(JSON.parse(trail).detail);
  assert.equal(detail.provider, 'local');
});

test('8. 两处审计 payload 均未出现 prompt 原文', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k01-gw-audit-'));
  const secret = '秘密指令 omega-prime 不得出现在审计面';
  let langfuseBody = null;
  const fetchImpl = async (url, opts) => {
    if (url.includes('/api/public/ingestion')) {
      langfuseBody = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return stubFetch(reply('ok'))(url);
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' }, sealBin: SEAL_BIN, sealCwd: cwd });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: secret }]);
  assert.equal(out.status, 200);
  await gateway.close();
  assert.equal(JSON.stringify(langfuseBody).includes(secret), false);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8');
  assert.equal(trail.includes(secret), false);
});

test('9. 非 /v1 路径回 404', async () => {
  const gateway = createGateway({ config: baseConfig(), fetchImpl: stubFetch(reply('x')), env: {} });
  const port = await gateway.listen();
  const res = await fetch(`http://127.0.0.1:${port}/health`, { method: 'GET' });
  assert.equal(res.status, 404);
  await gateway.close();
});

test('10. 单 key 主回 429 不降级不换 key：客户端收 429 PROVIDER_REJECTED，fallback 计数 0', async () => {
  const localCalls = { n: 0 };
  const fetchImpl = async (url) => {
    if (url.includes('/cloud')) return statusStub(429, {}, { headers: { 'retry-after': '3' } })();
    localCalls.n += 1;
    return stubFetch(reply('fb'))(url);
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
  assert.equal(out.status, 429);
  assert.equal(out.body.code, 'PROVIDER_REJECTED');
  assert.equal(out.body.provider, 'cloud');
  assert.equal(out.body.status, 429);
  assert.equal(out.retryAfter, '3');
  assert.equal(localCalls.n, 0);
  await gateway.close();
});

test('11. 单 key 主回 401 不降级不换 key：客户端收 401，fallback 计数 0', async () => {
  const localCalls = { n: 0 };
  const fetchImpl = async (url) => {
    if (url.includes('/cloud')) return statusStub(401, {})();
    localCalls.n += 1;
    return stubFetch(reply('fb'))(url);
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
  assert.equal(out.status, 401);
  assert.equal(out.body.code, 'PROVIDER_REJECTED');
  assert.equal(out.body.provider, 'cloud');
  assert.equal(localCalls.n, 0);
  await gateway.close();
});

test('10a. 多 key：主 key 429 → 换第二把重发成功，200 且 provider=cloud，fallback 计数 0', async () => {
  const seen = [];
  const localCalls = { n: 0 };
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) {
      const auth = init?.headers?.Authorization || '';
      seen.push(auth);
      return auth.endsWith('k2') ? stubFetch(reply('ok-from-key2'))(url) : statusStub(429, {}, { headers: { 'retry-after': '3' } })();
    }
    localCalls.n += 1;
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1', FAKE_KEY2: 'k2' } });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 200);
    assert.equal(out.body.provider, 'cloud');
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2']);
    assert.equal(localCalls.n, 0);
      } finally { await gateway.close(); }
  });

test('10b. 多 key：主 key 401 → 换第二把重发成功，200 且 provider=cloud', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) {
      const auth = init?.headers?.Authorization || '';
      seen.push(auth);
      return auth.endsWith('k2') ? stubFetch(reply('ok-from-key2'))(url) : statusStub(401, {})();
    }
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1', FAKE_KEY2: 'k2' } });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 200);
    assert.equal(out.body.provider, 'cloud');
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2']);
      } finally { await gateway.close(); }
  });

test('10c. 多 key：两把皆 429 → 透传 429 PROVIDER_REJECTED 带 Retry-After，不落 fallback，各打 1 次', async () => {
  const seen = [];
  const localCalls = { n: 0 };
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) {
      seen.push(init?.headers?.Authorization || '');
      return statusStub(429, {}, { headers: { 'retry-after': '7' } })();
    }
    localCalls.n += 1;
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1', FAKE_KEY2: 'k2' } });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 429);
    assert.equal(out.body.code, 'PROVIDER_REJECTED');
    assert.equal(out.retryAfter, '7');
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2']);
    assert.equal(localCalls.n, 0);
      } finally { await gateway.close(); }
  });

test('10d. 多 key：数组含缺值 env → 跳过空 key，只用有值的那把（不因缺值 fail-closed）', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) { seen.push(init?.headers?.Authorization || ''); return stubFetch(reply('ok'))(url); }
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2_MISSING'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1' } });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 200);
    assert.deepEqual(seen, ['Bearer k1']);
      } finally { await gateway.close(); }
  });

test('10e. 多 key：全部 env 缺值 → fail-closed 502 PROVIDER_KEY_MISSING（与单 key 口径一致）', async () => {
  const fetchImpl = async (url) => stubFetch(reply('never'))(url);
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY_A_MISSING', 'FAKE_KEY_B_MISSING'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: {} });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 502);
    assert.equal(out.body.error, 'GATEWAY_ERROR');
      } finally { await gateway.close(); }
  });

test('10f. 多 key：流式主 key 429 → 换第二把重发，SSE 正常回吐', async () => {
  const seen = [];
  const sse = readableFrom(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', 'data: [DONE]\n\n']);
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) {
      const auth = init?.headers?.Authorization || '';
      seen.push(auth);
      if (!auth.endsWith('k2')) return statusStub(429, {})();
      return { ok: true, status: 200, headers: { get: () => null }, body: sse };
    }
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1', FAKE_KEY2: 'k2' } });
  const port = await gateway.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], stream: true }),
    });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(text, /hi/);
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2']);
      } finally { await gateway.close(); }
  });

test('10g. 多 key：非 401/429 的 4xx（403）不换 key，透传 403', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('/cloud')) { seen.push(init?.headers?.Authorization || ''); return statusStub(403, {})(); }
    return stubFetch(reply('fb'))(url);
  };
  const cfg = baseConfig();
  cfg.providers.cloud.apiKeyEnv = ['FAKE_KEY', 'FAKE_KEY2'];
  const gateway = createGateway({ config: cfg, fetchImpl, env: { FAKE_KEY: 'k1', FAKE_KEY2: 'k2' } });
  const port = await gateway.listen();
  try {
    const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
    assert.equal(out.status, 403);
    assert.deepEqual(seen, ['Bearer k1']);
      } finally { await gateway.close(); }
  });

test('12. 主回 500 降级 fallback：200 且 provider = fallback id，记 degraded_from', async () => {
  const localCalls = { n: 0 };
  const fetchImpl = async (url) => {
    if (url.includes('/cloud')) return statusStub(500, {})();
    localCalls.n += 1;
    return stubFetch(reply('fallback-ok', 'm-local'))(url);
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
  assert.equal(out.status, 200);
  assert.equal(out.body.provider, 'local');
  assert.equal(out.body.degraded_from, 'cloud');
  assert.equal(localCalls.n, 1);
  await gateway.close();
});

test('13. 主不可达降级 fallback：200 且 provider = fallback id', async () => {
  const localCalls = { n: 0 };
  const failing = async () => { throw new Error('network down'); };
  const fetchImpl = async (url) => {
    if (url.includes('/cloud')) return failing();
    localCalls.n += 1;
    return stubFetch(reply('fallback-ok', 'm-local'))(url);
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await post(gateway, port, 'chat/completions', [{ role: 'user', content: 'x' }]);
  assert.equal(out.status, 200);
  assert.equal(out.body.provider, 'local');
  assert.equal(localCalls.n, 1);
  await gateway.close();
});

test('14. baseUrl scheme 白名单：ftp://、file:// 配置校验拒', () => {
  const mk = (baseUrl) => ({
    default: 'cloud',
    providers: { cloud: { kind: 'openai-compat', baseUrl, model: 'm', apiKeyEnv: 'FAKE_KEY', rateLimit: { rpm: 1, concurrency: 1 } } },
  });
  assert.throws(() => validateConfig(mk('ftp://evil.com')), /baseUrl scheme/);
  assert.throws(() => validateConfig(mk('file:///etc/passwd')), /baseUrl scheme/);
});

test('15. 未知顶层键 / provider 属性校验拒', () => {
  assert.throws(() => validateConfig(baseConfig({ rogueTop: 1 })), /rogueTop/);
  const cfg = baseConfig();
  cfg.providers.cloud.rogueProv = 'x';
  assert.throws(() => validateConfig(cfg), /rogueProv/);
});

test('16. rateLimit 未知键拒（含键名），非对象拒；合法 rpm/concurrency 过', () => {
  const cfg = baseConfig();
  cfg.providers.cloud.rateLimit.extra = 1;
  assert.throws(() => validateConfig(cfg), /rateLimit 未知键：extra/);
  const notObject = baseConfig();
  notObject.providers.cloud.rateLimit = 'oops';
  assert.throws(() => validateConfig(notObject), /rateLimit 须为对象/);
  assert.doesNotThrow(() => validateConfig(baseConfig()));
});
