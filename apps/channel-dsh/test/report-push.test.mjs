import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushReport, resolveReportChatId, splitReportChunks, REPORT_CHUNK_MAX_CHARS } from '../station/report-push.mjs';

const ENV_OK = { STATION_REPORT_CHAT_ID: 'oc_report0001', STATION_ALERT_CHAT_ID: 'oc_alert00001' };

function spySend(result) {
  const calls = [];
  const fn = async (text, opts) => {
    calls.push({ text, opts });
    if (result instanceof Error) throw result;
    return result;
  };
  fn.calls = calls;
  return fn;
}

test('pushReport_空文本_返回EMPTY_TEXT且不调用发送', async () => {
  const send = spySend({ ok: true, code: 'OK', messageId: 'om_never', redactions: 0 });
  for (const text of ['', '   \n\t ', null, undefined]) {
    const r = await pushReport(text, { envLike: ENV_OK, sendImpl: send });
    assert.deepEqual(r, { ok: false, code: 'EMPTY_TEXT' });
  }
  assert.equal(send.calls.length, 0);
});

test('pushReport_chatId缺失或非法_返回REPORT_CHAT_INVALID且不调用发送', async () => {
  const send = spySend({ ok: true, code: 'OK', messageId: 'om_never', redactions: 0 });
  const badEnvs = [
    {},
    { STATION_REPORT_CHAT_ID: 'bad-chat' },
    { STATION_ALERT_CHAT_ID: 'oc_ab' },
    { STATION_REPORT_CHAT_ID: 'oc_has-dash', STATION_ALERT_CHAT_ID: 'oc_alert00001' },
    { STATION_REPORT_CHAT_ID: '', STATION_ALERT_CHAT_ID: 'oc_中文群' },
  ];
  for (const envLike of badEnvs) {
    const r = await pushReport('日报正文', { envLike, sendImpl: send });
    assert.deepEqual(r, { ok: false, code: 'REPORT_CHAT_INVALID' });
  }
  assert.equal(send.calls.length, 0);
});

test('pushReport_EGRESS拦截_code透传且不抛异常', async () => {
  const send = spySend({ ok: false, code: 'EGRESS_BLOCKED', stage: 'egress' });
  const r = await pushReport('日报正文', { envLike: ENV_OK, sendImpl: send });
  assert.deepEqual(r, { ok: false, code: 'EGRESS_BLOCKED', chunksSent: 0 });
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0].opts.chatId, 'oc_report0001');

  const sendErr = spySend(new Error('boom'));
  const r2 = await pushReport('日报正文', { envLike: ENV_OK, sendImpl: sendErr });
  assert.equal(r2.ok, false);
  assert.equal(typeof r2.code, 'string');
});

test('pushReport_成功_透传messageId且chatId优先REPORT回落ALERT', async () => {
  const send = spySend({ ok: true, code: 'OK', messageId: 'om_x', redactions: 0 });
  const r = await pushReport('日报正文', { envLike: ENV_OK, sendImpl: send });
  assert.deepEqual(r, { ok: true, code: 'OK', messageId: 'om_x', messageIds: ['om_x'], chunks: 1, redactions: 0 });
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0].text, '日报正文');
  assert.equal(send.calls[0].opts.chatId, 'oc_report0001');
  assert.equal(send.calls[0].opts.envLike, ENV_OK);

  const fallbackEnv = { STATION_ALERT_CHAT_ID: 'oc_alert00001' };
  const r2 = await pushReport('日报正文', { envLike: fallbackEnv, sendImpl: send });
  assert.equal(r2.ok, true);
  assert.equal(r2.messageId, 'om_x');
  assert.equal(send.calls[1].opts.chatId, 'oc_alert00001');

  assert.equal(resolveReportChatId(ENV_OK), 'oc_report0001');
  assert.equal(resolveReportChatId(fallbackEnv), 'oc_alert00001');
  assert.equal(resolveReportChatId({}), '');
});

test('pushReport_长文1822字_按换行切成2块且每块不超1500_逐块发送', async () => {
  // 18 行 ×（99 字 + 换行）= 1800 字，尾行 22 字，合计 1822 字
  const text = ('段'.repeat(99) + '\n').repeat(18) + '尾'.repeat(22);
  assert.equal([...text].length, 1822);
  const send = spySend({ ok: true, code: 'OK', messageId: 'om_chunk', redactions: 0 });
  const r = await pushReport(text, { envLike: ENV_OK, sendImpl: send });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'OK');
  assert.equal(r.chunks, 2);
  assert.equal(r.messageIds.length, 2);
  assert.equal(r.messageId, r.messageIds[0]);
  assert.equal(send.calls.length, 2);
  for (const c of send.calls) {
    assert.ok([...c.text].length <= REPORT_CHUNK_MAX_CHARS, `块超长: ${[...c.text].length}`);
    assert.equal(c.opts.chatId, 'oc_report0001');
    assert.equal(c.opts.envLike, ENV_OK);
  }
  assert.equal(send.calls[0].text, text.slice(0, 1500));
  assert.equal(send.calls.map((c) => c.text).join(''), text, '分块拼接应还原原文');
  assert.deepEqual(splitReportChunks(text).map((s) => [...s].length), [1500, 322]);
});

test('pushReport_超长单行无换行_按码点硬切成多块且每块不超1500', async () => {
  const text = 'x'.repeat(3200);
  const send = spySend({ ok: true, code: 'OK', messageId: 'om_line', redactions: 0 });
  const r = await pushReport(text, { envLike: ENV_OK, sendImpl: send });
  assert.equal(r.ok, true);
  assert.equal(r.chunks, 3);
  assert.deepEqual(send.calls.map((c) => [...c.text].length), [1500, 1500, 200]);
  assert.equal(send.calls.map((c) => c.text).join(''), text);
});

test('pushReport_长文第2块失败_保留已发块并记chunksSent不回滚', async () => {
  const text = ('段'.repeat(99) + '\n').repeat(18) + '尾'.repeat(22);
  const calls = [];
  const send = async (chunk, opts) => {
    calls.push({ text: chunk, opts });
    if (calls.length === 1) return { ok: true, code: 'OK', messageId: 'om_1', redactions: 0 };
    return { ok: false, code: 'EGRESS_BLOCKED', stage: 'egress' };
  };
  const r = await pushReport(text, { envLike: ENV_OK, sendImpl: send });
  assert.deepEqual(r, { ok: false, code: 'EGRESS_BLOCKED', chunksSent: 1 });
  assert.equal(calls.length, 2, '第 2 块失败后不再发送后续块');
  assert.equal(calls[0].opts.chatId, 'oc_report0001');
});

test('pushReport_长文发送抛异常_记SEND_FAILED与已发块数', async () => {
  const text = 'x'.repeat(3000);
  let n = 0;
  const send = async () => {
    n += 1;
    if (n === 1) return { ok: true, code: 'OK', messageId: 'om_1', redactions: 2 };
    throw new Error('boom');
  };
  const r = await pushReport(text, { envLike: ENV_OK, sendImpl: send });
  assert.deepEqual(r, { ok: false, code: 'SEND_FAILED', chunksSent: 1 });
  assert.equal(n, 2);
});

test('splitReportChunks_边界：≤1500不切、空白返回空、段落边界与码点保真', () => {
  assert.deepEqual(splitReportChunks('短报告'), ['短报告']);
  assert.deepEqual(splitReportChunks('   \n '), []);
  const exact1500 = 'a'.repeat(1500);
  assert.deepEqual(splitReportChunks(exact1500), [exact1500]);
  const emoji = '😀'.repeat(1501);
  const chunks = splitReportChunks(emoji);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((c) => [...c].length <= 1500));
  assert.equal(chunks.join(''), emoji);
});
