// test/seal-event.test.mjs · K-05 seal-event 薄封装 + traceContext 注入构造断言
// 全部走本机临时目录 / 临时 cwd，不落仓根 .seal/，不落 apps/channel-dsh/station/.seal-expect/，零外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { recordSealEvent } from '../station/seal-event.mjs';
import { buildBridgeSpans } from '../station/langfuse-bridge.mjs';
import { emitBridgeSpans } from '../src/ledger-bridge.mjs';
import { preparePrivateSeal } from '../../bridge/test/seal-snapshot.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const SEAL_SNAPSHOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-snap-test-'));
process.on('exit', () => { try { fs.rmSync(SEAL_SNAPSHOT_TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
// 私有 seal 快照隔离并发 build 清空共享 dist 的空窗；seal 缺席时原样返回保持未判语义
const SEAL_BIN = preparePrivateSeal(SEAL_SNAPSHOT_TMP);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp26-k05-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } });
  return dir;
}

test('① 无 taskId → NO_SESSION 且不落链', async (t) => {
  const cwd = tmpDir(t);
  const r = await recordSealEvent({ subject: 'gate_decision', detail: { ticket_id: 'tk-1' }, env: { SOFAGENT_SEAL_BIN: SEAL_BIN }, cwd });
  assert.deepEqual(r, { ok: false, code: 'NO_SESSION' });
  assert.equal(fs.existsSync(path.join(cwd, '.seal')), false);
});

test('② SOFAGENT_SEAL_BIN 缺失 → SEAL_UNAVAILABLE 不抛', async () => {
  const env = { ...process.env };
  delete env.SOFAGENT_SEAL_BIN;
  const r = await recordSealEvent({ subject: 'handoff_dispatched', taskId: 'sess-1', env });
  assert.deepEqual(r, { ok: false, code: 'SEAL_UNAVAILABLE' });
});

test('③ 真 seal 落临时 cwd → ok:true、seq≥1、trail 有 subject 且 detail 无 prompt 文本', async (t) => {
  const cwd = tmpDir(t);
  const expectDir = path.join(cwd, 'expect');
  const r = await recordSealEvent({
    subject: 'handoff_submitted', taskId: 'sess-1',
    detail: { ticket_id: 'tk-1', task_id: 'ULID1', approvalHash: 'ab'.repeat(32) },
    env: { SOFAGENT_SEAL_BIN: SEAL_BIN, SOFAGENT_SEAL_EXPECT_DIR: expectDir }, cwd,
  });
  assert.equal(r.ok, true);
  assert.ok(r.seq >= 1);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8');
  assert.ok(trail.includes('handoff_submitted'));
  assert.ok(!trail.includes('用户原始 prompt 文本'));
  const rec = JSON.parse(trail.trim().split('\n').at(-1));
  assert.equal(rec.subject, 'handoff_submitted');
  assert.equal(rec.taskId, 'sess-1');
});

test('④ 顶层带 provider 违约键 → seal rc=1 拒记', (t) => {
  const cwd = tmpDir(t);
  const ev = JSON.stringify({ surface: 'delegate', action: 'record', subject: 'x', verdict: 'pass', detail: '{}', taskId: 's1', provider: 'moark' });
  let rc = 0;
  let stderr = '';
  try { execFileSync(SEAL_BIN, ['record', '--event', ev, '--cwd', cwd], { encoding: 'utf8' }); }
  catch (e) { rc = e.status ?? 1; stderr = String(e.stderr || ''); }
  assert.notEqual(rc, 0);
  assert.ok(stderr.includes('非契约键') || stderr.includes('provider'), stderr);
  assert.equal(fs.existsSync(path.join(cwd, '.seal')), false);
});

test('⑤ 成功后 expectDir/<日>.jsonl 追加一行 {subject,seq} 与 seal 返回 seq 相等', async (t) => {
  const cwd = tmpDir(t);
  const expectDir = path.join(cwd, 'nested', 'expect');
  const r = await recordSealEvent({
    subject: 'handoff_dispatched', taskId: 'sess-2',
    detail: { ticket_id: 'tk-2', task_id: 'ULID2', to: 'b.main' },
    env: { SOFAGENT_SEAL_BIN: SEAL_BIN, SOFAGENT_SEAL_EXPECT_DIR: expectDir }, cwd,
  });
  assert.equal(r.ok, true);
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(expectDir, `${day}.jsonl`);
  const line = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
  assert.equal(line.subject, 'handoff_dispatched');
  assert.equal(line.seq, r.seq);
});

test('⑥ subject 空 → INVALID', async () => {
  const r = await recordSealEvent({ subject: '   ', taskId: 'sess-1', env: { SOFAGENT_SEAL_BIN: SEAL_BIN } });
  assert.deepEqual(r, { ok: false, code: 'INVALID' });
});

test('⑦ expectDir 不存在自动建目录', async (t) => {
  const cwd = tmpDir(t);
  const expectDir = path.join(cwd, 'deep', 'missing', 'expect');
  assert.equal(fs.existsSync(expectDir), false);
  const r = await recordSealEvent({
    subject: 'gate_decision', taskId: 'sess-3',
    detail: { ticket_id: 'tk-3', task_id: 'ULID3', suggestedCode: 'TESTS_FAIL', blockReason: 'retry_failed' },
    env: { SOFAGENT_SEAL_BIN: SEAL_BIN, SOFAGENT_SEAL_EXPECT_DIR: expectDir }, cwd,
  });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(expectDir));
});

test('⑧ 非契约 detail 落链值仍为 JSON 字符串', async (t) => {
  const cwd = tmpDir(t);
  const detail = { ticket_id: 'tk-4', task_id: 'ULID4', to: 'b.main' };
  const r = await recordSealEvent({
    subject: 'handoff_dispatched', taskId: 'sess-4', detail,
    env: { SOFAGENT_SEAL_BIN: SEAL_BIN, SOFAGENT_SEAL_EXPECT_DIR: path.join(cwd, 'expect') }, cwd,
  });
  assert.equal(r.ok, true);
  const trail = fs.readFileSync(path.join(cwd, '.seal', 'trail.jsonl'), 'utf8').trim();
  const rec = JSON.parse(trail.split('\n').at(-1));
  assert.equal(typeof rec.detail, 'string');
  assert.deepEqual(JSON.parse(rec.detail), detail);
});

test('B2 buildBridgeSpans：无 traceContext 回落原式；有 32hex traceId 沿用并 emitTrace:false；非 32hex 回落', () => {
  const fallback = crypto.createHash('sha256').update('lf-trace:tk-b2:ticket').digest('hex').slice(0, 32);
  const plain = buildBridgeSpans([{ name: 'gate_verdict', ticketId: 'tk-b2' }], { nowMs: 1 });
  assert.equal(plain[0].traceId, fallback);
  assert.equal('parentSpanId' in plain[0], false);
  assert.equal('emitTrace' in plain[0], false);

  const tc = { traceId: '1'.repeat(32), parentSpanId: 'p1' };
  const injected = buildBridgeSpans([{ name: 'gate_verdict', ticketId: 'tk-b2' }], { nowMs: 1, traceContext: tc });
  assert.equal(injected[0].traceId, tc.traceId);
  assert.equal(injected[0].parentSpanId, 'p1');
  assert.equal(injected[0].emitTrace, false);
  assert.equal(injected[0].metadata.parent_span_id, 'p1');

  const bad = buildBridgeSpans([{ name: 'gate_verdict', ticketId: 'tk-b2' }], { nowMs: 1, traceContext: { traceId: 'x', parentSpanId: 'p1' } });
  assert.equal(bad[0].traceId, fallback);
  assert.equal('parentSpanId' in bad[0], false);
});

test('S-3 emitBridgeSpans：注入 getTraceContext 返回 32hex → traceId 被替换、parentSpanId/emitTrace/metadata 到位', async () => {
  const sent = [];
  const deps = {
    getTraceContext: () => ({ traceId: '9'.repeat(32), parentSpanId: 'p-s3' }),
    langfuseSend: async (spans) => { sent.push(...spans); return { ok: true }; },
  };
  await emitBridgeSpans([{ name: 'gate_decision', ticketId: 'tk-s3' }], { ticketId: 'tk-s3', env: {} }, deps);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].traceId, '9'.repeat(32));
  assert.equal(sent[0].parentSpanId, 'p-s3');
  assert.equal(sent[0].emitTrace, false);
  assert.equal(sent[0].metadata.parent_span_id, 'p-s3');
});

test('S-3 emitBridgeSpans：无 getTraceContext 或返回 null → 原式 traceId 回落，无 parentSpanId/emitTrace', async () => {
  const fallback = crypto.createHash('sha256').update('lf-trace:tk-s3:ticket').digest('hex').slice(0, 32);
  for (const traceContext of [undefined, null]) {
    const sent = [];
    const deps = {
      getTraceContext: traceContext === undefined ? undefined : () => null,
      langfuseSend: async (spans) => { sent.push(...spans); return { ok: true }; },
    };
    await emitBridgeSpans([{ name: 'gate_decision', ticketId: 'tk-s3' }], { ticketId: 'tk-s3', env: {} }, deps);
    assert.equal(sent[0].traceId, fallback);
    assert.equal('parentSpanId' in sent[0], false);
    assert.equal('emitTrace' in sent[0], false);
  }
});
