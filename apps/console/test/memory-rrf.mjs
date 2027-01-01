// apps/console/test/memory-rrf.mjs · RP-13 M2-01 两路 RRF 融合纯函数判据读数
// 跑法：env -u SOFAGENT_TOKEN_SECRET node apps/console/test/memory-rrf.mjs
// 覆盖：判据 5（precheck 去重）· 判据 6（三段互斥 + 完备 + 判别力 + stale）· 判据 7（W 两档翻转 + rrfWeight 直断言）。
// 退出码：0 全过 · 1 有红

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import { fuse, rrfWeight } from '../src/memory-rrf.mjs';
import { precheck, lineSha12 } from '../../bridge/src/memory.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

// 判据 6：三段互斥 + 完备 + 判别力（集合恒等式单独绿不住，必须配「(c) 不进 required」与序断言）
await check('判据 6：三段互斥 · required 元素集=规则路集 · 不含 (c) 元素 · stale_ids 剔除', () => {
  const sem = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 'stale-x'];
  const rule = ['s5', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'];
  const all = sem.filter((x) => x !== 'stale-x');
  const linesById = Object.fromEntries([...new Set([...sem, ...rule])].map((id) => [id, `text-${id}`]));

  const r = fuse({ ids_sem: sem, all_ids: all, ids_rule: rule, lines_by_id: linesById, W: 1 });

  // (a) 交集 = s5，置顶；(b) 仅规则路紧随，按规则路文件序
  assert.equal(r.required[0], 's5');
  assert.deepEqual(r.required.slice(1), ['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10']);

  // (c) 段：语义路 ∩ 全集 \ 规则路，一律不得进 required
  const cSeg = ['s1', 's2', 's3', 's4', 's6', 's7', 's8', 's9', 's10'];
  for (const c of cSeg) assert.ok(!r.required.includes(c), `(c) 元素 ${c} 不得进 required`);

  // 完备：required 元素集合 == 规则路集合
  assert.deepEqual([...r.required].sort(), [...rule].sort());

  // (c) 段按 ids_sem 序落响应新键；文本从 lines_by_id 取
  assert.deepEqual(r.required_semantic_ids, cSeg);
  assert.deepEqual(r.required_semantic, cSeg.map((x) => `text-${x}`));

  // TOCTOU：语义路里已不在文件的条目进 stale_ids
  assert.deepEqual(r.stale_ids, ['stale-x']);
});

// R2 N1：lines_by_id 故意缺键时，required_semantic 与 required_semantic_ids 同序同长，缺键位保留 null 占位。
await check('判据 6 补：缺键位 null 占位 · required_semantic 与 _ids 同序同长', () => {
  const sem = ['s1', 's2', 's3'];
  const rule = ['r1'];
  const all = [...sem, ...rule];
  // 故意只给 s1/s3 文本，缺 s2
  const linesById = { s1: 't1', s3: 't3' };

  const r = fuse({ ids_sem: sem, all_ids: all, ids_rule: rule, lines_by_id: linesById, W: 1 });

  assert.equal(r.required_semantic.length, r.required_semantic_ids.length);
  assert.deepEqual(r.required_semantic_ids, ['s1', 's2', 's3']);
  assert.deepEqual(r.required_semantic, ['t1', null, 't3']);
});

// 判据 7：W 分档行为（fuse 单测层，不在 HTTP 层）。
// A：sem rank 1 / rule rank 5；B：sem rank 10 / rule rank 1。
// W=1：1/61+1/65 ≈ 0.031778 > 1/70+1/61 ≈ 0.030679 → A 在前；
// W=2.5：1/61+2.5/65 ≈ 0.054855 < 1/70+2.5/61 ≈ 0.055269 → B 在前（required_top 翻转）。
await check('判据 7：W=1 语义高位在前 / W=2.5 规则高位在前（required_top 翻转）', () => {
  const sem = ['A', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 'B'];
  const rule = ['B', 'r2', 'r3', 'r4', 'A', 'r6', 'r7', 'r8', 'r9', 'r10'];
  const linesById = { A: 'ta', B: 'tb' };

  const rW1 = fuse({ ids_sem: sem, all_ids: sem, ids_rule: rule, lines_by_id: linesById, W: 1 });
  assert.equal(rW1.required_top[0], 'A');

  const rW25 = fuse({ ids_sem: sem, all_ids: sem, ids_rule: rule, lines_by_id: linesById, W: 2.5 });
  assert.equal(rW25.required_top[0], 'B');
});

// R2 N6：rrfWeight 直断言——null/undefined → 1，否则 2.5。
await check('判据 7 补：rrfWeight(null)===1 · rrfWeight(undefined)===1 · rrfWeight("RV001")===2.5', () => {
  assert.equal(rrfWeight(null), 1);
  assert.equal(rrfWeight(undefined), 1);
  assert.equal(rrfWeight('RV001'), 2.5);
});

// 判据 5：precheck 命中项先按 sha12 去重再 map，required 与 ids 同序同长
await check('判据 5：两行同文 → required.length === ids.length（去重后）· 四组键齐', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp13-rrf-'));
  try {
    const skill = path.join(tmp, 'SKILL.md');
    fs.writeFileSync(
      skill,
      [
        '- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-01-05',
        '- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-02-09',
        '- [RV002] 须补 审批人职务说明 · approval_id=APR-002 · 2026-01-06',
      ].join('\n') + '\n'
    );
    const p = precheck(null, { domain_id: 'd', skills_path: skill });
    // 四组键在函数返回值里齐（HTTP 侧判据 1 把守不外露）
    for (const key of ['required', 'ids', 'all_ids', 'lines_by_id']) {
      assert.ok(Object.prototype.hasOwnProperty.call(p, key), `precheck 缺键 ${key}`);
    }
    assert.equal(p.required.length, p.ids.length);
    assert.equal(p.required.length, 2);
    assert.equal(p.ids.length, 2);
    assert.equal(new Set(p.ids).size, p.ids.length);
    // R2 N3：all_ids 按 sha12 去重（两行同文 + 一行另文 → 唯一 id 数 2）；lines_by_id 覆盖所有唯一 id。
    assert.equal(p.all_ids.length, 2);
    for (const id of p.all_ids) {
      assert.ok(Object.prototype.hasOwnProperty.call(p.lines_by_id, id), `lines_by_id 缺 ${id}`);
    }
    // lineSha12 对两行同文行算出同一值
    const line1 = '- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-01-05';
    const line2 = '- [RV001] 须补 报销单号 与 金额 字段核对 · approval_id=APR-001 · 2026-02-09';
    assert.equal(lineSha12(line1), lineSha12(line2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// FIX-02 G1-e：跨仓 sha12 对拍（主仓 ↔ s1a 兄弟仓）。
// 读兄弟仓 fixture --dump-samples 的 24 条样本，主仓 lineSha12 对内嵌期望逐条比对；
// 再 createRequire 直挂 s1a 纯模块 lineSha12，与主仓结果逐条相等（双实现 0 失配）。
// 兄弟仓路径只认 env（SOFAGENT_S1A_FIXTURE / SOFAGENT_S1A_SHA12），未设即明确 skip 仍 pass：
//   测试件不得写死兄弟仓路径（CI 纪律 6 形态二）；单仓克隆与 CI 都没有 s1a，skip 是预期行为，
//   本地要对拍就把两个 env 指向已检出的 s1a 仓。
await check('FIX-02 G1-e：跨仓 sha12 对拍 · 主仓 lineSha12 与 s1a 模块对 24 条样本 0 失配', () => {
  const fixturePy = (process.env.SOFAGENT_S1A_FIXTURE || '').trim();
  const s1aSha12Js = (process.env.SOFAGENT_S1A_SHA12 || '').trim();
  if (!fixturePy || !fs.existsSync(fixturePy)) {
    console.log(`  · skip（SOFAGENT_S1A_FIXTURE 未设或不存在）`);
    return;
  }
  const py = spawnSync('python3', [fixturePy, '--dump-samples'], { encoding: 'utf8' });
  assert.equal(py.status, 0, `fixture --dump-samples rc=${py.status}：${py.stderr || py.stdout}`);
  const samples = JSON.parse(py.stdout);
  assert.ok(Array.isArray(samples) && samples.length >= 20, `样本数 ≥20（实得 ${samples.length}）`);
  let mismatches = 0;
  const mainHashes = [];
  for (const s of samples) {
    const h = lineSha12(s.line);
    mainHashes.push(h);
    if (h !== s.expect) mismatches += 1;
  }
  assert.equal(mismatches, 0, `主仓 vs 内嵌期望失配 ${mismatches} 条`);
  if (!s1aSha12Js || !fs.existsSync(s1aSha12Js)) {
    console.log('  · skip（SOFAGENT_S1A_SHA12 未设或不存在）');
    return;
  }
  const req = createRequire(path.join(HERE, 'dummy.mjs'));
  const s1a = req(s1aSha12Js);
  assert.equal(typeof s1a.lineSha12, 'function', 's1a 模块须导出 lineSha12');
  let crossMismatch = 0;
  samples.forEach((s, i) => {
    if (s1a.lineSha12(s.line) !== mainHashes[i]) crossMismatch += 1;
  });
  assert.equal(crossMismatch, 0, `跨仓双实现失配 ${crossMismatch} 条`);
  console.log(`  · n=${samples.length} mismatches=0 · 主仓↔s1a 双实现 0 失配`);
});

console.log(`\n${fail === 0 ? '全绿' : '有红'}：${pass} 通过 · ${fail} 失败 · 判据 5/6/7（含 R2 N1/N3/N6 补断言）· FIX-02 G1-e 跨仓 sha12 对拍`);
process.exit(fail === 0 ? 0 : 1);
