import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { searchVerified, deriveExpId, loadTombstones } from '../src/verified-retrieval.mjs'

// 派生 id 算法：测试内独立算一遍（不复用被测模块的 deriveExpId），与结果逐字对比
const expId = (batchHash, text) => crypto.createHash('sha256').update(`${batchHash}\n${text}`, 'utf8').digest('hex').slice(0, 16)
const tempDirs = []
test.after(() => { for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function mkDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vret-'))
  tempDirs.push(d)
  return d
}
const row = (text, extra = {}) => ({ verified_at: '2026-12-30T00:00:00.000Z', reviewer: 'boss', batch_hash: 'b1', text, meta: {}, session_id: 's1', data_type: 'context', ...extra })
const write = (dir, name, rows) => fs.writeFileSync(path.join(dir, name), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n')

test('B1 三行样本 2 命中 1 不命中：items.length=2、ok:true、truncated:false', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('部署前先跑回归'), row('部署后看日志'), row('完全不相关的菜谱')])
  const r = searchVerified(dir, { q: '部署' })
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 2)
  assert.equal(r.truncated, false)
})

test('B2 items 每项恰 5 键 { id, snippet, verified_at, session_id, data_type }，snippet = text 前 200 字', () => {
  const dir = mkDir()
  const long = '部'.repeat(250) + '署'
  write(dir, 'verified-items-20261230.jsonl', [row(long)])
  const r = searchVerified(dir, { q: '部署' })
  assert.equal(r.items.length, 1)
  assert.deepEqual(Object.keys(r.items[0]).sort(), ['data_type', 'id', 'session_id', 'snippet', 'verified_at'])
  assert.equal(r.items[0].snippet, [...long].slice(0, 200).join(''))
  assert.equal([...r.items[0].snippet].length, 200)
  assert.equal(r.items[0].verified_at, '2026-12-30T00:00:00.000Z')
  assert.equal(r.items[0].session_id, 's1')
  assert.equal(r.items[0].data_type, 'context')
})

test('B3 id 派生 = sha256(batch_hash + "\\n" + text).slice(0,16)（测试内独立算一遍对比）', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('部署 A', { batch_hash: 'deadbeef' }), row('部署 B', { batch_hash: 'cafebabe' })])
  const r = searchVerified(dir, { q: '部署' })
  const ids = r.items.map((i) => i.id).sort()
  assert.deepEqual(ids, [expId('deadbeef', '部署 A'), expId('cafebabe', '部署 B')].sort())
  assert.equal(deriveExpId('deadbeef', '部署 A'), expId('deadbeef', '部署 A'))
  assert.ok(r.items.every((i) => /^[0-9a-f]{16}$/.test(i.id)))
})

test('B4 大小写不敏感：q=DEPLOY 与 q=deploy 命中数相等', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('Deploy to prod'), row('deploy to staging'), row('DEPLOY twice'), row('nothing')])
  assert.equal(searchVerified(dir, { q: 'DEPLOY' }).items.length, 3)
  assert.equal(searchVerified(dir, { q: 'deploy' }).items.length, 3)
})

test('B5 meta 也参与匹配：q 只在 JSON.stringify(meta) 里出现 → 命中', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('普通文本', { meta: { topic: 'canary-meta-only' } })])
  const r = searchVerified(dir, { q: 'canary-meta-only' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].snippet, '普通文本')
})

test('B6 命中按 verified_at 倒序：3 行时间戳乱序 → 结果降序', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [
    row('部署 mid', { verified_at: '2026-12-30T12:00:00.000Z' }),
    row('部署 new', { verified_at: '2026-12-31T09:00:00.000Z' }),
    row('部署 old', { verified_at: '2026-12-01T00:00:00.000Z' }),
  ])
  const r = searchVerified(dir, { q: '部署' })
  assert.deepEqual(r.items.map((i) => i.verified_at), ['2026-12-31T09:00:00.000Z', '2026-12-30T12:00:00.000Z', '2026-12-01T00:00:00.000Z'])
})

test('B7 budgetChars 截断：budget=150，累计超限 → truncated:true，被截项不出现在 items', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [
    row('部署' + 'a'.repeat(78), { verified_at: '2026-12-31T00:00:00.000Z' }),  // 80 字
    row('部署' + 'b'.repeat(78), { verified_at: '2026-12-30T00:00:00.000Z' }),  // 80 字 → 累计 160 > 150
    row('部署' + 'c'.repeat(78), { verified_at: '2026-12-29T00:00:00.000Z' }),
  ])
  const r = searchVerified(dir, { q: '部署', budgetChars: 150 })
  assert.equal(r.truncated, true)
  assert.equal(r.items.length, 1)
  assert.ok(r.items[0].snippet.startsWith('部署a'))
  assert.equal(r.items.some((i) => i.snippet.startsWith('部署b')), false)
  // 预算刚好放得下（limit 放宽到 3 使只有预算在起作用）时不算截断
  const ok = searchVerified(dir, { q: '部署', budgetChars: 240, limit: 3 })
  assert.equal(ok.items.length, 3)
  assert.equal(ok.truncated, false)
  // limit 截断（3 命中只取 2）也标 truncated，便于调用方感知还有未出的结果
  const byLimit = searchVerified(dir, { q: '部署', limit: 2 })
  assert.equal(byLimit.items.length, 2)
  assert.equal(byLimit.truncated, true)
})

test('B8 坏行容错：混 1 行非法 JSON → 跳过不抛，其余正常', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('部署 one'), '{this is not json', row('部署 two'), '[1,2,3]', 'null'])
  const r = searchVerified(dir, { q: '部署' })
  assert.equal(r.items.length, 2)
})

test('B9 limit 边界：0 → RangeError；21 → RangeError；缺省 → 5', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', Array.from({ length: 7 }, (_, i) => row(`部署 ${i}`)))
  assert.throws(() => searchVerified(dir, { q: '部署', limit: 0 }), RangeError)
  assert.throws(() => searchVerified(dir, { q: '部署', limit: 21 }), RangeError)
  assert.throws(() => searchVerified(dir, { q: '部署', limit: 1.5 }), RangeError)
  assert.equal(searchVerified(dir, { q: '部署' }).items.length, 5)
  assert.equal(searchVerified(dir, { q: '部署', limit: 20 }).items.length, 7)
  assert.equal(searchVerified(dir, { q: '部署', limit: 1 }).items.length, 1)
})

test('B10 q 校验：空串 / 纯空白 / 201 字 → 抛；非字符串 → TypeError', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('部署')])
  assert.throws(() => searchVerified(dir, { q: '' }), RangeError)
  assert.throws(() => searchVerified(dir, { q: '   ' }), RangeError)
  assert.throws(() => searchVerified(dir, { q: 'x'.repeat(201) }), RangeError)
  assert.throws(() => searchVerified(dir, { q: undefined }), TypeError)
  assert.throws(() => searchVerified(dir, { q: 42 }), TypeError)
  assert.equal(searchVerified(dir, { q: 'x'.repeat(200) }).items.length, 0) // 恰 200 字合法
})

test('B11 只读：调用前后 readdirSync + mtime + 内容 sha 逐一相等（含 budgetChars 截断与墓碑文件）', () => {
  const dir = mkDir()
  write(dir, 'verified-items-20261230.jsonl', [row('部署 a'), row('部署 b')])
  write(dir, 'verified-items-20261229.jsonl', [row('部署 c')])
  write(dir, 'tombstones.jsonl', [{ id: 'f'.repeat(16), deleted_at: 'x', deleted_by: 'y' }])
  const snapshot = () => fs.readdirSync(dir).sort().map((n) => {
    const p = path.join(dir, n)
    return [n, fs.statSync(p).mtimeMs, crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]
  })
  const before = snapshot()
  searchVerified(dir, { q: '部署', budgetChars: 100 })
  loadTombstones(dir)
  assert.deepEqual(snapshot(), before)
  // 目录本身不存在也不创建
  const missing = path.join(mkDir(), 'nope')
  assert.deepEqual(searchVerified(missing, { q: 'x' }), { ok: true, items: [], truncated: false })
  assert.equal(fs.existsSync(missing), false)
})

test('B12 不扫描非合规文件名与软链；"deleted":true 行即便无墓碑也不出（C8）', () => {
  const dir = mkDir()
  const outside = path.join(dir, 'items-20261230.jsonl')
  fs.writeFileSync(outside, JSON.stringify(row('部署 pending-secret')) + '\n')
  fs.symlinkSync(outside, path.join(dir, 'verified-items-20261228.jsonl'))
  write(dir, 'verified-items-20261230.jsonl', [row('部署 gone', { deleted: true }), row('部署 keep')])
  const r = searchVerified(dir, { q: '部署' })
  assert.deepEqual(r.items.map((i) => i.snippet), ['部署 keep'])
  assert.equal(r.items.some((i) => i.snippet.includes('pending-secret')), false)
})
