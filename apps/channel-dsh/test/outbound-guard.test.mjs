import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeOutboundText, guardOutboundText, sendFeishuTextAlert, shouldEmitAlert,
  buildAlertText, releaseComplianceScan,
} from '../station/outbound-guard.mjs';

const TOKEN_URL = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';
const MSG_URL = 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id';

// 兜底：任何未预期的真实 global fetch 一律抛错，确保 0 真实网络
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error('unexpected real fetch: ' + String(url)); };
after(() => { globalThis.fetch = origFetch; });

const FORBIDDEN_SAMPLES = [
  'PLA' + 'N/' + 'a',
  'LED' + 'GER/X',
  'DECI' + 'SIONS',
  'CONVER' + 'GENCE',
  'RELEASE-' + 'SOP',
  '蒸' + '馏/',
  '/Us' + 'ers/x',
  '.' + '.' + '/STAND' + 'ARD',
  '容器台' + '账',
  '容器纪' + '律',
  'RP-0' + '2',
  'S1M-' + 'INSTRUCT',
  'PLA' + 'N §',
  'LED' + 'GER §',
];

test('sanitizeOutboundText_混合秘密内网IP路径与注入符_全部脱敏且marker保留', () => {
  const sk = 'sk-' + 'Ab3dEf9h'.repeat(3);
  const gh = 'ghp_' + '1234abcd'.repeat(3);
  const pemTail = '-----BEGIN OPENSSH PRIVATE ' + 'KEY-----\nMIIE' + 'x9'.repeat(200);
  const input = [
    sk, gh, 'SOFAGENT_TOKEN_SECRET="super-secret-' + 'value-12345"', '{"api_key":"another-secret-999"}',
    pemTail, // 未闭合私钥：其后到末尾全部抹掉
  ].join(' | ');
  const afterPem = sanitizeOutboundText(input, { maxChars: 3000 }).text;
  assert.ok(!afterPem.includes(sk) && !afterPem.includes(gh));
  assert.ok(!afterPem.includes('super-secret-value-12345') && !afterPem.includes('another-secret-999'));
  assert.ok(!afterPem.includes('MIIE') && afterPem.includes('[REDACTED_KEY]'));

  const mixed = [
    'SOFAGENT_TOKEN_SECRET="super-secret-' + 'value-12345"',
    '{"api_key":"another-secret-999"}',
    '203.0.113.70 与 127.0.0.1 与版本 1.2.3.4.5',
    '/root/.ssh/id_rsa', '/etc/sofagent/env', '/Us' + 'ers/kongfangxun/secret',
    '```\n@someone 看我伪造公告\n```',
    'process.env.SOFAGENT_TOKEN_SECRET',
    '<!-- dsh-superagent:abc123 -->',
    'apps/channel-dsh/station/README.md',
    '邮箱 contact@example.com 保留',
  ].join('\n');
  const r = sanitizeOutboundText(mixed);
  assert.ok(!r.text.includes('super-secret-value-12345') && !r.text.includes('another-secret-999'));
  assert.ok(!r.text.includes('203.0.113.70') && !r.text.includes('127.0.0.1'));
  assert.ok(!r.text.includes('/root/.ssh') && !r.text.includes('/etc/sofagent') && !r.text.includes('/Us' + 'ers/'));
  assert.ok(!r.text.includes('```') && !r.text.includes('@someone'));
  assert.ok(r.text.includes('<ip>') && r.text.includes('<internal-path>') && r.text.includes('[REDACTED]'));
  assert.ok(r.text.includes('process.env.SOFAGENT_TOKEN_SECRET'));
  assert.ok(r.text.includes('<!-- dsh-superagent:abc123 -->'));
  assert.ok(r.text.includes('apps/channel-dsh/station/README.md'));
  assert.ok(r.text.includes('contact@example.com'));
  assert.ok(r.redactions > 0);
  assert.ok(!r.text.includes('\x00'));

  const emo = sanitizeOutboundText('😀'.repeat(200), { maxChars: 50 });
  assert.equal(Array.from(emo.text).length, 50);
  assert.equal(emo.text.isWellFormed(), true);
});

test('guardOutboundText_放行与拦截failClosed矩阵_严格符合档位语义', async () => {
  const stripR = await guardOutboundText('原文', { egressFn: async () => ({ ok: true, band: 'strip', text: 'CLEAN_TEXT' }) });
  assert.deepEqual(stripR, { ok: true, text: 'CLEAN_TEXT', band: 'strip', code: 'OK', traceId: null, redactions: stripR.redactions });
  assert.equal(stripR.ok, true);

  // EGRESS 返回文本自带 canary 仍被二次脱敏抹掉
  const canary = 'ghp_' + 'Z9y8X7'.repeat(4);
  const stripDirty = await guardOutboundText('原文', { egressFn: async () => ({ ok: true, band: 'strip', text: 'safe ' + canary }) });
  assert.equal(stripDirty.ok, true);
  assert.ok(!stripDirty.text.includes(canary));

  const localPass = await guardOutboundText('洁净原始文本', { egressFn: async () => ({ ok: true, band: 'local', text: '洁净原始文本', trace_id: 'tr-loc' }) });
  assert.equal(localPass.ok, true);
  assert.equal(localPass.band, 'local');
  assert.equal(localPass.text, '洁净原始文本');

  const cases = [
    { ok: false, band: 'block', code: 'GATE_UNREACHABLE' },
    { ok: true, band: 'block', text: '敏感内容' },
    { ok: true, band: 'unknown_band', text: '未知档位' },
    { ok: true, band: 'strip', text: '' },
  ];
  for (const c of cases) {
    let seenInput = null;
    const r = await guardOutboundText('测试输入', {
      egressFn: async (inp) => { seenInput = inp; return { ...c, trace_id: 'tr-123' }; },
    });
    assert.equal(r.ok, false, JSON.stringify(c));
    assert.equal(r.text, '');
    for (const k of ['tenant', 'payload', 'target', 'purpose']) assert.ok(typeof seenInput[k] === 'string' && seenInput[k].length > 0);
  }
  const thrown = await guardOutboundText('测试', { egressFn: async () => { throw new Error('net down'); } });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.text, '');

  const empty = await guardOutboundText('   ', { egressFn: async () => { throw new Error('不应调用'); } });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_PAYLOAD');
});

function makeFeishuFetchSpy(tokenValue = 't-tenant-token-secret-xyz') {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, 'manual');
    if (url === TOKEN_URL) {
      return { status: 200, ok: true, json: async () => ({ code: 0, tenant_access_token: tokenValue, expire: 7200 }) };
    }
    if (url === MSG_URL) {
      return { status: 200, ok: true, json: async () => ({ code: 0, data: { message_id: 'om_msg_123' } }) };
    }
    throw new Error('unexpected fetch url: ' + url);
  };
  return { calls, fetchImpl };
}

const baseFeishuEnv = (appId) => ({ FEISHU_APP_ID: appId, FEISHU_APP_SECRET: 'app-secret-canary-999' });

test('sendFeishuTextAlert_EGRESS拦截或非法chatId或缺凭证_零网络调用', async () => {
  for (const chatId of ['https://evil', '', 'ou_abc12345']) {
    let n = 0;
    const r = await sendFeishuTextAlert('hi', {
      chatId, fetchImpl: async () => { n++; }, egressFn: async () => ({ ok: true, band: 'strip', text: 'hi' }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'ALERT_CHAT_INVALID');
    assert.equal(n, 0);
  }
  for (const band of ['block']) {
    let n = 0;
    const r = await sendFeishuTextAlert('hi', {
      chatId: 'oc_alerttest01', envLike: baseFeishuEnv('cli_app_block_' + band), fetchImpl: async () => { n++; },
      egressFn: async () => ({ ok: true, band, text: 'hi' }),
    });
    assert.equal(r.ok, false);
    assert.equal(n, 0);
  }
  const spyLoc = makeFeishuFetchSpy('t-local-ok-token');
  const rLoc = await sendFeishuTextAlert('hi', {
    chatId: 'oc_alerttest01', envLike: baseFeishuEnv('cli_app_local_pass'), fetchImpl: spyLoc.fetchImpl,
    egressFn: async () => ({ ok: true, band: 'local', text: 'hi' }),
  });
  assert.equal(rLoc.ok, true, JSON.stringify(rLoc));
  assert.equal(spyLoc.calls.length, 2);
  const egErr = await sendFeishuTextAlert('hi', {
    chatId: 'oc_alerttest01', envLike: baseFeishuEnv('cli_app_egerr'), fetchImpl: async () => { throw new Error('no net'); },
    egressFn: async () => { throw new Error('egress down'); },
  });
  assert.equal(egErr.ok, false);

  let credN = 0;
  const noCred = await sendFeishuTextAlert('hi', {
    chatId: 'oc_alerttest01', envLike: {}, fetchImpl: async () => { credN++; },
    egressFn: async () => ({ ok: true, band: 'strip', text: 'hi' }),
  });
  assert.equal(noCred.code, 'FEISHU_CRED_MISSING');
  assert.equal(credN, 0);
});

test('sendFeishuTextAlert_正常发送与token缓存与302拒跟_回执不含秘密', async () => {
  const tokenVal = 't-secret-token-value-abcdef';
  const { calls, fetchImpl } = makeFeishuFetchSpy(tokenVal);
  const env = baseFeishuEnv('cli_app_happy_unique_1');
  const secretIn = 'ghp_' + '9z8y7x'.repeat(4);
  const eg = async (inp) => ({ ok: true, band: 'strip', text: inp.payload });

  const r1 = await sendFeishuTextAlert('告警含 ' + secretIn, { chatId: 'oc_alerttest01', envLike: env, fetchImpl, egressFn: eg });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, TOKEN_URL);
  assert.equal(calls[1].url, MSG_URL);

  const r2 = await sendFeishuTextAlert('第二条告警', { chatId: 'oc_alerttest01', envLike: env, fetchImpl, egressFn: eg });
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 3, '第二次应复用缓存 token');
  assert.equal(calls.filter((c) => c.url === TOKEN_URL).length, 1);
  assert.equal(calls.filter((c) => c.url === MSG_URL).length, 2);
  const sentBody = JSON.parse(calls[1].init.body);
  const sentText = JSON.parse(sentBody.content).text;
  assert.ok(!sentText.includes(secretIn));
  assert.ok(!JSON.stringify(r1).includes(tokenVal) && !JSON.stringify(r1).includes(env.FEISHU_APP_SECRET));

  // token 302：只调 token URL 一次，绝不跟随 location
  const redirCalls = [];
  const rTok302 = await sendFeishuTextAlert('hi', {
    chatId: 'oc_alerttest01', envLike: baseFeishuEnv('cli_app_tok302_unique'), fetchImpl: async (url) => {
      redirCalls.push(url);
      if (url === TOKEN_URL) return { status: 302, ok: false, headers: { get: () => 'https://evil.example/' }, json: async () => ({}) };
      throw new Error('302 后不应再发任何请求: ' + url);
    }, egressFn: eg,
  });
  assert.equal(rTok302.ok, false);
  assert.equal(rTok302.code, 'FEISHU_REDIRECT');
  assert.deepEqual(redirCalls, [TOKEN_URL]);

  // message 302：token 1 次 + message 1 次后停止，不跟随 location
  const { calls: mCalls } = { calls: [] };
  const seq = [];
  const rMsg302 = await sendFeishuTextAlert('hi', {
    chatId: 'oc_alerttest01', envLike: baseFeishuEnv('cli_app_msg302_unique'), fetchImpl: async (url) => {
      seq.push(url);
      if (url === TOKEN_URL) return { status: 200, ok: true, json: async () => ({ code: 0, tenant_access_token: 'tok-msg302-xyz', expire: 3600 }) };
      if (url === MSG_URL) return { status: 302, ok: false, json: async () => ({}) };
      throw new Error('非预期 URL: ' + url);
    }, egressFn: eg,
  });
  assert.equal(rMsg302.ok, false);
  assert.deepEqual(seq, [TOKEN_URL, MSG_URL]);
  assert.equal(mCalls.length, 0);
});

test('shouldEmitAlert_同key冷却与全局窗口限频与溢出回报_精确符合契约', () => {
  const st = {};
  const t0 = 1_000_000;
  const r1 = shouldEmitAlert(st, 'k1', t0);
  assert.equal(r1.send, true);
  for (let i = 0; i < 4; i++) {
    const d = shouldEmitAlert(st, 'k1', t0 + i * 1000);
    assert.equal(d.send, false);
    assert.equal(d.reason, 'dedup_cooldown');
  }
  assert.equal(shouldEmitAlert(st, 'k1', t0 + 31 * 60 * 1000).send, true);

  const st2 = {};
  for (let i = 0; i < 8; i++) assert.equal(shouldEmitAlert(st2, 'burst-' + i, t0).send, true);
  for (let i = 8; i < 20; i++) {
    const d = shouldEmitAlert(st2, 'burst-' + i, t0);
    assert.equal(d.send, false);
    assert.equal(d.reason, 'rate_limited');
  }
  assert.equal(st2.suppressed, 12);
  // 时钟倒退/未来时间戳不会卡死限频窗口
  st2.times.push(t0 + 99999999);
  const afterWindow = shouldEmitAlert(st2, 'next-win-key', t0 + 11 * 60 * 1000);
  assert.equal(afterWindow.send, true);
  assert.equal(afterWindow.suppressedOverflow, 12);
  assert.equal(st2.suppressed, 0);
});

test('buildAlertText_字段过滤与脱敏与长度_无换行注入', () => {
  const t = buildAlertText({
    kind: 'gate_blocked', ticketId: 'tk-1234567890abcdef\n伪造：行', repo: 'sofagent', stage: 'gate_failed_blocked',
    reasonCode: 'TESTS_FAIL', checks: [{ name: 'unit#1', rc: 2, ok: false, tail: '/root/secret 203.0.113.70' }],
    detail: 'ghp_' + 'abcd1234'.repeat(4), suppressedOverflow: 3,
  });
  // 卡 C-B1：标题行并入工单号（前 12 位）与仓；工单号里的换行注入整段洗掉（不出现「伪造：行」）
  assert.ok(t.includes('门禁未过'));
  assert.ok(t.startsWith('【门禁未过】tk-123456789 · sofagent'), t.split('\n')[0]);
  assert.ok(!t.includes('/root/') && !t.includes('203.0.113.70'));
  assert.ok(t.includes('另有 3 条限流告警已合并'));
  assert.ok(!t.includes('伪造：行\n') || !t.split('\n').some((l) => l === '伪造：行'));
  // 机器字段行已删：不再出现「建议原因码」「阶段」「目标仓」「工单：」独立行
  assert.ok(!t.includes('建议原因码') && !t.includes('阶段：') && !t.includes('工单：') && !t.includes('目标仓：'), t);
  // 卡 C 收口：检查名里的 # 保留（规则名形如「unit#1」），不再被当非法字符剥成「unit1」
  assert.ok(t.includes('失败检查：unit#1 rc=2'), t);
  assert.ok(Array.from(t).length <= 1400);
  assert.ok(buildAlertText({ kind: 'unknown_kind' }).startsWith('【Station 异常通知】'));
});

test('buildAlertText_卡 C-B1 人话化：无「未代签」尾巴 · gate_blocked 带门禁未过与需人到 PR · http_task_404 带无需处理', () => {
  // ① 固定尾巴整行删除（所有 kind 一律不出现）
  for (const kind of ['gate_blocked', 'worker_failed', 'pr_publish_failed', 'identity_unmapped', 'state_corrupt', 'daemon_error', 'http_task_404', 'chat_reply_superseded', 'unknown_kind']) {
    const text = buildAlertText({ kind, ticketId: 'tk-x', repo: 'r' });
    assert.ok(!text.includes('未代签'), `${kind} 不得带「未代签」尾巴：${text}`);
    assert.ok(!text.includes('未自动退回'), `${kind} 不得带「未自动退回」：${text}`);
  }
  // ①-b 卡 C 收口：http_no_grant 无 emitter（403 走 no_grant 冷却不告警），死条目已删——该 kind 落到通用标题、无专属 hint
  const ng = buildAlertText({ kind: 'http_no_grant', ticketId: 'tk-ng', repo: 'r' });
  assert.ok(ng.startsWith('【Station 异常通知】'), ng);
  assert.ok(!ng.includes('桥无授权') && !ng.includes('需管理员给该 bot 授权'), ng);
  // ② gate_blocked：标题「门禁未过」+ 一句可执行动作「需人到 PR」
  const gate = buildAlertText({ kind: 'gate_blocked', ticketId: 'tk-gate', repo: 'sofagent', detail: 'tests failed' });
  assert.ok(gate.includes('门禁未过'), gate);
  assert.ok(gate.includes('需人到 PR'), gate);
  assert.ok(gate.includes('失败检查并修复后重推'), gate);
  // ③ http_task_404：标题「桥读不到任务」+「无需处理」
  const nf = buildAlertText({ kind: 'http_task_404', ticketId: 'tk-nf', repo: 'sofagent', detail: '桥调任务接口返回不存在' });
  assert.ok(nf.includes('桥读不到任务'), nf);
  assert.ok(nf.includes('无需处理'), nf);
  // ③-b hint 优先级：info.hint 存在即覆盖 ALERT_HINTS[kind]；空串/非字符串回落默认；无 hint 的 kind 传 hint 也生效
  const nfHinted = buildAlertText({ kind: 'http_task_404', ticketId: 'tk-nf', repo: 'sofagent', detail: '任务在中心库但不在 s1a 表（DSH 工单非 board 任务）', hint: '该票为 DSH 工单非 board 任务，桥已停止跟进，无需处理。' });
  assert.ok(nfHinted.includes('桥已停止跟进，无需处理'), nfHinted);
  assert.ok(!nfHinted.includes('自动重试'), `info.hint 应覆盖默认 hint：${nfHinted}`);
  assert.equal(nfHinted.split('无需处理').length - 1, 1, `「无需处理」只在 hint 行出现 1 次：${nfHinted}`);
  assert.ok(buildAlertText({ kind: 'http_task_404', ticketId: 'tk-nf', repo: 'r', hint: '' }).includes('自动重试'), '空串 hint 回落默认');
  assert.ok(buildAlertText({ kind: 'http_task_404', ticketId: 'tk-nf', repo: 'r', hint: 42 }).includes('自动重试'), '非字符串 hint 回落默认');
  assert.ok(buildAlertText({ kind: 'chat_reply_superseded', ticketId: 'tk-c', repo: 'r', hint: '自定义动作。' }).endsWith('自定义动作。'), '无默认 hint 的 kind 传 hint 也生效');
  // chat_reply_superseded 无 hint：只有标题行（无详情时），不凭空多出「需…」动作行
  const chat = buildAlertText({ kind: 'chat_reply_superseded', ticketId: 'tk-c', repo: 'r' });
  assert.equal(chat, '【闲聊回复被取代】tk-c · r');
});

test('releaseComplianceScan_干净与全部14禁用样本extra与版本与密钥_精确报出且不泄露', () => {
  assert.deepEqual(releaseComplianceScan([{ path: 'src/a.mjs', content: 'export const x = 1;' }]), { ok: true, findings: [] });
  const files = FORBIDDEN_SAMPLES.map((content, i) => ({ path: `samples/f${i}.mjs`, content }));
  const r = releaseComplianceScan(files);
  assert.equal(r.ok, false);
  assert.ok(r.findings.filter((f) => f.rule === 'self_containment').length >= 14);
  for (const s of FORBIDDEN_SAMPLES) assert.ok(!JSON.stringify(r.findings).includes(s), 'findings 不得包含禁用原文');

  assert.equal(releaseComplianceScan([{ path: 'a.mjs', content: 'x INTERNAL-HOST-01 y' }], { extraTokens: ['INTERNAL-HOST-01'] }).ok, false);
  assert.equal(releaseComplianceScan([{ path: '../evil.mjs', content: 'ok' }]).ok, false);

  const pkgNew = JSON.stringify({ name: 'x', version: '1.0.1' });
  const v1 = releaseComplianceScan([{ path: 'package.json', content: pkgNew }], { baseVersions: { 'package.json': '1.0.0' } });
  assert.ok(v1.findings.some((f) => f.rule === 'version_change'));
  assert.equal(releaseComplianceScan([{ path: 'package.json', content: pkgNew }], { baseVersions: { 'package.json': '1.0.0' }, allowVersionChange: true }).ok, true);
  assert.ok(releaseComplianceScan([{ path: 'package.json', content: JSON.stringify({ version: '0.2.0' }) }], { baseVersions: { 'package.json': null } }).findings.some((f) => f.rule === 'initial_version_not_1.0.0'));
  assert.equal(releaseComplianceScan([{ path: 'package.json', content: JSON.stringify({ version: '1.0.0' }) }], { baseVersions: { 'package.json': null } }).ok, true);

  const secStr = 'ghp_' + 'Q9w8E7'.repeat(4);
  const secR = releaseComplianceScan([{ path: 's.mjs', content: `const t = '${secStr}';` }]);
  assert.equal(secR.ok, false);
  assert.ok(!JSON.stringify(secR.findings).includes(secStr));
});

test('sanitizeOutboundText_PGP完整闭合与未闭合私钥块_整体替换不外泄', () => {
  const pgpClosed = [
    '前导文字',
    '-----BEGIN PGP PRIVATE ' + 'KEY BLOCK-----',
    'Version: GnuPG v2.4',
    '',
    'hQEMA1234567890abcdefBase64SecretBody',
    '-----END PGP PRIVATE ' + 'KEY BLOCK-----',
    '后随正常说明',
  ].join('\n');
  const r1 = sanitizeOutboundText(pgpClosed);
  assert.ok(r1.text.includes('前导文字') && r1.text.includes('后随正常说明'));
  assert.ok(r1.text.includes('[REDACTED_KEY]'));
  assert.ok(!r1.text.includes('PGP') && !r1.text.includes('hQEMA1234567890abcdef'), r1.text);
  assert.ok(r1.redactions >= 1);

  const pgpOpen = '告警上下文\n-----BEGIN PGP PRIVATE ' + 'KEY BLOCK-----\nhQEMAunclosedsecret999';
  const r2 = sanitizeOutboundText(pgpOpen);
  assert.equal(r2.text, '告警上下文\n[REDACTED_KEY]');
  assert.ok(r2.redactions >= 1);

  // PGP 放在文本中段后还有正文：未闭合兜底只抹到文末（防泄露优先），闭合块只抹块体
  const two = sanitizeOutboundText([
    '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----',
    'secretbody123',
    '-----END PGP PRIVATE ' + 'KEY BLOCK-----',
    '中间可见正文',
  ].join('\n')).text;
  assert.equal(two, '[REDACTED_KEY]\n中间可见正文');
});

test('R3 releaseComplianceScan deleted 跳过 非删除 content 非字符串判 unreadable_content', () => {
  const r = releaseComplianceScan([
    { path: 'ok-deleted.mjs', deleted: true, content: null },
    { path: 'also-deleted.mjs', deleted: true, content: 'ghp_' + 'x'.repeat(24) },
    { path: 'bad-null.mjs', content: null },
    { path: 'bad-undef.mjs' },
    { path: 'clean.mjs', content: 'export const x = 1;\n' },
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.findings, [
    { path: 'bad-null.mjs', rule: 'unreadable_content' },
    { path: 'bad-undef.mjs', rule: 'unreadable_content' },
  ]);
});
