// apps/model-gateway/test/systemone.test.mjs · B-1 复验：systemone 协议形上行透传 {model,state,questions} + 脱敏 + 回包正文透传；openai 形既有行为不破坏
import test from 'node:test';
import assert from 'node:assert/strict';

import { createGateway, validateConfig } from '../server.mjs';
import { callProvider } from '../providers.mjs';

const ID_NUMBER = '110101199003077758';
const EMAIL_ADDR = 'zhangsan@example.com';
const TOKEN = 'ghp_abcdefghijklmnop123456';
const PHONE_NUMBER = '13800138000';

function sysConfig(over = {}) {
  return {
    default: 'decider',
    providers: {
      decider: {
        kind: 'openai-compat', protocol: 'systemone',
        baseUrl: 'http://127.0.0.1:9/decision', model: 'Intern-Decision-4B',
        apiKeyEnv: 'FAKE_KEY', rateLimit: { rpm: 10, concurrency: 5 }, ...over.decider,
      },
      chat: {
        kind: 'openai-compat', protocol: 'openai',
        baseUrl: 'http://127.0.0.1:9/chat', model: 'glm-5.4',
        apiKeyEnv: 'FAKE_KEY', rateLimit: { rpm: 10, concurrency: 5 }, ...over.chat,
      },
    },
    ...(over.config || {}),
  };
}

function openaiReply(content, model = 'fixture-model') {
  return { choices: [{ message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 3 }, model };
}

const sysReply = {
  answers: { q0: { noul: 0.6, probabilities: { yes: 0.6, no: 0.4 } } },
  model: 'Intern-Decision-4B',
  usage: { prompt_tokens: 11, completion_tokens: 2 },
};

/** 记录每次上行请求的 URL / 头 / 体，回固定桩回包 */
function recordingFetch(calls, reply) {
  return async (url, opts) => {
    calls.push({ url: String(url), opts });
    return { ok: true, status: 200, json: async () => reply };
  };
}

async function postBody(gateway, port, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('1. systemone provider 上行 {model,state,questions}，state/questions 内字符串被脱敏，回包 answers 透传', async () => {
  const calls = [];
  const gateway = createGateway({ config: sysConfig(), fetchImpl: recordingFetch(calls, sysReply), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const body = {
    state: `案件 ${ID_NUMBER} 待核`,
    questions: { q0: { type: 'noul', instructions: `邮箱 ${EMAIL_ADDR} token ${TOKEN}`, criteria: { yes: '满足', no: '不满足' } } },
  };
  const out = await postBody(gateway, port, 'decider', body);
  assert.equal(out.status, 200);
  assert.equal(calls.length, 1);

  const upstream = JSON.parse(calls[0].opts.body);
  assert.equal(upstream.model, 'Intern-Decision-4B');
  assert.ok('state' in upstream && 'questions' in upstream);
  assert.ok(!('messages' in upstream));
  assert.equal(upstream.state.includes(ID_NUMBER), false);
  assert.match(upstream.state, /\[ID\]/);
  const instr = upstream.questions.q0.instructions;
  assert.equal(instr.includes(EMAIL_ADDR), false);
  assert.match(instr, /\[EMAIL\]/);
  assert.match(instr, /\[REDACTED_TOKEN\]/);
  assert.deepEqual(upstream.questions.q0.criteria, { yes: '满足', no: '不满足' });

  // 回包：answers 原样透传，content 为空串，usage 取自上游
  assert.deepEqual(out.body.answers, sysReply.answers);
  assert.equal(out.body.content, '');
  assert.equal(out.body.usage.prompt_tokens, 11);
  assert.equal(out.body.usage.completion_tokens, 2);
  await gateway.close();
});

test('2. openai provider 上行仍重写 {model,messages}，messages 脱敏，回包取 content', async () => {
  const calls = [];
  const gateway = createGateway({ config: sysConfig(), fetchImpl: recordingFetch(calls, openaiReply('hello')), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await postBody(gateway, port, 'chat', { messages: [{ role: 'user', content: `手机 ${PHONE_NUMBER}` }] });
  assert.equal(out.status, 200);
  const upstream = JSON.parse(calls[0].opts.body);
  assert.equal(upstream.model, 'glm-5.4');
  assert.ok(Array.isArray(upstream.messages));
  assert.ok(!('state' in upstream) && !('questions' in upstream));
  assert.equal(upstream.messages[0].content.includes(PHONE_NUMBER), false);
  assert.match(upstream.messages[0].content, /\[PHONE\]/);
  assert.equal(out.body.content, 'hello');
  await gateway.close();
});

test('3. systemone score 回包：questions 嵌套 criteria 数组原样，answer 块经 reply 透传', async () => {
  const calls = [];
  const scoreReply = {
    answers: { q0: { score: 0.42 } },
    model: 'Intern-Decision-4B',
  };
  const gateway = createGateway({ config: sysConfig(), fetchImpl: recordingFetch(calls, scoreReply), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await postBody(gateway, port, 'decider', {
    state: '',
    questions: { q0: { type: 'score', instructions: '风险打分', criteria: [0, 1] } },
  });
  assert.equal(out.status, 200);
  const upstream = JSON.parse(calls[0].opts.body);
  assert.deepEqual(upstream.questions.q0.criteria, [0, 1]);
  assert.deepEqual(out.body.answers, scoreReply.answers);
  assert.equal(out.body.usage.prompt_tokens, 0);
  assert.equal(out.body.usage.completion_tokens, 0);
  await gateway.close();
});

test('4. 缺 protocol 字段默认 openai：上行 messages、回包取 content（既有行为不破坏）', async () => {
  const calls = [];
  const cfg = sysConfig();
  delete cfg.providers.decider.protocol;
  const gateway = createGateway({ config: cfg, fetchImpl: recordingFetch(calls, openaiReply('direct-ok')), env: { FAKE_KEY: 'k' } });
  const port = await gateway.listen();
  const out = await postBody(gateway, port, 'decider', { messages: [{ role: 'user', content: '你好' }] });
  assert.equal(out.status, 200);
  const upstream = JSON.parse(calls[0].opts.body);
  assert.ok(Array.isArray(upstream.messages));
  assert.ok(!('questions' in upstream) && !('state' in upstream));
  assert.equal(out.body.content, 'direct-ok');
  await gateway.close();
});

test('5. 配置校验：protocol 闭集外拒启，systemone 合法配置过', () => {
  const bad = sysConfig();
  bad.providers.decider.protocol = 'jsonrpc';
  assert.throws(() => validateConfig(bad), /protocol 闭集外/);
  assert.doesNotThrow(() => validateConfig(sysConfig()));
});

test('6. callProvider：systemone 仍带 Bearer 鉴权头，上行体键集为 model/state/questions', async () => {
  const calls = [];
  const provider = sysConfig().providers.decider;
  const outcome = await callProvider(provider, {
    state: 's',
    questions: { q0: { type: 'score', instructions: 'x', criteria: [0, 1] } },
  }, { env: { FAKE_KEY: 'k' }, fetchImpl: recordingFetch(calls, sysReply) });
  assert.equal(outcome.protocol, 'systemone');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer k');
  const upstream = JSON.parse(calls[0].opts.body);
  assert.deepEqual(Object.keys(upstream).sort(), ['model', 'questions', 'state']);
  assert.equal(outcome.reply.answers.q0.noul, 0.6);
});
