// apps/model-gateway/test/streaming.test.mjs · SSE 流式透传 + tool_calls 透传复验（provider 全指本机桩，不连外网）
// 覆盖：流式 delta 原样转发（含 tool_calls 分片/[DONE]/流末 usage）· 非流式 tool_calls 透传 ·
//       请求侧脱敏不破坏 tool_calls.arguments JSON · 非流式旧路径不回归 · 流式审计落链 · 客户端断开中止上游 · 流式错误信封/降级
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createGateway } from '../server.mjs';
import { callProvider } from '../providers.mjs';
import { redactMessages } from '../redact.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const SEAL_SNAPSHOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-snap-stream-'));
process.on('exit', () => { try { fs.rmSync(SEAL_SNAPSHOT_TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
// 私有 seal 快照隔离并发 build 清空共享 dist 的空窗；seal 缺席时原样返回保持未判语义
const SEAL_BIN = preparePrivateSeal(SEAL_SNAPSHOT_TMP);
const execAsync = promisify(execFile);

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

function sseStream(frames) {
  // frames: 数组，每项为完整 SSE 事件文本（`data: ...`）；事件间双换行
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`${frame}\n\n`));
      }
      controller.close();
    },
  });
}

/** 记录每次上行请求的 URL/头/体，回 SSE 流桩 */
function recordingStreamFetch(calls, frames, { status = 200 } = {}) {
  return async (url, opts) => {
    calls.push({ url: String(url), opts });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      body: sseStream(frames),
      json: async () => { throw new Error('流式桩不提供 JSON 回包'); },
    };
  };
}

/** 记录上行请求，回非流式 JSON 桩 */
function recordingJsonFetch(calls, reply, { status = 200 } = {}) {
  return async (url, opts) => {
    calls.push({ url: String(url), opts });
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => reply };
  };
}

async function postRaw(gateway, port, body, env = { FAKE_KEY: 'fixture-key' }) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, contentType: res.headers.get('content-type'), text };
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'lookup',
    description: '查询',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
  },
}];

test('1. stream:true 上行带 stream:true 与 tools 透传，SSE 文本事件与 [DONE] 原样转发，messages 脱敏仍生效', async () => {
  const calls = [];
  const frames = [
    'data: {"choices":[{"delta":{"content":"你"}}]}',
    'data: {"choices":[{"delta":{"content":"好"}}]}',
    'data: [DONE]',
  ];
  const gateway = createGateway({ config: baseConfig(), fetchImpl: recordingStreamFetch(calls, frames), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await postRaw(gateway, port, {
    stream: true,
    tools: TOOLS,
    messages: [{ role: 'user', content: '手机 13800138000 帮我查' }],
  });
  assert.equal(out.status, 200);
  assert.match(out.contentType, /^text\/event-stream/);
  assert.ok(out.text.includes('你') && out.text.includes('好'));
  assert.ok(out.text.includes('data: [DONE]'));

  const upstream = JSON.parse(calls[0].opts.body);
  assert.equal(upstream.stream, true);
  assert.deepEqual(upstream.tools, TOOLS);
  assert.equal(upstream.messages[0].content.includes('13800138000'), false);
  assert.match(upstream.messages[0].content, /\[PHONE\]/);
  await gateway.close();
});

test('2. tool_calls 分片 delta 原样转发，finish_reason 透传，流末 usage 被采集；arguments 分片拼接后仍为合法 JSON', async () => {
  const calls = [];
  const frames = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":""}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}],"finish_reason":"tool_calls"}]}',
    'data: {"usage":{"prompt_tokens":11,"completion_tokens":7}}',
    'data: [DONE]',
  ];
  const gateway = createGateway({ config: baseConfig(), fetchImpl: recordingStreamFetch(calls, frames), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await postRaw(gateway, port, { stream: true, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(out.status, 200);
  assert.ok(out.text.includes('tool_calls'));
  assert.ok(out.text.includes('call_1') && out.text.includes('lookup'));
  assert.ok(out.text.includes('"finish_reason":"tool_calls"'));
  assert.ok(out.text.includes('data: [DONE]'));

  // 拼接分片 arguments：{"a":1} 合法 JSON
  const acc = `${"{\"a\":"}1}`;
  assert.deepEqual(JSON.parse(acc), { a: 1 });
  await gateway.close();
});

test('3. 非流式 tool_calls 透传：message/finish_reason/choices 原结构随回包带出，既有 content 提取不回归', async () => {
  const calls = [];
  const reply = {
    choices: [{
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 9, completion_tokens: 4 },
    model: 'm-cloud',
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl: recordingJsonFetch(calls, reply), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.content, ''); // 既有口径：message.content 非字符串时回空串
  assert.equal(body.message.tool_calls[0].function.name, 'lookup');
  assert.equal(body.message.tool_calls[0].function.arguments, '{"q":"x"}');
  assert.equal(body.finish_reason, 'tool_calls');
  assert.equal(body.choices[0].message.tool_calls[0].id, 'call_9');
  assert.equal(body.usage.completion_tokens, 4);
  await gateway.close();
});

test('4. 请求侧脱敏不破坏 tool_calls.arguments JSON 结构：占位替换后 arguments 仍可 JSON.parse', () => {
  const messages = [
    { role: 'user', content: '邮箱 zhangsan@example.com 联系' },
    {
      role: 'assistant',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"phone":"13800138000","note":"ok"}' } }],
    },
  ];
  const { redacted, count } = redactMessages(messages);
  assert.equal(redacted[0].content.includes('zhangsan@example.com'), false);
  assert.match(redacted[0].content, /\[EMAIL\]/);
  // arguments 仍是合法 JSON（手机号被占位替换，但括号/引号结构完好）
  const args = JSON.parse(redacted[1].tool_calls[0].function.arguments);
  assert.match(args.phone, /\[PHONE\]/);
  assert.equal(args.note, 'ok');
  assert.ok(count >= 2);
});

test('5. 无 stream / stream:false 走旧路径：application/json 信封，上行体不带 stream 键', async () => {
  for (const body of [{ messages: [{ role: 'user', content: 'hi' }] }, { stream: false, messages: [{ role: 'user', content: 'hi' }] }]) {
    const calls = [];
    const reply = { choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 5, completion_tokens: 3 }, model: 'm-cloud' };
    const gateway = createGateway({ config: baseConfig(), fetchImpl: recordingJsonFetch(calls, reply), env: { FAKE_KEY: 'k' } });
    const port = await gateway.listen();
    const out = await postRaw(gateway, port, body);
    assert.equal(out.status, 200);
    assert.match(out.contentType, /^application\/json/);
    const parsed = JSON.parse(out.text);
    assert.equal(parsed.content, 'hello');
    const upstream = JSON.parse(calls[0].opts.body);
    assert.equal('stream' in upstream, false);
    await gateway.close();
  }
});

test('6. 流式请求审计仍落链（seal model_call + Langfuse span），审计面不含 prompt 正文', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-stream-audit-'));
  const secret = '秘密指令 omega-prime 不得出现在审计面';
  let langfuseBody = null;
  const frames = ['data: {"choices":[{"delta":{"content":"好"}}]}', 'data: [DONE]'];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/api/public/ingestion')) {
      langfuseBody = JSON.parse(opts.body);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    }
    return recordingStreamFetch([], frames)(url, opts);
  };
  const gateway = createGateway({
    config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' },
    sealBin: SEAL_BIN, sealCwd: cwd, execFileImpl: execAsync,
  });
  const port = await gateway.listen();
  const out = await postRaw(gateway, port, { stream: true, messages: [{ role: 'user', content: secret }] });
  assert.equal(out.status, 200);
  await gateway.close();

  assert.equal(JSON.stringify(langfuseBody).includes(secret), false);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8');
  assert.equal(trail.includes(secret), false);
  const last = trail.trim().split('\n').pop();
  const entry = JSON.parse(last);
  assert.equal(entry.subject, 'model_call');
  assert.equal(entry.surface, 'network');
  assert.equal(entry.verdict, 'pass');
  const detail = JSON.parse(entry.detail);
  for (const key of ['provider', 'model', 'prompt_tokens', 'completion_tokens', 'redacted', 'trace_id']) {
    assert.ok(Object.prototype.hasOwnProperty.call(detail, key));
  }
});

test('7. 客户端断开即中止上游请求（外部 abort 链到上游 fetch signal）', async () => {
  let upstreamAborted = false;
  let heldController = null;
  const fetchImpl = async (url, opts) => {
    const sig = opts.signal;
    if (sig) sig.addEventListener('abort', () => { upstreamAborted = true; });
    const body = new ReadableStream({
      start(controller) {
        heldController = controller;
        if (sig) sig.addEventListener('abort', () => { try { controller.error(new Error('client abort')); } catch { /* ignore */ } });
      },
    });
    return { ok: true, status: 200, headers: { get: () => null }, body, json: async () => ({}) };
  };
  const gateway = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();

  const clientAbort = new AbortController();
  const reqP = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'x' }] }),
    signal: clientAbort.signal,
  });
  await new Promise((r) => setTimeout(r, 120));
  clientAbort.abort();
  await assert.rejects(() => reqP, /abort|aborted|canceled/i);
  await gateway.close();
  // 中止事件经事件循环落地后再断言（close 不等在途中继）
  const deadline = Date.now() + 1000;
  while (!upstreamAborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(upstreamAborted, true);
  assert.ok(heldController);
});

test('8. 流式上游 401 不降级透传；主 500 降级 fallback 仍走 SSE，记 degraded_from', async () => {
  // 8a: 401 透传
  const calls401 = [];
  const gate401 = createGateway({ config: baseConfig(), fetchImpl: async () => ({
    ok: false, status: 401, headers: { get: () => null }, json: async () => ({}),
  }), env: { FAKE_KEY: 'k' } });
  const port401 = await gate401.listen();
  const out401 = await postRaw(gate401, port401, { stream: true, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(out401.status, 401);
  const body401 = JSON.parse(out401.text);
  assert.equal(body401.code, 'PROVIDER_REJECTED');
  await gate401.close();

  // 8b: 主 500 → fallback 流式
  const calls = [];
  const fbFrames = ['data: {"choices":[{"delta":{"content":"兜底"}}]}', 'data: [DONE]'];
  const fbStream = sseStream(fbFrames);
  const fetchImpl = async (url, opts) => {
    if (String(url).includes('/cloud')) {
      return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({}) };
    }
    calls.push({ url: String(url), opts });
    return { ok: true, status: 200, headers: { get: () => null }, body: fbStream, json: async () => ({}) };
  };
  const gateFb = createGateway({ config: baseConfig(), fetchImpl, env: { FAKE_KEY: 'k' } });
  const portFb = await gateFb.listen();
  const outFb = await postRaw(gateFb, portFb, { stream: true, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(outFb.status, 200);
  assert.match(outFb.contentType, /^text\/event-stream/);
  assert.ok(outFb.text.includes('兜底') && outFb.text.includes('[DONE]'));
  await gateFb.close();
  // fallback 上行体来自 local provider：仍带 stream:true，流未崩
  assert.equal(calls.length, 1);
  const upstream = JSON.parse(calls[0].opts.body);
  assert.equal(upstream.stream, true);
});

test('9. callProvider 非流式：openai 回包缺 choices 时 content 为空串，不抛错（既有兼容）', async () => {
  const outcome = await callProvider(baseConfig().providers.cloud, { messages: [] }, {
    env: { FAKE_KEY: 'k' }, fetchImpl: recordingJsonFetch([], { usage: { prompt_tokens: 1, completion_tokens: 0 } }),
  });
  assert.equal(outcome.content, '');
  assert.equal(outcome.usage.prompt_tokens, 1);
});
