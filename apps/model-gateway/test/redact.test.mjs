// apps/model-gateway/test/redact.test.mjs · 网关脱敏规则复验（正则/占位词复制自出站闸与 s1a types）
import test from 'node:test';
import assert from 'node:assert/strict';

import { redactText, redactMessages } from '../redact.mjs';

const ID_NUMBER = '110101199003077758';
const PHONE_NUMBER = '13800138000';
const CARD_NUMBER = '6222021234567890';
const EMAIL_ADDR = 'zhangsan@example.com';
const CASE_NO = '（2024）沪01民初123号';
const TOKEN = 'sk-test-1234567890abcdef';

test('1. 假密钥 sk-test-… 替换为 [REDACTED_TOKEN]', () => {
  const r = redactText(`key=${TOKEN}`);
  assert.match(r.text, /\[REDACTED_TOKEN\]/);
  assert.equal(r.text.includes(TOKEN), false);
  assert.ok(r.count >= 1);
});

test('2. 身份证号替换为 [ID]，原文不命中', () => {
  const r = redactText(`身份证 ${ID_NUMBER} 待核`);
  assert.equal(r.text.includes(ID_NUMBER), false);
  assert.match(r.text, /\[ID\]/);
});

test('3. 手机号替换为 [PHONE]，原文不命中', () => {
  const r = redactText(`手机 ${PHONE_NUMBER} 已登记`);
  assert.equal(r.text.includes(PHONE_NUMBER), false);
  assert.match(r.text, /\[PHONE\]/);
});

test('4. 银行卡号替换为 [CARD]，原文不命中', () => {
  const r = redactText(`卡号 ${CARD_NUMBER} 待核`);
  assert.equal(r.text.includes(CARD_NUMBER), false);
  assert.match(r.text, /\[CARD\]/);
});

test('5. 邮箱替换为 [EMAIL]，原文不命中', () => {
  const r = redactText(`邮箱 ${EMAIL_ADDR} 待核`);
  assert.equal(r.text.includes(EMAIL_ADDR), false);
  assert.match(r.text, /\[EMAIL\]/);
});

test('6. 案号替换为 [CASE]，原文不命中', () => {
  const r = redactText(`案号 ${CASE_NO} 待查`);
  assert.equal(r.text.includes(CASE_NO), false);
  assert.match(r.text, /\[CASE\]/);
});

test('7. 六类敏感串在整段含前后缀文本中整段抹掉，0 命中', () => {
  const text = `记录：密钥 ${TOKEN}；证件 ${ID_NUMBER}；电话 ${PHONE_NUMBER}；卡 ${CARD_NUMBER}；邮箱 ${EMAIL_ADDR}；${CASE_NO}`;
  const r = redactText(text);
  for (const leak of [TOKEN, ID_NUMBER, PHONE_NUMBER, CARD_NUMBER, EMAIL_ADDR, CASE_NO]) {
    assert.equal(r.text.includes(leak), false, `残留 ${leak}`);
  }
  for (const slot of ['[REDACTED_TOKEN]', '[ID]', '[PHONE]', '[CARD]', '[EMAIL]', '[CASE]']) {
    assert.match(r.text, new RegExp(slot.replace(/[[]/g, '\\[').replace(/[]]/g, '\\]')));
  }
});

test('8. 非字符串 content 原样返回，不改入参', () => {
  const messages = [{ role: 'user', content: 42 }, { role: 'system', content: null }, { role: 'user' }];
  const out = redactMessages(messages);
  assert.deepEqual(out.redacted, messages);
  assert.equal(out.count, 0);
});

test('9. 幂等：二次脱敏计数为 0，占位词不再被改写', () => {
  const first = redactMessages([{ role: 'user', content: `电话 ${PHONE_NUMBER}` }]);
  const second = redactMessages(first.redacted);
  assert.equal(second.count, 0);
  assert.equal(second.redacted[0].content, first.redacted[0].content);
});

test('10. 入参不被改动：原 messages 保持原样', () => {
  const messages = [{ role: 'user', content: `联系 ${PHONE_NUMBER}` }];
  redactMessages(messages);
  assert.equal(messages[0].content, `联系 ${PHONE_NUMBER}`);
});

test('11. 数组 content（多段 part）递归脱敏，原文 0 命中、占位词出现', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: `密钥 ${TOKEN}` }] }];
  const out = redactMessages(messages);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes(TOKEN), false);
  assert.match(serialized, /\[REDACTED_TOKEN\]/);
  assert.ok(out.count >= 1);
});

test('12. 对象 content 递归脱敏，原文 0 命中、占位词出现', () => {
  const messages = [{ role: 'user', content: { text: `密钥 ${TOKEN}` } }];
  const out = redactMessages(messages);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes(TOKEN), false);
  assert.match(serialized, /\[REDACTED_TOKEN\]/);
  assert.ok(out.count >= 1);
});

test('13. 深层嵌套数组/对象中的身份证号、手机号均被脱敏', () => {
  const messages = [{
    role: 'user',
    content: [{ part: { note: `证件 ${ID_NUMBER}` }, tags: [`手机 ${PHONE_NUMBER}`] }],
  }];
  const out = redactMessages(messages);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes(ID_NUMBER), false);
  assert.equal(serialized.includes(PHONE_NUMBER), false);
  assert.match(serialized, /\[ID\]/);
  assert.match(serialized, /\[PHONE\]/);
  assert.ok(out.count >= 2);
});

test('14. 数组中非文本值（number/null/boolean）原样保留，count 只计实际替换', () => {
  const messages = [{
    role: 'user',
    content: ['文本', 42, null, true, { text: PHONE_NUMBER }, [ID_NUMBER]],
  }];
  const out = redactMessages(messages);
  const content = out.redacted[0].content;
  assert.equal(content[1], 42);
  assert.equal(content[2], null);
  assert.equal(content[3], true);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes(PHONE_NUMBER), false);
  assert.equal(serialized.includes(ID_NUMBER), false);
  assert.ok(out.count >= 2);
});

test('15. 数组 content 幂等：二次脱敏 count=0，结构与占位词不变', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: `密钥 ${TOKEN}` }] }];
  const first = redactMessages(messages);
  const second = redactMessages(first.redacted);
  assert.equal(second.count, 0);
  assert.deepEqual(second.redacted, first.redacted);
});

test('16. 零宽字符拆 token 归一化后命中，原文 0 命中', () => {
  const leak = 'sk-\u200babcdef1234567890';
  const r = redactText(`key=${leak}`);
  assert.equal(r.text.includes(leak), false);
  assert.match(r.text, /\[REDACTED_TOKEN\]/);
  assert.ok(r.count >= 1);
});

test('17. 全角字母 token 归一化（NFKC）后命中，原文 0 命中', () => {
  const leak = 'ｓｋ-ａｂｃｄｅｆ１２３４５６７８９０';
  const r = redactText(`key=${leak}`);
  assert.equal(r.text.includes(leak), false);
  assert.match(r.text, /\[REDACTED_TOKEN\]/);
  assert.ok(r.count >= 1);
});

test('18. 普通中文/emoji 文本归一化后不受影响，count=0', () => {
  const text = '你好 👋 today, 欢迎使用模型网关。';
  const r = redactText(text);
  assert.equal(r.text, text);
  assert.equal(r.count, 0);
});

test('19. 性能：1MB 纯字母 / 含关键词 / 常规文本各单次 <1000ms 且 0 泄漏', () => {
  const plain = 'a'.repeat(1_000_000);
  const keywordChunk = 'SECRET_TOKEN_ABCDEFG: "abcdefghijklmnopqrstuvwxyz" TOKEN=abcdefghijklmnop ';
  const keyword = keywordChunk.repeat(Math.ceil(1_000_000 / keywordChunk.length)).slice(0, 1_000_000);
  const regularChunk = '今天天气不错，邮箱 zhangsan@example.com，手机 13800138000。';
  const regular = regularChunk.repeat(Math.ceil(1_000_000 / regularChunk.length)).slice(0, 1_000_000);
  for (const [label, text] of [['plain', plain], ['keyword', keyword], ['regular', regular]]) {
    const started = performance.now();
    const r = redactText(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${label} 耗时 ${elapsed}ms 超 1000ms`);
    if (label === 'keyword') {
      assert.equal(r.text.includes('abcdefghijklmnopqrstuvwxyz'), false);
      assert.equal(r.text.includes('abcdefghijklmnop'), false);
    }
  }
});

test('20. bidi 控制符（RTL 覆盖符）拆 token 归一化后命中，原文 0 命中', () => {
  const leak = 'sk-\u202Eabcdef1234567890';
  const r = redactText(`key=${leak}`);
  assert.equal(r.text.includes(leak), false);
  assert.match(r.text, /\[REDACTED_TOKEN\]/);
  assert.ok(r.count >= 1);
});

test('21. 词内空白拆词：空格 / 换行 / 制表符分隔触发词，压缩视图 fail-closed 整段占位', () => {
  const cases = [
    'T O K E N : "spacedval123456"',
    'TO\nKEN:"v1234567"',
    'T\tOKEN: "tabval1234567890"',
  ];
  for (const text of cases) {
    const r = redactText(text);
    assert.equal(r.text.includes('spacedval123456'), false, `残留 spacedval123456: ${r.text}`);
    assert.equal(r.text.includes('v1234567'), false, `残留 v1234567: ${r.text}`);
    assert.equal(r.text.includes('tabval1234567890'), false, `残留 tabval: ${r.text}`);
    assert.match(r.text, /\[REDACTED_OBFUSCATED\]/);
    assert.ok(r.count >= 1);
  }
});

test('22. 普通文本含空白 + 无秘密：原样保留，count=0 不误伤', () => {
  const text = '今天 天气 不错 欢迎 使用模型 网关 周末 一起 去公园 散步';
  const r = redactText(text);
  assert.equal(r.text, text);
  assert.equal(r.count, 0);
});

test('23. 转义引号：值内 `\"` 不截断，整值占位、0 残留', () => {
  const text = 'password: "esc\\"ape778899"';
  const r = redactText(text);
  assert.equal(r.text.includes('ape778899'), false, `残留片段：${r.text}`);
  assert.match(r.text, /\[REDACTED\]/);
  assert.ok(r.count >= 1);
});

test('24. 性能：password=×10000 / ×50000 / 1.9MB 填充尾部触发词 / 1MB 纯字母，各 <1000ms 且 0 泄漏', () => {
  const cases = [
    ['kv-10k', 'password='.repeat(10_000), null],
    ['kv-50k', 'password='.repeat(50_000), null],
    ['fill-1.9mb', 'a'.repeat(1_900_000) + 'SECRET: "boundary778899" password=longvalue123456', 'boundary778899'],
    ['plain-1mb', 'a'.repeat(1_000_000), null],
  ];
  for (const [label, text, leak] of cases) {
    const started = performance.now();
    const r = redactText(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${label} 耗时 ${elapsed}ms 超 1000ms`);
    if (leak) assert.equal(r.text.includes(leak), false, `${label} 泄漏 ${leak}`);
  }
});

test('25. tool_calls[].function.arguments 内密钥被 [REDACTED]，无 content 也脱敏', () => {
  const messages = [{
    role: 'assistant',
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'lookup', arguments: '{"api_key":"secretval123456"}' },
    }],
  }];
  const out = redactMessages(messages);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes('secretval123456'), false);
  assert.match(serialized, /\[REDACTED\]/);
  assert.ok(out.count >= 1);
  assert.equal(out.redacted[0].tool_calls[0].function.name, 'lookup');
});

test('26. function_call 内密钥被 [REDACTED]', () => {
  const messages = [{
    role: 'assistant',
    function_call: { name: 'lookup', arguments: '{"apiKey":"secretval123456"}' },
  }];
  const out = redactMessages(messages);
  const serialized = JSON.stringify(out.redacted);
  assert.equal(serialized.includes('secretval123456'), false);
  assert.match(serialized, /\[REDACTED\]/);
  assert.ok(out.count >= 1);
  assert.equal(out.redacted[0].function_call.name, 'lookup');
});

test('27. apiKey / api-key / "apiKey" / API_KEY 四形态赋值密钥均被 [REDACTED]', () => {
  const cases = [
    'api-key: "secretval123456"',
    'apiKey: "secretval123456"',
    '"apiKey": "secretval123456"',
    'API_KEY=secretval123456',
    'api_key: "secretval123456"',
  ];
  for (const text of cases) {
    const r = redactText(text);
    assert.equal(r.text.includes('secretval123456'), false, `残留：${r.text}`);
    assert.match(r.text, /\[REDACTED\]/);
    assert.ok(r.count >= 1);
  }
});

test('28. tool_calls 形态幂等：二次脱敏 count=0，结构与占位词不变', () => {
  const messages = [{
    role: 'assistant',
    tool_calls: [{ function: { name: 'lookup', arguments: '{"password":"secretval123456"}' } }],
  }];
  const first = redactMessages(messages);
  const second = redactMessages(first.redacted);
  assert.equal(second.count, 0);
  assert.deepEqual(second.redacted, first.redacted);
});

test('29. 其它键原样保留：role/name/自定义键与函数名不动，仅秘密槽位脱敏', () => {
  const messages = [{
    role: 'user',
    name: '张三',
    custom_note: '普通备注，无秘密',
    tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"apiKey":"secretval123456"}' } }],
  }];
  const out = redactMessages(messages);
  const m = out.redacted[0];
  assert.equal(m.role, 'user');
  assert.equal(m.name, '张三');
  assert.equal(m.custom_note, '普通备注，无秘密');
  assert.equal(m.tool_calls[0].id, 'call_1');
  assert.equal(m.tool_calls[0].function.name, 'lookup');
  assert.equal(JSON.stringify(m).includes('secretval123456'), false);
});
