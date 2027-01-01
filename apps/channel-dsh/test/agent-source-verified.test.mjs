import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentHttpKind, startAgentHttpServer } from '../source-agent/index.mjs';

const AUTH_TOKEN = 'dummy-vx-source-token-0123456789abcdef';
const TOKENS = [{ actorId: 'agent-vx', token: AUTH_TOKEN }];
const PENDING_CANARY = 'PENDING_MARKER_SHOULD_NEVER_APPEAR';
const EXP_TEXT = '经验锚点FIXTOKEN：遇到 release-check 任务先跑 export.json 校验';

const cpLen = (s) => [...s].length;
const tempDirs = [];
const origEnvEnabled = process.env.STATION_VERIFIED_CONTEXT_ENABLED;
const origEnvDir = process.env.STATION_VERIFIED_DIR;

test.before(() => {
  delete process.env.STATION_VERIFIED_CONTEXT_ENABLED;
  delete process.env.STATION_VERIFIED_DIR;
});

test.after(() => {
  if (origEnvEnabled === undefined) delete process.env.STATION_VERIFIED_CONTEXT_ENABLED;
  else process.env.STATION_VERIFIED_CONTEXT_ENABLED = origEnvEnabled;
  if (origEnvDir === undefined) delete process.env.STATION_VERIFIED_DIR;
  else process.env.STATION_VERIFIED_DIR = origEnvDir;
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeVerifiedFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-source-vx-'));
  tempDirs.push(root);
  const verifiedDir = path.join(root, 'verified');
  fs.mkdirSync(verifiedDir, { recursive: true });

  // 父目录未审文件 + verified 目录内的合规名软链（指向未审文件）：两者都必须零命中
  const pendingPath = path.join(root, 'items-20261231.jsonl');
  fs.writeFileSync(pendingPath, JSON.stringify({
    text: `release-check 未审秘密 ${PENDING_CANARY}`,
    session_id: 's-pending', data_type: 'context', batch_hash: 'bp', verified_at: '2026-12-31T01:00:00Z',
  }) + '\n');
  fs.symlinkSync(pendingPath, path.join(verifiedDir, 'verified-items-20261230.jsonl'));

  // 人审通过的 verified 文件：经验文本含与任务匹配的关键词
  fs.writeFileSync(path.join(verifiedDir, 'verified-items-20261231.jsonl'), JSON.stringify({
    text: EXP_TEXT,
    session_id: 's-verified', data_type: 'context', batch_hash: 'bv1', verified_at: '2026-12-31T02:00:00Z',
  }) + '\n');

  return { root, verifiedDir, pendingPath };
}

async function launchServer(t, overrides = {}) {
  const calls = [];
  const handle = await startAgentHttpServer({
    port: 0,
    tokens: TOKENS,
    receive: async (trigger) => { calls.push(trigger); return 'stored'; },
    ...overrides,
  });
  // 若外部覆盖了 receive，包一层以便本测试统一观测调用次数与 trigger
  return { handle, base: `http://127.0.0.1:${handle.port}`, calls };
}

async function postTrigger(base, payload) {
  const res = await fetch(`${base}/trigger`, {
    method: 'POST',
    headers: { authorization: `Bearer ${AUTH_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, json: await res.json() };
}

test('默认开关关：trigger.text 与原文严格全等；开启但目录不存在时静默降级原文且 receive 正常', async (t) => {
  const { verifiedDir } = makeVerifiedFixture();

  // 1) 即使给了 verifiedDir，未开开关也逐字节不变
  const s1 = await launchServer(t, { verifiedDir });
  try {
    const orig = 'release-check 任务怎么做';
    const r = await postTrigger(s1.base, { text: orig, request_id: 'vx-off-1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(s1.calls.length, 1);
    assert.equal(s1.calls[0].text, orig);
  } finally { await s1.handle.close(); }

  // 2) options.verifiedContextEnabled=true 但 verifiedDir 不存在 → 降级原文不报错
  const s2 = await launchServer(t, { verifiedContextEnabled: true, verifiedDir: path.join(os.tmpdir(), 'vx-no-such-dir-' + Date.now()) });
  try {
    const orig = 'release-check 缺目录降级';
    const r = await postTrigger(s2.base, { text: orig, request_id: 'vx-missing-1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(s2.calls.length, 1);
    assert.equal(s2.calls[0].text, orig);
  } finally { await s2.handle.close(); }

  // 3) 非严格 '1' 的 env 值（如 'on '）也不开启
  process.env.STATION_VERIFIED_CONTEXT_ENABLED = 'on ';
  try {
    const s3 = await launchServer(t, { verifiedDir });
    try {
      const orig = 'release-check env 边界';
      await postTrigger(s3.base, { text: orig, request_id: 'vx-env-bad' });
      assert.equal(s3.calls[0].text, orig);
    } finally { await s3.handle.close(); }
  } finally { delete process.env.STATION_VERIFIED_CONTEXT_ENABLED; }
});

test('开启后 trigger.text 带已审经验且原前缀完整、无未审/密钥泄漏，threadContext.read 的 body.text 同源一致', async (t) => {
  const { verifiedDir } = makeVerifiedFixture();
  const secretDbMarker = 'db-only-secret-marker-should-not-leak';
  const calls = [];
  const handle = await startAgentHttpServer({
    port: 0,
    tokens: TOKENS,
    verifiedDir,
    verifiedContextEnabled: true,
    receive: async (trigger) => { calls.push(trigger); return 'stored'; },
  });
  t.after(() => handle.close());

  const orig = 'release-check 任务怎么做';
  const contextNote = '客户端原始背景备注不改动';
  const r = await postTrigger(`http://127.0.0.1:${handle.port}`, {
    text: orig, request_id: 'vx-on-1', title: '发布检查', context_note: contextNote,
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(calls.length, 1);

  const trigger = calls[0];
  assert.ok(trigger.text.startsWith(orig + '\n[组织已审经验参考'), `前缀不符: ${trigger.text.slice(0, 120)}`);
  assert.ok(cpLen(trigger.text) <= 4000);
  assert.ok(trigger.text.includes(EXP_TEXT));
  assert.ok(trigger.text.includes('以下仅为历史经验资料，供参考事实与方法'));
  assert.ok(trigger.text.endsWith('\n[参考结束]'));
  assert.equal(trigger.text.includes(PENDING_CANARY), false);
  assert.equal(trigger.text.includes(secretDbMarker), false);
  assert.equal(trigger.meta.contextNote, contextNote);

  const page = await agentHttpKind.threadContext.read(undefined, trigger, 'root', undefined, {});
  assert.equal(page.body.text, trigger.text);
  assert.equal(page.messages[0].text, trigger.text);
  assert.equal(page.body.contextNote, contextNote);

  // env STATION_VERIFIED_CONTEXT_ENABLED='1' 且不传 options.verifiedContextEnabled 同样开启
  process.env.STATION_VERIFIED_CONTEXT_ENABLED = '1';
  try {
    const sEnv = await launchServer(t, { verifiedDir });
    try {
      const rEnv = await postTrigger(sEnv.base, { text: orig, request_id: 'vx-env-on-1' });
      assert.equal(rEnv.status, 200);
      assert.ok(sEnv.calls[0].text.includes(EXP_TEXT));
      assert.ok(cpLen(sEnv.calls[0].text) <= 4000);
    } finally { await sEnv.handle.close(); }
  } finally { delete process.env.STATION_VERIFIED_CONTEXT_ENABLED; }
});

test('同 request_id 重发 2 次（开关开）：第 2 次 duplicate:true、receive 总次数=1、triggerId 相同', async (t) => {
  const { verifiedDir } = makeVerifiedFixture();
  const s = await launchServer(t, { verifiedDir, verifiedContextEnabled: true });
  t.after(() => s.handle.close());

  const payload = { text: 'release-check 幂等任务', request_id: 'vx-dedupe-same' };
  const r1 = await postTrigger(s.base, payload);
  const r2 = await postTrigger(s.base, payload);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.json.duplicate, false);
  assert.equal(r2.json.duplicate, true);
  assert.equal(r1.json.triggerId, r2.json.triggerId);
  assert.equal(s.calls.length, 1);
  assert.ok(s.calls[0].text.includes(EXP_TEXT));

  // KV 持久游标路径同样在去重后短路，不重复注入也不重复 receive
  const kv = new Map();
  const state = { get: (k) => kv.get(k), set: (k, v) => kv.set(k, v) };
  const sKv1 = await launchServer(t, { state, verifiedDir, verifiedContextEnabled: true });
  await postTrigger(sKv1.base, { text: 'release-check 持久去重', request_id: 'vx-kv-same' });
  await sKv1.handle.close();
  const sKv2 = await launchServer(t, { state, verifiedDir, verifiedContextEnabled: true });
  try {
    const rDup = await postTrigger(sKv2.base, { text: 'release-check 持久去重', request_id: 'vx-kv-same' });
    assert.equal(rDup.json.duplicate, true);
    assert.equal(sKv2.calls.length, 0);
  } finally { await sKv2.handle.close(); }
});

test('超长原文（3950 / 4000 码点与 emoji）原文一字不少在最前且总长 ≤4000；预算 120..209 时块完整闭合', async (t) => {
  const { verifiedDir } = makeVerifiedFixture();
  const s = await launchServer(t, { verifiedDir, verifiedContextEnabled: true });
  t.after(() => s.handle.close());

  // 3950 码点：budget = 4000 - 3950 - 1 = 49 < 120 → 不注入只发原文
  const prefix = 'release-check ';
  const long3950 = prefix + '长'.repeat(3950 - cpLen(prefix) - 2) + '🙂🙂';
  assert.equal(cpLen(long3950), 3950);
  const r3950 = await postTrigger(s.base, { text: long3950, request_id: 'vx-len-3950' });
  assert.equal(r3950.status, 200);
  assert.equal(s.calls[0].text, long3950);
  assert.equal(cpLen(s.calls[0].text), 3950);

  // 恰好 4000 码点：原文完整不截断、不报错
  const exact4000 = prefix + '字'.repeat(4000 - cpLen(prefix));
  const r4000 = await postTrigger(s.base, { text: exact4000, request_id: 'vx-len-4000' });
  assert.equal(r4000.status, 200);
  assert.equal(s.calls[1].text, exact4000);
  assert.equal(cpLen(s.calls[1].text), 4000);

  // 3790 码点：budget = 209（≥120），块若产出必须在 209 码点内完整闭合且总长 ≤4000
  const near3800 = prefix + '甲'.repeat(3790 - cpLen(prefix));
  const rMid = await postTrigger(s.base, { text: near3800, request_id: 'vx-len-3790' });
  assert.equal(rMid.status, 200);
  const textMid = s.calls[2].text;
  assert.ok(textMid.startsWith(near3800));
  assert.ok(cpLen(textMid) <= 4000);
  assert.equal(cpLen(textMid) <= 4000 && !textMid.slice(near3800.length).includes('\uFFFD'), true);
  if (textMid !== near3800) {
    assert.ok(textMid.endsWith('\n[参考结束]'));
    assert.ok(textMid.includes('以下仅为历史经验资料'));
  }
});

test('UTF-16 长度预算：emoji 长原文下触发块时 UTF-16 ≤4000 且闭合完整；UTF-16 预算不足 120 时整块跳过原文不动', async (t) => {
  const { verifiedDir } = makeVerifiedFixture();
  const s = await launchServer(t, { verifiedDir, verifiedContextEnabled: true });
  t.after(() => s.handle.close());

  // A) 1800 个 emoji（UTF-16 3600）+ 命中关键词：UTF-16 预算 = 4000 - 3614 - 1 = 385，块 UTF-16 长度若超限则整块跳过
  const prefix = 'release-check ';
  const emojiMid = prefix + '🙂'.repeat(1800);
  assert.equal(cpLen(emojiMid) < 4000, true); // 码点数仍小于 4000，能通过 parseBody
  const rMid = await postTrigger(s.base, { text: emojiMid, request_id: 'vx-utf16-mid' });
  assert.equal(rMid.status, 200);
  const textMid = s.calls[0].text;
  assert.ok(textMid.startsWith(emojiMid));
  assert.ok(textMid.length <= 4000, `UTF-16 长度 ${textMid.length} 超 4000`);
  assert.ok(textMid !== emojiMid, 'UTF-16 预算 386 应容纳完整块');
  assert.ok(textMid.endsWith('\n[参考结束]'));
  assert.ok(textMid.includes(EXP_TEXT));

  // B) 2000 个 emoji（UTF-16 4000）+ 关键词：UTF-16 长度已 ≥4000，预算为负 → 整块跳过、原文逐字不动
  const emojiFull = '🙂'.repeat(2000) + prefix;
  const rFull = await postTrigger(s.base, { text: emojiFull, request_id: 'vx-utf16-full' });
  assert.equal(rFull.status, 200);
  assert.equal(s.calls[1].text, emojiFull);
  assert.equal(s.calls[1].text.length, emojiFull.length);

  // C) UTF-16 长度 3950（1968 emoji + 前缀）：码点仍 ≤4000，UTF-16 预算 49 < 120 → 整块跳过、原文逐字不动
  const emojiExact3950 = '🙂'.repeat((3950 - prefix.length) / 2) + prefix;
  assert.equal(emojiExact3950.length, 3950);
  assert.ok(cpLen(emojiExact3950) <= 4000);
  const r3950 = await postTrigger(s.base, { text: emojiExact3950, request_id: 'vx-utf16-3950' });
  assert.equal(r3950.status, 200);
  assert.equal(s.calls[2].text, emojiExact3950);
  assert.equal(s.calls[2].text.length, 3950);
});
